package execution_test

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// The rule goes with the findings, whether the rework opens a session or goes on in the one there is.
func TestAReworkIsToldToLeaveWhatIsNotItsOwn(t *testing.T) {
	ctx := context.Background()
	st, _, topics, mgr, _ := openTestEnv(t)
	seedIterationAndTasks(t, st, "it", domain.Task{ID: "T1", Title: "One"}, domain.Task{ID: "T2", Title: "Two"})
	if _, err := st.CreateWorktree(ctx, store.TaskWorktree{
		ID: "wt", IterationID: "it", TaskID: "T1", AttemptNo: 1, Host: "local", RepoRoot: "/tmp/repo", WorktreeRel: ".worktrees/a", WorktreeAbs: "/tmp/repo/.worktrees/a",
		Branch: "b", BaseRef: "main", BaseCommit: "0123456789abcdef", Status: store.WorktreeStatusActive,
	}); err != nil {
		t.Fatal(err)
	}
	start := func(task, op, brief, reuse string) store.AttemptSession {
		t.Helper()
		r, err := mgr.StartAttempt(ctx, execution.StartAttemptRequest{IterationID: "it", TaskID: task, AgentID: "worker-a", Cwd: "/tmp/repo", OperationID: op, ExtraBrief: brief, ReuseTopicID: reuse})
		if err != nil {
			t.Fatal(err)
		}
		return r.Session
	}
	opened := func() string { return topics.openCalls[len(topics.openCalls)-1].Prompt }
	first := start("T1", "op-1", "delete notes.txt", "")
	if _, err := mgr.HandleSubmitResult(ctx, json.RawMessage(`{"summary":"done"}`), gatewayplugin.SessionActionContext{Conversation: first.TopicID, Platform: "web", Agent: "worker-a", Turn: 1}); err != nil {
		t.Fatal(err)
	}
	if again := start("T1", "op-2", "delete notes.txt", first.TopicID); again.TopicID != first.TopicID {
		t.Fatalf("the rework opened a session of its own: %+v", again)
	}
	for _, p := range []string{opened(), topics.sendCalls[len(topics.sendCalls)-1].Text} {
		for _, want := range []string{"delete notes.txt", "began from commit 0123456789abcdef", "Do not delete or undo them, even if a finding above asks for it, unless the task requirements themselves say"} {
			if !strings.Contains(p, want) {
				t.Fatalf("missing %q:\n%s", want, p)
			}
		}
	}
	start("T2", "op-3", "", "")
	if p := opened(); strings.Contains(p, "surplus") {
		t.Fatalf("a first attempt has no findings to be careful with:\n%s", p)
	}
}
