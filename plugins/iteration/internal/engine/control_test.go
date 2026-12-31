package engine

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"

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
	res, err := r.eng.Pause(context.Background(), person, PauseInput{IterationInput: IterationInput{Iteration: it.ID, RequestID: "p1"}})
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

func TestPauseNowStopsActiveRunsAndResumesInSameTopicAndWorktree(t *testing.T) {
	r := newRig(t)
	r.gw.holdTurn = make(chan struct{})
	p := r.plan("k", "one", "two", "three")
	p.Config.Workers = []store.Candidate{{Agent: "worker-a"}, {Agent: "worker-b"}}
	it, err := r.eng.Begin(context.Background(), p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return sends(r) == 2 })
	beforeRuns, err := r.st.ActiveRuns(context.Background(), it.ID)
	if err != nil || len(beforeRuns) != 2 {
		t.Fatalf("active runs before pause: %v %v", len(beforeRuns), err)
	}
	byTask := map[string]store.Run{}
	for _, run := range beforeRuns {
		byTask[run.Task] = run
	}
	res, err := r.eng.Pause(context.Background(), person, PauseInput{IterationInput: IterationInput{Iteration: it.ID, RequestID: "pn1"}, Now: true})
	if err != nil {
		t.Fatal(err)
	}
	if res.Iteration.State != store.StatePaused || !slicesContains(res.Iteration.Actions, "resume") {
		t.Fatalf("after pause-now: %s", mustJSONText(res.Iteration))
	}
	waitFor(t, func() bool {
		runs, _ := r.st.ActiveRuns(context.Background(), it.ID)
		if len(runs) != 2 {
			return false
		}
		for _, run := range runs {
			if run.State != store.RunPaused || !run.Result.TopicPaused || run.Result.PausedAt == 0 {
				return false
			}
			tp := r.gw.topic(run.TopicID)
			if tp.busy || len(tp.turns) == 0 || tp.turns[len(tp.turns)-1].Status != sdk.TopicTurnStatusStopped {
				return false
			}
		}
		return true
	})
	// Stopped turns must not count as failures, produce outputs, switch candidates, or raise todos.
	time.Sleep(200 * time.Millisecond)
	if outs, err := r.st.Outputs(context.Background(), it.ID); err != nil || len(outs) != 0 {
		t.Fatalf("outputs while paused: %d %v", len(outs), err)
	}
	tasks, err := r.st.Tasks(context.Background(), it.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, tk := range tasks {
		if tk.WaitReason != "" || tk.Reworks != 0 {
			t.Fatalf("task %s got wait=%q reworks=%d on pause-now", tk.ID, tk.WaitReason, tk.Reworks)
		}
	}
	// Restarting while paused must preserve paused state and start nothing.
	r.restart()
	time.Sleep(300 * time.Millisecond)
	if got := r.waitState(it.ID, store.StatePaused, time.Second); got.State != store.StatePaused {
		t.Fatalf("state after restart: %s", got.State)
	}
	if opens, n, _, _ := r.gw.counts(); opens != 2 || n != 2 {
		t.Fatalf("after restart while paused: opens=%d sends=%d, want 2/2", opens, n)
	}
	// Resume: release hold for new turns, then resume iteration.
	r.gw.mu.Lock()
	r.gw.holdTurn = nil
	r.gw.mu.Unlock()
	if _, err := r.eng.Resume(context.Background(), person, IterationInput{Iteration: it.ID, RequestID: "r1"}); err != nil {
		t.Fatal(err)
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	// Each paused task kept its original run, topic, worktree, and candidate; third task ran once.
	if opens, n, _, _ := r.gw.counts(); opens != 3 || n != 5 {
		t.Fatalf("after resume: opens=%d sends=%d, want 3/5", opens, n)
	}
	for taskID, orig := range byTask {
		runs, err := r.st.TaskRuns(context.Background(), it.ID, taskID)
		if err != nil || len(runs) != 1 {
			t.Fatalf("task %s runs=%d (err=%v), want 1 (same run resumed)", taskID, len(runs), err)
		}
		got := runs[0]
		if got.ID != orig.ID || got.TopicID != orig.TopicID || got.Input.Worktree != orig.Input.Worktree || got.Agent != "worker-a" {
			t.Fatalf("task %s changed across pause/resume: orig=%+v got=%+v", taskID, orig, got)
		}
		if got.State != store.RunCollected || got.Result.Resumes != 1 {
			t.Fatalf("task %s run state=%s resumes=%d", taskID, got.State, got.Result.Resumes)
		}
	}
	// Resume prompt is short ("Continue ...") rather than the full brief.
	resumedPrompts := 0
	for _, pr := range r.gw.sent() {
		if strings.HasPrefix(pr.text, "Continue ") {
			resumedPrompts++
		}
	}
	if resumedPrompts != 2 {
		t.Fatalf("got %d short resume prompts, want 2", resumedPrompts)
	}
	// ControlTopic saw pause and resume for both paused topics.
	pauses, resumes := 0, 0
	for _, c := range r.gw.controlCalls() {
		switch c.Action {
		case sdk.TopicControlActionPause:
			pauses++
		case sdk.TopicControlActionResume:
			resumes++
		}
	}
	if pauses != 2 || resumes != 2 {
		t.Fatalf("control calls: pauses=%d resumes=%d, want 2/2", pauses, resumes)
	}
	// All 3 tasks landed on main.
	tree := gitOut(t, r.root, "ls-tree", "--name-only", "main")
	for _, want := range []string{"continue-t1", "continue-t2", "three.txt"} {
		if !strings.Contains(tree, want) {
			t.Fatalf("main tree missing %q: %s", want, tree)
		}
	}
}

func TestPauseNowStopsReviewAndManagerRuns(t *testing.T) {
	r := newRig(t)
	holdReview := make(chan struct{})
	reviewStarted := make(chan struct{}, 1)
	managerStarted := make(chan struct{}, 1)
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		tp := r.gw.topic(topic)
		switch {
		case strings.Contains(tp.key, ":manager"):
			select {
			case managerStarted <- struct{}{}:
			default:
			}
			if !strings.HasPrefix(prompt, "The iteration has resumed") {
				<-holdReview
			}
			return "manager done", nil
		case strings.Contains(tp.key, ":review:"):
			select {
			case reviewStarted <- struct{}{}:
			default:
			}
			return "reviewed", nil
		default:
			return committer(topic, cwd, prompt)
		}
	}
	p := r.withManager(r.plan("k", "one"), 0)
	p.Config.Reviewers = []store.Candidate{{Agent: "rev"}}
	p.Config.Verification = "all"
	p.Config.Acceptance = "auto"
	it, err := r.eng.Begin(context.Background(), p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	// Wait for manager to start and hold; also let worker finish so review starts.
	<-managerStarted
	waitFor(t, func() bool {
		runs, _ := r.st.ActiveRuns(context.Background(), it.ID)
		hasMgr, hasRev := false, false
		for _, run := range runs {
			if run.Role == store.RoleManager && run.State == store.RunWorking {
				hasMgr = true
			}
			if run.Role == store.RoleReview && run.State == store.RunWorking {
				hasRev = true
			}
		}
		if hasMgr && !hasRev {
			// Hold the review turn once work finishes.
			r.gw.mu.Lock()
			if r.gw.holdTurn == nil {
				outs, _ := r.st.Outputs(context.Background(), it.ID)
				if len(outs) == 1 {
					r.gw.holdTurn = make(chan struct{})
				}
			}
			r.gw.mu.Unlock()
		}
		return hasMgr && hasRev
	})
	if _, err := r.eng.Pause(context.Background(), person, PauseInput{IterationInput: IterationInput{Iteration: it.ID}, Now: true}); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		runs, _ := r.st.ActiveRuns(context.Background(), it.ID)
		if len(runs) != 2 {
			return false
		}
		for _, run := range runs {
			if run.State != store.RunPaused || !run.Result.TopicPaused {
				return false
			}
		}
		return true
	})
	close(holdReview)
	r.gw.mu.Lock()
	r.gw.holdTurn = nil
	r.gw.mu.Unlock()
	// Pass verdict after resume so review completes cleanly.
	if _, err := r.eng.Resume(context.Background(), person, IterationInput{Iteration: it.ID}); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		var runs []store.Run
		_ = r.st.Tx(context.Background(), func(tx *store.Tx) error {
			var err error
			runs, err = tx.RoleRuns(context.Background(), it.ID, store.RoleManager)
			return err
		})
		return len(runs) == 1 && runs[0].State == store.RunCollected && runs[0].Result.Resumes == 1
	})
	if _, err := r.eng.Verify(context.Background(), person, VerifyInput{Iteration: it.ID, Task: "t1", Rev: 1, Decision: verdictPass, Basis: "ok"}); err != nil {
		t.Fatal(err)
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
}

func TestCollectStoppedByPauseVsExternalStop(t *testing.T) {
	r := newRig(t)
	p := r.plan("k", "one", "two")
	r.gw.holdTurn = make(chan struct{})
	it, err := r.eng.Begin(context.Background(), p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return sends(r) == 2 })
	runs, err := r.st.ActiveRuns(context.Background(), it.ID)
	if err != nil || len(runs) != 2 {
		t.Fatalf("runs: %d %v", len(runs), err)
	}
	// Case 1: stopped with PausedAt != 0 -> returns to RunPaused, not failed.
	r1 := runs[0]
	if err := r.eng.update(context.Background(), r1.ID, store.RunWorking, func(_ *store.Tx, run *store.Run) error {
		run.State = store.RunCollecting
		run.Result.PausedAt = r.eng.now().UnixMilli()
		run.Result.Last = &store.TurnFact{TurnID: run.TurnID, TurnSeq: 1, Status: string(sdk.TopicTurnStatusStopped), Error: "paused"}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	r1, _ = r.st.Run(context.Background(), r1.ID)
	if err := r.eng.collect(context.Background(), it, r1); err != nil {
		t.Fatal(err)
	}
	got1, _ := r.st.Run(context.Background(), r1.ID)
	if got1.State != store.RunPaused || got1.EndedAt != 0 {
		t.Fatalf("pause-stopped run: state=%s endedAt=%d, want paused/0", got1.State, got1.EndedAt)
	}
	tk1, _ := r.st.Task(context.Background(), it.ID, r1.Task)
	if tk1.WaitReason != "" {
		t.Fatalf("pause-stopped task got waitReason=%q", tk1.WaitReason)
	}

	// Case 2: externally stopped with PausedAt == 0 -> fails the run and waits.
	r2 := runs[1]
	if err := r.eng.update(context.Background(), r2.ID, store.RunWorking, func(_ *store.Tx, run *store.Run) error {
		run.State = store.RunCollecting
		run.Result.PausedAt = 0
		run.Result.Last = &store.TurnFact{TurnID: run.TurnID, TurnSeq: 1, Status: string(sdk.TopicTurnStatusStopped), Error: "killed externally"}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	r2, _ = r.st.Run(context.Background(), r2.ID)
	if err := r.eng.collect(context.Background(), it, r2); err != nil {
		t.Fatal(err)
	}
	got2, _ := r.st.Run(context.Background(), r2.ID)
	if got2.State != store.RunFailed || got2.EndedAt == 0 {
		t.Fatalf("externally-stopped run: state=%s endedAt=%d, want failed/non-zero", got2.State, got2.EndedAt)
	}
	tk2, _ := r.st.Task(context.Background(), it.ID, r2.Task)
	if tk2.WaitReason != WaitRunFailed {
		t.Fatalf("externally-stopped task waitReason=%q, want %q", tk2.WaitReason, WaitRunFailed)
	}
	close(r.gw.holdTurn)
}

func TestTakeoverOnlyPausesTargetSessionAndSurvivesPauseRestartTimersAndLateReplies(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	r.gw.holdTurn = make(chan struct{})
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		if strings.Contains(prompt, "first") || strings.Contains(prompt, "Continue t1") {
			return writes("first", "one.txt", "from t1\n")(topic, cwd, "first")
		}
		return writes("second", "two.txt", "from t2\n")(topic, cwd, prompt)
	}
	it := r.begin(func(c *store.Config) {
		plainSettings(c)
		c.Concurrency = 2
	}, titled("first", "second")...)
	// Wait until both t1 and t2 have topics and are working.
	waitFor(t, func() bool {
		r1, _ := r.st.TaskRuns(ctx, it.ID, "t1")
		r2, _ := r.st.TaskRuns(ctx, it.ID, "t2")
		return len(r1) == 1 && r1[0].TopicID != "" && r1[0].State == store.RunWorking &&
			len(r2) == 1 && r2[0].TopicID != "" && r2[0].State == store.RunWorking
	})

	// Human takes over t1; t2 must continue and complete on its own.
	taken, err := r.eng.Takeover(ctx, person, SessionInput{Iteration: it.ID, Task: "t1", Reason: "inspecting manually", RequestID: "tk-1"})
	if err != nil {
		t.Fatal(err)
	}
	if taken.TakenOver == nil || taken.TakenOver.By.Kind != string(ActorHuman) || !taken.TakenOver.TopicSynced {
		t.Fatalf("unexpected takeover result: %+v", taken)
	}
	close(r.gw.holdTurn)
	r.waitTask(it.ID, "t2", func(tk store.Task) bool { return tk.Phase == store.PhaseDone })

	// Board and decisions reflect takeover on t1.
	board, err := r.eng.Board(ctx, it)
	if err != nil {
		t.Fatal(err)
	}
	var row1 *TaskRow
	for i := range board.Tasks {
		if board.Tasks[i].ID == "t1" {
			row1 = &board.Tasks[i]
		}
	}
	if row1 == nil || row1.WaitReason != WaitTakenOver || row1.TakenOver == nil || !slices.Contains(row1.Actions, "handback") || slices.Contains(row1.Actions, "takeover") {
		t.Fatalf("unexpected t1 row during takeover: %+v", row1)
	}

	// Late reply during takeover must be ignored and must not lift takeover or collect output.
	if err := r.eng.TurnEnded(ctx, "late-evt-1", sdk.TopicTurnRecord{
		TopicID: taken.TopicID, TurnID: "late-turn", TurnSeq: 99, Status: sdk.TopicTurnStatusDone, StartedAt: r.eng.nowMs(), EndedAt: r.eng.nowMs(),
	}); err != nil {
		t.Fatal(err)
	}

	// Iteration graceful pause, pause-now, restart, periodic recheck, and resume must NOT lift takeover.
	if _, err := r.eng.Pause(ctx, person, PauseInput{IterationInput: IterationInput{Iteration: it.ID, RequestID: "p-graceful"}}); err != nil {
		t.Fatal(err)
	}
	if _, err := r.eng.Pause(ctx, person, PauseInput{IterationInput: IterationInput{Iteration: it.ID, RequestID: "p-now"}, Now: true}); err != nil {
		t.Fatal(err)
	}
	r.restart()
	r.eng.Recheck()
	r.eng.Wake(it.ID)
	if _, err := r.eng.Resume(ctx, person, IterationInput{Iteration: it.ID, RequestID: "r-after-takeover"}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(150 * time.Millisecond)

	run1, err := r.st.Run(ctx, taken.RunID)
	if err != nil {
		t.Fatal(err)
	}
	if run1.Result.Takeover == nil || run1.EndedAt != 0 {
		t.Fatalf("takeover was unexpectedly lifted: %+v", run1)
	}
	// Gateway must never have received pause/resume for the taken-over topic.
	for _, c := range r.gw.controlCalls() {
		if c.TopicID == taken.TopicID && (c.Action == sdk.TopicControlActionPause || c.Action == sdk.TopicControlActionResume) {
			t.Fatalf("unexpected gateway %s on taken-over topic: %+v", c.Action, c)
		}
	}

	// Agent hands back human-taken-over session -> resumes in same session and completes.
	hb, err := r.eng.Handback(ctx, agentActor, SessionInput{Iteration: it.ID, TopicID: taken.TopicID, Reason: "agent handback", RequestID: "hb-1"})
	if err != nil {
		t.Fatal(err)
	}
	if hb.TakenOver != nil || hb.Outcome == "" {
		t.Fatalf("unexpected handback result: %+v", hb)
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)

	// Verify history records preserve both actors.
	hist, err := r.st.History(ctx, it.ID, 0, 100)
	if err != nil {
		t.Fatal(err)
	}
	sawTaken, sawHanded := false, false
	for _, h := range hist {
		if h.Kind == "session_taken_over" && strings.HasPrefix(h.Actor, "human:") {
			sawTaken = true
		}
		if h.Kind == "session_handed_back" && strings.HasPrefix(h.Actor, "agent:") {
			sawHanded = true
		}
	}
	if !sawTaken || !sawHanded {
		t.Fatalf("missing history entries: sawTaken=%v sawHanded=%v", sawTaken, sawHanded)
	}
}

func TestTakeoverHandbackCrossActorAndToolbarEvents(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	r.gw.holdTurn = make(chan struct{})
	it := r.begin(func(c *store.Config) { plainSettings(c) }, titled("only")...)
	waitFor(t, func() bool {
		runs, _ := r.st.TaskRuns(ctx, it.ID, "t1")
		return len(runs) == 1 && runs[0].TopicID != "" && runs[0].State == store.RunWorking
	})
	runs, _ := r.st.TaskRuns(ctx, it.ID, "t1")
	topicID := runs[0].TopicID

	// Agent takes over via tool/manage, then human hands back via gateway toolbar event (topic.control.changed).
	tk, err := r.eng.Takeover(ctx, agentActor, SessionInput{Iteration: it.ID, Task: "t1", Reason: "agent debugging"})
	if err != nil {
		t.Fatal(err)
	}
	if tk.TakenOver == nil || tk.TakenOver.By.Kind != string(ActorAgent) {
		t.Fatalf("expected agent takeover, got %+v", tk)
	}
	// Simulate gateway human handback on topic toolbar.
	if _, err := r.gw.ControlTopic(ctx, sdk.ControlTopicParams{OperationID: "toolbar-hb", TopicID: topicID, Action: sdk.TopicControlActionHandback}); err != nil {
		t.Fatal(err)
	}
	close(r.gw.holdTurn)
	if err := r.eng.ControlChanged(ctx, ControlEvent{
		TopicID: topicID, Action: string(sdk.TopicControlActionHandback), Actor: sdk.TopicControlActorHuman, ControlStatus: sdk.TopicControlStatusActive,
	}); err != nil {
		t.Fatal(err)
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
}

func TestHandbackReconcilesProgressWithoutDuplicateExecutionAndRespectsPausedIteration(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	r.gw.holdTurn = make(chan struct{})
	it := r.begin(func(c *store.Config) {
		plainSettings(c)
		c.Concurrency = 1
	}, titled("first", "second")...)
	waitFor(t, func() bool {
		runs, _ := r.st.TaskRuns(ctx, it.ID, "t1")
		return len(runs) == 1 && runs[0].TopicID != "" && runs[0].State == store.RunWorking
	})
	runs, _ := r.st.TaskRuns(ctx, it.ID, "t1")
	run1 := runs[0]
	sendsBefore := len(r.gw.sent())

	// Take over t1 and pause the whole iteration.
	if _, err := r.eng.Takeover(ctx, person, SessionInput{Iteration: it.ID, Task: "t1", Reason: "manual fix"}); err != nil {
		t.Fatal(err)
	}
	if _, err := r.eng.Pause(ctx, person, PauseInput{IterationInput: IterationInput{Iteration: it.ID}}); err != nil {
		t.Fatal(err)
	}
	// Human commits directly inside t1's worktree while taken over (no done turn).
	if _, err := writes("first", "manual.txt", "committed by human during takeover\n")(run1.TopicID, run1.Input.Cwd, "first"); err != nil {
		t.Fatal(err)
	}
	close(r.gw.holdTurn)

	// Hand back while iteration is paused: must collect the existing commit without re-executing, and must NOT start t2!
	hb, err := r.eng.Handback(ctx, person, SessionInput{Iteration: it.ID, Task: "t1", Reason: "done manually"})
	if err != nil {
		t.Fatal(err)
	}
	if hb.Outcome != "collected" {
		t.Fatalf("expected outcome=collected, got %q", hb.Outcome)
	}
	r.waitTask(it.ID, "t1", func(tk store.Task) bool { return tk.Phase == store.PhaseDone })
	time.Sleep(150 * time.Millisecond)

	// Zero extra prompts sent to t1, and t2 has not been dispatched while iteration is paused.
	if got := len(r.gw.sent()); got != sendsBefore {
		t.Fatalf("expected no duplicate prompts (sends=%d, want %d)", got, sendsBefore)
	}
	t2Runs, _ := r.st.TaskRuns(ctx, it.ID, "t2")
	if len(t2Runs) != 0 {
		t.Fatalf("t2 started while iteration was paused: %+v", t2Runs)
	}
	if tree := gitOut(t, r.root, "ls-tree", "--name-only", "main"); !strings.Contains(tree, "manual.txt") {
		t.Fatalf("manual commit lost on main: %s", tree)
	}

	// Resuming the iteration now dispatches and completes t2.
	if _, err := r.eng.Resume(ctx, person, IterationInput{Iteration: it.ID}); err != nil {
		t.Fatal(err)
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
}

func TestHandbackAfterHumanChatWithoutCommitsResumesExecution(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	r.gw.holdTurn = make(chan struct{})
	it := r.begin(func(c *store.Config) { plainSettings(c) }, titled("only")...)
	waitFor(t, func() bool {
		runs, _ := r.st.TaskRuns(ctx, it.ID, "t1")
		return len(runs) == 1 && runs[0].TopicID != "" && runs[0].State == store.RunWorking
	})
	runs, _ := r.st.TaskRuns(ctx, it.ID, "t1")
	topicID := runs[0].TopicID

	if _, err := r.eng.Takeover(ctx, person, SessionInput{Iteration: it.ID, Task: "t1", Reason: "checking status"}); err != nil {
		t.Fatal(err)
	}
	close(r.gw.holdTurn)
	waitFor(t, func() bool {
		r.gw.mu.Lock()
		defer r.gw.mu.Unlock()
		return !r.gw.topics[topicID].busy
	})

	// Simulate a human chat turn completing during takeover without producing any git commit.
	r.gw.mu.Lock()
	tp := r.gw.topics[topicID]
	seq := len(tp.turns) + 1
	now := time.Now().UnixMilli()
	chatTurn := &sdk.TopicTurnRecord{
		TopicID:   topicID,
		TurnID:    fmt.Sprintf("%s-turn-%d", topicID, seq),
		TurnSeq:   seq,
		Status:    sdk.TopicTurnStatusDone,
		StartedAt: now,
		EndedAt:   now,
	}
	tp.turns = append(tp.turns, chatTurn)
	tp.replies[seq] = "just checking status, no code changed yet"
	r.gw.mu.Unlock()

	hb, err := r.eng.Handback(ctx, person, SessionInput{Iteration: it.ID, Task: "t1", Reason: "done chatting"})
	if err != nil {
		t.Fatal(err)
	}
	if hb.Outcome != "resuming" {
		t.Fatalf("expected outcome=resuming after chat-only takeover with 0 commits, got %q", hb.Outcome)
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	outs, err := r.st.Outputs(ctx, it.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(outs) != 1 || outs[0].Manifest.Git == nil || outs[0].Manifest.Git.Commits == 0 {
		t.Fatalf("expected 1 output with real git commits, got %+v", outs)
	}
}

func TestPauseNowTakeoverHandbackWhilePausedRepausesGatewayTopic(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	r.gw.holdTurn = make(chan struct{})
	it := r.begin(func(c *store.Config) { plainSettings(c) }, titled("first", "second")...)
	waitFor(t, func() bool {
		runs, _ := r.st.TaskRuns(ctx, it.ID, "t1")
		return len(runs) == 1 && runs[0].TopicID != "" && runs[0].State == store.RunWorking
	})
	runs, _ := r.st.TaskRuns(ctx, it.ID, "t1")
	run1 := runs[0]

	// 1. Immediate pause -> gateway topic paused with pause:<run>:0:0.
	if _, err := r.eng.Pause(ctx, person, PauseInput{IterationInput: IterationInput{Iteration: it.ID}, Now: true}); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		cur, err := r.st.Run(ctx, run1.ID)
		r.gw.mu.Lock()
		paused := r.gw.topics[run1.TopicID].paused
		r.gw.mu.Unlock()
		return err == nil && cur.State == store.RunPaused && cur.Result.TopicPaused && paused
	})

	// 2. Agent takes over t1 while iteration is paused -> gateway topic becomes taken_over (paused=false).
	if _, err := r.eng.Takeover(ctx, agentActor, SessionInput{Iteration: it.ID, Task: "t1", Reason: "inspect"}); err != nil {
		t.Fatal(err)
	}

	// 3. Human hands back via gateway toolbar while iteration is still paused -> gateway topic becomes active,
	//    then plugin must re-pause it with a fresh OperationID so gateway topic actually returns to paused!
	if _, err := r.gw.ControlTopic(ctx, sdk.ControlTopicParams{OperationID: "toolbar-hb-paused", TopicID: run1.TopicID, Action: sdk.TopicControlActionHandback}); err != nil {
		t.Fatal(err)
	}
	if err := r.eng.ControlChanged(ctx, ControlEvent{
		TopicID: run1.TopicID, Action: string(sdk.TopicControlActionHandback), Actor: sdk.TopicControlActorHuman, ControlStatus: sdk.TopicControlStatusActive,
	}); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		cur, err := r.st.Run(ctx, run1.ID)
		r.gw.mu.Lock()
		paused := r.gw.topics[run1.TopicID].paused
		taken := r.gw.topics[run1.TopicID].takenOver
		r.gw.mu.Unlock()
		return err == nil && cur.State == store.RunPaused && cur.Result.TopicPaused && paused && !taken
	})

	close(r.gw.holdTurn)
	if _, err := r.eng.Resume(ctx, person, IterationInput{Iteration: it.ID}); err != nil {
		t.Fatal(err)
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
}
