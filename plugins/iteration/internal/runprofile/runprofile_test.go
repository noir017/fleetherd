package runprofile

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/limits"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planner"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

type fakeClock struct {
	mu  sync.Mutex
	now time.Time
}

func newFakeClock(t time.Time) *fakeClock { return &fakeClock{now: t.UTC()} }
func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}
func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

type fakeTriggerCanceler struct {
	mu        sync.Mutex
	scheduled map[string]time.Time
	cancelled []string
	asked     int
	down      bool
}

func newFakeTriggerCanceler() *fakeTriggerCanceler {
	return &fakeTriggerCanceler{scheduled: make(map[string]time.Time)}
}

func (f *fakeTriggerCanceler) ScheduleResume(_ context.Context, key string, at time.Time, _ map[string]any) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.asked++; f.down {
		return errors.New("gateway does not answer")
	}
	f.scheduled[key] = at
	return nil
}

func (f *fakeTriggerCanceler) CancelResume(_ context.Context, key string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.scheduled, key)
	f.cancelled = append(f.cancelled, key)
	return nil
}

type countingStarter struct {
	mu      sync.Mutex
	st      *store.Store
	started []execution.StartAttemptRequest
}

func (s *countingStarter) StartAttempt(ctx context.Context, req execution.StartAttemptRequest) (*execution.StartAttemptResult, error) {
	s.mu.Lock()
	s.started = append(s.started, req)
	idx := len(s.started)
	s.mu.Unlock()

	task, err := s.st.GetTask(ctx, req.IterationID, req.TaskID)
	if err != nil {
		return nil, err
	}
	if _, err := s.st.UpdateTaskStatus(ctx, req.IterationID, req.TaskID, task.Version, domain.TaskRunning, "", "ev-run:"+req.TaskID+":"+req.OperationID, "scheduler"); err != nil {
		return nil, err
	}
	return &execution.StartAttemptResult{
		Session: store.AttemptSession{
			IterationID: req.IterationID,
			TaskID:      req.TaskID,
			AttemptNo:   idx,
			TopicID:     "topic-" + req.TaskID,
			AgentID:     req.AgentID,
			State:       store.SessionStateRunning,
		},
	}, nil
}

func (s *countingStarter) Count() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.started)
}

type countingPlanner struct {
	mu           sync.Mutex
	planCalls    int
	goalCalls    int
	exploreCalls int
	onPlan       func(ctx context.Context, req planner.TriggerRequest) (planner.TriggerResult, error)
	onGoal       func(ctx context.Context, req planner.TriggerRequest) (planner.TriggerResult, error)
	onExplore    func(ctx context.Context, req planner.TriggerRequest) (planner.TriggerResult, error)
}

func (p *countingPlanner) TriggerPlan(ctx context.Context, req planner.TriggerRequest) (planner.TriggerResult, error) {
	p.mu.Lock()
	p.planCalls++
	fn := p.onPlan
	p.mu.Unlock()
	if fn != nil {
		return fn(ctx, req)
	}
	return planner.TriggerResult{IterationID: req.IterationID, RunKind: planner.RunKindDecompose, Invoked: true}, nil
}

func (p *countingPlanner) TriggerGoalCheck(ctx context.Context, req planner.TriggerRequest) (planner.TriggerResult, error) {
	p.mu.Lock()
	p.goalCalls++
	fn := p.onGoal
	p.mu.Unlock()
	if fn != nil {
		return fn(ctx, req)
	}
	return planner.TriggerResult{IterationID: req.IterationID, RunKind: planner.RunKindGoalCheck, Invoked: true}, nil
}

func (p *countingPlanner) TriggerExplore(ctx context.Context, req planner.TriggerRequest) (planner.TriggerResult, error) {
	p.mu.Lock()
	p.exploreCalls++
	fn := p.onExplore
	p.mu.Unlock()
	if fn != nil {
		return fn(ctx, req)
	}
	return planner.TriggerResult{IterationID: req.IterationID, RunKind: planner.RunKindExplore, Invoked: true}, nil
}

func (p *countingPlanner) TotalCalls() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.planCalls + p.goalCalls + p.exploreCalls
}

type testHarness struct {
	dbPath   string
	st       *store.Store
	clk      *fakeClock
	trigs    *fakeTriggerCanceler
	starter  *countingStarter
	planner  *countingPlanner
	schedMgr *scheduler.Manager
	limMgr   *limits.Manager
	profMgr  *Manager
}

func newHarness(t *testing.T, start time.Time) *testHarness {
	t.Helper()
	dbPath := t.TempDir()
	clk := newFakeClock(start)
	trigs := newFakeTriggerCanceler()
	pl := &countingPlanner{}
	h := &testHarness{
		dbPath:  dbPath,
		clk:     clk,
		trigs:   trigs,
		planner: pl,
	}
	h.open(t)
	t.Cleanup(func() {
		if h.st != nil {
			_ = h.st.Close()
		}
	})
	return h
}

func (h *testHarness) open(t *testing.T) {
	t.Helper()
	st, err := store.Open(context.Background(), h.dbPath, store.Options{Now: h.clk.Now})
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	starter := &countingStarter{st: st}
	if h.starter != nil {
		starter.started = append([]execution.StartAttemptRequest(nil), h.starter.started...)
	}
	schedMgr := scheduler.NewManager(scheduler.Dependencies{
		Store:      st,
		PlanReview: planreview.NewManager(st),
		Starter:    starter,
	})
	limMgr := limits.NewManager(limits.Dependencies{
		Store:    st,
		Triggers: h.trigs,
		Waker:    schedMgr,
		Now:      h.clk.Now,
	})
	schedMgr.RegisterGate(limMgr.DispatchGate())
	profMgr := NewManager(Dependencies{
		Store:    st,
		Limits:   limMgr,
		Waker:    schedMgr,
		Planner:  h.planner,
		Triggers: h.trigs,
		Now:      h.clk.Now,
	})
	h.st = st
	h.starter = starter
	h.schedMgr = schedMgr
	h.limMgr = limMgr
	h.profMgr = profMgr
}

// restart simulates a full plugin process restart: closes SQLite and rebuilds all managers from disk.
func (h *testHarness) restart(t *testing.T) {
	t.Helper()
	if err := h.st.Close(); err != nil {
		t.Fatalf("store.Close: %v", err)
	}
	h.st = nil
	h.open(t)
}

func seedDraftIteration(t *testing.T, ctx context.Context, st *store.Store, iterID, direction string, withManager bool) {
	t.Helper()
	_, err := st.CreateIteration(ctx, domain.Iteration{
		ID:               iterID,
		Title:            "Iter " + iterID,
		Direction:        direction,
		Status:           domain.IterationDraft,
		MaxConcurrency:   2,
		VerificationMode: domain.VerifyNone,
	}, "ev-create:"+iterID, "human:alice")
	if err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}
	cands := []domain.RoleCandidate{
		{Role: domain.RoleWorker, Ordinal: 1, AgentID: "worker-a"},
	}
	if withManager {
		cands = append(cands, domain.RoleCandidate{Role: domain.RoleManager, Ordinal: 1, AgentID: "mgr-a"})
	}
	if err := st.SaveRoleCandidates(ctx, iterID, cands); err != nil {
		t.Fatalf("SaveRoleCandidates: %v", err)
	}
	if _, err := st.SaveDispatchConfig(ctx, store.DispatchConfig{
		IterationID:       iterID,
		Platform:          "webui",
		Channel:           "ch-1",
		Cwd:               "/tmp/work",
		GrantID:           "grant-1",
		ScopeID:           iterID,
		Purpose:           "work",
		HasApprovedAgents: true,
		ApprovedAgents:    []string{"worker-a", "mgr-a"},
	}); err != nil {
		t.Fatalf("SaveDispatchConfig: %v", err)
	}
	pr := planreview.NewManager(st)
	if _, err := pr.SetPolicy(ctx, iterID, store.PlanReviewAuto, "human:alice", "ev-pol:"+iterID); err != nil {
		t.Fatalf("SetPolicy: %v", err)
	}
	if _, err := pr.ProposeVersion(ctx, planreview.ProposeInput{
		IterationID: iterID,
		CreatedBy:   "human:alice",
	}); err != nil {
		t.Fatalf("ProposeVersion: %v", err)
	}
}

func addTask(t *testing.T, ctx context.Context, st *store.Store, iterID, taskID string, source domain.TaskSource, status domain.TaskStatus) {
	t.Helper()
	_, _, err := st.CreateTask(ctx, domain.Task{
		IterationID: iterID,
		ID:          taskID,
		Title:       "Task " + taskID,
		Kind:        domain.TaskKindComplete,
		Source:      source,
		Priority:    10,
		Status:      status,
	}, "ev-task:"+iterID+":"+taskID, "human:alice")
	if err != nil {
		t.Fatalf("CreateTask %s: %v", taskID, err)
	}
	pr := planreview.NewManager(st)
	if _, err := pr.ProposeVersion(ctx, planreview.ProposeInput{
		IterationID: iterID,
		CreatedBy:   "human:alice",
	}); err != nil {
		t.Fatalf("ProposeVersion after %s: %v", taskID, err)
	}
}

func finishTask(t *testing.T, ctx context.Context, st *store.Store, iterID, taskID string, finalStatus domain.TaskStatus) {
	t.Helper()
	claims, err := st.ListActiveDispatchClaims(ctx, iterID)
	if err != nil {
		t.Fatalf("ListActiveDispatchClaims: %v", err)
	}
	released := false
	for _, cl := range claims {
		if cl.TaskID == taskID {
			if _, _, err := st.ReleaseDispatchClaim(ctx, cl.ID, store.ClaimStateReleased, "finished", "", finalStatus, "", "ev-fin:"+iterID+":"+taskID, "worker-a"); err != nil {
				t.Fatalf("ReleaseDispatchClaim: %v", err)
			}
			released = true
		}
	}
	if released {
		return
	}
	task, err := st.GetTask(ctx, iterID, taskID)
	if err != nil {
		t.Fatalf("GetTask %s: %v", taskID, err)
	}
	if _, err := st.UpdateTaskStatus(ctx, iterID, taskID, task.Version, finalStatus, "", "ev-fin:"+iterID+":"+taskID, "worker-a"); err != nil {
		t.Fatalf("UpdateTaskStatus %s->%s: %v", taskID, finalStatus, err)
	}
}

func TestPresetsAreComposableAndManagerRequirementIsConditional(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, time.Date(2026, 7, 1, 9, 0, 0, 0, time.UTC))

	presets := h.profMgr.ListPresets()
	if len(presets) != 4 {
		t.Fatalf("expected 4 presets, got %d", len(presets))
	}

	// 1. Goal preset WITHOUT manager must fail BEFORE start (status stays draft, 0 dispatches).
	seedDraftIteration(t, ctx, h.st, "iter-goal-nomgr", "ship v1", false)
	if _, err := h.profMgr.ApplyPreset(ctx, "iter-goal-nomgr", PresetGoal, nil); err != nil {
		t.Fatalf("ApplyPreset goal: %v", err)
	}
	val, err := h.profMgr.ValidateBeforeStart(ctx, "iter-goal-nomgr")
	if err != nil {
		t.Fatalf("ValidateBeforeStart: %v", err)
	}
	if val.Valid || !val.ManagerRequirement.Required {
		t.Fatalf("expected invalid + manager required, got %+v", val)
	}
	if _, err := h.profMgr.StartIteration(ctx, StartRequest{IterationID: "iter-goal-nomgr", Actor: "human:alice"}); !errors.Is(err, ErrManagerRequired) {
		t.Fatalf("expected ErrManagerRequired before start, got %v", err)
	}
	it, _ := h.st.GetIteration(ctx, "iter-goal-nomgr")
	if it.Status != domain.IterationDraft {
		t.Fatalf("iteration must remain draft when pre-start validation fails, got %s", it.Status)
	}

	// 2. Composable override: turn off goalDecompose & whenGoalAchieved on the same iteration, enable whenQueueDrained -> no longer needs manager!
	p, err := h.profMgr.GetProfile(ctx, "iter-goal-nomgr")
	if err != nil {
		t.Fatalf("GetProfile: %v", err)
	}
	p.Sources.GoalDecompose = false
	p.Stop.WhenGoalAchieved = false
	p.Stop.WhenQueueDrained = true
	if _, err := h.profMgr.SetProfile(ctx, p); err != nil {
		t.Fatalf("SetProfile override: %v", err)
	}
	val2, err := h.profMgr.ValidateBeforeStart(ctx, "iter-goal-nomgr")
	if err != nil || !val2.Valid || val2.ManagerRequirement.Required {
		t.Fatalf("expected valid without manager after editing individual flags, got %+v err=%v", val2, err)
	}

	// 3. Explore preset without direction must fail pre-start validation.
	seedDraftIteration(t, ctx, h.st, "iter-exp-nodir", "", true)
	if _, err := h.profMgr.ApplyPreset(ctx, "iter-exp-nodir", PresetExplore, nil); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput when explore has empty direction, got %v", err)
	}
}

func TestWaitingHumanOrDependencyNeverFalselyCompletes(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, time.Date(2026, 7, 1, 9, 0, 0, 0, time.UTC))
	seedDraftIteration(t, ctx, h.st, "iter-wait", "", false)
	if _, err := h.profMgr.ApplyPreset(ctx, "iter-wait", PresetChecklist, nil); err != nil {
		t.Fatalf("ApplyPreset: %v", err)
	}
	addTask(t, ctx, h.st, "iter-wait", "T1", domain.SourceManual, domain.TaskPendingAccept)
	addTask(t, ctx, h.st, "iter-wait", "T2", domain.SourceManual, domain.TaskQueued)
	if err := h.st.WithTx(ctx, func(tx *sql.Tx) error {
		return h.st.ReplaceEdgesTx(ctx, tx, "iter-wait", []domain.TaskEdge{{IterationID: "iter-wait", TaskID: "T2", DependsOnTaskID: "T1"}})
	}); err != nil {
		t.Fatalf("ReplaceEdgesTx: %v", err)
	}
	startRes, err := h.profMgr.StartIteration(ctx, StartRequest{IterationID: "iter-wait", Actor: "human:alice"})
	if err != nil {
		t.Fatalf("StartIteration: %v", err)
	}
	if startRes.Status != domain.IterationRunning || startRes.Evaluation.Completed {
		t.Fatalf("must not complete while T2 waits on T1(pending_accept), got %+v", startRes)
	}
	if startRes.Evaluation.RuntimeState != StateWaitingHuman || !strings.Contains(startRes.Evaluation.WaitReason, "T1") {
		t.Fatalf("expected waiting_human mentioning T1 when T2 is queued behind human-waiting T1, got %s (%s)", startRes.Evaluation.RuntimeState, startRes.Evaluation.WaitReason)
	}
	if rec, ok, sErr := h.st.GetActiveCompletionSummary(ctx, "iter-wait"); sErr != nil || !ok || rec.StopReason != string(StopReasonWaitingHuman) {
		t.Fatalf("expected active wrap-up stopReason waiting_human, got ok=%v rec=%+v err=%v", ok, rec, sErr)
	}

	// Nothing waits on the human, and T2 is behind a T1 that failed -> must show waiting_dependency.
	finishTask(t, ctx, h.st, "iter-wait", "T1", domain.TaskFailed)
	ev, err := h.profMgr.Evaluate(ctx, "iter-wait", "after_t1_failed")
	if err != nil {
		t.Fatalf("Evaluate: %v", err)
	}
	if ev.Completed || ev.RuntimeState != StateWaitingDependency || !strings.Contains(ev.WaitReason, "T2") {
		t.Fatalf("expected waiting_dependency mentioning T2, got %+v", ev)
	}

	// With T1 cancelled nothing will ever come of it: T2 is done without it.
	finishTask(t, ctx, h.st, "iter-wait", "T1", domain.TaskCancelled)
	if ev, err = h.profMgr.Evaluate(ctx, "iter-wait", "after_cancel_t1"); err != nil || ev.Completed || ev.DispatchedCount != 1 {
		t.Fatalf("expected T2 to be handed out, got %+v, %v", ev, err)
	}
}

func TestChecklistPresetEndToEndWithRestart(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, time.Date(2026, 7, 1, 9, 0, 0, 0, time.UTC))
	seedDraftIteration(t, ctx, h.st, "iter-check", "", false) // no manager!
	if _, err := h.profMgr.ApplyPreset(ctx, "iter-check", PresetChecklist, nil); err != nil {
		t.Fatalf("ApplyPreset: %v", err)
	}
	addTask(t, ctx, h.st, "iter-check", "T1", domain.SourceManual, domain.TaskQueued)
	addTask(t, ctx, h.st, "iter-check", "T2", domain.SourceManual, domain.TaskQueued)
	if err := h.st.WithTx(ctx, func(tx *sql.Tx) error {
		return h.st.ReplaceEdgesTx(ctx, tx, "iter-check", []domain.TaskEdge{{IterationID: "iter-check", TaskID: "T2", DependsOnTaskID: "T1"}})
	}); err != nil {
		t.Fatalf("ReplaceEdgesTx: %v", err)
	}

	// Start: dispatches T1 (T2 waits on T1), 0 manager calls.
	sr, err := h.profMgr.StartIteration(ctx, StartRequest{IterationID: "iter-check", Actor: "human:alice"})
	if err != nil {
		t.Fatalf("StartIteration: %v", err)
	}
	if sr.Evaluation.DispatchedCount != 1 || h.starter.Count() != 1 || h.planner.TotalCalls() != 0 {
		t.Fatalf("expected 1 dispatch, 0 manager calls; got dispatched=%d starter=%d mgr=%d",
			sr.Evaluation.DispatchedCount, h.starter.Count(), h.planner.TotalCalls())
	}

	// Record worker usage for T1, then RESTART mid-run!
	if _, err := h.st.RecordUsage(ctx, domain.UsageRecord{
		IterationID: "iter-check", Scope: domain.UsageScopeWorker, TaskID: "T1",
		DayKey: "2026-07-01", TotalTokens: 1500, IdempotencyKey: "u-t1",
	}); err != nil {
		t.Fatalf("RecordUsage: %v", err)
	}
	h.clk.Advance(10 * time.Minute)
	h.restart(t)

	// ReconcileStartup while T1 is still running: 0 extra dispatches, 0 manager calls.
	if err := h.profMgr.ReconcileStartup(ctx); err != nil {
		t.Fatalf("ReconcileStartup: %v", err)
	}
	if h.starter.Count() != 1 || h.planner.TotalCalls() != 0 {
		t.Fatalf("restart while in-flight must not double-dispatch: starter=%d mgr=%d", h.starter.Count(), h.planner.TotalCalls())
	}

	// Finish T1 -> Evaluate dispatches T2 (total dispatches = 2).
	finishTask(t, ctx, h.st, "iter-check", "T1", domain.TaskAccepted)
	ev2, err := h.profMgr.Evaluate(ctx, "iter-check", "t1_accepted")
	if err != nil {
		t.Fatalf("Evaluate after T1: %v", err)
	}
	if ev2.DispatchedCount != 1 || h.starter.Count() != 2 || ev2.Completed {
		t.Fatalf("expected T2 dispatched (total 2) and not completed, got %+v starter=%d", ev2, h.starter.Count())
	}

	// Finish T2 + usage -> Evaluate naturally completes!
	if _, err := h.st.RecordUsage(ctx, domain.UsageRecord{
		IterationID: "iter-check", Scope: domain.UsageScopeWorker, TaskID: "T2",
		DayKey: "2026-07-01", TotalTokens: 2500, IdempotencyKey: "u-t2",
	}); err != nil {
		t.Fatalf("RecordUsage T2: %v", err)
	}
	finishTask(t, ctx, h.st, "iter-check", "T2", domain.TaskAccepted)
	h.clk.Advance(5 * time.Minute)
	ev3, err := h.profMgr.Evaluate(ctx, "iter-check", "t2_accepted")
	if err != nil {
		t.Fatalf("Evaluate after T2: %v", err)
	}
	if !ev3.Completed || ev3.IterationStatus != domain.IterationCompleted || ev3.Summary == nil {
		t.Fatalf("expected natural completion with summary, got %+v", ev3)
	}
	if ev3.Summary.StopReason != StopReasonQueueDrained || ev3.Summary.SucceededCount != 2 || ev3.Summary.Usage.TotalTokens != 4000 {
		t.Fatalf("unexpected summary: %+v", ev3.Summary)
	}
	if h.starter.Count() != 2 || h.planner.TotalCalls() != 0 {
		t.Fatalf("final counts mismatch: starter=%d mgr=%d", h.starter.Count(), h.planner.TotalCalls())
	}

	// New task after stop on checklist -> rejected!
	dec, err := h.profMgr.HandleNewTaskArrived(ctx, NewTaskArrivedRequest{
		IterationID: "iter-check", Source: domain.SourceManual, TaskID: "T3",
	})
	if err != nil || dec.Allowed || dec.Action != "rejected" {
		t.Fatalf("expected checklist to reject new task after stop, got %+v err=%v", dec, err)
	}
}

func TestGoalPresetEndToEndWithRestart(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, time.Date(2026, 7, 1, 10, 0, 0, 0, time.UTC))
	seedDraftIteration(t, ctx, h.st, "iter-goal", "deliver feature X", true)
	if _, err := h.profMgr.ApplyPreset(ctx, "iter-goal", PresetGoal, nil); err != nil {
		t.Fatalf("ApplyPreset goal: %v", err)
	}

	// Start with 0 tasks -> invokes manager TriggerPlan (1 call).
	sr, err := h.profMgr.StartIteration(ctx, StartRequest{IterationID: "iter-goal", Actor: "human:alice"})
	if err != nil {
		t.Fatalf("StartIteration: %v", err)
	}
	if !sr.Evaluation.ManagerInvoked || sr.Evaluation.RuntimeState != StatePlanning || h.planner.TotalCalls() != 1 {
		t.Fatalf("expected initial TriggerPlan call, got %+v calls=%d", sr.Evaluation, h.planner.TotalCalls())
	}

	// Manager proposes T1 -> Evaluate dispatches T1 (dispatch=1).
	addTask(t, ctx, h.st, "iter-goal", "T1", domain.SourceGoal, domain.TaskQueued)
	ev1, err := h.profMgr.Evaluate(ctx, "iter-goal", "plan_approved")
	if err != nil || ev1.DispatchedCount != 1 {
		t.Fatalf("expected T1 dispatched, got %+v err=%v", ev1, err)
	}

	// Restart mid-run while T1 is running!
	h.clk.Advance(15 * time.Minute)
	h.restart(t)
	if err := h.profMgr.ReconcileStartup(ctx); err != nil {
		t.Fatalf("ReconcileStartup: %v", err)
	}
	if h.starter.Count() != 1 || h.planner.TotalCalls() != 1 {
		t.Fatalf("restart mid-run must not duplicate side effects: starter=%d mgr=%d", h.starter.Count(), h.planner.TotalCalls())
	}

	// T1 accepted -> queue drained -> invokes TriggerGoalCheck (mgr calls=2), does NOT stop yet!
	finishTask(t, ctx, h.st, "iter-goal", "T1", domain.TaskAccepted)
	ev2, err := h.profMgr.Evaluate(ctx, "iter-goal", "t1_accepted")
	if err != nil {
		t.Fatalf("Evaluate goal check: %v", err)
	}
	if ev2.Completed || !ev2.ManagerInvoked || ev2.RuntimeState != StateVerifyingGoal || h.planner.TotalCalls() != 2 {
		t.Fatalf("expected TriggerGoalCheck without premature stop, got %+v calls=%d", ev2, h.planner.TotalCalls())
	}

	// Manager submits evidence-backed GoalAchieved=true in manager_sessions -> Evaluate completes naturally!
	if _, err := h.st.UpsertManagerSession(ctx, store.ManagerSession{
		IterationID:  "iter-goal",
		TopicID:      "topic-mgr-goal",
		TopicKey:     "iter:iter-goal:main",
		AgentID:      "mgr-a",
		GoalAchieved: true,
		GoalSummary:  "feature X verified by T1 tests",
	}); err != nil {
		t.Fatalf("UpsertManagerSession: %v", err)
	}
	ev3, err := h.profMgr.Evaluate(ctx, "iter-goal", "goal_verified")
	if err != nil {
		t.Fatalf("Evaluate after goal achieved: %v", err)
	}
	if !ev3.Completed || ev3.Summary == nil || ev3.Summary.StopReason != StopReasonGoalAchieved {
		t.Fatalf("expected goal_achieved natural stop, got %+v", ev3)
	}
	if h.starter.Count() != 1 || h.planner.TotalCalls() != 2 {
		t.Fatalf("exact counts mismatch: starter=%d mgr=%d", h.starter.Count(), h.planner.TotalCalls())
	}

	// New task after goal completion -> queued_pending_approval (does NOT auto-reopen).
	dec, err := h.profMgr.HandleNewTaskArrived(ctx, NewTaskArrivedRequest{
		IterationID: "iter-goal", Source: domain.SourceManual, TaskID: "T2",
	})
	if err != nil || !dec.Allowed || dec.Reopened || dec.Action != "queued_pending_approval" {
		t.Fatalf("expected queue_pending after goal stop, got %+v err=%v", dec, err)
	}
}

func TestDaemonPresetSleepsWakesOnNewTaskAndSurvivesRestart(t *testing.T) {
	ctx := context.Background()
	start := time.Date(2026, 7, 1, 12, 0, 0, 0, time.UTC)
	h := newHarness(t, start)
	seedDraftIteration(t, ctx, h.st, "iter-daemon", "", false) // no manager!
	deadline := start.Add(2 * time.Hour).UnixMilli()
	if _, err := h.profMgr.ApplyPreset(ctx, "iter-daemon", PresetDaemon, &ProfileOverrides{
		Limits: &limits.Config{Timezone: "UTC", DeadlineAt: deadline},
	}); err != nil {
		t.Fatalf("ApplyPreset daemon: %v", err)
	}

	// Start with 0 tasks -> enters sleeping state, 0 dispatches, 0 manager calls!
	sr, err := h.profMgr.StartIteration(ctx, StartRequest{IterationID: "iter-daemon", Actor: "human:alice"})
	if err != nil {
		t.Fatalf("StartIteration: %v", err)
	}
	if sr.Status != domain.IterationRunning || sr.Evaluation.RuntimeState != StateSleeping || h.starter.Count() != 0 || h.planner.TotalCalls() != 0 {
		t.Fatalf("expected sleeping daemon with 0 calls, got %+v", sr.Evaluation)
	}
	snap1, _ := h.profMgr.Status(ctx, "iter-daemon")
	firstSleepAt := snap1.SleepingSince

	// Advance clock & restart mid-run -> stays sleeping, preserves SleepingSince, 0 side effects!
	h.clk.Advance(30 * time.Minute)
	h.restart(t)
	if err := h.profMgr.ReconcileStartup(ctx); err != nil {
		t.Fatalf("ReconcileStartup: %v", err)
	}
	snap2, _ := h.profMgr.Status(ctx, "iter-daemon")
	if snap2.RuntimeState != StateSleeping || snap2.SleepingSince != firstSleepAt || h.starter.Count() != 0 || h.planner.TotalCalls() != 0 {
		t.Fatalf("expected preserved sleeping state after restart, got %+v", snap2)
	}

	// New external task arrives -> wakes from sleep and dispatches!
	addTask(t, ctx, h.st, "iter-daemon", "EXT-1", domain.SourceExternal, domain.TaskQueued)
	dec, err := h.profMgr.HandleNewTaskArrived(ctx, NewTaskArrivedRequest{
		IterationID: "iter-daemon", Source: domain.SourceExternal, TaskID: "EXT-1", Reason: "webhook",
	})
	if err != nil || !dec.Woken || dec.Action != "woken_from_sleep" || dec.DispatchedCount != 1 {
		t.Fatalf("expected daemon wake+dispatch, got %+v err=%v", dec, err)
	}

	// Task finishes -> goes back to sleep (does NOT stop before deadline).
	finishTask(t, ctx, h.st, "iter-daemon", "EXT-1", domain.TaskAccepted)
	evSleep, err := h.profMgr.Evaluate(ctx, "iter-daemon", "ext1_done")
	if err != nil || evSleep.Completed || evSleep.RuntimeState != StateSleeping {
		t.Fatalf("expected return to sleeping, got %+v err=%v", evSleep, err)
	}

	// Advance past deadline -> naturally stops with deadline_reached!
	h.clk.Advance(2 * time.Hour)
	evStop, err := h.profMgr.Evaluate(ctx, "iter-daemon", "deadline_check")
	if err != nil || !evStop.Completed || evStop.Summary == nil || evStop.Summary.StopReason != StopReasonDeadlineReached {
		t.Fatalf("expected deadline_reached natural stop, got %+v err=%v", evStop, err)
	}

	// Remove deadline and send new task -> daemon's AfterStopReopen reopens completed -> running!
	p, _ := h.profMgr.GetProfile(ctx, "iter-daemon")
	p.Limits.DeadlineAt = 0
	_, _ = h.profMgr.SetProfile(ctx, p)
	addTask(t, ctx, h.st, "iter-daemon", "EXT-2", domain.SourceExternal, domain.TaskQueued)
	decReopen, err := h.profMgr.HandleNewTaskArrived(ctx, NewTaskArrivedRequest{
		IterationID: "iter-daemon", Source: domain.SourceExternal, TaskID: "EXT-2",
	})
	if err != nil || !decReopen.Reopened || decReopen.Action != "reopened" || decReopen.DispatchedCount != 1 {
		t.Fatalf("expected daemon reopen on new task, got %+v err=%v", decReopen, err)
	}
	if h.starter.Count() != 2 || h.planner.TotalCalls() != 0 {
		t.Fatalf("exact daemon counts mismatch: starter=%d mgr=%d", h.starter.Count(), h.planner.TotalCalls())
	}
}

func TestExplorePresetStopsOnMaxTasksAndExhaustedWithRestart(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, time.Date(2026, 7, 1, 14, 0, 0, 0, time.UTC))

	// Case A: Explore stops naturally when MaxTasks is reached (after in-flight drains).
	seedDraftIteration(t, ctx, h.st, "iter-exp-cap", "improve test coverage", true)
	if _, err := h.profMgr.ApplyPreset(ctx, "iter-exp-cap", PresetExplore, &ProfileOverrides{
		Limits: &limits.Config{Timezone: "UTC", MaxTasks: 2},
	}); err != nil {
		t.Fatalf("ApplyPreset explore: %v", err)
	}

	// Start with 0 tasks -> calls TriggerExplore (mgr=1).
	sr, err := h.profMgr.StartIteration(ctx, StartRequest{IterationID: "iter-exp-cap", Actor: "human:alice"})
	if err != nil || !sr.Evaluation.ManagerInvoked || sr.Evaluation.RuntimeState != StateExploring {
		t.Fatalf("expected TriggerExplore on start, got %+v err=%v", sr, err)
	}

	// Manager proposes 2 tasks -> Evaluate dispatches both (dispatches=2).
	addTask(t, ctx, h.st, "iter-exp-cap", "E1", domain.SourceExplore, domain.TaskQueued)
	addTask(t, ctx, h.st, "iter-exp-cap", "E2", domain.SourceExplore, domain.TaskQueued)
	ev1, err := h.profMgr.Evaluate(ctx, "iter-exp-cap", "explore_added")
	if err != nil || ev1.DispatchedCount != 2 {
		t.Fatalf("expected 2 dispatched, got %+v err=%v", ev1, err)
	}

	// Restart mid-run while E1 & E2 are in-flight -> must NOT stop mid-flight!
	h.restart(t)
	if err := h.profMgr.ReconcileStartup(ctx); err != nil {
		t.Fatalf("ReconcileStartup: %v", err)
	}
	itMid, _ := h.st.GetIteration(ctx, "iter-exp-cap")
	if itMid.Status != domain.IterationRunning {
		t.Fatalf("must stay running while in-flight, got %s", itMid.Status)
	}

	// Finish E1 and E2 -> 2/2 MaxTasks reached -> natural stop!
	finishTask(t, ctx, h.st, "iter-exp-cap", "E1", domain.TaskAccepted)
	finishTask(t, ctx, h.st, "iter-exp-cap", "E2", domain.TaskAccepted)
	// Add one failed historical task to verify CompletionSummary reports both succeeded and failed counts.
	addTask(t, ctx, h.st, "iter-exp-cap", "E-FAIL", domain.SourceExplore, domain.TaskFailed)
	evEnd, err := h.profMgr.Evaluate(ctx, "iter-exp-cap", "e2_finished")
	if err != nil || !evEnd.Completed || evEnd.Summary == nil {
		t.Fatalf("expected natural stop on max_tasks, got %+v err=%v", evEnd, err)
	}
	if evEnd.Summary.StopReason != StopReasonTaskLimitReached || evEnd.Summary.SucceededCount != 2 || evEnd.Summary.FailedCount != 1 {
		t.Fatalf("unexpected explore cap summary: %+v", evEnd.Summary)
	}

	// Case B: Explore stops naturally when manager reports noMoreWork (ExploreConsecutiveEmpty >= 1).
	seedDraftIteration(t, ctx, h.st, "iter-exp-empty", "clean dead code", true)
	if _, err := h.profMgr.ApplyPreset(ctx, "iter-exp-empty", PresetExplore, nil); err != nil {
		t.Fatalf("ApplyPreset explore empty: %v", err)
	}
	if _, err := h.profMgr.StartIteration(ctx, StartRequest{IterationID: "iter-exp-empty", Actor: "human:alice"}); err != nil {
		t.Fatalf("StartIteration: %v", err)
	}
	if _, err := h.st.UpsertManagerSession(ctx, store.ManagerSession{
		IterationID:             "iter-exp-empty",
		TopicID:                 "topic-mgr-exp",
		TopicKey:                "iter:iter-exp-empty:main",
		AgentID:                 "mgr-a",
		ExploreConsecutiveEmpty: 1,
	}); err != nil {
		t.Fatalf("UpsertManagerSession: %v", err)
	}
	evExh, err := h.profMgr.Evaluate(ctx, "iter-exp-empty", "no_more_work")
	if err != nil || !evExh.Completed || evExh.Summary == nil || evExh.Summary.StopReason != StopReasonExploreExhausted {
		t.Fatalf("expected explore_exhausted stop, got %+v err=%v", evExh, err)
	}
}

func TestHumanPausedAndTerminatedIsolation(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, time.Date(2026, 7, 1, 16, 0, 0, 0, time.UTC))
	seedDraftIteration(t, ctx, h.st, "iter-iso", "", false)
	if _, err := h.profMgr.ApplyPreset(ctx, "iter-iso", PresetDaemon, nil); err != nil {
		t.Fatalf("ApplyPreset: %v", err)
	}
	if _, err := h.profMgr.StartIteration(ctx, StartRequest{IterationID: "iter-iso", Actor: "human:alice"}); err != nil {
		t.Fatalf("StartIteration: %v", err)
	}

	// Pause by human -> Evaluate stays paused_human, HandleNewTaskArrived defers without waking.
	it, _ := h.st.GetIteration(ctx, "iter-iso")
	it, _ = h.st.UpdateIterationStatus(ctx, "iter-iso", it.Version, domain.IterationPausedScheduling, "ev-pause-iso", "human:alice")
	evP, err := h.profMgr.Evaluate(ctx, "iter-iso", "tick")
	if err != nil || evP.RuntimeState != StatePausedHuman || evP.DispatchedCount != 0 {
		t.Fatalf("expected paused_human with 0 dispatches, got %+v err=%v", evP, err)
	}
	decP, err := h.profMgr.HandleNewTaskArrived(ctx, NewTaskArrivedRequest{IterationID: "iter-iso", Source: domain.SourceExternal, TaskID: "X1"})
	if err != nil || decP.Action != "deferred_human_paused" || decP.Woken {
		t.Fatalf("expected deferred_human_paused, got %+v err=%v", decP, err)
	}

	// Terminate -> HandleNewTaskArrived must reject even though daemon has AfterStopReopen!
	_, _ = h.st.UpdateIterationStatus(ctx, "iter-iso", it.Version, domain.IterationTerminated, "ev-term-iso", "human:alice")
	if _, err := h.profMgr.HandleNewTaskArrived(ctx, NewTaskArrivedRequest{IterationID: "iter-iso", Source: domain.SourceExternal, TaskID: "X2"}); !errors.Is(err, ErrIterationTerminated) {
		t.Fatalf("terminated iteration must never revive on new task, got %v", err)
	}
}

func TestOnCompletedNotifiesExactlyOnce(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, time.Date(2026, 7, 1, 16, 0, 0, 0, time.UTC))
	notifyCount := 0
	var notifiedReason string
	h.profMgr.onCompleted = func(_ context.Context, _ domain.Iteration, summary CompletionSummary) {
		notifyCount++
		notifiedReason = summary.StopReason
	}

	seedDraftIteration(t, ctx, h.st, "iter-notify", "", false)
	addTask(t, ctx, h.st, "iter-notify", "T1", domain.SourceManual, domain.TaskAccepted)
	if _, err := h.profMgr.ApplyPreset(ctx, "iter-notify", PresetChecklist, nil); err != nil {
		t.Fatalf("apply preset: %v", err)
	}
	res, err := h.profMgr.StartIteration(ctx, StartRequest{IterationID: "iter-notify", Actor: "human:alice"})
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	if res.Status != domain.IterationCompleted {
		t.Fatalf("expected completed, got %s", res.Status)
	}
	if notifyCount != 1 || notifiedReason != StopReasonQueueDrained {
		t.Fatalf("expected 1 notification (%s), got count=%d reason=%s", StopReasonQueueDrained, notifyCount, notifiedReason)
	}
	// Re-evaluating must not trigger a second notification.
	if _, err := h.profMgr.Evaluate(ctx, "iter-notify", "recheck"); err != nil {
		t.Fatalf("re-evaluate: %v", err)
	}
	if notifyCount != 1 {
		t.Fatalf("expected notification count to remain 1, got %d", notifyCount)
	}
}

func TestWaitingRecoveryBlocksCompletionUntilRecovered(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 7, 1, 17, 0, 0, 0, time.UTC)
	h := newHarness(t, now)
	notifyCount := 0
	h.profMgr.onCompleted = func(_ context.Context, _ domain.Iteration, _ CompletionSummary) {
		notifyCount++
	}

	seedDraftIteration(t, ctx, h.st, "iter-rec", "", false)
	addTask(t, ctx, h.st, "iter-rec", "T1", domain.SourceManual, domain.TaskAccepted)
	addTask(t, ctx, h.st, "iter-rec", "T2", domain.SourceManual, domain.TaskQueued)
	if _, err := h.profMgr.ApplyPreset(ctx, "iter-rec", PresetChecklist, nil); err != nil {
		t.Fatalf("apply preset: %v", err)
	}

	// Mark T2 waiting for candidate recovery before starting.
	if _, err := h.st.UpsertTaskRecovery(ctx, store.TaskRecoveryRecord{
		IterationID: "iter-rec",
		TaskID:      "T2",
		State:       store.RecoveryStateWaitingCandidates,
		NextRetryAt: now.Add(5 * time.Minute).UnixMilli(),
	}); err != nil {
		t.Fatalf("upsert recovery waiting_candidates: %v", err)
	}

	startRes, err := h.profMgr.StartIteration(ctx, StartRequest{IterationID: "iter-rec", Actor: "human:alice"})
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	if startRes.Status != domain.IterationRunning || notifyCount != 0 {
		t.Fatalf("expected iteration running while T2 waits for recovery, got status=%s notify=%d", startRes.Status, notifyCount)
	}

	// Even if T2 is temporarily TaskFailed while reconciling or handoff_pending, Evaluate must NOT complete.
	t2, err := h.st.GetTask(ctx, "iter-rec", "T2")
	if err != nil {
		t.Fatalf("get T2: %v", err)
	}
	t2, err = h.st.UpdateTaskStatus(ctx, "iter-rec", "T2", t2.Version, domain.TaskFailed, "reconciling", "evt-t2-fail", "test")
	if err != nil {
		t.Fatalf("mark T2 failed: %v", err)
	}
	if _, err := h.st.UpsertTaskRecovery(ctx, store.TaskRecoveryRecord{
		IterationID: "iter-rec",
		TaskID:      "T2",
		State:       store.RecoveryStateReconciling,
	}); err != nil {
		t.Fatalf("upsert recovery reconciling: %v", err)
	}
	evalRec, err := h.profMgr.Evaluate(ctx, "iter-rec", "after_accept_T1")
	if err != nil {
		t.Fatalf("evaluate reconciling: %v", err)
	}
	if evalRec.Completed || evalRec.IterationStatus != domain.IterationRunning || notifyCount != 0 {
		t.Fatalf("reconciling task must block completion, got %+v notify=%d", evalRec, notifyCount)
	}

	// Once T2 hands off, resumes, and is accepted, Evaluate completes the iteration and notifies once.
	if _, err := h.st.UpsertTaskRecovery(ctx, store.TaskRecoveryRecord{
		IterationID: "iter-rec",
		TaskID:      "T2",
		State:       store.RecoveryStateResumed,
	}); err != nil {
		t.Fatalf("upsert recovery resumed: %v", err)
	}
	if _, err := h.st.UpdateTaskStatus(ctx, "iter-rec", "T2", t2.Version, domain.TaskAccepted, "", "evt-t2-acc", "test"); err != nil {
		t.Fatalf("mark T2 accepted: %v", err)
	}
	evalDone, err := h.profMgr.Evaluate(ctx, "iter-rec", "after_accept_T2")
	if err != nil {
		t.Fatalf("evaluate done: %v", err)
	}
	if !evalDone.Completed || evalDone.IterationStatus != domain.IterationCompleted || notifyCount != 1 {
		t.Fatalf("expected completion after failover task accepted, got %+v notify=%d", evalDone, notifyCount)
	}
}

// Started outside its hours it is wakened at the minute they begin, not by whatever looks at it next.
func TestWakenedWhenItsHoursBegin(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, time.Date(2026, 7, 1, 21, 50, 0, 0, time.UTC))
	seedDraftIteration(t, ctx, h.st, "it", "at night", false)
	if _, err := h.profMgr.ApplyPreset(ctx, "it", PresetChecklist, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := h.limMgr.SetConfig(ctx, limits.Config{IterationID: "it", Timezone: "UTC", Windows: []limits.TimeWindow{{Start: "22:00", End: "06:00"}}}); err != nil {
		t.Fatal(err)
	}
	addTask(t, ctx, h.st, "it", "T1", domain.SourceManual, domain.TaskQueued)
	h.trigs.down = true
	if _, err := h.profMgr.StartIteration(ctx, StartRequest{IterationID: "it", Actor: "human:alice"}); err != nil {
		t.Fatal(err)
	}
	look := func() {
		t.Helper()
		if res, err := h.profMgr.Evaluate(ctx, "it", "sweep"); err != nil || res.RuntimeState != StateWaitingLimit {
			t.Fatalf("%+v, %v", res, err)
		}
	}
	h.trigs.down = false
	look()
	begin := time.Date(2026, 7, 1, 22, 0, 0, 0, time.UTC)
	if at := h.trigs.scheduled[limits.ResumeTriggerPrefix+"it"]; !at.Equal(begin) {
		t.Fatalf("to be wakened at %v", h.trigs.scheduled)
	}
	asked := h.trigs.asked
	if look(); h.trigs.asked != asked {
		t.Fatal("asked for the same again")
	}
	h.clk.Advance(10 * time.Minute)
	if res, err := h.profMgr.Evaluate(ctx, "it", "limits_resume"); err != nil || res.DispatchedCount != 1 {
		t.Fatalf("%+v, %v", res, err)
	}
}
