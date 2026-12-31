package engine

import (
	"context"
	"errors"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/noir017/fleetherd/sdk/go/memory"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func modeWakeOf(prompt string) string {
	switch {
	case strings.Contains(prompt, "It has just started"):
		return WakeStart
	case strings.Contains(prompt, "Every task on the current list is finished") || strings.Contains(prompt, "Every task on its list is done."):
		return WakeDone
	case strings.Contains(prompt, "New facts arrived"):
		return WakeFacts
	case strings.Contains(prompt, "this is one of those times"):
		return WakeInterval
	}
	return "?"
}

func (r *rig) waitManagerRuns(iid string, want int, limit time.Duration) []store.Run {
	r.t.Helper()
	deadline := time.Now().Add(limit)
	for time.Now().Before(deadline) {
		runs, err := r.st.IterationRuns(context.Background(), iid)
		if err != nil {
			r.t.Fatal(err)
		}
		var settled []store.Run
		for _, run := range runs {
			if run.Role == store.RoleManager && runSettled(run) {
				settled = append(settled, run)
			}
		}
		if len(settled) >= want {
			return settled
		}
		time.Sleep(20 * time.Millisecond)
	}
	r.t.Fatalf("timed out waiting for %d settled manager runs on %s", want, iid)
	return nil
}

func (r *rig) waitReason(iid, code string, limit time.Duration) store.Iteration {
	r.t.Helper()
	deadline := time.Now().Add(limit)
	for time.Now().Before(deadline) {
		it, err := r.st.Iteration(context.Background(), iid)
		if err != nil {
			r.t.Fatal(err)
		}
		if it.StateReason.Set() && it.StateReason.Code == code {
			return it
		}
		time.Sleep(20 * time.Millisecond)
	}
	it, _ := r.st.Iteration(context.Background(), iid)
	r.t.Fatalf("timed out waiting for state reason %q on %s (got state=%s reason=%v)", code, iid, it.State, it.StateReason)
	return store.Iteration{}
}

func TestGoalModeDecompositionTwoBatchesPlanReviewAndCompletion(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	var w wakes
	var batchRound atomic.Int32

	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		if !strings.Contains(r.gw.topic(topic).key, ":manager") {
			return committer(topic, cwd, prompt)
		}
		wake := modeWakeOf(prompt)
		w.add(wake)
		actor := Actor{Kind: ActorAgent, ID: topic, Agent: "boss"}
		switch wake {
		case WakeStart:
			if !strings.Contains(prompt, "Goal completion criteria:") || !strings.Contains(prompt, "All endpoints have tests") {
				t.Errorf("goal criteria missing from manager brief:\n%s", prompt)
			}
			// Attempting to complete on empty list must be refused.
			if _, err := r.engine().Complete(ctx, actor, CompleteInput{Basis: "empty", Evidence: []string{"t1"}}); err == nil {
				t.Errorf("expected Complete on empty list to fail")
			}
			if _, err := r.engine().AddTasks(ctx, actor, AddInput{
				Tasks: []TaskInput{
					{Ref: "a", Title: "batch1-task1"},
					{Ref: "b", Title: "batch1-task2", Needs: []string{"a"}},
				},
				RequestID: "goal-b1",
			}); err != nil {
				t.Errorf("add batch 1: %v", err)
			}
			batchRound.Store(1)
		case WakeDone:
			round := batchRound.Add(1)
			if round == 2 {
				// Bad evidence must be refused.
				if _, err := r.engine().Complete(ctx, actor, CompleteInput{Basis: "premature", Evidence: []string{"t999"}}); err == nil {
					t.Errorf("expected Complete with bad evidence to fail")
				}
				// Evidence insufficient -> supplement batch 2.
				if _, err := r.engine().AddTasks(ctx, actor, AddInput{
					Tasks: []TaskInput{
						{Title: "batch2-task3", Needs: []string{"t1", "t2"}},
					},
					RequestID: "goal-b2",
				}); err != nil {
					t.Errorf("add batch 2: %v", err)
				}
			} else if round == 3 {
				// All criteria satisfied -> complete with verifiable outcome IDs.
				if _, err := r.engine().Complete(ctx, actor, CompleteInput{
					Basis:    "Verified t1, t2, t3 outcomes meet all criteria.",
					Evidence: []string{"t1", "t2", "t3"},
				}); err != nil {
					t.Errorf("complete goal: %v", err)
				}
			}
		}
		return "ok", nil
	}

	p := r.withManager(r.plan("goal-k"), 0)
	p.Config.Stop = StopGoal
	p.Config.Direction = "Deliver clean API module"
	p.Config.GoalCriteria = "All endpoints have tests and pass review"
	p.Config.Constraints = "Do not break existing callers"
	p.Config.PlanReview = "first"
	p.Config.Collab = CollabOff // Super Agent disabled
	p.Tasks = nil

	it, err := r.eng.Begin(ctx, p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}

	// Wait for m1 to settle and add batch 1.
	r.waitManagerRuns(it.ID, 1, 10*time.Second)
	tasks, err := r.st.Tasks(ctx, it.ID)
	if err != nil || len(tasks) != 2 {
		t.Fatalf("batch 1 tasks: len=%d err=%v", len(tasks), err)
	}
	// Under planReview="first", first batch from main agent must wait for human approval.
	if tasks[0].Approved || tasks[1].Approved {
		t.Fatalf("expected batch 1 to await approval under planReview=first: %+v", tasks)
	}
	// Completing while tasks are pending/unapproved must be refused.
	if _, err := r.eng.Complete(ctx, Actor{Kind: ActorHuman, ID: "me"}, CompleteInput{
		IterationInput: IterationInput{Iteration: it.ID},
		Basis:          "too early",
	}); err == nil {
		t.Fatalf("expected Complete to fail while tasks are unapproved/pending")
	}

	// Human approves batch 1 -> batch 1 runs -> m2 wakes -> adds batch 2 (auto-approved under planReview=first) -> batch 2 runs -> m3 completes goal.
	for _, tk := range tasks {
		if _, err := r.eng.Approve(ctx, Actor{Kind: ActorHuman, ID: "me"}, DecideInput{Iteration: it.ID, Task: tk.ID}); err != nil {
			t.Fatalf("approve %s: %v", tk.ID, err)
		}
	}

	done := r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	if done.State != store.StateCompleted {
		t.Fatalf("want completed, got %s", done.State)
	}
	r.waitManagerRuns(it.ID, 3, 5*time.Second)
	if got := w.list(); strings.Join(got, ",") != "start,done,done" {
		t.Fatalf("wakes = %v, want [start done done]", got)
	}

	// Verify batch 2 task was auto-approved under planReview="first" and completed.
	finalTasks, err := r.st.Tasks(ctx, it.ID)
	if err != nil || len(finalTasks) != 3 {
		t.Fatalf("final tasks: len=%d err=%v", len(finalTasks), err)
	}
	for _, tk := range finalTasks {
		if tk.Phase != store.PhaseDone || !tk.Approved {
			t.Fatalf("task %s not done/approved: phase=%s approved=%v", tk.ID, tk.Phase, tk.Approved)
		}
	}
	// Verify goal_completed history record exists.
	hist, err := r.st.History(ctx, it.ID, 0, 200)
	if err != nil {
		t.Fatal(err)
	}
	foundGoalCompleted := false
	for _, h := range hist {
		if h.Kind == "goal_completed" {
			foundGoalCompleted = true
			break
		}
	}
	if !foundGoalCompleted {
		t.Fatalf("expected goal_completed in history")
	}
	// Ensure no 4th manager wake happens after completion.
	r.eng.Wake(it.ID)
	time.Sleep(150 * time.Millisecond)
	if got := w.list(); len(got) != 3 {
		t.Fatalf("unexpected extra manager wake after completion: %v", got)
	}
}

func TestGoalModeGuardsNoFalseCompletionAndPlanReviewEach(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	var w wakes

	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		if !strings.Contains(r.gw.topic(topic).key, ":manager") {
			return committer(topic, cwd, prompt)
		}
		wake := modeWakeOf(prompt)
		w.add(wake)
		// Manager ends reply without adding tasks or calling complete -> must NOT complete!
		return "still thinking", nil
	}

	p := r.withManager(r.plan("goal-guard"), 0)
	p.Config.Stop = StopGoal
	p.Config.Direction = "Reach target quality"
	p.Config.Acceptance = "all" // requires explicit acceptance
	p.Config.PlanReview = "each"
	p.Config.Collab = CollabOff
	p.Tasks = nil

	it, err := r.eng.Begin(ctx, p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	r.waitManagerRuns(it.ID, 1, 10*time.Second)
	waiting := r.waitReason(it.ID, "goal_waiting", 5*time.Second)
	if waiting.State != store.StateRunning {
		t.Fatalf("empty goal iteration must stay running, got %s", waiting.State)
	}

	// Agent adds a task under planReview="each" -> must not be approved.
	addRes, err := r.eng.AddTasks(ctx, Actor{Kind: ActorAgent, ID: "main-chat", Agent: "boss"}, AddInput{
		Iteration: it.ID,
		Tasks:     []TaskInput{{Title: "unaccepted-work"}},
	})
	if err != nil || len(addRes.Tasks) != 1 || addRes.Tasks[0].Approved {
		t.Fatalf("planReview=each should leave agent task unapproved: %+v %v", addRes.Tasks, err)
	}
	// Approve task -> it runs and stops at PhaseAccept because acceptance="all".
	if _, err := r.eng.Approve(ctx, Actor{Kind: ActorHuman, ID: "me"}, DecideInput{Iteration: it.ID, Task: "t1"}); err != nil {
		t.Fatal(err)
	}
	r.waitTask(it.ID, "t1", func(tk store.Task) bool { return tk.Phase == store.PhaseAccept })

	// Completing while t1 is waiting acceptance must be refused.
	_, err = r.eng.Complete(ctx, Actor{Kind: ActorHuman, ID: "me"}, CompleteInput{
		IterationInput: IterationInput{Iteration: it.ID},
		Basis:          "try before accept",
	})
	var ref *Refusal
	if !errors.As(err, &ref) || ref.Said == nil || ref.Said.Code != "goal_tasks_pending" {
		t.Fatalf("expected goal_tasks_pending refusal, got %v", err)
	}
}

func TestExploreModeSleepsWithoutSpinAndResumesOnNewFactsAcrossRestart(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	memStore, err := memory.Open(ctx, filepath.Join(t.TempDir(), "memory.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = memStore.Close() })
	r.mem = memStore
	r.eng.mem = memStore

	var w wakes
	var wakeNum atomic.Int32
	installAgent := func() {
		r.gw.agent = func(topic, cwd, prompt string) (string, error) {
			if !strings.Contains(r.gw.topic(topic).key, ":manager") {
				return committer(topic, cwd, prompt)
			}
			wake := modeWakeOf(prompt)
			w.add(wake)
			n := wakeNum.Add(1)
			actor := Actor{Kind: ActorAgent, ID: topic, Agent: "boss"}
			switch n {
			case 1:
				// Manager writes its OWN memory note and adds no tasks -> must enter sleep without self-waking!
				if _, err := r.engine().MemoryPut(ctx, actor, MemoryPutInput{
					Key:     "manager-note",
					Title:   "Initial scan",
					Content: "Nothing actionable yet; sleeping.",
				}); err != nil {
					t.Errorf("manager memory put: %v", err)
				}
			case 2:
				// Woken by external memory fact -> add one exploration task.
				if _, err := r.engine().AddTasks(ctx, actor, AddInput{
					Tasks:     []TaskInput{{Title: "explore-followup"}},
					RequestID: "exp-1",
				}); err != nil {
					t.Errorf("explore add task: %v", err)
				}
			case 3:
				// Woken after explore-followup finished -> nothing more to do -> sleep again.
			case 4:
				// Woken by updated constraints/direction -> stay sleeping after check.
			}
			return "ok", nil
		}
	}
	installAgent()

	p := r.withManager(r.plan("explore-k"), 0)
	p.Config.Stop = StopExplore
	p.Config.Direction = "Continuously discover reliability gaps"
	p.Config.Constraints = "Read-only investigation unless clear bug found"
	p.Config.PlanReview = "auto"
	p.Config.Collab = CollabOff // Super Agent disabled
	p.Tasks = nil

	it, err := r.eng.Begin(ctx, p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}

	// 1. After m1 settles with its own memory write and no tasks, exploration sleeps with zero repeated wakes.
	r.waitManagerRuns(it.ID, 1, 10*time.Second)
	sleeping := r.waitReason(it.ID, "explore_sleeping", 5*time.Second)
	if sleeping.State != store.StateRunning {
		t.Fatalf("explore must remain running while sleeping, got %s", sleeping.State)
	}
	// Repeated wakes while idle must NOT invoke model again.
	for range 3 {
		r.eng.Wake(it.ID)
		time.Sleep(50 * time.Millisecond)
	}
	if got := w.list(); len(got) != 1 {
		t.Fatalf("expected 1 wake (no idle spin), got %v", got)
	}

	// 2. Restart engine -> must stay sleeping with zero repeated model calls.
	r.restart()
	r.eng.mem = memStore
	installAgent()
	r.eng.Wake(it.ID)
	time.Sleep(150 * time.Millisecond)
	if got := w.list(); len(got) != 1 {
		t.Fatalf("expected no wake after restart while sleeping, got %v", got)
	}

	// 3. External memory fact arrives -> wakes m2 with WakeFacts -> adds task -> task finishes -> wakes m3 with WakeDone -> sleeps again.
	if _, err := r.eng.MemoryPut(ctx, Actor{Kind: ActorHuman, ID: "me"}, MemoryPutInput{
		Iteration: it.ID,
		Key:       "new-signal",
		Title:     "Crash log",
		Content:   "Found timeout spike in module X",
	}); err != nil {
		t.Fatal(err)
	}
	r.waitManagerRuns(it.ID, 3, 20*time.Second)
	r.waitReason(it.ID, "explore_sleeping", 5*time.Second)

	// 4. Updated direction/constraints via Reconfigure -> wakes m4 with WakeFacts -> returns to sleep.
	if _, err := r.eng.Reconfigure(ctx, Actor{Kind: ActorHuman, ID: "me"}, it.ID, Approval{ViewToken: "approval-token-0123456789"}, func(cur store.Iteration) (store.Config, []*store.Msg) {
		next := cur.Config
		next.Constraints = "Also check memory leaks"
		return next, nil
	}); err != nil {
		t.Fatal(err)
	}
	r.waitManagerRuns(it.ID, 4, 10*time.Second)
	r.waitReason(it.ID, "explore_sleeping", 5*time.Second)

	wantWakes := []string{WakeStart, WakeFacts, WakeDone, WakeFacts}
	if got := w.list(); !slices.Equal(got, wantWakes) {
		t.Fatalf("explore wakes = %v, want %v", got, wantWakes)
	}
}
