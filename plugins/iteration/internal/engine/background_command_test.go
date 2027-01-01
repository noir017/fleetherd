package engine

import (
	"context"
	"testing"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func TestCheckSettlesWhenUnknownHarnessBackgroundCommandEndsWithoutSecondTurn(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()

	// Worker starts a waking background command on a harness that does not report its own background tasks:
	// Turn 1 ends with BackgroundTasks=1, then later the command stops/cancels with no Turn 2, so live
	// Topic.BackgroundTasks becomes nil while LatestTurn.BackgroundTasks remains 1.
	var workerTopic string
	r.gw.agent = func(topic, cwd, _ string) (string, error) {
		r.gw.mu.Lock()
		tp := r.gw.topics[topic]
		tp.bgUnknown = true
		tp.bgTasks = 1
		workerTopic = topic
		r.gw.mu.Unlock()
		return "started background command", nil
	}

	p := r.plan("bg-stop", "run long check")
	it, err := r.eng.Begin(ctx, p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}

	// Wait until Turn 1 has ended and the run stays in RunWorking because BackgroundTasks=1.
	waitFor(t, func() bool {
		runs, _ := r.st.TaskRuns(ctx, it.ID, "t1")
		return len(runs) == 1 && runs[0].State == store.RunWorking && runs[0].Result.Last != nil
	})
	runs, err := r.st.TaskRuns(ctx, it.ID, "t1")
	if err != nil || len(runs) != 1 {
		t.Fatalf("runs: %v %v", runs, err)
	}

	// A periodic check while the command is still running must keep the run in RunWorking.
	if err := r.eng.check(ctx, runs[0]); err != nil {
		t.Fatal(err)
	}
	runs, _ = r.st.TaskRuns(ctx, it.ID, "t1")
	if runs[0].State != store.RunWorking {
		t.Fatalf("expected RunWorking while background command is active, got %s", runs[0].State)
	}

	// Now the background command is stopped/lost without waking the session: live Topic.BackgroundTasks becomes nil.
	r.gw.mu.Lock()
	r.gw.topics[workerTopic].bgTasks = 0
	r.gw.mu.Unlock()

	// Next check must settle the run rather than waiting forever on the stale LatestTurn.BackgroundTasks=1.
	if err := r.eng.check(ctx, runs[0]); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		got, _ := r.st.TaskRuns(ctx, it.ID, "t1")
		return len(got) == 1 && got[0].State != store.RunWorking
	})
}
