package recovery

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

type unknownHealthProbe struct{}

func (unknownHealthProbe) CheckAgent(_ context.Context, _ string) (HealthObservation, bool, error) {
	return HealthObservation{}, false, nil
}

type stubDispatcher struct {
	dispatched []DispatchRequest
}

func (d *stubDispatcher) Dispatch(_ context.Context, req DispatchRequest) (DispatchResult, error) {
	d.dispatched = append(d.dispatched, req)
	return DispatchResult{AttemptNo: len(d.dispatched) + 1, TopicID: "topic-" + req.Candidate.AgentID}, nil
}

func TestClassifyProcessCrashAndQuotaExhausted(t *testing.T) {
	cls := Classify(FailureSignal{ErrorMessage: "worker process exited with code 137 (SIGKILL)"})
	if cls.Class != ClassTransient {
		t.Fatalf("expected ClassTransient for exit 137 crash, got %+v", cls)
	}
	cls2 := Classify(FailureSignal{ErrorMessage: "ACP connection closed"})
	if cls2.Class != ClassTransient {
		t.Fatalf("expected ClassTransient for connection closed, got %+v", cls2)
	}
	cls3 := Classify(FailureSignal{ErrorMessage: "429 quota_exhausted"})
	if cls3.Class != ClassAgentQuota {
		t.Fatalf("expected ClassAgentQuota for quota_exhausted, got %+v", cls3)
	}
}

func TestTransientRetriesExhaustedEscalatesToFailoverWhenMultipleCandidates(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(ctx, filepath.Join(t.TempDir(), "rec.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer func() { _ = st.Close() }()

	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:     "iter-f3",
		Title:  "F3",
		Status: domain.IterationRunning,
	}, "evt-create", "test"); err != nil {
		t.Fatalf("create iter: %v", err)
	}
	if _, err := st.ReplaceRoleCandidates(ctx, "iter-f3", []domain.RoleCandidate{
		{IterationID: "iter-f3", Role: domain.RoleWorker, Priority: 1, AgentID: "worker-a"},
		{IterationID: "iter-f3", Role: domain.RoleWorker, Priority: 2, AgentID: "worker-b"},
	}, "evt-roles", "test"); err != nil {
		t.Fatalf("roles: %v", err)
	}
	if _, err := st.CreateTask(ctx, domain.Task{
		ID:          "T1",
		IterationID: "iter-f3",
		Title:       "T1",
		Status:      domain.TaskRunning,
	}, "evt-task", "test"); err != nil {
		t.Fatalf("task: %v", err)
	}

	disp := &stubDispatcher{}
	now := time.Unix(1_700_000_000, 0)
	policy := DefaultPolicy()
	policy.MaxTransientRetries = 2
	mgr := NewManager(Dependencies{
		Store:      st,
		Dispatcher: disp,
		Policy:     &policy,
		Now:        func() time.Time { return now },
	})

	for i := 1; i <= 2; i++ {
		res, err := mgr.HandleFailure(ctx, HandleFailureRequest{
			IterationID: "iter-f3",
			TaskID:      "T1",
			AttemptNo:   i,
			AgentID:     "worker-a",
			Role:        domain.RoleWorker,
			Signal:      FailureSignal{ErrorMessage: "process exited with code 137"},
			Actor:       "test",
		})
		if err != nil {
			t.Fatalf("retry %d: %v", i, err)
		}
		if res.Action != "schedule_retry" {
			t.Fatalf("retry %d: expected schedule_retry, got %s", i, res.Action)
		}
	}

	// 3rd crash exhausts bounded retries and must hand off to worker-b.
	res, err := mgr.HandleFailure(ctx, HandleFailureRequest{
		IterationID: "iter-f3",
		TaskID:      "T1",
		AttemptNo:   3,
		AgentID:     "worker-a",
		Role:        domain.RoleWorker,
		Signal:      FailureSignal{ErrorMessage: "process exited with code 137"},
		Actor:       "test",
	})
	if err != nil {
		t.Fatalf("failover call: %v", err)
	}
	if res.Action != "handoff" || res.NextCandidate == nil || res.NextCandidate.AgentID != "worker-b" {
		t.Fatalf("expected handoff to worker-b, got %+v", res)
	}
	if len(disp.dispatched) != 1 || disp.dispatched[0].Candidate.AgentID != "worker-b" {
		t.Fatalf("expected dispatch to worker-b, got %+v", disp.dispatched)
	}
}

func TestTickRecoveryAllowsCanaryWhenHealthProbeUnknown(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(ctx, filepath.Join(t.TempDir(), "canary.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer func() { _ = st.Close() }()

	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:     "iter-c",
		Title:  "Canary",
		Status: domain.IterationRunning,
	}, "evt-create", "test"); err != nil {
		t.Fatalf("create iter: %v", err)
	}
	if _, err := st.ReplaceRoleCandidates(ctx, "iter-c", []domain.RoleCandidate{
		{IterationID: "iter-c", Role: domain.RoleWorker, Priority: 1, AgentID: "worker-a"},
	}, "evt-roles", "test"); err != nil {
		t.Fatalf("roles: %v", err)
	}
	if _, err := st.CreateTask(ctx, domain.Task{
		ID:          "T1",
		IterationID: "iter-c",
		Title:       "T1",
		Status:      domain.TaskQueued,
	}, "evt-task", "test"); err != nil {
		t.Fatalf("task: %v", err)
	}

	now := time.Unix(1_700_000_000, 0)
	disp := &stubDispatcher{}
	mgr := NewManager(Dependencies{
		Store:      st,
		Health:     unknownHealthProbe{},
		Dispatcher: disp,
		Now:        func() time.Time { return now },
	})

	// Put task into waiting_candidates via 429 on sole candidate.
	res, err := mgr.HandleFailure(ctx, HandleFailureRequest{
		IterationID: "iter-c",
		TaskID:      "T1",
		AttemptNo:   1,
		AgentID:     "worker-a",
		Role:        domain.RoleWorker,
		Signal:      FailureSignal{ErrorMessage: "429 quota_exhausted"},
		Actor:       "test",
	})
	if err != nil || res.Action != "waiting_all_candidates_unavailable" {
		t.Fatalf("expected waiting_all_candidates_unavailable, got %+v err=%v", res, err)
	}

	// Expire cooldown and tick with unknownHealthProbe -> must dispatch canary.
	_, _ = st.UpsertAgentHealth(ctx, store.AgentHealthRecord{
		AgentID:       "worker-a",
		Status:        string(roles.AgentQuotaExhausted),
		Reason:        "quota_exhausted",
		CooldownUntil: now.Add(-time.Second).UnixMilli(),
		NextCheckAt:   now.Add(-time.Second).UnixMilli(),
	})

	tickRes, err := mgr.TickRecovery(ctx, "iter-c", nil)
	if err != nil {
		t.Fatalf("tick recovery: %v", err)
	}
	if len(tickRes.ResumedTasks) != 1 || tickRes.ResumedTasks[0] != "T1" {
		t.Fatalf("expected T1 resumed via canary when probe returns known=false, got %+v", tickRes)
	}
}
