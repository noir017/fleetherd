package engine

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func refusedAs(t *testing.T, err error, kind, words string) {
	t.Helper()
	var r *Refusal
	if !errors.As(err, &r) || r.Kind != kind || !strings.Contains(r.Msg, words) {
		t.Fatalf("got %v, want a %s refusal saying %q", err, kind, words)
	}
}

func (r *rig) finished(titles ...string) store.Iteration {
	r.t.Helper()
	it, err := r.eng.Begin(context.Background(), r.plan("k", titles...), Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		r.t.Fatal(err)
	}
	return r.waitState(it.ID, store.StateCompleted, 20*time.Second)
}

func TestVerifyIsTiedToOneVersionAndSaysWhoGaveIt(t *testing.T) {
	r := newRig(t)
	it := r.finished("only task")
	ctx := context.Background()
	runs, _ := r.st.TaskRuns(ctx, it.ID, "t1")
	executor := Actor{Kind: ActorAgent, ID: runs[0].TopicID, Agent: "fake"}

	got, err := r.eng.Verify(ctx, executor, VerifyInput{Decision: "pass", Basis: "ran it again; the file is there"})
	if err != nil || !got.Self || got.Rev != 1 || got.Task != "t1" {
		t.Fatalf("the executor's own verdict, with nothing named: %+v, %v", got, err)
	}

	stranger := Actor{Kind: ActorAgent, ID: "web:elsewhere", Agent: "other"}
	_, err = r.eng.Verify(ctx, stranger, VerifyInput{Iteration: it.ID, Task: "t1", Decision: "pass", Basis: "looked"})
	refusedAs(t, err, RefusedInvalid, "the current one is 1")
	_, err = r.eng.Verify(ctx, stranger, VerifyInput{Iteration: it.ID, Task: "t1", Rev: 2, Decision: "reject", Basis: "x"})
	refusedAs(t, err, RefusedInvalid, "has no version 2")
	_, err = r.eng.Verify(ctx, stranger, VerifyInput{Iteration: it.ID, Task: "t1", Rev: 1, Decision: "pass"})
	refusedAs(t, err, RefusedInvalid, "needs its basis")
	got, err = r.eng.Verify(ctx, stranger, VerifyInput{Iteration: it.ID, Task: "t1", Rev: 1, Decision: "reject", Basis: "the file is empty"})
	if err != nil || got.Self {
		t.Fatalf("another agent's verdict: %+v, %v", got, err)
	}
	out, _ := r.st.Output(ctx, it.ID, "t1", 1)
	if out.Review == nil || out.Review.By.ID != "web:elsewhere" || out.Review.Decision != "reject" {
		t.Fatalf("recorded verdict %+v", out.Review)
	}
	hist, _ := r.st.History(ctx, it.ID, 0, 500)
	verdicts := 0
	for _, h := range hist {
		if h.Kind == "verdict" {
			verdicts++
		}
	}
	if verdicts != 2 {
		t.Fatalf("%d verdicts in the history, want both", verdicts)
	}

	watcher := Actor{Kind: ActorPlugin, ID: "super"}
	if err := r.st.Tx(ctx, func(tx *store.Tx) error {
		c := it.Config
		c.Collab = CollabObserve
		return tx.UpdateIteration(ctx, it.ID, store.IterationUpdate{Config: &c})
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := r.eng.View(ctx, watcher, ViewInput{Iteration: it.ID}); err != nil {
		t.Fatalf("an observing plugin reads: %v", err)
	}
	_, err = r.eng.Verify(ctx, watcher, VerifyInput{Iteration: it.ID, Task: "t1", Rev: 1, Decision: "pass", Basis: "ok"})
	refusedAs(t, err, RefusedDenied, "access denied")
	_, err = r.eng.View(ctx, watcher, ViewInput{Iteration: "nothing-here"})
	refusedAs(t, err, RefusedDenied, "access denied")
}

func TestAnAgentAddsWorkToAFinishedIteration(t *testing.T) {
	r := newRig(t)
	it := r.finished("first")
	ctx := context.Background()
	other := Actor{Kind: ActorAgent, ID: "web:elsewhere", Agent: "other"}
	res, err := r.eng.AddTasks(ctx, other, AddInput{Iteration: it.ID, Text: "- second\n  with details\n2. third", RequestID: "r1"})
	if err != nil || len(res.Tasks) != 2 || !res.Tasks[0].Approved {
		t.Fatalf("%+v %v", res, err)
	}
	again, err := r.eng.AddTasks(ctx, other, AddInput{Iteration: it.ID, Text: "- second\n  with details\n2. third", RequestID: "r1"})
	if err != nil || again.Tasks[0].ID != res.Tasks[0].ID {
		t.Fatalf("the same request added again: %+v %v", again, err)
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	tasks, _ := r.st.Tasks(ctx, it.ID)
	if len(tasks) != 3 || tasks[1].Spec.Body != "with details" || tasks[2].Spec.Title != "third" || tasks[1].Spec.Source.ID != "web:elsewhere" {
		t.Fatalf("tasks %s", mustJSONText(tasks))
	}
	_, err = r.eng.AddTasks(ctx, other, AddInput{Iteration: it.ID, Tasks: []TaskInput{{Title: "x", Needs: []string{"t9"}}}})
	refusedAs(t, err, RefusedInvalid, `needs "t9"`)
}

func TestWhatAnAgentAddsWaitsWhenEveryChangeIsReviewed(t *testing.T) {
	r := newRig(t)
	p := r.plan("k", "first")
	p.Config.PlanReview = "each"
	it, err := r.eng.Begin(context.Background(), p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	res, err := r.eng.AddTasks(context.Background(), Actor{Kind: ActorAgent, ID: "c"}, AddInput{Iteration: it.ID, Text: "proposed"})
	if err != nil || res.Tasks[0].Approved {
		t.Fatalf("%+v %v", res, err)
	}
	time.Sleep(300 * time.Millisecond)
	if _, sends, _, _ := r.gw.counts(); sends != 1 {
		t.Fatalf("an unapproved task was sent out (%d sends)", sends)
	}
}

func TestParseTasks(t *testing.T) {
	got := ParseTasks("1. one\n   detail a\n\n- [ ] two\n* three\nfour\n\tdetail b")
	want := []TaskInput{{Title: "one", Body: "detail a"}, {Title: "two"}, {Title: "three"}, {Title: "four", Body: "detail b"}}
	if mustJSONText(got) != mustJSONText(want) {
		t.Fatalf("%s", mustJSONText(got))
	}
}
