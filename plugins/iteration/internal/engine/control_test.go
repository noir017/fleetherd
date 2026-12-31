package engine

import (
	"context"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func sends(r *rig) int { _, n, _, _ := r.gw.counts(); return n }

func (r *rig) tasksIn(iid string) map[string]int {
	tasks, err := r.st.Tasks(context.Background(), iid)
	if err != nil {
		r.t.Fatal(err)
	}
	out := map[string]int{}
	for _, t := range tasks {
		out[t.Phase]++
	}
	return out
}

func TestPauseFinishesWhatRunsAndStartsNothing(t *testing.T) {
	r := newRig(t)
	r.gw.holdTurn = make(chan struct{})
	it, err := r.eng.Begin(context.Background(), r.plan("k", "one", "two", "three", "four"), Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return sends(r) == 2 })
	res, err := r.eng.Pause(context.Background(), person, IterationInput{Iteration: it.ID, RequestID: "p1"})
	if err != nil {
		t.Fatal(err)
	}
	if res.Iteration.State != store.StatePaused || !slicesContains(res.Iteration.Actions, "resume") || slicesContains(res.Iteration.Actions, "pause") {
		t.Fatalf("after pause: %s", mustJSONText(res.Iteration))
	}
	close(r.gw.holdTurn)
	waitFor(t, func() bool { return r.tasksIn(it.ID)[store.PhaseDone] == 2 })
	r.restart()
	time.Sleep(300 * time.Millisecond)
	if n := sends(r); n != 2 {
		t.Fatalf("%d sessions sent while paused, want the 2 already under way", n)
	}
	if got := r.waitState(it.ID, store.StatePaused, time.Second); got.State != store.StatePaused {
		t.Fatal(got.State)
	}
	for range 2 {
		if _, err := r.eng.Resume(context.Background(), person, IterationInput{Iteration: it.ID, RequestID: "r1"}); err != nil {
			t.Fatal(err)
		}
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	if n := sends(r); n != 4 {
		t.Fatalf("%d sends, want 4", n)
	}
}

func TestTerminateRecordsWhatRunsAndNothingAfter(t *testing.T) {
	r := newRig(t)
	r.gw.holdTurn = make(chan struct{})
	p := r.plan("k", "one", "two", "three")
	it, err := r.eng.Begin(context.Background(), p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return sends(r) == 2 })
	mainBefore := gitOut(t, r.root, "rev-parse", "main")
	res, err := r.eng.Terminate(context.Background(), person, IterationInput{Iteration: it.ID})
	if err != nil {
		t.Fatal(err)
	}
	if res.Iteration.State != store.StateTerminated || len(res.Iteration.Actions) != 0 {
		t.Fatalf("after terminate: %s", mustJSONText(res.Iteration))
	}
	close(r.gw.holdTurn)
	waitFor(t, func() bool {
		outs, _ := r.st.Outputs(context.Background(), it.ID)
		return len(outs) == 2
	})
	r.restart()
	time.Sleep(300 * time.Millisecond)
	if n := sends(r); n != 2 {
		t.Fatalf("%d sends; nothing should be sent once it ended", n)
	}
	if got := gitOut(t, r.root, "rev-parse", "main"); got != mainBefore {
		t.Fatalf("main moved from %s to %s after the iteration ended", mainBefore, got)
	}
	phases := r.tasksIn(it.ID)
	if phases[store.PhaseDone] != 0 || phases[store.PhaseAccept] != 2 || phases[store.PhaseWork] != 1 {
		t.Fatalf("phases %v: the two outputs are recorded and stay where they are, the third task is never started", phases)
	}
	if got := r.waitState(it.ID, store.StateTerminated, time.Second); got.State != store.StateTerminated {
		t.Fatal(got.State)
	}
	board, err := r.eng.Board(context.Background(), r.waitState(it.ID, store.StateTerminated, time.Second))
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range board.Tasks {
		for _, a := range row.Actions {
			if a != "diff" {
				t.Fatalf("task %s offers %v after the iteration ended", row.ID, row.Actions)
			}
		}
	}
	if _, err := r.eng.AddTasks(context.Background(), person, AddInput{Iteration: it.ID, Text: "more"}); err == nil {
		t.Fatal("a task was added to an ended iteration")
	}
	if _, err := r.eng.Resume(context.Background(), person, IterationInput{Iteration: it.ID}); err == nil {
		t.Fatal("an ended iteration was resumed")
	}
}

// An agent does whatever a person does; a managing plugin does too, while lower collaboration levels stay bounded.
func TestAnAgentDoesWhatThePersonDoes(t *testing.T) {
	it := store.Iteration{Config: store.Config{Collab: CollabManage}}
	allOps := []Op{OpView, OpAddTasks, OpVerify, OpInspect, OpAccept, OpReject, OpRetry, OpApprove, OpVerification, OpPause, OpResume,
		OpTerminate, OpCreate, OpSettings}
	for _, op := range allOps {
		if err := authorize(Actor{Kind: ActorAgent, ID: "topic"}, it, op); err != nil {
			t.Errorf("an agent may not %s: %v", op, err)
		}
		if err := authorize(person, it, op); err != nil {
			t.Errorf("the person may not %s: %v", op, err)
		}
		if err := authorize(Actor{Kind: ActorPlugin, ID: "super"}, it, op); err != nil {
			t.Errorf("a managing plugin may not %s: %v", op, err)
		}
	}
}

func TestOnlyManagingPluginsSteer(t *testing.T) {
	plugin := Actor{Kind: ActorPlugin, ID: "super"}
	off := store.Iteration{Config: store.Config{Collab: CollabOff}}
	for _, op := range []Op{OpView, OpAddTasks, OpVerify, OpInspect, OpAccept, OpReject, OpRetry, OpApprove, OpVerification, OpPause, OpResume,
		OpTerminate, OpCreate, OpSettings} {
		if err := authorize(plugin, off, op); err == nil {
			t.Fatalf("an off plugin may %s", op)
		}
	}

	observe := store.Iteration{Config: store.Config{Collab: CollabObserve}}
	if err := authorize(plugin, observe, OpView); err != nil {
		t.Fatalf("an observing plugin may not view: %v", err)
	}
	for _, op := range []Op{OpAddTasks, OpVerify, OpInspect, OpAccept, OpReject, OpRetry, OpApprove, OpVerification, OpPause, OpResume,
		OpTerminate, OpCreate, OpSettings} {
		if err := authorize(plugin, observe, op); err == nil {
			t.Fatalf("an observing plugin may %s", op)
		}
	}

	assist := store.Iteration{Config: store.Config{Collab: CollabAssist}}
	for _, op := range []Op{OpView, OpAddTasks, OpVerify, OpInspect} {
		if err := authorize(plugin, assist, op); err != nil {
			t.Fatalf("an assisting plugin may not %s: %v", op, err)
		}
	}
	for _, op := range []Op{OpAccept, OpReject, OpRetry, OpApprove, OpVerification, OpPause, OpResume, OpTerminate, OpCreate, OpSettings} {
		if err := authorize(plugin, assist, op); err == nil {
			t.Fatalf("an assisting plugin may %s", op)
		}
		if err := authorize(person, assist, op); err != nil {
			t.Fatalf("the person may not %s: %v", op, err)
		}
	}

	manage := store.Iteration{Config: store.Config{Collab: CollabManage}}
	for _, op := range []Op{OpAccept, OpReject, OpApprove, OpVerification, OpSettings, OpPause} {
		if err := authorize(plugin, manage, op); err != nil {
			t.Fatalf("a managing plugin may not %s: %v", op, err)
		}
	}
}
