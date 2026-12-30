package verification

import (
	"context"
	"strings"
	"testing"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func TestTheReviewerIsToldWhatWasThereBefore(t *testing.T) {
	ctx := context.Background()
	st, topics, _, _, mgr, _ := setupTestEnv(t)
	if _, err := mgr.SetPolicy(ctx, store.VerificationPolicy{IterationID: "iter-1", Mode: domain.VerifyAll}, "human:alice", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateWorktree(ctx, store.TaskWorktree{
		ID: "wt", IterationID: "iter-1", TaskID: "T1", AttemptNo: 1, Host: "local", RepoRoot: "/repo", WorktreeRel: ".worktrees/a", WorktreeAbs: "/repo/.worktrees/a",
		Branch: "b", BaseRef: "main", BaseCommit: "0123456789abcdef", Status: store.WorktreeStatusActive,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.StartVerification(ctx, StartVerificationRequest{
		IterationID: "iter-1", TaskID: "T1", AttemptNo: 1, ApprovedAgents: []string{"reviewer-a"}, Host: "local", Cwd: "/repo/.worktrees/a", OperationID: "op",
	}); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"began from commit 0123456789abcdef", "results of other tasks that were accepted, are not surplus", "do not ask for them to be deleted", "unless the task requirements themselves say"} {
		if !strings.Contains(topics.openCalls[0].Prompt, want) {
			t.Fatalf("missing %q:\n%s", want, topics.openCalls[0].Prompt)
		}
	}
	// Without a worktree there is no commit to name; the rule is the same.
	if p := BuildVerificationBrief(BriefInput{TaskID: "T1"}).Text; strings.Contains(p, "began from commit") || !strings.Contains(p, "are not surplus") {
		t.Fatal(p)
	}
}
