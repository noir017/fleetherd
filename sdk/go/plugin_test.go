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
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

type manualContext struct {
	done chan struct{}
	mu   sync.Mutex
	err  error
}

func newManualContext() *manualContext {
	return &manualContext{done: make(chan struct{})}
}

func (c *manualContext) Deadline() (time.Time, bool) { return time.Time{}, false }
func (c *manualContext) Done() <-chan struct{}       { return c.done }
func (c *manualContext) Err() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.err
}
func (c *manualContext) Value(any) any { return nil }
func (c *manualContext) cancelWith(err error) {
	c.mu.Lock()
	if c.err == nil {
		c.err = err
		close(c.done)
	}
	c.mu.Unlock()
}

type testHarness struct {
	t         *testing.T
	plugin    *Plugin
	inW       *io.PipeWriter
	out       *frameCaptureWriter
	logBuf    *syncBuffer
	clk       *fakeClock
	handledCh chan Message
	runDone   chan RunResult
	inClosed  bool
}

type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func newTestHarness(t *testing.T, initialized bool, handlers map[string]Handler) *testHarness {
	t.Helper()
	inR, inW := io.Pipe()
	out := newFrameCaptureWriter()
	logBuf := &syncBuffer{}
	clk := newFakeClock()

	p, err := NewPlugin(Options{
		Reader:        inR,
		Writer:        out,
		PluginID:      "demo-plugin",
		PluginVersion: "0.2.0",
		Capabilities: Capabilities{
			Required: []string{"events.topics"},
			Optional: []string{"ui.webview"},
		},
		Logger:   logBuf,
		Handlers: handlers,
	})
	if err != nil {
		t.Fatalf("NewPlugin: %v", err)
	}
	if initialized {
		p.setInitializedForTest([]string{"events.topics"})
	}
	p.setClockForTest(clk)

	handledCh := make(chan Message, 128)
	p.onMessageHandled = func(msg Message) {
		handledCh <- msg
	}

	h := &testHarness{
		t:         t,
		plugin:    p,
		inW:       inW,
		out:       out,
		logBuf:    logBuf,
		clk:       clk,
		handledCh: handledCh,
		runDone:   make(chan RunResult, 1),
	}
	go func() {
		h.runDone <- p.Run()
	}()
	t.Cleanup(func() {
		h.closeInput()
		<-h.runDone
	})
	return h
}

func (h *testHarness) closeInput() {
	if !h.inClosed {
		h.inClosed = true
		_ = h.inW.Close()
	}
}

func (h *testHarness) sendLine(line string) {
	h.t.Helper()
	if _, err := io.WriteString(h.inW, line+"\n"); err != nil {
		h.t.Fatalf("sendLine: %v", err)
	}
}

func (h *testHarness) nextFrame() map[string]any {
	h.t.Helper()
	select {
	case line := <-h.out.lineCh:
		var obj map[string]any
		if err := json.Unmarshal([]byte(line), &obj); err != nil {
			h.t.Fatalf("decode frame %q: %v", line, err)
		}
		return obj
	case <-time.After(5 * time.Second):
		h.t.Fatalf("timed out waiting for frame")
		return nil
	}
}

func (h *testHarness) nextRawFrame() string {
	h.t.Helper()
	select {
	case line := <-h.out.lineCh:
		return line
	case <-time.After(5 * time.Second):
		h.t.Fatalf("timed out waiting for raw frame")
		return ""
	}
}

func (h *testHarness) waitHandled() Message {
	h.t.Helper()
	select {
	case msg := <-h.handledCh:
		return msg
	case <-time.After(5 * time.Second):
		h.t.Fatalf("timed out waiting for handled message")
		return Message{}
	}
}

func (h *testHarness) waitRunDone() RunResult {
	h.t.Helper()
	select {
	case res := <-h.runDone:
		h.runDone <- res
		return res
	case <-time.After(5 * time.Second):
		h.t.Fatalf("timed out waiting for Run to return")
		return RunResult{}
	}
}

func TestRegistrationAndConfigValidation(t *testing.T) {
	validOpts := func() Options {
		return Options{
			Reader:        strings.NewReader(""),
			Writer:        io.Discard,
			PluginID:      "demo-plugin",
			PluginVersion: "1.0.0",
			Capabilities: Capabilities{
				Required: []string{"events.topics"},
				Optional: []string{"ui.webview"},
			},
		}
	}

	cases := []struct {
		name    string
		mutate  func(*Options)
		wantErr error
	}{
		{"nil_reader", func(o *Options) { o.Reader = nil }, ErrInvalidConfig},
		{"nil_writer", func(o *Options) { o.Writer = nil }, ErrInvalidConfig},
		{"invalid_plugin_id_uppercase", func(o *Options) { o.PluginID = "DemoPlugin" }, ErrInvalidConfig},
		{"invalid_plugin_id_short", func(o *Options) { o.PluginID = "a" }, ErrInvalidConfig},
		{"empty_version", func(o *Options) { o.PluginVersion = "" }, ErrInvalidConfig},
		{"invalid_required_cap", func(o *Options) { o.Capabilities.Required = []string{"Bad.Cap"} }, ErrInvalidConfig},
		{"invalid_optional_cap", func(o *Options) { o.Capabilities.Optional = []string{"events..topics"} }, ErrInvalidConfig},
		{"reserved_protocol_method", func(o *Options) {
			o.Handlers = map[string]Handler{"protocol.custom": func(context.Context, json.RawMessage) (any, error) { return nil, nil }}
		}, ErrReservedMethod},
		{"invalid_method_single_segment", func(o *Options) {
			o.Handlers = map[string]Handler{"ping": func(context.Context, json.RawMessage) (any, error) { return nil, nil }}
		}, ErrInvalidHandler},
		{"nil_handler_in_options", func(o *Options) {
			o.Handlers = map[string]Handler{"demo.echo": nil}
		}, ErrInvalidHandler},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			opts := validOpts()
			tc.mutate(&opts)
			_, err := NewPlugin(opts)
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("NewPlugin error = %v, want %v", err, tc.wantErr)
			}
		})
	}

	t.Run("duplicate_and_post_start_registration", func(t *testing.T) {
		p, err := NewPlugin(validOpts())
		if err != nil {
			t.Fatalf("NewPlugin: %v", err)
		}
		noop := func(context.Context, json.RawMessage) (any, error) { return nil, nil }
		if err := p.Handle("demo.echo", noop); err != nil {
			t.Fatalf("first Handle: %v", err)
		}
		if err := p.Handle("demo.echo", noop); !errors.Is(err, ErrDuplicateHandler) {
			t.Fatalf("duplicate Handle error = %v, want ErrDuplicateHandler", err)
		}
		if err := p.Handle("protocol.ping", noop); !errors.Is(err, ErrReservedMethod) {
			t.Fatalf("protocol.* Handle error = %v, want ErrReservedMethod", err)
		}
		_ = p.Run()
		if err := p.Handle("demo.other", noop); !errors.Is(err, ErrAlreadyStarted) {
			t.Fatalf("post-Run Handle error = %v, want ErrAlreadyStarted", err)
		}
		res := p.Run()
		if !errors.Is(res.Err, ErrAlreadyStarted) {
			t.Fatalf("second Run error = %v, want ErrAlreadyStarted", res.Err)
		}
	})
}

func TestHandshakeRecoveryAndPreInitRules(t *testing.T) {
	h := newTestHarness(t, false, map[string]Handler{
		"demo.info": func(ctx context.Context, _ json.RawMessage) (any, error) {
			return map[string]any{"ok": true}, nil
		},
	})

	// Outgoing Call before handshake must fail locally with -32001 and write 0 bytes.
	if _, err := h.plugin.Call(context.Background(), "protocol.ping", nil); err == nil {
		t.Fatalf("expected error from Call before handshake")
	} else {
		var rpcErr *RPCError
		if !errors.As(err, &rpcErr) || rpcErr.Code != ErrCodeNotInitialized {
			t.Fatalf("Call before handshake err = %v, want RPCError -32001", err)
		}
	}
	if len(h.out.snapshot()) != 0 {
		t.Fatalf("expected 0 frames written before handshake, got %v", h.out.snapshot())
	}

	// protocol.exit before handshake must be ignored (connection stays open).
	h.sendLine(`{"jsonrpc":"2.0","method":"protocol.exit","params":{}}`)
	h.waitHandled()

	// Non-initialize request before handshake gets -32001.
	h.sendLine(`{"jsonrpc":"2.0","id":1,"method":"demo.info","params":{}}`)
	h.waitHandled()
	f1 := h.nextFrame()
	if got := f1["error"].(map[string]any)["code"]; got != float64(ErrCodeNotInitialized) {
		t.Fatalf("pre-handshake error code = %v, want -32001", got)
	}

	// Invalid initialize params gets -32602 and keeps connection open for retry.
	h.sendLine(`{"jsonrpc":"2.0","id":2,"method":"protocol.initialize","params":{"apiVersion":1,"pluginId":"INVALID","gatewayVersion":"4.1.1","capabilities":{"available":[]}}}`)
	h.waitHandled()
	f2 := h.nextFrame()
	if got := f2["error"].(map[string]any)["code"]; got != float64(ErrCodeInvalidParams) {
		t.Fatalf("invalid init params code = %v, want -32602", got)
	}

	// Valid initialize succeeds and stores config & gatewayVersion.
	h.sendLine(`{"jsonrpc":"2.0","id":3,"method":"protocol.initialize","params":{"apiVersion":1,"pluginId":"demo-plugin","gatewayVersion":"4.2.0","capabilities":{"available":["events.topics"]},"config":{"mode":"strict","limit":5}}}`)
	h.waitHandled()
	f3 := h.nextFrame()
	if f3["result"] == nil {
		t.Fatalf("expected initialize result, got %v", f3)
	}

	// Duplicate initialize before protocol.initialized gets -32600.
	h.sendLine(`{"jsonrpc":"2.0","id":4,"method":"protocol.initialize","params":{"apiVersion":1,"pluginId":"demo-plugin","gatewayVersion":"4.2.0","capabilities":{"available":["events.topics"]}}}`)
	h.waitHandled()
	f4 := h.nextFrame()
	if got := f4["error"].(map[string]any)["code"]; got != float64(ErrCodeInvalidRequest) {
		t.Fatalf("duplicate initialize code = %v, want -32600", got)
	}

	// Still not initialized until protocol.initialized arrives.
	if h.plugin.Initialized() {
		t.Fatalf("plugin should not be initialized before protocol.initialized")
	}

	// Send protocol.initialized.
	h.sendLine(`{"jsonrpc":"2.0","method":"protocol.initialized","params":{"grantedCapabilities":["ui.webview","events.topics"]}}`)
	h.waitHandled()

	if !h.plugin.Initialized() {
		t.Fatalf("plugin should be initialized after protocol.initialized")
	}
	wantCaps := []string{"events.topics", "ui.webview"}
	if got := h.plugin.GrantedCapabilities(); !reflect.DeepEqual(got, wantCaps) {
		t.Fatalf("GrantedCapabilities = %v, want %v", got, wantCaps)
	}
	if !h.plugin.HasCapability("events.topics") || h.plugin.HasCapability("storage.kv") {
		t.Fatalf("HasCapability mismatch")
	}
	if got := h.plugin.GatewayVersion(); got != "4.2.0" {
		t.Fatalf("GatewayVersion = %q, want 4.2.0", got)
	}
	var cfg map[string]any
	if err := json.Unmarshal(h.plugin.Config(), &cfg); err != nil {
		t.Fatalf("unmarshal Config: %v", err)
	}
	if cfg["mode"] != "strict" || cfg["limit"] != float64(5) {
		t.Fatalf("Config = %v, want mode=strict limit=5", cfg)
	}

	// Duplicate initialize after handshake also returns -32600.
	h.sendLine(`{"jsonrpc":"2.0","id":5,"method":"protocol.initialize","params":{"apiVersion":1,"pluginId":"demo-plugin","gatewayVersion":"4.2.0","capabilities":{"available":[]}}}`)
	h.waitHandled()
	f5 := h.nextFrame()
	if got := f5["error"].(map[string]any)["code"]; got != float64(ErrCodeInvalidRequest) {
		t.Fatalf("post-handshake duplicate initialize code = %v, want -32600", got)
	}
}

func TestInitializeUnsupportedAPIVersionCheckedFirst(t *testing.T) {
	h := newTestHarness(t, false, nil)
	// apiVersion is 2 and all other v1 fields are absent/changed: must still return -32006 and stop.
	h.sendLine(`{"jsonrpc":"2.0","id":1,"method":"protocol.initialize","params":{"apiVersion":2,"futureOnly":true}}`)
	frame := h.nextFrame()
	if got := frame["error"].(map[string]any)["code"]; got != float64(ErrCodeUnsupportedAPIVersion) {
		t.Fatalf("error code = %v, want -32006", got)
	}
	res := h.waitRunDone()
	if res.Reason != StopUnsupportedAPIVersion {
		t.Fatalf("StopReason = %v, want StopUnsupportedAPIVersion", res.Reason)
	}
	if res.ShutdownAcknowledged {
		t.Fatalf("ShutdownAcknowledged = true, want false")
	}
}

func TestReentrantCallInsideHandlerAndConcurrentExecution(t *testing.T) {
	var h *testHarness
	slowEntered := make(chan struct{})
	slowRelease := make(chan struct{})

	h = newTestHarness(t, true, map[string]Handler{
		"demo.slow": func(ctx context.Context, _ json.RawMessage) (any, error) {
			close(slowEntered)
			<-slowRelease
			return map[string]any{"order": "slow"}, nil
		},
		"demo.fast": func(ctx context.Context, _ json.RawMessage) (any, error) {
			return map[string]any{"order": "fast"}, nil
		},
		"demo.reentrant": func(ctx context.Context, _ json.RawMessage) (any, error) {
			raw, err := h.plugin.Call(ctx, "protocol.ping", map[string]any{"payload": "nested"})
			if err != nil {
				return nil, err
			}
			var nested map[string]any
			if err := json.Unmarshal(raw, &nested); err != nil {
				return nil, err
			}
			return map[string]any{"nested": nested}, nil
		},
	})

	// Start slow request 1.
	h.sendLine(`{"jsonrpc":"2.0","id":1,"method":"demo.slow","params":{}}`)
	<-slowEntered

	// Send fast request 2; it must complete before request 1.
	h.sendLine(`{"jsonrpc":"2.0","id":2,"method":"demo.fast","params":{}}`)
	fFast := h.nextFrame()
	if fFast["id"] != float64(2) {
		t.Fatalf("expected id 2 first, got %v", fFast)
	}

	// Send re-entrant request 3 which calls gateway back.
	h.sendLine(`{"jsonrpc":"2.0","id":3,"method":"demo.reentrant","params":{}}`)
	reqFromPlugin := h.nextFrame()
	if reqFromPlugin["method"] != MethodPing {
		t.Fatalf("expected outgoing protocol.ping, got %v", reqFromPlugin)
	}
	reqIDBytes, _ := json.Marshal(reqFromPlugin["id"])
	h.sendLine(`{"jsonrpc":"2.0","id":` + string(reqIDBytes) + `,"result":{"ok":true,"echo":"nested"}}`)

	fReentrant := h.nextFrame()
	if fReentrant["id"] != float64(3) {
		t.Fatalf("expected id 3 reply, got %v", fReentrant)
	}

	// Release slow request 1.
	close(slowRelease)
	fSlow := h.nextFrame()
	if fSlow["id"] != float64(1) {
		t.Fatalf("expected id 1 reply, got %v", fSlow)
	}
}

func TestDistinctIntAndStringIDsAndDuplicateInFlight(t *testing.T) {
	entered := make(chan string, 4)
	releaseInt := make(chan struct{})
	releaseStr := make(chan struct{})

	h := newTestHarness(t, true, map[string]Handler{
		"demo.hold": func(ctx context.Context, params json.RawMessage) (any, error) {
			var p map[string]string
			_ = json.Unmarshal(params, &p)
			tag := p["tag"]
			entered <- tag
			if tag == "int" {
				<-releaseInt
			} else {
				<-releaseStr
			}
			return map[string]any{"tag": tag}, nil
		},
	})

	// 1 (int) and "1" (string) can be in flight simultaneously.
	h.sendLine(`{"jsonrpc":"2.0","id":1,"method":"demo.hold","params":{"tag":"int"}}`)
	if got := <-entered; got != "int" {
		t.Fatalf("entered = %q, want int", got)
	}
	h.sendLine(`{"jsonrpc":"2.0","id":"1","method":"demo.hold","params":{"tag":"str"}}`)
	if got := <-entered; got != "str" {
		t.Fatalf("entered = %q, want str", got)
	}

	// Duplicate in-flight id 1 (int) returns -32600 without affecting original id 1.
	h.sendLine(`{"jsonrpc":"2.0","id":1,"method":"demo.hold","params":{"tag":"dup"}}`)
	fDup := h.nextFrame()
	if fDup["id"] != float64(1) || fDup["error"].(map[string]any)["code"] != float64(ErrCodeInvalidRequest) {
		t.Fatalf("expected -32600 for duplicate id 1, got %v", fDup)
	}

	// Release string "1" first and verify exact string ID echoed.
	close(releaseStr)
	fStr := h.nextFrame()
	if id, ok := fStr["id"].(string); !ok || id != "1" {
		t.Fatalf("expected string id \"1\", got %#v", fStr["id"])
	}

	// Release int 1 and verify exact int ID echoed.
	close(releaseInt)
	fInt := h.nextFrame()
	if id, ok := fInt["id"].(float64); !ok || id != 1 {
		t.Fatalf("expected numeric id 1, got %#v", fInt["id"])
	}
}

func TestCancelReuseIDAndIsolationFromOutgoing(t *testing.T) {
	firstStarted := make(chan struct{})
	firstCancelled := make(chan struct{})
	firstAllowReturn := make(chan struct{})
	firstReturned := make(chan struct{})

	secondStarted := make(chan struct{})
	secondAllowReturn := make(chan struct{})

	var mu sync.Mutex
	invocation := 0

	h := newTestHarness(t, true, map[string]Handler{
		"demo.work": func(ctx context.Context, _ json.RawMessage) (any, error) {
			mu.Lock()
			invocation++
			n := invocation
			mu.Unlock()
			if n == 1 {
				close(firstStarted)
				<-ctx.Done()
				close(firstCancelled)
				<-firstAllowReturn
				defer close(firstReturned)
				return map[string]any{"from": "old-cancelled-handler"}, nil
			}
			close(secondStarted)
			<-secondAllowReturn
			return map[string]any{"from": "new-reused-handler"}, nil
		},
	})

	// Start plugin's own outgoing request with id 1.
	outDone := make(chan struct {
		res json.RawMessage
		err error
	}, 1)
	go func() {
		res, err := h.plugin.Call(context.Background(), "protocol.ping", map[string]any{"payload": "out-1"})
		outDone <- struct {
			res json.RawMessage
			err error
		}{res, err}
	}()
	outReq := h.nextFrame()
	if outReq["id"] != float64(1) {
		t.Fatalf("expected outgoing id 1, got %v", outReq["id"])
	}

	// Gateway sends incoming request with the same id 1.
	h.sendLine(`{"jsonrpc":"2.0","id":1,"method":"demo.work","params":{}}`)
	<-firstStarted

	// Gateway cancels its incoming request id 1.
	h.sendLine(`{"jsonrpc":"2.0","method":"protocol.cancel","params":{"id":1,"reason":"caller_cancelled"}}`)
	fCancel := h.nextFrame()
	if fCancel["id"] != float64(1) || fCancel["error"].(map[string]any)["code"] != float64(ErrCodeRequestCancelled) {
		t.Fatalf("expected -32800 for incoming id 1, got %v", fCancel)
	}
	<-firstCancelled

	// Immediately reuse incoming id 1 for a new request while old handler is still running.
	h.sendLine(`{"jsonrpc":"2.0","id":1,"method":"demo.work","params":{}}`)
	<-secondStarted

	// Let the old cancelled handler finish first; its late result must NOT settle the new request!
	close(firstAllowReturn)
	<-firstReturned

	// Now let the new request finish; it must return its own result.
	close(secondAllowReturn)
	fNew := h.nextFrame()
	resObj, ok := fNew["result"].(map[string]any)
	if !ok || resObj["from"] != "new-reused-handler" {
		t.Fatalf("reused id 1 got %v, want new-reused-handler", fNew)
	}

	// Plugin's outgoing request id 1 must still be alive and resolve when gateway replies!
	h.sendLine(`{"jsonrpc":"2.0","id":1,"result":{"ok":true,"echo":"out-1"}}`)
	outRes := <-outDone
	if outRes.err != nil {
		t.Fatalf("outgoing id 1 unexpectedly failed: %v", outRes.err)
	}

	// Cancelling a non-existent or already-finished id must emit nothing.
	h.sendLine(`{"jsonrpc":"2.0","method":"protocol.cancel","params":{"id":999}}`)
	h.waitHandled()
	h.sendLine(`{"jsonrpc":"2.0","method":"protocol.cancel","params":{"id":1}}`)
	h.waitHandled()
	// Case-sensitive params check: uppercase "ID" and "Payload" must not match.
	h.sendLine(`{"jsonrpc":"2.0","method":"protocol.cancel","params":{"ID":1}}`)
	h.waitHandled()
	h.sendLine(`{"jsonrpc":"2.0","id":50,"method":"protocol.ping","params":{"Payload":"wrong-case"}}`)
	fPing := h.nextFrame()
	pingRes := fPing["result"].(map[string]any)
	if _, hasEcho := pingRes["echo"]; hasEcho {
		t.Fatalf("uppercase Payload should not be echoed, got %v", pingRes)
	}
}

func TestCancelAndCompletionRaceAlwaysEmitsExactlyOneReply(t *testing.T) {
	gates := make(chan chan struct{}, 1)
	h := newTestHarness(t, true, map[string]Handler{
		"demo.race": func(ctx context.Context, _ json.RawMessage) (any, error) {
			g := <-gates
			<-g
			return map[string]any{"ok": true}, nil
		},
	})

	const iterations = 40
	for i := 1; i <= iterations; i++ {
		g := make(chan struct{})
		gates <- g
		idBytes, _ := IntID(int64(i))
		h.sendLine(`{"jsonrpc":"2.0","id":` + string(idBytes) + `,"method":"demo.race","params":{}}`)
		h.waitHandled()
		// Race handler completion against protocol.cancel.
		go close(g)
		h.sendLine(`{"jsonrpc":"2.0","method":"protocol.cancel","params":{"id":` + string(idBytes) + `}}`)
		h.waitHandled()
		frame := h.nextFrame()
		if frame["id"] != float64(i) {
			t.Fatalf("iteration %d: got frame for id %v", i, frame["id"])
		}
	}
	// Send a sentinel ping to ensure no extra second frames were queued for any iteration.
	h.sendLine(`{"jsonrpc":"2.0","id":9999,"method":"protocol.ping","params":{}}`)
	sentinel := h.nextFrame()
	if sentinel["id"] != float64(9999) {
		t.Fatalf("unexpected extra frame before sentinel: %v", sentinel)
	}
}

func TestHandlerErrorsPanicsGoexitAndEncodingLimits(t *testing.T) {
	h := newTestHarness(t, true, map[string]Handler{
		"demo.plainerr": func(context.Context, json.RawMessage) (any, error) {
			return nil, errors.New("secret-internal-db-password")
		},
		"demo.panic": func(context.Context, json.RawMessage) (any, error) {
			panic("secret-panic-trace")
		},
		"demo.goexit": func(context.Context, json.RawMessage) (any, error) {
			runtime.Goexit()
			return nil, nil
		},
		"demo.rpcerr": func(context.Context, json.RawMessage) (any, error) {
			return nil, NewRPCError(ErrCodePermissionDenied, "access denied", json.RawMessage(`{"scope":"admin"}`))
		},
		"demo.nilresult": func(context.Context, json.RawMessage) (any, error) {
			return nil, nil
		},
		"demo.unmarshalable": func(context.Context, json.RawMessage) (any, error) {
			return make(chan int), nil
		},
		"demo.oversized": func(context.Context, json.RawMessage) (any, error) {
			// 300k U+2028 runes expand when JSON-escaped past MaxFrameBytes.
			return map[string]string{"s": strings.Repeat("\u2028", 300_000)}, nil
		},
	})

	// 1. Plain error -> -32603, no secret on wire, secret in logger.
	h.sendLine(`{"jsonrpc":"2.0","id":1,"method":"demo.plainerr"}`)
	f1 := h.nextFrame()
	err1 := f1["error"].(map[string]any)
	if err1["code"] != float64(ErrCodeInternalError) {
		t.Fatalf("plainerr code = %v, want -32603", err1["code"])
	}
	if strings.Contains(err1["message"].(string), "secret-internal-db-password") {
		t.Fatalf("plainerr leaked internal message on wire: %v", err1)
	}
	if !strings.Contains(h.logBuf.String(), "secret-internal-db-password") {
		t.Fatalf("plainerr detail missing from logger: %q", h.logBuf.String())
	}

	// 2. Panic -> -32603, no secret on wire, secret in logger.
	h.sendLine(`{"jsonrpc":"2.0","id":2,"method":"demo.panic"}`)
	f2 := h.nextFrame()
	err2 := f2["error"].(map[string]any)
	if err2["code"] != float64(ErrCodeInternalError) {
		t.Fatalf("panic code = %v, want -32603", err2["code"])
	}
	if strings.Contains(err2["message"].(string), "secret-panic-trace") {
		t.Fatalf("panic leaked on wire: %v", err2)
	}
	if !strings.Contains(h.logBuf.String(), "secret-panic-trace") {
		t.Fatalf("panic detail missing from logger: %q", h.logBuf.String())
	}

	// 3. runtime.Goexit -> -32603, logged.
	h.sendLine(`{"jsonrpc":"2.0","id":3,"method":"demo.goexit"}`)
	f3 := h.nextFrame()
	if f3["error"].(map[string]any)["code"] != float64(ErrCodeInternalError) {
		t.Fatalf("goexit code = %v, want -32603", f3)
	}
	if !strings.Contains(h.logBuf.String(), "runtime.Goexit") {
		t.Fatalf("goexit log missing: %q", h.logBuf.String())
	}

	// 4. RPCError -> exact code, message, and data.
	h.sendLine(`{"jsonrpc":"2.0","id":4,"method":"demo.rpcerr"}`)
	f4 := h.nextFrame()
	err4 := f4["error"].(map[string]any)
	if err4["code"] != float64(ErrCodePermissionDenied) || err4["message"] != "access denied" {
		t.Fatalf("rpcerr = %v", err4)
	}
	data4, ok := err4["data"].(map[string]any)
	if !ok || data4["scope"] != "admin" {
		t.Fatalf("rpcerr data = %v", err4["data"])
	}

	// 5. Nil result -> result: null.
	h.sendLine(`{"jsonrpc":"2.0","id":5,"method":"demo.nilresult"}`)
	raw5 := h.nextRawFrame()
	if !strings.Contains(raw5, `"result":null`) {
		t.Fatalf("nil result frame = %q, want result:null", raw5)
	}

	// 6. Unmarshalable result -> -32603, connection stays open.
	h.sendLine(`{"jsonrpc":"2.0","id":6,"method":"demo.unmarshalable"}`)
	f6 := h.nextFrame()
	if f6["error"].(map[string]any)["code"] != float64(ErrCodeInternalError) {
		t.Fatalf("unmarshalable code = %v, want -32603", f6)
	}

	// 7. Oversized result -> -32603, connection stays open.
	h.sendLine(`{"jsonrpc":"2.0","id":7,"method":"demo.oversized"}`)
	f7 := h.nextFrame()
	if f7["error"].(map[string]any)["code"] != float64(ErrCodeInternalError) {
		t.Fatalf("oversized result code = %v, want -32603", f7)
	}

	// 8. Subsequent ping still works normally.
	h.sendLine(`{"jsonrpc":"2.0","id":8,"method":"protocol.ping","params":{"payload":"still-alive"}}`)
	f8 := h.nextFrame()
	if f8["result"].(map[string]any)["echo"] != "still-alive" {
		t.Fatalf("post-error ping failed: %v", f8)
	}
}

func TestOutgoingTimeoutCancelDeadlineAndLocalErrors(t *testing.T) {
	h := newTestHarness(t, true, nil)

	// 1. Default 30s timeout via fake clock.
	resCh := make(chan error, 1)
	go func() {
		_, err := h.plugin.Call(context.Background(), "protocol.ping", map[string]any{"payload": "t1"})
		resCh <- err
	}()
	req1 := h.nextFrame()
	h.clk.waitActiveTimers(t, 1)
	h.clk.Advance(29 * time.Second)
	select {
	case err := <-resCh:
		t.Fatalf("default timeout fired early at 29s: %v", err)
	default:
	}
	h.clk.Advance(1 * time.Second)
	err1 := <-resCh
	var rpcErr *RPCError
	if !errors.As(err1, &rpcErr) || rpcErr.Code != ErrCodeRequestTimeout {
		t.Fatalf("default timeout err = %v, want -32002", err1)
	}
	cancel1 := h.nextFrame()
	if cancel1["method"] != MethodCancel || cancel1["params"].(map[string]any)["id"] != req1["id"] || cancel1["params"].(map[string]any)["reason"] != "timeout" {
		t.Fatalf("expected timeout cancel for req1, got %v", cancel1)
	}

	// 2. Custom timeout via CallOptions.
	go func() {
		_, err := h.plugin.Call(context.Background(), "protocol.ping", nil, CallOptions{Timeout: 5 * time.Second})
		resCh <- err
	}()
	req2 := h.nextFrame()
	h.clk.waitActiveTimers(t, 1)
	h.clk.Advance(5 * time.Second)
	err2 := <-resCh
	if !errors.As(err2, &rpcErr) || rpcErr.Code != ErrCodeRequestTimeout {
		t.Fatalf("custom timeout err = %v, want -32002", err2)
	}
	cancel2 := h.nextFrame()
	if cancel2["params"].(map[string]any)["id"] != req2["id"] || cancel2["params"].(map[string]any)["reason"] != "timeout" {
		t.Fatalf("expected timeout cancel for req2, got %v", cancel2)
	}

	// 3. Active caller cancellation via context.WithCancel -> -32800 + reason "caller_cancelled".
	ctx3, cancelCtx3 := context.WithCancel(context.Background())
	go func() {
		_, err := h.plugin.Call(ctx3, "protocol.ping", nil)
		resCh <- err
	}()
	req3 := h.nextFrame()
	h.clk.waitActiveTimers(t, 1)
	cancelCtx3()
	err3 := <-resCh
	if !errors.As(err3, &rpcErr) || rpcErr.Code != ErrCodeRequestCancelled {
		t.Fatalf("caller cancel err = %v, want -32800", err3)
	}
	cancel3 := h.nextFrame()
	if cancel3["params"].(map[string]any)["id"] != req3["id"] || cancel3["params"].(map[string]any)["reason"] != "caller_cancelled" {
		t.Fatalf("expected caller_cancelled for req3, got %v", cancel3)
	}

	// 4. Context DeadlineExceeded -> -32002 + reason "timeout".
	ctx4 := newManualContext()
	go func() {
		_, err := h.plugin.Call(ctx4, "protocol.ping", nil)
		resCh <- err
	}()
	req4 := h.nextFrame()
	h.clk.waitActiveTimers(t, 1)
	ctx4.cancelWith(context.DeadlineExceeded)
	err4 := <-resCh
	if !errors.As(err4, &rpcErr) || rpcErr.Code != ErrCodeRequestTimeout {
		t.Fatalf("ctx deadline err = %v, want -32002", err4)
	}
	cancel4 := h.nextFrame()
	if cancel4["params"].(map[string]any)["id"] != req4["id"] || cancel4["params"].(map[string]any)["reason"] != "timeout" {
		t.Fatalf("expected timeout cancel for req4, got %v", cancel4)
	}

	// 5. Gateway error response preserves code, message, and data.
	go func() {
		_, err := h.plugin.Call(context.Background(), "storage.get", map[string]any{"key": "k"})
		resCh <- err
	}()
	req5 := h.nextFrame()
	req5ID, _ := json.Marshal(req5["id"])
	h.sendLine(`{"jsonrpc":"2.0","id":` + string(req5ID) + `,"error":{"code":-32009,"message":"slow down","data":{"retryAfterMs":500}}}`)
	err5 := <-resCh
	if !errors.As(err5, &rpcErr) || rpcErr.Code != ErrCodeRateLimited || rpcErr.Message != "slow down" {
		t.Fatalf("gateway error = %v", err5)
	}
	var data5 map[string]any
	if err := json.Unmarshal(rpcErr.Data, &data5); err != nil || data5["retryAfterMs"] != float64(500) {
		t.Fatalf("gateway error data = %q", string(rpcErr.Data))
	}

	// 6. Oversized or unmarshalable outgoing params fail locally, write 0 frames, no cancel sent.
	beforeCount := len(h.out.snapshot())
	if _, err := h.plugin.Call(context.Background(), "protocol.ping", map[string]string{"payload": strings.Repeat("a", MaxFrameBytes)}); !errors.Is(err, ErrFrameTooLarge) {
		t.Fatalf("oversized Call err = %v, want ErrFrameTooLarge", err)
	}
	if _, err := h.plugin.Call(context.Background(), "protocol.ping", map[string]any{"bad": make(chan int)}); !errors.Is(err, ErrInvalidMessage) {
		t.Fatalf("unmarshalable Call err = %v, want ErrInvalidMessage", err)
	}
	if len(h.out.snapshot()) != beforeCount {
		t.Fatalf("local Call errors must not write any frames")
	}
}

type failingWriter struct {
	mu       sync.Mutex
	failNext bool
	written  int
	err      error
}

func (w *failingWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.failNext {
		return 0, w.err
	}
	w.written += len(p)
	return len(p), nil
}

func (w *failingWriter) setFail(err error) {
	w.mu.Lock()
	w.failNext = true
	w.err = err
	w.mu.Unlock()
}

func (w *failingWriter) bytesWritten() int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.written
}

func TestShutdownReasonsAndNonBlockingExitWhenWriterBreaksOrHandlerHangs(t *testing.T) {
	t.Run("shutdown_then_eof", func(t *testing.T) {
		h := newTestHarness(t, true, nil)
		h.sendLine(`{"jsonrpc":"2.0","id":1,"method":"protocol.shutdown","params":{"reason":"stop"}}`)
		f := h.nextFrame()
		if len(f["result"].(map[string]any)) != 0 {
			t.Fatalf("shutdown result = %v, want {}", f["result"])
		}
		h.closeInput()
		res := h.waitRunDone()
		if res.Reason != StopEOF || !res.ShutdownAcknowledged {
			t.Fatalf("RunResult = %+v, want StopEOF + ShutdownAcknowledged=true", res)
		}
	})

	t.Run("eof_without_shutdown", func(t *testing.T) {
		h := newTestHarness(t, true, nil)
		h.closeInput()
		res := h.waitRunDone()
		if res.Reason != StopEOF || res.ShutdownAcknowledged {
			t.Fatalf("RunResult = %+v, want StopEOF + ShutdownAcknowledged=false", res)
		}
	})

	t.Run("exit_with_and_without_shutdown", func(t *testing.T) {
		h1 := newTestHarness(t, true, nil)
		h1.sendLine(`{"jsonrpc":"2.0","id":1,"method":"protocol.shutdown","params":{}}`)
		_ = h1.nextFrame()
		h1.sendLine(`{"jsonrpc":"2.0","method":"protocol.exit","params":{}}`)
		res1 := h1.waitRunDone()
		if res1.Reason != StopExit || !res1.ShutdownAcknowledged {
			t.Fatalf("RunResult = %+v, want StopExit + ShutdownAcknowledged=true", res1)
		}

		h2 := newTestHarness(t, true, nil)
		h2.sendLine(`{"jsonrpc":"2.0","method":"protocol.exit","params":{}}`)
		res2 := h2.waitRunDone()
		if res2.Reason != StopExit || res2.ShutdownAcknowledged {
			t.Fatalf("RunResult = %+v, want StopExit + ShutdownAcknowledged=false", res2)
		}
	})

	t.Run("writer_broken_returns_while_reader_and_handler_block", func(t *testing.T) {
		inR, inW := io.Pipe()
		// Keep inW open so Reader stays blocked forever until cleanup.
		defer inW.Close()

		fw := &failingWriter{}
		handlerStarted := make(chan struct{})
		handlerUnblock := make(chan struct{})
		defer close(handlerUnblock)

		p, err := NewPlugin(Options{
			Reader:        inR,
			Writer:        fw,
			PluginID:      "demo-plugin",
			PluginVersion: "0.2.0",
			Logger:        io.Discard,
			Handlers: map[string]Handler{
				"demo.hang": func(ctx context.Context, _ json.RawMessage) (any, error) {
					close(handlerStarted)
					// Deliberately ignore ctx.Done() to prove Run does not wait for stubborn handlers.
					<-handlerUnblock
					return map[string]any{"late": true}, nil
				},
			},
		})
		if err != nil {
			t.Fatalf("NewPlugin: %v", err)
		}
		p.setInitializedForTest(nil)

		runDone := make(chan RunResult, 1)
		go func() {
			runDone <- p.Run()
		}()

		// Start a stubborn handler.
		if _, err := io.WriteString(inW, `{"jsonrpc":"2.0","id":1,"method":"demo.hang"}`+"\n"); err != nil {
			t.Fatalf("write hang req: %v", err)
		}
		<-handlerStarted

		// Start an outgoing Call that succeeds in writing, so it stays pending.
		pendingErrCh := make(chan error, 1)
		go func() {
			_, err := p.Call(context.Background(), "protocol.ping", map[string]any{"payload": "pending"})
			pendingErrCh <- err
		}()
		// Wait until the first outgoing Call wrote its bytes.
		deadline := time.After(5 * time.Second)
		for fw.bytesWritten() == 0 {
			select {
			case <-deadline:
				t.Fatalf("timed out waiting for first Call write")
			default:
				runtime.Gosched()
			}
		}

		// Now break the writer and trigger another Call.
		fw.setFail(errors.New("broken pipe"))
		_, call2Err := p.Call(context.Background(), "protocol.ping", map[string]any{"payload": "boom"})
		var rpcErr *RPCError
		if !errors.As(call2Err, &rpcErr) || rpcErr.Code != ErrCodeConnectionClosed {
			t.Fatalf("call2Err = %v, want -32004", call2Err)
		}

		// Run must return promptly even though inR is still open/blocked and demo.hang is still blocked!
		select {
		case res := <-runDone:
			if res.Reason != StopWriterBroken {
				t.Fatalf("RunResult.Reason = %v, want StopWriterBroken", res.Reason)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("Run did not return promptly after writer broke")
		}

		// First pending Call must have been settled with -32004.
		select {
		case err1 := <-pendingErrCh:
			if !errors.As(err1, &rpcErr) || rpcErr.Code != ErrCodeConnectionClosed {
				t.Fatalf("pending Call err = %v, want -32004", err1)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("pending Call was not settled on writer break")
		}

		// No further bytes may be written after close.
		writtenAtClose := fw.bytesWritten()
		if _, err := p.Call(context.Background(), "protocol.ping", nil); !errors.As(err, &rpcErr) || rpcErr.Code != ErrCodeConnectionClosed {
			t.Fatalf("post-close Call err = %v, want -32004", err)
		}
		if fw.bytesWritten() != writtenAtClose {
			t.Fatalf("bytes written after close: %d -> %d", writtenAtClose, fw.bytesWritten())
		}
	})
}

func TestNumericRequestIDCanonicalWireBytesAndSemantics(t *testing.T) {
	inR, inW := io.Pipe()
	out := newFrameCaptureWriter()

	p, err := NewPlugin(Options{
		Reader:        inR,
		Writer:        out,
		PluginID:      "demo-plugin",
		PluginVersion: "0.1.0",
		Logger:        io.Discard,
	})
	if err != nil {
		t.Fatalf("NewPlugin: %v", err)
	}
	p.setInitializedForTest(nil)

	nextIDCh := make(chan json.RawMessage, 4)
	p.setNextIDForTest(func() (json.RawMessage, error) {
		return <-nextIDCh, nil
	})

	var holdMu sync.Mutex
	holdCalls := 0
	holdStarted := make(chan string, 8)
	holdRelease := make(map[string]chan struct{})
	p.Handle("demo.hold", func(ctx context.Context, params json.RawMessage) (any, error) {
		var body struct {
			Tag string `json:"tag"`
		}
		_ = json.Unmarshal(params, &body)
		ch := make(chan struct{})
		holdMu.Lock()
		holdCalls++
		holdRelease[body.Tag] = ch
		holdMu.Unlock()
		holdStarted <- body.Tag
		select {
		case <-ch:
			return map[string]any{"tag": body.Tag}, nil
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	})

	runDone := make(chan RunResult, 1)
	go func() {
		runDone <- p.Run()
	}()
	defer func() {
		_ = inW.Close()
		<-runDone
	}()

	waitLine := func(label string) string {
		t.Helper()
		select {
		case line := <-out.lineCh:
			return line
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for frame (%s)", label)
			return ""
		}
	}
	writeLine := func(raw string) {
		t.Helper()
		if _, err := io.WriteString(inW, raw+"\n"); err != nil {
			t.Fatalf("write %s: %v", raw, err)
		}
	}

	// 1. Success responses and -32601 unknown method responses must emit canonical decimal wire bytes.
	for _, tc := range []struct {
		rawID      string
		wantWireID string
	}{
		{rawID: "1.0", wantWireID: "1"},
		{rawID: "1e0", wantWireID: "1"},
		{rawID: "10e-1", wantWireID: "1"},
		{rawID: "-0", wantWireID: "0"},
		{rawID: "0.0", wantWireID: "0"},
		{rawID: "1e15", wantWireID: "1000000000000000"},
	} {
		writeLine(`{"jsonrpc":"2.0","id":` + tc.rawID + `,"method":"protocol.ping","params":{"payload":"ok"}}`)
		line := waitLine("ping " + tc.rawID)
		wantSub := `"id":` + tc.wantWireID + `,`
		if !strings.Contains(line, wantSub) || !strings.Contains(line, `"result":`) {
			t.Fatalf("ping(%s) wire = %s, want %s and result", tc.rawID, line, wantSub)
		}

		writeLine(`{"jsonrpc":"2.0","id":` + tc.rawID + `,"method":"demo.missing"}`)
		errLine := waitLine("missing " + tc.rawID)
		if !strings.Contains(errLine, wantSub) || !strings.Contains(errLine, `"code":-32601`) {
			t.Fatalf("missing(%s) wire = %s, want %s and -32601", tc.rawID, errLine, wantSub)
		}
	}

	// 2. Duplicate in-flight 1.0 then 1e0: -32600 with wire "id":1, handler invoked once, first completes with "id":1.
	writeLine(`{"jsonrpc":"2.0","id":1.0,"method":"demo.hold","params":{"tag":"dup1"}}`)
	if got := <-holdStarted; got != "dup1" {
		t.Fatalf("holdStarted = %q, want dup1", got)
	}
	writeLine(`{"jsonrpc":"2.0","id":1e0,"method":"demo.hold","params":{"tag":"dup2"}}`)
	dupLine := waitLine("dup -32600")
	if !strings.Contains(dupLine, `"id":1,`) || !strings.Contains(dupLine, `"code":-32600`) {
		t.Fatalf("dup reply = %s, want id:1 and -32600", dupLine)
	}
	holdMu.Lock()
	callsBeforeRelease := holdCalls
	close(holdRelease["dup1"])
	holdMu.Unlock()
	if callsBeforeRelease != 1 {
		t.Fatalf("handler invoked %d times for duplicate 1.0/1e0, want 1", callsBeforeRelease)
	}
	firstDone := waitLine("dup1 complete")
	if !strings.Contains(firstDone, `"id":1,`) || !strings.Contains(firstDone, `"tag":"dup1"`) {
		t.Fatalf("first completion = %s, want id:1 and tag dup1", firstDone)
	}

	// 3. Cancel in-flight 1.0 using 10e-1: -32800 with wire "id":1.
	writeLine(`{"jsonrpc":"2.0","id":1.0,"method":"demo.hold","params":{"tag":"cancel1"}}`)
	if got := <-holdStarted; got != "cancel1" {
		t.Fatalf("holdStarted = %q, want cancel1", got)
	}
	writeLine(`{"jsonrpc":"2.0","method":"protocol.cancel","params":{"id":10e-1}}`)
	cancelLine := waitLine("cancel -32800")
	if !strings.Contains(cancelLine, `"id":1,`) || !strings.Contains(cancelLine, `"code":-32800`) {
		t.Fatalf("cancel reply = %s, want id:1 and -32800", cancelLine)
	}

	// 4. Numeric 1, string "1", and string "1.0" are three distinct simultaneous in-flight IDs.
	writeLine(`{"jsonrpc":"2.0","id":1,"method":"demo.hold","params":{"tag":"n1"}}`)
	writeLine(`{"jsonrpc":"2.0","id":"1","method":"demo.hold","params":{"tag":"s1"}}`)
	writeLine(`{"jsonrpc":"2.0","id":"1.0","method":"demo.hold","params":{"tag":"s10"}}`)
	started := map[string]bool{}
	for i := 0; i < 3; i++ {
		started[<-holdStarted] = true
	}
	if !started["n1"] || !started["s1"] || !started["s10"] {
		t.Fatalf("expected all three distinct IDs in flight simultaneously, got %v", started)
	}
	holdMu.Lock()
	close(holdRelease["n1"])
	close(holdRelease["s1"])
	close(holdRelease["s10"])
	holdMu.Unlock()
	gotWire := map[string]string{}
	for i := 0; i < 3; i++ {
		line := waitLine("distinct completion")
		switch {
		case strings.Contains(line, `"tag":"n1"`):
			gotWire["n1"] = line
		case strings.Contains(line, `"tag":"s1"`):
			gotWire["s1"] = line
		case strings.Contains(line, `"tag":"s10"`):
			gotWire["s10"] = line
		default:
			t.Fatalf("unexpected reply line: %s", line)
		}
	}
	if !strings.Contains(gotWire["n1"], `"id":1,`) {
		t.Fatalf("numeric 1 reply = %s, want id:1", gotWire["n1"])
	}
	if !strings.Contains(gotWire["s1"], `"id":"1",`) {
		t.Fatalf("string \"1\" reply = %s, want id:\"1\"", gotWire["s1"])
	}
	if !strings.Contains(gotWire["s10"], `"id":"1.0",`) {
		t.Fatalf("string \"1.0\" reply = %s, want id:\"1.0\"", gotWire["s10"])
	}

	// 5. Outgoing request 7 matched by 70e-1 response; duplicate 7.0 response ignored.
	nextIDCh <- json.RawMessage("7")
	callResultCh := make(chan json.RawMessage, 1)
	callErrCh := make(chan error, 1)
	go func() {
		res, callErr := p.Call(context.Background(), "protocol.ping", map[string]any{"payload": "out"})
		if callErr != nil {
			callErrCh <- callErr
			return
		}
		callResultCh <- res
	}()
	reqLine := waitLine("outgoing 7")
	if !strings.Contains(reqLine, `"id":7,`) {
		t.Fatalf("outgoing request = %s, want id:7", reqLine)
	}
	writeLine(`{"jsonrpc":"2.0","id":70e-1,"result":{"ok":true,"echo":"out"}}`)
	select {
	case callErr := <-callErrCh:
		t.Fatalf("outgoing Call failed: %v", callErr)
	case res := <-callResultCh:
		if !strings.Contains(string(res), `"echo":"out"`) {
			t.Fatalf("outgoing Call result = %s, want echo out", string(res))
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for outgoing Call response")
	}
	writeLine(`{"jsonrpc":"2.0","id":7.0,"result":{"ok":true,"echo":"late"}}`)
	writeLine(`{"jsonrpc":"2.0","id":8,"method":"protocol.ping","params":{"payload":"after"}}`)
	afterLine := waitLine("after duplicate response")
	if !strings.Contains(afterLine, `"id":8,`) || !strings.Contains(afterLine, `"echo":"after"`) {
		t.Fatalf("after duplicate response = %s, want id:8 echo after", afterLine)
	}
}

func TestListSettingsInInitializeConfigAndSettingsChanged(t *testing.T) {
	rawFixture, err := os.ReadFile(filepath.Join("..", "..", "protocol", "gateway-plugins", "v1", "payloads", "settings-list.json"))
	if err != nil {
		t.Fatalf("read settings-list fixture: %v", err)
	}
	var fixture struct {
		InitializeConfig      json.RawMessage `json:"initializeConfig"`
		SettingsChangedParams json.RawMessage `json:"settingsChangedParams"`
	}
	if err := json.Unmarshal(rawFixture, &fixture); err != nil {
		t.Fatalf("unmarshal settings-list fixture: %v", err)
	}
	var compactInit, compactChanged bytes.Buffer
	if err := json.Compact(&compactInit, fixture.InitializeConfig); err != nil {
		t.Fatalf("compact initializeConfig: %v", err)
	}
	if err := json.Compact(&compactChanged, fixture.SettingsChangedParams); err != nil {
		t.Fatalf("compact settingsChangedParams: %v", err)
	}

	var gotChanged SettingsChangedParams
	h := newTestHarness(t, false, map[string]Handler{
		"settings.changed": func(_ context.Context, params json.RawMessage) (any, error) {
			if err := json.Unmarshal(params, &gotChanged); err != nil {
				return nil, err
			}
			return map[string]any{}, nil
		},
	})

	h.sendLine(fmt.Sprintf(
		`{"jsonrpc":"2.0","id":1,"method":"protocol.initialize","params":{"apiVersion":1,"pluginId":"demo-plugin","gatewayVersion":"4.2.0","capabilities":{"available":[]},"config":%s}}`,
		compactInit.String(),
	))
	h.waitHandled()
	_ = h.nextFrame()
	h.sendLine(`{"jsonrpc":"2.0","method":"protocol.initialized","params":{"grantedCapabilities":[]}}`)
	h.waitHandled()

	var initCfg struct {
		Connections []SettingListItem `json:"connections"`
	}
	if err := json.Unmarshal(h.plugin.Config(), &initCfg); err != nil {
		t.Fatalf("unmarshal init config: %v", err)
	}
	if len(initCfg.Connections) != 2 {
		t.Fatalf("len(initCfg.Connections) = %d, want 2", len(initCfg.Connections))
	}
	if initCfg.Connections[0]["name"] != "local-chrome" || initCfg.Connections[0]["authHeader"] != "Bearer demo-local-token" {
		t.Fatalf("unexpected first connection: %v", initCfg.Connections[0])
	}
	if _, hasAuth := initCfg.Connections[1]["authHeader"]; hasAuth {
		t.Fatalf("expected unset secret authHeader to be omitted from second connection")
	}

	h.sendLine(fmt.Sprintf(
		`{"jsonrpc":"2.0","id":2,"method":"settings.changed","params":%s}`,
		compactChanged.String(),
	))
	h.waitHandled()
	reply := h.nextFrame()
	if _, ok := reply["result"]; !ok {
		t.Fatalf("settings.changed reply = %v, want result", reply)
	}
	if gotChanged.Revision != 2 {
		t.Fatalf("gotChanged.Revision = %d, want 2", gotChanged.Revision)
	}
	var updated []SettingListItem
	if err := json.Unmarshal(gotChanged.Values["connections"], &updated); err != nil {
		t.Fatalf("unmarshal updated connections: %v", err)
	}
	if len(updated) != 1 || updated[0]["url"] != "http://127.0.0.1:9333" || updated[0]["headless"] != false {
		t.Fatalf("unexpected updated connections: %v", updated)
	}
}
