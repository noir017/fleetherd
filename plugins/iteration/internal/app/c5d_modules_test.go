package app

import (
	"context"
	"reflect"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/limits"
	"github.com/noir017/fleetherd/plugins/iteration/internal/reconcile"
	"github.com/noir017/fleetherd/plugins/iteration/internal/runprofile"
)

type orderedStubReconcilers struct {
	order         []string
	landingCalls  int
	limitsCalls   int
	profileCalls  int
}

func (s *orderedStubReconcilers) Name() string { return "stub.landing" }

func (s *orderedStubReconcilers) ReconcileLanding(_ context.Context, _ string) (reconcile.LandingReconcileStats, error) {
	s.landingCalls++
	s.order = append(s.order, "landing")
	return reconcile.LandingReconcileStats{Checked: 1, Finished: 1}, nil
}

func (s *orderedStubReconcilers) ReconcileTriggers(_ context.Context) error {
	s.limitsCalls++
	s.order = append(s.order, "limits")
	return nil
}

func (s *orderedStubReconcilers) ReconcileStartup(_ context.Context) error {
	s.profileCalls++
	s.order = append(s.order, "runprofile")
	return nil
}

func TestC5dReconcileOrderAndSingleC4dLandingPass(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC)
	a := New(Options{Now: func() time.Time { return now }})
	if err := a.initStorage(ctx, t.TempDir()); err != nil {
		t.Fatalf("initStorage: %v", err)
	}
	t.Cleanup(func() { _ = a.closeStorage() })

	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store: %v", err)
	}
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:               "iter-order",
		Title:            "Order Test",
		Status:           domain.IterationRunning,
		MaxConcurrency:   1,
		VerificationMode: domain.VerifyNone,
	}, "ev-iter-order", "human"); err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}

	coord, err := a.ReconcileCoordinator()
	if err != nil {
		t.Fatalf("ReconcileCoordinator: %v", err)
	}
	stub := &orderedStubReconcilers{}
	coord.SetLandingReconciler(stub)
	coord.SetLimitsReconciler(stub)
	coord.SetRunProfileReconciler(stub)

	// Startup pipeline + initC4dLanding should invoke landing reconciliation once (not twice).
	if err := a.startupReconcilePipeline(ctx, nil); err != nil {
		t.Fatalf("startupReconcilePipeline: %v", err)
	}
	if err := a.initC4dLanding(ctx, nil); err != nil {
		t.Fatalf("initC4dLanding: %v", err)
	}
	if stub.landingCalls != 1 {
		t.Fatalf("expected landing reconciler called once on startup, got %d", stub.landingCalls)
	}

	// ReconcileAll runs landing -> limits -> runprofile in deterministic order.
	stub.order = nil
	rep, err := coord.ReconcileAll(ctx, "manual", "order_check")
	if err != nil {
		t.Fatalf("ReconcileAll: %v", err)
	}
	wantOrder := []string{"landing", "limits", "runprofile"}
	if !reflect.DeepEqual(stub.order, wantOrder) {
		t.Fatalf("unexpected reconcile order: got %v, want %v", stub.order, wantOrder)
	}
	if !rep.LimitsReconciled || !rep.RunProfileReconciled || rep.Landing.Checked != 1 {
		t.Fatalf("unexpected reconcile report: %+v", rep)
	}
}

func TestC5dRestartKeepsLimitStoppedAndHumanPausedDistinct(t *testing.T) {
	ctx := context.Background()
	// 02:00 UTC is outside the 09:00-17:00 UTC working window.
	now := time.Date(2026, 12, 29, 2, 0, 0, 0, time.UTC)
	a := New(Options{Now: func() time.Time { return now }})
	if err := a.initStorage(ctx, t.TempDir()); err != nil {
		t.Fatalf("initStorage: %v", err)
	}
	t.Cleanup(func() { _ = a.closeStorage() })

	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store: %v", err)
	}
	rpMgr, err := a.RunProfileManager()
	if err != nil {
		t.Fatalf("RunProfileManager: %v", err)
	}
	limMgr, err := a.LimitsManager()
	if err != nil {
		t.Fatalf("LimitsManager: %v", err)
	}

	seedIter := func(id string, status domain.IterationStatus) {
		if _, err := st.CreateIteration(ctx, domain.Iteration{
			ID:               id,
			Title:            id,
			Status:           status,
			MaxConcurrency:   1,
			VerificationMode: domain.VerifyNone,
		}, "ev-create-"+id, "human"); err != nil {
			t.Fatalf("CreateIteration(%s): %v", id, err)
		}
		if err := st.SaveRoleCandidates(ctx, id, []domain.RoleCandidate{
			{Role: domain.RoleWorker, Ordinal: 1, AgentID: "worker-a"},
		}); err != nil {
			t.Fatalf("SaveRoleCandidates(%s): %v", id, err)
		}
		if _, _, err := st.CreateTask(ctx, domain.Task{
			ID:          "T1",
			IterationID: id,
			Title:       "Ready task",
			Kind:        domain.TaskKindComplete,
			Source:      domain.SourceManual,
			Status:      domain.TaskQueued,
		}, "ev-task-"+id, "human"); err != nil {
			t.Fatalf("CreateTask(%s): %v", id, err)
		}
		win := limits.TimeWindow{
			DaysOfWeek: []int{0, 1, 2, 3, 4, 5, 6},
			Start:      "09:00",
			End:        "17:00",
		}
		if _, err := rpMgr.ApplyPreset(ctx, id, runprofile.PresetChecklist, &runprofile.ProfileOverrides{
			Limits: &limits.Config{
				Timezone: "UTC",
				Windows:  []limits.TimeWindow{win},
			},
		}); err != nil {
			t.Fatalf("ApplyPreset(%s): %v", id, err)
		}
	}

	seedIter("iter-limit", domain.IterationRunning)
	seedIter("iter-human", domain.IterationPausedScheduling)

	coord, err := a.ReconcileCoordinator()
	if err != nil {
		t.Fatalf("ReconcileCoordinator: %v", err)
	}
	rep, err := coord.ReconcileAll(ctx, "startup", "restart_distinct_states")
	if err != nil {
		t.Fatalf("ReconcileAll: %v", err)
	}
	if !rep.LimitsReconciled || !rep.RunProfileReconciled {
		t.Fatalf("expected limits and runprofile reconciled, got %+v", rep)
	}

	// 1. Limit-stopped iteration stays running + waiting_limit, with 0 dispatched sessions.
	limStatus, err := rpMgr.Status(ctx, "iter-limit")
	if err != nil {
		t.Fatalf("Status(iter-limit): %v", err)
	}
	if limStatus.IterationStatus != domain.IterationRunning ||
		limStatus.RuntimeState != runprofile.StateWaitingLimit ||
		limStatus.WaitReason != limits.CodeOutsideTimeWindow ||
		limStatus.LimitsStatus == nil || limStatus.LimitsStatus.HumanPaused || limStatus.LimitsStatus.Allowed {
		t.Fatalf("unexpected limit-stopped status: %+v (limits=%+v)", limStatus, limStatus.LimitsStatus)
	}
	if sessions, _ := st.ListAttemptSessions(ctx, "iter-limit", "T1"); len(sessions) != 0 {
		t.Fatalf("expected 0 sessions for limit-stopped iteration, got %d", len(sessions))
	}

	// 2. Human-paused iteration stays paused_scheduling + paused_human, with 0 dispatched sessions.
	humanStatus, err := rpMgr.Status(ctx, "iter-human")
	if err != nil {
		t.Fatalf("Status(iter-human): %v", err)
	}
	if humanStatus.IterationStatus != domain.IterationPausedScheduling ||
		humanStatus.RuntimeState != runprofile.StatePausedHuman ||
		humanStatus.LimitsStatus == nil || !humanStatus.LimitsStatus.HumanPaused {
		t.Fatalf("unexpected human-paused status: %+v (limits=%+v)", humanStatus, humanStatus.LimitsStatus)
	}
	if sessions, _ := st.ListAttemptSessions(ctx, "iter-human", "T1"); len(sessions) != 0 {
		t.Fatalf("expected 0 sessions for human-paused iteration, got %d", len(sessions))
	}

	// 3. Even if a stale window-resume trigger fires for the human-paused iteration, it stays paused.
	if handled, err := limMgr.HandleTriggerFired(ctx, gatewayplugin.TriggerFiredEventData{
		Key: limits.ResumeTriggerPrefix + "iter-human",
	}); err != nil || !handled {
		t.Fatalf("HandleTriggerFired(iter-human): handled=%v err=%v", handled, err)
	}
	humanAfter, err := rpMgr.Status(ctx, "iter-human")
	if err != nil {
		t.Fatalf("Status(iter-human) after trigger: %v", err)
	}
	if humanAfter.IterationStatus != domain.IterationPausedScheduling || humanAfter.RuntimeState != runprofile.StatePausedHuman {
		t.Fatalf("human-paused iteration must remain paused after trigger, got %+v", humanAfter)
	}
}
