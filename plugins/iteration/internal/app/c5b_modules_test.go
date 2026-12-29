package app

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/itermemory"
	"github.com/noir017/fleetherd/plugins/iteration/internal/lifecycle"
)

func TestC5bModules_LifecycleRPCs(t *testing.T) {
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
		ID:               "iter-c5b-rpc",
		Title:            "Lifecycle RPC test",
		Direction:        "Test I34 RPCs",
		Status:           domain.IterationRunning,
		MaxConcurrency:   1,
		VerificationMode: domain.VerifyAll,
	}, "ev_init_c5b", "human")
	if err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}

	memMgr, err := a.MemoryManager()
	if err != nil {
		t.Fatalf("MemoryManager: %v", err)
	}
	_, err = memMgr.Put(ctx, itermemory.PutRequest{
		IterationID: "iter-c5b-rpc",
		Actor:       itermemory.ActorHuman,
		Key:         "k1",
		Title:       "Note",
		Content:     "to be purged on delete",
	})
	if err != nil {
		t.Fatalf("put memory: %v", err)
	}

	reg := NewRegistry()
	registerModules(reg, a)
	handlers := reg.Handlers()

	// Manager actor must be rejected with PermissionDenied.
	_, err = handlers["iteration.lifecycle.pause-scheduling"](ctx, json.RawMessage(`{"iterationId":"iter-c5b-rpc","actor":"manager:main"}`))
	var rpcErr *gatewayplugin.RPCError
	if !errors.As(err, &rpcErr) || rpcErr.Code != gatewayplugin.ErrCodePermissionDenied {
		t.Fatalf("expected PermissionDenied for manager actor, got %v", err)
	}

	// Human pauses scheduling, then pauses immediately, then resumes.
	if _, err := handlers["iteration.lifecycle.pause-scheduling"](ctx, json.RawMessage(`{"iterationId":"iter-c5b-rpc","actor":"alice"}`)); err != nil {
		t.Fatalf("pause-scheduling: %v", err)
	}
	if _, err := handlers["iteration.lifecycle.pause-immediate"](ctx, json.RawMessage(`{"iterationId":"iter-c5b-rpc","actor":"alice"}`)); err != nil {
		t.Fatalf("pause-immediate: %v", err)
	}
	if _, err := handlers["iteration.lifecycle.resume"](ctx, json.RawMessage(`{"iterationId":"iter-c5b-rpc","actor":"alice"}`)); err != nil {
		t.Fatalf("resume: %v", err)
	}

	// Terminate without confirmation must be rejected with PermissionDenied.
	_, err = handlers["iteration.lifecycle.terminate"](ctx, json.RawMessage(`{"iterationId":"iter-c5b-rpc","actor":"alice"}`))
	if !errors.As(err, &rpcErr) || rpcErr.Code != gatewayplugin.ErrCodePermissionDenied {
		t.Fatalf("expected PermissionDenied without confirmation, got %v", err)
	}

	// Request confirmation for delete, then delete.
	confRaw, err := handlers["iteration.lifecycle.confirm.request"](ctx, json.RawMessage(`{"iterationId":"iter-c5b-rpc","action":"delete","actor":"alice"}`))
	if err != nil {
		t.Fatalf("confirm.request: %v", err)
	}
	confRes := confRaw.(*lifecycle.ConfirmationResult)

	delReq, _ := json.Marshal(map[string]any{
		"iterationId":    "iter-c5b-rpc",
		"actor":          "alice",
		"confirmationId": confRes.Confirmation.ConfirmationID,
		"confirmed":      true,
		"operationId":    "op-del-rpc-1",
	})
	delRaw, err := handlers["iteration.lifecycle.delete"](ctx, delReq)
	if err != nil {
		t.Fatalf("delete: %v", err)
	}
	delRes := delRaw.(*lifecycle.LifecycleResult)
	if !delRes.Deleted || delRes.SideEffects.MemoryPurged != 1 {
		t.Fatalf("expected deleted with memory purged, got %+v", delRes)
	}

	// Status reports deleted tombstone.
	stRaw, err := handlers["iteration.lifecycle.status"](ctx, json.RawMessage(`{"iterationId":"iter-c5b-rpc"}`))
	if err != nil {
		t.Fatalf("status: %v", err)
	}
	lcSt := stRaw.(*lifecycle.LifecycleStatus)
	if lcSt.Exists || lcSt.Tombstone == nil || lcSt.Tombstone.FinalAction != "deleted" {
		t.Fatalf("expected deleted tombstone status, got %+v", lcSt)
	}
}
