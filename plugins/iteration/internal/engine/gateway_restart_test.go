package engine

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func errGatewayRestarting() error {
	return sdk.NewRPCError(
		sdk.ErrCodeInternalError,
		"the gateway is waiting to restart",
		json.RawMessage(`{"reason":"gateway_restarting"}`),
	)
}

func assertNoHistoryKinds(t *testing.T, st *store.Store, iid string, forbidden ...string) {
	t.Helper()
	bad := map[string]bool{}
	for _, k := range forbidden {
		bad[k] = true
	}
	hist, err := st.History(context.Background(), iid, 0, 500)
	if err != nil {
		t.Fatal(err)
	}
	for _, h := range hist {
		if bad[h.Kind] {
			t.Fatalf("unexpected history entry kind=%q task=%q detail=%s", h.Kind, h.Task, string(h.Detail))
		}
	}
}

func TestGatewayRestartingWorkReviewAndFollowUp(t *testing.T) {
	r := newRig(t)
	r.restartRetry = 15 * time.Millisecond
	r.restart()

	var workOpenHits, workSendHits, reviewOpenHits, reviewSendHits, followUpSendHits atomic.Int32
	var reviewRound atomic.Int32

	r.gw.openHook = func(p sdk.OpenWorkSessionParams) error {
		if strings.Contains(p.Key, ":review:") {
			if reviewOpenHits.Add(1) <= 2 {
				return errGatewayRestarting()
			}
			return nil
		}
		if strings.Contains(p.Key, ":work") {
			if workOpenHits.Add(1) <= 2 {
				return errGatewayRestarting()
			}
		}
		return nil
	}
	r.gw.sendHook = func(p sdk.SendTopicMessageParams) error {
		tp := r.gw.topic(p.TopicID)
		if tp.id == "" {
			return nil
		}
		if strings.Contains(tp.key, ":review:") {
			if reviewSendHits.Add(1) <= 2 {
				return errGatewayRestarting()
			}
			return nil
		}
		if strings.Contains(tp.key, ":work") {
			if strings.Contains(p.Text, "Changes requested") || strings.Contains(p.Text, "please add detail") {
				if followUpSendHits.Add(1) <= 2 {
					return errGatewayRestarting()
				}
				return nil
			}
			if workSendHits.Add(1) <= 2 {
				return errGatewayRestarting()
			}
		}
		return nil
	}

	r.roles(
		func(topic, cwd, prompt string) (string, error) {
			name := "work-v1.txt"
			if strings.Contains(prompt, "please add detail") {
				name = "work-v2.txt"
			}
			return writes(name, name, "ok\n")(topic, cwd, name)
		},
		func(topic, cwd, prompt string) (string, error) {
			if reviewRound.Add(1) == 1 {
				r.toolVerdict(topic, "reject", "please add detail")
				return "requested changes", nil
			}
			r.toolVerdict(topic, "pass", "looks good")
			return "approved", nil
		},
	)

	it := r.begin(func(c *store.Config) {
		c.Workers = []store.Candidate{
			{Agent: "worker-a", Host: "local"},
			{Agent: "worker-b", Host: "local"},
		}
		c.Reviewers = []store.Candidate{
			{Agent: "rev-a", Host: "local"},
			{Agent: "rev-b", Host: "local"},
		}
		c.Verification = "all"
		c.Acceptance = "auto"
	}, titled("implement feature")...)

	task := r.waitTask(it.ID, "t1", func(tk store.Task) bool { return tk.Phase == store.PhaseDone })
	if task.WaitReason != "" {
		t.Fatalf("unexpected waitReason: %q", task.WaitReason)
	}
	if workOpenHits.Load() < 3 || workSendHits.Load() < 3 {
		t.Fatalf("expected work open/send restart collisions, got open=%d send=%d", workOpenHits.Load(), workSendHits.Load())
	}
	if reviewOpenHits.Load() < 3 || reviewSendHits.Load() < 3 {
		t.Fatalf("expected review open/send restart collisions, got open=%d send=%d", reviewOpenHits.Load(), reviewSendHits.Load())
	}
	if followUpSendHits.Load() < 3 {
		t.Fatalf("expected follow-up send restart collision, got %d", followUpSendHits.Load())
	}

	runs, err := r.st.TaskRuns(context.Background(), it.ID, "t1")
	if err != nil {
		t.Fatal(err)
	}
	for _, run := range runs {
		if run.Role == store.RoleWork && run.Agent != "worker-a" {
			t.Fatalf("work switched candidate on gateway_restarting: got %q, want worker-a", run.Agent)
		}
		if run.Role == store.RoleReview && run.Agent != "rev-a" {
			t.Fatalf("review switched candidate on gateway_restarting: got %q, want rev-a", run.Agent)
		}
		if got := r.engine().failuresOf("run:" + run.ID); got != 0 {
			t.Fatalf("run %s failures = %d, want 0", run.ID, got)
		}
	}
	assertNoHistoryKinds(t, r.st, it.ID, "run_failed", "manager_failed", "manager_report_failed")
}

func TestGatewayRestartingLandingDispatch(t *testing.T) {
	r := newRig(t)
	r.restartRetry = 15 * time.Millisecond
	r.restart()

	var mu sync.Mutex
	started := 0
	both := make(chan struct{})
	var landingSendHits atomic.Int32

	r.gw.sendHook = func(p sdk.SendTopicMessageParams) error {
		if strings.Contains(p.Text, "could not be merged") {
			if landingSendHits.Add(1) <= 2 {
				return errGatewayRestarting()
			}
		}
		return nil
	}

	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		if strings.Contains(prompt, "could not be merged") {
			cmd := exec.Command("git", "merge", "--no-commit", "--no-ff", "main")
			cmd.Dir = cwd
			_, _ = cmd.CombinedOutput()
			if err := os.WriteFile(filepath.Join(cwd, "shared.txt"), []byte("one\ntwo\n"), 0o644); err != nil {
				return "", err
			}
			for _, args := range [][]string{{"add", "shared.txt"}, {"-c", "user.name=agent", "-c", "user.email=agent@local", "commit", "-qm", "resolve conflict"}} {
				c := exec.Command("git", args...)
				c.Dir = cwd
				if out, err := c.CombinedOutput(); err != nil {
					return "", &os.PathError{Op: string(out), Path: cwd, Err: err}
				}
			}
			return "resolved conflict", nil
		}
		title := "one"
		if strings.HasPrefix(prompt, "two") {
			title = "two"
		}
		mu.Lock()
		started++
		if started == 2 {
			close(both)
		}
		mu.Unlock()
		<-both
		return writes(title, "shared.txt", title+"\n")(topic, cwd, prompt)
	}

	it := r.begin(func(c *store.Config) {
		plainSettings(c)
		c.Concurrency = 2
	}, titled("one", "two")...)

	for _, id := range []string{"t1", "t2"} {
		r.waitTask(it.ID, id, func(tk store.Task) bool { return tk.Phase == store.PhaseDone })
	}
	if landingSendHits.Load() < 3 {
		t.Fatalf("expected landing conflict dispatch to collide with gateway_restarting, got %d", landingSendHits.Load())
	}
	assertNoHistoryKinds(t, r.st, it.ID, "run_failed", "manager_failed", "manager_report_failed")
}

func TestGatewayRestartingManagerWakeReportAndInbound(t *testing.T) {
	r := newRig(t)
	r.minute = 25 * time.Millisecond
	r.restartRetry = 15 * time.Millisecond
	r.restart()
	ctx := context.Background()

	var ensureHits, mgrOpenHits, mgrSendHits, reportSendHits, inboundSendHits atomic.Int32
	var mainGotReport, mainGotInbound atomic.Bool

	r.gw.ensureHook = func(p sdk.EnsureTopicParams) error {
		if ensureHits.Add(1) <= 2 {
			return errGatewayRestarting()
		}
		return nil
	}
	r.gw.openHook = func(p sdk.OpenWorkSessionParams) error {
		if strings.Contains(p.Key, ":manager:") {
			if mgrOpenHits.Add(1) <= 2 {
				return errGatewayRestarting()
			}
		}
		return nil
	}
	r.gw.sendHook = func(p sdk.SendTopicMessageParams) error {
		tp := r.gw.topic(p.TopicID)
		if tp.id == "" {
			return nil
		}
		if strings.Contains(tp.key, ":manager:") {
			if mgrSendHits.Add(1) <= 2 {
				return errGatewayRestarting()
			}
			return nil
		}
		if tp.role == sdk.ManagedTopicRolePrimary {
			if p.InboundID != "" {
				if inboundSendHits.Add(1) <= 2 {
					return errGatewayRestarting()
				}
				return nil
			}
			if reportSendHits.Add(1) <= 2 {
				return errGatewayRestarting()
			}
		}
		return nil
	}

	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		tp := r.gw.topic(topic)
		if tp.role == sdk.ManagedTopicRolePrimary {
			if strings.Contains(prompt, "KICKOFF_OK") {
				mainGotReport.Store(true)
			}
			if strings.Contains(prompt, "hello from human") {
				mainGotInbound.Store(true)
			}
			return "acknowledged", nil
		}
		if strings.Contains(tp.key, ":manager:") {
			return "KICKOFF_OK: iteration started", nil
		}
		return committer(topic, cwd, prompt)
	}

	it := r.begin(func(c *store.Config) {
		plainSettings(c)
		c.Manager = &store.Manager{
			Candidate:    store.Candidate{Agent: "manager-a", Host: "local"},
			Instructions: "report start",
		}
	}, titled("task one")...)

	r.waitTask(it.ID, "t1", func(tk store.Task) bool { return tk.Phase == store.PhaseDone })

	// Wait for the kickoff manager report to arrive on the main topic.
	deadline := time.Now().Add(10 * time.Second)
	for !mainGotReport.Load() {
		if time.Now().After(deadline) {
			t.Fatalf("main topic never received manager report (ensure=%d mgrOpen=%d mgrSend=%d reportSend=%d)",
				ensureHits.Load(), mgrOpenHits.Load(), mgrSendHits.Load(), reportSendHits.Load())
		}
		time.Sleep(20 * time.Millisecond)
	}

	// Send a human follow-up inbound message to the main topic and verify it recovers after gateway_restarting.
	cur, err := r.st.Iteration(ctx, it.ID)
	if err != nil {
		t.Fatal(err)
	}
	inb := r.gw.pushInbound(cur.MainTopicID, "owner", "hello from human")
	if err := r.engine().TopicInbound(ctx, "evt-inb-1", inb); err != nil {
		t.Fatal(err)
	}
	deadline = time.Now().Add(10 * time.Second)
	for !mainGotInbound.Load() {
		if time.Now().After(deadline) {
			t.Fatalf("main topic never received inbound message after restart (inboundSend=%d)", inboundSendHits.Load())
		}
		time.Sleep(20 * time.Millisecond)
	}

	if ensureHits.Load() < 3 || mgrOpenHits.Load() < 3 || mgrSendHits.Load() < 3 || reportSendHits.Load() < 3 || inboundSendHits.Load() < 3 {
		t.Fatalf("expected all manager paths to hit gateway_restarting: ensure=%d mgrOpen=%d mgrSend=%d report=%d inbound=%d",
			ensureHits.Load(), mgrOpenHits.Load(), mgrSendHits.Load(), reportSendHits.Load(), inboundSendHits.Load())
	}
	assertNoHistoryKinds(t, r.st, it.ID, "run_failed", "manager_failed", "manager_report_failed")
}

func TestGatewayRestartingResumePausedRun(t *testing.T) {
	r := newRig(t)
	r.restartRetry = 15 * time.Millisecond
	r.restart()
	ctx := context.Background()

	inWork := make(chan struct{})
	var resumeSendHits atomic.Int32
	r.gw.holdTurn = make(chan struct{})

	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		if strings.Contains(prompt, "Continue") {
			return writes("resume-task", "resumed.txt", "done\n")(topic, cwd, "resume-task")
		}
		return "paused mid-way", nil
	}
	r.gw.sendHook = func(p sdk.SendTopicMessageParams) error {
		if strings.HasPrefix(p.OperationID, "resume-send:") {
			if resumeSendHits.Add(1) <= 2 {
				return errGatewayRestarting()
			}
			return nil
		}
		select {
		case <-inWork:
		default:
			close(inWork)
		}
		return nil
	}

	it := r.begin(func(c *store.Config) { plainSettings(c) }, titled("pausable task")...)
	<-inWork
	waitFor(t, func() bool {
		runs, _ := r.st.TaskRuns(ctx, it.ID, "t1")
		return len(runs) > 0 && runs[0].State == store.RunWorking
	})
	if _, err := r.engine().Pause(ctx, person, PauseInput{IterationInput: IterationInput{Iteration: it.ID}, Now: true}); err != nil {
		t.Fatal(err)
	}

	// Wait until the run is paused.
	deadline := time.Now().Add(10 * time.Second)
	for {
		runs, _ := r.st.TaskRuns(ctx, it.ID, "t1")
		if len(runs) > 0 && runs[0].State == store.RunPaused && runs[0].Result.TopicPaused {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("run never entered paused state")
		}
		time.Sleep(20 * time.Millisecond)
	}
	r.gw.mu.Lock()
	r.gw.holdTurn = nil
	r.gw.mu.Unlock()

	if _, err := r.engine().Resume(ctx, person, IterationInput{Iteration: it.ID}); err != nil {
		t.Fatal(err)
	}
	r.waitTask(it.ID, "t1", func(tk store.Task) bool { return tk.Phase == store.PhaseDone })
	if resumeSendHits.Load() < 3 {
		t.Fatalf("expected resumeRun SendTopicMessage to hit gateway_restarting, got %d", resumeSendHits.Load())
	}
	assertNoHistoryKinds(t, r.st, it.ID, "run_failed", "manager_failed", "manager_report_failed")
}

func TestGatewayRestartLostOpenResponseDoesNotDuplicateTopicOrSend(t *testing.T) {
	r := newRig(t)
	r.restartRetry = 15 * time.Millisecond
	r.restart()

	// First OpenWorkSession creates the topic on the gateway, then drops the connection before the reply arrives.
	r.gw.crash("open", 1)

	it := r.begin(func(c *store.Config) { plainSettings(c) }, titled("single open task")...)
	r.waitTask(it.ID, "t1", func(tk store.Task) bool { return tk.Phase == store.PhaseDone })

	r.gw.mu.Lock()
	opens := r.gw.opens
	sends := r.gw.sends
	r.gw.mu.Unlock()

	if opens != 1 {
		t.Fatalf("expected exactly 1 opened topic after lost open response, got %d", opens)
	}
	if sends != 1 {
		t.Fatalf("expected task to be sent exactly once, got %d", sends)
	}
	assertNoHistoryKinds(t, r.st, it.ID, "run_failed")
}

func TestGatewayPermanentErrorsStillFailImmediately(t *testing.T) {
	t.Run("INVALID_PARAMS", func(t *testing.T) {
		r := newRig(t)
		r.restartRetry = 15 * time.Millisecond
		r.restart()

		var openCalls atomic.Int32
		r.gw.openHook = func(p sdk.OpenWorkSessionParams) error {
			openCalls.Add(1)
			return sdk.NewRPCError(sdk.ErrCodeInvalidParams, "bad agentId", nil)
		}

		it := r.begin(func(c *store.Config) { plainSettings(c) }, titled("invalid params task")...)
		tk := r.waitTask(it.ID, "t1", waitingFor("run_failed"))
		if tk.WaitReason != "run_failed" {
			t.Fatalf("expected run_failed, got %q", tk.WaitReason)
		}
		if openCalls.Load() != 1 {
			t.Fatalf("expected INVALID_PARAMS to fail immediately without retry, got %d calls", openCalls.Load())
		}
	})

	t.Run("PERMISSION_DENIED", func(t *testing.T) {
		r := newRig(t)
		r.restartRetry = 15 * time.Millisecond
		r.restart()

		var sendCalls atomic.Int32
		r.gw.sendHook = func(p sdk.SendTopicMessageParams) error {
			sendCalls.Add(1)
			return sdk.NewRPCError(sdk.ErrCodePermissionDenied, "grant revoked", nil)
		}

		it := r.begin(func(c *store.Config) { plainSettings(c) }, titled("permission denied task")...)
		tk := r.waitTask(it.ID, "t1", waitingFor("run_failed"))
		if tk.WaitReason != "run_failed" {
			t.Fatalf("expected run_failed, got %q", tk.WaitReason)
		}
		if sendCalls.Load() != 1 {
			t.Fatalf("expected PERMISSION_DENIED to fail immediately without retry, got %d calls", sendCalls.Load())
		}
	})
}
