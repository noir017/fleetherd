package scheduler_test

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/dag"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

type fakeClock struct {
	mu  sync.Mutex
	now time.Time
}

func newFakeClock() *fakeClock {
	return &fakeClock{now: time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC)}
}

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

type fakeStarter struct {
	st *store.Store

	mu          sync.Mutex
	calls       []execution.StartAttemptRequest
	failForTask map[string]error
	delay       time.Duration
	topicSeq    atomic.Int64
}

func newFakeStarter(st *store.Store) *fakeStarter {
	return &fakeStarter{
		st:          st,
		failForTask: make(map[string]error),
	}
}

func (f *fakeStarter) StartAttempt(ctx context.Context, req execution.StartAttemptRequest) (*execution.StartAttemptResult, error) {
	if f.delay > 0 {
		time.Sleep(f.delay)
	}
	f.mu.Lock()
	f.calls = append(f.calls, req)
	failErr := f.failForTask[req.TaskID]
	f.mu.Unlock()

	if failErr != nil {
		return nil, failErr
	}

	att, replayed, err := f.st.CreateAttempt(ctx, domain.TaskAttempt{
		IterationID: req.IterationID,
		TaskID:      req.TaskID,
		Role:        domain.RoleWorker,
		AgentID:     req.AgentID,
		Model:       req.Model,
		Thinking:    req.Thinking,
		Status:      domain.AttemptRunning,
		OperationID: req.OperationID,
	}, fmt.Sprintf("evt-att:%s", req.OperationID), "test")
	if err != nil {
		return nil, err
	}
	if replayed {
		if existing, getErr := f.st.GetAttemptSession(ctx, req.IterationID, req.TaskID, att.AttemptNo); getErr == nil {
			return &execution.StartAttemptResult{Session: existing, Replayed: true}, nil
		}
	}

	topicID := fmt.Sprintf("topic-%s-a%d-%d", req.TaskID, att.AttemptNo, f.topicSeq.Add(1))
	sess, _, err := f.st.CreateAttemptSession(ctx, store.AttemptSession{
		IterationID:     req.IterationID,
		TaskID:          req.TaskID,
		AttemptNo:       att.AttemptNo,
		TopicKey:        execution.TopicKeyForAttempt(req.IterationID, req.TaskID, att.AttemptNo),
		AgentID:         req.AgentID,
		Model:           req.Model,
		Thinking:        req.Thinking,
		Host:            req.Host,
		Cwd:             req.Cwd,
		Purpose:         req.Purpose,
		OpenOperationID: "open:" + req.OperationID,
		State:           store.SessionStateOpening,
		ControlStatus:   "active",
	})
	if err != nil {
		return nil, err
	}
	bound, err := f.st.BindAttemptSessionTopic(
		ctx, req.IterationID, req.TaskID, att.AttemptNo,
		topicID, "turn-1", fmt.Sprintf("evt-bind:%s", req.OperationID), "test",
	)
	if err != nil {
		return nil, err
	}
	_ = sess
	return &execution.StartAttemptResult{Session: bound, Replayed: false}, nil
}

func (f *fakeStarter) callCountFor(taskID string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, c := range f.calls {
		if c.TaskID == taskID {
			n++
		}
	}
	return n
}

func (f *fakeStarter) taskOrder() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]string, len(f.calls))
	for i, c := range f.calls {
		out[i] = c.TaskID
	}
	return out
}

func setupTestEnv(t *testing.T, maxConcurrency int) (*store.Store, *fakeClock, *planreview.Manager, *fakeStarter, *scheduler.Manager) {
	t.Helper()
	ctx := context.Background()
	clk := newFakeClock()
	st, err := store.Open(ctx, t.TempDir(), store.Options{Now: clk.Now})
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	it, err := st.CreateIteration(ctx, domain.Iteration{
		ID:               "iter-1",
		Title:            "Test Iteration",
		Direction:        "Ship I10",
		Status:           domain.IterationRunning,
		MaxConcurrency:   maxConcurrency,
		VerificationMode: domain.VerifyNone,
	}, "evt-create-iter", "human:tester")
	if err != nil {
		t.Fatalf("create iteration: %v", err)
	}

	if err := st.SaveRoleCandidates(ctx, it.ID, roles.Flatten(roles.Config{
		Worker: []domain.RoleCandidate{
			{AgentID: "worker-a", Model: "m1"},
			{AgentID: "worker-b", Model: "m2"},
		},
	})); err != nil {
		t.Fatalf("save roles: %v", err)
	}

	pr := planreview.NewManager(st)
	starter := newFakeStarter(st)
	sched := scheduler.NewManager(scheduler.Dependencies{
		Store:      st,
		PlanReview: pr,
		Starter:    starter,
		LeaseTTL:   10 * time.Second,
	})
	return st, clk, pr, starter, sched
}

func addTasksAndApprove(t *testing.T, st *store.Store, pr *planreview.Manager, iterID string, tasks []domain.Task, edges []dag.EdgeInput) {
	t.Helper()
	ctx := context.Background()
	for _, tk := range tasks {
		tk.IterationID = iterID
		if tk.Source == "" {
			tk.Source = domain.SourceManual
		}
		if tk.Kind == "" {
			tk.Kind = domain.TaskKindComplete
		}
		if _, _, err := st.CreateTask(ctx, tk, "evt-task:"+tk.ID, "human:tester"); err != nil {
			t.Fatalf("create task %s: %v", tk.ID, err)
		}
	}
	if len(edges) > 0 {
		if _, err := dag.ApplyUpdate(ctx, st, iterID, dag.GraphUpdate{
			Add: edges,
		}, "evt-edges", "human:tester"); err != nil {
			t.Fatalf("apply edges: %v", err)
		}
	}
	prop, err := pr.ProposeVersion(ctx, planreview.ProposeInput{
		IterationID: iterID,
		CreatedBy:   "human:tester",
	})
	if err != nil {
		t.Fatalf("propose plan: %v", err)
	}
	if prop.Version.Status == store.PlanVersionPendingApproval {
		if _, err := pr.ApproveVersion(ctx, planreview.DecideInput{
			IterationID: iterID,
			VersionNo:   prop.Version.VersionNo,
			HumanActor:  "human:tester",
		}); err != nil {
			t.Fatalf("approve plan: %v", err)
		}
	}
}

func TestPriorityOrderAndSameAgentConcurrency(t *testing.T) {
	ctx := context.Background()
	st, _, pr, starter, sched := setupTestEnv(t, 3)

	addTasksAndApprove(t, st, pr, "iter-1", []domain.Task{
		{ID: "T-low", Title: "Low", Priority: 1},
		{ID: "T-mid-1", Title: "Mid 1", Priority: 5},
		{ID: "T-high", Title: "High", Priority: 10},
		{ID: "T-mid-2", Title: "Mid 2", Priority: 5},
		{ID: "T-mid-3", Title: "Mid 3", Priority: 5},
	}, nil)

	res, err := sched.Wake(ctx, scheduler.WakeRequest{IterationID: "iter-1", Reason: "initial"})
	if err != nil {
		t.Fatalf("wake: %v", err)
	}
	if len(res.Dispatched) != 3 {
		t.Fatalf("expected 3 dispatched, got %d", len(res.Dispatched))
	}

	gotOrder := starter.taskOrder()
	wantOrder := []string{"T-high", "T-mid-1", "T-mid-2"}
	for i, want := range wantOrder {
		if gotOrder[i] != want {
			t.Fatalf("dispatch[%d] = %s, want %s (full order: %v)", i, gotOrder[i], want, gotOrder)
		}
	}
	// Primary worker-a should get all 3 concurrent sessions (pure priority rule).
	for _, d := range res.Dispatched {
		if d.Claim.AgentID != "worker-a" {
			t.Fatalf("expected primary worker-a for %s, got %s", d.Claim.TaskID, d.Claim.AgentID)
		}
	}

	// Verify status snapshot reflects full concurrency and remaining ready queue order.
	status, err := sched.Status(ctx, "iter-1")
	if err != nil {
		t.Fatalf("status: %v", err)
	}
	if status.ActiveCount != 3 || status.AvailableSlots != 0 {
		t.Fatalf("expected active=3 avail=0, got active=%d avail=%d", status.ActiveCount, status.AvailableSlots)
	}
	if len(status.ReadyQueue) != 2 || status.ReadyQueue[0].ID != "T-mid-3" || status.ReadyQueue[1].ID != "T-low" {
		t.Fatalf("unexpected remaining ready queue: %+v", status.ReadyQueue)
	}
}

func TestConcurrentWakeupsNoDuplicateClaims(t *testing.T) {
	ctx := context.Background()
	st, _, pr, starter, sched1 := setupTestEnv(t, 3)
	starter.delay = 10 * time.Millisecond

	// Second independent Manager sharing the same SQLite store (simulates multi-session/process race).
	sched2 := scheduler.NewManager(scheduler.Dependencies{
		Store:      st,
		PlanReview: pr,
		Starter:    starter,
		LeaseTTL:   10 * time.Second,
	})

	addTasksAndApprove(t, st, pr, "iter-1", []domain.Task{
		{ID: "T1", Title: "Task 1", Priority: 5},
		{ID: "T2", Title: "Task 2", Priority: 5},
		{ID: "T3", Title: "Task 3", Priority: 5},
		{ID: "T4", Title: "Task 4", Priority: 1},
	}, nil)

	const goroutines = 12
	var wg sync.WaitGroup
	errs := make(chan error, goroutines)
	for i := 0; i < goroutines; i++ {
		wg.Add(1)
		mgr := sched1
		if i%2 == 1 {
			mgr = sched2
		}
		go func(m *scheduler.Manager) {
			defer wg.Done()
			if _, err := m.Wake(ctx, scheduler.WakeRequest{IterationID: "iter-1", Reason: "concurrent"}); err != nil {
				errs <- err
			}
		}(mgr)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent wake error: %v", err)
	}

	totalStarts := 0
	for _, id := range []string{"T1", "T2", "T3", "T4"} {
		n := starter.callCountFor(id)
		if n > 1 {
			t.Fatalf("task %s was started %d times, want <= 1", id, n)
		}
		totalStarts += n
		claims, err := st.CountDispatchClaims(ctx, "iter-1", id)
		if err != nil {
			t.Fatalf("count claims %s: %v", id, err)
		}
		if claims != n {
			t.Fatalf("task %s claim count %d != start count %d", id, claims, n)
		}
	}
	if totalStarts != 3 {
		t.Fatalf("expected exactly 3 total starts (MaxConcurrency=3), got %d", totalStarts)
	}
}

func TestBlockedBranchDoesNotOccupyConcurrencySlot(t *testing.T) {
	ctx := context.Background()
	st, _, pr, starter, sched := setupTestEnv(t, 2)

	addTasksAndApprove(t, st, pr, "iter-1", []domain.Task{
		{ID: "A", Title: "Upstream failed", Priority: 100},
		{ID: "B", Title: "Downstream blocked by A", Priority: 90},
		{ID: "X", Title: "Manually blocked", Priority: 80},
		{ID: "C", Title: "Independent 1", Priority: 10},
		{ID: "D", Title: "Independent 2", Priority: 5},
	}, []dag.EdgeInput{
		{TaskID: "B", DependsOnTaskID: "A"},
	})

	// Mark A failed and X blocked.
	a, _ := st.GetTask(ctx, "iter-1", "A")
	if _, err := st.UpdateTaskStatus(ctx, "iter-1", "A", a.Version, domain.TaskFailed, "boom", "evt-a-fail", "test"); err != nil {
		t.Fatalf("fail A: %v", err)
	}
	x, _ := st.GetTask(ctx, "iter-1", "X")
	if _, err := st.UpdateTaskStatus(ctx, "iter-1", "X", x.Version, domain.TaskBlocked, "needs_human", "evt-x-blk", "test"); err != nil {
		t.Fatalf("block X: %v", err)
	}

	res, err := sched.Wake(ctx, scheduler.WakeRequest{IterationID: "iter-1"})
	if err != nil {
		t.Fatalf("wake: %v", err)
	}
	if len(res.Dispatched) != 2 {
		t.Fatalf("expected 2 independent tasks dispatched, got %d", len(res.Dispatched))
	}
	order := starter.taskOrder()
	if order[0] != "C" || order[1] != "D" {
		t.Fatalf("expected [C D], got %v", order)
	}
}

func TestImmediateBackfillOnAttemptFinished(t *testing.T) {
	ctx := context.Background()
	st, _, pr, starter, sched := setupTestEnv(t, 2)

	addTasksAndApprove(t, st, pr, "iter-1", []domain.Task{
		{ID: "T1", Title: "Task 1", Priority: 10},
		{ID: "T2", Title: "Task 2", Priority: 9},
		{ID: "T3", Title: "Task 3", Priority: 8},
		{ID: "T4", Title: "Task 4", Priority: 7},
	}, nil)

	res, err := sched.Wake(ctx, scheduler.WakeRequest{IterationID: "iter-1"})
	if err != nil || len(res.Dispatched) != 2 {
		t.Fatalf("initial wake: err=%v dispatched=%d", err, len(res.Dispatched))
	}

	// T1 finishes -> T3 must be dispatched immediately without any timer.
	backfill, err := sched.HandleAttemptFinished(ctx, execution.AttemptFinishedEvent{
		IterationID:   "iter-1",
		TaskID:        "T1",
		AttemptNo:     res.Dispatched[0].AttemptNo,
		AgentID:       "worker-a",
		State:         store.SessionStateSucceeded,
		OutcomeReason: "receipt_succeeded",
	})
	if err != nil {
		t.Fatalf("handle finished T1: %v", err)
	}
	if len(backfill.Dispatched) != 1 || backfill.Dispatched[0].Claim.TaskID != "T3" {
		t.Fatalf("expected immediate backfill of T3, got %+v", backfill.Dispatched)
	}
	t1, _ := st.GetTask(ctx, "iter-1", "T1")
	if t1.Status != domain.TaskPendingAccept {
		t.Fatalf("expected T1 status pending_accept (verify=none), got %s", t1.Status)
	}

	// T2 fails -> T4 must be dispatched immediately and T2 marked failed.
	backfill2, err := sched.HandleAttemptFinished(ctx, execution.AttemptFinishedEvent{
		IterationID:   "iter-1",
		TaskID:        "T2",
		AttemptNo:     res.Dispatched[1].AttemptNo,
		AgentID:       "worker-a",
		State:         store.SessionStateFailed,
		OutcomeReason: "turn_error",
	})
	if err != nil {
		t.Fatalf("handle finished T2: %v", err)
	}
	if len(backfill2.Dispatched) != 1 || backfill2.Dispatched[0].Claim.TaskID != "T4" {
		t.Fatalf("expected immediate backfill of T4, got %+v", backfill2.Dispatched)
	}
	t2, _ := st.GetTask(ctx, "iter-1", "T2")
	if t2.Status != domain.TaskFailed {
		t.Fatalf("expected T2 status failed, got %s", t2.Status)
	}
	if starter.callCountFor("T1") != 1 || starter.callCountFor("T2") != 1 || starter.callCountFor("T3") != 1 || starter.callCountFor("T4") != 1 {
		t.Fatalf("unexpected start counts: %v", starter.taskOrder())
	}
}

func TestSingleActivePlannerLeaseAndExpiryTakeover(t *testing.T) {
	ctx := context.Background()
	st, clk, pr, _, sched := setupTestEnv(t, 2)

	addTasksAndApprove(t, st, pr, "iter-1", []domain.Task{
		{ID: "T1", Title: "Task 1", Priority: 1},
	}, nil)

	// Session A acquires lease for 10s.
	leaseA, err := sched.AcquirePlannerLease(ctx, "iter-1", "planner-A", 10*time.Second)
	if err != nil {
		t.Fatalf("acquire A: %v", err)
	}
	if leaseA.TakenOver {
		t.Fatalf("first acquire should not be takenOver")
	}

	// Session B cannot acquire while A's lease is live.
	if _, err := sched.AcquirePlannerLease(ctx, "iter-1", "planner-B", 10*time.Second); !errors.Is(err, store.ErrPlannerLeaseHeld) {
		t.Fatalf("expected ErrPlannerLeaseHeld for B, got %v", err)
	}

	// Scheduler Wake respects active planner lease and does not dispatch.
	res, err := sched.Wake(ctx, scheduler.WakeRequest{IterationID: "iter-1"})
	if err != nil {
		t.Fatalf("wake while lease held: %v", err)
	}
	if res.LeaseHeldBy != "planner-A" || len(res.Dispatched) != 0 {
		t.Fatalf("expected wake skipped with LeaseHeldBy=planner-A, got %+v", res)
	}

	// Wrong token cannot renew or release.
	if _, err := sched.RenewPlannerLease(ctx, "iter-1", "planner-A", "bad-token", 10*time.Second); !errors.Is(err, store.ErrPlannerLeaseLost) {
		t.Fatalf("expected ErrPlannerLeaseLost on bad token renew, got %v", err)
	}
	if _, err := sched.ReleasePlannerLease(ctx, "iter-1", "planner-A", "bad-token"); !errors.Is(err, store.ErrPlannerLeaseLost) {
		t.Fatalf("expected ErrPlannerLeaseLost on bad token release, got %v", err)
	}

	// Advance 5s and renew A -> still held for another 10s.
	clk.Advance(5 * time.Second)
	if _, err := sched.RenewPlannerLease(ctx, "iter-1", "planner-A", leaseA.Token, 10*time.Second); err != nil {
		t.Fatalf("renew A: %v", err)
	}
	clk.Advance(8 * time.Second)
	if _, err := sched.AcquirePlannerLease(ctx, "iter-1", "planner-B", 10*time.Second); !errors.Is(err, store.ErrPlannerLeaseHeld) {
		t.Fatalf("expected lease still live after renew, got %v", err)
	}

	// Simulate planner-A dying: advance past expiry (total 11s after renew).
	clk.Advance(3 * time.Second)
	leaseB, err := sched.AcquirePlannerLease(ctx, "iter-1", "planner-B", 10*time.Second)
	if err != nil {
		t.Fatalf("takeover by B: %v", err)
	}
	if !leaseB.TakenOver || leaseB.PreviousSessionID != "planner-A" {
		t.Fatalf("expected TakenOver=true previous=planner-A, got %+v", leaseB)
	}

	// Simulate planner-B also dying -> Wake automatically takes over and dispatches T1!
	clk.Advance(11 * time.Second)
	res2, err := sched.Wake(ctx, scheduler.WakeRequest{IterationID: "iter-1"})
	if err != nil {
		t.Fatalf("wake after expiry: %v", err)
	}
	if len(res2.Dispatched) != 1 || res2.Dispatched[0].Claim.TaskID != "T1" {
		t.Fatalf("expected T1 dispatched after lease expiry, got %+v", res2)
	}
}

func TestDispatchGatesAndUnapprovedPlan(t *testing.T) {
	ctx := context.Background()
	st, _, pr, starter, sched := setupTestEnv(t, 2)

	// Create task WITHOUT approving plan -> must be blocked by plan_approval gate.
	if _, _, err := st.CreateTask(ctx, domain.Task{
		IterationID: "iter-1",
		ID:          "T1",
		Title:       "Unapproved task",
		Source:      domain.SourceManual,
		Kind:        domain.TaskKindComplete,
	}, "evt-t1", "human:tester"); err != nil {
		t.Fatalf("create T1: %v", err)
	}

	res, err := sched.Wake(ctx, scheduler.WakeRequest{IterationID: "iter-1"})
	if err != nil {
		t.Fatalf("wake unapproved: %v", err)
	}
	if len(res.Dispatched) != 0 || len(res.Blocked) == 0 || res.Blocked[0].Code != "no_approved_plan" {
		t.Fatalf("expected no_approved_plan block, got %+v", res)
	}

	// Approve v1 (T1), then propose v2 adding T2 under every_change (T2 stays pending_approval).
	if _, err := pr.SetPolicy(ctx, "iter-1", store.PlanReviewEveryChange, "human:tester", "evt-pol"); err != nil {
		t.Fatalf("set policy: %v", err)
	}
	p1, err := pr.ProposeVersion(ctx, planreview.ProposeInput{IterationID: "iter-1", CreatedBy: "human:tester"})
	if err != nil {
		t.Fatalf("propose v1: %v", err)
	}
	if _, err := pr.ApproveVersion(ctx, planreview.DecideInput{IterationID: "iter-1", VersionNo: p1.Version.VersionNo, HumanActor: "human:tester"}); err != nil {
		t.Fatalf("approve v1: %v", err)
	}
	if _, _, err := st.CreateTask(ctx, domain.Task{
		IterationID: "iter-1",
		ID:          "T2",
		Title:       "Pending v2 task",
		Source:      domain.SourceGoal,
		Kind:        domain.TaskKindComplete,
		Priority:    100,
	}, "evt-t2", "agent:manager"); err != nil {
		t.Fatalf("create T2: %v", err)
	}
	if _, err := pr.ProposeVersion(ctx, planreview.ProposeInput{IterationID: "iter-1", CreatedBy: "agent:manager"}); err != nil {
		t.Fatalf("propose v2: %v", err)
	}

	// Register candidate gate rejecting worker-a (simulating I32 quota exhaustion) -> must fall through to worker-b!
	sched.RegisterGate(scheduler.NewGateFunc("quota_guard", func(_ context.Context, gctx scheduler.DispatchGateContext) (scheduler.GateDecision, error) {
		if gctx.Candidate != nil && gctx.Candidate.AgentID == "worker-a" {
			return scheduler.DenyCandidate("quota_exhausted", "worker-a daily quota reached"), nil
		}
		return scheduler.AllowDecision(), nil
	}))

	res2, err := sched.Wake(ctx, scheduler.WakeRequest{IterationID: "iter-1"})
	if err != nil {
		t.Fatalf("wake v1+pending v2: %v", err)
	}
	if len(res2.Dispatched) != 1 || res2.Dispatched[0].Claim.TaskID != "T1" || res2.Dispatched[0].Claim.AgentID != "worker-b" {
		t.Fatalf("expected T1 dispatched to worker-b while T2 waits, got %+v", res2)
	}
	if starter.callCountFor("T2") != 0 {
		t.Fatalf("unapproved T2 should not be dispatched")
	}

	// Register iteration-level gate (simulating I31 time window) -> blocks all new dispatches.
	sched.RegisterGate(scheduler.NewGateFunc("time_window", func(_ context.Context, _ scheduler.DispatchGateContext) (scheduler.GateDecision, error) {
		return scheduler.DenyIteration("outside_time_window", "quiet hours"), nil
	}))
	res3, err := sched.Wake(ctx, scheduler.WakeRequest{IterationID: "iter-1"})
	if err != nil {
		t.Fatalf("wake time_window: %v", err)
	}
	if len(res3.Blocked) == 0 || res3.Blocked[0].Code != "outside_time_window" {
		t.Fatalf("expected outside_time_window block, got %+v", res3)
	}
	sched.UnregisterGate("time_window")

	// Register failing gate -> must fail closed with error.
	sched.RegisterGate(scheduler.NewGateFunc("broken_gate", func(_ context.Context, _ scheduler.DispatchGateContext) (scheduler.GateDecision, error) {
		return scheduler.GateDecision{}, errors.New("budget store offline")
	}))
	if _, err := sched.Wake(ctx, scheduler.WakeRequest{IterationID: "iter-1"}); err == nil {
		t.Fatalf("expected fail-closed error from broken_gate")
	}
}

func TestRestartRecoveryContinuesWithoutDuplicateDispatch(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	clk := newFakeClock()

	// --- First process lifetime ---
	st1, err := store.Open(ctx, dataDir, store.Options{Now: clk.Now})
	if err != nil {
		t.Fatalf("open st1: %v", err)
	}
	if _, err := st1.CreateIteration(ctx, domain.Iteration{
		ID:               "iter-1",
		Title:            "Restart Test",
		Status:           domain.IterationRunning,
		MaxConcurrency:   2,
		VerificationMode: domain.VerifyNone,
	}, "evt-it", "human:tester"); err != nil {
		t.Fatalf("create iter: %v", err)
	}
	if err := st1.SaveRoleCandidates(ctx, "iter-1", roles.Flatten(roles.Config{
		Worker: []domain.RoleCandidate{{AgentID: "worker-a"}},
	})); err != nil {
		t.Fatalf("save roles: %v", err)
	}
	pr1 := planreview.NewManager(st1)
	addTasksAndApprove(t, st1, pr1, "iter-1", []domain.Task{
		{ID: "T1", Title: "In flight across restart", Priority: 10},
		{ID: "T2", Title: "Queued before restart", Priority: 5},
		{ID: "T3", Title: "Finished while down", Priority: 9},
	}, nil)

	starter1 := newFakeStarter(st1)
	sched1 := scheduler.NewManager(scheduler.Dependencies{
		Store:      st1,
		PlanReview: pr1,
		Starter:    starter1,
	})
	// Dispatch T1 and T3 (filling MaxConcurrency=2).
	res1, err := sched1.Wake(ctx, scheduler.WakeRequest{IterationID: "iter-1"})
	if err != nil || len(res1.Dispatched) != 2 {
		t.Fatalf("initial wake: err=%v dispatched=%d", err, len(res1.Dispatched))
	}
	// Simulate T3's attempt session finishing while plugin was crashing (without HandleAttemptFinished running).
	if _, _, err := st1.RecordAttemptReceipt(ctx, store.RecordAttemptReceiptInput{
		IterationID: "iter-1",
		TaskID:      "T3",
		AttemptNo:   res1.Dispatched[1].AttemptNo,
		ReceiptKey:  "rcpt-t3",
		Fingerprint: "fp-t3",
		TopicID:     res1.Dispatched[1].TopicID,
		AgentID:     "worker-a",
		Status:      "succeeded",
		Summary:     "done",
		Actor:       "agent:worker-a",
	}); err != nil {
		t.Fatalf("record receipt T3: %v", err)
	}
	_ = st1.Close()

	// --- Second process lifetime (after restart) ---
	st2, err := store.Open(ctx, dataDir, store.Options{Now: clk.Now})
	if err != nil {
		t.Fatalf("open st2: %v", err)
	}
	defer func() { _ = st2.Close() }()

	pr2 := planreview.NewManager(st2)
	starter2 := newFakeStarter(st2)
	sched2 := scheduler.NewManager(scheduler.Dependencies{
		Store:      st2,
		PlanReview: pr2,
		Starter:    starter2,
	})

	report, err := sched2.Recover(ctx)
	if err != nil {
		t.Fatalf("recover: %v", err)
	}
	if report.ClaimsReattached != 1 || report.ClaimsReleased != 1 || report.TasksDispatched != 1 {
		t.Fatalf("unexpected recover report: %+v", report)
	}
	// T1 (still running) and T3 (already finished) must NOT be re-dispatched.
	if starter2.callCountFor("T1") != 0 || starter2.callCountFor("T3") != 0 {
		t.Fatalf("expected 0 re-dispatches for T1/T3, got T1=%d T3=%d", starter2.callCountFor("T1"), starter2.callCountFor("T3"))
	}
	// T2 (queued) must be dispatched into the freed slot!
	if starter2.callCountFor("T2") != 1 {
		t.Fatalf("expected T2 dispatched once after restart, got %d", starter2.callCountFor("T2"))
	}
}

func TestStartFailureFreesSlotAndDispatchesNextTask(t *testing.T) {
	ctx := context.Background()
	st, _, pr, starter, sched := setupTestEnv(t, 1)
	starter.failForTask["T1"] = errors.New("agent boot timeout")

	addTasksAndApprove(t, st, pr, "iter-1", []domain.Task{
		{ID: "T1", Title: "Broken task", Priority: 10},
		{ID: "T2", Title: "Healthy task", Priority: 5},
	}, nil)

	res, err := sched.Wake(ctx, scheduler.WakeRequest{IterationID: "iter-1"})
	if err != nil {
		t.Fatalf("wake: %v", err)
	}
	if len(res.FailedStarts) != 1 || res.FailedStarts[0].TaskID != "T1" {
		t.Fatalf("expected T1 in FailedStarts, got %+v", res.FailedStarts)
	}
	if len(res.Dispatched) != 1 || res.Dispatched[0].Claim.TaskID != "T2" {
		t.Fatalf("expected T2 immediately dispatched into freed slot, got %+v", res.Dispatched)
	}
	t1, _ := st.GetTask(ctx, "iter-1", "T1")
	if t1.Status != domain.TaskFailed {
		t.Fatalf("expected T1 marked failed, got %s", t1.Status)
	}
}

func TestCrashBetweenClaimAndStartRecoversCleanly(t *testing.T) {
	ctx := context.Background()
	st, _, pr, starter, sched := setupTestEnv(t, 1)

	addTasksAndApprove(t, st, pr, "iter-1", []domain.Task{
		{ID: "T1", Title: "Interrupted claim", Priority: 10},
	}, nil)

	// Simulate crash right after DB claim (before execution.StartAttempt created an attempt).
	if err := st.WithTx(ctx, func(tx *sql.Tx) error {
		_, err := st.CreateDispatchClaimTx(ctx, tx, store.CreateDispatchClaimInput{
			IterationID: "iter-1",
			TaskID:      "T1",
			AgentID:     "worker-a",
			Actor:       "test",
		})
		return err
	}); err != nil {
		t.Fatalf("create dangling claim: %v", err)
	}

	report, err := sched.Recover(ctx)
	if err != nil {
		t.Fatalf("recover: %v", err)
	}
	if report.ClaimsAbandoned != 1 || report.TasksDispatched != 1 {
		t.Fatalf("expected 1 abandoned claim and 1 dispatched task, got %+v", report)
	}
	if starter.callCountFor("T1") != 1 {
		t.Fatalf("expected T1 started exactly once, got %d", starter.callCountFor("T1"))
	}
}

func TestWakeReadsDispatchConfigAfterGates(t *testing.T) {
	ctx := context.Background()
	st, _, pr, starter, sched := setupTestEnv(t, 1)

	addTasksAndApprove(t, st, pr, "iter-1", []domain.Task{
		{ID: "T1", Title: "Config arrives during gate", Priority: 10},
	}, nil)

	var once sync.Once
	sched.RegisterGate(scheduler.NewGateFunc("concurrent_config_write", func(gctxCtx context.Context, gctx scheduler.DispatchGateContext) (scheduler.GateDecision, error) {
		if gctx.Task != nil {
			return scheduler.GateDecision{Allow: true}, nil
		}
		var saveErr error
		once.Do(func() {
			_, saveErr = st.SaveDispatchConfig(gctxCtx, store.DispatchConfig{
				IterationID:       "iter-1",
				Host:              "local",
				Cwd:               "/tmp/late-cwd",
				GrantID:           "grant-late",
				ScopeID:           "scope-late",
				HasApprovedAgents: true,
				ApprovedAgents:    []string{"worker-b"},
			})
		})
		if saveErr != nil {
			return scheduler.GateDecision{}, saveErr
		}
		return scheduler.GateDecision{Allow: true}, nil
	}))

	res, err := sched.Wake(ctx, scheduler.WakeRequest{IterationID: "iter-1"})
	if err != nil {
		t.Fatalf("wake: %v", err)
	}
	if len(res.Dispatched) != 1 {
		t.Fatalf("expected 1 dispatched task, got %+v", res)
	}
	starter.mu.Lock()
	defer starter.mu.Unlock()
	if len(starter.calls) != 1 {
		t.Fatalf("expected 1 StartAttempt call, got %d", len(starter.calls))
	}
	call := starter.calls[0]
	if call.GrantID != "grant-late" || call.ScopeID != "scope-late" || call.Cwd != "/tmp/late-cwd" {
		t.Fatalf("expected fresh DispatchConfig from after gates, got GrantID=%q ScopeID=%q Cwd=%q", call.GrantID, call.ScopeID, call.Cwd)
	}
	if call.AgentID != "worker-b" {
		t.Fatalf("expected approvedAgents=[worker-b] to be applied, got AgentID=%q", call.AgentID)
	}
}
