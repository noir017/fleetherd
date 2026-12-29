package store

import (
	"context"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

func TestRecoveryStore_AgentHealthAndTaskRecoveryLifecycle(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC)
	st, err := Open(ctx, t.TempDir(), Options{Now: func() time.Time { return now }})
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ver, err := st.SchemaVersion(ctx)
	if err != nil {
		t.Fatalf("schema version: %v", err)
	}
	if ver < 30 {
		t.Fatalf("expected schema version >= 30, got %d", ver)
	}

	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID: "iter-r1", Title: "Recovery test", Status: domain.IterationRunning, MaxConcurrency: 2,
	}, "evt-iter-r1", "tester"); err != nil {
		t.Fatalf("create iteration: %v", err)
	}
	if _, _, err := st.CreateTask(ctx, domain.Task{
		IterationID: "iter-r1", ID: "t-1", Title: "Task 1", Source: domain.SourceManual, Status: domain.TaskRunning,
	}, "evt-t1", "tester"); err != nil {
		t.Fatalf("create task: %v", err)
	}

	// Agent health upsert, probe lock, and list.
	coolUntil := now.Add(5 * time.Minute).UnixMilli()
	h, err := st.UpsertAgentHealth(ctx, AgentHealthRecord{
		AgentID:       "worker-a",
		Status:        "quota_exhausted",
		Reason:        "limit",
		CooldownUntil: coolUntil,
		NextCheckAt:   coolUntil,
	})
	if err != nil {
		t.Fatalf("upsert agent health: %v", err)
	}
	if h.Status != "quota_exhausted" || h.CooldownUntil != coolUntil {
		t.Fatalf("unexpected health: %+v", h)
	}

	// Claim probe lock before cooldown expires -> rejected.
	ok, err := st.ClaimAgentProbeLock(ctx, "worker-a", "t-1", now.UnixMilli())
	if err != nil || ok {
		t.Fatalf("expected probe lock denied before cooldown, ok=%v err=%v", ok, err)
	}
	// Claim after cooldown expires -> first succeeds, second fails (single canary).
	ok1, err := st.ClaimAgentProbeLock(ctx, "worker-a", "t-1", coolUntil)
	if err != nil || !ok1 {
		t.Fatalf("expected first probe lock acquired, ok=%v err=%v", ok1, err)
	}
	ok2, err := st.ClaimAgentProbeLock(ctx, "worker-a", "t-2", coolUntil)
	if err != nil || ok2 {
		t.Fatalf("expected second probe lock denied while first in flight, ok=%v err=%v", ok2, err)
	}

	// Task recovery: what is written is what is read, by state.
	rec, err := st.UpsertTaskRecovery(ctx, TaskRecoveryRecord{
		IterationID: "iter-r1",
		TaskID:      "t-1",
		State:       RecoveryStateWaitingCandidates,
		ResumeToken: "tok-1",
	})
	if err != nil {
		t.Fatalf("upsert task recovery: %v", err)
	}
	if rec.Version != 1 {
		t.Fatalf("expected version 1, got %d", rec.Version)
	}

	waiting, err := st.ListTaskRecoveriesByState(ctx, "iter-r1", RecoveryWaitingStates...)
	if err != nil || len(waiting) != 1 || waiting[0].Stage != RecoveryStageWork {
		t.Fatalf("waiting: %+v %v", waiting, err)
	}
	rec.State, rec.Stage, rec.TriedAgentsJSON = RecoveryStateResumed, RecoveryStageReview, `["a"]`
	if _, err := st.UpsertTaskRecovery(ctx, rec); err != nil {
		t.Fatal(err)
	}
	if got, err := st.GetTaskRecovery(ctx, "iter-r1", "t-1"); err != nil || got.Stage != RecoveryStageReview || got.TriedAgentsJSON != `["a"]` || got.Version != 2 {
		t.Fatalf("read back: %+v %v", got, err)
	}
	if waiting, err := st.ListTaskRecoveriesByState(ctx, "iter-r1", RecoveryWaitingStates...); err != nil || len(waiting) != 0 {
		t.Fatalf("resumed, still listed as waiting: %+v %v", waiting, err)
	}

	// Audit log idempotency.
	replayed, err := st.RecordRecoveryAudit(ctx, RecoveryAuditEntry{
		ID: "aud-1", IterationID: "iter-r1", TaskID: "t-1", Action: "wait_all_unavailable",
	})
	if err != nil || replayed {
		t.Fatalf("first audit should not be replayed: replayed=%v err=%v", replayed, err)
	}
	replayed, err = st.RecordRecoveryAudit(ctx, RecoveryAuditEntry{
		ID: "aud-1", IterationID: "iter-r1", TaskID: "t-1", Action: "wait_all_unavailable",
	})
	if err != nil || !replayed {
		t.Fatalf("second audit should be replayed: replayed=%v err=%v", replayed, err)
	}
}
