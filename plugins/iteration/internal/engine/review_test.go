package engine

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

var person = Actor{Kind: ActorHuman, ID: "owner"}

// begin starts an iteration of the given tasks with the settings changed by set.
func (r *rig) begin(set func(*store.Config), tasks ...TaskInput) store.Iteration {
	r.t.Helper()
	p := r.plan(fmt.Sprintf("k-%d", time.Now().UnixNano()))
	p.Config.ReworkLimit = 3
	set(&p.Config)
	p.Tasks = NewTasks(person, p.Config, p.CreateKey, tasks)
	it, err := r.eng.Begin(context.Background(), p, "approval-token-0123456789")
	if err != nil {
		r.t.Fatal(err)
	}
	return it
}

func titled(titles ...string) []TaskInput {
	out := make([]TaskInput, len(titles))
	for i, s := range titles {
		out[i] = TaskInput{Title: s}
	}
	return out
}

func (r *rig) waitTask(iid, task string, ok func(store.Task) bool) store.Task {
	r.t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for {
		r.mu.Lock()
		st := r.st
		r.mu.Unlock()
		t, err := st.Task(context.Background(), iid, task)
		if err == nil && ok(t) {
			return t
		}
		if time.Now().After(deadline) {
			r.t.Fatalf("task %s/%s never got there: %s", iid, task, mustJSONText(t))
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func waitingFor(reason string) func(store.Task) bool {
	return func(t store.Task) bool { return t.WaitReason == reason }
}

func (r *rig) engine() *Engine {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.eng
}

// roles answers executors with work and reviewers with review; review gets the reviewer's topic, so it can give a
// verdict through the engine the way the bound tool does.
func (r *rig) roles(work, review func(topic, cwd, prompt string) (string, error)) {
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		if strings.HasPrefix(prompt, "Review version") {
			return review(topic, cwd, prompt)
		}
		return work(topic, cwd, prompt)
	}
}

func (r *rig) toolVerdict(topic, decision, basis string) {
	if _, err := r.engine().Verify(context.Background(), Actor{Kind: ActorAgent, ID: topic, Agent: "fake"},
		VerifyInput{Decision: decision, Basis: basis}); err != nil {
		r.t.Errorf("verdict from %s: %v", topic, err)
	}
}

func (r *rig) count(pred func(prompt) bool) int {
	n := 0
	for _, p := range r.gw.sent() {
		if pred(p) {
			n++
		}
	}
	return n
}

func isReview(p prompt) bool { return strings.HasPrefix(p.text, "Review version") }
func isWork(p prompt) bool   { return !isReview(p) }

func TestAReviewerPassesWithTheToolAndTheWorkLands(t *testing.T) {
	r := newRig(t)
	var cwds []string
	var mu sync.Mutex
	r.roles(committer, func(topic, cwd, prompt string) (string, error) {
		mu.Lock()
		cwds = append(cwds, cwd)
		mu.Unlock()
		if strings.Contains(prompt, "Done: wrote") {
			t.Errorf("the reviewer was given the executor's own account:\n%s", prompt)
		}
		r.toolVerdict(topic, "pass", "the file is on the branch and has its title")
		return "Looked at it; it passes.", nil
	})
	it := r.begin(func(c *store.Config) { c.Verification = "all"; c.Acceptance = "pick" }, titled("first task", "second task")...)
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	if w, v := r.count(isWork), r.count(isReview); w != 2 || v != 2 {
		t.Fatalf("%d executor and %d reviewer prompts, want 2 and 2", w, v)
	}
	for _, p := range r.gw.sent() {
		if isReview(p) {
			if tp := r.gw.topic(p.topic); strings.Join(tp.tools, ",") != "view,add_tasks,verify" {
				t.Fatalf("review session tools %v", tp.tools)
			}
		} else if tp := r.gw.topic(p.topic); len(tp.tools) != 0 {
			t.Fatalf("executor session has tools %v", tp.tools)
		}
	}
	for _, c := range cwds {
		if !strings.HasSuffix(c, "-v1") {
			t.Fatalf("reviewer worked in %s, not in a checkout of the version", c)
		}
	}
	gitOut(t, r.root, "cat-file", "-e", "main:second-task.txt")
	if wts := gitOut(t, r.root, "worktree", "list"); strings.Count(wts, "\n") != 0 {
		t.Fatalf("worktrees left after the iteration:\n%s", wts)
	}
	out, _ := r.st.Output(context.Background(), it.ID, "t1", 1)
	if out.Review == nil || out.Review.Decision != "pass" || out.Review.Self || out.Acceptance == nil || !out.Acceptance.Auto {
		t.Fatalf("t1 version 1: %s", mustJSONText(out))
	}
}

func TestAReviewWithoutAVerdictWaitsForAnyoneToGiveIt(t *testing.T) {
	r := newRig(t)
	r.roles(committer, func(_, _, _ string) (string, error) { return "This looks fine to me.", nil })
	it := r.begin(func(c *store.Config) { c.Verification = "all"; c.Acceptance = "auto" }, titled("only task")...)
	task := r.waitTask(it.ID, "t1", waitingFor(WaitReviewMissing))
	if task.Phase != store.PhaseReview {
		t.Fatalf("phase %s", task.Phase)
	}
	time.Sleep(200 * time.Millisecond)
	r.eng.WakeAll()
	time.Sleep(200 * time.Millisecond)
	if v := r.count(isReview); v != 1 {
		t.Fatalf("%d review prompts; a missing verdict is not asked for again", v)
	}
	other := Actor{Kind: ActorAgent, ID: "web:elsewhere", Agent: "other"}
	if _, err := r.eng.Verify(context.Background(), other, VerifyInput{Iteration: it.ID, Task: "t1", Rev: 1, Decision: "pass", Basis: "read the file"}); err != nil {
		t.Fatal(err)
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	if w := r.count(isWork); w != 1 {
		t.Fatalf("%d executor prompts", w)
	}
}

func TestARejectGoesBackToTheSameSessionInItsOwnWords(t *testing.T) {
	r := newRig(t)
	var mu sync.Mutex
	reviews := 0
	r.roles(committer, func(topic, _, _ string) (string, error) {
		mu.Lock()
		reviews++
		n := reviews
		mu.Unlock()
		if n == 1 {
			r.toolVerdict(topic, "reject", "the file has no second line; add «the summary» under the title")
		} else {
			r.toolVerdict(topic, "pass", "it has both lines now")
		}
		return "done", nil
	})
	it := r.begin(func(c *store.Config) { c.Verification = "all"; c.Acceptance = "auto"; c.ReworkLimit = 3 }, titled("only task")...)
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	var work []prompt
	for _, p := range r.gw.sent() {
		if isWork(p) {
			work = append(work, p)
		}
	}
	if len(work) != 2 || work[0].topic != work[1].topic {
		t.Fatalf("executor prompts %s; the rework goes to the session that made the version", mustJSONText(work))
	}
	if !strings.Contains(work[1].text, "the file has no second line; add «the summary» under the title") || !strings.HasPrefix(work[1].text, "Version 1 of this task was sent back") {
		t.Fatalf("rework message:\n%s", work[1].text)
	}
	task, _ := r.st.Task(context.Background(), it.ID, "t1")
	if task.Reworks != 1 || task.OutputRev != 2 {
		t.Fatalf("reworks %d, version %d", task.Reworks, task.OutputRev)
	}
	reviewTopics := map[string]bool{}
	for _, p := range r.gw.sent() {
		if isReview(p) {
			reviewTopics[p.topic] = true
		}
	}
	if len(reviewTopics) != 2 {
		t.Fatalf("each version is reviewed in a session of its own: %v", reviewTopics)
	}
}

func TestTheReworkLimitHoldsOneTaskAndTheRestGoOn(t *testing.T) {
	r := newRig(t)
	r.roles(committer, func(topic, _, prompt string) (string, error) {
		if strings.Contains(prompt, "stubborn") {
			r.toolVerdict(topic, "reject", "still not right")
		} else {
			r.toolVerdict(topic, "pass", "fine")
		}
		return "done", nil
	})
	it := r.begin(func(c *store.Config) { c.Verification = "all"; c.Acceptance = "auto"; c.ReworkLimit = 1 }, titled("stubborn task", "easy task")...)
	task := r.waitTask(it.ID, "t1", waitingFor(WaitReworkLimit))
	r.waitTask(it.ID, "t2", func(t store.Task) bool { return t.Phase == store.PhaseDone })
	if task.Reworks != 1 {
		t.Fatalf("reworks %d", task.Reworks)
	}
	stubborn := func(p prompt) bool { return isWork(p) && strings.Contains(p.text, "stubborn") }
	if n := r.count(stubborn); n != 2 {
		t.Fatalf("%d executor prompts for the stubborn task, want the first and one rework", n)
	}
	if _, err := r.eng.Retry(context.Background(), Actor{Kind: ActorAgent, ID: "x"}, DecideInput{Iteration: it.ID, Task: "t1"}); err == nil {
		t.Fatal("an agent retried")
	}
	if _, err := r.eng.Retry(context.Background(), person, DecideInput{Iteration: it.ID, Task: "t1", RequestID: "again"}); err != nil {
		t.Fatal(err)
	}
	r.waitTask(it.ID, "t1", func(t store.Task) bool { return t.Reworks == 2 && t.WaitReason == WaitReworkLimit })
	if n := r.count(stubborn); n != 3 {
		t.Fatalf("%d executor prompts after one retry", n)
	}
}

func TestThePersonTakesInOnlyTheVersionTheyLookedAt(t *testing.T) {
	r := newRig(t)
	it := r.begin(func(c *store.Config) { c.Verification = "none"; c.Acceptance = "all" }, titled("only task")...)
	task := r.waitTask(it.ID, "t1", waitingFor(WaitHumanAccept))
	ctx := context.Background()
	agent := Actor{Kind: ActorAgent, ID: "web:x", Agent: "other"}
	_, err := r.eng.Accept(ctx, agent, DecideInput{Iteration: it.ID, Task: "t1", OutputRev: 1})
	refusedAs(t, err, RefusedDenied, "only the person")
	_, err = r.eng.Accept(ctx, person, DecideInput{Iteration: it.ID, Task: "t1"})
	refusedAs(t, err, RefusedInvalid, "say which version")
	_, err = r.eng.Accept(ctx, person, DecideInput{Iteration: it.ID, Task: "t1", OutputRev: 1, ExpectedRevision: task.Revision - 1})
	refusedAs(t, err, RefusedStale, "changed since you looked")
	_, err = r.eng.Reject(ctx, person, DecideInput{Iteration: it.ID, Task: "t1", OutputRev: 1})
	refusedAs(t, err, RefusedInvalid, "say why")
	if _, err := r.eng.Reject(ctx, person, DecideInput{Iteration: it.ID, Task: "t1", OutputRev: 1, Reason: "call it Only Task, capitalised", RequestID: "r1"}); err != nil {
		t.Fatal(err)
	}
	if _, err := r.eng.Reject(ctx, person, DecideInput{Iteration: it.ID, Task: "t1", OutputRev: 1, Reason: "call it Only Task, capitalised", RequestID: "r1"}); err != nil {
		t.Fatalf("the same request again: %v", err)
	}
	task = r.waitTask(it.ID, "t1", func(t store.Task) bool { return t.OutputRev == 2 && t.WaitReason == WaitHumanAccept })
	_, err = r.eng.Accept(ctx, person, DecideInput{Iteration: it.ID, Task: "t1", OutputRev: 1})
	refusedAs(t, err, RefusedStale, "replaced by version 2")
	ch, err := r.eng.Accept(ctx, person, DecideInput{Iteration: it.ID, Task: "t1", OutputRev: 2, ExpectedRevision: task.Revision, RequestID: "a1"})
	if err != nil || len(ch.Tasks) != 1 {
		t.Fatalf("%+v %v", ch, err)
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	if w := r.count(isWork); w != 2 {
		t.Fatalf("%d executor prompts, want the first and the one rework", w)
	}
	if got := r.gw.sent()[1].text; !strings.Contains(got, "call it Only Task, capitalised") || !strings.Contains(got, "sent back by owner") {
		t.Fatalf("rework message %q", got)
	}
	task, _ = r.st.Task(ctx, it.ID, "t1")
	if task.Reworks != 1 {
		t.Fatalf("reworks %d", task.Reworks)
	}
}

func TestTakenInAnywayKeepsTheRejection(t *testing.T) {
	r := newRig(t)
	r.roles(committer, func(topic, _, _ string) (string, error) {
		r.toolVerdict(topic, "reject", "I would have liked tests")
		return "no", nil
	})
	it := r.begin(func(c *store.Config) { c.Verification = "all"; c.Acceptance = "auto"; c.ReworkLimit = 0 }, titled("only task")...)
	r.waitTask(it.ID, "t1", waitingFor(WaitReworkLimit))
	ctx := context.Background()
	_, err := r.eng.Accept(ctx, person, DecideInput{Iteration: it.ID, Task: "t1", OutputRev: 1})
	refusedAs(t, err, RefusedInvalid, "anyway")
	if _, err := r.eng.Accept(ctx, person, DecideInput{Iteration: it.ID, Task: "t1", OutputRev: 1, Anyway: true}); err != nil {
		t.Fatal(err)
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	out, _ := r.st.Output(ctx, it.ID, "t1", 1)
	if out.Review.Decision != "reject" || !out.Acceptance.Anyway || out.Acceptance.By.ID != "owner" {
		t.Fatalf("%s", mustJSONText(out))
	}
}

func TestPickReviewsOnlyWhatThePersonChose(t *testing.T) {
	r := newRig(t)
	r.roles(committer, func(topic, _, _ string) (string, error) {
		r.toolVerdict(topic, "pass", "fine")
		return "ok", nil
	})
	tasks := []TaskInput{{Title: "checked task", Verify: "require"}, {Title: "unchecked task"}}
	it := r.begin(func(c *store.Config) { c.Verification = "pick"; c.Acceptance = "auto" }, tasks...)
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	reviews := 0
	for _, p := range r.gw.sent() {
		if isReview(p) {
			reviews++
			if !strings.Contains(p.text, "checked task") || strings.Contains(p.text, "unchecked") {
				t.Fatalf("reviewed %q", p.text)
			}
		}
	}
	if reviews != 1 {
		t.Fatalf("%d reviews", reviews)
	}
}

func TestAPassWithAskPersonWaitsForThePersonUnderPick(t *testing.T) {
	r := newRig(t)
	r.roles(committer, func(topic, _, _ string) (string, error) {
		_, err := r.engine().Verify(context.Background(), Actor{Kind: ActorAgent, ID: topic}, VerifyInput{Decision: "pass", Basis: "works", AskPerson: true})
		return "ok", err
	})
	it := r.begin(func(c *store.Config) { c.Verification = "all"; c.Acceptance = "pick" }, titled("only task")...)
	r.waitTask(it.ID, "t1", waitingFor(WaitHumanAccept))
}

func TestAGapWaitsForADecisionUnlessAReviewPassedIt(t *testing.T) {
	r := newRig(t)
	r.gw.agent = func(_, cwd, _ string) (string, error) {
		return "", os.WriteFile(filepath.Join(cwd, "left.txt"), []byte("not committed\n"), 0o644)
	}
	it := r.begin(func(c *store.Config) { c.Verification = "none"; c.Acceptance = "auto" }, titled("only task")...)
	task := r.waitTask(it.ID, "t1", waitingFor(WaitNeedsDecision))
	if !strings.Contains(said(task.WaitDetail), GapUncommitted) {
		t.Fatalf("detail %s", said(task.WaitDetail))
	}
}

func TestABrokenReviewIsTriedAgainAloneAndTheWorkIsNotRedone(t *testing.T) {
	r := newRig(t)
	var mu sync.Mutex
	tries := 0
	r.roles(committer, func(topic, _, _ string) (string, error) {
		mu.Lock()
		tries++
		n := tries
		mu.Unlock()
		if n == 1 {
			return "", fmt.Errorf("the reviewer's browser is gone")
		}
		r.toolVerdict(topic, "pass", "checked it with the browser back")
		return "ok", nil
	})
	it := r.begin(func(c *store.Config) { c.Verification = "all"; c.Acceptance = "auto" }, titled("only task")...)
	task := r.waitTask(it.ID, "t1", waitingFor(WaitRunFailed))
	if task.Phase != store.PhaseReview || !strings.Contains(said(task.WaitDetail), "browser is gone") {
		t.Fatalf("%s", mustJSONText(task))
	}
	if _, err := r.eng.Retry(context.Background(), person, DecideInput{Iteration: it.ID, Task: "t1"}); err != nil {
		t.Fatal(err)
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	if w, v := r.count(isWork), r.count(isReview); w != 1 || v != 2 {
		t.Fatalf("%d executor and %d review prompts, want 1 and 2", w, v)
	}
}
