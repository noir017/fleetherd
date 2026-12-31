package engine

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func quotaHealth(agent string, resetsAt int64) sdk.AgentHealthRecord {
	var ptr *int64
	if resetsAt > 0 {
		v := resetsAt
		ptr = &v
	}
	return sdk.AgentHealthRecord{
		AgentID:            agent,
		Availability:       sdk.AgentAvailabilityUnavailable,
		UnavailableReasons: []sdk.AgentUnavailableReason{sdk.AgentUnavailableQuotaExhausted},
		Quota:              []sdk.AgentQuotaPool{{ID: "default", Remaining: 0, ResetsAt: ptr}},
	}
}

// Mid-turn quota exhaustion with a healthy backup candidate fails over immediately,
// keeping the worktree, existing file and commit, without counting a rework or asking a person.
func TestQuotaMidTurnWithFallbackKeepsWorktreeAndDoesNotCountRework(t *testing.T) {
	r := newRig(t)
	var fakeCalls atomic.Int32
	var otherSawPrior atomic.Bool
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		ag := r.gw.agentOf(topic)
		if ag == "fake" {
			fakeCalls.Add(1)
			// Leave a committed file in the worktree before hitting quota.
			mustWrite(t, filepath.Join(cwd, "partial.txt"), "from-fake\n")
			gitOut(t, cwd, "add", "partial.txt")
			gitOut(t, cwd, "-c", "user.name=agent", "-c", "user.email=agent@local", "commit", "-qm", "partial progress")
			r.gw.setHealth(quotaHealth("fake", time.Now().Add(time.Hour).UnixMilli()))
			return "", &turnErr{reason: "limit", msg: "usage limit reached"}
		}
		if ag == "other" {
			if _, err := os.Stat(filepath.Join(cwd, "partial.txt")); err == nil {
				otherSawPrior.Store(true)
			}
			mustWrite(t, filepath.Join(cwd, "done.txt"), "from-other\n")
			gitOut(t, cwd, "add", "done.txt")
			gitOut(t, cwd, "-c", "user.name=agent", "-c", "user.email=agent@local", "commit", "-qm", "finish work")
			return "finished by backup", nil
		}
		return "", errors.New("unexpected agent " + ag)
	}

	it := r.begin(twoWorkers, TaskInput{Title: "quota failover"})
	r.waitState(it.ID, store.StateCompleted, 15*time.Second)

	if !otherSawPrior.Load() {
		t.Fatal("backup candidate did not see prior worktree file/commit")
	}
	if fakeCalls.Load() != 1 {
		t.Fatalf("expected 1 call to fake, got %d", fakeCalls.Load())
	}
	task, err := r.st.Task(context.Background(), it.ID, "t1")
	if err != nil {
		t.Fatal(err)
	}
	if task.Reworks != 0 {
		t.Fatalf("expected 0 reworks, got %d", task.Reworks)
	}
	dec, _ := r.eng.Decisions(context.Background(), person, it.ID)
	if items := dec["items"].([]Decision); len(items) != 0 {
		t.Fatalf("expected 0 decisions, got %s", mustJSONText(items))
	}
	if _, err := os.Stat(filepath.Join(r.root, "partial.txt")); err != nil {
		t.Fatalf("partial.txt missing on target branch: %v", err)
	}
	if _, err := os.Stat(filepath.Join(r.root, "done.txt")); err != nil {
		t.Fatalf("done.txt missing on target branch: %v", err)
	}
}

// Mid-turn quota exhaustion with no backup candidate waits with WaitQuota and WaitUntil,
// frees the concurrency slot so another task completes, and auto-resumes once in the same topic.
func TestQuotaMidTurnWithoutFallbackWaitsFreesSlotAndResumesInSameTopic(t *testing.T) {
	r := newRig(t)
	var fakeCalls atomic.Int32
	var firstTopic, secondTopic string
	var sawPartial atomic.Bool
	resetAt := time.Now().Add(900 * time.Millisecond).UnixMilli()

	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		ag := r.gw.agentOf(topic)
		if ag == "fake" {
			n := fakeCalls.Add(1)
			if n == 1 {
				firstTopic = topic
				mustWrite(t, filepath.Join(cwd, "wip.txt"), "before-limit\n")
				gitOut(t, cwd, "add", "wip.txt")
				gitOut(t, cwd, "-c", "user.name=agent", "-c", "user.email=agent@local", "commit", "-qm", "wip before limit")
				r.gw.setHealth(quotaHealth("fake", resetAt))
				return "", &turnErr{reason: "limit", msg: "quota exhausted"}
			}
			secondTopic = topic
			if _, err := os.Stat(filepath.Join(cwd, "wip.txt")); err == nil {
				sawPartial.Store(true)
			}
			mustWrite(t, filepath.Join(cwd, "final.txt"), "after-reset\n")
			gitOut(t, cwd, "add", "final.txt")
			gitOut(t, cwd, "-c", "user.name=agent", "-c", "user.email=agent@local", "commit", "-qm", "done after reset")
			return "resumed and done", nil
		}
		// other runs t2 using the freed concurrency slot
		return committer(topic, cwd, prompt)
	}

	it := r.begin(func(c *store.Config) {
		c.Concurrency = 1
		c.Workers = []store.Candidate{{Agent: "fake"}, {Agent: "other"}}
	},
		TaskInput{Title: "on-fake", Agent: "fake"},
		TaskInput{Title: "on-other", Agent: "other"},
	)

	// t1 enters WaitQuota with WaitUntil == resetAt
	t1Wait := r.waitTask(it.ID, "t1", waitingFor(WaitQuota))
	if t1Wait.WakeAt != resetAt {
		t.Fatalf("expected WakeAt=%d, got %d", resetAt, t1Wait.WakeAt)
	}
	if t1Wait.WaitDetail == nil || t1Wait.WaitDetail.Params["agents"] != "fake" {
		t.Fatalf("expected WaitDetail naming fake, got %+v", t1Wait.WaitDetail)
	}

	// Verify View and Decisions match requirements
	rawView, err := r.eng.View(context.Background(), person, ViewInput{Iteration: it.ID})
	if err != nil {
		t.Fatal(err)
	}
	view := rawView.(Board)
	var t1Row *TaskRow
	for i := range view.Tasks {
		if view.Tasks[i].ID == "t1" {
			t1Row = &view.Tasks[i]
		}
	}
	if t1Row == nil || t1Row.WaitReason != WaitQuota || t1Row.WaitUntil != resetAt {
		t.Fatalf("unexpected t1 View row: %+v", t1Row)
	}
	dec, _ := r.eng.Decisions(context.Background(), person, it.ID)
	if items := dec["items"].([]Decision); len(items) != 0 {
		t.Fatalf("quota wait must not enter decisions: %s", mustJSONText(items))
	}

	// Concurrency is 1, yet t2 completes while t1 waits!
	r.waitTask(it.ID, "t2", func(t store.Task) bool { return t.Phase == store.PhaseDone })

	// Simulate quota refilling at resetAt (no manual click, alarm fires automatically)
	go func() {
		time.Sleep(time.Until(time.UnixMilli(resetAt)))
		r.gw.clearHealth("fake")
	}()

	r.waitState(it.ID, store.StateCompleted, 15*time.Second)
	if fakeCalls.Load() != 2 {
		t.Fatalf("expected exactly 2 calls to fake (1 failed + 1 resumed), got %d", fakeCalls.Load())
	}
	if firstTopic == "" || firstTopic != secondTopic {
		t.Fatalf("expected resume in same topic: first=%q second=%q", firstTopic, secondTopic)
	}
	if !sawPartial.Load() {
		t.Fatal("resumed turn did not preserve prior worktree files")
	}
}

// When quota reset time is unknown, WaitUntil is 0 and recovery happens via AgentHealthChanged.
func TestQuotaWithoutResetsAtShowsUnknownUntilAndResumesOnHealthEvent(t *testing.T) {
	r := newRig(t)
	var calls atomic.Int32
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		if calls.Add(1) == 1 {
			r.gw.setHealth(quotaHealth("fake", 0))
			return "", &turnErr{reason: "limit", msg: "quota exhausted"}
		}
		return committer(topic, cwd, prompt)
	}

	it := r.begin(func(*store.Config) {}, TaskInput{Title: "unknown reset"})
	t1 := r.waitTask(it.ID, "t1", waitingFor(WaitQuota))
	if t1.WakeAt != 0 {
		t.Fatalf("expected WakeAt=0 when reset time unknown, got %d", t1.WakeAt)
	}
	rawView, err := r.eng.View(context.Background(), person, ViewInput{Iteration: it.ID})
	if err != nil {
		t.Fatal(err)
	}
	view := rawView.(Board)
	if view.Tasks[0].WaitUntil != 0 {
		t.Fatalf("expected View WaitUntil=0, got %d", view.Tasks[0].WaitUntil)
	}

	// Gateway announces agent availability restored
	r.gw.clearHealth("fake")
	r.eng.AgentHealthChanged(context.Background(), "fake")
	r.waitState(it.ID, store.StateCompleted, 15*time.Second)
	if calls.Load() != 2 {
		t.Fatalf("expected 2 calls, got %d", calls.Load())
	}
}

// When a reviewer hits quota, only review waits and resumes; completed work is not redone.
func TestReviewerQuotaWaitsOnlyForReviewAndDoesNotRedoWork(t *testing.T) {
	r := newRig(t)
	var workCalls, reviewCalls atomic.Int32
	var revTopic1, revTopic2 string

	r.roles(
		func(topic, cwd, prompt string) (string, error) {
			workCalls.Add(1)
			return committer(topic, cwd, prompt)
		},
		func(topic, cwd, prompt string) (string, error) {
			if reviewCalls.Add(1) == 1 {
				revTopic1 = topic
				r.gw.setHealth(quotaHealth("fake", time.Now().Add(time.Hour).UnixMilli()))
				return "", &turnErr{reason: "limit", msg: "reviewer quota exhausted"}
			}
			revTopic2 = topic
			r.toolVerdict(topic, "pass", "looks good")
			return "passed", nil
		},
	)

	it := r.begin(func(c *store.Config) {
		c.Workers = []store.Candidate{{Agent: "other"}}
		c.Verification = "all"
		c.Reviewers = []store.Candidate{{Agent: "fake"}}
	}, TaskInput{Title: "reviewed work"})

	t1 := r.waitTask(it.ID, "t1", waitingFor(WaitQuota))
	if t1.Phase != store.PhaseReview {
		t.Fatalf("expected PhaseReview, got %s", t1.Phase)
	}
	if workCalls.Load() != 1 {
		t.Fatalf("expected 1 work call, got %d", workCalls.Load())
	}

	r.gw.clearHealth("fake")
	r.eng.AgentHealthChanged(context.Background(), "fake")
	r.waitState(it.ID, store.StateCompleted, 15*time.Second)

	if workCalls.Load() != 1 {
		t.Fatalf("work must not be redone after reviewer quota wait: got %d work calls", workCalls.Load())
	}
	if reviewCalls.Load() != 2 {
		t.Fatalf("expected 2 review calls, got %d", reviewCalls.Load())
	}
	if revTopic1 == "" || revTopic1 != revTopic2 {
		t.Fatalf("expected review to resume in same topic: %q vs %q", revTopic1, revTopic2)
	}
}

// Restarting while waiting on quota preserves wait state and dispatches once after recovery.
func TestRestartWhileWaitingOnQuotaResumesOnceAfterRecovery(t *testing.T) {
	r := newRig(t)
	var calls atomic.Int32
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		if calls.Add(1) == 1 {
			r.gw.setHealth(quotaHealth("fake", time.Now().Add(time.Hour).UnixMilli()))
			return "", &turnErr{reason: "limit", msg: "quota exhausted"}
		}
		return committer(topic, cwd, prompt)
	}

	it := r.begin(func(*store.Config) {}, TaskInput{Title: "restart wait"})
	r.waitTask(it.ID, "t1", waitingFor(WaitQuota))

	r.restart()
	time.Sleep(150 * time.Millisecond)
	if calls.Load() != 1 {
		t.Fatalf("must not dispatch while still unavailable after restart: calls=%d", calls.Load())
	}

	r.gw.clearHealth("fake")
	r.eng.AgentHealthChanged(context.Background(), "fake")
	r.waitState(it.ID, store.StateCompleted, 15*time.Second)
	if calls.Load() != 2 {
		t.Fatalf("expected exactly 2 calls total, got %d", calls.Load())
	}
}

// Manually paused iteration must NOT auto-resume work when quota recovers.
func TestManualPauseWhileWaitingDoesNotAutoResumeOnQuotaRecovery(t *testing.T) {
	r := newRig(t)
	var calls atomic.Int32
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		if calls.Add(1) == 1 {
			r.gw.setHealth(quotaHealth("fake", time.Now().Add(200*time.Millisecond).UnixMilli()))
			return "", &turnErr{reason: "limit", msg: "quota exhausted"}
		}
		return committer(topic, cwd, prompt)
	}

	it := r.begin(func(*store.Config) {}, TaskInput{Title: "paused quota"})
	r.waitTask(it.ID, "t1", waitingFor(WaitQuota))

	if _, err := r.eng.Pause(context.Background(), person, PauseInput{IterationInput: IterationInput{Iteration: it.ID}}); err != nil {
		t.Fatal(err)
	}
	r.waitState(it.ID, store.StatePaused, 5*time.Second)

	// Quota recovers and event fires while paused
	r.gw.clearHealth("fake")
	r.eng.AgentHealthChanged(context.Background(), "fake")
	time.Sleep(400 * time.Millisecond)

	if calls.Load() != 1 {
		t.Fatalf("paused iteration must not start work on quota recovery: calls=%d", calls.Load())
	}
	cur, _ := r.st.Iteration(context.Background(), it.ID)
	if cur.State != store.StatePaused {
		t.Fatalf("expected StatePaused, got %s", cur.State)
	}

	// Only after explicit Resume does work continue
	if _, err := r.eng.Resume(context.Background(), person, IterationInput{Iteration: it.ID}); err != nil {
		t.Fatal(err)
	}
	r.waitState(it.ID, store.StateCompleted, 15*time.Second)
	if calls.Load() != 2 {
		t.Fatalf("expected 2 calls after resume, got %d", calls.Load())
	}
}

// Manager hitting quota waits with manager_quota + WaitUntil and auto-resumes on recovery.
func TestManagerQuotaWaitsAndResumesWithoutLosingWake(t *testing.T) {
	r := newRig(t)
	var mgrCalls atomic.Int32
	resetAt := time.Now().Add(time.Hour).UnixMilli()
	var iid atomic.Value

	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		ag := r.gw.agentOf(topic)
		if ag == "fake" {
			if mgrCalls.Add(1) == 1 {
				r.gw.setHealth(quotaHealth("fake", resetAt))
				return "", &turnErr{reason: "limit", msg: "manager quota exhausted"}
			}
			// On recovery, add a task on start wake; on done wake, finish.
			if strings.Contains(prompt, "just started") || strings.Contains(prompt, "started") {
				id, _ := iid.Load().(string)
				_, _ = r.eng.AddTasks(context.Background(), Actor{Kind: ActorAgent, ID: topic, Agent: "fake"}, AddInput{
					Iteration: id,
					Tasks: []TaskInput{{Title: "from-manager"}},
				})
			}
			return "manager done", nil
		}
		return committer(topic, cwd, prompt)
	}

	it := r.begin(func(c *store.Config) {
		c.Workers = []store.Candidate{{Agent: "other"}}
		c.Manager = &store.Manager{
			Candidate: store.Candidate{Agent: "fake"},
		}
	})
	iid.Store(it.ID)

	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		cur, err := r.st.Iteration(context.Background(), it.ID)
		if err == nil && cur.StateReason != nil && cur.StateReason.Code == "manager_quota" && cur.WakeAt == resetAt {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}

	rawView, err := r.eng.View(context.Background(), person, ViewInput{Iteration: it.ID})
	if err != nil {
		t.Fatal(err)
	}
	view := rawView.(Board)
	if view.Iteration.WaitUntil != resetAt {
		t.Fatalf("expected iteration WaitUntil=%d, got %d", resetAt, view.Iteration.WaitUntil)
	}

	r.gw.clearHealth("fake")
	r.eng.AgentHealthChanged(context.Background(), "fake")
	r.waitState(it.ID, store.StateCompleted, 15*time.Second)
	if mgrCalls.Load() < 2 {
		t.Fatalf("expected manager to resume, calls=%d", mgrCalls.Load())
	}
}

// Genuine failures (non-limit, agent still healthy) still follow existing run_failed + decisions rules.
func TestGenuineFailureStillFailsNormally(t *testing.T) {
	r := newRig(t)
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		return "", errors.New("boom: syntax error")
	}

	it := r.begin(func(*store.Config) {}, TaskInput{Title: "genuine fail"})
	t1 := r.waitTask(it.ID, "t1", waitingFor(WaitRunFailed))
	if t1.WaitReason != WaitRunFailed {
		t.Fatalf("expected WaitRunFailed, got %s", t1.WaitReason)
	}
	dec, _ := r.eng.Decisions(context.Background(), person, it.ID)
	if items := dec["items"].([]Decision); len(items) != 1 {
		t.Fatalf("expected 1 decision for genuine failure, got %d", len(items))
	}
}
