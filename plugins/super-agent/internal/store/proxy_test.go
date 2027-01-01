package store

import (
	"context"
	"path/filepath"
	"testing"
)

func TestProxyAuditAndPresenceState(t *testing.T) {
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "sa.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	allow := true
	rec := ProxyAuditRecord{
		AuditID:   "aud-1",
		RequestID: "req-1",
		TopicID:   "t-1",
		AgentID:   "claude",
		Mode:      "duty_proxy",
		Decision:  "allow_once",
		OptionID:  "opt-allow",
		Allows:    &allow,
		Decider:   "duty",
		Reason:    "safe read-only tool",
		Outcome:   "settled",
		At:        2000,
	}
	if err := st.RecordProxyAudit(ctx, rec); err != nil {
		t.Fatalf("RecordProxyAudit: %v", err)
	}
	// Idempotent insert by auditId.
	if err := st.RecordProxyAudit(ctx, rec); err != nil {
		t.Fatalf("RecordProxyAudit duplicate: %v", err)
	}
	list, err := st.ListProxyAuditsSince(ctx, 1000, 10)
	if err != nil || len(list) != 1 || list[0].RequestID != "req-1" || list[0].Allows == nil || !*list[0].Allows {
		t.Fatalf("ListProxyAuditsSince: %+v err=%v", list, err)
	}

	ps := PresenceState{
		Offline:                  true,
		OfflineEnteredAt:         1800_000,
		LastActivityAt:           100_000,
		LastSource:               "webui",
		LastPlatform:             "web",
		HandoverSentForOfflineAt: 0,
	}
	if err := st.SavePresenceState(ctx, ps); err != nil {
		t.Fatalf("SavePresenceState: %v", err)
	}
	got, err := st.GetPresenceState(ctx)
	if err != nil || !got.Offline || got.OfflineEnteredAt != 1800_000 {
		t.Fatalf("GetPresenceState: %+v err=%v", got, err)
	}

	// RevokePendingPermissionProxyEvents only drops permission_proxy items, leaving other duty events pending.
	_, _, _ = st.EnqueueDutyEvent(ctx, DutyEvent{DedupeKey: "perm_proxy:req-1", Kind: "permission_proxy", TopicID: "t-1", Summary: "p1"})
	_, _, _ = st.EnqueueDutyEvent(ctx, DutyEvent{DedupeKey: "patrol:t-2:1", Kind: "patrol_delta", TopicID: "t-2", Summary: "delta"})
	revoked, err := st.RevokePendingPermissionProxyEvents(ctx)
	if err != nil || revoked != 1 {
		t.Fatalf("RevokePendingPermissionProxyEvents = %d, err=%v", revoked, err)
	}
	pending, _, _, _ := st.CountDutyEvents(ctx)
	if pending != 1 {
		t.Fatalf("expected 1 non-proxy duty event remaining, got %d", pending)
	}
}
