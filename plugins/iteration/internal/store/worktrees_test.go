package store

import (
	"context"
	"errors"
	"testing"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

func TestGetWorktreeForAttemptOrLatest(t *testing.T) {
	ctx := context.Background()
	st, err := Open(ctx, t.TempDir())
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() { _ = st.Close() }()

	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:     "iter-wt",
		Title:  "Worktree Fallback",
		Status: domain.IterationRunning,
	}, "evt-iter", "tester"); err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}
	if _, _, err := st.CreateTask(ctx, domain.Task{
		IterationID: "iter-wt",
		ID:          "T1",
		Title:       "Rework Task",
		Kind:        domain.TaskKindComplete,
		Source:      domain.SourceManual,
	}, "evt-t1", "tester"); err != nil {
		t.Fatalf("CreateTask: %v", err)
	}

	wt1, err := st.CreateWorktree(ctx, TaskWorktree{
		ID:          "wt-1",
		IterationID: "iter-wt",
		TaskID:      "T1",
		AttemptNo:   1,
		Host:        "local",
		RepoRoot:    "/tmp/repo",
		WorktreeRel: ".worktrees/t1-a1",
		WorktreeAbs: "/tmp/repo/.worktrees/t1-a1",
		Branch:      "iter/t1-a1",
		BaseRef:     "main",
		BaseCommit:  "abc123",
		Status:      WorktreeStatusActive,
	})
	if err != nil {
		t.Fatalf("CreateWorktree: %v", err)
	}

	// Rework attempt 2 reuses attempt 1's active worktree.
	got, err := st.GetWorktreeForAttemptOrLatest(ctx, "iter-wt", "T1", 2)
	if err != nil {
		t.Fatalf("GetWorktreeForAttemptOrLatest(attempt=2): %v", err)
	}
	if got.ID != wt1.ID || got.AttemptNo != 1 {
		t.Fatalf("expected attempt 1 worktree %s, got %+v", wt1.ID, got)
	}

	// Once reclaimed, fallback must not return an inactive worktree.
	if _, err := st.MarkWorktreeReclaimed(ctx, wt1.ID); err != nil {
		t.Fatalf("MarkWorktreeReclaimed: %v", err)
	}
	if _, err := st.GetWorktreeForAttemptOrLatest(ctx, "iter-wt", "T1", 2); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("expected ErrNotFound after reclaim, got %v", err)
	}
}
