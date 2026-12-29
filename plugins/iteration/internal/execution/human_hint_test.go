package execution_test

import (
	"context"
	"strings"
	"testing"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
)

func TestEveryAttemptIsToldWhatThePersonSaid(t *testing.T) {
	ctx := context.Background()
	st, _, topics, mgr, _ := openTestEnv(t)
	seedIterationAndTasks(t, st, "iter-hint", domain.Task{
		ID:          "t-hint",
		Title:       "Retry with guidance",
		Description: "Do the work",
		Status:      domain.TaskQueued,
		Kind:        domain.TaskKindComplete,
	})

	const wantHint = "Use Option B and skip snapshot updates"
	if err := st.SetTaskHumanHint(ctx, "iter-hint", "t-hint", wantHint); err != nil {
		t.Fatalf("SetTaskHumanHint: %v", err)
	}

	_, err := mgr.StartAttempt(ctx, execution.StartAttemptRequest{
		IterationID: "iter-hint",
		TaskID:      "t-hint",
		AgentID:     "worker-1",
		Cwd:         t.TempDir(),
	})
	if err != nil {
		t.Fatalf("StartAttempt: %v", err)
	}
	if len(topics.openCalls) != 1 {
		t.Fatalf("expected 1 open call, got %d", len(topics.openCalls))
	}
	if !strings.Contains(topics.openCalls[0].Prompt, wantHint) {
		t.Fatalf("expected prompt to contain human hint %q, got:\n%s", wantHint, topics.openCalls[0].Prompt)
	}

	// The next attempt, whatever became of this one, still hears it.
	if _, err := mgr.StartAttempt(ctx, execution.StartAttemptRequest{
		IterationID: "iter-hint", TaskID: "t-hint", AgentID: "worker-1", Cwd: t.TempDir(),
	}); err != nil {
		t.Fatalf("StartAttempt 2: %v", err)
	}
	if n := len(topics.openCalls); n != 2 || !strings.Contains(topics.openCalls[1].Prompt, wantHint) {
		t.Fatalf("expected the second attempt to be told as well, got %d open calls", n)
	}
}
