package app

import (
	"context"
	"encoding/json"
	"path/filepath"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/collab"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func TestC9dRPCAndViewHandlersEndToEnd(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	a := New(Options{DataDirOverride: dir})
	st, err := store.Open(ctx, filepath.Join(dir, "iteration.db"))
	if err != nil {
		t.Fatalf("store: %v", err)
	}
	defer func() { _ = st.Close() }()
	a.store = st
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:        "iter-c9d",
		Title:     "C9d Test Iteration",
		Direction: "Keep shipping",
		Status:    domain.IterationRunning,
	}, "evt-c9d-create", "alice"); err != nil {
		t.Fatalf("create iteration: %v", err)
	}

	// 1. services.invoke routes iteration.supervision to C9d.
	invokeRaw, _ := json.Marshal(map[string]any{
		"service": collab.ServiceID,
		"action":  collab.ActionGetProgress,
		"params":  map[string]any{"iterationId": "iter-c9d"},
		"context": map[string]any{"caller": "test-supervisor", "callToken": "tok-1", "deadlineMs": 60000, "chain": []string{"test-supervisor"}},
	})
	res, err := a.handleServiceInvoke(ctx, invokeRaw)
	if err != nil {
		t.Fatalf("services.invoke get_progress: %v", err)
	}
	prog, ok := res.(*collab.ProgressResult)
	if !ok || prog.IterationID != "iter-c9d" || prog.Level != collab.LevelAssist {
		t.Fatalf("unexpected progress result: %#v", res)
	}

	// 2. services.authorize and services.snapshot allow default assist caller.
	authRaw, _ := json.Marshal(map[string]any{
		"service": collab.ServiceID,
		"event":   collab.EventStatusChanged,
		"object":  "iter-c9d",
		"context": map[string]any{"caller": "test-supervisor", "callToken": "tok-1", "deadlineMs": 60000, "chain": []string{"test-supervisor"}},
	})
	authRes, err := a.handleCollabServiceAuthorize(ctx, authRaw)
	if err != nil {
		t.Fatalf("services.authorize: %v", err)
	}
	if m, ok := authRes.(map[string]any); !ok || m["allow"] != true {
		t.Fatalf("expected allow=true, got %#v", authRes)
	}
	snapRaw, _ := json.Marshal(map[string]any{
		"service": collab.ServiceID,
		"object":  "iter-c9d",
		"context": map[string]any{"caller": "test-supervisor", "callToken": "tok-1", "deadlineMs": 60000, "chain": []string{"test-supervisor"}},
	})
	if _, err := a.handleCollabServiceSnapshot(ctx, snapRaw); err != nil {
		t.Fatalf("services.snapshot: %v", err)
	}

	// 3. D2c view method collab.grants.set uses gateway-verified operator context (ignores spoofed actor).
	viewReq := &gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     IterationsViewID,
		Method:   "collab.grants.set",
		Params: json.RawMessage(`{
			"iterationId": "iter-c9d",
			"callerPluginId": "test-supervisor",
			"level": "none",
			"actor": "plugin:spoofed",
			"reason": "revoke from webui"
		}`),
		Context: gatewayplugin.ViewContext{
			Actor:    "operator",
			Operator: "alice",
		},
	}
	if _, err := a.handleViewCollabGrantsSet(ctx, viewReq); err != nil {
		t.Fatalf("view collab.grants.set: %v", err)
	}

	// 4. After revocation via view, services.invoke & services.authorize immediately deny.
	if _, err := a.handleServiceInvoke(ctx, invokeRaw); err == nil {
		t.Fatalf("expected revoked caller to be denied by services.invoke")
	}
	authRes2, err := a.handleCollabServiceAuthorize(ctx, authRaw)
	if err != nil {
		t.Fatalf("services.authorize after revoke: %v", err)
	}
	if m, ok := authRes2.(map[string]any); !ok || m["allow"] != false {
		t.Fatalf("expected allow=false after revoke, got %#v", authRes2)
	}
}
