package engine

import (
	"context"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func TestASchedulesFiringAddsOneTaskEachTime(t *testing.T) {
	r := newRig(t)
	r.gw.agent = func(topic, cwd, prompt string) (string, error) { return committer(topic, cwd, topic+" "+prompt) }
	p := r.plan("k", "first task")
	p.Config.Schedules = []store.Schedule{{Cron: "0 3 * * *", Text: "nightly check\nlook at the logs"}, {Cron: "x x x x x", Text: "never"}}
	it, err := r.eng.Begin(context.Background(), p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	done := r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	waitFor(t, func() bool { return len(r.gw.triggerKeys()) == 1 })
	waitFor(t, func() bool {
		cur, _ := r.st.Iteration(context.Background(), it.ID)
		return cur.StateReason.Set() && cur.StateReason.Code == "schedule_failed"
	})
	if keys := r.gw.triggerKeys(); keys[0] != triggerKey(it.ID, 0) {
		t.Fatalf("triggers %v", keys)
	}
	for range 3 {
		if err := r.eng.ScheduleFired(context.Background(), it.ID, 0, "2026-12-31T03:00:00.000Z"); err != nil {
			t.Fatal(err)
		}
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	tasks, _ := r.st.Tasks(context.Background(), it.ID)
	if len(tasks) != 2 {
		t.Fatalf("%d tasks after one firing delivered three times: %s", len(tasks), mustJSONText(tasks))
	}
	got := tasks[1]
	if got.Spec.Title != "nightly check" || got.Spec.Body != "look at the logs" || got.Spec.Source.Kind != string(ActorSchedule) ||
		got.Spec.Source.ID != "0" || !got.Approved || got.Phase != store.PhaseDone {
		t.Fatalf("scheduled task %s", mustJSONText(got))
	}
	if done.State != store.StateCompleted {
		t.Fatal(done.State)
	}
	if err := r.eng.ScheduleFired(context.Background(), it.ID, 0, "2027-01-01T03:00:00.000Z"); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { tasks, _ := r.st.Tasks(context.Background(), it.ID); return len(tasks) == 3 })
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)

	if _, err := r.eng.Terminate(context.Background(), person, IterationInput{Iteration: it.ID}); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return len(r.gw.triggerKeys()) == 0 })
	if err := r.eng.ScheduleFired(context.Background(), it.ID, 0, "2027-01-02T03:00:00.000Z"); err != nil {
		t.Fatal(err)
	}
	r.restart()
	time.Sleep(200 * time.Millisecond)
	if tasks, _ := r.st.Tasks(context.Background(), it.ID); len(tasks) != 3 {
		t.Fatalf("%d tasks: an ended iteration took a scheduled one", len(tasks))
	}
	if keys := r.gw.triggerKeys(); len(keys) != 0 {
		t.Fatalf("a restart put back %v", keys)
	}
}

func TestTriggerKeysReadBack(t *testing.T) {
	iid, n, ok := ParseTriggerKey(triggerKey("i0123456789", 4))
	if !ok || iid != "i0123456789" || n != 4 {
		t.Fatal(iid, n, ok)
	}
	if _, _, ok := ParseTriggerKey("something/else"); ok {
		t.Fatal("read a key that is not ours")
	}
}
