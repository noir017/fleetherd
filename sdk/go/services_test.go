package gatewayplugin

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestParseServicesListResultFixture(t *testing.T) {
	fixturePath := filepath.Join("..", "..", "protocol", "gateway-plugins", "v1", "payloads", "services-list.json")
	raw, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}

	res, err := ParseServicesListResult(raw)
	if err != nil {
		t.Fatalf("ParseServicesListResult: %v", err)
	}
	if len(res.Services) != 4 {
		t.Fatalf("expected 4 services, got %d", len(res.Services))
	}

	notes := res.Services[0]
	if notes.ID != "notes.store" || notes.Status != ServiceStatusAvailable || notes.ProviderID != "notes-plugin" || notes.Version != "1.2.0" {
		t.Fatalf("unexpected notes entry: %+v", notes)
	}
	if len(notes.Actions) != 2 || notes.Actions[0].Effect || !notes.Actions[1].Effect {
		t.Fatalf("unexpected notes actions: %+v", notes.Actions)
	}
	if len(notes.Events) != 1 || notes.Events[0].ID != "changed" {
		t.Fatalf("unexpected notes events: %+v", notes.Events)
	}

	search := res.Services[1]
	if search.ID != "search.index" || search.Status != ServiceStatusUnavailable || !strings.Contains(search.Reason, "failed") {
		t.Fatalf("unexpected search entry: %+v", search)
	}

	metrics := res.Services[2]
	if metrics.ID != "metrics.sink" || metrics.Status != ServiceStatusVersionMismatch || metrics.RequiredVersion != "^2.0.0" || metrics.Version != "1.5.0" {
		t.Fatalf("unexpected metrics entry: %+v", metrics)
	}

	pdf := res.Services[3]
	if pdf.ID != "export.pdf" || !pdf.Optional || pdf.Status != ServiceStatusMissing || pdf.ProviderID != "" {
		t.Fatalf("unexpected pdf entry: %+v", pdf)
	}
}

func TestPluginDataDirAndListServices(t *testing.T) {
	fixturePath := filepath.Join("..", "..", "protocol", "gateway-plugins", "v1", "payloads", "services-list.json")
	fixtureRaw, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}

	// 1. With dataDir and ListServices call
	inR, inW := io.Pipe()
	out := newFrameCaptureWriter()
	doneInit := make(chan struct{})
	var gotDir string
	var gotHasDir bool
	var gotList ServicesListResult
	var gotListErr error

	p, err := NewPlugin(Options{
		Reader:        inR,
		Writer:        out,
		PluginID:      "svc-go-test",
		PluginVersion: "1.0.0",
		Capabilities:  Capabilities{Required: []string{CapabilityServicesDiscover}},
		OnInitialized: func(ctx context.Context, plug *Plugin) {
			defer close(doneInit)
			gotDir, gotHasDir = plug.DataDir()
			gotList, gotListErr = plug.ListServices(ctx, ServicesListParams{ID: "notes.store"})
		},
	})
	if err != nil {
		t.Fatalf("NewPlugin: %v", err)
	}

	runDone := make(chan RunResult, 1)
	go func() {
		runDone <- p.Run()
	}()

	initReq := `{"jsonrpc":"2.0","id":1,"method":"protocol.initialize","params":{"apiVersion":1,"pluginId":"svc-go-test","gatewayVersion":"4.1.0","capabilities":{"available":["services.discover"]},"dataDir":"/tmp/plugin-data/svc-go-test/files"}}`
	if _, err := io.WriteString(inW, initReq+"\n"); err != nil {
		t.Fatalf("write init: %v", err)
	}
	select {
	case <-out.lineCh:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for init resp")
	}
	if _, err := io.WriteString(inW, `{"jsonrpc":"2.0","method":"protocol.initialized","params":{"grantedCapabilities":["services.discover"]}}`+"\n"); err != nil {
		t.Fatalf("write initialized: %v", err)
	}

	var frame string
	select {
	case frame = <-out.lineCh:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for services.list req")
	}
	var req struct {
		ID     json.RawMessage `json:"id"`
		Method string          `json:"method"`
		Params struct {
			ID string `json:"id"`
		} `json:"params"`
	}
	if err := json.Unmarshal([]byte(frame), &req); err != nil {
		t.Fatalf("unmarshal req: %v", err)
	}
	if req.Method != MethodServicesList || req.Params.ID != "notes.store" {
		t.Fatalf("unexpected request: method=%q id=%q", req.Method, req.Params.ID)
	}

	respBytes, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      req.ID,
		"result":  json.RawMessage(fixtureRaw),
	})
	if _, err := io.WriteString(inW, string(respBytes)+"\n"); err != nil {
		t.Fatalf("write services.list resp: %v", err)
	}

	select {
	case <-doneInit:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for OnInitialized")
	}
	_ = inW.Close()
	<-runDone

	if !gotHasDir || gotDir != "/tmp/plugin-data/svc-go-test/files" {
		t.Fatalf("unexpected DataDir: (%q, %v)", gotDir, gotHasDir)
	}
	if gotListErr != nil {
		t.Fatalf("ListServices failed: %v", gotListErr)
	}
	if len(gotList.Services) != 4 || gotList.Services[0].ID != "notes.store" {
		t.Fatalf("unexpected ListServices result: %+v", gotList)
	}

	// 2. Older gateway omitting dataDir -> DataDir() returns ("", false)
	inR2, inW2 := io.Pipe()
	out2 := newFrameCaptureWriter()
	doneInit2 := make(chan struct{})
	var gotDir2 string
	var gotHasDir2 bool
	p2, err := NewPlugin(Options{
		Reader:        inR2,
		Writer:        out2,
		PluginID:      "svc-go-old",
		PluginVersion: "1.0.0",
		OnInitialized: func(_ context.Context, plug *Plugin) {
			defer close(doneInit2)
			gotDir2, gotHasDir2 = plug.DataDir()
		},
	})
	if err != nil {
		t.Fatalf("NewPlugin 2: %v", err)
	}
	runDone2 := make(chan RunResult, 1)
	go func() {
		runDone2 <- p2.Run()
	}()
	_, _ = io.WriteString(inW2, `{"jsonrpc":"2.0","id":1,"method":"protocol.initialize","params":{"apiVersion":1,"pluginId":"svc-go-old","gatewayVersion":"4.0.0","capabilities":{"available":[]}}}`+"\n")
	select {
	case <-out2.lineCh:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for init resp 2")
	}
	_, _ = io.WriteString(inW2, `{"jsonrpc":"2.0","method":"protocol.initialized","params":{"grantedCapabilities":[]}}`+"\n")
	select {
	case <-doneInit2:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for OnInitialized 2")
	}
	_ = inW2.Close()
	<-runDone2
	if gotHasDir2 || gotDir2 != "" {
		t.Fatalf("expected empty DataDir for older gateway, got (%q, %v)", gotDir2, gotHasDir2)
	}
}

func TestParseServiceInvokeRequestFixture(t *testing.T) {
	fixturePath := filepath.Join("..", "..", "protocol", "gateway-plugins", "v1", "payloads", "services-call.json")
	raw, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	var doc struct {
		InvokeRequest json.RawMessage `json:"invokeRequest"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("unmarshal fixture: %v", err)
	}
	parsed, err := ParseServiceInvokeRequest(doc.InvokeRequest)
	if err != nil {
		t.Fatalf("ParseServiceInvokeRequest: %v", err)
	}
	if parsed.Service != "notes.store" || parsed.Action != "put" {
		t.Fatalf("unexpected service/action: %+v", parsed)
	}
	if parsed.Context.Caller != "summary-plugin" || parsed.Context.CallToken != "tok_child_example_02" {
		t.Fatalf("unexpected context: %+v", parsed.Context)
	}
	if parsed.Context.OperationID != "op-put-note-42" || parsed.Context.DeadlineMs != 14800 {
		t.Fatalf("unexpected op/deadline: %+v", parsed.Context)
	}
	denied := NewPermissionDeniedError("observe only", json.RawMessage(`{"level":"observe"}`))
	if denied.Code != ErrCodePermissionDenied {
		t.Fatalf("expected %d, got %d", ErrCodePermissionDenied, denied.Code)
	}
}

func TestPluginHandleServiceActionAndCallServiceParentPropagation(t *testing.T) {
	inR, inW := io.Pipe()
	out := newFrameCaptureWriter()
	var plug *Plugin
	var err error
	plug, err = NewPlugin(Options{
		Reader:        inR,
		Writer:        out,
		PluginID:      "svc-go-call",
		PluginVersion: "1.0.0",
		Capabilities:  Capabilities{Required: []string{CapabilityServicesCall}},
	})
	if err != nil {
		t.Fatalf("NewPlugin: %v", err)
	}
	err = plug.HandleServiceAction("notes.store", "put", func(ctx context.Context, _ json.RawMessage, callCtx ServiceCallContext) (any, error) {
		if callCtx.Caller == "blocked-caller" {
			return nil, NewPermissionDeniedError("observe only", nil)
		}
		nested, callErr := plug.CallService(ctx, ServiceCallParams{
			Service: "audit.log",
			Action:  "record",
			Params:  map[string]any{"who": callCtx.Caller},
		})
		if callErr != nil {
			return nil, callErr
		}
		return map[string]any{
			"caller": callCtx.Caller,
			"nested": json.RawMessage(nested),
		}, nil
	})
	if err != nil {
		t.Fatalf("HandleServiceAction: %v", err)
	}

	runDone := make(chan RunResult, 1)
	go func() {
		runDone <- plug.Run()
	}()

	_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","id":1,"method":"protocol.initialize","params":{"apiVersion":1,"pluginId":"svc-go-call","gatewayVersion":"4.2.0","capabilities":{"available":["services.call"]}}}`+"\n")
	select {
	case <-out.lineCh:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for init resp")
	}
	_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","method":"protocol.initialized","params":{"grantedCapabilities":["services.call"]}}`+"\n")

	// 1. Denied caller -> -32008
	_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","id":10,"method":"services.invoke","params":{"service":"notes.store","action":"put","params":{},"context":{"caller":"blocked-caller","chain":["blocked-caller"],"deadlineMs":5000,"callToken":"tok-1"}}}`+"\n")
	select {
	case line := <-out.lineCh:
		var resp struct {
			Error *struct {
				Code int `json:"code"`
			} `json:"error"`
		}
		if err := json.Unmarshal([]byte(line), &resp); err != nil || resp.Error == nil || resp.Error.Code != ErrCodePermissionDenied {
			t.Fatalf("expected -32008 error response, got: %s", line)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for denied response")
	}

	// 2. Allowed caller -> nested CallService auto-propagates parent token
	_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","id":11,"method":"services.invoke","params":{"service":"notes.store","action":"put","params":{},"context":{"caller":"trusted-caller","chain":["trusted-caller"],"deadlineMs":5000,"callToken":"tok-go-99"}}}`+"\n")
	var nestedReq struct {
		ID     json.RawMessage `json:"id"`
		Method string          `json:"method"`
		Params map[string]any  `json:"params"`
	}
	select {
	case line := <-out.lineCh:
		if err := json.Unmarshal([]byte(line), &nestedReq); err != nil {
			t.Fatalf("unmarshal nested req: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for nested services.call")
	}
	if nestedReq.Method != MethodServicesCall || nestedReq.Params["parent"] != "tok-go-99" {
		t.Fatalf("expected services.call with parent tok-go-99, got: %+v", nestedReq)
	}
	respBytes, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      json.RawMessage(nestedReq.ID),
		"result":  map[string]any{"recorded": true},
	})
	_, _ = io.WriteString(inW, string(respBytes)+"\n")

	select {
	case line := <-out.lineCh:
		var okResp struct {
			Result struct {
				Caller string `json:"caller"`
			} `json:"result"`
		}
		if err := json.Unmarshal([]byte(line), &okResp); err != nil || okResp.Result.Caller != "trusted-caller" {
			t.Fatalf("unexpected invoke result: %s", line)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for invoke result")
	}

	_ = inW.Close()
	<-runDone
}
