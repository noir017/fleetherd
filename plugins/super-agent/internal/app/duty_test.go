package app

import (
	"context"
	"encoding/json"
	"io"
	"path/filepath"
	"testing"

	sdk "github.com/noir017/fleetherd/sdk/go"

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
