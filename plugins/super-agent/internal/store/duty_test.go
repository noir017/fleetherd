package store

import (
	"context"
	"database/sql"
	"path/filepath"
	"testing"
)

func TestDutyQueueClaimCompleteAndDedupe(t *testing.T) {
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "duty.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	var fakeNow int64 = 1_700_000_000_000
	st.SetClock(func() int64 { return fakeNow })

	ev1, created, err := st.EnqueueDutyEvent(ctx, DutyEvent{
		DedupeKey: "k1",
		Kind:      "focus_turn",
		TopicID:   "web:main/t1",
		Summary:   "first event",
	})
	if err != nil || !created || ev1.ID == 0 {
		t.Fatalf("EnqueueDutyEvent first: ev=%+v created=%v err=%v", ev1, created, err)
	}
	// Same pending dedupeKey must not create a duplicate.
	evDup, created2, err := st.EnqueueDutyEvent(ctx, DutyEvent{
		DedupeKey: "k1",
		Kind:      "focus_turn",
		TopicID:   "web:main/t1",
		Summary:   "duplicate",
	})
	if err != nil || created2 || evDup.ID != ev1.ID {
		t.Fatalf("expected dedupe hit, got ev=%+v created=%v err=%v", evDup, created2, err)
	}

	_, _, err = st.EnqueueDutyEvent(ctx, DutyEvent{
		DedupeKey: "k2",
		Kind:      "schedule_failed",
		Summary:   "nightly job failed",
	})
	if err != nil {
		t.Fatalf("EnqueueDutyEvent second: %v", err)
	}

	claimed, err := st.ClaimPendingDutyEvents(ctx, "batch-1", 10)
	if err != nil || len(claimed) != 2 {
		t.Fatalf("ClaimPendingDutyEvents: len=%d err=%v", len(claimed), err)
	}
	pending, processing, done, err := st.CountDutyEvents(ctx)
	if err != nil || pending != 0 || processing != 2 || done != 0 {
		t.Fatalf("unexpected counts after claim: p=%d proc=%d d=%d err=%v", pending, processing, done, err)
	}

	// Rollback returns items to pending.
	n, err := st.CompleteDutyBatch(ctx, "batch-1", "pending")
	if err != nil || n != 2 {
		t.Fatalf("rollback failed: n=%d err=%v", n, err)
	}
	claimed2, err := st.ClaimPendingDutyEvents(ctx, "batch-2", 10)
	if err != nil || len(claimed2) != 2 {
		t.Fatalf("re-claim failed: len=%d err=%v", len(claimed2), err)
	}
	if _, err := st.CompleteDutyBatch(ctx, "batch-2", "done"); err != nil {
		t.Fatalf("complete failed: %v", err)
	}
	pending, processing, done, _ = st.CountDutyEvents(ctx)
	if pending != 0 || processing != 0 || done != 2 {
		t.Fatalf("unexpected counts after done: p=%d proc=%d d=%d", pending, processing, done)
	}
}

func TestDutyInterventionsAlertsAndReviews(t *testing.T) {
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "duty2.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	_, err = st.UpsertDutyIntervention(ctx, DutyIntervention{
		TargetKey:      "web:main/ord-1",
		NudgeCount:     1,
		LastNudgeAt:    1000,
		QuotaExhausted: true,
		QuotaError:     "rate_limit",
	})
	if err != nil {
		t.Fatalf("UpsertDutyIntervention: %v", err)
	}
	iv, ok, err := st.GetDutyIntervention(ctx, "web:main/ord-1")
	if err != nil || !ok || !iv.QuotaExhausted || iv.NudgeCount != 1 {
		t.Fatalf("GetDutyIntervention: %+v ok=%v err=%v", iv, ok, err)
	}

	_, err = st.UpsertAlertState(ctx, AlertState{
		AlertKey:       "err:build",
		Tier:           "important",
		Summary:        "build failed",
		MergedCount:    2,
		LastNotifiedAt: 5000,
	})
	if err != nil {
		t.Fatalf("UpsertAlertState: %v", err)
	}
	al, ok, err := st.GetAlertState(ctx, "err:build")
	if err != nil || !ok || al.MergedCount != 2 {
		t.Fatalf("GetAlertState: %+v ok=%v err=%v", al, ok, err)
	}

	_, err = st.UpsertReviewSchedule(ctx, ReviewSchedule{
		ReviewKey:    "pr-42",
		TriggerKey:   "super-agent:review:pr-42",
		TriggerID:    "trg_1",
		Kind:         "recheck",
		ScheduleSpec: "+30m",
		Status:       "active",
	})
	if err != nil {
		t.Fatalf("UpsertReviewSchedule: %v", err)
	}
	rev, ok, err := st.GetReviewScheduleByTriggerKey(ctx, "super-agent:review:pr-42")
	if err != nil || !ok || rev.ReviewKey != "pr-42" {
		t.Fatalf("GetReviewScheduleByTriggerKey: %+v ok=%v err=%v", rev, ok, err)
	}
}

func TestPendingNotificationMigrationAndFingerprint(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "legacy.db")

	// Simulate an existing DB created before pending_notifications.state_fingerprint existed.
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("sql.Open: %v", err)
	}
	if _, err := rawDB.Exec(`
		CREATE TABLE pending_notifications (
			alert_key TEXT PRIMARY KEY,
			tier TEXT NOT NULL,
			summary TEXT NOT NULL,
			detail TEXT NOT NULL DEFAULT '',
			topic_id TEXT NOT NULL DEFAULT '',
			title TEXT NOT NULL DEFAULT '',
			operation_id TEXT NOT NULL DEFAULT '',
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		);
		INSERT INTO pending_notifications (alert_key, tier, summary, operation_id, created_at, updated_at)
		VALUES ('legacy-1', 'important', 'Legacy alert', 'op-legacy', 1000, 1000);
	`); err != nil {
		_ = rawDB.Close()
		t.Fatalf("seed legacy db: %v", err)
	}
	_ = rawDB.Close()

	st, err := Open(dbPath)
	if err != nil {
		t.Fatalf("Open migrated db: %v", err)
	}
	defer st.Close()

	items, err := st.ListPendingNotifications(ctx, 10)
	if err != nil || len(items) != 1 || items[0].AlertKey != "legacy-1" || items[0].StateFingerprint != "" {
		t.Fatalf("unexpected migrated items: %+v err=%v", items, err)
	}

	if _, err := st.UpsertPendingNotification(ctx, PendingNotification{
		AlertKey:         "iteration:i1:t1",
		Tier:             "important",
		Summary:          "Task failed v1",
		StateFingerprint: "v1",
		OperationID:      "op-1",
	}); err != nil {
		t.Fatalf("UpsertPendingNotification v1: %v", err)
	}
	if _, err := st.UpsertPendingNotification(ctx, PendingNotification{
		AlertKey:         "iteration:i1:t1",
		Tier:             "important",
		Summary:          "Task blocked v2",
		StateFingerprint: "v2",
		OperationID:      "op-2",
	}); err != nil {
		t.Fatalf("UpsertPendingNotification v2: %v", err)
	}
	items, err = st.ListPendingNotifications(ctx, 10)
	if err != nil || len(items) != 2 {
		t.Fatalf("ListPendingNotifications: %+v err=%v", items, err)
	}
	if items[1].StateFingerprint != "v2" || items[1].OperationID != "op-2" {
		t.Fatalf("expected latest stateFingerprint v2 and op-2, got %+v", items[1])
	}
}
