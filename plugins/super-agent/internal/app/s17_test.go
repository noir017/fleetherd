package app

import (
	"context"
	"strings"
	"testing"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"
)

func waitForCondition(t *testing.T, timeout time.Duration, desc string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for: %s", desc)
}

func TestS17PrimaryClaimFailsFirstTimeAutoRecovers(t *testing.T) {
	g := newFakeGateway(t)
	g.ensureFailLeft = 2
	g.onNewApp = func(a *App) {
		a.primaryRetryBase = 20 * time.Millisecond
	}

	a, cleanup := g.startApp(t.TempDir(), nil, nil)
	defer cleanup()
	a.waitReady(context.Background())

	// Initial attempt failed during startup, so primary is not ready yet.
	// Without any settings.changed trigger, background retry must self-recover.
	waitForCondition(t, 3*time.Second, "primary topic auto-recovered", func() bool {
		return a.primaryTopicID() == "web:main/primary"
	})

	g.mu.Lock()
	calls := append([]sdk.EnsureTopicParams(nil), g.ensureCalls...)
	g.mu.Unlock()
	if len(calls) < 3 {
		t.Fatalf("expected at least 3 ensure calls (2 failures + 1 success), got %d", len(calls))
	}
	seenOp := make(map[string]bool, len(calls))
	for _, c := range calls {
		if seenOp[c.OperationID] {
			t.Fatalf("duplicate ensure OperationID reused across attempts: %q", c.OperationID)
		}
		seenOp[c.OperationID] = true
	}
}

func TestS17UndeliveredNotificationPersistsDeliversOnceAndDoesNotRepeatOnRestart(t *testing.T) {
	dataDir := t.TempDir()
	g1 := newFakeGateway(t)
	g1.ensureFailLeft = 1000
	g1.onNewApp = func(a *App) {
		a.primaryRetryBase = 30 * time.Millisecond
	}

	a1, cleanup1 := g1.startApp(dataDir, nil, nil)
	a1.waitReady(context.Background())

	if a1.primaryTopicID() != "" {
		cleanup1()
		t.Fatalf("expected empty primaryTopicID while ensure fails, got %q", a1.primaryTopicID())
	}

	// 1. duty.notify while primary is unavailable must report delivered=false, receipt != posted, and NOT merge.
	r1 := g1.callAction("duty.notify", map[string]any{
		"tier":     "important",
		"alertKey": "ci-broken",
		"summary":  "CI pipeline failed",
		"nowMs":    10_000,
	})
	if r1["delivered"] != false || r1["queued"] != true || r1["merged"] != false {
		cleanup1()
		t.Fatalf("expected delivered=false queued=true merged=false, got %+v", r1)
	}
	if r1["reason"] != "primary_topic_unavailable" {
		cleanup1()
		t.Fatalf("expected reason=primary_topic_unavailable, got %+v", r1["reason"])
	}
	rcpt1, _ := r1["receipt"].(map[string]any)
	if rcpt1["status"] == "posted" || rcpt1["status"] == "" {
		cleanup1()
		t.Fatalf("undelivered receipt must not have status=posted, got %+v", rcpt1)
	}

	// Second notify with same alertKey while still undelivered must NOT enter alert merge.
	r2 := g1.callAction("duty.notify", map[string]any{
		"tier":     "important",
		"alertKey": "ci-broken",
		"summary":  "CI pipeline failed",
		"nowMs":    15_000,
	})
	if r2["delivered"] != false || r2["merged"] != false {
		cleanup1()
		t.Fatalf("undelivered notification must not merge, got %+v", r2)
	}

	st1, _ := a1.requireStore()
	if _, ok, _ := st1.GetAlertState(context.Background(), "ci-broken"); ok {
		cleanup1()
		t.Fatal("undelivered notification must not be recorded in alert_state")
	}

	// Quota exhaustion notification also goes through emitTieredNotification and persists until primary recovers.
	a1.handleQuotaExhausted(context.Background(), st1, sdk.TopicTurnRecord{
		TopicID:       "web:main/topic-q",
		TurnID:        "turn-q1",
		AgentID:       "worker",
		Status:        sdk.TopicTurnStatusFailed,
		FailureReason: "rate_limit",
		Error:         "HTTP 429 quota exceeded",
	})

	g1.mu.Lock()
	if len(g1.deliveries) != 0 {
		g1.mu.Unlock()
		cleanup1()
		t.Fatalf("expected 0 deliveries while primary unavailable, got %d", len(g1.deliveries))
	}
	// Allow primary topic claim to succeed on next retry.
	g1.ensureFailLeft = 0
	g1.mu.Unlock()

	waitForCondition(t, 3*time.Second, "primary recovers and flushes 2 pending notifications", func() bool {
		g1.mu.Lock()
		delivered := len(g1.deliveries)
		g1.mu.Unlock()
		if a1.primaryTopicID() != "web:main/primary" || delivered != 2 {
			return false
		}
		rem, err := st1.ListPendingNotifications(context.Background(), 20)
		return err == nil && len(rem) == 0
	})
	cleanup1()

	// 2. Restart on the same dataDir: already-delivered notifications must NOT repeat.
	g2 := newFakeGateway(t)
	a2, cleanup2 := g2.startApp(dataDir, nil, nil)
	defer cleanup2()
	a2.waitReady(context.Background())

	time.Sleep(80 * time.Millisecond)
	g2.mu.Lock()
	dupCount := len(g2.deliveries)
	g2.mu.Unlock()
	if dupCount != 0 {
		t.Fatalf("expected 0 repeated deliveries after restart, got %d", dupCount)
	}
}

func TestS17DutyEventWaitsForPrimaryThenOpensUnderPrimary(t *testing.T) {
	g := newFakeGateway(t)
	g.ensureFailLeft = 1000
	g.onNewApp = func(a *App) {
		a.primaryRetryBase = 30 * time.Millisecond
	}

	a, cleanup := g.startApp(t.TempDir(), nil, nil)
	defer cleanup()
	a.waitReady(context.Background())

	// Inject a turn failure while primary topic is unavailable.
	a.onDutyTopicTurnEnded(context.Background(), sdk.TopicTurnRecord{
		TopicID:       "web:main/worker-1",
		TurnID:        "turn-f1",
		AgentID:       "worker",
		Status:        sdk.TopicTurnStatusFailed,
		FailureReason: "error",
		Error:         "boom",
	})

	g.mu.Lock()
	opensBefore := len(g.openCalls)
	sendsBefore := len(g.dutySends)
	g.mu.Unlock()
	if opensBefore != 0 || sendsBefore != 0 {
		t.Fatalf("must not open or wake duty session before primary recovers; opens=%d sends=%d", opensBefore, sendsBefore)
	}

	st, _ := a.requireStore()
	pending, _, _, _ := st.CountDutyEvents(context.Background())
	if pending != 1 {
		t.Fatalf("expected 1 pending duty event preserved in queue, got %d", pending)
	}

	// Allow primary topic to recover.
	g.mu.Lock()
	g.ensureFailLeft = 0
	g.mu.Unlock()

	waitForCondition(t, 3*time.Second, "duty opens under primary and drains event", func() bool {
		g.mu.Lock()
		defer g.mu.Unlock()
		return len(g.openCalls) >= 1 && len(g.dutySends) >= 1
	})

	g.mu.Lock()
	openCall := g.openCalls[0]
	g.mu.Unlock()
	if !strings.HasPrefix(openCall.Key, DutyTopicKeyPrefix) {
		t.Fatalf("expected duty key %q…, got %q", DutyTopicKeyPrefix, openCall.Key)
	}
	if !strings.HasPrefix(openCall.Title, DutyTopicTitle+" ") {
		t.Fatalf("expected duty title %q and the time, got %q", DutyTopicTitle, openCall.Title)
	}
	if openCall.ParentTopicID != "web:main/primary" {
		t.Fatalf("expected duty parentTopicId=web:main/primary, got %q", openCall.ParentTopicID)
	}
}

func TestS17PendingNotificationSurvivesRestartBeforeRecovery(t *testing.T) {
	dataDir := t.TempDir()

	// Instance 1: primary never recovers; notification is queued in SQLite and process exits.
	g1 := newFakeGateway(t)
	g1.ensureFailLeft = 1000
	g1.onNewApp = func(a *App) {
		a.primaryRetryBase = time.Hour
	}
	a1, cleanup1 := g1.startApp(dataDir, nil, nil)
	a1.waitReady(context.Background())
	r1 := g1.callAction("duty.notify", map[string]any{
		"tier":     "urgent",
		"alertKey": "disk-full",
		"summary":  "Disk usage 99%",
		"nowMs":    20_000,
	})
	if r1["delivered"] != false || r1["queued"] != true {
		cleanup1()
		t.Fatalf("expected queued undelivered notification, got %+v", r1)
	}
	cleanup1()

	// Instance 2: primary recovers on startup -> queued notification is delivered once.
	g2 := newFakeGateway(t)
	a2, cleanup2 := g2.startApp(dataDir, nil, nil)
	a2.waitReady(context.Background())
	waitForCondition(t, 2*time.Second, "persisted notification delivered after restart", func() bool {
		g2.mu.Lock()
		defer g2.mu.Unlock()
		return len(g2.deliveries) == 1
	})
	cleanup2()

	// Instance 3: another restart must not repeat the delivered notification.
	g3 := newFakeGateway(t)
	a3, cleanup3 := g3.startApp(dataDir, nil, nil)
	defer cleanup3()
	a3.waitReady(context.Background())
	time.Sleep(60 * time.Millisecond)
	g3.mu.Lock()
	count := len(g3.deliveries)
	g3.mu.Unlock()
	if count != 0 {
		t.Fatalf("expected 0 deliveries on subsequent restart, got %d", count)
	}
}
