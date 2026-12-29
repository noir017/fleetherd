package rework

import (
	"testing"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func TestBuildStartAttemptReqFreshWorktreeOnReopen(t *testing.T) {
	cfg := store.DispatchConfig{
		Host:        "local",
		Cwd:         "/tmp/repo",
		RepoRoot:    "/tmp/repo",
		BaseRef:     "main",
		UseWorktree: true,
	}
	prev := &store.AttemptSession{
		Host:            "local",
		Cwd:             "/tmp/repo/.worktrees/old-a1",
		WorktreeRelPath: ".worktrees/old-a1",
		TopicID:         "topic-old-1",
	}
	chosen := domain.RoleCandidate{AgentID: "worker-1"}

	// Normal rework preserves existing worktree and topic.
	normal := buildStartAttemptReq("it1", "T1", chosen, cfg, prev, "topic-old-1", "fix it", "op-1", "human", false)
	if normal.UseWorktree {
		t.Fatalf("expected normal rework to preserve worktree (UseWorktree=false)")
	}
	if normal.Cwd != prev.Cwd {
		t.Fatalf("expected normal rework Cwd=%q, got %q", prev.Cwd, normal.Cwd)
	}
	if normal.ReuseTopicID != "topic-old-1" {
		t.Fatalf("expected normal rework ReuseTopicID=topic-old-1, got %q", normal.ReuseTopicID)
	}

	// Reopened code task must start a fresh worktree from cfg.BaseRef and not reuse the old session.
	fresh := buildStartAttemptReq("it1", "T1", chosen, cfg, prev, "topic-old-1", "once more", "op-2", "human", true)
	if !fresh.UseWorktree {
		t.Fatalf("expected reopened code task to set UseWorktree=true")
	}
	if fresh.Cwd != cfg.Cwd {
		t.Fatalf("expected reopened code task Cwd=%q, got %q", cfg.Cwd, fresh.Cwd)
	}
	if fresh.ReuseTopicID != "" {
		t.Fatalf("expected reopened code task ReuseTopicID empty, got %q", fresh.ReuseTopicID)
	}
}
