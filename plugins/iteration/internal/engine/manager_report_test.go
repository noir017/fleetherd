package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func mainReports(gw *fakeGateway, mainTopicID string) []sdk.SendTopicMessageParams {
	gw.mu.Lock()
	defer gw.mu.Unlock()
	var out []sdk.SendTopicMessageParams
	for _, c := range gw.sendCalls {
		if c.TopicID == mainTopicID && c.InboundID == "" && c.Text != "" {
			out = append(out, c)
		}
	}
	return out
}

func TestManagerReportAllWakeReasons(t *testing.T) {
	r := newRig(t)
	r.minute = 25 * time.Millisecond
	r.restart()
	ctx := context.Background()

	var mu sync.Mutex
	var mainGot []string
	var mgrWakes []string
	var stuckTriggered atomic.Bool
	var intervalTriggered atomic.Bool
	var retroTriggered atomic.Bool

	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		tp := r.gw.topic(topic)
		if tp.role == sdk.ManagedTopicRolePrimary {
			mu.Lock()
			mainGot = append(mainGot, prompt)
			mu.Unlock()
			return "Relayed to user.", nil
		}
		if strings.Contains(tp.key, ":manager:") {
			switch {
			case strings.Contains(prompt, "It has just started."):
				mu.Lock()
				mgrWakes = append(mgrWakes, WakeStart)
				mu.Unlock()
				return "START_REPORT_BODY: kickoff complete.", nil
			case strings.Contains(prompt, "One or more tasks are stuck"):
				mu.Lock()
				mgrWakes = append(mgrWakes, WakeStuck)
				mu.Unlock()
				stuckTriggered.Store(true)
				return "STUCK_REPORT_BODY: task hit failure.", nil
			case strings.Contains(prompt, "Every task on its list is done."):
				mu.Lock()
				mgrWakes = append(mgrWakes, WakeDone)
				mu.Unlock()
				return "DONE_REPORT_BODY: all tasks done, ready to release?", nil
			case strings.Contains(prompt, "Stage retrospective is due"):
				mu.Lock()
				mgrWakes = append(mgrWakes, WakeRetroTasks)
				mu.Unlock()
				retroTriggered.Store(true)
				return "RETRO_REPORT_BODY: 1 task done retrospective.", nil
			case strings.Contains(prompt, "this is one of those times"):
				mu.Lock()
				mgrWakes = append(mgrWakes, WakeInterval)
				mu.Unlock()
				intervalTriggered.Store(true)
				return "INTERVAL_REPORT_BODY: periodic check ok.", nil
			default:
				return "OTHER_REPORT_BODY", nil
			}
		}
		// Task worker: fail task t1 once to trigger WakeStuck, then succeed after retry.
		if strings.Contains(prompt, "flaky task") && !stuckTriggered.Load() {
			return "", errors.New("boom")
		}
		if strings.Contains(prompt, "slow task") {
			// Wait briefly so interval wake can fire while task is running.
			time.Sleep(80 * time.Millisecond)
		}
		return committer(topic, cwd, prompt)
	}

	p := r.withManager(r.plan("all-wakes", "flaky task", "slow task"), 2)
	p.Config.Manager.ReviewEveryTasks = 1
	p.Config.Concurrency = 1
	it, err := r.eng.Begin(ctx, p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}

	// Wait for stuck wake to happen, then retry t1 so it completes (triggering retro_tasks), then t2 runs (interval), then done.
	waitFor(t, func() bool { return stuckTriggered.Load() })
	waitFor(t, func() bool {
		cur, _ := r.st.Iteration(ctx, it.ID)
		if cur.MainTopicID == "" {
			return false
		}
		mu.Lock()
		defer mu.Unlock()
		for _, m := range mainGot {
			if strings.Contains(m, "STUCK_REPORT_BODY") {
				return true
			}
		}
		return false
	})
	if _, err := r.eng.Retry(ctx, person, DecideInput{Iteration: it.ID, Task: "t1", RequestID: "retry-t1"}); err != nil {
		t.Fatal(err)
	}

	done := r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	if done.MainTopicID == "" {
		t.Fatal("expected MainTopicID")
	}

	// Wait for all manager runs' reports to be delivered to main topic.
	runs, err := r.st.IterationRuns(ctx, it.ID)
	if err != nil {
		t.Fatal(err)
	}
	var mgrRuns []store.Run
	for _, run := range runs {
		if run.Role == store.RoleManager && run.State == store.RunCollected {
			mgrRuns = append(mgrRuns, run)
		}
	}
	waitFor(t, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(mainGot) >= len(mgrRuns)
	})

	mu.Lock()
	got := append([]string(nil), mainGot...)
	wakesSeen := append([]string(nil), mgrWakes...)
	mu.Unlock()

	if len(got) != len(mgrRuns) {
		t.Fatalf("main chat received %d reports for %d collected manager runs (wakes=%v)", len(got), len(mgrRuns), wakesSeen)
	}
	// Verify every expected wake reason was covered and its full report text, reason, and session ID reached main chat.
	for _, want := range []struct {
		body   string
		reason string
	}{
		{"START_REPORT_BODY: kickoff complete.", "start"},
		{"STUCK_REPORT_BODY: task hit failure.", "stuck"},
		{"DONE_REPORT_BODY: all tasks done, ready to release?", "done"},
	} {
		found := false
		for _, msg := range got {
			if strings.Contains(msg, want.body) {
				found = true
				if !strings.Contains(strings.ToLower(msg), want.reason) {
					t.Errorf("report missing wake reason %q:\n%s", want.reason, msg)
				}
				if !strings.Contains(msg, "session:") {
					t.Errorf("report missing session reference:\n%s", msg)
				}
			}
		}
		if !found {
			t.Errorf("main chat did not receive report containing %q; got=%v", want.body, got)
		}
	}
	if !retroTriggered.Load() {
		t.Errorf("expected retro_tasks wake to trigger")
	} else {
		found := false
		for _, msg := range got {
			if strings.Contains(msg, "RETRO_REPORT_BODY: 1 task done retrospective.") && strings.Contains(strings.ToLower(msg), "retro") {
				found = true
			}
		}
		if !found {
			t.Errorf("main chat did not receive retro_tasks report; got=%v", got)
		}
	}
	if !intervalTriggered.Load() {
		t.Errorf("expected interval wake to trigger")
	} else {
		found := false
		for _, msg := range got {
			if strings.Contains(msg, "INTERVAL_REPORT_BODY: periodic check ok.") && strings.Contains(strings.ToLower(msg), "interval") {
				found = true
			}
		}
		if !found {
			t.Errorf("main chat did not receive interval report; got=%v", got)
		}
	}

	// Main chat replies must NOT trigger another background manager wake.
	time.Sleep(150 * time.Millisecond)
	runsAfter, _ := r.st.IterationRuns(ctx, it.ID)
	mgrAfter := 0
	for _, run := range runsAfter {
		if run.Role == store.RoleManager {
			mgrAfter++
		}
	}
	if mgrAfter != len(mgrRuns) {
		t.Fatalf("main chat replies caused extra manager wake: before=%d after=%d", len(mgrRuns), mgrAfter)
	}
}

func TestManagerReportSkipsEmptyFailedAndNoMainTopic(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()

	var startFailed atomic.Bool
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		tp := r.gw.topic(topic)
		if tp.role == sdk.ManagedTopicRolePrimary {
			return "relayed", nil
		}
		if strings.Contains(tp.key, ":manager:") {
			if strings.Contains(prompt, "It has just started.") && !startFailed.Swap(true) {
				return "", errors.New("manager crashed")
			}
			// Empty/whitespace reply on done wake.
			return "   \n\t  ", nil
		}
		return committer(topic, cwd, prompt)
	}

	p := r.withManager(r.plan("skip-empty", "task one"), 0)
	it, err := r.eng.Begin(ctx, p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	done := r.waitState(it.ID, store.StateCompleted, 15*time.Second)
	time.Sleep(150 * time.Millisecond)

	if reps := mainReports(r.gw, done.MainTopicID); len(reps) != 0 {
		t.Fatalf("expected 0 reports for failed/empty manager replies, got %d: %+v", len(reps), reps)
	}

	// Managerless iteration: no main topic, no reports.
	p2 := r.plan("no-mgr", "task two")
	it2, err := r.eng.Begin(ctx, p2, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	done2 := r.waitState(it2.ID, store.StateCompleted, 15*time.Second)
	if done2.MainTopicID != "" {
		t.Fatalf("managerless iteration got MainTopicID=%q", done2.MainTopicID)
	}
}

func TestManagerReportExactlyOnceAcrossRestartAndRetry(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()

	var failFirst atomic.Bool
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		tp := r.gw.topic(topic)
		if tp.role == sdk.ManagedTopicRolePrimary {
			return "told user", nil
		}
		if strings.Contains(tp.key, ":manager:") {
			return "REPORT_EXACTLY_ONCE", nil
		}
		return committer(topic, cwd, prompt)
	}

	var mainTopicID string
	var mu sync.Mutex
	r.gw.sendHook = func(p sdk.SendTopicMessageParams) error {
		mu.Lock()
		mt := mainTopicID
		mu.Unlock()
		if mt != "" && p.TopicID == mt && p.InboundID == "" {
			if !failFirst.Swap(true) {
				return errConnClosed
			}
		}
		return nil
	}

	p := r.withManager(r.plan("retry-once", "task one"), 0)
	it, err := r.eng.Begin(ctx, p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		cur, _ := r.st.Iteration(ctx, it.ID)
		if cur.MainTopicID != "" {
			mu.Lock()
			mainTopicID = cur.MainTopicID
			mu.Unlock()
			return true
		}
		return false
	})

	done := r.waitState(it.ID, store.StateCompleted, 15*time.Second)
	// Wait until both start and done reports land despite transient error on first send.
	waitFor(t, func() bool {
		tp := r.gw.topic(done.MainTopicID)
		r.gw.mu.Lock()
		defer r.gw.mu.Unlock()
		return len(tp.turns) == 2 && !tp.busy
	})

	// Insert a pre-upgrade already-collected manager run directly into runs without an action row,
	// then restart the plugin: it must NOT be sent, and existing reports must NOT be duplicated.
	if err := r.st.Tx(ctx, func(tx *store.Tx) error {
		return tx.InsertRun(ctx, store.Run{
			ID:        it.ID + ".m99",
			IID:       it.ID,
			Role:      store.RoleManager,
			Agent:     "boss",
			TopicKey:  managerRunTopicKey(it.ID, it.ID+".m99"),
			TopicID:   "tp-old-mgr",
			State:     store.RunCollected,
			StartedAt: 1000,
			SentAt:    1001,
			EndedAt:   1002,
			Input:     store.RunInput{Purpose: store.RoleManager, Wake: WakeInterval},
		})
	}); err != nil {
		t.Fatal(err)
	}

	r.restart()
	time.Sleep(250 * time.Millisecond)

	tp := r.gw.topic(done.MainTopicID)
	r.gw.mu.Lock()
	turnsAfterRestart := len(tp.turns)
	r.gw.mu.Unlock()
	if turnsAfterRestart != 2 {
		t.Fatalf("after restart main topic has %d turns, want 2 (no duplicate, no pre-upgrade backfill)", turnsAfterRestart)
	}
}

func TestManagerReportBusyQueueCompletedPausedAndFailureIsolation(t *testing.T) {
	t.Run("busy main chat queues report without interrupting", func(t *testing.T) {
		r := newRig(t)
		ctx := context.Background()

		userTurnEntered := make(chan struct{})
		releaseUserTurn := make(chan struct{})
		var mu sync.Mutex
		var order []string

		r.gw.agent = func(topic, cwd, prompt string) (string, error) {
			tp := r.gw.topic(topic)
			if tp.role == sdk.ManagedTopicRolePrimary {
				mu.Lock()
				order = append(order, "start:"+prompt[:min(len(prompt), 12)])
				mu.Unlock()
				if prompt == "user question" {
					close(userTurnEntered)
					<-releaseUserTurn
				}
				mu.Lock()
				order = append(order, "end:"+prompt[:min(len(prompt), 12)])
				mu.Unlock()
				return "ok", nil
			}
			if strings.Contains(tp.key, ":manager:") {
				// Wait until user turn is running in main chat before finishing manager run.
				<-userTurnEntered
				return "BUSY_QUEUE_REPORT", nil
			}
			return committer(topic, cwd, prompt)
		}

		p := r.withManager(r.plan("busy-q", "task one"), 0)
		it, err := r.eng.Begin(ctx, p, Approval{ViewToken: "approval-token-0123456789"})
		if err != nil {
			t.Fatal(err)
		}
		var mainTopicID string
		waitFor(t, func() bool {
			cur, _ := r.st.Iteration(ctx, it.ID)
			if cur.MainTopicID != "" {
				mainTopicID = cur.MainTopicID
				return true
			}
			return false
		})
		inb := r.gw.pushInbound(mainTopicID, "alice", "user question")
		if err := r.eng.TopicInbound(ctx, "evt-u1", inb); err != nil {
			t.Fatal(err)
		}
		<-userTurnEntered

		// Wait until report send call is queued while user turn is still running.
		waitFor(t, func() bool {
			for _, c := range mainReports(r.gw, mainTopicID) {
				if strings.Contains(c.Text, "BUSY_QUEUE_REPORT") {
					return c.Queue
				}
			}
			return false
		})

		// Verify user turn was NOT interrupted; report has not started yet.
		mu.Lock()
		beforeRelease := append([]string(nil), order...)
		mu.Unlock()
		if len(beforeRelease) != 1 || beforeRelease[0] != "start:user questio" {
			t.Fatalf("expected report queued behind running user turn, got order=%v", beforeRelease)
		}

		close(releaseUserTurn)
		waitFor(t, func() bool {
			tp := r.gw.topic(mainTopicID)
			r.gw.mu.Lock()
			defer r.gw.mu.Unlock()
			return len(tp.turns) >= 2 && !tp.busy
		})
	})

	t.Run("paused iteration still delivers report and send failure does not block tasks", func(t *testing.T) {
		r := newRig(t)
		ctx := context.Background()

		var blockMain atomic.Bool
		blockMain.Store(true)
		var mainTopicID string
		var mu sync.Mutex

		r.gw.agent = func(topic, cwd, prompt string) (string, error) {
			tp := r.gw.topic(topic)
			if tp.role == sdk.ManagedTopicRolePrimary {
				return "ok", nil
			}
			if strings.Contains(tp.key, ":manager:") {
				return "REPORT_UNDER_FAILURE", nil
			}
			return committer(topic, cwd, prompt)
		}
		r.gw.sendHook = func(p sdk.SendTopicMessageParams) error {
			mu.Lock()
			mt := mainTopicID
			mu.Unlock()
			if mt != "" && p.TopicID == mt && p.InboundID == "" && blockMain.Load() {
				return sdk.NewRPCError(sdk.ErrCodePermissionDenied, "topic is paused", json.RawMessage(`{"reason":"control_blocked"}`))
			}
			return nil
		}

		p := r.withManager(r.plan("fail-iso", "task one"), 0)
		it, err := r.eng.Begin(ctx, p, Approval{ViewToken: "approval-token-0123456789"})
		if err != nil {
			t.Fatal(err)
		}
		waitFor(t, func() bool {
			cur, _ := r.st.Iteration(ctx, it.ID)
			if cur.MainTopicID != "" {
				mu.Lock()
				mainTopicID = cur.MainTopicID
				mu.Unlock()
				return true
			}
			return false
		})

		// Despite permanent failure sending to main chat, the task and iteration still complete.
		r.waitState(it.ID, store.StateCompleted, 15*time.Second)

		// And history records the failure.
		waitFor(t, func() bool {
			hist, _ := r.st.History(ctx, it.ID, 0, 200)
			for _, h := range hist {
				if h.Kind == "manager_report_failed" {
					return true
				}
			}
			return false
		})

		// Now test paused iteration delivering a pending report.
		r2 := newRig(t)
		r2.gw.agent = func(topic, cwd, prompt string) (string, error) {
			tp := r2.gw.topic(topic)
			if tp.role == sdk.ManagedTopicRolePrimary {
				return "ok", nil
			}
			if strings.Contains(tp.key, ":manager:") {
				return "PAUSED_ITER_REPORT", nil
			}
			return committer(topic, cwd, prompt)
		}
		p2 := r2.withManager(r2.plan("paused-deliv", "task one"), 0)
		it2, err := r2.eng.Begin(ctx, p2, Approval{ViewToken: "approval-token-0123456789"})
		if err != nil {
			t.Fatal(err)
		}
		var mt2 string
		waitFor(t, func() bool {
			cur, _ := r2.st.Iteration(ctx, it2.ID)
			if cur.MainTopicID != "" {
				mt2 = cur.MainTopicID
				return true
			}
			return false
		})
		if _, err := r2.eng.Pause(ctx, person, PauseInput{IterationInput: IterationInput{Iteration: it2.ID, RequestID: "pause-1"}}); err != nil {
			t.Fatal(err)
		}
		// Enqueue a pending report action directly while paused, wake, and verify it delivers.
		if err := r2.st.Tx(ctx, func(tx *store.Tx) error {
			return tx.PutAction(ctx, store.Action{
				ID:      "manager-report:" + it2.ID + ".m77",
				IID:     it2.ID,
				Kind:    "manager_report",
				State:   store.ActionReady,
				Request: mustJSON(map[string]any{"runId": it2.ID + ".m77", "topicId": "tp-bg-77", "reasons": []string{WakeInterval}, "text": "Background management session report (wake: interval; session: tp-bg-77; run: " + it2.ID + ".m77).\n\nPAUSED_ITER_REPORT", "agent": "boss"}),
			})
		}); err != nil {
			t.Fatal(err)
		}
		r2.eng.Wake(it2.ID)
		waitFor(t, func() bool {
			for _, c := range mainReports(r2.gw, mt2) {
				if strings.Contains(c.Text, "PAUSED_ITER_REPORT") {
					return true
				}
			}
			return false
		})
	})
}

func TestManagerReportFollowsIdleResetRule(t *testing.T) {
	r, clk, it, mainTopicID := setupIdleResetRig(t, 10)
	ctx := context.Background()

	// Seed one message in main chat so MainLastActiveAt is set before testing idle reset.
	inb0 := r.gw.pushInbound(mainTopicID, "alice", "seed-before-idle")
	if err := r.eng.TopicInbound(ctx, "evt-seed", inb0); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		tp := r.gw.topic(mainTopicID)
		r.gw.mu.Lock()
		defer r.gw.mu.Unlock()
		return len(tp.turns) >= 1 && !tp.busy
	})

	r.gw.mu.Lock()
	resetsBefore := len(r.gw.resets)
	r.gw.mu.Unlock()

	// Advance past 10m idle threshold, then deliver a manager report -> MUST reset once before sending.
	clk.Advance(15 * time.Minute)
	runID := fmt.Sprintf("%s.m88", it.ID)
	if err := r.st.Tx(ctx, func(tx *store.Tx) error {
		return tx.PutAction(ctx, store.Action{
			ID:      "manager-report:" + runID,
			IID:     it.ID,
			Kind:    "manager_report",
			State:   store.ActionReady,
			Request: mustJSON(map[string]any{"runId": runID, "topicId": "tp-bg-88", "reasons": []string{WakeDone}, "text": "Background management session report (wake: done; session: tp-bg-88; run: " + runID + ").\n\nIDLE_RESET_REPORT", "agent": "boss"}),
		})
	}); err != nil {
		t.Fatal(err)
	}
	r.eng.Wake(it.ID)

	waitFor(t, func() bool {
		for _, c := range mainReports(r.gw, mainTopicID) {
			if strings.Contains(c.Text, "IDLE_RESET_REPORT") {
				return true
			}
		}
		return false
	})

	r.gw.mu.Lock()
	resetsAfter := len(r.gw.resets)
	r.gw.mu.Unlock()
	if resetsAfter != resetsBefore+1 {
		t.Fatalf("expected manager report after idle to trigger 1 reset, got before=%d after=%d", resetsBefore, resetsAfter)
	}
}
