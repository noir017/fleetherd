package gatewayplugin

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"
)

type fixtureCase struct {
	ID                    string   `json:"id"`
	Description           string   `json:"description"`
	Role                  string   `json:"role"`
	Initialized           bool     `json:"initialized"`
	ExpectedPluginID      string   `json:"expectedPluginId"`
	PluginVersion         string   `json:"pluginVersion"`
	AvailableCapabilities []string `json:"availableCapabilities"`
	PluginCapabilities    *struct {
		Required []string `json:"required"`
		Optional []string `json:"optional"`
	} `json:"pluginCapabilities"`
	Steps  []fixtureStep `json:"steps"`
	Expect struct {
		Connection          string            `json:"connection"`
		SentFrames          []json.RawMessage `json:"sentFrames"`
		Outcomes            []fixtureOutcome  `json:"outcomes"`
		HandshakeErrorCode  *int              `json:"handshakeErrorCode"`
		GrantedCapabilities []string          `json:"grantedCapabilities"`
	} `json:"expect"`
}

type fixtureStep struct {
	Action    string          `json:"action"`
	Direction string          `json:"direction"`
	Raw       string          `json:"raw"`
	ID        json.RawMessage `json:"id"`
	Method    string          `json:"method"`
	Params    json.RawMessage `json:"params"`
	TimeoutMs *int            `json:"timeoutMs"`
	Reason    string          `json:"reason"`
	Result    json.RawMessage `json:"result"`
	Ms        int             `json:"ms"`
	Generator *struct {
		Type        string          `json:"type"`
		ID          json.RawMessage `json:"id"`
		Method      string          `json:"method"`
		TargetBytes int             `json:"targetBytes"`
	} `json:"generator"`
}

type fixtureOutcome struct {
	ID        json.RawMessage `json:"id"`
	Status    string          `json:"status"`
	Result    json.RawMessage `json:"result"`
	ErrorCode *int            `json:"errorCode"`
}

var gatewayFlippableFixtures = map[string]bool{
	"02-request-response-plugin-to-gateway": true,
	"03-same-id-both-directions":            true,
	"04-out-of-order-responses":             true,
	"05-oversized-frame":                    true,
	"06-malformed-json":                     true,
	"07-unknown-method":                     true,
	"08-unknown-notification":               true,
	"11-timeout-late-response":              true,
	"15-batch-request-rejected":             true,
	"16-request-before-handshake":           true,
	"17-half-frame-eof":                     true,
	"18-duplicate-response":                 true,
}

var gatewayOnlySkippedFixtures = map[string]string{
	"12-identity-mismatch":                     "gateway-only handshake check: verifies pluginId mismatch (-32007)",
	"13-api-version-mismatch":                  "gateway-only handshake check: verifies plugin apiVersion mismatch (-32006)",
	"19-handshake-missing-required-capability": "gateway-only handshake check: verifies missing required capability (-32005)",
	"20-handshake-missing-optional-capability": "gateway-only handshake check: computes grantedCapabilities intersection and sends protocol.initialized",
}

type fixtureDisposition int

const (
	dispositionRunPlugin fixtureDisposition = iota + 1
	dispositionRunFlipped
	dispositionSkipGatewayOnly
)

func classifyFixture(fc fixtureCase) (fixtureDisposition, string, error) {
	switch fc.Role {
	case "plugin":
		return dispositionRunPlugin, "", nil
	case "gateway":
		if gatewayFlippableFixtures[fc.ID] {
			return dispositionRunFlipped, "", nil
		}
		if reason, ok := gatewayOnlySkippedFixtures[fc.ID]; ok {
			return dispositionSkipGatewayOnly, reason, nil
		}
		return 0, "", fmt.Errorf("unclassified gateway-role fixture %q: classify it in gatewayFlippableFixtures or gatewayOnlySkippedFixtures", fc.ID)
	default:
		return 0, "", fmt.Errorf("unknown fixture role %q in %q", fc.Role, fc.ID)
	}
}

func flipFixtureForPlugin(fc fixtureCase) fixtureCase {
	flipped := fc
	flipped.Role = "plugin"
	flipped.Steps = make([]fixtureStep, len(fc.Steps))
	for i, step := range fc.Steps {
		switch step.Direction {
		case "gateway->plugin":
			step.Direction = "plugin->gateway"
		case "plugin->gateway":
			step.Direction = "gateway->plugin"
		}
		flipped.Steps[i] = step
	}
	return flipped
}

type fakeTimer struct {
	clk      *fakeClock
	deadline time.Duration
	ch       chan time.Time
	stopped  bool
	fired    bool
}

func (ft *fakeTimer) C() <-chan time.Time { return ft.ch }

func (ft *fakeTimer) Stop() bool {
	ft.clk.mu.Lock()
	defer ft.clk.mu.Unlock()
	if ft.stopped || ft.fired {
		return false
	}
	ft.stopped = true
	return true
}

type fakeClock struct {
	mu          sync.Mutex
	now         time.Duration
	timers      []*fakeTimer
	timerNotify chan struct{}
}

func newFakeClock() *fakeClock {
	return &fakeClock{timerNotify: make(chan struct{}, 64)}
}

func (c *fakeClock) NewTimer(d time.Duration) timer {
	c.mu.Lock()
	ft := &fakeTimer{
		clk:      c,
		deadline: c.now + d,
		ch:       make(chan time.Time, 1),
	}
	if d <= 0 {
		ft.fired = true
		ft.ch <- time.Unix(0, int64(c.now))
	} else {
		c.timers = append(c.timers, ft)
	}
	c.mu.Unlock()
	select {
	case c.timerNotify <- struct{}{}:
	default:
	}
	return ft
}

func (c *fakeClock) activeTimers() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	n := 0
	for _, ft := range c.timers {
		if !ft.stopped && !ft.fired {
			n++
		}
	}
	return n
}

func (c *fakeClock) waitActiveTimers(t *testing.T, want int) {
	t.Helper()
	deadline := time.After(5 * time.Second)
	for {
		if c.activeTimers() >= want {
			return
		}
		select {
		case <-c.timerNotify:
		case <-deadline:
			t.Fatalf("timed out waiting for %d active timers (have %d)", want, c.activeTimers())
		}
	}
}

func (c *fakeClock) Advance(d time.Duration) int {
	c.mu.Lock()
	c.now += d
	now := c.now
	var toFire []*fakeTimer
	for _, ft := range c.timers {
		if !ft.stopped && !ft.fired && ft.deadline <= now {
			ft.fired = true
			toFire = append(toFire, ft)
		}
	}
	c.mu.Unlock()
	for _, ft := range toFire {
		ft.ch <- time.Unix(0, int64(now))
	}
	return len(toFire)
}

type frameCaptureWriter struct {
	mu     sync.Mutex
	buf    []byte
	lines  []string
	lineCh chan string
}

func newFrameCaptureWriter() *frameCaptureWriter {
	return &frameCaptureWriter{lineCh: make(chan string, 128)}
}

func (w *frameCaptureWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	w.buf = append(w.buf, p...)
	var emitted []string
	for {
		idx := bytes.IndexByte(w.buf, '\n')
		if idx < 0 {
			break
		}
		line := string(w.buf[:idx])
		w.buf = w.buf[idx+1:]
		w.lines = append(w.lines, line)
		emitted = append(emitted, line)
	}
	w.mu.Unlock()
	for _, line := range emitted {
		w.lineCh <- line
	}
	return len(p), nil
}

func (w *frameCaptureWriter) snapshot() []string {
	w.mu.Lock()
	defer w.mu.Unlock()
	out := make([]string, len(w.lines))
	copy(out, w.lines)
	return out
}

func generateRepeatPayloadFrame(t *testing.T, id json.RawMessage, method string, targetBytes int) string {
	t.Helper()
	base := fmt.Sprintf(`{"jsonrpc":"2.0","id":%s,"method":%q,"params":{"payload":""}}`, string(bytes.TrimSpace(id)), method)
	pad := targetBytes - len(base)
	if pad < 0 {
		pad = 0
	}
	return fmt.Sprintf(`{"jsonrpc":"2.0","id":%s,"method":%q,"params":{"payload":"%s"}}`, string(bytes.TrimSpace(id)), method, strings.Repeat("a", pad))
}

func assertJSONSubset(t *testing.T, actual, expected any, path string) {
	t.Helper()
	switch exp := expected.(type) {
	case map[string]any:
		act, ok := actual.(map[string]any)
		if !ok {
			t.Fatalf("%s: got %T (%v), want object", path, actual, actual)
		}
		for k, v := range exp {
			av, exists := act[k]
			if !exists {
				t.Fatalf("%s.%s: missing in actual %v", path, k, act)
			}
			assertJSONSubset(t, av, v, path+"."+k)
		}
	case []any:
		act, ok := actual.([]any)
		if !ok {
			t.Fatalf("%s: got %T (%v), want array", path, actual, actual)
		}
		if len(act) != len(exp) {
			t.Fatalf("%s: array len = %d, want %d (%v vs %v)", path, len(act), len(exp), act, exp)
		}
		for i := range exp {
			assertJSONSubset(t, act[i], exp[i], fmt.Sprintf("%s[%d]", path, i))
		}
	default:
		if actual != expected {
			t.Fatalf("%s: got %#v, want %#v", path, actual, expected)
		}
	}
}

func TestSharedProtocolFixtures(t *testing.T) {
	casesDir := filepath.Join("..", "..", "protocol", "gateway-plugins", "v1", "cases")
	entries, err := os.ReadDir(casesDir)
	if err != nil {
		t.Fatalf("failed to read fixtures directory %s: %v", casesDir, err)
	}

	var files []string
	for _, entry := range entries {
		if !entry.IsDir() && strings.HasSuffix(entry.Name(), ".json") {
			files = append(files, entry.Name())
		}
	}
	if len(files) == 0 {
		t.Fatalf("no fixture JSON files found in %s", casesDir)
	}
	sort.Strings(files)

	seenFlippable := make(map[string]bool, len(gatewayFlippableFixtures))
	seenSkipped := make(map[string]bool, len(gatewayOnlySkippedFixtures))
	pluginCount := 0

	for _, name := range files {
		fullPath := filepath.Join(casesDir, name)
		data, err := os.ReadFile(fullPath)
		if err != nil {
			t.Fatalf("failed to read %s: %v", fullPath, err)
		}
		var fc fixtureCase
		if err := json.Unmarshal(data, &fc); err != nil {
			t.Fatalf("failed to decode %s: %v", fullPath, err)
		}

		t.Run(fc.ID, func(t *testing.T) {
			disp, reason, err := classifyFixture(fc)
			if err != nil {
				t.Fatal(err)
			}
			switch disp {
			case dispositionRunPlugin:
				pluginCount++
				if err := executePluginFixture(t, fc); err != nil {
					t.Fatal(err)
				}
			case dispositionRunFlipped:
				seenFlippable[fc.ID] = true
				if err := executePluginFixture(t, flipFixtureForPlugin(fc)); err != nil {
					t.Fatal(err)
				}
			case dispositionSkipGatewayOnly:
				seenSkipped[fc.ID] = true
				t.Skipf("gateway-only fixture: %s", reason)
			}
		})
	}

	if pluginCount == 0 {
		t.Fatalf("no role=plugin fixtures found in %s", casesDir)
	}
	for id := range gatewayFlippableFixtures {
		if !seenFlippable[id] {
			t.Fatalf("expected flippable gateway fixture %q not found in %s", id, casesDir)
		}
	}
	for id := range gatewayOnlySkippedFixtures {
		if !seenSkipped[id] {
			t.Fatalf("expected skipped gateway-only fixture %q not found in %s", id, casesDir)
		}
	}
}

func TestFixtureGuardsFailOnUnknownActionAndUnclassifiedGatewayCase(t *testing.T) {
	t.Run("unclassified_gateway_fixture", func(t *testing.T) {
		fc := fixtureCase{
			ID:   "99-unclassified-gateway-case",
			Role: "gateway",
		}
		_, _, err := classifyFixture(fc)
		if err == nil {
			t.Fatalf("expected error for unclassified gateway fixture, got nil")
		}
		if !strings.Contains(err.Error(), "unclassified gateway-role fixture") {
			t.Fatalf("unexpected error: %v", err)
		}
	})

	t.Run("unknown_step_action", func(t *testing.T) {
		fc := fixtureCase{
			ID:               "99-unknown-action",
			Role:             "plugin",
			Initialized:      true,
			ExpectedPluginID: "demo-plugin",
			Steps: []fixtureStep{
				{Action: "unknown_future_action"},
			},
		}
		err := executePluginFixture(t, fc)
		if err == nil {
			t.Fatalf("expected error for unknown fixture action, got nil")
		}
		if !strings.Contains(err.Error(), "unknown step action") {
			t.Fatalf("unexpected error: %v", err)
		}
	})
}

type deferredEntry struct {
	completeCh chan any
	doneCh     chan struct{}
	cancelled  bool
}

type recordedOutcome struct {
	id        json.RawMessage
	status    string
	result    json.RawMessage
	errorCode int
}

func executePluginFixture(t *testing.T, fc fixtureCase) error {
	t.Helper()

	pluginID := fc.ExpectedPluginID
	if pluginID == "" {
		pluginID = "demo-plugin"
	}
	pluginVersion := fc.PluginVersion
	if pluginVersion == "" {
		pluginVersion = "0.1.0"
	}
	var caps Capabilities
	if fc.PluginCapabilities != nil {
		caps.Required = fc.PluginCapabilities.Required
		caps.Optional = fc.PluginCapabilities.Optional
	}

	inR, inW := io.Pipe()
	out := newFrameCaptureWriter()
	clk := newFakeClock()

	p, err := NewPlugin(Options{
		Reader:        inR,
		Writer:        out,
		PluginID:      pluginID,
		PluginVersion: pluginVersion,
		Capabilities:  caps,
		Logger:        io.Discard,
	})
	if err != nil {
		return fmt.Errorf("NewPlugin: %w", err)
	}
	if fc.Initialized {
		p.setInitializedForTest(nil)
	}
	p.setClockForTest(clk)

	nextIDCh := make(chan json.RawMessage, 32)
	p.setNextIDForTest(func() (json.RawMessage, error) {
		select {
		case id := <-nextIDCh:
			return id, nil
		default:
			return nil, errors.New("unexpected outgoing request without queued fixture id")
		}
	})

	handledCh := make(chan Message, 64)
	p.onMessageHandled = func(msg Message) {
		handledCh <- msg
	}

	cleanupCh := make(chan struct{})
	var deferredMu sync.Mutex
	deferred := make(map[string]*deferredEntry)
	nextDeferredKey := make(chan string, 16)
	deferredStarted := make(chan string, 16)

	// Fixture runner overrides protocol.ping only in tests to support the test-only "defer": true convention.
	p.setPingHandlerForTest(func(ctx context.Context, params json.RawMessage) (any, error) {
		fields, ok := parseParamsObject(params)
		if ok {
			if rawDefer, hasDefer := fields["defer"]; hasDefer && bytes.Equal(bytes.TrimSpace(rawDefer), []byte("true")) {
				key := <-nextDeferredKey
				entry := &deferredEntry{
					completeCh: make(chan any, 1),
					doneCh:     make(chan struct{}),
				}
				deferredMu.Lock()
				deferred[key] = entry
				deferredMu.Unlock()
				deferredStarted <- key
				defer close(entry.doneCh)
				select {
				case res := <-entry.completeCh:
					return res, nil
				case <-cleanupCh:
					return nil, ctx.Err()
				}
			}
		}
		return defaultPingHandler(ctx, params)
	})

	runDone := make(chan RunResult, 1)
	go func() {
		runDone <- p.Run()
	}()

	inClosed := false
	closeInput := func() {
		if !inClosed {
			inClosed = true
			_ = inW.Close()
		}
	}
	defer func() {
		close(cleanupCh)
		closeInput()
		<-runDone
	}()

	waitLine := func(stepDesc string) (string, error) {
		select {
		case line := <-out.lineCh:
			return line, nil
		case <-time.After(5 * time.Second):
			return "", fmt.Errorf("timed out waiting for sent frame after %s", stepDesc)
		}
	}
	waitHandled := func(stepDesc string) error {
		select {
		case <-handledCh:
			return nil
		case <-time.After(5 * time.Second):
			return fmt.Errorf("timed out waiting for message dispatch after %s", stepDesc)
		}
	}
	waitRunDone := func(stepDesc string) (RunResult, error) {
		select {
		case res := <-runDone:
			// Re-insert so defer can also read it.
			runDone <- res
			return res, nil
		case <-time.After(5 * time.Second):
			return RunResult{}, fmt.Errorf("timed out waiting for plugin exit after %s", stepDesc)
		}
	}

	var outcomesMu sync.Mutex
	var outcomes []recordedOutcome
	outcomeCh := make(chan recordedOutcome, 64)
	activeOutgoing := make(map[string]context.CancelFunc)
	var callWG sync.WaitGroup

	waitOutcome := func(stepDesc string) error {
		select {
		case oc := <-outcomeCh:
			outcomesMu.Lock()
			outcomes = append(outcomes, oc)
			outcomesMu.Unlock()
			if key, err := RequestIDKey(oc.id); err == nil {
				delete(activeOutgoing, key)
			}
			return nil
		case <-time.After(5 * time.Second):
			return fmt.Errorf("timed out waiting for call outcome after %s", stepDesc)
		}
	}

	for i, step := range fc.Steps {
		desc := fmt.Sprintf("step[%d] (%s)", i, step.Action)
		switch step.Action {
		case "receive_line":
			if err := feedFixtureLine(step.Raw, inW, desc, p, deferred, &deferredMu, nextDeferredKey, deferredStarted, activeOutgoing, waitLine, waitHandled, waitOutcome, waitRunDone); err != nil {
				return err
			}
		case "receive_chunk":
			if _, err := io.WriteString(inW, step.Raw); err != nil {
				return fmt.Errorf("%s: write chunk: %w", desc, err)
			}
		case "receive_generated_frame":
			if step.Generator == nil || step.Generator.Type != "repeat_payload" {
				return fmt.Errorf("%s: unsupported generator %+v", desc, step.Generator)
			}
			line := generateRepeatPayloadFrame(t, step.Generator.ID, step.Generator.Method, step.Generator.TargetBytes)
			if len(line) > MaxFrameBytes {
				if _, err := io.WriteString(inW, line+"\n"); err != nil {
					return fmt.Errorf("%s: write oversized frame: %w", desc, err)
				}
				if _, err := waitRunDone(desc); err != nil {
					return err
				}
			} else {
				if err := feedFixtureLine(line, inW, desc, p, deferred, &deferredMu, nextDeferredKey, deferredStarted, activeOutgoing, waitLine, waitHandled, waitOutcome, waitRunDone); err != nil {
					return err
				}
			}
		case "send_request":
			idKey, err := RequestIDKey(step.ID)
			if err != nil {
				return fmt.Errorf("%s: invalid send_request id %s: %w", desc, string(step.ID), err)
			}
			nextIDCh <- cloneBytes(bytes.TrimSpace(step.ID))
			ctx, cancel := context.WithCancel(context.Background())
			activeOutgoing[idKey] = cancel
			timersBefore := clk.activeTimers()
			var callOpts []CallOptions
			if step.TimeoutMs != nil {
				callOpts = append(callOpts, CallOptions{Timeout: time.Duration(*step.TimeoutMs) * time.Millisecond})
			}
			var params any
			if len(bytes.TrimSpace(step.Params)) > 0 {
				params = json.RawMessage(cloneBytes(step.Params))
			}
			callID := cloneBytes(bytes.TrimSpace(step.ID))
			method := step.Method
			callWG.Add(1)
			go func() {
				defer callWG.Done()
				res, callErr := p.Call(ctx, method, params, callOpts...)
				if callErr != nil {
					var rpcErr *RPCError
					code := 0
					if errors.As(callErr, &rpcErr) {
						code = rpcErr.Code
					}
					outcomeCh <- recordedOutcome{id: callID, status: "rejected", errorCode: code}
					return
				}
				outcomeCh <- recordedOutcome{id: callID, status: "resolved", result: res}
			}()
			if _, err := waitLine(desc); err != nil {
				return err
			}
			clk.waitActiveTimers(t, timersBefore+1)
		case "send_cancel":
			idKey, err := RequestIDKey(step.ID)
			if err != nil {
				return fmt.Errorf("%s: invalid send_cancel id: %w", desc, err)
			}
			if cancel, ok := activeOutgoing[idKey]; ok {
				delete(activeOutgoing, idKey)
				cancel()
				if err := waitOutcome(desc); err != nil {
					return err
				}
				if _, err := waitLine(desc); err != nil {
					return err
				}
			}
		case "complete_handler":
			idKey, err := RequestIDKey(step.ID)
			if err != nil {
				return fmt.Errorf("%s: invalid complete_handler id: %w", desc, err)
			}
			deferredMu.Lock()
			entry, ok := deferred[idKey]
			wasCancelled := ok && entry.cancelled
			deferredMu.Unlock()
			if !ok {
				return fmt.Errorf("%s: no deferred handler for id %s", desc, string(step.ID))
			}
			entry.completeCh <- json.RawMessage(cloneBytes(step.Result))
			select {
			case <-entry.doneCh:
			case <-time.After(5 * time.Second):
				return fmt.Errorf("%s: timed out waiting for deferred handler completion", desc)
			}
			if !wasCancelled {
				if _, err := waitLine(desc); err != nil {
					return err
				}
			}
		case "advance_clock":
			fired := clk.Advance(time.Duration(step.Ms) * time.Millisecond)
			for k := 0; k < fired; k++ {
				if err := waitOutcome(desc); err != nil {
					return err
				}
				if _, err := waitLine(desc); err != nil {
					return err
				}
			}
		case "eof":
			closeInput()
			if _, err := waitRunDone(desc); err != nil {
				return err
			}
			callWG.Wait()
			for len(outcomeCh) > 0 {
				if err := waitOutcome(desc); err != nil {
					return err
				}
			}
		default:
			return fmt.Errorf("unknown step action %q in %s", step.Action, fc.ID)
		}
	}

	// Verify connection state expectation.
	switch fc.Expect.Connection {
	case "closed":
		if _, err := waitRunDone("final connection check"); err != nil {
			return fmt.Errorf("expected connection closed, but plugin is still running: %w", err)
		}
	case "open":
		select {
		case res := <-runDone:
			runDone <- res
			return fmt.Errorf("expected connection open, but plugin closed with %v (%v)", res.Reason, res.Err)
		default:
		}
	default:
		return fmt.Errorf("unknown expected connection state %q", fc.Expect.Connection)
	}

	// Verify sent frames in exact order.
	assertSentFrameLines(t, out.snapshot(), fc.Expect.SentFrames)

	// Verify outgoing call outcomes if expected.
	if len(fc.Expect.Outcomes) > 0 {
		outcomesMu.Lock()
		gotOutcomes := append([]recordedOutcome(nil), outcomes...)
		outcomesMu.Unlock()
		if len(gotOutcomes) != len(fc.Expect.Outcomes) {
			return fmt.Errorf("outcomes count = %d, want %d", len(gotOutcomes), len(fc.Expect.Outcomes))
		}
		for i, exp := range fc.Expect.Outcomes {
			got := gotOutcomes[i]
			gotKey, _ := RequestIDKey(got.id)
			expKey, _ := RequestIDKey(exp.ID)
			if gotKey != expKey {
				return fmt.Errorf("outcomes[%d].id = %s, want %s", i, string(got.id), string(exp.ID))
			}
			if got.status != exp.Status {
				return fmt.Errorf("outcomes[%d].status = %q, want %q", i, got.status, exp.Status)
			}
			if exp.Status == "rejected" && exp.ErrorCode != nil && got.errorCode != *exp.ErrorCode {
				return fmt.Errorf("outcomes[%d].errorCode = %d, want %d", i, got.errorCode, *exp.ErrorCode)
			}
			if exp.Status == "resolved" && len(bytes.TrimSpace(exp.Result)) > 0 {
				var actObj, expObj any
				if err := json.Unmarshal(got.result, &actObj); err != nil {
					return fmt.Errorf("outcomes[%d] decode actual result: %w", i, err)
				}
				if err := json.Unmarshal(exp.Result, &expObj); err != nil {
					return fmt.Errorf("outcomes[%d] decode expected result: %w", i, err)
				}
				assertJSONSubset(t, actObj, expObj, fmt.Sprintf("outcomes[%d].result", i))
			}
		}
	}

	// Verify granted capabilities if expected.
	if fc.Expect.GrantedCapabilities != nil {
		gotCaps := p.GrantedCapabilities()
		if !reflect.DeepEqual(gotCaps, fc.Expect.GrantedCapabilities) {
			return fmt.Errorf("grantedCapabilities = %v, want %v", gotCaps, fc.Expect.GrantedCapabilities)
		}
	}

	return nil
}

func feedFixtureLine(
	raw string,
	inW io.Writer,
	desc string,
	p *Plugin,
	deferred map[string]*deferredEntry,
	deferredMu *sync.Mutex,
	nextDeferredKey chan string,
	deferredStarted chan string,
	activeOutgoing map[string]context.CancelFunc,
	waitLine func(string) (string, error),
	waitHandled func(string) error,
	waitOutcome func(string) error,
	waitRunDone func(string) (RunResult, error),
) error {
	lineBytes := []byte(raw)
	if len(lineBytes) > 0 && lineBytes[len(lineBytes)-1] == '\r' {
		lineBytes = lineBytes[:len(lineBytes)-1]
	}
	if isBlankLine(lineBytes) {
		_, err := io.WriteString(inW, raw+"\n")
		return err
	}
	if !json.Valid(lineBytes) {
		if _, err := io.WriteString(inW, raw+"\n"); err != nil {
			return err
		}
		if _, err := waitLine(desc); err != nil {
			return err
		}
		_, err := waitRunDone(desc)
		return err
	}

	msg, invalid := parseEnvelope(lineBytes)
	if invalid != nil {
		if _, err := io.WriteString(inW, raw+"\n"); err != nil {
			return err
		}
		_, err := waitLine(desc)
		return err
	}

	isDeferred := false
	var deferredKey string
	if msg.Kind == KindRequest && msg.Method == MethodPing && p.Initialized() {
		if fields, ok := parseParamsObject(msg.Params); ok {
			if rawDefer, hasDefer := fields["defer"]; hasDefer && bytes.Equal(bytes.TrimSpace(rawDefer), []byte("true")) {
				isDeferred = true
				deferredKey, _ = RequestIDKey(msg.ID)
				nextDeferredKey <- deferredKey
			}
		}
	}

	var cancelHitsDeferred bool
	var cancelDeferredKey string
	if msg.Kind == KindNotification && msg.Method == MethodCancel {
		if rawID, _, ok := parseCancelParams(msg.Params); ok {
			if key, err := RequestIDKey(rawID); err == nil {
				deferredMu.Lock()
				if entry, exists := deferred[key]; exists && !entry.cancelled {
					cancelHitsDeferred = true
					cancelDeferredKey = key
				}
				deferredMu.Unlock()
			}
		}
	}

	isUnsupportedInit := false
	if msg.Kind == KindRequest && msg.Method == MethodInitialize && !p.Initialized() {
		if _, code, _ := parseInitializeParams(msg.Params); code == ErrCodeUnsupportedAPIVersion {
			isUnsupportedInit = true
		}
	}

	isExitAfterInit := msg.Kind == KindNotification && msg.Method == MethodExit && p.Initialized()

	var matchedOutgoingKey string
	if msg.Kind == KindSuccess || (msg.Kind == KindError && !isJSONNull(msg.ID)) {
		if key, err := RequestIDKey(msg.ID); err == nil {
			if _, exists := activeOutgoing[key]; exists {
				matchedOutgoingKey = key
			}
		}
	}

	if _, err := io.WriteString(inW, raw+"\n"); err != nil {
		return err
	}

	if err := waitHandled(desc); err != nil {
		return err
	}

	switch {
	case isDeferred:
		select {
		case gotKey := <-deferredStarted:
			if gotKey != deferredKey {
				return fmt.Errorf("%s: deferred key = %q, want %q", desc, gotKey, deferredKey)
			}
		case <-time.After(5 * time.Second):
			return fmt.Errorf("%s: timed out waiting for deferred handler start", desc)
		}
	case isUnsupportedInit:
		if _, err := waitLine(desc); err != nil {
			return err
		}
		if _, err := waitRunDone(desc); err != nil {
			return err
		}
	case isExitAfterInit:
		if _, err := waitRunDone(desc); err != nil {
			return err
		}
	case msg.Kind == KindRequest:
		if _, err := waitLine(desc); err != nil {
			return err
		}
	case cancelHitsDeferred:
		deferredMu.Lock()
		if entry, exists := deferred[cancelDeferredKey]; exists {
			entry.cancelled = true
		}
		deferredMu.Unlock()
		if _, err := waitLine(desc); err != nil {
			return err
		}
	case matchedOutgoingKey != "":
		delete(activeOutgoing, matchedOutgoingKey)
		if err := waitOutcome(desc); err != nil {
			return err
		}
	}
	return nil
}

func assertSentFrameLines(t *testing.T, lines []string, expected []json.RawMessage) {
	t.Helper()
	if len(lines) != len(expected) {
		t.Fatalf("sent %d frames (%v), want %d", len(lines), lines, len(expected))
	}
	for i := range expected {
		var actObj, expObj any
		if err := json.Unmarshal([]byte(lines[i]), &actObj); err != nil {
			t.Fatalf("frame %d invalid JSON %q: %v", i, lines[i], err)
		}
		if err := json.Unmarshal(expected[i], &expObj); err != nil {
			t.Fatalf("expected frame %d invalid JSON: %v", i, err)
		}
		assertJSONSubset(t, actObj, expObj, fmt.Sprintf("sentFrames[%d]", i))
	}
}
