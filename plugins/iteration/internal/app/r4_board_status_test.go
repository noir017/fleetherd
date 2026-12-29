package app

import (
	"context"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func TestR4BoardStatusTellsTheTruth(t *testing.T) {
	ctx := context.Background()
	// Fixed clock: 2026-12-29 09:30:00 UTC (outside overnight 22:00-08:00 window).
	fixedNow := time.Date(2026, 12, 29, 9, 30, 0, 0, time.UTC)
	st, err := store.Open(ctx, t.TempDir(), store.Options{Now: func() time.Time { return fixedNow }})
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	a := New(Options{})
	a.store = st

	seedD2cIteration(t, st, "iter-truth", "Board Truth")
	if err := st.SyncIterationGrantID(ctx, "iter-truth", "grant-ok", "iter-truth"); err != nil {
		t.Fatalf("SyncIterationGrantID: %v", err)
	}
	if err := st.SaveRoleCandidates(ctx, "iter-truth", []domain.RoleCandidate{
		{Role: domain.RoleWorker, Ordinal: 0, AgentID: "worker-a"},
	}); err != nil {
		t.Fatalf("SaveRoleCandidates: %v", err)
	}

	// 1. Agent marked "available" (as recovery.RecordAgentSuccess writes) must NOT trigger all_agents_unavailable.
	if _, err := st.UpsertAgentHealth(ctx, store.AgentHealthRecord{
		AgentID:   "worker-a",
		Status:    string(roles.AgentAvailable),
		UpdatedAt: fixedNow.UnixMilli(),
	}); err != nil {
		t.Fatalf("UpsertAgentHealth(available): %v", err)
	}

	boardRes, err := a.handleViewIterationBoard(ctx, humanViewReq("ui.iteration.board", map[string]any{
		"iterationId": "iter-truth",
	}))
	if err != nil {
		t.Fatalf("handleViewIterationBoard: %v", err)
	}
	bm := boardRes.(map[string]any)
	limitsList := bm["limits"].([]boardLimitNotice)
	for _, n := range limitsList {
		if n.Kind == "all_agents_unavailable" {
			t.Fatalf("healthy agent with status=available must NOT produce all_agents_unavailable, got %+v", limitsList)
		}
	}

	// 2. Outside time window -> outside_time_window with exact ResumeAt (22:00 UTC same day).
	if _, err := st.SaveRunLimits(ctx, store.RunLimitsRecord{
		IterationID: "iter-truth",
		Timezone:    "UTC",
		WindowsJSON: `[{"start":"22:00","end":"08:00"}]`,
	}, 0, 0, false); err != nil {
		t.Fatalf("SaveRunLimits: %v", err)
	}
	boardRes, err = a.handleViewIterationBoard(ctx, humanViewReq("ui.iteration.board", map[string]any{
		"iterationId": "iter-truth",
	}))
	if err != nil {
		t.Fatalf("handleViewIterationBoard(window): %v", err)
	}
	limitsList = boardRes.(map[string]any)["limits"].([]boardLimitNotice)
	wantOpen := time.Date(2026, 12, 29, 22, 0, 0, 0, time.UTC).UnixMilli()
	foundWindow := false
	for _, n := range limitsList {
		if n.Kind == "outside_time_window" {
			foundWindow = true
			if n.ResumeAt != wantOpen {
				t.Fatalf("outside_time_window ResumeAt=%d, want %d", n.ResumeAt, wantOpen)
			}
		}
		if n.Kind == "all_agents_unavailable" {
			t.Fatalf("must not report all_agents_unavailable when worker is available: %+v", limitsList)
		}
	}
	if !foundWindow {
		t.Fatalf("expected outside_time_window notice, got %+v", limitsList)
	}

	// 3. Agent quota exhausted -> agent_quota with resumeAt.
	quotaResume := fixedNow.Add(30 * time.Minute).UnixMilli()
	if _, err := st.UpsertAgentHealth(ctx, store.AgentHealthRecord{
		AgentID:       "worker-a",
		Status:        string(roles.AgentQuotaExhausted),
		CooldownUntil: quotaResume,
		UpdatedAt:     fixedNow.UnixMilli(),
	}); err != nil {
		t.Fatalf("UpsertAgentHealth(quota): %v", err)
	}
	boardRes, err = a.handleViewIterationBoard(ctx, humanViewReq("ui.iteration.board", map[string]any{
		"iterationId": "iter-truth",
	}))
	if err != nil {
		t.Fatalf("handleViewIterationBoard(quota): %v", err)
	}
	limitsList = boardRes.(map[string]any)["limits"].([]boardLimitNotice)
	foundQuota := false
	for _, n := range limitsList {
		if n.Kind == "agent_quota" && n.ResumeAt == quotaResume {
			foundQuota = true
		}
	}
	if !foundQuota {
		t.Fatalf("expected agent_quota notice with resumeAt=%d, got %+v", quotaResume, limitsList)
	}
}
