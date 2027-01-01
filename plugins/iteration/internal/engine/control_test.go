package engine

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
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

// People and agents share the same operations; unknown callers are refused.
func TestAnAgentDoesWhatThePersonDoes(t *testing.T) {
	it := store.Iteration{}
	allOps := []Op{OpView, OpAddTasks, OpEditTask, OpMoveTask, OpCancelTask, OpVerify, OpInspect, OpAccept, OpReject, OpRetry,
		OpApprove, OpVerification, OpPause, OpResume, OpComplete, OpTerminate, OpCreate, OpSettings}
	for _, op := range allOps {
		if err := authorize(Actor{Kind: ActorAgent, ID: "topic"}, it, op); err != nil {
			t.Errorf("an agent may not %s: %v", op, err)
		}
		if err := authorize(person, it, op); err != nil {
			t.Errorf("the person may not %s: %v", op, err)
		}
	}
}

func TestUnauthenticatedCallersAreRefused(t *testing.T) {
	it := store.Iteration{}
	for _, bad := range []Actor{
		{Kind: ActorKind("plugin"), ID: "super"},
		{Kind: ActorKind("plugin"), ID: ""},
		{Kind: "", ID: "someone"},
	} {
		for _, op := range []Op{OpView, OpAddTasks, OpVerify, OpAccept, OpSettings} {
			if err := authorize(bad, it, op); err == nil {
				t.Fatalf("unauthenticated actor %+v was allowed to %s", bad, op)
			}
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
		return len(runs) >= 1 && runs[0].State == store.RunCollected && runs[0].Result.Resumes == 1 &&
			(len(runs) == 1 || runs[1].Input.Wake == WakeStuck)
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

func TestHumanInterjectionInWorkSessionStillDelivers(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	r.gw.holdTurn = make(chan struct{})
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		return "initial reply", nil
	}
	it := r.begin(func(c *store.Config) {
		plainSettings(c)
		c.Concurrency = 1
	}, titled("first")...)

	var run1 store.Run
	waitFor(t, func() bool {
		runs, err := r.st.TaskRuns(ctx, it.ID, "t1")
		if err != nil || len(runs) != 1 || runs[0].TopicID == "" || runs[0].State != store.RunWorking {
			return false
		}
		run1 = runs[0]
		return true
	})

	// Active work row exposes no takeover/handback actions.
	board, err := r.eng.Board(ctx, it)
	if err != nil {
		t.Fatal(err)
	}
	if len(board.Tasks) != 1 || slices.Contains(board.Tasks[0].Actions, "takeover") || slices.Contains(board.Tasks[0].Actions, "handback") {
		t.Fatalf("unexpected actions on active task: %+v", board.Tasks)
	}

	// Simulate a person interjecting directly in the work topic and finishing the work with a commit.
	if _, err := writes("first", "human-guided.txt", "done after human interjection\n")(run1.TopicID, run1.Input.Cwd, "first"); err != nil {
		t.Fatal(err)
	}
	r.gw.mu.Lock()
	tp := r.gw.topics[run1.TopicID]
	seq := len(tp.turns) + 1
	if tp.replies == nil {
		tp.replies = map[int]string{}
	}
	ts := time.Now().UnixMilli()
	tp.turns = append(tp.turns, &sdk.TopicTurnRecord{
		TopicID: run1.TopicID, TurnID: "human-turn-1", TurnSeq: seq,
		Status: sdk.TopicTurnStatusDone, StartedAt: ts, EndedAt: ts,
	})
	tp.replies[seq] = "done after human interjection"
	tp.busy = false
	r.gw.mu.Unlock()

	if err := r.eng.TurnEnded(ctx, "human-interject-evt", sdk.TopicTurnRecord{
		TopicID: run1.TopicID, TurnID: "human-turn-1", TurnSeq: seq,
		Status: sdk.TopicTurnStatusDone, StartedAt: ts, EndedAt: ts,
	}); err != nil {
		t.Fatal(err)
	}

	close(r.gw.holdTurn)
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	got, err := os.ReadFile(filepath.Join(r.root, "human-guided.txt"))
	if err != nil || string(got) != "done after human interjection\n" {
		t.Fatalf("expected human-guided commit to land, got %q err=%v", string(got), err)
	}
}

func TestLegacyTakenOverSessionResumesAfterUpgrade(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	r.gw.holdTurn = make(chan struct{})
	it := r.begin(func(c *store.Config) {
		plainSettings(c)
		c.Concurrency = 1
	}, titled("first")...)

	var run1 store.Run
	waitFor(t, func() bool {
		runs, err := r.st.TaskRuns(ctx, it.ID, "t1")
		if err != nil || len(runs) != 1 || runs[0].TopicID == "" || runs[0].State != store.RunWorking {
			return false
		}
		run1 = runs[0]
		return true
	})

	// Inject legacy takeover state into runs.result_json and legacy history entries directly in SQLite.
	db, err := sql.Open("sqlite", filepath.Join(r.data, "iteration-v2.db"))
	if err != nil {
		t.Fatal(err)
	}
	legacyResult := `{"takeover":{"by":{"kind":"human","id":"op-1"},"at":1700000000000,"reason":"manual check","topicSynced":true},"takeovers":1}`
	if _, err := db.ExecContext(ctx, `UPDATE runs SET result = ? WHERE id = ?`, legacyResult, run1.ID); err != nil {
		_ = db.Close()
		t.Fatal(err)
	}
	now := time.Now().UnixMilli()
	if _, err := db.ExecContext(ctx, `INSERT INTO history(iid, task, event_key, actor, kind, detail, at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		it.ID, "t1", "legacy-takeover:1", "human:op-1", "session_taken_over", `{"reason":"manual check"}`, now); err != nil {
		_ = db.Close()
		t.Fatal(err)
	}
	if _, err := db.ExecContext(ctx, `INSERT INTO history(iid, task, event_key, actor, kind, detail, at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		it.ID, "t1", "legacy-handback:1", "human:op-1", "session_handed_back", `{"reason":"done"}`, now+1); err != nil {
		_ = db.Close()
		t.Fatal(err)
	}
	_ = db.Close()

	// Restart engine to simulate upgrading with the legacy database.
	r.restart()

	board, err := r.eng.Board(ctx, it)
	if err != nil {
		t.Fatal(err)
	}
	if len(board.Tasks) != 1 || board.Tasks[0].WaitReason == "taken_over" ||
		slices.Contains(board.Tasks[0].Actions, "takeover") || slices.Contains(board.Tasks[0].Actions, "handback") {
		t.Fatalf("legacy takeover state leaked onto board after upgrade: %+v", board.Tasks)
	}

	hist, err := r.eng.History(ctx, person, HistoryInput{Iteration: it.ID, Limit: 50})
	if err != nil {
		t.Fatal(err)
	}
	items, _ := hist["items"].([]HistoryItem)
	var sawTakenOver, sawHandedBack bool
	for _, h := range items {
		if h.Kind == "session_taken_over" {
			sawTakenOver = true
		}
		if h.Kind == "session_handed_back" {
			sawHandedBack = true
		}
	}
	if !sawTakenOver || !sawHandedBack {
		t.Fatalf("expected legacy history entries to remain readable, got taken=%v handed=%v", sawTakenOver, sawHandedBack)
	}

	// Releasing the turn lets the formerly taken-over session continue and complete normally.
	close(r.gw.holdTurn)
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	if _, err := os.Stat(filepath.Join(r.root, "first.txt")); err != nil {
		t.Fatalf("expected legacy taken-over task to deliver after upgrade: %v", err)
	}
}
