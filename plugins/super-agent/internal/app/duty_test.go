package app

import (
	"context"
	"encoding/json"
	"io"
	"path/filepath"
	"strings"
	"testing"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/super-agent/internal/config"
	"github.com/noir017/fleetherd/plugins/super-agent/internal/store"
)

func TestPatrolCronAndQuotaDetection(t *testing.T) {
	if got := patrolCronFromMinutes(1); got != "* * * * *" {
		t.Fatalf("1m cron = %q", got)
	}
	if got := patrolCronFromMinutes(30); got != "*/30 * * * *" {
		t.Fatalf("30m cron = %q", got)
	}
	if got := patrolCronFromMinutes(120); got != "0 */2 * * *" {
		t.Fatalf("120m cron = %q", got)
	}
	if !isQuotaExhausted("rate_limit", "") {
		t.Fatal("expected rate_limit to be quota exhausted")
	}
	if !isQuotaExhausted("", "HTTP 429 Too Many Requests: quota exceeded") {
		t.Fatal("expected 429 error to be quota exhausted")
	}
	if isQuotaExhausted("timeout", "context deadline exceeded") {
		t.Fatal("timeout should not be classified as quota exhausted")
	}
}

func TestDutyNotifyTiersAndMerging(t *testing.T) {
	ctx := context.Background()
	g := newFakeGateway(t)
	a, cleanup := g.startApp(t.TempDir(), nil, nil)
	defer cleanup()
	a.waitReady(ctx)
	st, err := a.requireStore()
	if err != nil {
		t.Fatalf("requireStore: %v", err)
	}

	// 1. Normal progress is ledger-only.
	resNorm, err := a.emitTieredNotification(ctx, st, dutyNotifyRequest{
		Tier:     "normal",
		AlertKey: "prog-1",
		Summary:  "tests still running",
		NowMs:    1000,
	})
	if err != nil {
		t.Fatalf("normal notify: %v", err)
	}
	if resNorm["ledgerOnly"] != true || resNorm["delivered"] != false {
		t.Fatalf("expected ledgerOnly=true delivered=false, got %+v", resNorm)
	}

	// 2. Important alert records alert_state; duplicate within merge window merges without re-delivering.
	resImp1, err := a.emitTieredNotification(ctx, st, dutyNotifyRequest{
		Tier:     "important",
		AlertKey: "ci-fail",
		Summary:  "CI failed on main",
		NowMs:    10_000,
	})
	if err != nil || resImp1["merged"] != false || resImp1["delivered"] != true {
		t.Fatalf("first important alert: %+v err=%v", resImp1, err)
	}
	resImp2, err := a.emitTieredNotification(ctx, st, dutyNotifyRequest{
		Tier:     "important",
		AlertKey: "ci-fail",
		Summary:  "CI failed on main (again)",
		NowMs:    10_000 + 5*60_000, // 5m < 30m window
	})
	if err != nil || resImp2["merged"] != true || resImp2["mergeCount"] != 2 {
		t.Fatalf("expected duplicate merge, got %+v err=%v", resImp2, err)
	}

	// 3. Escalation from important to urgent within window is NOT suppressed.
	resUrg, err := a.emitTieredNotification(ctx, st, dutyNotifyRequest{
		Tier:     "urgent",
		AlertKey: "ci-fail",
		Summary:  "Production down",
		NowMs:    10_000 + 6*60_000,
	})
	if err != nil || resUrg["merged"] != false {
		t.Fatalf("expected escalation to bypass merge, got %+v err=%v", resUrg, err)
	}
}

func TestDutyInterveneGuardsAndQuotaBlock(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "sa.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	a := New(io.Discard)
	a.st = st

	// Simulate quota exhaustion on topic-q: records receipt, marks quota_exhausted, enqueues zero duty events.
	a.handleQuotaExhausted(ctx, st, sdk.TopicTurnRecord{
		TopicID:       "web:main/topic-q",
		TurnID:        "turn-q1",
		AgentID:       "codex",
		Status:        sdk.TopicTurnStatusFailed,
		FailureReason: "rate_limit",
		Error:         "quota exceeded",
	})
	pending, _, _, _ := st.CountDutyEvents(ctx)
	if pending != 0 {
		t.Fatalf("quota exhaustion must not enqueue duty work, got pending=%d", pending)
	}
	receipts, _ := st.ListReceipts(ctx, "quota_exhausted", 10)
	if len(receipts) != 1 {
		t.Fatalf("expected 1 quota_exhausted receipt, got %d", len(receipts))
	}

	// Attempting to nudge or retry a quota-exhausted topic is blocked.
	raw, _ := json.Marshal(map[string]any{
		"targetTopicId": "web:main/topic-q",
		"kind":          "nudge",
		"text":          "please continue",
		"nowMs":         20_000,
	})
	resAny, err := a.actionDutyIntervene(ctx, raw, sdk.SessionActionContext{})
	if err != nil {
		t.Fatalf("actionDutyIntervene: %v", err)
	}
	res := resAny.(map[string]any)
	if res["allowed"] != false || res["reason"] != "quota_exhausted" {
		t.Fatalf("expected quota_exhausted refusal, got %+v", res)
	}

	// Paused-all blocks automated intervention.
	a.setPausedAll(true)
	raw2, _ := json.Marshal(map[string]any{
		"targetTopicId": "web:main/topic-other",
		"kind":          "nudge",
		"text":          "check in",
		"nowMs":         20_000,
	})
	resAny2, err := a.actionDutyIntervene(ctx, raw2, sdk.SessionActionContext{})
	if err != nil {
		t.Fatalf("actionDutyIntervene paused: %v", err)
	}
	res2 := resAny2.(map[string]any)
	if res2["allowed"] != false || res2["reason"] != "paused_all" {
		t.Fatalf("expected paused_all refusal, got %+v", res2)
	}
}

func TestFormatDutyBatchPromptIterationGuidance(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "sa.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	a := New(io.Discard)
	a.st = st

	patrolEvents := []store.DutyEvent{
		{ID: 1, Kind: "patrol_delta", TopicID: "web:main/t-1", Summary: "Ordinary topic web:main/t-1 has 1 new message(s)"},
	}
	nonPatrolEvents := []store.DutyEvent{
		{ID: 2, Kind: "turn_failed", TopicID: "web:main/t-2", Summary: "Topic web:main/t-2 turn failed"},
		{ID: 3, Kind: "focus_turn", TopicID: "web:main/t-3", Summary: "Focus topic web:main/t-3 turn ended"},
	}

	// 1. Batch with patrol_delta under default depth (assist) includes iteration check commands.
	gotPatrol := a.formatDutyBatchPrompt(ctx, st, "batch-1", patrolEvents)
	for _, want := range []string{
		"iterations retry <id> <task>", "only when its `waitReason` is set", "iterations list",
		"iterations view <id>",
		"manage.view",
		"collab.check",
		"effective depth: assist",
		"stateFingerprint",
	} {
		if !strings.Contains(gotPatrol, want) {
			t.Fatalf("patrol_delta batch prompt missing %q:\n%s", want, gotPatrol)
		}
	}

	// 2. Batch with only non-patrol events must NOT include iteration check commands.
	gotOther := a.formatDutyBatchPrompt(ctx, st, "batch-2", nonPatrolEvents)
	for _, forbidden := range []string{"iterations list", "iterations view", "manage.view"} {
		if strings.Contains(gotOther, forbidden) {
			t.Fatalf("non-patrol batch prompt should not contain %q:\n%s", forbidden, gotOther)
		}
	}

	// 3. Global collaboration.default_depth = off omits iteration check completely.
	cfgOff := config.Defaults()
	cfgOff.Collaboration.DefaultDepth = store.DepthOff
	a.applyConfig(cfgOff, false)
	gotGlobalOff := a.formatDutyBatchPrompt(ctx, st, "batch-3", patrolEvents)
	for _, forbidden := range []string{"iterations list", "iterations view", "manage.view"} {
		if strings.Contains(gotGlobalOff, forbidden) {
			t.Fatalf("depth=off batch prompt should not contain %q:\n%s", forbidden, gotGlobalOff)
		}
	}

	// 4. Source-level override (iteration/* = off) omits iteration check even when global default is assist.
	a.applyConfig(config.Defaults(), false)
	if _, err := st.SetCollabPolicy(ctx, store.CollabPolicy{
		Source:    "iteration",
		TargetRef: store.WildcardTarget,
		Depth:     store.DepthOff,
	}); err != nil {
		t.Fatalf("SetCollabPolicy: %v", err)
	}
	gotSourceOff := a.formatDutyBatchPrompt(ctx, st, "batch-4", patrolEvents)
	for _, forbidden := range []string{"iterations list", "iterations view", "manage.view"} {
		if strings.Contains(gotSourceOff, forbidden) {
			t.Fatalf("source iteration/*=off batch prompt should not contain %q:\n%s", forbidden, gotSourceOff)
		}
	}

	// 5. Target-level override enables iteration check for that target even when source wildcard is off.
	if _, err := st.SetCollabPolicy(ctx, store.CollabPolicy{
		Source:    "iteration",
		TargetRef: "iter-1",
		Depth:     store.DepthObserve,
	}); err != nil {
		t.Fatalf("SetCollabPolicy target: %v", err)
	}
	gotTargetEnabled := a.formatDutyBatchPrompt(ctx, st, "batch-5", patrolEvents)
	if !strings.Contains(gotTargetEnabled, "iterations list") || !strings.Contains(gotTargetEnabled, "iter-1=observe") {
		t.Fatalf("target-enabled batch prompt missing expected guidance:\n%s", gotTargetEnabled)
	}
}

func TestDutyNotifyStateFingerprintCrossBatchDedupe(t *testing.T) {
	ctx := context.Background()
	g := newFakeGateway(t)
	a, cleanup := g.startApp(t.TempDir(), nil, nil)
	defer cleanup()
	a.waitReady(ctx)
	st, err := a.requireStore()
	if err != nil {
		t.Fatalf("requireStore: %v", err)
	}

	// 1. First report for iter-1:t2 in state work:failed:run_failed -> not merged.
	r1, err := a.emitTieredNotification(ctx, st, dutyNotifyRequest{
		Tier:             "important",
		AlertKey:         "iteration:iter-1:t2",
		StateFingerprint: "work:failed:run_failed",
		Summary:          "Iteration iter-1 task t2 failed (run_failed)",
		NowMs:            10_000,
	})
	if err != nil || r1["merged"] != false {
		t.Fatalf("first report expected merged=false, got %+v err=%v", r1, err)
	}

	// 2. Next batch 3 hours later (well beyond 30m alert merge window) with UNCHANGED state -> suppressed.
	r2, err := a.emitTieredNotification(ctx, st, dutyNotifyRequest{
		Tier:             "important",
		AlertKey:         "iteration:iter-1:t2",
		StateFingerprint: "work:failed:run_failed",
		Summary:          "Iteration iter-1 task t2 still failed (run_failed)",
		NowMs:            10_000 + 3*60*60_000,
	})
	if err != nil || r2["merged"] != true || r2["unchanged"] != true {
		t.Fatalf("unchanged cross-batch report should be suppressed, got %+v err=%v", r2, err)
	}

	// 3. Another batch 5 minutes later (within 30m merge window) with CHANGED state -> reported again.
	r3, err := a.emitTieredNotification(ctx, st, dutyNotifyRequest{
		Tier:             "important",
		AlertKey:         "iteration:iter-1:t2",
		StateFingerprint: "work:blocked:rework_limit",
		Summary:          "Iteration iter-1 task t2 now blocked (rework_limit)",
		NowMs:            10_000 + 3*60*60_000 + 5*60_000,
	})
	if err != nil || r3["merged"] != false || r3["unchanged"] != false {
		t.Fatalf("changed state should re-report even within merge window, got %+v err=%v", r3, err)
	}

	// 4. Subsequent batch with the new state unchanged -> suppressed again.
	r4, err := a.emitTieredNotification(ctx, st, dutyNotifyRequest{
		Tier:             "important",
		AlertKey:         "iteration:iter-1:t2",
		StateFingerprint: "work:blocked:rework_limit",
		Summary:          "Iteration iter-1 task t2 still blocked (rework_limit)",
		NowMs:            10_000 + 6*60*60_000,
	})
	if err != nil || r4["merged"] != true || r4["unchanged"] != true {
		t.Fatalf("subsequent unchanged state should be suppressed, got %+v err=%v", r4, err)
	}

	// Verify state tracking used existing receipts table (no new tables).
	receipts, err := st.ListReceipts(ctx, "duty_alert_state", 10)
	if err != nil || len(receipts) != 2 {
		t.Fatalf("expected 2 duty_alert_state receipts, got len=%d err=%v", len(receipts), err)
	}
}

func TestDutyNotifyPendingStateFingerprintFlushAndRestart(t *testing.T) {
	dataDir := t.TempDir()

	// Instance 1: primary topic is unavailable; notifications with stateFingerprint are queued.
	g1 := newFakeGateway(t)
	g1.ensureFailLeft = 1000
	g1.onNewApp = func(a *App) {
		a.primaryRetryBase = time.Hour
	}
	a1, cleanup1 := g1.startApp(dataDir, nil, nil)
	a1.waitReady(context.Background())

	r1 := g1.callAction("duty.notify", map[string]any{
		"tier":             "important",
		"alertKey":         "iteration:i1:t1",
		"stateFingerprint": "x",
		"summary":          "Task t1 failed (x)",
		"nowMs":            10_000,
	})
	if r1["delivered"] != false || r1["queued"] != true {
		cleanup1()
		t.Fatalf("expected queued=true delivered=false, got %+v", r1)
	}

	// Same alertKey changes state while still queued -> latest state must win.
	r2a := g1.callAction("duty.notify", map[string]any{
		"tier":             "important",
		"alertKey":         "iteration:i1:t2",
		"stateFingerprint": "v1",
		"summary":          "Task t2 failed (v1)",
		"nowMs":            11_000,
	})
	r2b := g1.callAction("duty.notify", map[string]any{
		"tier":             "important",
		"alertKey":         "iteration:i1:t2",
		"stateFingerprint": "v2",
		"summary":          "Task t2 blocked (v2)",
		"nowMs":            12_000,
	})
	if r2a["queued"] != true || r2b["queued"] != true {
		cleanup1()
		t.Fatalf("expected queued=true for t2 updates, got %+v / %+v", r2a, r2b)
	}
	cleanup1()

	// Instance 2 (after restart): primary recovers and flushes queued notifications once each.
	g2 := newFakeGateway(t)
	a2, cleanup2 := g2.startApp(dataDir, nil, nil)
	defer cleanup2()
	a2.waitReady(context.Background())

	waitForCondition(t, 3*time.Second, "pending notifications flushed after restart", func() bool {
		g2.mu.Lock()
		n := len(g2.deliveries)
		g2.mu.Unlock()
		return n == 2
	})

	// Calling again with unchanged stateFingerprint=x must return unchanged=true and NOT re-deliver.
	rDup1 := g2.callAction("duty.notify", map[string]any{
		"tier":             "important",
		"alertKey":         "iteration:i1:t1",
		"stateFingerprint": "x",
		"summary":          "Task t1 still failed (x)",
		"nowMs":            20_000,
	})
	if rDup1["delivered"] != false || rDup1["unchanged"] != true {
		t.Fatalf("expected unchanged=true delivered=false after flush, got %+v", rDup1)
	}

	// For t2, latest queued state v2 was flushed, so v2 is unchanged.
	rDup2 := g2.callAction("duty.notify", map[string]any{
		"tier":             "important",
		"alertKey":         "iteration:i1:t2",
		"stateFingerprint": "v2",
		"summary":          "Task t2 still blocked (v2)",
		"nowMs":            21_000,
	})
	if rDup2["delivered"] != false || rDup2["unchanged"] != true {
		t.Fatalf("expected unchanged=true for latest queued state v2, got %+v", rDup2)
	}

	g2.mu.Lock()
	total := len(g2.deliveries)
	g2.mu.Unlock()
	if total != 2 {
		t.Fatalf("expected exactly 2 deliveries total, got %d", total)
	}
}

func TestDutyNotifyPendingStateFingerprintChangedWithinMergeWindow(t *testing.T) {
	g := newFakeGateway(t)
	g.onNewApp = func(a *App) {
		a.primaryRetryBase = 20 * time.Millisecond
	}
	a, cleanup := g.startApp(t.TempDir(), nil, nil)
	defer cleanup()
	a.waitReady(context.Background())

	nowMs := time.Now().UnixMilli()
	r1 := g.callAction("duty.notify", map[string]any{
		"tier":             "important",
		"alertKey":         "iteration:i1:t1",
		"stateFingerprint": "s1",
		"summary":          "Task t1 failed (s1)",
		"nowMs":            nowMs,
	})
	if r1["delivered"] != true {
		t.Fatalf("expected initial s1 delivered=true, got %+v", r1)
	}

	// Primary disconnects; state changes to s2 and is queued within merge window.
	g.mu.Lock()
	g.ensureFailLeft = 1000
	g.mu.Unlock()
	a.mu.Lock()
	a.primaryTopic = nil
	a.mu.Unlock()

	r2 := g.callAction("duty.notify", map[string]any{
		"tier":             "important",
		"alertKey":         "iteration:i1:t1",
		"stateFingerprint": "s2",
		"summary":          "Task t1 needs decision (s2)",
		"nowMs":            nowMs + 60_000,
	})
	if r2["delivered"] != false || r2["queued"] != true {
		t.Fatalf("expected s2 queued=true while primary disconnected, got %+v", r2)
	}

	// Primary recovers within merge window -> s2 must be delivered (total 2), not dropped as merged.
	g.mu.Lock()
	g.ensureFailLeft = 0
	g.mu.Unlock()

	st, _ := a.requireStore()
	waitForCondition(t, 3*time.Second, "primary recovers and flushes pending queue", func() bool {
		if a.primaryTopicID() != "web:main/primary" {
			return false
		}
		rem, err := st.ListPendingNotifications(context.Background(), 10)
		return err == nil && len(rem) == 0
	})

	g.mu.Lock()
	total := len(g.deliveries)
	g.mu.Unlock()
	if total != 2 {
		t.Fatalf("expected s2 to be delivered on recovery within merge window (total=2), got %d", total)
	}
}

func TestDutyNotifyStateFingerprintNotRecordedWhenTopicsManageUnavailable(t *testing.T) {
	dataDir := t.TempDir()
	ctx := context.Background()

	// Plugin unavailable (no topics.manage capability) -> delivered=false and must NOT record duty_alert_state.
	st, err := store.Open(filepath.Join(dataDir, "super-agent.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	aOffline := New(io.Discard)
	aOffline.st = st
	rOffline, err := aOffline.emitTieredNotification(ctx, st, dutyNotifyRequest{
		Tier:             "important",
		AlertKey:         "iteration:i1:t3",
		StateFingerprint: "s1",
		Summary:          "Task t3 failed (s1)",
		NowMs:            10_000,
	})
	if err != nil {
		_ = st.Close()
		t.Fatalf("emitTieredNotification offline: %v", err)
	}
	if rOffline["delivered"] != false || rOffline["reason"] != "topics_manage_unavailable" {
		_ = st.Close()
		t.Fatalf("expected delivered=false reason=topics_manage_unavailable, got %+v", rOffline)
	}
	_ = st.Close()

	// Capability recovers -> same notification must be delivered, not suppressed as unchanged.
	g := newFakeGateway(t)
	a, cleanup := g.startApp(dataDir, nil, nil)
	defer cleanup()
	a.waitReady(ctx)

	rRecovered := g.callAction("duty.notify", map[string]any{
		"tier":             "important",
		"alertKey":         "iteration:i1:t3",
		"stateFingerprint": "s1",
		"summary":          "Task t3 failed (s1)",
		"nowMs":            20_000,
	})
	if rRecovered["delivered"] != true || rRecovered["unchanged"] != false {
		t.Fatalf("expected delivered=true unchanged=false after capability recovery, got %+v", rRecovered)
	}
	g.mu.Lock()
	total := len(g.deliveries)
	g.mu.Unlock()
	if total != 1 {
		t.Fatalf("expected 1 delivery after capability recovery, got %d", total)
	}
}
