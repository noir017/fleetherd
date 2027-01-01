package app

import (
	"context"
	"encoding/json"
	"io"
	"path/filepath"
	"testing"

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
