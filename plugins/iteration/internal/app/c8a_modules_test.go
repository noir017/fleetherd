package app

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspacemode"
)

func TestC8aModules_PolicyAndValidationRPCs(t *testing.T) {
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
		ID:               "iter-c8a-rpc",
		Title:            "C8a RPC test",
		Direction:        "Verify workspace RPCs",
		Status:           domain.IterationRunning,
		MaxConcurrency:   2,
		VerificationMode: domain.VerifyAll,
	}, "ev_init_c8a", "human:test")
	if err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}
	_, _, err = st.CreateTask(ctx, domain.Task{
		IterationID: "iter-c8a-rpc",
		ID:          "T1",
		Title:       "Task 1",
		Kind:        domain.TaskKindComplete,
		Source:      domain.SourceManual,
		Status:      domain.TaskQueued,
	}, "ev_task_c8a", "human:test")
	if err != nil {
		t.Fatalf("CreateTask: %v", err)
	}

	reg := NewRegistry()
	registerModules(reg, a)
	handlers := reg.Handlers()

	for _, method := range []string{
		"iteration.workspace.policy.set",
		"iteration.workspace.policy.get",
		"iteration.workspace.prepare",
		"iteration.workspace.get",
		"iteration.workspace.list",
		"iteration.workspace.owner",
		"iteration.workspace.diff",
		"iteration.workspace.rejection-notice",
		"iteration.workspace.preserve",
		"iteration.workspace.cleanup",
		"iteration.workspace.reconcile",
	} {
		if _, ok := handlers[method]; !ok {
			t.Fatalf("expected handler %q to be registered", method)
		}
	}

	workDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(workDir, "readme.txt"), []byte("v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Reject agent trying to enable shared_dir parallel.
	badActorRaw, _ := json.Marshal(workspacemode.SetPolicyInput{
		IterationID:     "iter-c8a-rpc",
		Mode:            store.WorkspaceModeSharedDir,
		Host:            "local",
		BaseRoot:        workDir,
		AllowParallel:   true,
		AckConflictRisk: true,
		Actor:           "agent:manager",
	})
	_, err = handlers["iteration.workspace.policy.set"](ctx, badActorRaw)
	var rpcErr *gatewayplugin.RPCError
	if !errors.As(err, &rpcErr) || rpcErr.Code != gatewayplugin.ErrCodePermissionDenied {
		t.Fatalf("expected PermissionDenied for agent enabling parallel, got %v", err)
	}

	// Reject human enabling parallel without risk acknowledgement.
	noAckRaw, _ := json.Marshal(workspacemode.SetPolicyInput{
		IterationID:     "iter-c8a-rpc",
		Mode:            store.WorkspaceModeSharedDir,
		Host:            "local",
		BaseRoot:        workDir,
		AllowParallel:   true,
		AckConflictRisk: false,
		Actor:           "human:alice",
	})
	_, err = handlers["iteration.workspace.policy.set"](ctx, noAckRaw)
	if !errors.As(err, &rpcErr) || rpcErr.Code != gatewayplugin.ErrCodeInvalidParams {
		t.Fatalf("expected InvalidParams without risk ack, got %v", err)
	}

	// Set shared_dir default serial policy.
	setRaw, _ := json.Marshal(workspacemode.SetPolicyInput{
		IterationID: "iter-c8a-rpc",
		Mode:        store.WorkspaceModeSharedDir,
		Host:        "local",
		BaseRoot:    workDir,
		Actor:       "human:alice",
	})
	gotPol, err := handlers["iteration.workspace.policy.set"](ctx, setRaw)
	if err != nil {
		t.Fatalf("policy.set failed: %v", err)
	}
	pol, ok := gotPol.(store.WorkspacePolicy)
	if !ok || pol.Mode != store.WorkspaceModeSharedDir || pol.AllowParallel {
		t.Fatalf("unexpected policy: %+v", gotPol)
	}

	// Get policy.
	getPol, err := handlers["iteration.workspace.policy.get"](ctx, json.RawMessage(`{"iterationId":"iter-c8a-rpc"}`))
	if err != nil {
		t.Fatalf("policy.get failed: %v", err)
	}
	pol2 := getPol.(store.WorkspacePolicy)
	if pol2.BaseRoot != store.NormalizeWorkspaceRoot(workDir) {
		t.Fatalf("expected baseRoot=%s, got %s", workDir, pol2.BaseRoot)
	}

	// Prepare shared_dir record without workspace client (metadata & prompt notice still recorded).
	prepRaw, _ := json.Marshal(workspacemode.PrepareInput{
		IterationID: "iter-c8a-rpc",
		TaskID:      "T1",
		AttemptNo:   1,
		Host:        "local",
		Cwd:         workDir,
	})
	prepAny, err := handlers["iteration.workspace.prepare"](ctx, prepRaw)
	if err != nil {
		t.Fatalf("workspace.prepare failed: %v", err)
	}
	prepRes := prepAny.(*workspacemode.PrepareResult)
	if !strings.Contains(prepRes.PromptNotice, "in-place") {
		t.Fatalf("expected in-place prompt notice, got %q", prepRes.PromptNotice)
	}

	// Owner lookup resolves the directory back to iter-c8a-rpc / T1.
	ownerRaw, _ := json.Marshal(map[string]any{"host": "local", "dirPath": workDir})
	ownerAny, err := handlers["iteration.workspace.owner"](ctx, ownerRaw)
	if err != nil {
		t.Fatalf("workspace.owner failed: %v", err)
	}
	ownerMap := ownerAny.(map[string]any)
	owners := ownerMap["owners"].([]store.TaskWorkspace)
	if len(owners) != 1 || owners[0].TaskID != "T1" {
		t.Fatalf("unexpected owners: %+v", owners)
	}

	// Rejection notice for shared_dir warns writes remain on disk.
	rejRaw, _ := json.Marshal(map[string]any{
		"iterationId":  "iter-c8a-rpc",
		"taskId":       "T1",
		"attemptNo":    1,
		"rejectReason": "needs formatting fix",
		"actor":        "human:alice",
	})
	rejAny, err := handlers["iteration.workspace.rejection-notice"](ctx, rejRaw)
	if err != nil {
		t.Fatalf("workspace.rejection-notice failed: %v", err)
	}
	rej := rejAny.(workspacemode.RejectionNotice)
	if !rej.WritesRetained {
		t.Fatalf("expected writesRetained=true for shared_dir rejection")
	}

	// Cleanup on shared_dir must be refused.
	cleanRaw, _ := json.Marshal(workspacemode.CleanupInput{
		IterationID: "iter-c8a-rpc",
		TaskID:      "T1",
		AttemptNo:   1,
	})
	_, err = handlers["iteration.workspace.cleanup"](ctx, cleanRaw)
	if !errors.As(err, &rpcErr) || rpcErr.Code != gatewayplugin.ErrCodeInvalidParams {
		t.Fatalf("expected InvalidParams refusing shared_dir cleanup, got %v", err)
	}
}
