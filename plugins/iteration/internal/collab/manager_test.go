package collab

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/lifecycle"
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
	c.now = c.now.Add(d)
	c.mu.Unlock()
}

type fakeGrantReader struct {
	mu     sync.Mutex
	grants map[string]gatewayplugin.ScopeGrant
}

func (f *fakeGrantReader) GetScopeGrant(_ context.Context, p gatewayplugin.GetScopeGrantParams) (gatewayplugin.GetScopeGrantResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	g, ok := f.grants[p.GrantID]
	if !ok {
		return gatewayplugin.GetScopeGrantResult{}, errors.New("grant not found")
	}
	return gatewayplugin.GetScopeGrantResult{Grant: g}, nil
}

type fakeEventBridge struct {
	mu         sync.Mutex
	published  []gatewayplugin.ServicePublishParams
	revoked    []gatewayplugin.ServiceRevokeParams
	publishErr error
}

func (f *fakeEventBridge) PublishServiceEvent(_ context.Context, p gatewayplugin.ServicePublishParams, _ ...gatewayplugin.CallOptions) (gatewayplugin.ServicePublishResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.publishErr != nil {
		return gatewayplugin.ServicePublishResult{}, f.publishErr
	}
	f.published = append(f.published, p)
	return gatewayplugin.ServicePublishResult{ID: p.ID, Cursor: "cur-1"}, nil
}

func (f *fakeEventBridge) RevokeServiceSubscriptions(_ context.Context, p gatewayplugin.ServiceRevokeParams, _ ...gatewayplugin.CallOptions) (gatewayplugin.ServiceRevokeResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.revoked = append(f.revoked, p)
	return gatewayplugin.ServiceRevokeResult{Revoked: 1}, nil
}

type fakeWaker struct {
	mu    sync.Mutex
	calls []scheduler.WakeRequest
}

func (f *fakeWaker) Wake(_ context.Context, req scheduler.WakeRequest) (scheduler.WakeResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, req)
	return scheduler.WakeResult{IterationID: req.IterationID}, nil
}

type testEnv struct {
	st     *store.Store
	clk    *fakeClock
	lc     *lifecycle.Manager
	grants *fakeGrantReader
	events *fakeEventBridge
	waker  *fakeWaker
	mgr    *Manager
}

func newTestEnv(t *testing.T) *testEnv {
	t.Helper()
	clk := newFakeClock()
	st, err := store.Open(context.Background(), t.TempDir(), store.Options{Now: clk.Now})
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	waker := &fakeWaker{}
	lc := lifecycle.NewManager(lifecycle.Dependencies{
		Store:     st,
		Scheduler: waker,
		Now:       clk.Now,
	})
	grants := &fakeGrantReader{grants: map[string]gatewayplugin.ScopeGrant{
		"grant-1": {GrantID: "grant-1", ScopeID: "iter-1", ApprovedBy: "alice"},
	}}
	events := &fakeEventBridge{}
	mgr := NewManager(Dependencies{
		Store:             st,
		Lifecycle:         lc,
		Scheduler:         waker,
		Grants:            grants,
		Events:            events,
		Now:               clk.Now,
		StallThreshold:    30 * time.Minute,
		StallCooldown:     30 * time.Minute,
		StatusMinInterval: 15 * time.Second,
		DecisionCooldown:  5 * time.Minute,
	})
	return &testEnv{
		st:     st,
		clk:    clk,
		lc:     lc,
		grants: grants,
		events: events,
		waker:  waker,
		mgr:    mgr,
	}
}

func seedRunningIteration(t *testing.T, env *testEnv, id string) {
	t.Helper()
	ctx := context.Background()
	if _, err := env.st.CreateIteration(ctx, domain.Iteration{
		ID:        id,
		Title:     "Iteration " + id,
		Direction: "Ship clean features",
		Status:    domain.IterationRunning,
	}, "evt-create-"+id, "alice"); err != nil {
		t.Fatalf("create iteration %s: %v", id, err)
	}
	if _, err := env.st.SaveDispatchConfig(ctx, store.DispatchConfig{
		IterationID:       id,
		GrantID:           "grant-1",
		ScopeID:           id,
		ApprovedAgents:    []string{"worker-a", "worker-b"},
		HasApprovedAgents: true,
	}); err != nil {
		t.Fatalf("save dispatch config: %v", err)
	}
	for _, tid := range []string{"T1", "T2"} {
		if _, _, err := env.st.CreateTask(ctx, domain.Task{
			IterationID: id,
			ID:          tid,
			Title:       "Task " + tid,
			Source:      domain.SourceManual,
			Status:      domain.TaskQueued,
			Priority:    10,
		}, "evt-task-"+id+"-"+tid, "alice"); err != nil {
			t.Fatalf("create task %s: %v", tid, err)
		}
	}
}

func TestThreeTierAuthorizationAndHumanOnlyGrantControl(t *testing.T) {
	ctx := context.Background()
	env := newTestEnv(t)
	seedRunningIteration(t, env, "iter-1")
	seedRunningIteration(t, env, "iter-2")

	// Non-human cannot modify grants.
	for _, badActor := range []string{"", "plugin:peer-a", "agent:worker-a", "manager", "system"} {
		if _, err := env.mgr.SetGrant(ctx, SetGrantInput{
			IterationID:    "iter-1",
			CallerPluginID: "peer-a",
			Level:          LevelManage,
			Actor:          badActor,
		}); !errors.Is(err, ErrHumanActorRequired) {
			t.Fatalf("expected ErrHumanActorRequired for actor %q, got %v", badActor, err)
		}
	}

	// Default level is assist: observe + assist allowed, manage denied.
	g, err := env.mgr.GetEffectiveGrant(ctx, "iter-1", "peer-a")
	if err != nil || g.Level != LevelAssist || !g.IsDefault {
		t.Fatalf("expected default assist grant, got %+v err=%v", g, err)
	}
	if _, err := env.mgr.GetProgress(ctx, "peer-a", "iter-1"); err != nil {
		t.Fatalf("assist should allow observe get_progress: %v", err)
	}
	if _, err := env.mgr.SubmitSuggestion(ctx, "peer-a", SubmitSuggestionInput{
		IterationID: "iter-1",
		Title:       "Focus on T1",
		Body:        "T1 unblocks T2",
	}); err != nil {
		t.Fatalf("assist should allow submit_suggestion: %v", err)
	}
	if _, err := env.mgr.Pause(ctx, "peer-a", PauseInput{IterationID: "iter-1"}); !errors.Is(err, ErrPermissionDenied) {
		t.Fatalf("assist must deny manage pause, got %v", err)
	}

	// Downgrade peer-a on iter-1 to observe: reads allowed, assist writes denied.
	saved, err := env.mgr.SetGrant(ctx, SetGrantInput{
		IterationID:    "iter-1",
		CallerPluginID: "peer-a",
		Level:          LevelObserve,
		Actor:          "alice",
	})
	if err != nil || saved.Version != 1 {
		t.Fatalf("set observe grant: %+v err=%v", saved, err)
	}
	if _, err := env.mgr.AddTask(ctx, "peer-a", AddTaskInput{
		IterationID: "iter-1",
		Title:       "Should fail",
	}); !errors.Is(err, ErrPermissionDenied) {
		t.Fatalf("observe must deny add_task, got %v", err)
	}
	if _, err := env.mgr.ReorderTasks(ctx, "peer-a", ReorderTasksInput{
		IterationID: "iter-1",
		Updates:     []store.TaskPriorityUpdate{{TaskID: "T1", Priority: 99}},
	}); !errors.Is(err, ErrPermissionDenied) {
		t.Fatalf("observe must deny reorder_tasks, got %v", err)
	}
	if _, err := env.mgr.GetAnomalies(ctx, "peer-a", "iter-1"); err != nil {
		t.Fatalf("observe should allow get_anomalies: %v", err)
	}

	// Optimistic lock conflict on stale version.
	if _, err := env.mgr.SetGrant(ctx, SetGrantInput{
		IterationID:     "iter-1",
		CallerPluginID:  "peer-a",
		Level:           LevelManage,
		Actor:           "alice",
		ExpectedVersion: 99,
	}); !errors.Is(err, domain.ErrVersionConflict) {
		t.Fatalf("expected version conflict, got %v", err)
	}

	// Upgrade peer-a on iter-1 to manage, revoke on iter-2; peer-b remains default assist on iter-2.
	if _, err := env.mgr.SetGrant(ctx, SetGrantInput{
		IterationID:     "iter-1",
		CallerPluginID:  "peer-a",
		Level:           LevelManage,
		Actor:           "alice",
		ExpectedVersion: 1,
	}); err != nil {
		t.Fatalf("upgrade to manage: %v", err)
	}
	if _, err := env.mgr.RevokeGrant(ctx, RevokeGrantInput{
		IterationID:    "iter-2",
		CallerPluginID: "peer-a",
		Actor:          "alice",
	}); err != nil {
		t.Fatalf("revoke iter-2: %v", err)
	}

	// list_iterations hides revoked iter-2 from peer-a, but shows both to peer-b.
	listA, err := env.mgr.ListIterations(ctx, "peer-a")
	if err != nil {
		t.Fatalf("list A: %v", err)
	}
	if len(listA.Iterations) != 1 || listA.Iterations[0].Summary.ID != "iter-1" || listA.Iterations[0].EffectiveRole != LevelManage {
		t.Fatalf("unexpected listA: %+v", listA.Iterations)
	}
	listB, err := env.mgr.ListIterations(ctx, "peer-b")
	if err != nil || len(listB.Iterations) != 2 {
		t.Fatalf("expected peer-b to see 2 iterations, got %+v err=%v", listB, err)
	}
}

func TestHumanRestrictionsAndImpersonationRejectedAtAllLevels(t *testing.T) {
	ctx := context.Background()
	env := newTestEnv(t)
	seedRunningIteration(t, env, "iter-1")

	if _, err := env.mgr.SetGrant(ctx, SetGrantInput{
		IterationID:    "iter-1",
		CallerPluginID: "peer-mgr",
		Level:          LevelManage,
		Actor:          "alice",
	}); err != nil {
		t.Fatalf("set manage: %v", err)
	}

	callCtx := gatewayplugin.ServiceCallContext{Caller: "peer-mgr"}

	// Forbidden restriction fields must be rejected even at manage level.
	forbiddenPayloads := []string{
		`{"iterationId":"iter-1","title":"X","direction":"New direction"}`,
		`{"iterationId":"iter-1","title":"X","scope":{"agents":["evil"]}}`,
		`{"iterationId":"iter-1","title":"X","deleteIteration":true}`,
		`{"iterationId":"iter-1","title":"X","maxConcurrency":99}`,
		`{"iterationId":"iter-1","title":"X","cancelUserAssigned":true}`,
		`{"iterationId":"iter-1","title":"X","skipReview":true}`,
	}
	for _, raw := range forbiddenPayloads {
		if _, err := env.mgr.Dispatch(ctx, DispatchServiceRequest{
			Action:  ActionAddTask,
			Params:  json.RawMessage(raw),
			Context: callCtx,
		}); !errors.Is(err, ErrHumanConfirmationRequired) {
			t.Fatalf("payload %s: expected ErrHumanConfirmationRequired, got %v", raw, err)
		}
	}

	// Impersonation must be rejected.
	if _, err := env.mgr.Dispatch(ctx, DispatchServiceRequest{
		Action:  ActionAddTask,
		Params:  json.RawMessage(`{"iterationId":"iter-1","title":"X","actor":"alice"}`),
		Context: callCtx,
	}); !errors.Is(err, ErrImpersonation) {
		t.Fatalf("expected ErrImpersonation, got %v", err)
	}

	// Reassign to unapproved agent must be rejected; approved agent succeeds.
	if _, err := env.mgr.ReassignTask(ctx, "peer-mgr", ReassignTaskInput{
		IterationID:   "iter-1",
		TaskID:        "T1",
		TargetAgentID: "unapproved-agent",
	}); !errors.Is(err, ErrHumanConfirmationRequired) {
		t.Fatalf("expected unapproved agent rejection, got %v", err)
	}
	if _, err := env.mgr.ReassignTask(ctx, "peer-mgr", ReassignTaskInput{
		IterationID:   "iter-1",
		TaskID:        "T1",
		TargetAgentID: "worker-b",
	}); err != nil {
		t.Fatalf("approved worker reassignment should succeed: %v", err)
	}

	// Cycle in dependencies must be rejected; valid DAG succeeds.
	if _, err := env.mgr.UpdateDependencies(ctx, "peer-mgr", UpdateDependenciesInput{
		IterationID: "iter-1",
		Edges: []DependencyEdgeInput{
			{TaskID: "T1", DependsOnTaskID: "T2"},
			{TaskID: "T2", DependsOnTaskID: "T1"},
		},
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected cycle rejection, got %v", err)
	}
	if res, err := env.mgr.UpdateDependencies(ctx, "peer-mgr", UpdateDependenciesInput{
		IterationID: "iter-1",
		Edges:       []DependencyEdgeInput{{TaskID: "T2", DependsOnTaskID: "T1"}},
	}); err != nil || len(res.Edges) != 1 {
		t.Fatalf("valid dependency update failed: %+v err=%v", res, err)
	}

	// create_draft always creates draft and requires human start approval.
	draftRes, err := env.mgr.CreateDraft(ctx, "peer-mgr", CreateDraftInput{
		ID:        "draft-1",
		Title:     "Proposed Refactor",
		Direction: "Refactor module X",
	})
	if err != nil {
		t.Fatalf("create_draft: %v", err)
	}
	if draftRes.Iteration.Status != domain.IterationDraft || !draftRes.RequiresHumanStartApproval {
		t.Fatalf("draft must remain in draft status: %+v", draftRes)
	}
}

func TestPauseResumeGuardsHumanPauseAndRevokedScopeGrant(t *testing.T) {
	ctx := context.Background()
	env := newTestEnv(t)
	seedRunningIteration(t, env, "iter-1")

	if _, err := env.mgr.SetGrant(ctx, SetGrantInput{
		IterationID:    "iter-1",
		CallerPluginID: "peer-mgr",
		Level:          LevelManage,
		Actor:          "alice",
	}); err != nil {
		t.Fatalf("set manage: %v", err)
	}

	// 1. Plugin pauses and resumes its own pause while grant is active -> allowed.
	pRes, err := env.mgr.Pause(ctx, "peer-mgr", PauseInput{IterationID: "iter-1", Mode: "scheduling", OperationID: "op-p1"})
	if err != nil || pRes.Status != domain.IterationPausedScheduling {
		t.Fatalf("plugin pause failed: %+v err=%v", pRes, err)
	}
	rRes, err := env.mgr.Resume(ctx, "peer-mgr", ResumeInput{IterationID: "iter-1", OperationID: "op-r1"})
	if err != nil || rRes.Status != domain.IterationRunning {
		t.Fatalf("plugin resume failed: %+v err=%v", rRes, err)
	}

	// 2. Human pauses -> plugin CANNOT resume!
	if _, err := env.lc.PauseScheduling(ctx, lifecycle.PauseRequest{
		IterationID: "iter-1",
		Actor:       "alice",
		Reason:      "human check",
	}); err != nil {
		t.Fatalf("human pause: %v", err)
	}
	if _, err := env.mgr.Resume(ctx, "peer-mgr", ResumeInput{IterationID: "iter-1", OperationID: "op-r2"}); !errors.Is(err, ErrHumanConfirmationRequired) {
		t.Fatalf("plugin must not bypass human pause, got %v", err)
	}

	// Human resumes back to running.
	if _, err := env.lc.Resume(ctx, lifecycle.ResumeRequest{IterationID: "iter-1", Actor: "alice"}); err != nil {
		t.Fatalf("human resume: %v", err)
	}

	// 3. Plugin pauses, then scope grant is revoked -> plugin CANNOT resume!
	if _, err := env.mgr.Pause(ctx, "peer-mgr", PauseInput{IterationID: "iter-1", Mode: "scheduling", OperationID: "op-p2"}); err != nil {
		t.Fatalf("plugin pause 2: %v", err)
	}
	env.grants.mu.Lock()
	g := env.grants.grants["grant-1"]
	g.RevokedAt = env.clk.Now().UnixMilli()
	env.grants.grants["grant-1"] = g
	env.grants.mu.Unlock()

	if _, err := env.mgr.Resume(ctx, "peer-mgr", ResumeInput{IterationID: "iter-1", OperationID: "op-r3"}); !errors.Is(err, ErrHumanConfirmationRequired) {
		t.Fatalf("plugin must not resume with revoked scope grant, got %v", err)
	}
}

func TestIdempotencyAndImmediateRevocation(t *testing.T) {
	ctx := context.Background()
	env := newTestEnv(t)
	seedRunningIteration(t, env, "iter-1")

	// Mark T1 failed so retry_task can be tested idempotently.
	t1Before, err := env.st.GetTask(ctx, "iter-1", "T1")
	if err != nil {
		t.Fatalf("get T1: %v", err)
	}
	if _, err := env.st.UpdateTaskStatus(ctx, "iter-1", "T1", t1Before.Version, domain.TaskFailed, "boom", "evt-fail-t1", "worker-a"); err != nil {
		t.Fatalf("fail T1: %v", err)
	}
	if _, err := env.mgr.SetGrant(ctx, SetGrantInput{
		IterationID:    "iter-1",
		CallerPluginID: "peer-a",
		Level:          LevelManage,
		Actor:          "alice",
	}); err != nil {
		t.Fatalf("set manage: %v", err)
	}

	// Repeated add_task with same operationId counts once.
	add1, err := env.mgr.AddTask(ctx, "peer-a", AddTaskInput{
		IterationID: "iter-1",
		ID:          "T3",
		Title:       "Add metrics",
		OperationID: "op-add-t3",
	})
	if err != nil || add1.Deduplicated {
		t.Fatalf("first add_task: %+v err=%v", add1, err)
	}
	add2, err := env.mgr.AddTask(ctx, "peer-a", AddTaskInput{
		IterationID: "iter-1",
		ID:          "T3",
		Title:       "Add metrics",
		OperationID: "op-add-t3",
	})
	if err != nil || !add2.Deduplicated || add2.Task.ID != "T3" {
		t.Fatalf("duplicate add_task should deduplicate: %+v err=%v", add2, err)
	}

	// Repeated retry_task with same operationId wakes scheduler only once.
	wakesBefore := len(env.waker.calls)
	r1, err := env.mgr.RetryTask(ctx, "peer-a", RetryTaskInput{
		IterationID: "iter-1",
		TaskID:      "T1",
		OperationID: "op-retry-t1",
	})
	if err != nil || r1.Deduplicated || r1.Task.Status != domain.TaskQueued {
		t.Fatalf("first retry_task: %+v err=%v", r1, err)
	}
	r2, err := env.mgr.RetryTask(ctx, "peer-a", RetryTaskInput{
		IterationID: "iter-1",
		TaskID:      "T1",
		OperationID: "op-retry-t1",
	})
	if err != nil || !r2.Deduplicated {
		t.Fatalf("duplicate retry_task should deduplicate: %+v err=%v", r2, err)
	}
	if len(env.waker.calls)-wakesBefore != 1 {
		t.Fatalf("expected exactly 1 scheduler wake, got %d", len(env.waker.calls)-wakesBefore)
	}

	// Revoke grant -> immediately denies reads, writes, replays, authorize, snapshot, AND revokes subscriptions.
	if _, err := env.mgr.RevokeGrant(ctx, RevokeGrantInput{
		IterationID:    "iter-1",
		CallerPluginID: "peer-a",
		Actor:          "alice",
	}); err != nil {
		t.Fatalf("revoke: %v", err)
	}
	if len(env.events.revoked) != 1 || env.events.revoked[0].Caller != "peer-a" || env.events.revoked[0].Object != "iter-1" {
		t.Fatalf("expected immediate subscription revocation, got %+v", env.events.revoked)
	}
	if _, err := env.mgr.GetProgress(ctx, "peer-a", "iter-1"); !errors.Is(err, ErrPermissionDenied) {
		t.Fatalf("revoked caller must be denied get_progress, got %v", err)
	}
	// Even replaying previously succeeded operationId MUST be denied!
	if _, err := env.mgr.AddTask(ctx, "peer-a", AddTaskInput{
		IterationID: "iter-1",
		ID:          "T3",
		Title:       "Add metrics",
		OperationID: "op-add-t3",
	}); !errors.Is(err, ErrPermissionDenied) {
		t.Fatalf("revoked caller must be denied even on duplicate operationId, got %v", err)
	}
	allow, _ := env.mgr.AuthorizeEvent(ctx, gatewayplugin.ServiceAuthorizeRequest{
		Service: ServiceID,
		Event:   EventStatusChanged,
		Object:  "iter-1",
		Context: gatewayplugin.ServiceCallContext{Caller: "peer-a"},
	})
	if allow {
		t.Fatalf("revoked caller must not be authorized for events")
	}
	if _, err := env.mgr.Snapshot(ctx, gatewayplugin.ServiceSnapshotRequest{
		Service: ServiceID,
		Object:  "iter-1",
		Context: gatewayplugin.ServiceCallContext{Caller: "peer-a"},
	}); !errors.Is(err, ErrPermissionDenied) {
		t.Fatalf("revoked caller must be denied snapshot, got %v", err)
	}
}

func TestEventsAntiSpamStallSnapshotAndPeerFailureIsolation(t *testing.T) {
	ctx := context.Background()
	env := newTestEnv(t)
	seedRunningIteration(t, env, "iter-1")

	// Initial evaluation emits status.changed once.
	rep1, err := env.mgr.EvaluateEvents(ctx, "iter-1")
	if err != nil || len(rep1.EmittedEvents) != 1 || rep1.EmittedEvents[0] != EventStatusChanged {
		t.Fatalf("expected initial status.changed, got %+v err=%v", rep1, err)
	}
	// Repeated evaluation without change emits nothing (anti-spam).
	rep2, err := env.mgr.EvaluateEvents(ctx, "iter-1")
	if err != nil || len(rep2.EmittedEvents) != 0 {
		t.Fatalf("expected no duplicate event, got %+v err=%v", rep2, err)
	}

	// Block T1 -> emits decision.needed once, not repeated on second check.
	t1Cur, err := env.st.GetTask(ctx, "iter-1", "T1")
	if err != nil {
		t.Fatalf("get T1: %v", err)
	}
	if _, err := env.st.UpdateTaskStatus(ctx, "iter-1", "T1", t1Cur.Version, domain.TaskBlocked, "waiting human choice", "evt-blk-t1", "worker-a"); err != nil {
		t.Fatalf("block T1: %v", err)
	}
	rep3, err := env.mgr.EvaluateEvents(ctx, "iter-1")
	if err != nil {
		t.Fatalf("eval after block: %v", err)
	}
	foundDecision := false
	for _, e := range rep3.EmittedEvents {
		if e == EventDecisionNeeded {
			foundDecision = true
		}
	}
	if !foundDecision {
		t.Fatalf("expected decision.needed, got %+v", rep3.EmittedEvents)
	}
	rep4, err := env.mgr.EvaluateEvents(ctx, "iter-1")
	if err != nil || len(rep4.EmittedEvents) != 0 {
		t.Fatalf("decision.needed should be deduplicated, got %+v", rep4.EmittedEvents)
	}

	// Advance clock past stall threshold (30m) -> emits stalled once, not spammed 5m later.
	env.clk.Advance(31 * time.Minute)
	rep5, err := env.mgr.EvaluateEvents(ctx, "iter-1")
	if err != nil {
		t.Fatalf("eval stall: %v", err)
	}
	foundStall := false
	for _, e := range rep5.EmittedEvents {
		if e == EventStalled {
			foundStall = true
		}
	}
	if !foundStall {
		t.Fatalf("expected stalled event, got %+v", rep5.EmittedEvents)
	}
	env.clk.Advance(5 * time.Minute)
	rep6, err := env.mgr.EvaluateEvents(ctx, "iter-1")
	if err != nil {
		t.Fatalf("eval stall cooldown: %v", err)
	}
	for _, e := range rep6.EmittedEvents {
		if e == EventStalled {
			t.Fatalf("stalled event should be throttled within cooldown, got %+v", rep6.EmittedEvents)
		}
	}

	// Snapshot returns full gap-recovery state for authorized caller.
	snap, err := env.mgr.Snapshot(ctx, gatewayplugin.ServiceSnapshotRequest{
		Service: ServiceID,
		Object:  "iter-1",
		Context: gatewayplugin.ServiceCallContext{Caller: "peer-a"},
	})
	if err != nil || snap.IterationID != "iter-1" || !snap.Stalled || len(snap.PendingDecisions) == 0 {
		t.Fatalf("unexpected snapshot: %+v err=%v", snap, err)
	}

	// Simulate peer/gateway publish failure -> EvaluateEvents still succeeds and iteration continues!
	env.events.mu.Lock()
	env.events.publishErr = errors.New("peer plugin crashed")
	env.events.mu.Unlock()
	iterCur, err := env.st.GetIteration(ctx, "iter-1")
	if err != nil {
		t.Fatalf("get iter-1: %v", err)
	}
	if _, err := env.st.UpdateIterationStatus(ctx, "iter-1", iterCur.Version, domain.IterationCompleted, "evt-complete-1", "alice"); err != nil {
		t.Fatalf("complete iteration: %v", err)
	}
	rep7, err := env.mgr.EvaluateEvents(ctx, "iter-1")
	if err != nil {
		t.Fatalf("publish failure must not fail EvaluateEvents: %v", err)
	}
	if rep7.PublishErrors == 0 {
		t.Fatalf("expected publishErrors > 0 when bridge fails")
	}
	// Completed event is emitted at most once (not repeated on next check).
	env.events.mu.Lock()
	env.events.publishErr = nil
	env.events.mu.Unlock()
	rep8, err := env.mgr.EvaluateEvents(ctx, "iter-1")
	if err != nil {
		t.Fatalf("eval after complete: %v", err)
	}
	for _, e := range rep8.EmittedEvents {
		if e == EventCompleted {
			t.Fatalf("completed must be emitted at most once, got %+v", rep8.EmittedEvents)
		}
	}
}
