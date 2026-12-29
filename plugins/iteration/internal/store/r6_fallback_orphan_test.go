package store

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

func TestActiveFallbackHoldCountsAsWaitingHumanAndOrphanWorktreeListing(t *testing.T) {
	ctx := context.Background()
	st, err := Open(ctx, filepath.Join(t.TempDir(), "r6.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:        "iter-r6-fb",
		Title:     "Fallback count test",
		Direction: "test",
		Status:    domain.IterationCompleted,
	}, "ev-it", "test"); err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}
	if _, _, err := st.CreateTask(ctx, domain.Task{
		ID: "T1", IterationID: "iter-r6-fb", Title: "Done", Source: domain.SourceManual, Status: domain.TaskAccepted,
	}, "ev-t1", "test"); err != nil {
		t.Fatalf("CreateTask: %v", err)
	}

	// Before fallback hold: waitingHuman == 0.
	sum0, err := st.GetIterationSummary(ctx, "iter-r6-fb", "2026-12-29")
	if err != nil {
		t.Fatalf("GetIterationSummary: %v", err)
	}
	if sum0.WaitingHumanCount != 0 {
		t.Fatalf("expected 0 waitingHuman before hold, got %d", sum0.WaitingHumanCount)
	}

	// Active fallback hold -> waitingHuman == 1.
	if _, err := st.UpsertLandingFallbackHold(ctx, LandingFallbackHold{
		IterationID:    "iter-r6-fb",
		Host:           "local",
		RepoRoot:       "/tmp/repo",
		TargetRef:      "main",
		FallbackBranch: "iter/fallback/iter-r6-fb",
		FallbackCommit: "abc123",
		Status:         FallbackHoldStatusActive,
	}); err != nil {
		t.Fatalf("UpsertLandingFallbackHold: %v", err)
	}
	sum1, err := st.GetIterationSummary(ctx, "iter-r6-fb", "2026-12-29")
	if err != nil {
		t.Fatalf("GetIterationSummary(with hold): %v", err)
	}
	if sum1.WaitingHumanCount != 1 {
		t.Fatalf("expected 1 waitingHuman with active hold, got %d", sum1.WaitingHumanCount)
	}

	// Orphan worktree (attempt 1 without session) vs non-orphan (attempt 2 with session).
	if _, _, err := st.CreateAttempt(ctx, domain.TaskAttempt{
		IterationID: "iter-r6-fb", TaskID: "T1", Role: domain.RoleWorker, AgentID: "worker-1", Status: domain.AttemptStarting, OperationID: "op-a1",
	}, "ev-a1", "test"); err != nil {
		t.Fatalf("CreateAttempt 1: %v", err)
	}
	if _, _, err := st.CreateAttempt(ctx, domain.TaskAttempt{
		IterationID: "iter-r6-fb", TaskID: "T1", Role: domain.RoleWorker, AgentID: "worker-1", Status: domain.AttemptRunning, OperationID: "op-a2",
	}, "ev-a2", "test"); err != nil {
		t.Fatalf("CreateAttempt 2: %v", err)
	}
	if _, err := st.CreateWorktree(ctx, TaskWorktree{
		ID:          "wt-orphan",
		IterationID: "iter-r6-fb",
		TaskID:      "T1",
		AttemptNo:   1,
		Host:        "local",
		RepoRoot:    "/tmp/repo",
		WorktreeRel: ".worktrees/a1",
		WorktreeAbs: "/tmp/repo/.worktrees/a1",
		Branch:      "iter/t1-a1",
		BaseRef:     "main",
		Status:      WorktreeStatusActive,
		CreatedAt:   1000,
	}); err != nil {
		t.Fatalf("CreateWorktree orphan: %v", err)
	}
	if _, err := st.CreateWorktree(ctx, TaskWorktree{
		ID:          "wt-bound",
		IterationID: "iter-r6-fb",
		TaskID:      "T1",
		AttemptNo:   2,
		Host:        "local",
		RepoRoot:    "/tmp/repo",
		WorktreeRel: ".worktrees/a2",
		WorktreeAbs: "/tmp/repo/.worktrees/a2",
		Branch:      "iter/t1-a2",
		BaseRef:     "main",
		Status:      WorktreeStatusActive,
		CreatedAt:   1000,
	}); err != nil {
		t.Fatalf("CreateWorktree bound: %v", err)
	}
	if _, _, err := st.CreateAttemptSession(ctx, AttemptSession{
		IterationID:     "iter-r6-fb",
		TaskID:          "T1",
		AttemptNo:       2,
		TopicKey:        "tk-2",
		AgentID:         "worker-1",
		Host:            "local",
		OpenOperationID: "op-2",
		Cwd:             "/tmp/repo/.worktrees/a2",
		State:           SessionStateRunning,
	}); err != nil {
		t.Fatalf("CreateAttemptSession: %v", err)
	}

	orphans, err := st.ListReclaimableWorktrees(ctx)
	if err != nil {
		t.Fatalf("ListReclaimableWorktrees: %v", err)
	}
	if len(orphans) != 1 || orphans[0].ID != "wt-orphan" {
		t.Fatalf("expected only wt-orphan, got %+v", orphans)
	}
}
