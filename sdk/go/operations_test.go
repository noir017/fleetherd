package gatewayplugin

import (
	"context"
	"encoding/json"
	"io"
	"testing"
	"time"
)

func TestGetOperation(t *testing.T) {
	inR, inW := io.Pipe()
	out := newFrameCaptureWriter()
	doneInit := make(chan struct{})
	var got *OperationQueryResult
	var gotErr error
	var emptyErr error

	p, err := NewPlugin(Options{
		Reader:        inR,
		Writer:        out,
		PluginID:      "sample-plugin",
		PluginVersion: "1.0.0",
		Capabilities:  Capabilities{Required: []string{CapabilityOperationsQuery}},
		OnInitialized: func(ctx context.Context, plug *Plugin) {
			defer close(doneInit)
			_, emptyErr = plug.GetOperation(ctx, "")
			got, gotErr = plug.GetOperation(ctx, "op-reconcile-1")
		},
	})
	if err != nil {
		t.Fatalf("NewPlugin: %v", err)
	}

	runDone := make(chan RunResult, 1)
	go func() {
		runDone <- p.Run()
	}()

	writeLine := func(v any) {
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		if _, err := inW.Write(append(b, '\n')); err != nil {
			t.Fatalf("write: %v", err)
		}
	}

	writeLine(map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  MethodInitialize,
		"params": map[string]any{
			"apiVersion":     APIVersion,
			"gatewayVersion": "4.0.0",
			"pluginId":       "sample-plugin",
			"capabilities": map[string]any{
				"available": []string{CapabilityOperationsQuery},
			},
		},
	})
	nextFrame := func() []byte {
		select {
		case line := <-out.lineCh:
			return []byte(line)
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for frame")
			return nil
		}
	}
	_ = nextFrame()

	writeLine(map[string]any{
		"jsonrpc": "2.0",
		"method":  MethodInitialized,
		"params":  map[string]any{"grantedCapabilities": []string{CapabilityOperationsQuery}},
	})

	// Wait for plugin's operations.get request.
	reqRaw := nextFrame()
	var req struct {
		ID     any    `json:"id"`
		Method string `json:"method"`
		Params struct {
			OperationID string `json:"operationId"`
		} `json:"params"`
	}
	if err := json.Unmarshal(reqRaw, &req); err != nil {
		t.Fatalf("unmarshal req: %v", err)
	}
	if req.Method != MethodOperationsGet || req.Params.OperationID != "op-reconcile-1" {
		t.Fatalf("unexpected request: %+v", req)
	}

	writeLine(map[string]any{
		"jsonrpc": "2.0",
		"id":      req.ID,
		"result": map[string]any{
			"operationId": req.Params.OperationID,
			"status":      "unknown",
			"method":      MethodTopicsDeliver,
			"startedAt":   1700000000000,
		},
	})

	<-doneInit
	_ = inW.Close()
	<-runDone

	if emptyErr == nil {
		t.Fatal("expected error for empty operationID")
	}
	if gotErr != nil {
		t.Fatalf("GetOperation failed: %v", gotErr)
	}
	if got == nil || got.OperationID != "op-reconcile-1" || got.Status != OperationStatusUnknown || got.Method != MethodTopicsDeliver {
		t.Fatalf("unexpected result: %+v", got)
	}
}
