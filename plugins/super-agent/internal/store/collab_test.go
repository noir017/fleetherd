package store

import (
	"context"
	"encoding/json"
	"path/filepath"
	"testing"
)

func TestCollabPolicyResolutionAndInvalidation(t *testing.T) {
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "sa.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() { _ = st.Close() }()
	now := int64(1_700_000_000_000)
	st.SetClock(func() int64 { return now })

	// Global default -> assist.
	depth, scope, err := st.ResolveCollabDepth(ctx, "iteration", "i1", DepthAssist)
	if err != nil || depth != DepthAssist || scope != "global" {
		t.Fatalf("expected global assist, got depth=%q scope=%q err=%v", depth, scope, err)
	}

	// Source default -> manage.
	if _, err := st.SetCollabPolicy(ctx, CollabPolicy{Source: "iteration", TargetRef: "*", Depth: DepthManage}); err != nil {
		t.Fatalf("SetCollabPolicy source: %v", err)
	}
	depth, scope, _ = st.ResolveCollabDepth(ctx, "iteration", "i1", DepthAssist)
	if depth != DepthManage || scope != "source" {
		t.Fatalf("expected source manage, got depth=%q scope=%q", depth, scope)
	}

	// Queue assist & manage actions for i1 and i2.
	a1, created, err := st.EnqueueCollabAction(ctx, CollabAction{
		DedupeKey:     "k-pause",
		Source:        "iteration",
		TargetRef:     "i1",
		Action:        "manage.pause",
		RequiredDepth: DepthManage,
	})
	if err != nil || !created {
		t.Fatalf("EnqueueCollabAction a1: created=%v err=%v", created, err)
	}
	a2, _, err := st.EnqueueCollabAction(ctx, CollabAction{
		DedupeKey:     "k-add",
		Source:        "iteration",
		TargetRef:     "i1",
		Action:        "manage.tasks.add",
		RequiredDepth: DepthAssist,
	})
	if err != nil {
		t.Fatalf("EnqueueCollabAction a2: %v", err)
	}
	a3, _, err := st.EnqueueCollabAction(ctx, CollabAction{
		DedupeKey:     "k-other",
		Source:        "iteration",
		TargetRef:     "i2",
		Action:        "manage.pause",
		RequiredDepth: DepthManage,
	})
	if err != nil {
		t.Fatalf("EnqueueCollabAction a3: %v", err)
	}

	// Enqueue a duty event requiring manage on i1.
	payload, _ := json.Marshal(map[string]any{
		"source":        "iteration",
		"targetRef":     "i1",
		"requiredDepth": DepthManage,
	})
	ev, _, err := st.EnqueueDutyEvent(ctx, DutyEvent{
		DedupeKey: "source:iteration:e1",
		Kind:      "source_event",
		TopicID:   "i1",
		Summary:   "iteration i1 blocked",
		Payload:   payload,
	})
	if err != nil {
		t.Fatalf("EnqueueDutyEvent: %v", err)
	}

	// Lower i1 to observe -> both a1 and a2 invalidated, a3 untouched, duty event dropped.
	if _, err := st.SetCollabPolicy(ctx, CollabPolicy{Source: "iteration", TargetRef: "i1", Depth: DepthObserve}); err != nil {
		t.Fatalf("SetCollabPolicy target: %v", err)
	}
	inv, err := st.InvalidateOutOfScopeActions(ctx, "iteration", "i1", DepthAssist, "downgraded to observe")
	if err != nil {
		t.Fatalf("InvalidateOutOfScopeActions: %v", err)
	}
	if len(inv) != 2 {
		t.Fatalf("expected 2 invalidated actions, got %d", len(inv))
	}
	dropped, err := st.InvalidateOutOfScopeDutyEvents(ctx, "iteration", "i1", DepthAssist)
	if err != nil || len(dropped) != 1 || dropped[0] != ev.ID {
		t.Fatalf("expected duty event %d dropped, got %v err=%v", ev.ID, dropped, err)
	}

	gotA1, _, _ := st.GetCollabAction(ctx, a1.ID)
	gotA2, _, _ := st.GetCollabAction(ctx, a2.ID)
	gotA3, _, _ := st.GetCollabAction(ctx, a3.ID)
	if gotA1.Status != "invalidated" || gotA2.Status != "invalidated" || gotA3.Status != "pending" {
		t.Fatalf("unexpected statuses: a1=%s a2=%s a3=%s", gotA1.Status, gotA2.Status, gotA3.Status)
	}
}

func TestSourceSnapshots(t *testing.T) {
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "sa.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() { _ = st.Close() }()

	snap, err := st.UpsertSourceSnapshot(ctx, SourceSnapshot{
		Source:      "iteration",
		TargetRef:   "i1",
		Status:      "blocked",
		Summary:     "task t2 waiting on t1",
		ReadCmd:     `fleetherd plugin-call iteration manage.view '{"iteration":"i1"}'`,
		ActionEntry: "fleetherd plugin-actions iteration",
		CapturedAt:  1_700_000_000_000,
	})
	if err != nil {
		t.Fatalf("UpsertSourceSnapshot: %v", err)
	}
	if snap.CapturedAtISO != "2023-11-14T22:13:20Z" {
		t.Fatalf("unexpected ISO timestamp: %q", snap.CapturedAtISO)
	}
	got, ok, err := st.GetSourceSnapshot(ctx, "iteration", "i1")
	if err != nil || !ok || got.Status != "blocked" {
		t.Fatalf("GetSourceSnapshot: ok=%v got=%+v err=%v", ok, got, err)
	}
}
