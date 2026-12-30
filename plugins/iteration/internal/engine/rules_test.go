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

// Rule 9: unreviewed and taken in by itself, a git task that left only a reply waits for the person. An agent's
// verdict on it is kept and moves nothing; the other tasks go on, and the person's decision lets it through.
func TestAReplyWithNoCommitWaitsForThePerson(t *testing.T) {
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
	out, err := r.st.Output(context.Background(), it.ID, "t1", talk.OutputRev)
	if err != nil || !strings.Contains(strings.Join(out.Manifest.Gaps, ","), GapNoCommits) {
		t.Fatalf("gaps %v, %v", out.Manifest.Gaps, err)
	}
	runs, _ := r.st.TaskRuns(context.Background(), it.ID, "t1")
	agent := Actor{Kind: ActorAgent, ID: runs[0].TopicID, Agent: "fake"}
	for _, d := range []string{"pass", "reject"} {
		if _, err := r.eng.Verify(context.Background(), agent, VerifyInput{Decision: d, Basis: "I say so"}); err != nil {
			t.Fatal(err)
		}
	}
	time.Sleep(200 * time.Millisecond)
	if now, _ := r.st.Task(context.Background(), it.ID, "t1"); now.Phase != store.PhaseAccept || now.WaitReason != WaitNeedsDecision || now.Reworks != 0 {
		t.Fatalf("an agent's verdict moved it: %s", mustJSONText(now))
	}
	if n := r.count(func(p prompt) bool {
		return strings.HasPrefix(p.text, "just talk") || strings.Contains(p.text, "sent back")
	}); n != 1 {
		t.Fatalf("%d messages to the executor of t1; an agent's reject must not send it back", n)
	}
	got, _ := r.eng.Decisions(context.Background(), person, it.ID)
	if items := got["items"].([]Decision); len(items) != 1 || items[0].Kind != WaitNeedsDecision || items[0].Row.ID != "t1" {
		t.Fatalf("decisions %s", mustJSONText(items))
	}
	if _, err := r.eng.Accept(context.Background(), person, DecideInput{Iteration: it.ID, Task: "t1", OutputRev: talk.OutputRev}); err != nil {
		t.Fatal(err)
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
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
