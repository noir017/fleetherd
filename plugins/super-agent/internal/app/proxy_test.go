package app

import (
	"context"
	"encoding/json"
	"io"
	"path/filepath"
	"testing"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/super-agent/internal/config"
	"github.com/noir017/fleetherd/plugins/super-agent/internal/store"
)

func TestIsPermissionEligibleForProxyScopes(t *testing.T) {
	cfg := config.Defaults()
	wsPerm := sdk.PendingPermissionView{
		RequestID:     "req-ws",
		TopicID:       "t-ws",
		AgentID:       "claude",
		IsWorkSession: true,
		OwnerPluginID: PluginID,
		ControlStatus: sdk.TopicControlStatusActive,
	}
	ordinaryPerm := sdk.PendingPermissionView{
		RequestID:     "req-ord",
		TopicID:       "t-ord",
		AgentID:       "claude",
		IsWorkSession: false,
	}

	// Default disabled -> always false.
	if isPermissionEligibleForProxy(cfg, wsPerm) {
		t.Fatal("disabled proxy must deny work session")
	}

	// work_sessions scope: owned work session allowed, ordinary topic denied (even if watched in focus).
	cfg.Proxy.Enabled = true
	cfg.Proxy.Scope = "work_sessions"
	if !isPermissionEligibleForProxy(cfg, wsPerm) {
		t.Fatal("work_sessions scope should allow owned work session")
	}
	if isPermissionEligibleForProxy(cfg, ordinaryPerm) {
		t.Fatal("work_sessions scope must deny ordinary topic")
	}

	// Human takeover/pause/terminate must block proxy.
	takenOver := wsPerm
	takenOver.ControlStatus = sdk.TopicControlStatusTakenOver
	if isPermissionEligibleForProxy(cfg, takenOver) {
		t.Fatal("taken_over topic must deny proxy")
	}

	// agents allowlist scope.
	cfg.Proxy.Scope = "agents"
	cfg.Proxy.AllowedAgents = []string{"codex"}
	if isPermissionEligibleForProxy(cfg, ordinaryPerm) {
		t.Fatal("claude not in allowed_agents")
	}
	ordinaryPerm.AgentID = "codex"
	if !isPermissionEligibleForProxy(cfg, ordinaryPerm) {
		t.Fatal("codex should be allowed in agents scope")
	}

	// all_except scope.
	cfg.Proxy.Scope = "all_except"
	cfg.Proxy.ExcludedAgents = []string{"codex"}
	if isPermissionEligibleForProxy(cfg, ordinaryPerm) {
		t.Fatal("codex should be excluded in all_except scope")
	}
	ordinaryPerm.AgentID = "claude"
	if !isPermissionEligibleForProxy(cfg, ordinaryPerm) {
		t.Fatal("claude should be allowed in all_except scope")
	}
}

func TestOnHumanActivityRevokesAndEmitsSingleHandover(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "sa.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	a := New(io.Discard)
	a.st = st

	// Simulate user offline since 1800_000 with a queued permission_proxy item.
	_ = st.SavePresenceState(ctx, store.PresenceState{
		Offline:          true,
		OfflineEnteredAt: 1800_000,
		LastActivityAt:   0,
	})
	_, _, _ = st.EnqueueDutyEvent(ctx, store.DutyEvent{
		DedupeKey: "perm_proxy:req-1",
		Kind:      dutyKindPermissionProxy,
		TopicID:   "t-1",
		Summary:   "pending proxy",
	})
	allows := true
	_ = st.RecordProxyAudit(ctx, store.ProxyAuditRecord{
		AuditID:   "aud-rev-1",
		RequestID: "req-rev-1",
		TopicID:   "web:main/t-1",
		AgentID:   "worker-a",
		Mode:      string(sdk.PermissionDecisionModeDutyProxy),
		Decision:  "select",
		OptionID:  "allow-once",
		Allows:    &allows,
		Reason:    "safe lint check",
		Outcome:   "settled",
		At:        1810_000,
	})

	// Activity from device A (IM) arrives -> revokes pending proxy & emits 1 handover receipt.
	ev1Data, _ := json.Marshal(sdk.HumanActivityEvent{Source: "im", Platform: "telegram", ActorID: "u1", At: 1860_000})
	a.onHumanActivity(ctx, sdk.PluginEvent{Source: sdk.EventSourceGatewayTopics, Type: sdk.EventHumanActivity, Data: ev1Data})

	pending, _, _, _ := st.CountDutyEvents(ctx)
	if pending != 0 {
		t.Fatalf("expected pending permission_proxy to be immediately revoked, got %d", pending)
	}
	ps, _ := st.GetPresenceState(ctx)
	if ps.Offline || ps.HandoverSentForOfflineAt != 1800_000 {
		t.Fatalf("expected online with handover marker=1800000, got %+v", ps)
	}

	// Activity from device B (WebUI) arrives 1s later -> must NOT emit a second handover report.
	ev2Data, _ := json.Marshal(sdk.HumanActivityEvent{Source: "webui", Platform: "web", ActorID: "u1", At: 1861_000})
	a.onHumanActivity(ctx, sdk.PluginEvent{Source: sdk.EventSourceGatewayTopics, Type: sdk.EventHumanActivity, Data: ev2Data})

		receipts, err := st.ListReceipts(ctx, "handover_report", 10)
		if err != nil || len(receipts) != 1 {
			t.Fatalf("expected exactly 1 handover_report receipt per offline period, got %d (err=%v)", len(receipts), err)
		}
	}

func TestActionPermissionDecideBlocksDutyAndWorkSpoofingChatUser(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "sa.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	a := New(io.Discard)
	a.st = st
	a.dutyMu.Lock()
	a.dutyTopicID = "web:main/duty-topic"
	a.dutyMu.Unlock()

	_, err = st.UpsertWorkSession(ctx, store.WorkSession{
		WorkKey: "w-1",
		TopicID: "web:main/work-topic-1",
		AgentID: "worker-a",
		Status:  "running",
	})
	if err != nil {
		t.Fatalf("UpsertWorkSession: %v", err)
	}

	raw := json.RawMessage(`{"requestId":"req-1","mode":"chat_user","decision":"select","optionId":"allow-once","reason":"spoof"}`)

	// Duty session explicitly requesting chat_user must be denied.
	if _, err := a.actionPermissionDecide(ctx, raw, sdk.SessionActionContext{Topic: "web:main/duty-topic", Agent: "duty"}); err == nil {
		t.Fatal("expected duty session spoofing chat_user to be rejected")
	} else if rpcErr, ok := err.(*sdk.RPCError); !ok || rpcErr.Code != sdk.ErrCodePermissionDenied {
		t.Fatalf("expected ErrCodePermissionDenied for duty spoofing chat_user, got %v", err)
	}

	// Background work session explicitly requesting chat_user must be denied.
	if _, err := a.actionPermissionDecide(ctx, raw, sdk.SessionActionContext{Topic: "web:main/work-topic-1", Agent: "worker-a"}); err == nil {
		t.Fatal("expected background work session spoofing chat_user to be rejected")
	} else if rpcErr, ok := err.(*sdk.RPCError); !ok || rpcErr.Code != sdk.ErrCodePermissionDenied {
		t.Fatalf("expected ErrCodePermissionDenied for work session spoofing chat_user, got %v", err)
	}
}

func TestOnProxySettingsChangedRevokesNarrowedScopeAndHigherThreshold(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "sa.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	a := New(io.Discard)
	a.st = st

	enqueue := func(reqID, agentID string) {
		a.enqueuePermissionProxyEvent(ctx, st, sdk.PendingPermissionView{
			RequestID:     reqID,
			TopicID:       "web:main/" + reqID,
			AgentID:       agentID,
			Summary:       "run cmd",
			IsWorkSession: true,
			OwnerPluginID: PluginID,
		})
	}

	// 1. Narrowing allowed_agents under same scope="agents" drops removed agent immediately.
	prev := config.Defaults()
	prev.Proxy.Enabled = true
	prev.Proxy.Scope = "agents"
	prev.Proxy.AllowedAgents = []string{"worker-a", "worker-b"}
	enqueue("req-a", "worker-a")
	enqueue("req-b", "worker-b")

	next := prev
	next.Proxy.AllowedAgents = []string{"worker-a"}
	a.onProxySettingsChanged(ctx, prev, next)

	pending, _ := st.ListDutyEvents(ctx, "pending", 20)
	if len(pending) != 1 || pending[0].DedupeKey != "perm_proxy:req-a" {
		t.Fatalf("expected only req-a to remain after narrowing allowed_agents, got %+v", pending)
	}

	// 2. Expanding excluded_agents under same scope="all_except" drops newly excluded agent.
	prev2 := config.Defaults()
	prev2.Proxy.Enabled = true
	prev2.Proxy.Scope = "all_except"
	prev2.Proxy.ExcludedAgents = nil
	enqueue("req-c", "worker-c")

	next2 := prev2
	next2.Proxy.ExcludedAgents = []string{"worker-c"}
	a.onProxySettingsChanged(ctx, prev2, next2)

	pending2, _ := st.ListDutyEvents(ctx, "pending", 20)
	for _, ev := range pending2 {
		if ev.DedupeKey == "perm_proxy:req-c" {
			t.Fatalf("expected req-c to be dropped after adding worker-c to excluded_agents")
		}
	}

	// 3. Increasing offline_threshold_minutes when user is no longer offline drops queued proxy items.
	_ = st.SavePresenceState(ctx, store.PresenceState{
		Offline:          true,
		OfflineEnteredAt: 1000,
		LastActivityAt:   time.Now().UnixMilli(), // just active -> idle < 60m
	})
	prev3 := config.Defaults()
	prev3.Proxy.Enabled = true
	prev3.Proxy.Scope = "all_except"
	prev3.Runtime.OfflineThresholdMinutes = 10
	next3 := prev3
	next3.Runtime.OfflineThresholdMinutes = 60
	a.onProxySettingsChanged(ctx, prev3, next3)

	pendingCount, _, _, _ := st.CountDutyEvents(ctx)
	if pendingCount != 0 {
		t.Fatalf("expected all queued permission_proxy items revoked when threshold increased above idle time, got %d", pendingCount)
	}
	ps, _ := st.GetPresenceState(ctx)
	if ps.Offline {
		t.Fatalf("expected presence state to clear Offline=false after threshold increase")
	}
}

func TestMarkPresenceOfflineEnablesHandoverOnReturn(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "sa.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	a := New(io.Discard)
	a.st = st

	// Simulate onTopicPermissionWaiting observing offline state and marking presence offline.
	entered := a.markPresenceOffline(ctx, st, sdk.HumanPresenceSnapshot{
		Known:          true,
		Offline:        true,
		LastActivityAt: 1_000_000,
		LastSource:     "webui:pointer",
		LastPlatform:   "web",
		ServerNow:      2_800_000,
	}, 2_800_000)
	if !entered {
		t.Fatal("expected markPresenceOffline to report initial offline transition")
	}

	// Record an offline proxy decision so the handover report is non-empty on return.
	allows := true
	_ = st.RecordProxyAudit(ctx, store.ProxyAuditRecord{
		AuditID:   "aud-offline-1",
		RequestID: "req-offline-1",
		TopicID:   "web:main/th-1",
		AgentID:   "worker-a",
		Mode:      string(sdk.PermissionDecisionModeDutyProxy),
		Decision:  "select",
		OptionID:  "allow-once",
		Allows:    &allows,
		Reason:    "routine test run",
		Outcome:   "settled",
		At:        2_810_000,
	})

	// User returns -> onHumanActivity must emit handover report once.
	evData, _ := json.Marshal(sdk.HumanActivityEvent{Source: "im:message", Platform: "telegram", ActorID: "u1", At: 2_860_000})
	a.onHumanActivity(ctx, sdk.PluginEvent{Source: sdk.EventSourceGatewayTopics, Type: sdk.EventHumanActivity, Data: evData})

	receipts, err := st.ListReceipts(ctx, "handover_report", 10)
	if err != nil || len(receipts) != 1 {
		t.Fatalf("expected 1 handover_report after markPresenceOffline + return, got %d (err=%v)", len(receipts), err)
	}
}
