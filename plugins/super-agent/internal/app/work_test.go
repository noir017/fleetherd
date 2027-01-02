package app

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/super-agent/internal/store"
)

func TestBuildRecoveryBriefOnlyUnfinished(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "sa.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	_, _ = st.UpsertWorkSession(ctx, store.WorkSession{
		WorkKey:       "w-running",
		TopicID:       "web:main/w-run",
		Title:         "Still working",
		Status:        "running",
		ControlStatus: "active",
	})
	_, _ = st.UpsertWorkSession(ctx, store.WorkSession{
		WorkKey:       "w-done",
		TopicID:       "web:main/w-done",
		Title:         "Already done",
		Status:        "completed",
		ControlStatus: "active",
	})
	_, _ = st.UpsertWorkSession(ctx, store.WorkSession{
		WorkKey:       "w-term",
		TopicID:       "web:main/w-term",
		Title:         "Killed work",
		Status:        "terminated",
		ControlStatus: "terminated",
	})
	_, _, _ = st.UpsertWatch(ctx, store.WatchRecord{
		TopicID:       "web:main/ord-1",
		WorkID:        "ord-1",
		Title:         "Active follow-up",
		Status:        "active",
		LastMessageID: 12,
	})
	_, _ = st.UpsertWorkRecord(ctx, store.WorkRecord{
		ID:     "rec-open",
		Title:  "Pending decision",
		Status: "open",
		Role:   "work",
	})
	_, _ = st.UpsertWorkRecord(ctx, store.WorkRecord{
		ID:     "rec-done",
		Title:  "Closed decision",
		Status: "done",
		Role:   "work",
	})
	_, _ = st.RecordInflightOp(ctx, store.InflightOp{
		OperationID:   "op-retry-1",
		Kind:          "deliver",
		TargetTopicID: "web:main/ord-1",
		Status:        "needs_retry",
	})

	a := New(nil)
	a.st = st
	brief, counts := a.buildRecoveryBrief(ctx, st)
	if counts.unfinishedWork != 1 || counts.activeWatches != 1 || counts.openRecords != 1 || counts.unresolvedOps != 1 {
		t.Fatalf("unexpected counts: %+v", counts)
	}
	for _, want := range []string{"w-running", "ord-1", "rec-open", "op-retry-1"} {
		if !strings.Contains(brief, want) {
			t.Fatalf("brief missing %q:\n%s", want, brief)
		}
	}
	for _, unwanted := range []string{"w-done", "w-term", "rec-done"} {
		if strings.Contains(brief, unwanted) {
			t.Fatalf("brief should not include finished item %q:\n%s", unwanted, brief)
		}
	}
}

func TestHandleTopicEventSyncsControlAndVisibility(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "sa.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	_, _ = st.UpsertWorkSession(ctx, store.WorkSession{
		WorkKey:       "w1",
		TopicID:       "web:main/w1",
		Title:         "Worker 1",
		Status:        "running",
		ControlStatus: "active",
	})

	a := New(nil)
	a.st = st

	// Human takeover event
	takeoverData, _ := json.Marshal(map[string]any{
		"topicId":       "web:main/w1",
		"action":        "takeover",
		"actor":         "human",
		"controlStatus": "taken_over",
	})
	a.handleTopicEvent(ctx, sdk.PluginEvent{
		Source: sdk.EventSourceGatewayTopics,
		Type:   sdk.EventTopicControlChanged,
		Data:   takeoverData,
	})
	ws, ok, _ := st.GetWorkSession(ctx, "w1")
	if !ok || ws.ControlStatus != "taken_over" {
		t.Fatalf("expected taken_over, got %+v", ws)
	}

	// Terminate event is irreversible
	termData, _ := json.Marshal(map[string]any{
		"topicId":       "web:main/w1",
		"action":        "terminate",
		"actor":         "human",
		"controlStatus": "terminated",
	})
	a.handleTopicEvent(ctx, sdk.PluginEvent{
		Source: sdk.EventSourceGatewayTopics,
		Type:   sdk.EventTopicControlChanged,
		Data:   termData,
	})
	ws, _, _ = st.GetWorkSession(ctx, "w1")
	if ws.Status != "terminated" || ws.ControlStatus != "terminated" {
		t.Fatalf("expected terminated, got %+v", ws)
	}

	// Late visibility event on terminated topic must be ignored
	visData, _ := json.Marshal(map[string]any{
		"topicId":    "web:main/w1",
		"visibility": "visible",
		"actor":      "human",
	})
	a.handleTopicEvent(ctx, sdk.PluginEvent{
		Source: sdk.EventSourceGatewayTopics,
		Type:   sdk.EventTopicVisibilityChanged,
		Data:   visData,
	})
	ws, _, _ = st.GetWorkSession(ctx, "w1")
	if ws.Status != "terminated" {
		t.Fatalf("terminated session should stay terminated, got %+v", ws)
	}
}

func TestEarlyTurnEndAndFailedFreesConcurrencySlot(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "sa.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer func() { _ = st.Close() }()
	ctx := context.Background()

	a := New(nil)
	a.st = st

	// 1. Fast turn.ended arrives BEFORE work session is persisted -> stashed and consumed cleanly.
	earlyData, _ := json.Marshal(sdk.TopicTurnRecord{
		TopicID: "web:main/early-1",
		TurnID:  "turn-early",
		Status:  sdk.TopicTurnStatusDone,
		Reply:   "fast reply",
	})
	a.handleTopicEvent(ctx, sdk.PluginEvent{
		Source: sdk.EventSourceGatewayTopics,
		Type:   sdk.EventTopicTurnEnded,
		Data:   earlyData,
	})
	early, ok := a.consumeEarlyTurnEnd("web:main/early-1")
	if !ok || early.TurnID != "turn-early" {
		t.Fatalf("expected early turn to be stashed, got ok=%v turn=%+v", ok, early)
	}

	// 2. Failed turn sets ws.Status = "failed" and frees active concurrency slot.
	_, _ = st.UpsertWorkSession(ctx, store.WorkSession{
		WorkKey:       "w-fail",
		TopicID:       "web:main/w-fail",
		Title:         "Failing Worker",
		Status:        "running",
		ControlStatus: "active",
	})
	before, _ := st.CountRunningWorkSessions(ctx)
	if before != 1 {
		t.Fatalf("expected 1 active session before failure, got %d", before)
	}
	failData, _ := json.Marshal(sdk.TopicTurnRecord{
		TopicID: "web:main/w-fail",
		TurnID:  "turn-fail",
		Status:  sdk.TopicTurnStatusFailed,
		Error:   "upstream crash",
	})
	a.handleTopicEvent(ctx, sdk.PluginEvent{
		Source: sdk.EventSourceGatewayTopics,
		Type:   sdk.EventTopicTurnEnded,
		Data:   failData,
	})
	ws, found, _ := st.GetWorkSession(ctx, "w-fail")
	if !found || ws.Status != "failed" || ws.ResultSummary != "upstream crash" {
		t.Fatalf("expected failed status and summary, got %+v", ws)
	}
	after, _ := st.CountRunningWorkSessions(ctx)
	if after != 0 {
		t.Fatalf("expected failed session to free concurrency slot, got %d active", after)
	}
}

func TestTriggerFiredMsParsing(t *testing.T) {
	ms := triggerFiredMs(sdk.TriggerFiredEventData{
		FiredAt:   "2027-01-02T10:30:00.123Z",
		PlannedAt: "2027-01-02T10:00:00Z",
	})
	if ms != 1798885800123 {
		t.Fatalf("FiredAt parse = %d, want 1798885800123", ms)
	}
	fallback := triggerFiredMs(sdk.TriggerFiredEventData{
		FiredAt:   "invalid",
		PlannedAt: "2027-01-02T10:00:00Z",
	})
	if fallback != 1798884000000 {
		t.Fatalf("PlannedAt fallback = %d, want 1798884000000", fallback)
	}
	if zero := triggerFiredMs(sdk.TriggerFiredEventData{}); zero != 0 {
		t.Fatalf("empty triggerFiredMs = %d, want 0", zero)
	}
}
