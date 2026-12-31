package engine

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// Sessions open in the project's root; the task, rework and review messages name the worktree or checkout, and a
// session cleaned of its worktree stays where it was opened.
func TestSessionsOpenInTheRootAndTheirMessagesNameThePlace(t *testing.T) {
	r := newRig(t)
	var mu sync.Mutex
	rejected := false
	r.roles(committer, func(topic, cwd, prompt string) (string, error) {
		mu.Lock()
		first := !rejected
		rejected = true
		mu.Unlock()
		if first {
			r.toolVerdict(topic, "reject", "say more in the file")
		} else {
			r.toolVerdict(topic, "pass", "the file is there")
		}
		return "verdict given", nil
	})
	it := r.begin(func(c *store.Config) { c.Verification, c.Acceptance = "all", "auto" }, titled("named place")...)
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	cwds, _ := r.gw.cwds()
	if len(cwds) != 3 {
		t.Fatalf("%d sessions, want the executor's and two reviewers': %v", len(cwds), cwds)
	}
	for _, c := range cwds {
		if c != r.root {
			t.Fatalf("a session was opened in %s, not the project's root %s", c, r.root)
		}
	}
	wt := r.root + "/" + worktreeRel(it.ID, "t1")
	var work, rework, review int
	for _, p := range r.gw.sent() {
		switch {
		case strings.Contains(p.text, "Make your changes in "+wt+" and commit them there"):
			work++
		case strings.Contains(p.text, "Your work is still in "+wt+" on branch "+BranchPrefix(it.ID)+"t1"):
			rework++
		case isReview(p) && strings.Contains(p.text, "checked out, detached, at "+r.root+"/.worktrees/iter-"+it.ID+"-t1-v"):
			review++
		default:
			t.Errorf("a message that names no place:\n%s", p.text)
		}
	}
	if work != 1 || rework != 1 || review != 2 {
		t.Fatalf("work %d, rework %d, review %d messages naming their place; want 1, 1, 2", work, rework, review)
	}
}

// An unreviewed git task that left only a reply waits for an explicit decision rather than auto-accepting.
// The task's own executor session cannot decide for itself, while another agent or a person can give a verdict,
// accept, or send it back with identical results and clear attribution.
func TestAReplyWithNoCommitWaitsForDecisionAndRejectsSelf(t *testing.T) {
	r := newRig(t)
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		if strings.HasPrefix(prompt, "just talk") {
			return "Nothing needed changing.", nil
		}
		return committer(topic, cwd, prompt)
	}
	it := r.begin(plainSettings, titled("just talk", "real work")...)
	r.waitTask(it.ID, "t2", func(t store.Task) bool { return t.Phase == store.PhaseDone })
	talk := r.waitTask(it.ID, "t1", waitingFor(WaitNeedsDecision))
	ctx := context.Background()
	out, err := r.st.Output(ctx, it.ID, "t1", talk.OutputRev)
	if err != nil || !strings.Contains(strings.Join(out.Manifest.Gaps, ","), GapNoCommits) {
		t.Fatalf("gaps %v, %v", out.Manifest.Gaps, err)
	}

	// Without a decision it stays waiting and never auto-accepts.
	time.Sleep(150 * time.Millisecond)
	r.eng.WakeAll()
	time.Sleep(150 * time.Millisecond)
	if now, _ := r.st.Task(ctx, it.ID, "t1"); now.Phase != store.PhaseAccept || now.WaitReason != WaitNeedsDecision {
		t.Fatalf("moved without a decision: %s", mustJSONText(now))
	}

	// The executor's own session is refused on Verify, Accept, and Reject.
	runs, _ := r.st.TaskRuns(ctx, it.ID, "t1")
	self := Actor{Kind: ActorAgent, ID: runs[0].TopicID, Agent: "fake"}
	for _, d := range []string{"pass", "reject"} {
		_, err := r.eng.Verify(ctx, self, VerifyInput{Decision: d, Basis: "I say so"})
		refusedAs(t, err, RefusedDenied, "cannot decide on its own output")
	}
	_, err = r.eng.Accept(ctx, self, DecideInput{Iteration: it.ID, Task: "t1", OutputRev: talk.OutputRev})
	refusedAs(t, err, RefusedDenied, "cannot decide on its own output")
	_, err = r.eng.Reject(ctx, self, DecideInput{Iteration: it.ID, Task: "t1", OutputRev: talk.OutputRev, Reason: "try again"})
	refusedAs(t, err, RefusedDenied, "cannot decide on its own output")

	if now, _ := r.st.Task(ctx, it.ID, "t1"); now.Phase != store.PhaseAccept || now.WaitReason != WaitNeedsDecision || now.Reworks != 0 {
		t.Fatalf("executor's refused attempts moved it: %s", mustJSONText(now))
	}
	if cur, _ := r.st.Output(ctx, it.ID, "t1", talk.OutputRev); cur.Review != nil || cur.Acceptance != nil {
		t.Fatalf("executor's refused attempts recorded a decision: %s", mustJSONText(cur))
	}
	got, _ := r.eng.Decisions(ctx, person, it.ID)
	if items := got["items"].([]Decision); len(items) != 1 || items[0].Kind != WaitNeedsDecision || items[0].Row.ID != "t1" {
		t.Fatalf("decisions %s", mustJSONText(items))
	}

	// Another agent can accept it and complete the iteration.
	other := Actor{Kind: ActorAgent, ID: "web:other", Agent: "boss"}
	if _, err := r.eng.Accept(ctx, other, DecideInput{Iteration: it.ID, Task: "t1", OutputRev: talk.OutputRev}); err != nil {
		t.Fatal(err)
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	finalOut, _ := r.st.Output(ctx, it.ID, "t1", talk.OutputRev)
	if finalOut.Acceptance == nil || finalOut.Acceptance.Decision != store.Accepted || finalOut.Acceptance.By != other.Ref() || finalOut.Acceptance.Auto || finalOut.Acceptance.Anyway {
		t.Fatalf("acceptance %s", mustJSONText(finalOut.Acceptance))
	}
}

func TestAReplyWithNoCommitAgentAndPersonDecideAlike(t *testing.T) {
	actors := []struct {
		name  string
		actor Actor
	}{
		{name: "person", actor: person},
		{name: "agent", actor: Actor{Kind: ActorAgent, ID: "web:other", Agent: "boss"}},
	}

	for _, tc := range actors {
		t.Run(tc.name+"/verify_pass", func(t *testing.T) {
			r := newRig(t)
			r.gw.agent = func(_, _, _ string) (string, error) { return "No changes needed.", nil }
			it := r.begin(plainSettings, titled("just talk")...)
			talk := r.waitTask(it.ID, "t1", waitingFor(WaitNeedsDecision))
			ctx := context.Background()
			if _, err := r.eng.Verify(ctx, tc.actor, VerifyInput{Iteration: it.ID, Task: "t1", Rev: talk.OutputRev, Decision: "pass", Basis: "checked reply"}); err != nil {
				t.Fatal(err)
			}
			r.waitState(it.ID, store.StateCompleted, 20*time.Second)
			out, _ := r.st.Output(ctx, it.ID, "t1", talk.OutputRev)
			if out.Review == nil || out.Review.Decision != verdictPass || out.Review.By != tc.actor.Ref() || out.Review.Self {
				t.Fatalf("review %s", mustJSONText(out.Review))
			}
			if out.Acceptance == nil || out.Acceptance.Decision != store.Accepted || !out.Acceptance.Auto {
				t.Fatalf("acceptance %s", mustJSONText(out.Acceptance))
			}
			hist, _ := r.st.History(ctx, it.ID, 0, 200)
			found := false
			for _, h := range hist {
				if h.Kind == "verdict" && h.Task == "t1" && h.Actor == tc.actor.label() {
					found = true
				}
			}
			if !found {
				t.Fatalf("missing verdict history for %s", tc.actor.label())
			}
		})

		t.Run(tc.name+"/accept", func(t *testing.T) {
			r := newRig(t)
			r.gw.agent = func(_, _, _ string) (string, error) { return "No changes needed.", nil }
			it := r.begin(plainSettings, titled("just talk")...)
			talk := r.waitTask(it.ID, "t1", waitingFor(WaitNeedsDecision))
			ctx := context.Background()
			if _, err := r.eng.Accept(ctx, tc.actor, DecideInput{Iteration: it.ID, Task: "t1", OutputRev: talk.OutputRev}); err != nil {
				t.Fatal(err)
			}
			r.waitState(it.ID, store.StateCompleted, 20*time.Second)
			out, _ := r.st.Output(ctx, it.ID, "t1", talk.OutputRev)
			if out.Acceptance == nil || out.Acceptance.Decision != store.Accepted || out.Acceptance.By != tc.actor.Ref() || out.Acceptance.Auto || out.Acceptance.Anyway {
				t.Fatalf("acceptance %s", mustJSONText(out.Acceptance))
			}
			hist, _ := r.st.History(ctx, it.ID, 0, 200)
			found := false
			for _, h := range hist {
				if h.Kind == "accepted" && h.Task == "t1" && h.Actor == tc.actor.label() {
					found = true
				}
			}
			if !found {
				t.Fatalf("missing accepted history for %s", tc.actor.label())
			}
		})

		t.Run(tc.name+"/reject", func(t *testing.T) {
			r := newRig(t)
			var mu sync.Mutex
			calls := 0
			r.gw.agent = func(topic, cwd, prompt string) (string, error) {
				mu.Lock()
				calls++
				n := calls
				mu.Unlock()
				if n == 1 {
					return "No changes needed.", nil
				}
				return committer(topic, cwd, prompt)
			}
			it := r.begin(plainSettings, titled("just talk")...)
			talk := r.waitTask(it.ID, "t1", waitingFor(WaitNeedsDecision))
			ctx := context.Background()
			if _, err := r.eng.Reject(ctx, tc.actor, DecideInput{Iteration: it.ID, Task: "t1", OutputRev: talk.OutputRev, Reason: "please commit the change"}); err != nil {
				t.Fatal(err)
			}
			r.waitState(it.ID, store.StateCompleted, 20*time.Second)
			out1, _ := r.st.Output(ctx, it.ID, "t1", 1)
			if out1.Acceptance == nil || out1.Acceptance.Decision != store.Rejected || out1.Acceptance.By != tc.actor.Ref() {
				t.Fatalf("v1 acceptance %s", mustJSONText(out1.Acceptance))
			}
			task, _ := r.st.Task(ctx, it.ID, "t1")
			if task.Reworks != 1 || task.OutputRev != 2 {
				t.Fatalf("reworks %d, outputRev %d", task.Reworks, task.OutputRev)
			}
		})

		t.Run(tc.name+"/verify_reject", func(t *testing.T) {
			r := newRig(t)
			var mu sync.Mutex
			calls := 0
			r.gw.agent = func(topic, cwd, prompt string) (string, error) {
				mu.Lock()
				calls++
				n := calls
				mu.Unlock()
				if n == 1 {
					return "No changes needed.", nil
				}
				return committer(topic, cwd, prompt)
			}
			it := r.begin(plainSettings, titled("just talk")...)
			talk := r.waitTask(it.ID, "t1", waitingFor(WaitNeedsDecision))
			ctx := context.Background()
			if _, err := r.eng.Verify(ctx, tc.actor, VerifyInput{Iteration: it.ID, Task: "t1", Rev: talk.OutputRev, Decision: "reject", Basis: "missing commit"}); err != nil {
				t.Fatal(err)
			}
			r.waitState(it.ID, store.StateCompleted, 20*time.Second)
			out1, _ := r.st.Output(ctx, it.ID, "t1", 1)
			if out1.Review == nil || out1.Review.Decision != verdictReject || out1.Review.By != tc.actor.Ref() {
				t.Fatalf("v1 review %s", mustJSONText(out1.Review))
			}
			task, _ := r.st.Task(ctx, it.ID, "t1")
			if task.Reworks != 1 || task.OutputRev != 2 {
				t.Fatalf("reworks %d, outputRev %d", task.Reworks, task.OutputRev)
			}
		})
	}
}

func TestExecutorCannotAcceptOrRejectOwnCommittedTask(t *testing.T) {
	r := newRig(t)
	it := r.begin(func(c *store.Config) { c.Verification = "none"; c.Acceptance = "all" }, titled("committed task")...)
	task := r.waitTask(it.ID, "t1", waitingFor(WaitHumanAccept))
	ctx := context.Background()
	runs, _ := r.st.TaskRuns(ctx, it.ID, "t1")
	self := Actor{Kind: ActorAgent, ID: runs[0].TopicID, Agent: "fake"}
	_, err := r.eng.Accept(ctx, self, DecideInput{Iteration: it.ID, Task: "t1", OutputRev: task.OutputRev})
	refusedAs(t, err, RefusedDenied, "cannot decide on its own output")
	_, err = r.eng.Reject(ctx, self, DecideInput{Iteration: it.ID, Task: "t1", OutputRev: task.OutputRev, Reason: "redo"})
	refusedAs(t, err, RefusedDenied, "cannot decide on its own output")
}

func twoWorkers(c *store.Config) {
	plainSettings(c)
	c.Workers = []store.Candidate{{Agent: "fake"}, {Agent: "other"}}
}

// A session that fails gives the task to the next candidate, in the same worktree and told what happened; once each
// candidate has failed it in a row, it waits for someone.
func TestAFailedSessionGoesToTheNextCandidate(t *testing.T) {
	r := newRig(t)
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		if r.gw.agentOf(topic) == "fake" || strings.HasPrefix(prompt, "always fails") {
			return "", errors.New("the agent crashed")
		}
		return committer(topic, cwd, prompt)
	}
	it := r.begin(twoWorkers, titled("fails once", "always fails")...)
	r.waitTask(it.ID, "t1", func(t store.Task) bool { return t.Phase == store.PhaseDone })
	r.waitTask(it.ID, "t2", waitingFor(WaitRunFailed))
	runs, _ := r.st.TaskRuns(context.Background(), it.ID, "t1")
	if len(runs) != 2 || runs[0].Agent != "fake" || runs[1].Agent != "other" || runs[0].Input.Worktree != runs[1].Input.Worktree ||
		runs[1].TopicKey != runs[0].TopicKey+":other" {
		t.Fatalf("runs of t1: %s", mustJSONText(runs))
	}
	var second string
	for _, p := range r.gw.sent() {
		if p.topic == runs[1].TopicID {
			second = p.text
		}
	}
	if !strings.Contains(second, "An earlier session of agent fake on this task ended with an error: the turn failed: the agent crashed. What it did is still in "+runs[0].Input.Cwd) {
		t.Fatalf("the second candidate was told:\n%s", second)
	}
	time.Sleep(300 * time.Millisecond)
	if all, _ := r.st.TaskRuns(context.Background(), it.ID, "t2"); len(all) != 2 {
		t.Fatalf("t2 had %d sessions; each of the two candidates once, then it waits", len(all))
	}
}

// A task whose every candidate the gateway says is unavailable waits, holding no slot and asking nobody; the others
// go on, and it goes on when one is back.
func TestUnavailableCandidatesAreSkippedOrWaitedFor(t *testing.T) {
	r := newRig(t)
	r.gw.setDown("fake")
	r.roles(committer, func(topic, cwd, prompt string) (string, error) {
		r.toolVerdict(topic, "pass", "the file is there")
		return "verdict given", nil
	})
	it := r.begin(func(c *store.Config) {
		twoWorkers(c)
		c.Verification, c.Reviewers = "pick", []store.Candidate{{Agent: "fake"}}
	}, TaskInput{Title: "reviewed", Verify: "require"}, TaskInput{Title: "not reviewed"})
	r.waitTask(it.ID, "t2", func(t store.Task) bool { return t.Phase == store.PhaseDone })
	waiting := r.waitTask(it.ID, "t1", waitingFor(WaitAgents))
	if waiting.Phase != store.PhaseReview {
		t.Fatalf("t1: %s", mustJSONText(waiting))
	}
	for _, id := range []string{"t1", "t2"} {
		if runs, _ := r.st.TaskRuns(context.Background(), it.ID, id); runs[0].Agent != "other" {
			t.Fatalf("%s was worked on by %s, an unavailable candidate", id, runs[0].Agent)
		}
	}
	got, _ := r.eng.Decisions(context.Background(), person, it.ID)
	if items := got["items"].([]Decision); len(items) != 0 {
		t.Fatalf("waiting for an agent is nobody's decision: %s", mustJSONText(items))
	}
	r.gw.setDown()
	r.eng.WakeAll()
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
}
