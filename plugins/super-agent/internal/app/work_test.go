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
