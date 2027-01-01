package store

import (
	"context"
	"path/filepath"
	"testing"
)

func TestTopicIDEquivalence(t *testing.T) {
	if !SameTopicID("web:main/th-1", "web#main#th-1") {
		t.Fatalf("expected web:main/th-1 and web#main#th-1 to match")
	}
	if !SameTopicID("web:main", "web#main") {
		t.Fatalf("expected web:main and web#main to match")
	}
	if SameTopicID("web:main/th-1", "web#main#th-2") {
		t.Fatalf("different threads must not match")
	}
	if CanonicalConversationKey("web:main/th-1") != "web#main#th-1" {
		t.Fatalf("unexpected canonical key: %q", CanonicalConversationKey("web:main/th-1"))
	}
	aliases := TopicIDAliases("web#main#th-1")
	if len(aliases) != 2 || aliases[0] != "web#main#th-1" || aliases[1] != "web:main/th-1" {
		t.Fatalf("unexpected aliases: %v", aliases)
	}
}

func TestWatchLegacyRowsAndDeduplication(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() { _ = st.Close() }()
	ctx := context.Background()

	// Simulate a legacy row stored with web:main/<id> and empty conversation_key.
	_, err = st.db.ExecContext(ctx, `
		INSERT INTO watches (
			topic_id, conversation_key, work_id, level, source_topic_id, topic_link,
			agent_id, cwd, title, status, last_message_id, reported_at, report_receipt, created_at, updated_at
		) VALUES ('web:main/legacy-1', '', 'work-legacy', 'focus', 'web:main/primary', '?t=legacy-1', 'worker', '/tmp', 'Legacy', 'active', 3, 0, '', 100, 100)
	`)
	if err != nil {
		t.Fatalf("insert legacy row: %v", err)
	}

	// Lookup using web#main#<id> must hit the legacy row.
	got, ok, err := st.GetWatch(ctx, "web#main#legacy-1")
	if err != nil || !ok || got.TopicID != "web:main/legacy-1" {
		t.Fatalf("GetWatch by conversation key failed: ok=%v err=%v got=%+v", ok, err, got)
	}

	// Upsert using web#main#<id> must update in place without creating a duplicate row.
	updated, created, err := st.UpsertWatch(ctx, WatchRecord{
		TopicID: "web#main#legacy-1",
		Level:   "focus",
		Status:  "active",
	})
	if err != nil || created {
		t.Fatalf("UpsertWatch expected update (created=false), got created=%v err=%v", created, err)
	}
	if updated.ConversationKey != "web#main#legacy-1" || updated.LastMessageID != 3 {
		t.Fatalf("unexpected updated watch: %+v", updated)
	}
	all, err := st.ListWatches(ctx, "", 20)
	if err != nil || len(all) != 1 {
		t.Fatalf("expected 1 watch row, got %d (err=%v)", len(all), err)
	}

	// Simulate pre-existing duplicate rows (both formats) and verify UpsertWatch collapses them into 1.
	_, err = st.db.ExecContext(ctx, `
		INSERT INTO watches (
			topic_id, conversation_key, work_id, level, source_topic_id, topic_link,
			agent_id, cwd, title, status, last_message_id, reported_at, report_receipt, created_at, updated_at
		) VALUES ('web#main#legacy-1', 'web#main#legacy-1', '', 'focus', '', '', '', '', '', 'active', 9, 0, '', 200, 200)
	`)
	if err != nil {
		t.Fatalf("insert duplicate row: %v", err)
	}
	merged, _, err := st.UpsertWatch(ctx, WatchRecord{TopicID: "web:main/legacy-1", Status: "active"})
	if err != nil {
		t.Fatalf("merge UpsertWatch: %v", err)
	}
	if merged.LastMessageID != 9 {
		t.Fatalf("expected merged LastMessageID=9, got %d", merged.LastMessageID)
	}
	all, err = st.ListWatches(ctx, "", 20)
	if err != nil || len(all) != 1 {
		t.Fatalf("expected duplicate row removed (1 left), got %d (err=%v)", len(all), err)
	}

	// MarkWatchCompleted using web#main#<id> must transition the row and return changed=true only once.
	comp, changed, err := st.MarkWatchCompleted(ctx, "web#main#legacy-1", 12, "report:work-legacy")
	if err != nil || !changed || comp.Status != "completed" {
		t.Fatalf("MarkWatchCompleted first call: changed=%v status=%s err=%v", changed, comp.Status, err)
	}
	_, changed2, err := st.MarkWatchCompleted(ctx, "web:main/legacy-1", 12, "report:work-legacy")
	if err != nil || changed2 {
		t.Fatalf("MarkWatchCompleted second call must be idempotent: changed=%v err=%v", changed2, err)
	}
}

func TestCrossFormatLookupsAcrossTables(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() { _ = st.Close() }()
	ctx := context.Background()

	// DutyIntervention: quota recorded under web#main#ord-1 must block lookup via web:main/ord-1.
	if _, err := st.UpsertDutyIntervention(ctx, DutyIntervention{
		TargetKey:      "web#main#ord-1",
		QuotaExhausted: true,
		QuotaError:     "429",
	}); err != nil {
		t.Fatalf("UpsertDutyIntervention: %v", err)
	}
	iv, ok, err := st.GetDutyIntervention(ctx, "web:main/ord-1")
	if err != nil || !ok || !iv.QuotaExhausted {
		t.Fatalf("GetDutyIntervention cross-format failed: ok=%v iv=%+v err=%v", ok, iv, err)
	}
	// Updating via web:main/ord-1 must not create a second row.
	iv.TargetKey = "web:main/ord-1"
	iv.NudgeCount = 1
	if _, err := st.UpsertDutyIntervention(ctx, iv); err != nil {
		t.Fatalf("UpsertDutyIntervention alias: %v", err)
	}
	ivs, err := st.ListDutyInterventions(ctx, 20)
	if err != nil || len(ivs) != 1 {
		t.Fatalf("expected 1 duty_interventions row, got %d (err=%v)", len(ivs), err)
	}

	// WorkSession: stored with web#main#work-1, looked up via web:main/work-1.
	if _, err := st.UpsertWorkSession(ctx, WorkSession{
		WorkKey: "wk-1",
		TopicID: "web#main#work-1",
		Status:  "running",
	}); err != nil {
		t.Fatalf("UpsertWorkSession: %v", err)
	}
	ws, ok, err := st.GetWorkSessionByTopicID(ctx, "web:main/work-1")
	if err != nil || !ok || ws.WorkKey != "wk-1" {
		t.Fatalf("GetWorkSessionByTopicID cross-format failed: ok=%v ws=%+v err=%v", ok, ws, err)
	}

	// CollabPolicy & SourceSnapshot cross-format lookup.
	if _, err := st.SetCollabPolicy(ctx, CollabPolicy{
		Source:    "topics",
		TargetRef: "web:main/ext-1",
		Depth:     DepthOff,
	}); err != nil {
		t.Fatalf("SetCollabPolicy: %v", err)
	}
	depth, scope, err := st.ResolveCollabDepth(ctx, "topics", "web#main#ext-1", DepthAssist)
	if err != nil || depth != DepthOff || scope != "target" {
		t.Fatalf("ResolveCollabDepth cross-format: depth=%s scope=%s err=%v", depth, scope, err)
	}
	if _, err := st.UpsertSourceSnapshot(ctx, SourceSnapshot{
		Source:    "topics",
		TargetRef: "web:main/ext-1",
		Status:    "ok",
		Summary:   "healthy",
	}); err != nil {
		t.Fatalf("UpsertSourceSnapshot: %v", err)
	}
	snap, ok, err := st.GetSourceSnapshot(ctx, "topics", "web#main#ext-1")
	if err != nil || !ok || snap.Summary != "healthy" {
		t.Fatalf("GetSourceSnapshot cross-format: ok=%v snap=%+v err=%v", ok, snap, err)
	}
}
