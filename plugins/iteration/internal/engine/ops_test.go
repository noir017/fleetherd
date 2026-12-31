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

func TestEditTaskPartialUpdateConcurrencyAndPersistence(t *testing.T) {
	dir := t.TempDir()
	now := time.Now().UnixMilli()
	st, err := store.Open(dir, func() int64 { now++; return now })
	if err != nil {
		t.Fatal(err)
	}
	eng := New(Options{Store: st})
	ctx := context.Background()
	if err := st.Tx(ctx, func(tx *store.Tx) error {
		cfg := store.Config{Title: "edit-demo", Workspace: WorkspaceDir, Collab: CollabAssist, PlanReview: "each", Stop: "list"}
		if _, _, err := tx.InsertIteration(ctx, store.Iteration{ID: "i1", CreateKey: "k1", State: store.StatePaused, Config: cfg}); err != nil {
			return err
		}
		_, err := tx.AddTasks(ctx, "i1", []store.NewTask{
			{SourceKey: "s1", Spec: store.TaskSpec{Title: "first", Body: "body-1", Criteria: "crit-1", Source: store.ActorRef{Kind: "human", ID: "owner"}}, Priority: 5, Approved: true},
			{SourceKey: "s2", Spec: store.TaskSpec{Title: "second", Body: "body-2", Criteria: "crit-2", Source: store.ActorRef{Kind: "agent", ID: "web:origin", Agent: "cc"}}, Priority: 3, Approved: false, Needs: []string{"t1"}},
		})
		return err
	}); err != nil {
		t.Fatal(err)
	}

	agent := Actor{Kind: ActorAgent, ID: "web:editor", Agent: "cc"}
	human := Actor{Kind: ActorHuman, ID: "owner"}

	// Neither body, criteria, needs, nor priority is refused.
	_, err = eng.EditTask(ctx, agent, EditTaskInput{Iteration: "i1", Task: "t2"})
	refusedAs(t, err, RefusedInvalid, "give body, criteria, agent, model, method, needs, or priority")

	// Oversized body+criteria is refused.
	huge := strings.Repeat("x", maxText+1)
	_, err = eng.EditTask(ctx, agent, EditTaskInput{Iteration: "i1", Task: "t2", Body: &huge})
	refusedAs(t, err, RefusedInvalid, "longer than")

	// 1. Update body only: criteria preserved, revision & specRev bump.
	res1, err := eng.EditTask(ctx, agent, EditTaskInput{Iteration: "i1", Task: "t2", Body: str("body-2-updated"), ExpectedRevision: 1, RequestID: "req-1"})
	if err != nil {
		t.Fatalf("body-only edit: %v", err)
	}
	if res1.Revision != 2 || res1.SpecRev != 2 || res1.Spec.Body != "body-2-updated" || res1.Spec.Criteria != "crit-2" {
		t.Fatalf("body-only result: %+v", res1)
	}
	// Same requestId replays idempotently without failing on expectedRevision or bumping again.
	replay, err := eng.EditTask(ctx, agent, EditTaskInput{Iteration: "i1", Task: "t2", Body: str("body-2-updated"), ExpectedRevision: 1, RequestID: "req-1"})
	if err != nil || replay.Revision != 2 || replay.SpecRev != 2 {
		t.Fatalf("requestId replay: %+v %v", replay, err)
	}

	// Stale expectedRevision cannot overwrite newer content.
	_, err = eng.EditTask(ctx, human, EditTaskInput{Iteration: "i1", Task: "t2", Body: str("stale-write"), ExpectedRevision: 1})
	refusedAs(t, err, RefusedStale, "changed since you looked at it")

	// 2. Update criteria only: body preserved.
	res2, err := eng.EditTask(ctx, human, EditTaskInput{Iteration: "i1", Task: "t2", Criteria: str("crit-2-updated"), ExpectedRevision: 2})
	if err != nil || res2.Revision != 3 || res2.SpecRev != 3 || res2.Spec.Body != "body-2-updated" || res2.Spec.Criteria != "crit-2-updated" {
		t.Fatalf("criteria-only edit: %+v %v", res2, err)
	}

	// 3. Update both body and criteria.
	res3, err := eng.EditTask(ctx, agent, EditTaskInput{Iteration: "i1", Task: "t2", Body: str("body-both"), Criteria: str("crit-both"), ExpectedRevision: 3})
	if err != nil || res3.Revision != 4 || res3.SpecRev != 4 || res3.Spec.Body != "body-both" || res3.Spec.Criteria != "crit-both" {
		t.Fatalf("both edit: %+v %v", res3, err)
	}

	// 4. Clear body explicitly with empty string: criteria preserved.
	res4, err := eng.EditTask(ctx, agent, EditTaskInput{Iteration: "i1", Task: "t2", Body: str(""), ExpectedRevision: 4})
	if err != nil || res4.Revision != 5 || res4.SpecRev != 5 || res4.Spec.Body != "" || res4.Spec.Criteria != "crit-both" {
		t.Fatalf("clear body edit: %+v %v", res4, err)
	}

	// Verify metadata preserved and history recorded before & after restart.
	eng.Stop()
	_ = st.Close()

	st2, err := store.Open(dir, func() int64 { now++; return now })
	if err != nil {
		t.Fatal(err)
	}
	defer st2.Close()
	task, err := st2.Task(ctx, "i1", "t2")
	if err != nil {
		t.Fatal(err)
	}
	if task.ID != "t2" || task.Spec.Title != "second" || task.Spec.Body != "" || task.Spec.Criteria != "crit-both" ||
		task.Spec.Source.Kind != "agent" || task.Spec.Source.ID != "web:origin" ||
		len(task.Needs) != 1 || task.Needs[0] != "t1" ||
		task.Priority != 3 || task.Position != 2 || task.Approved != false ||
		task.Phase != store.PhaseWork || task.OutputRev != 0 || task.Reworks != 0 ||
		task.Revision != 5 || task.SpecRev != 5 {
		t.Fatalf("after restart task drifted: %+v", task)
	}
	hist, err := st2.History(ctx, "i1", 0, 100)
	if err != nil {
		t.Fatal(err)
	}
	edits := 0
	for _, h := range hist {
		if h.Kind == "task_edited" && h.Task == "t2" {
			edits++
		}
	}
	if edits != 4 {
		t.Fatalf("got %d task_edited history entries, want 4", edits)
	}
}

func TestEditTaskFeedsDispatchReworkAndReviewWithoutMutatingHistory(t *testing.T) {
	r := newRig(t)
	p := r.plan("edit-flow", "first")
	p.Config.Verification = "all"
	p.Config.Reviewers = []store.Candidate{{Agent: "rev"}}
	p.Config.Acceptance = "all"
	p.Config.ReworkLimit = 3
	p.Tasks[0].Spec.Body = "initial body"
	p.Tasks[0].Spec.Criteria = "initial criteria"
	p.Tasks[0].Approved = false

	ctx := context.Background()
	it, err := r.eng.Begin(ctx, p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	// Edit queued (unapproved) task before initial dispatch.
	edit1, err := r.eng.EditTask(ctx, Actor{Kind: ActorAgent, ID: "web:planner", Agent: "cc"}, EditTaskInput{
		Iteration: it.ID, Task: "t1", Body: str("updated dispatch body"), Criteria: str("updated dispatch criteria"),
	})
	if err != nil || edit1.SpecRev != 2 {
		t.Fatalf("edit queued: %+v %v", edit1, err)
	}
	// Editing did not approve or dispatch anything.
	if _, sends, _, _ := r.gw.counts(); sends != 0 {
		t.Fatalf("edit triggered dispatch (%d sends)", sends)
	}

	// Approve -> dispatches work and then review.
	if _, err := r.eng.Approve(ctx, Actor{Kind: ActorHuman, ID: "owner"}, DecideInput{Iteration: it.ID, Task: "t1"}); err != nil {
		t.Fatal(err)
	}
	r.waitTask(it.ID, "t1", func(t store.Task) bool { return t.Phase == store.PhaseReview && t.WaitReason == WaitReviewMissing })

	// Check initial work brief and first review brief both got the updated text.
	runs1, _ := r.st.TaskRuns(ctx, it.ID, "t1")
	if len(runs1) < 2 {
		t.Fatalf("expected work + review runs, got %d", len(runs1))
	}
	sentFor := func(topicID string) []string {
		var out []string
		for _, pr := range r.gw.sent() {
			if pr.topic == topicID {
				out = append(out, pr.text)
			}
		}
		return out
	}
	workMsgs1 := sentFor(runs1[0].TopicID)
	if len(workMsgs1) != 1 || !strings.Contains(workMsgs1[0], "updated dispatch body") || !strings.Contains(workMsgs1[0], "updated dispatch criteria") {
		t.Fatalf("initial dispatch brief missed updated spec: %q", workMsgs1)
	}
	revMsgs1 := sentFor(runs1[1].TopicID)
	if len(revMsgs1) != 1 || !strings.Contains(revMsgs1[0], "updated dispatch body") || !strings.Contains(revMsgs1[0], "updated dispatch criteria") {
		t.Fatalf("first review brief missed updated spec: %q", revMsgs1)
	}
	out1Before, _ := r.st.Output(ctx, it.ID, "t1", 1)
	if out1Before.SpecRev != 2 {
		t.Fatalf("output rev 1 specRev = %d, want 2", out1Before.SpecRev)
	}

	// Pause, reject rev 1 so task is in returned state, then edit task again before rework dispatches.
	if _, err := r.eng.Pause(ctx, Actor{Kind: ActorHuman, ID: "owner"}, PauseInput{IterationInput: IterationInput{Iteration: it.ID}}); err != nil {
		t.Fatal(err)
	}
	if _, err := r.eng.Reject(ctx, Actor{Kind: ActorHuman, ID: "owner"}, DecideInput{Iteration: it.ID, Task: "t1", OutputRev: 1, Reason: "fix edge case"}); err != nil {
		t.Fatal(err)
	}
	tAfterReject, _ := r.st.Task(ctx, it.ID, "t1")
	if tAfterReject.Reworks != 1 || tAfterReject.Phase != store.PhaseWork {
		t.Fatalf("after reject: phase=%s reworks=%d", tAfterReject.Phase, tAfterReject.Reworks)
	}
	if _, err := r.eng.EditTask(ctx, Actor{Kind: ActorAgent, ID: "web:planner", Agent: "cc"}, EditTaskInput{
		Iteration: it.ID, Task: "t1", Body: str("rework body v3"), Criteria: str("rework criteria v3"), ExpectedRevision: tAfterReject.Revision,
	}); err != nil {
		t.Fatalf("edit returned task: %v", err)
	}
	tAfterEdit, _ := r.st.Task(ctx, it.ID, "t1")
	if tAfterEdit.Reworks != 1 || tAfterEdit.Phase != store.PhaseWork || tAfterEdit.OutputRev != 1 {
		t.Fatalf("edit changed state/reworks/outputRev: %+v", tAfterEdit)
	}
	// Historical output rev 1 is untouched.
	out1After, _ := r.st.Output(ctx, it.ID, "t1", 1)
	if out1After.SpecRev != 2 || out1After.Acceptance == nil || out1After.Acceptance.Reason != "fix edge case" {
		t.Fatalf("historical output rev 1 mutated: %+v", out1After)
	}

	// Resume -> dispatches rework and review for rev 2 using the new spec.
	if _, err := r.eng.Resume(ctx, Actor{Kind: ActorHuman, ID: "owner"}, IterationInput{Iteration: it.ID}); err != nil {
		t.Fatal(err)
	}
	r.waitTask(it.ID, "t1", func(t store.Task) bool { return t.OutputRev == 2 && t.Phase == store.PhaseReview && t.WaitReason == WaitReviewMissing })

	runs2, _ := r.st.TaskRuns(ctx, it.ID, "t1")
	workMsgs2 := sentFor(runs1[0].TopicID)
	if len(workMsgs2) < 2 {
		t.Fatalf("expected rework message in work topic, got %d messages", len(workMsgs2))
	}
	// Original message was not rewritten; rework message has the new spec.
	if !strings.Contains(workMsgs2[0], "updated dispatch body") {
		t.Fatalf("original sent message changed: %q", workMsgs2[0])
	}
	if !strings.Contains(workMsgs2[1], "rework body v3") || !strings.Contains(workMsgs2[1], "rework criteria v3") {
		t.Fatalf("rework brief missed updated spec: %q", workMsgs2[1])
	}
	lastReview := runs2[len(runs2)-1]
	revMsgs2 := sentFor(lastReview.TopicID)
	if len(revMsgs2) != 1 || !strings.Contains(revMsgs2[0], "rework body v3") || !strings.Contains(revMsgs2[0], "rework criteria v3") {
		t.Fatalf("second review brief missed updated spec: %q", revMsgs2)
	}
}

func TestTaskExecutionOverridesDispatchEditClearAndRestart(t *testing.T) {
	r := newRig(t)
	p := r.plan("override-mix", "default task")
	p.Config.Workers = []store.Candidate{
		{Agent: "w1", Host: "local", Model: "model-w1", Effort: "low"},
		{Agent: "w2", Host: "local", Model: "model-w2", Effort: "high"},
	}
	p.Config.Method = "global-method-step"
	p.Config.Verification = "none"
	p.Config.Acceptance = "auto"
	p.Config.Concurrency = 3
	p.Tasks[0].Approved = true

	ctx := context.Background()
	human := Actor{Kind: ActorHuman, ID: "owner"}
	it, err := r.eng.Begin(ctx, p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}

	// Adding a task with an agent outside iteration workers is refused.
	_, err = r.eng.AddTasks(ctx, human, AddInput{
		Iteration: it.ID,
		Tasks:     []TaskInput{{Title: "bad agent", Agent: "unknown-worker"}},
	})
	refusedAs(t, err, RefusedInvalid, "not among this iteration's worker candidates")

	// Add two overridden tasks: t2 pins agent+model+method, t3 overrides only model (keeps default candidate order).
	added, err := r.eng.AddTasks(ctx, human, AddInput{
		Iteration: it.ID,
		Tasks: []TaskInput{
			{Title: "pinned task", Agent: "w2", Model: "model-custom-2", Method: "custom-method-2"},
			{Title: "model-only task", Model: "model-custom-3"},
		},
	})
	if err != nil {
		t.Fatalf("add overridden tasks: %v", err)
	}
	if len(added.Tasks) != 2 {
		t.Fatalf("added %d tasks, want 2", len(added.Tasks))
	}
	if added.Tasks[0].EffectiveAgent != "w2" || added.Tasks[0].EffectiveModel != "model-custom-2" || added.Tasks[0].EffectiveMethod != "custom-method-2" {
		t.Fatalf("t2 effective row = %+v", added.Tasks[0])
	}
	if added.Tasks[1].EffectiveAgent != "w1" || added.Tasks[1].EffectiveModel != "model-custom-3" || added.Tasks[1].EffectiveMethod != "global-method-step" {
		t.Fatalf("t3 effective row = %+v", added.Tasks[1])
	}

	for _, tid := range []string{"t1", "t2", "t3"} {
		r.waitTask(it.ID, tid, func(tk store.Task) bool { return tk.Phase == store.PhaseDone })
	}

	// Verify actual dispatched agent, model, and method brief per task.
	promptFor := func(taskID string) prompt {
		runs, _ := r.st.TaskRuns(ctx, it.ID, taskID)
		for _, pr := range r.gw.sent() {
			if len(runs) > 0 && pr.topic == runs[0].TopicID {
				return pr
			}
		}
		t.Fatalf("no prompt recorded for %s", taskID)
		return prompt{}
	}
	p1, p2, p3 := promptFor("t1"), promptFor("t2"), promptFor("t3")
	if p1.agent != "w1" || p1.model != "model-w1" || !strings.Contains(p1.text, "global-method-step") {
		t.Fatalf("t1 dispatched wrong: %+v", p1)
	}
	if p2.agent != "w2" || p2.model != "model-custom-2" || !strings.Contains(p2.text, "custom-method-2") || strings.Contains(p2.text, "global-method-step") {
		t.Fatalf("t2 dispatched wrong: %+v", p2)
	}
	if p3.agent != "w1" || p3.model != "model-custom-3" || !strings.Contains(p3.text, "global-method-step") {
		t.Fatalf("t3 dispatched wrong: %+v", p3)
	}

	// Verify TaskDetail run history records model & method.
	detail2, err := r.eng.TaskDetail(ctx, it, "t2", false)
	if err != nil || len(detail2.Runs) == 0 || detail2.Runs[0].Agent != "w2" || detail2.Runs[0].Model != "model-custom-2" || detail2.Runs[0].Method != "custom-method-2" {
		t.Fatalf("t2 detail runs = %+v err=%v", detail2.Runs, err)
	}

	// Pause, edit t2 to clear overrides, restart engine, verify cleared overrides persist and fall back to defaults.
	if _, err := r.eng.Pause(ctx, human, PauseInput{IterationInput: IterationInput{Iteration: it.ID}}); err != nil {
		t.Fatal(err)
	}
	if _, err := r.eng.EditTask(ctx, human, EditTaskInput{
		Iteration: it.ID, Task: "t2", Agent: str(""), Model: str(""), Method: str(""),
	}); err != nil {
		t.Fatalf("clear overrides: %v", err)
	}
	r.restart()
	it2, err := r.st.Iteration(ctx, it.ID)
	if err != nil {
		t.Fatal(err)
	}
	detailAfter, err := r.eng.TaskDetail(ctx, it2, "t2", false)
	if err != nil {
		t.Fatal(err)
	}
	if detailAfter.Spec.Agent != "" || detailAfter.Spec.Model != "" || detailAfter.Spec.Method != "" {
		t.Fatalf("cleared overrides did not persist across restart: %+v", detailAfter.Spec)
	}
	if detailAfter.EffectiveAgent != "w1" || detailAfter.EffectiveModel != "model-w1" || detailAfter.EffectiveMethod != "global-method-step" || len(detailAfter.Overrides) != 0 {
		t.Fatalf("after clear effective config wrong: %+v", detailAfter.TaskRow)
	}
}

func TestTaskOverrideInFlightNotReplacedAndUnavailableInspectable(t *testing.T) {
	r := newRig(t)
	p := r.plan("override-inflight", "in-flight task")
	p.Config.Workers = []store.Candidate{
		{Agent: "w1", Host: "local", Model: "m1"},
		{Agent: "w2", Host: "local", Model: "m2"},
	}
	p.Config.Method = "default-method"
	p.Config.Verification = "none"
	p.Config.Acceptance = "all"
	p.Config.ReworkLimit = 3

	hold := make(chan struct{})
	r.gw.holdTurn = hold

	ctx := context.Background()
	human := Actor{Kind: ActorHuman, ID: "owner"}
	it, err := r.eng.Begin(ctx, p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		runs, _ := r.st.TaskRuns(ctx, it.ID, "t1")
		if len(runs) > 0 && runs[0].State == store.RunWorking {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	runsBefore, _ := r.st.TaskRuns(ctx, it.ID, "t1")
	if len(runsBefore) != 1 || runsBefore[0].State != store.RunWorking || runsBefore[0].Agent != "w1" {
		t.Fatalf("expected 1 working run on w1, got %+v", runsBefore)
	}

	// Edit overrides while run is in flight -> in-flight run is untouched!
	if _, err := r.eng.EditTask(ctx, human, EditTaskInput{
		Iteration: it.ID, Task: "t1", Agent: str("w2"), Model: str("m2-next"), Method: str("method-next"),
	}); err != nil {
		t.Fatalf("edit in-flight task: %v", err)
	}
	runsMid, _ := r.st.TaskRuns(ctx, it.ID, "t1")
	if len(runsMid) != 1 || runsMid[0].ID != runsBefore[0].ID || runsMid[0].Agent != "w1" || runsMid[0].Input.Candidate.Model != "m1" || runsMid[0].Input.Method != "default-method" {
		t.Fatalf("in-flight run was mutated or replaced: %+v", runsMid)
	}

	// Mark w2 unavailable BEFORE releasing the first run, then reject so rework wants w2.
	r.gw.setDown("w2")
	close(hold)
	r.waitTask(it.ID, "t1", func(tk store.Task) bool { return tk.Phase == store.PhaseAccept && tk.WaitReason == WaitHumanAccept })

	if _, err := r.eng.Reject(ctx, human, DecideInput{Iteration: it.ID, Task: "t1", OutputRev: 1, Reason: "try w2"}); err != nil {
		t.Fatal(err)
	}
	// Because t1 pins w2 and w2 is unavailable, t1 MUST wait with WaitAgents naming w2 (not fall back to w1!).
	r.waitTask(it.ID, "t1", func(tk store.Task) bool { return tk.WaitReason == WaitAgents })
	tkWait, _ := r.st.Task(ctx, it.ID, "t1")
	if tkWait.WaitDetail == nil || tkWait.WaitDetail.Code != WaitAgents || tkWait.WaitDetail.Params["agents"] != "w2" {
		t.Fatalf("unexpected WaitDetail for unavailable pinned candidate: %+v", tkWait.WaitDetail)
	}

	// Bring w2 back -> rework runs on w2 with m2-next and method-next.
	r.gw.setDown()
	r.gw.mu.Lock()
	r.gw.holdTurn = nil
	r.gw.mu.Unlock()
	r.eng.Wake(it.ID)
	r.waitTask(it.ID, "t1", func(tk store.Task) bool { return tk.OutputRev == 2 && tk.Phase == store.PhaseAccept })

	runsAfter, _ := r.st.TaskRuns(ctx, it.ID, "t1")
	if len(runsAfter) != 2 {
		t.Fatalf("expected 2 runs, got %d", len(runsAfter))
	}
	r2 := runsAfter[1]
	if r2.Agent != "w2" || r2.Input.Candidate.Model != "m2-next" || r2.Input.Method != "method-next" {
		t.Fatalf("rework run did not use new overrides: %+v", r2.Input)
	}
	var foundRework bool
	for _, pr := range r.gw.sent() {
		if pr.topic == r2.TopicID && pr.agent == "w2" && pr.model == "m2-next" && strings.Contains(pr.text, "method-next") {
			foundRework = true
		}
	}
	if !foundRework {
		t.Fatalf("rework prompt did not carry w2 / m2-next / method-next: %+v", r.gw.sent())
	}
}
