package app

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/gitrecord"
)

func TestC4bModules_ScopeAndValidationRPCs(t *testing.T) {
	ctx := context.Background()
	a := New(Options{DataDirOverride: t.TempDir()})
	if err := a.initStorage(ctx, a.opts.DataDirOverride); err != nil {
		t.Fatalf("initStorage: %v", err)
	}
	defer func() { _ = a.closeStorage() }()

	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store: %v", err)
	}
	_, err = st.CreateIteration(ctx, domain.Iteration{
		ID:               "iter-rpc",
		Title:            "RPC test",
		Direction:        "Test git record RPCs",
		Status:           domain.IterationRunning,
		MaxConcurrency:   1,
		VerificationMode: domain.VerifyAll,
	}, "ev_init_rpc", "test")
	if err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}

	reg := NewRegistry()
	registerModules(reg, a)
	handlers := reg.Handlers()

	for _, method := range []string{
		"iteration.git.scope.set",
		"iteration.git.scope.get",
		"iteration.git.record.capture",
		"iteration.git.record.get",
		"iteration.git.record.list",
		"iteration.git.record.verify",
	} {
		if _, ok := handlers[method]; !ok {
			t.Fatalf("expected handler %q to be registered", method)
		}
	}

	// Set and get scope policy through RPC handlers.
	setRaw, _ := json.Marshal(gitrecord.ScopePolicy{
		IterationID:  "iter-rpc",
		TargetRef:    "main",
		AllowedPaths: []string{"plugins/iteration/**"},
		DeniedPaths:  []string{"plugins/iteration/secret/**"},
	})
	if _, err := handlers["iteration.git.scope.set"](ctx, setRaw); err != nil {
		t.Fatalf("iteration.git.scope.set failed: %v", err)
	}

	getRaw, _ := json.Marshal(map[string]any{
		"iterationId": "iter-rpc",
		"effective":   true,
	})
	got, err := handlers["iteration.git.scope.get"](ctx, getRaw)
	if err != nil {
		t.Fatalf("iteration.git.scope.get failed: %v", err)
	}
	gotMap, ok := got.(map[string]any)
	if !ok || gotMap["found"] != true {
		t.Fatalf("unexpected scope.get result: %+v", got)
	}

	// Reject invalid params on record.get.
	_, err = handlers["iteration.git.record.get"](ctx, json.RawMessage(`{"iterationId":"iter-rpc"}`))
	var rpcErr *gatewayplugin.RPCError
	if !errors.As(err, &rpcErr) || rpcErr.Code != gatewayplugin.ErrCodeInvalidParams {
		t.Fatalf("expected InvalidParams RPCError, got %v", err)
	}

	// List returns empty slice when no records exist yet.
	listRes, err := handlers["iteration.git.record.list"](ctx, json.RawMessage(`{"iterationId":"iter-rpc"}`))
	if err != nil {
		t.Fatalf("iteration.git.record.list failed: %v", err)
	}
	listMap, ok := listRes.(map[string]any)
	if !ok {
		t.Fatalf("unexpected list result type: %T", listRes)
	}
	records, ok := listMap["records"].([]gitrecord.Record)
	if !ok || len(records) != 0 {
		t.Fatalf("expected 0 records, got %+v", listMap["records"])
	}
}
