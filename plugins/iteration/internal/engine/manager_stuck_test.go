package engine

import (
	"context"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func TestManagerWakeOnStuckReasons(t *testing.T) {
	included := []string{
		WaitRunFailed,
		WaitReviewMissing,
		WaitReworkLimit,
		WaitNeedsDecision,
		WaitMergeBlocked,
		WaitMergeConflict,
		WaitCheckFailed,
		WaitCheckEnv,
		WaitCheckDenied,
		WaitInputs,
	}
	excluded := []string{
		WaitQuota,
		WaitAgents,
		WaitHumanAccept,
	}

	e := &Engine{now: time.Now, minute: time.Minute}
	settledStart := []store.Run{{
		ID:      "i1.m1",
		Role:    store.RoleManager,
		State:   store.RunCollected,
		EndedAt: 1000,
		Input:   store.RunInput{Wake: WakeStart, WakeReasons: []string{WakeStart}},
	}}
	it := store.Iteration{
		ID:    "i1",
		State: store.StateRunning,
		Config: store.Config{
			Title: "stuck-reasons",
			Stop:  StopList,
		},
	}

	for _, reason := range included {
		t.Run("include_"+reason, func(t *testing.T) {
			on := true
			mgrOn := &store.Manager{Candidate: store.Candidate{Agent: "boss"}, WakeOnStuck: &on}
			tasks := []store.Task{{
				ID:         "t1",
				Phase:      store.PhaseWork,
				WaitReason: reason,
				Revision:   3,
				OutputRev:  1,
				Reworks:    1,
			}}
			reasons, _, stuck, _, _ := e.managerReasons(it, mgrOn, tasks, settledStart, nil, nil)
			if !slices.Contains(reasons, WakeStuck) {
				t.Fatalf("reason %q should trigger WakeStuck, got reasons=%v", reason, reasons)
			}
			if len(stuck) != 1 {
				t.Fatalf("reason %q expected 1 stuck mark, got %v", reason, stuck)
			}

			off := false
			mgrOff := &store.Manager{Candidate: store.Candidate{Agent: "boss"}, WakeOnStuck: &off}
			reasonsOff, _, stuckOff, _, _ := e.managerReasons(it, mgrOff, tasks, settledStart, nil, nil)
			if slices.Contains(reasonsOff, WakeStuck) || len(stuckOff) != 0 {
				t.Fatalf("reason %q with wakeOnStuck=false should not trigger WakeStuck, got reasons=%v stuck=%v", reason, reasonsOff, stuckOff)
			}
		})
	}

	for _, reason := range excluded {
		t.Run("exclude_"+reason, func(t *testing.T) {
			on := true
			mgrOn := &store.Manager{Candidate: store.Candidate{Agent: "boss"}, WakeOnStuck: &on}
			tasks := []store.Task{{
				ID:         "t1",
				Phase:      store.PhaseAccept,
				WaitReason: reason,
				Revision:   3,
				OutputRev:  1,
			}}
			reasons, _, stuck, _, _ := e.managerReasons(it, mgrOn, tasks, settledStart, nil, nil)
			if slices.Contains(reasons, WakeStuck) || len(stuck) != 0 {
				t.Fatalf("excluded reason %q must not trigger WakeStuck, got reasons=%v stuck=%v", reason, reasons, stuck)
			}
		})
	}
}

func TestManagerWakeOnReviewMissingEndToEnd(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()

	var reviewCalls atomic.Int32
	var mgrMu sync.Mutex
	var mgrPrompts []string

	r.gw.agent = func(topic, cwd, text string) (string, error) {
		tp := r.gw.topic(topic)
		switch {
		case strings.Contains(tp.key, ":manager:"):
			mgrMu.Lock()
			mgrPrompts = append(mgrPrompts, text)
			mgrMu.Unlock()
			return "noted", nil
		case strings.Contains(tp.key, ":review:"):
			n := reviewCalls.Add(1)
			if n <= 2 {
				return "finished review without calling verify", nil
			}
			curT, _ := r.st.Task(ctx, strings.Split(tp.key, ":")[1], "t1")
			if _, err := r.engine().Verify(ctx, Actor{Kind: ActorAgent, ID: topic, Agent: "checker"}, VerifyInput{
				Task: "t1", Rev: curT.OutputRev, Decision: "pass", Basis: "looks good on retry",
			}); err != nil {
				t.Errorf("verify t1: %v", err)
			}
			return "passed", nil
		default:
			return committer(topic, cwd, text)
		}
	}

	p := r.plan("review-missing", "fix bug")
	p.Config.Verification = "all"
	p.Config.Acceptance = "auto"
	p.Config.Reviewers = []store.Candidate{{Agent: "checker", Host: "local"}}
	p.Config.Manager = &store.Manager{
		Candidate:    store.Candidate{Agent: "boss", Host: "local"},
		Instructions: "Handle stuck tasks.",
	}

	it, err := r.eng.Begin(ctx, p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}

	r.waitTask(it.ID, "t1", waitingFor(WaitReviewMissing))

	// Manager must be woken for review_missing (m1=start, m2=stuck).
	waitFor(t, func() bool {
		var rs []store.Run
		_ = r.st.Tx(ctx, func(tx *store.Tx) error {
			rs, _ = tx.RoleRuns(ctx, it.ID, store.RoleManager)
			return nil
		})
		return len(rs) >= 2 && rs[1].State == store.RunCollected
	})

	// Repeated wakes and plugin restart must NOT wake the manager again for the same stuck episode.
	for range 3 {
		r.eng.Wake(it.ID)
	}
	time.Sleep(100 * time.Millisecond)
	r.restart()
	time.Sleep(150 * time.Millisecond)

	var runs []store.Run
	_ = r.st.Tx(ctx, func(tx *store.Tx) error {
		runs, _ = tx.RoleRuns(ctx, it.ID, store.RoleManager)
		return nil
	})
	if len(runs) != 2 {
		t.Fatalf("expected exactly 2 manager runs (start + 1 stuck) across wakes and restart, got %d", len(runs))
	}
	if !slices.Contains(runs[1].Input.WakeReasons, WakeStuck) {
		t.Fatalf("m2 wake reasons %v missing %q", runs[1].Input.WakeReasons, WakeStuck)
	}

	mgrMu.Lock()
	m2Prompt := mgrPrompts[1]
	mgrMu.Unlock()
	for _, want := range []string{"t1", "fix bug", WaitReviewMissing, "workTopic=", "reviewTopic=", "iterations retry"} {
		if !strings.Contains(m2Prompt, want) {
			t.Fatalf("m2 prompt missing %q:\n%s", want, m2Prompt)
		}
	}

	// Retry t1: reviewer misses verdict a second time -> counts as a new stuck episode and wakes m3.
	if _, err := r.eng.Retry(ctx, person, DecideInput{Iteration: it.ID, Task: "t1"}); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		var rs []store.Run
		_ = r.st.Tx(ctx, func(tx *store.Tx) error {
			rs, _ = tx.RoleRuns(ctx, it.ID, store.RoleManager)
			return nil
		})
		return len(rs) >= 3 && rs[2].State == store.RunCollected
	})
	if len(runs) == 3 {
		t.Fatalf("unexpected")
	}

	// Retry t1 again: reviewer passes on 3rd attempt -> task completes and iteration finishes.
	if _, err := r.eng.Retry(ctx, person, DecideInput{Iteration: it.ID, Task: "t1"}); err != nil {
		t.Fatal(err)
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
}

func TestManagerWakeOnStuckMultipleTasksAndUncommitted(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()

	holdStart := make(chan struct{})
	startEntered := make(chan struct{}, 1)
	var mgrMu sync.Mutex
	var mgrPrompts []string

	r.gw.agent = func(topic, cwd, text string) (string, error) {
		tp := r.gw.topic(topic)
		switch {
		case strings.Contains(tp.key, ":manager:"):
			mgrMu.Lock()
			mgrPrompts = append(mgrPrompts, text)
			idx := len(mgrPrompts)
			mgrMu.Unlock()
			if idx == 1 {
				startEntered <- struct{}{}
				<-holdStart
			}
			return "handled", nil
		case strings.Contains(tp.key, ":review:"):
			return "no verdict given", nil
		default:
			if strings.Contains(text, "dirty work") {
				// Leave an uncommitted file in the worktree so it enters needs_decision with uncommitted_changes.
				mustWrite(t, cwd+"/wip.txt", "uncommitted\n")
				return "left uncommitted work", nil
			}
			return committer(topic, cwd, text)
		}
	}

	p := r.plan("multi-stuck", "missing review", "dirty work")
	p.Config.Concurrency = 2
	p.Config.Verification = "pick"
	p.Config.Acceptance = "auto"
	p.Config.Reviewers = []store.Candidate{{Agent: "checker", Host: "local"}}
	p.Tasks[0].Spec.Verify = "require"
	p.Tasks[1].Spec.Verify = "waive"
	p.Config.Manager = &store.Manager{
		Candidate:    store.Candidate{Agent: "boss", Host: "local"},
		Instructions: "Check stuck tasks.",
	}

	it, err := r.eng.Begin(ctx, p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}

	<-startEntered
	r.waitTask(it.ID, "t1", waitingFor(WaitReviewMissing))
	r.waitTask(it.ID, "t2", waitingFor(WaitNeedsDecision))

	// Pause before releasing m1: while paused, stuck tasks must NOT wake m2.
	if _, err := r.eng.Pause(ctx, person, PauseInput{IterationInput: IterationInput{Iteration: it.ID}}); err != nil {
		t.Fatal(err)
	}
	close(holdStart)
	waitFor(t, func() bool {
		var rs []store.Run
		_ = r.st.Tx(ctx, func(tx *store.Tx) error {
			rs, _ = tx.RoleRuns(ctx, it.ID, store.RoleManager)
			return nil
		})
		return len(rs) == 1 && rs[0].State == store.RunCollected
	})
	r.eng.Wake(it.ID)
	time.Sleep(100 * time.Millisecond)
	var runs []store.Run
	_ = r.st.Tx(ctx, func(tx *store.Tx) error {
		runs, _ = tx.RoleRuns(ctx, it.ID, store.RoleManager)
		return nil
	})
	if len(runs) != 1 {
		t.Fatalf("paused iteration should not wake manager, got %d runs", len(runs))
	}

	// Resume: both t1 and t2 are stuck -> must coalesce into ONE manager run containing both.
	if _, err := r.eng.Resume(ctx, person, IterationInput{Iteration: it.ID}); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		var rs []store.Run
		_ = r.st.Tx(ctx, func(tx *store.Tx) error {
			rs, _ = tx.RoleRuns(ctx, it.ID, store.RoleManager)
			return nil
		})
		return len(rs) == 2 && rs[1].State == store.RunCollected
	})
	time.Sleep(150 * time.Millisecond)
	_ = r.st.Tx(ctx, func(tx *store.Tx) error {
		runs, _ = tx.RoleRuns(ctx, it.ID, store.RoleManager)
		return nil
	})
	if len(runs) != 2 {
		t.Fatalf("expected 1 coalesced stuck wake (2 total runs), got %d", len(runs))
	}

	mgrMu.Lock()
	m2Prompt := mgrPrompts[1]
	mgrMu.Unlock()
	for _, want := range []string{
		"t1", "missing review", WaitReviewMissing,
		"t2", "dirty work", WaitNeedsDecision,
		"wip.txt", "uncommitted",
	} {
		if !strings.Contains(m2Prompt, want) {
			t.Fatalf("coalesced m2 prompt missing %q:\n%s", want, m2Prompt)
		}
	}
}

func TestManagerWakeOnPreUpgradeStuckTask(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()

	var mgrMu sync.Mutex
	var mgrPrompts []string
	r.gw.agent = func(topic, cwd, text string) (string, error) {
		if strings.Contains(r.gw.topic(topic).key, ":manager:") {
			mgrMu.Lock()
			mgrPrompts = append(mgrPrompts, text)
			mgrMu.Unlock()
			return "ok", nil
		}
		return committer(topic, cwd, text)
	}

	// Create an iteration and immediately pause it so we can seed pre-upgrade DB state cleanly.
	p := r.plan("pre-upgrade", "stuck before upgrade", "already handled rework")
	p.Config.Manager = &store.Manager{
		Candidate:    store.Candidate{Agent: "boss", Host: "local"},
		Instructions: "Check pre-upgrade stuck tasks.",
	}
	it, err := r.eng.Begin(ctx, p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)

	// Re-open iteration and seed pre-upgrade state:
	// - t1 is stuck on review_missing (never recorded in Stuck before upgrade)
	// - t2 is stuck on rework_limit (already recorded with legacy watermark "t2@o1:w1")
	if err := r.st.Tx(ctx, func(tx *store.Tx) error {
		if err := tx.UpdateIteration(ctx, it.ID, store.IterationUpdate{State: store.StateRunning}); err != nil {
			return err
		}
		rev1 := 1
		if err := tx.UpdateTask(ctx, it.ID, "t1", store.TaskUpdate{
			Phase:     store.PhaseReview,
			OutputRev: &rev1,
			Wait:      str(WaitReviewMissing),
			Detail:    say(WaitReviewMissing, "agent", "checker"),
		}); err != nil {
			return err
		}
		if err := tx.UpdateTask(ctx, it.ID, "t2", store.TaskUpdate{
			Phase:     store.PhaseWork,
			OutputRev: &rev1,
			Reworks:   &rev1,
			Wait:      str(WaitReworkLimit),
			Detail:    say(WaitReworkLimit, "reworks", 1),
		}); err != nil {
			return err
		}
		return tx.InsertRun(ctx, store.Run{
			ID:        it.ID + ".m99",
			IID:       it.ID,
			Role:      store.RoleManager,
			Agent:     "boss",
			TopicKey:  managerRunTopicKey(it.ID, it.ID+".m99"),
			State:     store.RunCollected,
			StartedAt: tx.Now(),
			EndedAt:   tx.Now(),
			Input: store.RunInput{
				Purpose:     store.RoleManager,
				Wake:        WakeStuck,
				WakeReasons: []string{WakeStuck},
				Stuck:       []string{"t2@o1:w1"},
			},
		})
	}); err != nil {
		t.Fatal(err)
	}

	var before int
	_ = r.st.Tx(ctx, func(tx *store.Tx) error {
		rs, _ := tx.RoleRuns(ctx, it.ID, store.RoleManager)
		before = len(rs)
		return nil
	})

	// Simulate upgrade restart: Start() wakes running iterations.
	r.restart()

	waitFor(t, func() bool {
		var rs []store.Run
		_ = r.st.Tx(ctx, func(tx *store.Tx) error {
			rs, _ = tx.RoleRuns(ctx, it.ID, store.RoleManager)
			return nil
		})
		return len(rs) == before+1 && rs[len(rs)-1].State == store.RunCollected
	})

	var runs []store.Run
	_ = r.st.Tx(ctx, func(tx *store.Tx) error {
		runs, _ = tx.RoleRuns(ctx, it.ID, store.RoleManager)
		return nil
	})
	last := runs[len(runs)-1]
	if !slices.Contains(last.Input.WakeReasons, WakeStuck) {
		t.Fatalf("expected WakeStuck after upgrade restart, got %v", last.Input.WakeReasons)
	}
	if len(last.Input.Stuck) != 1 || !strings.HasPrefix(last.Input.Stuck[0], "t1@") {
		t.Fatalf("expected only unhandled t1 in Stuck, got %v", last.Input.Stuck)
	}
}
