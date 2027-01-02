package engine

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func TestNeedsExcludesManagerHandledStuckUntilSettled(t *testing.T) {
	now := time.Date(2027, 1, 2, 10, 0, 0, 0, time.UTC)
	on := true
	it := store.Iteration{
		ID:    "it-mh",
		State: store.StateRunning,
		Config: store.Config{
			Title:   "Manager handling test",
			Manager: &store.Manager{Candidate: store.Candidate{Agent: "boss"}, WakeOnStuck: &on},
		},
	}
	stuckTask := store.Task{
		ID:         "t1",
		Phase:      store.PhaseWork,
		WaitReason: WaitRunFailed,
		Approved:   true,
		Revision:   2,
		Spec:       store.TaskSpec{Title: "Failing task"},
	}

	// Before manager finishes looking at the stuck task (even while manager run is active):
	activeMgr := store.Run{
		ID:    "it-mh.m1",
		IID:   it.ID,
		Role:  store.RoleManager,
		Agent: "boss",
		State: store.RunWorking,
		Input: store.RunInput{
			Wake:        WakeStuck,
			WakeReasons: []string{WakeStuck},
			Stuck:       []string{stuckMark(stuckTask)},
		},
	}
	fBefore := &facts{
		it:      it,
		tasks:   []store.Task{stuckTask},
		runs:    []store.Run{activeMgr},
		outputs: map[string]store.Output{},
		byID:    map[string]store.Task{"t1": stuckTask},
	}
	if got := len(fBefore.decisions()); got != 0 {
		t.Fatalf("while manager is still handling stuck task, decisions()=%d, want 0", got)
	}
	if !fBefore.row(stuckTask).ManagerHandling {
		t.Fatalf("while manager is handling stuck task, TaskRow.ManagerHandling=false, want true")
	}
	lineBefore := fBefore.topicLine(now)
	if lineBefore.warn {
		t.Fatalf("while manager is handling stuck task, topicLine.warn=true (%q / %q), want false", lineBefore.en, lineBefore.zh)
	}
	if !strings.Contains(lineBefore.zh, "主 Agent 处理中") || !strings.Contains(lineBefore.en, "Main agent handling") {
		t.Fatalf("topicLine should indicate main agent handling, got %q / %q", lineBefore.en, lineBefore.zh)
	}

	// After manager finishes its turn without resolving the task:
	settledMgr := activeMgr
	settledMgr.State = store.RunCollected
	settledMgr.EndedAt = 2000
	fAfter := &facts{
		it:      it,
		tasks:   []store.Task{stuckTask},
		runs:    []store.Run{settledMgr},
		outputs: map[string]store.Output{},
		byID:    map[string]store.Task{"t1": stuckTask},
	}
	if got := len(fAfter.decisions()); got != 1 {
		t.Fatalf("after manager settled without resolving, decisions()=%d, want 1", got)
	}
	if fAfter.row(stuckTask).ManagerHandling {
		t.Fatalf("after manager settled without resolving, TaskRow.ManagerHandling=true, want false")
	}
	lineAfter := fAfter.topicLine(now)
	if !lineAfter.warn || !strings.Contains(lineAfter.zh, "等你处理 1 件") || !strings.Contains(lineAfter.en, "1 waiting for you") {
		t.Fatalf("after manager settled, topicLine=%q / %q warn=%v, want 1 waiting for you with warn=true", lineAfter.en, lineAfter.zh, lineAfter.warn)
	}
}

func TestNeedsIncludesStuckWhenManagerCannotHandle(t *testing.T) {
	now := time.Date(2027, 1, 2, 10, 0, 0, 0, time.UTC)
	on := true
	off := false
	stuckTask := store.Task{
		ID:         "t1",
		Phase:      store.PhaseWork,
		WaitReason: WaitRunFailed,
		Approved:   true,
		Revision:   2,
		Spec:       store.TaskSpec{Title: "Failing task"},
	}

	cases := []struct {
		name string
		it   store.Iteration
	}{
		{
			name: "no_manager",
			it: store.Iteration{
				ID:    "it-nomgr",
				State: store.StateRunning,
				Config: store.Config{
					Title: "No manager",
				},
			},
		},
		{
			name: "wake_on_stuck_off",
			it: store.Iteration{
				ID:    "it-off",
				State: store.StateRunning,
				Config: store.Config{
					Title:   "Wake off",
					Manager: &store.Manager{Candidate: store.Candidate{Agent: "boss"}, WakeOnStuck: &off},
				},
			},
		},
		{
			name: "paused",
			it: store.Iteration{
				ID:    "it-paused",
				State: store.StatePaused,
				Config: store.Config{
					Title:   "Paused",
					Manager: &store.Manager{Candidate: store.Candidate{Agent: "boss"}, WakeOnStuck: &on},
				},
			},
		},
		{
			name: "manager_failed",
			it: store.Iteration{
				ID:          "it-mfail",
				State:       store.StateRunning,
				StateReason: say("manager_failed", "error", "boom"),
				Config: store.Config{
					Title:   "Manager failed",
					Manager: &store.Manager{Candidate: store.Candidate{Agent: "boss"}, WakeOnStuck: &on},
				},
			},
		},
		{
			name: "manager_unavailable",
			it: store.Iteration{
				ID:          "it-munavail",
				State:       store.StateRunning,
				StateReason: say("manager_agents_unavailable", "agents", "boss"),
				Config: store.Config{
					Title:   "Manager unavailable",
					Manager: &store.Manager{Candidate: store.Candidate{Agent: "boss"}, WakeOnStuck: &on},
				},
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := &facts{
				it:      tc.it,
				tasks:   []store.Task{stuckTask},
				outputs: map[string]store.Output{},
				byID:    map[string]store.Task{"t1": stuckTask},
			}
			if got := len(f.decisions()); got != 1 {
				t.Fatalf("%s: decisions()=%d, want 1", tc.name, got)
			}
			line := f.topicLine(now)
			if !line.warn || !strings.Contains(line.zh, "等你处理 1 件") || !strings.Contains(line.en, "1 waiting for you") {
				t.Fatalf("%s: topicLine=%q / %q warn=%v, want 1 waiting for you with warn=true", tc.name, line.en, line.zh, line.warn)
			}
		})
	}
}

func TestHumanOnlyWaitsAlwaysNeedPerson(t *testing.T) {
	now := time.Date(2027, 1, 2, 10, 0, 0, 0, time.UTC)
	on := true
	it := store.Iteration{
		ID:    "it-human",
		State: store.StateRunning,
		Config: store.Config{
			Title:   "Human waits",
			Manager: &store.Manager{Candidate: store.Candidate{Agent: "boss"}, WakeOnStuck: &on},
		},
	}
	acceptTask := store.Task{ID: "t1", Phase: store.PhaseAccept, WaitReason: WaitHumanAccept, Approved: true, Spec: store.TaskSpec{Title: "Accept me"}}
	planTask := store.Task{ID: "t2", Phase: store.PhaseWork, Approved: false, Spec: store.TaskSpec{Title: "Approve me"}}
	f := &facts{
		it:      it,
		tasks:   []store.Task{acceptTask, planTask},
		outputs: map[string]store.Output{},
		byID:    map[string]store.Task{"t1": acceptTask, "t2": planTask},
	}
	if got := len(f.decisions()); got != 2 {
		t.Fatalf("human-only waits: decisions()=%d, want 2", got)
	}
	line := f.topicLine(now)
	if !line.warn || !strings.Contains(line.zh, "等你处理 2 件") || !strings.Contains(line.en, "2 waiting for you") {
		t.Fatalf("human-only waits: topicLine=%q / %q warn=%v, want 2 waiting for you with warn=true", line.en, line.zh, line.warn)
	}
}

func TestManagerWakeOnLandingStuckEndToEnd(t *testing.T) {
	r := newRig(t)
	r.eng.every = time.Hour
	ctx := context.Background()

	var mgrMu sync.Mutex
	var mgrPrompts []string
	mgrHold := make(chan struct{})
	mgrStarted := make(chan struct{}, 4)

	r.gw.agent = func(topic, cwd, text string) (string, error) {
		tp := r.gw.topic(topic)
		if strings.Contains(tp.key, ":manager:") {
			mgrMu.Lock()
			mgrPrompts = append(mgrPrompts, text)
			n := len(mgrPrompts)
			mgrMu.Unlock()
			mgrStarted <- struct{}{}
			if n == 1 {
				<-mgrHold
			}
			return "inspected landing", nil
		}
		return "ok", nil
	}

	on := true
	it := store.Iteration{
		ID:        "it-land-wake",
		CreateKey: "k-land-wake",
		State:     store.StateRunning,
		GrantID:   "g1",
		Config: store.Config{
			Title:        "Landing wake test",
			Workspace:    WorkspaceWorktree,
			Host:         "local",
			Root:         r.root,
			TargetBranch: "main",
			Workers:      []store.Candidate{{Agent: "fake", Host: "local"}},
			Manager:      &store.Manager{Candidate: store.Candidate{Agent: "boss", Host: "local"}, WakeOnStuck: &on},
		},
	}
	pendingOut := store.Output{
		IID:  it.ID,
		Task: "t1",
		RunID: it.ID + ".t1.w1",
		Rev:  1,
		Delivery: &store.Delivery{
			Kind:   "fallback",
			Target: "main",
			Fallback: &store.Fallback{
				Branch: FallbackBranch(it.ID),
				Reason: WaitMergeBlocked,
				Detail: say("fallback_gone", "branch", FallbackBranch(it.ID)),
			},
		},
	}
	startRun := store.Run{
		ID:      it.ID + ".m1",
		IID:     it.ID,
		Role:    store.RoleManager,
		Agent:   "boss",
		State:   store.RunCollected,
		EndedAt: 1000,
		Input:   store.RunInput{Wake: WakeStart, WakeReasons: []string{WakeStart}},
	}
	if err := r.st.Tx(ctx, func(tx *store.Tx) error {
		if _, _, err := tx.InsertIteration(ctx, it); err != nil {
			return err
		}
		if _, err := tx.AddTasks(ctx, it.ID, []store.NewTask{{Spec: store.TaskSpec{Title: "Already accepted task"}, Approved: true}}); err != nil {
			return err
		}
		donePhase := store.PhaseDone
		outRev := 1
		if err := tx.UpdateTask(ctx, it.ID, "t1", store.TaskUpdate{Phase: donePhase, OutputRev: &outRev}); err != nil {
			return err
		}
		if err := tx.InsertRun(ctx, store.Run{
			ID:      it.ID + ".t1.w1",
			IID:     it.ID,
			Task:    "t1",
			Role:    store.RoleWork,
			Agent:   "fake",
			State:   store.RunCollected,
			EndedAt: 900,
		}); err != nil {
			return err
		}
		if err := tx.InsertOutput(ctx, pendingOut); err != nil {
			return err
		}
		if err := tx.UpdateOutput(ctx, it.ID, "t1", 1, store.OutputUpdate{Delivery: pendingOut.Delivery}); err != nil {
			return err
		}
		return tx.InsertRun(ctx, startRun)
	}); err != nil {
		t.Fatal(err)
	}

	// Trigger stepManager: should wake manager once for blocked landing.
	if err := r.eng.stepManager(ctx, it); err != nil {
		t.Fatal(err)
	}
	select {
	case <-mgrStarted:
	case <-time.After(5 * time.Second):
		close(mgrHold)
		var runs []store.Run
		_ = r.st.Tx(ctx, func(tx *store.Tx) error {
			runs, _ = tx.RoleRuns(ctx, it.ID, store.RoleManager)
			return nil
		})
		cur, _ := r.st.Iteration(ctx, it.ID)
		t.Fatalf("manager was not woken for blocked landing; it.State=%s Reason=%+v runs=%+v", cur.State, cur.StateReason, runs)
	}

	// While manager is handling it, view & summary & decisions should report Needs == 0.
	human := Actor{Kind: ActorHuman, ID: "me"}
	rawBoard, err := r.eng.View(ctx, human, ViewInput{Iteration: it.ID})
	if err != nil {
		close(mgrHold)
		t.Fatal(err)
	}
	bBefore := rawBoard.(Board)
	if bBefore.Iteration.Needs != 0 {
		close(mgrHold)
		t.Fatalf("while manager handles blocked landing, board.Iteration.Needs=%d, want 0", bBefore.Iteration.Needs)
	}
	if bBefore.Iteration.Landing == nil || !bBefore.Iteration.Landing.ManagerHandling {
		close(mgrHold)
		t.Fatalf("while manager handles blocked landing, Landing.ManagerHandling should be true, got %+v", bBefore.Iteration.Landing)
	}

	// Release manager; it finishes without fixing landing.
	close(mgrHold)
	waitCond := func(timeout time.Duration, fn func() bool) {
		t.Helper()
		deadline := time.Now().Add(timeout)
		for time.Now().Before(deadline) {
			if fn() {
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatal("timed out waiting for condition")
	}
	waitCond(2*time.Second, func() bool {
		var runs []store.Run
		_ = r.st.Tx(ctx, func(tx *store.Tx) error {
			runs, _ = tx.RoleRuns(ctx, it.ID, store.RoleManager)
			return nil
		})
		return len(runs) >= 2 && runs[len(runs)-1].EndedAt > 0
	})

	// Check manager prompt contains fallback branch, reason, and `iterations landing-retry`.
	mgrMu.Lock()
	prompt1 := mgrPrompts[0]
	mgrMu.Unlock()
	for _, want := range []string{FallbackBranch(it.ID), WaitMergeBlocked, "iterations landing-retry"} {
		if !strings.Contains(prompt1, want) {
			t.Fatalf("manager prompt missing %q:\n%s", want, prompt1)
		}
	}

	// After manager settled without resolving: Needs == 1, and repeat stepManager does NOT wake again.
	rawBoard2, err := r.eng.View(ctx, human, ViewInput{Iteration: it.ID})
	if err != nil {
		t.Fatal(err)
	}
	bAfter := rawBoard2.(Board)
	if bAfter.Iteration.Needs != 1 {
		t.Fatalf("after manager settled without resolving landing, board.Iteration.Needs=%d, want 1", bAfter.Iteration.Needs)
	}
	if bAfter.Iteration.Landing == nil || bAfter.Iteration.Landing.ManagerHandling {
		t.Fatalf("after manager settled, Landing.ManagerHandling should be false, got %+v", bAfter.Iteration.Landing)
	}
	if err := r.eng.stepManager(ctx, it); err != nil {
		t.Fatal(err)
	}
	time.Sleep(100 * time.Millisecond)
	mgrMu.Lock()
	countAfterRepeat := len(mgrPrompts)
	mgrMu.Unlock()
	if countAfterRepeat != 1 {
		t.Fatalf("repeat trigger woke manager again: got %d wakes, want 1", countAfterRepeat)
	}

	// Change landing reason -> manager should wake a second time.
	if err := r.st.Tx(ctx, func(tx *store.Tx) error {
		d := *pendingOut.Delivery
		fb := *d.Fallback
		fb.Reason = WaitCheckEnv
		fb.Detail = say("check_timeout", "command", "npm test")
		d.Fallback = &fb
		return tx.UpdateOutput(ctx, it.ID, "t1", 1, store.OutputUpdate{Delivery: &d})
	}); err != nil {
		t.Fatal(err)
	}
	if err := r.eng.stepManager(ctx, it); err != nil {
		t.Fatal(err)
	}
	select {
	case <-mgrStarted:
	case <-time.After(5 * time.Second):
		t.Fatal("manager was not woken again when landing reason changed")
	}
	waitCond(5*time.Second, func() bool {
		var runs []store.Run
		_ = r.st.Tx(ctx, func(tx *store.Tx) error {
			runs, _ = tx.RoleRuns(ctx, it.ID, store.RoleManager)
			return nil
		})
		return len(runs) == 3 && runs[2].EndedAt > 0
	})

	// While an executor is resolving landing conflict (active RoleLanding run), manager must NOT wake even for a new reason.
	for _, tc := range []struct {
		name    string
		landing *LandingSummary
	}{
		{name: "resolving", landing: &LandingSummary{Pending: 1, Branch: FallbackBranch(it.ID), Reason: WaitMergeBlocked, Resolving: true}},
		{name: "merge_conflict", landing: &LandingSummary{Pending: 1, Branch: FallbackBranch(it.ID), Reason: WaitMergeConflict}},
		{name: "check_failed", landing: &LandingSummary{Pending: 1, Branch: FallbackBranch(it.ID), Reason: WaitCheckFailed}},
		{name: "quota", landing: &LandingSummary{Pending: 1, Branch: FallbackBranch(it.ID), Reason: WaitQuota}},
	} {
		reasons, _, stuck, _, _ := r.eng.managerReasons(it, it.Config.Manager, nil, []store.Run{startRun}, nil, tc.landing)
		if len(stuck) != 0 {
			t.Fatalf("landing %s must not wake manager, got reasons=%v stuck=%v", tc.name, reasons, stuck)
		}
	}
}
