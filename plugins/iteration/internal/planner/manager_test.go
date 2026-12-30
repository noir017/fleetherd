package planner

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"strings"
	"sync"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
	"github.com/noir017/fleetherd/sdk/go/memory"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/itermemory"
	"github.com/noir017/fleetherd/plugins/iteration/internal/limits"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

type fakeTopics struct {
	mu          sync.Mutex
	ensureCalls int
	sendCalls   int
	resetCalls  int
	toolCalls   int
	generation  int
	lastPrompt  string
	prompts     []string
	sent        []gatewayplugin.SendTopicMessageParams
	turnSeq     int
	topicID     string
}

func newFakeTopics() *fakeTopics {
	return &fakeTopics{generation: 1, topicID: "topic-main-1"}
}

func (f *fakeTopics) EnsureTopic(_ context.Context, params gatewayplugin.EnsureTopicParams) (gatewayplugin.EnsureTopicResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.ensureCalls++
	return gatewayplugin.EnsureTopicResult{
		Topic: gatewayplugin.TopicSummary{
			TopicID:       f.topicID,
			Key:           params.Key,
			Role:          params.Role,
			AgentID:       params.AgentID,
			ControlStatus: gatewayplugin.TopicControlStatusActive,
			Generation:    f.generation,
		},
		Created: f.ensureCalls == 1,
	}, nil
}

func (f *fakeTopics) SendTopicMessage(_ context.Context, params gatewayplugin.SendTopicMessageParams) (gatewayplugin.SendTopicMessageResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sendCalls++
	f.turnSeq++
	f.lastPrompt = params.Text
	f.prompts = append(f.prompts, params.Text)
	f.sent = append(f.sent, params)
	return gatewayplugin.SendTopicMessageResult{
		TopicID: params.TopicID,
		TurnID:  fmt.Sprintf("turn-%d", f.turnSeq),
		Status:  "queued",
		AgentID: params.AgentID,
	}, nil
}

func (f *fakeTopics) GetTopic(_ context.Context, params gatewayplugin.GetTopicParams) (gatewayplugin.GetTopicResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return gatewayplugin.GetTopicResult{
		Topic: gatewayplugin.TopicSummary{
			TopicID:    f.topicID,
			Generation: f.generation,
		},
	}, nil
}

func (f *fakeTopics) GetTopicTurn(_ context.Context, params gatewayplugin.GetTopicTurnParams) (gatewayplugin.GetTopicTurnResult, error) {
	return gatewayplugin.GetTopicTurnResult{}, nil
}

func (f *fakeTopics) SetTopicTools(_ context.Context, _ gatewayplugin.SetTopicToolsParams) (gatewayplugin.SetTopicToolsResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.toolCalls++
	return gatewayplugin.SetTopicToolsResult{}, nil
}

func (f *fakeTopics) ResetTopicSession(_ context.Context, params gatewayplugin.ResetTopicSessionParams) (gatewayplugin.ResetTopicSessionResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.resetCalls++
	f.generation++
	return gatewayplugin.ResetTopicSessionResult{
		Topic: gatewayplugin.TopicSummary{
			TopicID:    params.TopicID,
			Generation: f.generation,
		},
		Generation: f.generation,
		SessionID:  fmt.Sprintf("sess-gen-%d", f.generation),
	}, nil
}

type fakeAttemptStarter struct {
	mu      sync.Mutex
	started []string
}

func (f *fakeAttemptStarter) StartAttempt(_ context.Context, req execution.StartAttemptRequest) (*execution.StartAttemptResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.started = append(f.started, req.TaskID)
	return &execution.StartAttemptResult{
		Session: store.AttemptSession{
			IterationID: req.IterationID,
			TaskID:      req.TaskID,
			AttemptNo:   1,
			TopicID:     "work-topic-" + req.TaskID,
		},
	}, nil
}

type testEnv struct {
	st      *store.Store
	mem     *itermemory.Manager
	pr      *planreview.Manager
	sched   *scheduler.Manager
	starter *fakeAttemptStarter
	topics  *fakeTopics
	mgr     *Manager
	now     time.Time
	mu      sync.Mutex
}

func newTestEnv(t *testing.T) *testEnv {
	t.Helper()
	dir := t.TempDir()
	env := &testEnv{
		now: time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC),
	}
	nowFn := func() time.Time {
		env.mu.Lock()
		defer env.mu.Unlock()
		return env.now
	}
	st, err := store.Open(context.Background(), dir, store.Options{Now: nowFn})
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	memStore, err := memory.Open(context.Background(), dir, memory.Options{Now: nowFn})
	if err != nil {
		t.Fatalf("open memory store: %v", err)
	}
	t.Cleanup(func() { _ = memStore.Close() })

	env.st = st
	env.mem = itermemory.NewManager(st, memStore)
	env.pr = planreview.NewManager(st)
	env.starter = &fakeAttemptStarter{}
	env.sched = scheduler.NewManager(scheduler.Dependencies{
		Store:      st,
		PlanReview: env.pr,
		Starter:    env.starter,
	})
	env.topics = newFakeTopics()
	env.mgr = NewManager(Dependencies{
		Store:      st,
		PlanReview: env.pr,
		Memory:     env.mem,
		Topics:     env.topics,
		Scheduler:  env.sched,
	})
	return env
}

func (e *testEnv) advance(d time.Duration) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.now = e.now.Add(d)
}

func (e *testEnv) seedIteration(t *testing.T, id, direction string) domain.Iteration {
	t.Helper()
	ctx := context.Background()
	it, err := e.st.CreateIteration(ctx, domain.Iteration{
		ID:               id,
		Title:            "Test Iteration " + id,
		Direction:        direction,
		Status:           domain.IterationRunning,
		MaxConcurrency:   2,
		VerificationMode: domain.VerifyNone,
	}, "ev-create-"+id, "human:alice")
	if err != nil {
		t.Fatalf("create iteration: %v", err)
	}
	if err := e.st.SaveRoleCandidates(ctx, id, []domain.RoleCandidate{
		{Role: domain.RoleManager, Ordinal: 0, AgentID: "mgr-agent", Model: "pro", Thinking: "high"},
		{Role: domain.RoleWorker, Ordinal: 0, AgentID: "worker-agent", Model: "flash"},
	}); err != nil {
		t.Fatalf("set roles: %v", err)
	}
	if _, err := e.sched.SaveDispatchConfig(ctx, store.DispatchConfig{
		IterationID: id,
		Cwd:         "/tmp/repo",
	}); err != nil {
		t.Fatalf("save dispatch config: %v", err)
	}
	return it
}

func emitTurnEnded(t *testing.T, mgr *Manager, topicID, turnID string, status gatewayplugin.TopicTurnStatus, inTok, outTok int) {
	t.Helper()
	rec := gatewayplugin.TopicTurnRecord{
		TurnID:  turnID,
		TopicID: topicID,
		AgentID: "mgr-agent",
		Status:  status,
	}
	if inTok > 0 || outTok > 0 {
		rec.Usage = &gatewayplugin.TopicTurnUsage{
			Tokens: &gatewayplugin.TopicTurnTokenCount{
				Input:  inTok,
				Output: outTok,
				Total:  inTok + outTok,
			},
		}
	}
	// The limits are told first, as in the plugin: they keep the ledger.
	pay := limits.NewManager(limits.Dependencies{Store: mgr.st, Now: func() time.Time { return time.UnixMilli(mgr.st.NowMs()) }})
	if _, err := pay.HandleTopicTurnEnded(context.Background(), rec); err != nil {
		t.Fatalf("record usage: %v", err)
	}
	data, _ := json.Marshal(rec)
	if _, err := mgr.HandleTopicEvent(context.Background(), gatewayplugin.PluginEvent{
		ID:     "ev-turn-" + turnID,
		Source: gatewayplugin.EventSourceGatewayTopics,
		Type:   gatewayplugin.EventTopicTurnEnded,
		Data:   data,
	}); err != nil {
		t.Fatalf("handle turn ended: %v", err)
	}
}

// Mandatory Invariant 1: Single active planner lease (with exact invocation counts).
func TestSingleActivePlannerLease_ConcurrentAndTakeover(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.seedIteration(t, "iter-lease", "Ship v1")

	const callers = 5
	var wg sync.WaitGroup
	results := make([]TriggerResult, callers)
	errs := make([]error, callers)
	for i := 0; i < callers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			results[idx], errs[idx] = env.mgr.TriggerPlan(ctx, TriggerRequest{
				IterationID:      "iter-lease",
				PlannerSessionID: fmt.Sprintf("planner-sess-%d", idx),
			})
		}(i)
	}
	wg.Wait()

	invokedCount := 0
	skippedLeaseCount := 0
	for i := 0; i < callers; i++ {
		if errs[i] != nil {
			t.Fatalf("caller %d error: %v", i, errs[i])
		}
		if results[i].Invoked {
			invokedCount++
		} else if results[i].Skipped && results[i].SkipReason == "planner_lease_held" {
			skippedLeaseCount++
		}
	}
	if invokedCount != 1 || skippedLeaseCount != callers-1 {
		t.Fatalf("want 1 invoked + %d skipped(planner_lease_held), got %d invoked + %d skipped",
			callers-1, invokedCount, skippedLeaseCount)
	}
	if env.topics.sendCalls != 1 {
		t.Fatalf("want exact SendTopicMessage count 1, got %d", env.topics.sendCalls)
	}

	// While lease is active, another session cannot start.
	res2, err := env.mgr.TriggerPlan(ctx, TriggerRequest{
		IterationID:      "iter-lease",
		PlannerSessionID: "planner-other",
		Force:            true,
	})
	if err != nil {
		t.Fatalf("second trigger err: %v", err)
	}
	if !res2.Skipped || res2.SkipReason != "planner_lease_held" {
		t.Fatalf("expected planner_lease_held, got %+v", res2)
	}
	if env.topics.sendCalls != 1 {
		t.Fatalf("sendCalls should remain 1 while lease held, got %d", env.topics.sendCalls)
	}

	// Advance past lease TTL -> new session takes over cleanly.
	env.advance(10 * time.Minute)
	res3, err := env.mgr.TriggerPlan(ctx, TriggerRequest{
		IterationID:      "iter-lease",
		PlannerSessionID: "planner-takeover",
		Force:            true,
	})
	if err != nil {
		t.Fatalf("takeover trigger err: %v", err)
	}
	if !res3.Invoked {
		t.Fatalf("expected takeover to invoke manager, got %+v", res3)
	}
	if env.topics.sendCalls != 2 {
		t.Fatalf("want exact sendCalls 2 after takeover, got %d", env.topics.sendCalls)
	}

	// Finish turn -> lease released.
	emitTurnEnded(t, env.mgr, res3.TopicID, res3.TurnID, gatewayplugin.TopicTurnStatusDone, 100, 50)
	leaseStatus, err := env.st.GetPlannerLease(ctx, "iter-lease")
	if err != nil {
		t.Fatalf("get lease: %v", err)
	}
	if leaseStatus.Active {
		t.Fatalf("expected lease released after turn ended, got %+v", leaseStatus)
	}
}

// Mandatory Invariant 2: Fingerprint skip — unchanged state never wakes manager (with counts).
func TestFingerprintSkip_UnchangedNeverWakesManager(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.seedIteration(t, "iter-fp", "Build search feature")

	// First call runs because last_planned_fingerprint is empty.
	r1, err := env.mgr.TriggerPlan(ctx, TriggerRequest{IterationID: "iter-fp"})
	if err != nil || !r1.Invoked {
		t.Fatalf("first trigger failed: res=%+v err=%v", r1, err)
	}
	emitTurnEnded(t, env.mgr, r1.TopicID, r1.TurnID, gatewayplugin.TopicTurnStatusDone, 200, 100)
	if env.topics.sendCalls != 1 {
		t.Fatalf("want sendCalls=1, got %d", env.topics.sendCalls)
	}

	// Repeated TriggerPlan and TriggerGoalCheck with no state change MUST NOT wake manager.
	for i := 0; i < 4; i++ {
		r, err := env.mgr.TriggerPlan(ctx, TriggerRequest{IterationID: "iter-fp"})
		if err != nil {
			t.Fatalf("repeat trigger %d err: %v", i, err)
		}
		if !r.Skipped || r.SkipReason != "plan_unchanged" {
			t.Fatalf("repeat %d: want plan_unchanged skip, got %+v", i, r)
		}
	}
	rg, err := env.mgr.TriggerGoalCheck(ctx, TriggerRequest{IterationID: "iter-fp"})
	if err != nil || !rg.Skipped || rg.SkipReason != "plan_unchanged" {
		t.Fatalf("goal check unchanged: want plan_unchanged, got res=%+v err=%v", rg, err)
	}
	if env.topics.sendCalls != 1 {
		t.Fatalf("unchanged triggers must not wake manager: want sendCalls=1, got %d", env.topics.sendCalls)
	}

	// Now change direction -> plan_fingerprint changes -> manager wakes once.
	if _, err := env.st.UpdateIterationDirection(ctx, "iter-fp", "Build search + filter feature", "human:alice"); err != nil {
		t.Fatalf("update direction: %v", err)
	}
	r2, err := env.mgr.TriggerPlan(ctx, TriggerRequest{IterationID: "iter-fp"})
	if err != nil || !r2.Invoked {
		t.Fatalf("trigger after direction change failed: res=%+v err=%v", r2, err)
	}
	emitTurnEnded(t, env.mgr, r2.TopicID, r2.TurnID, gatewayplugin.TopicTurnStatusDone, 150, 80)
	if env.topics.sendCalls != 2 {
		t.Fatalf("want sendCalls=2 after change, got %d", env.topics.sendCalls)
	}

	// Unchanged again -> skipped.
	r3, err := env.mgr.TriggerPlan(ctx, TriggerRequest{IterationID: "iter-fp"})
	if err != nil || !r3.Skipped || r3.SkipReason != "plan_unchanged" {
		t.Fatalf("expected plan_unchanged again, got res=%+v err=%v", r3, err)
	}
	if env.topics.sendCalls != 2 {
		t.Fatalf("want sendCalls to stay 2, got %d", env.topics.sendCalls)
	}
}

// Mandatory Invariant 3: Separate manager token accounting & cap; workers keep running at cap.
func TestManagerSeparateUsageAndLimit_WorkersStillRun(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.seedIteration(t, "iter-cap", "Optimize pipeline")

	// Set manager limit to 1000 tokens; record 5000 worker tokens -> manager must NOT be blocked.
	if _, err := env.mgr.SetManagerDailyTokenLimit(ctx, "iter-cap", 1000, "human:alice"); err != nil {
		t.Fatalf("set manager limit: %v", err)
	}
	dayKey := env.now.UTC().Format("2006-01-02")
	if _, err := env.st.RecordUsage(ctx, domain.UsageRecord{
		IterationID:    "iter-cap",
		Scope:          domain.UsageScopeWorker,
		TaskID:         "T0",
		DayKey:         dayKey,
		InputTokens:    3000,
		OutputTokens:   2000,
		IdempotencyKey: "worker-t0",
	}); err != nil {
		t.Fatalf("record worker usage: %v", err)
	}

	// Seed an approved queued task so we can verify worker dispatch later.
	if _, _, err := env.st.CreateTask(ctx, domain.Task{
		IterationID:        "iter-cap",
		ID:                 "T1",
		Title:              "Run benchmark",
		AcceptanceCriteria: "benchmark report generated",
		Kind:               domain.TaskKindComplete,
		Source:             domain.SourceManual,
		Status:             domain.TaskQueued,
	}, "ev-t1", "human:alice"); err != nil {
		t.Fatalf("create T1: %v", err)
	}
	if _, err := env.pr.SetPolicy(ctx, "iter-cap", store.PlanReviewAuto, "human:alice", "ev-pol"); err != nil {
		t.Fatalf("set policy: %v", err)
	}
	if _, err := env.pr.ProposeVersion(ctx, planreview.ProposeInput{
		IterationID: "iter-cap",
		CreatedBy:   "human:alice",
	}); err != nil {
		t.Fatalf("propose v1: %v", err)
	}

	// Manager wakes once despite 5000 worker tokens.
	r1, err := env.mgr.TriggerPlan(ctx, TriggerRequest{IterationID: "iter-cap"})
	if err != nil || !r1.Invoked {
		t.Fatalf("manager should run when worker used tokens: res=%+v err=%v", r1, err)
	}
	// Turn consumes 1100 manager tokens (>= 1000 cap). Emit twice to test idempotency.
	emitTurnEnded(t, env.mgr, r1.TopicID, r1.TurnID, gatewayplugin.TopicTurnStatusDone, 700, 400)
	emitTurnEnded(t, env.mgr, r1.TopicID, r1.TurnID, gatewayplugin.TopicTurnStatusDone, 700, 400)

	usage, err := env.mgr.GetManagerUsage(ctx, "iter-cap")
	if err != nil {
		t.Fatalf("get usage: %v", err)
	}
	if usage.ManagerDailyUsedTokens != 1100 || !usage.ManagerLimitReached {
		t.Fatalf("want manager used=1100 (idempotent) & limitReached=true, got %+v", usage)
	}
	if usage.WorkerDailyUsedTokens != 5000 {
		t.Fatalf("want worker used=5000 separate from manager, got %+v", usage)
	}

	// Change direction so fingerprint differs; manager MUST still be skipped due to daily cap.
	if _, err := env.st.UpdateIterationDirection(ctx, "iter-cap", "Optimize pipeline v2", "human:alice"); err != nil {
		t.Fatalf("update direction: %v", err)
	}
	r2, err := env.mgr.TriggerPlan(ctx, TriggerRequest{IterationID: "iter-cap"})
	if err != nil {
		t.Fatalf("trigger at cap err: %v", err)
	}
	if !r2.Skipped || r2.SkipReason != "manager_daily_token_limit_reached" {
		t.Fatalf("want manager_daily_token_limit_reached, got %+v", r2)
	}
	if env.topics.sendCalls != 1 {
		t.Fatalf("manager must not be called over cap: want sendCalls=1, got %d", env.topics.sendCalls)
	}

	// Already-planned approved worker tasks MUST continue dispatching!
	wakeRes, err := env.sched.Wake(ctx, scheduler.WakeRequest{
		IterationID: "iter-cap",
		Reason:      "manager_at_cap_worker_still_runs",
	})
	if err != nil {
		t.Fatalf("scheduler wake err: %v", err)
	}
	if len(wakeRes.Dispatched) != 1 || wakeRes.Dispatched[0].Claim.TaskID != "T1" {
		t.Fatalf("expected T1 dispatched while manager is capped, got %+v", wakeRes)
	}
}

// I11: Primary topic inbound, full decomposition in one call, plan review gate (0 dispatch before approval).
func TestI11_PrimaryTopicInboundAndPlanReviewGate(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.seedIteration(t, "iter-i11", "Add OAuth login")

	ensured, err := env.mgr.EnsurePrimaryTopic(ctx, EnsureTopicRequest{IterationID: "iter-i11"})
	if err != nil {
		t.Fatalf("ensure primary topic: %v", err)
	}

	// Human posts in primary topic -> wakes manager once (deduped on replay).
	inPayload, _ := json.Marshal(gatewayplugin.TopicInboundMessage{
		InboundID: "in-1",
		TopicID:   ensured.Session.TopicID,
		Text:      "Please add GitHub OAuth and write unit tests",
		Sender:    "alice",
		At:        env.now.UnixMilli(),
	})
	ev := gatewayplugin.PluginEvent{
		ID:     "ev-in-1",
		Source: gatewayplugin.EventSourceGatewayTopics,
		Type:   gatewayplugin.EventTopicInbound,
		Data:   inPayload,
	}
	if _, err := env.mgr.HandleTopicEvent(ctx, ev); err != nil {
		t.Fatalf("handle inbound: %v", err)
	}
	if _, err := env.mgr.HandleTopicEvent(ctx, ev); err != nil {
		t.Fatalf("replay inbound: %v", err)
	}
	if env.topics.sendCalls != 1 {
		t.Fatalf("want sendCalls=1 after deduplicated inbound, got %d", env.topics.sendCalls)
	}
	if !strings.Contains(env.topics.lastPrompt, "Please add GitHub OAuth") {
		t.Fatalf("prompt missing human inbound message")
	}

	// Unauthorized caller (wrong agent) rejected.
	_, err = env.mgr.HandleProposePlan(ctx, json.RawMessage(`{"tasks":[]}`), gatewayplugin.SessionActionContext{
		Conversation: ensured.Session.TopicID,
		Agent:        "rogue-agent",
	})
	if !errors.Is(err, ErrAgentMismatch) {
		t.Fatalf("want ErrAgentMismatch, got %v", err)
	}

	// Missing acceptance criteria rejected.
	_, err = env.mgr.HandleProposePlan(ctx, json.RawMessage(`{
		"tasks": [{"id":"T1","title":"No criteria"}]
	}`), gatewayplugin.SessionActionContext{
		Conversation: ensured.Session.TopicID,
		Agent:        "mgr-agent",
	})
	if !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("want ErrInvalidInput for missing acceptanceCriteria, got %v", err)
	}

	// Manager decomposes full goal in ONE call with dependencies and acceptance criteria.
	propRes, err := env.mgr.HandleProposePlan(ctx, json.RawMessage(`{
		"tasks": [
			{"id":"T1","title":"Implement OAuth handler","acceptanceCriteria":"callback returns session token","priority":10},
			{"id":"T2","title":"Add OAuth unit tests","acceptanceCriteria":"go test passes","priority":5}
		],
		"edges": [{"taskId":"T2","dependsOnTaskId":"T1"}]
	}`), gatewayplugin.SessionActionContext{
		Conversation: ensured.Session.TopicID,
		Agent:        "mgr-agent",
	})
	if err != nil {
		t.Fatalf("propose_plan failed: %v", err)
	}
	// Default policy is first_review -> requires human approval, ZERO dispatch before approval!
	if !propRes.RequiresHuman || propRes.ActiveVersionNo != 0 || propRes.Dispatched {
		t.Fatalf("expected pending human approval with 0 dispatch, got %+v", propRes)
	}
	wakeBefore, err := env.sched.Wake(ctx, scheduler.WakeRequest{IterationID: "iter-i11", Reason: "before_approval"})
	if err != nil {
		t.Fatalf("wake before approval: %v", err)
	}
	if len(wakeBefore.Dispatched) != 0 {
		t.Fatalf("zero tasks may dispatch before plan approval, got %+v", wakeBefore.Dispatched)
	}

	// Human approves version 1 -> ApplyApprovedPlan promotes tasks & dispatches T1 (not T2 yet).
	if _, err := env.pr.ApproveVersion(ctx, planreview.DecideInput{
		IterationID: "iter-i11",
		VersionNo:   propRes.PlanVersionNo,
		HumanActor:  "human:alice",
	}); err != nil {
		t.Fatalf("approve v1: %v", err)
	}
	// Finish manager turn so planner lease is released before scheduler dispatches.
	emitTurnEnded(t, env.mgr, ensured.Session.TopicID, "turn-1", gatewayplugin.TopicTurnStatusDone, 300, 200)

	dispatched, err := env.mgr.ApplyApprovedPlan(ctx, "iter-i11", "human:alice")
	if err != nil || !dispatched {
		t.Fatalf("apply approved plan: dispatched=%v err=%v", dispatched, err)
	}
	if len(env.starter.started) != 1 || env.starter.started[0] != "T1" {
		t.Fatalf("want only T1 dispatched (T2 waits on T1), got %v", env.starter.started)
	}

	// Hard trigger: changing direction ALWAYS requires human approval even after first_review.
	dirRes, err := env.mgr.HandleProposePlan(ctx, json.RawMessage(`{
		"direction": "Switch to SAML instead of OAuth"
	}`), gatewayplugin.SessionActionContext{
		Conversation: ensured.Session.TopicID,
		Agent:        "mgr-agent",
	})
	if err != nil {
		t.Fatalf("propose direction change: %v", err)
	}
	if !dirRes.RequiresHuman {
		t.Fatalf("direction change MUST require human confirmation, got %+v", dirRes)
	}
	// Direction in DB remains unchanged until human approves.
	itNow, _ := env.st.GetIteration(ctx, "iter-i11")
	if itNow.Direction != "Add OAuth login" {
		t.Fatalf("direction must not change before human approval, got %q", itNow.Direction)
	}

	// Topic taken_over: inbound message does not trigger automated manager send.
	ctrlData, _ := json.Marshal(map[string]any{"topicId": ensured.Session.TopicID, "controlStatus": "taken_over"})
	_, _ = env.mgr.HandleTopicEvent(ctx, gatewayplugin.PluginEvent{
		ID:     "ev-ctrl-1",
		Source: gatewayplugin.EventSourceGatewayTopics,
		Type:   gatewayplugin.EventTopicControlChanged,
		Data:   ctrlData,
	})
	in2, _ := json.Marshal(gatewayplugin.TopicInboundMessage{
		InboundID: "in-2",
		TopicID:   ensured.Session.TopicID,
		Text:      "direct human chat while taken over",
		Sender:    "alice",
		At:        env.now.UnixMilli(),
	})
	_, _ = env.mgr.HandleTopicEvent(ctx, gatewayplugin.PluginEvent{
		ID:     "ev-in-2",
		Source: gatewayplugin.EventSourceGatewayTopics,
		Type:   gatewayplugin.EventTopicInbound,
		Data:   in2,
	})
	if env.topics.sendCalls != 1 {
		t.Fatalf("taken_over topic must not trigger automated send, got sendCalls=%d", env.topics.sendCalls)
	}
}

// I11: Goal completion evidence verification — missing evidence stays incomplete; verified stops supplementing.
func TestI11_GoalAssessmentEvidenceAndStopSupplementing(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.seedIteration(t, "iter-goal", "Deliver CLI tool")
	ensured, err := env.mgr.EnsurePrimaryTopic(ctx, EnsureTopicRequest{IterationID: "iter-goal"})
	if err != nil {
		t.Fatalf("ensure topic: %v", err)
	}
	t1, _, err := env.st.CreateTask(ctx, domain.Task{
		IterationID:        "iter-goal",
		ID:                 "T1",
		Title:              "Build CLI",
		AcceptanceCriteria: "binary runs",
		Kind:               domain.TaskKindComplete,
		Source:             domain.SourceGoal,
		Status:             domain.TaskQueued,
	}, "ev-g-t1", "agent:mgr-agent")
	if err != nil {
		t.Fatalf("create T1: %v", err)
	}

	sessCtx := gatewayplugin.SessionActionContext{
		Conversation: ensured.Session.TopicID,
		Agent:        "mgr-agent",
	}

	// 1. Claim achieved with empty evidence -> rejected, goal remains incomplete.
	rEmpty, err := env.mgr.HandleAssessGoal(ctx, json.RawMessage(`{
		"achieved": true,
		"summary": "Looks done"
	}`), sessCtx)
	if err != nil {
		t.Fatalf("assess empty err: %v", err)
	}
	if rEmpty.Accepted || rEmpty.GoalAchieved || rEmpty.RejectionReason != "missing_evidence" {
		t.Fatalf("want missing_evidence rejection, got %+v", rEmpty)
	}

	// 2. Claim achieved while T1 is still queued -> rejected (unfinished_tasks_remaining).
	rUnfin, err := env.mgr.HandleAssessGoal(ctx, json.RawMessage(`{
		"achieved": true,
		"summary": "Almost done",
		"evidence": [{"kind":"task_accepted","taskId":"T1","summary":"T1 done"}]
	}`), sessCtx)
	if err != nil {
		t.Fatalf("assess unfinished err: %v", err)
	}
	if rUnfin.Accepted || rUnfin.GoalAchieved || !strings.HasPrefix(rUnfin.RejectionReason, "unfinished_tasks_remaining") {
		t.Fatalf("want unfinished_tasks_remaining rejection, got %+v", rUnfin)
	}

	// 3. Accept T1 & record artifact -> now verified evidence succeeds!
	if _, err := env.st.UpdateTaskStatus(ctx, "iter-goal", "T1", t1.Version, domain.TaskAccepted, "", "ev-acc-t1", "human:alice"); err != nil {
		t.Fatalf("accept T1: %v", err)
	}
	art, err := env.st.InsertArtifact(ctx, store.TaskArtifact{
		RefID:       "art-cli-1",
		IterationID: "iter-goal",
		TaskID:      "T1",
		AttemptNo:   1,
		Kind:        "file",
		Title:       "CLI binary",
		RelPath:     "bin/cli",
	})
	if err != nil {
		t.Fatalf("insert artifact: %v", err)
	}

	rOK, err := env.mgr.HandleAssessGoal(ctx, json.RawMessage(fmt.Sprintf(`{
		"achieved": true,
		"summary": "CLI built and verified",
		"evidence": [
			{"kind":"task_accepted","taskId":"T1","summary":"T1 accepted"},
			{"kind":"artifact","artifactRef":%q,"summary":"binary produced"}
		]
	}`, art.RefID)), sessCtx)
	if err != nil {
		t.Fatalf("assess ok err: %v", err)
	}
	if !rOK.Accepted || !rOK.GoalAchieved {
		t.Fatalf("expected goal achieved with verified evidence, got %+v", rOK)
	}

	// 4. After goal achieved, further TriggerPlan and TriggerExplore MUST stop!
	_, _ = env.mgr.SaveConfig(ctx, store.ManagerConfig{
		IterationID:    "iter-goal",
		ExploreEnabled: true,
	})
	tp, _ := env.mgr.TriggerPlan(ctx, TriggerRequest{IterationID: "iter-goal", Force: true})
	te, _ := env.mgr.TriggerExplore(ctx, TriggerRequest{IterationID: "iter-goal", Force: true})
	if !tp.Skipped || tp.SkipReason != "goal_already_achieved" || !te.Skipped || te.SkipReason != "goal_already_achieved" {
		t.Fatalf("expected goal_already_achieved stops both plan and explore: tp=%+v te=%+v", tp, te)
	}
	if env.topics.sendCalls != 0 {
		t.Fatalf("expected 0 manager calls after goal achieved, got %d", env.topics.sendCalls)
	}
}

// I12: Autonomous exploration — ready threshold, batch cap, dedup, out-of-scope human gate, exponential backoff.
func TestI12_ExplorationThresholdDedupOutOfScopeAndBackoff(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.seedIteration(t, "iter-exp", "Improve iteration plugin reliability")

	if _, err := env.pr.SetPolicy(ctx, "iter-exp", store.PlanReviewAuto, "human:alice", "ev-exp-pol"); err != nil {
		t.Fatalf("set policy: %v", err)
	}
	if _, err := env.mgr.SaveConfig(ctx, store.ManagerConfig{
		IterationID:              "iter-exp",
		ExploreEnabled:           true,
		ExploreMinReadyTasks:     2,
		ExploreBatchSize:         2,
		ExploreAllowedScopes:     []string{"plugins/iteration"},
		ExploreForbiddenScopes:   []string{"src/daemon/security"},
		ExploreBaseIntervalMs:    60_000,
		ExploreMaxIntervalMs:     300_000,
		ExploreBackoffMultiplier: 2,
	}); err != nil {
		t.Fatalf("save config: %v", err)
	}

	// Seed 2 ready tasks -> TriggerExplore must skip (ready_tasks_sufficient).
	t1, _, _ := env.st.CreateTask(ctx, domain.Task{
		IterationID: "iter-exp", ID: "E1", Title: "Add retry metrics",
		AcceptanceCriteria: "metrics exported", Kind: domain.TaskKindComplete, Source: domain.SourceManual, Status: domain.TaskQueued,
	}, "ev-e1", "human:alice")
	_, _, _ = env.st.CreateTask(ctx, domain.Task{
		IterationID: "iter-exp", ID: "E2", Title: "Add lease test",
		AcceptanceCriteria: "test passes", Kind: domain.TaskKindComplete, Source: domain.SourceManual, Status: domain.TaskQueued,
	}, "ev-e2", "human:alice")
	_, _ = env.pr.ProposeVersion(ctx, planreview.ProposeInput{IterationID: "iter-exp", CreatedBy: "human:alice"})

	skipRes, err := env.mgr.TriggerExplore(ctx, TriggerRequest{IterationID: "iter-exp"})
	if err != nil {
		t.Fatalf("trigger explore err: %v", err)
	}
	if !skipRes.Skipped || skipRes.SkipReason != "ready_tasks_sufficient" || env.topics.sendCalls != 0 {
		t.Fatalf("want ready_tasks_sufficient with 0 calls, got res=%+v calls=%d", skipRes, env.topics.sendCalls)
	}

	// Accept E1 so ready count drops to 1 (< 2) -> TriggerExplore invokes manager once.
	_, _ = env.st.UpdateTaskStatus(ctx, "iter-exp", "E1", t1.Version, domain.TaskAccepted, "", "ev-acc-e1", "human:alice")
	run1, err := env.mgr.TriggerExplore(ctx, TriggerRequest{IterationID: "iter-exp"})
	if err != nil || !run1.Invoked || env.topics.sendCalls != 1 {
		t.Fatalf("want explore invoked (calls=1), got res=%+v err=%v calls=%d", run1, err, env.topics.sendCalls)
	}

	// Record a previously rejected proposal so dedup catches it.
	if _, err := env.mgr.RecordExplorationRejection(ctx, RejectExploreInput{
		IterationID: "iter-exp",
		Title:       "Add dark mode",
		Scope:       "plugins/iteration/ui",
		Reason:      "not a priority",
	}); err != nil {
		t.Fatalf("record rejection: %v", err)
	}

	sessCtx := gatewayplugin.SessionActionContext{
		Conversation: run1.TopicID,
		Agent:        "mgr-agent",
	}
	// Manager proposes: 1 dup of E1, 1 dup of rejected "Add dark mode", 1 in-scope, 1 out-of-scope, 1 over batch cap.
	expRes, err := env.mgr.HandleProposeExploration(ctx, json.RawMessage(`{
		"candidates": [
			{"id":"E-dup1","title":"Add retry metrics","acceptanceCriteria":"done","scope":"plugins/iteration"},
			{"id":"E-dup2","title":"Add dark mode","acceptanceCriteria":"done","scope":"plugins/iteration/ui"},
			{"id":"E-in","title":"Add backoff telemetry","acceptanceCriteria":"telemetry logged","scope":"plugins/iteration/planner"},
			{"id":"E-out","title":"Rewrite auth guard","acceptanceCriteria":"auth rewritten","scope":"src/daemon/security"},
			{"id":"E-extra","title":"Extra third item","acceptanceCriteria":"done","scope":"plugins/iteration/extra"}
		]
	}`), sessCtx)
	if err != nil {
		t.Fatalf("propose exploration err: %v", err)
	}
	if expRes.DeduplicatedCount != 2 {
		t.Fatalf("want 2 deduplicated, got %d (%+v)", expRes.DeduplicatedCount, expRes)
	}
	if expRes.OutOfScopeCount != 1 {
		t.Fatalf("want 1 out-of-scope, got %d (%+v)", expRes.OutOfScopeCount, expRes)
	}
	if len(expRes.AddedInScope) != 1 || expRes.AddedInScope[0] != "E-in" {
		t.Fatalf("want AddedInScope=[E-in], got %v", expRes.AddedInScope)
	}
	if len(expRes.PendingHuman) != 1 || expRes.PendingHuman[0] != "E-out" {
		t.Fatalf("want PendingHuman=[E-out], got %v", expRes.PendingHuman)
	}
	// Verify out-of-scope task is pending_approval (cannot dispatch without human!).
	outTask, err := env.st.GetTask(ctx, "iter-exp", "E-out")
	if err != nil || outTask.Status != domain.TaskPendingApproval {
		t.Fatalf("out-of-scope task must be pending_approval, got %+v err=%v", outTask, err)
	}

	// Finish turn 1.
	emitTurnEnded(t, env.mgr, run1.TopicID, run1.TurnID, gatewayplugin.TopicTurnStatusDone, 200, 100)

	// Mark E2 & E-in accepted so ready count drops to 0, then test exponential backoff on empty runs.
	e2, _ := env.st.GetTask(ctx, "iter-exp", "E2")
	_, _ = env.st.UpdateTaskStatus(ctx, "iter-exp", "E2", e2.Version, domain.TaskAccepted, "", "ev-acc-e2", "human:alice")
	eIn, _ := env.st.GetTask(ctx, "iter-exp", "E-in")
	_, _ = env.st.UpdateTaskStatus(ctx, "iter-exp", "E-in", eIn.Version, domain.TaskAccepted, "", "ev-acc-ein", "human:alice")

	// Empty exploration #1 -> backoff = 60s.
	run2, err := env.mgr.TriggerExplore(ctx, TriggerRequest{IterationID: "iter-exp"})
	if err != nil || !run2.Invoked {
		t.Fatalf("explore run2 failed: %+v err=%v", run2, err)
	}
	empty1, err := env.mgr.HandleProposeExploration(ctx, json.RawMessage(`{"noMoreWork":true,"summary":"nothing in scope"}`), sessCtx)
	if err != nil {
		t.Fatalf("empty1 err: %v", err)
	}
	emitTurnEnded(t, env.mgr, run2.TopicID, run2.TurnID, gatewayplugin.TopicTurnStatusDone, 100, 50)
	if empty1.ConsecutiveEmpty != 1 || empty1.NextAllowedAt != env.now.UnixMilli()+60_000 {
		t.Fatalf("want consecutiveEmpty=1 & 60s backoff, got %+v", empty1)
	}

	// Immediately triggering explore again MUST be skipped due to backoff (0 extra calls).
	blockedRes, err := env.mgr.TriggerExplore(ctx, TriggerRequest{IterationID: "iter-exp"})
	if err != nil || !blockedRes.Skipped || blockedRes.SkipReason != "explore_backoff_active" {
		t.Fatalf("want explore_backoff_active, got %+v err=%v", blockedRes, err)
	}
	if env.topics.sendCalls != 2 {
		t.Fatalf("backoff must prevent spinning: want sendCalls=2, got %d", env.topics.sendCalls)
	}

	// Advance 61s -> empty exploration #2 -> backoff doubles to 120s.
	env.advance(61 * time.Second)
	run3, err := env.mgr.TriggerExplore(ctx, TriggerRequest{IterationID: "iter-exp"})
	if err != nil || !run3.Invoked {
		t.Fatalf("explore run3 after backoff failed: %+v err=%v", run3, err)
	}
	empty2, err := env.mgr.HandleProposeExploration(ctx, json.RawMessage(`{"candidates":[]}`), sessCtx)
	if err != nil {
		t.Fatalf("empty2 err: %v", err)
	}
	emitTurnEnded(t, env.mgr, run3.TopicID, run3.TurnID, gatewayplugin.TopicTurnStatusDone, 100, 50)
	if empty2.ConsecutiveEmpty != 2 || empty2.NextAllowedAt != env.now.UnixMilli()+120_000 {
		t.Fatalf("want consecutiveEmpty=2 & 120s doubled backoff, got %+v", empty2)
	}
}

// Case 6: neither many short turns nor many tokens make the plugin start the main agent's session over; the person
// still can, and it goes on after that.
func TestTheMainAgentsSessionIsNotStartedOverByTheClock(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	const id = "iter-long"
	env.seedIteration(t, id, "Refactor storage engine")
	var cfg store.ManagerConfig
	if err := json.Unmarshal([]byte(`{"iterationId":"iter-long","sessionMaxTurns":2,"sessionMaxTokens":1000}`), &cfg); err != nil {
		t.Fatal(err)
	}
	if _, err := env.mgr.SaveConfig(ctx, cfg); err != nil {
		t.Fatalf("save config: %v", err)
	}
	if _, err := env.mem.Put(ctx, itermemory.PutRequest{
		IterationID: id,
		Key:         "constraint-wal",
		Category:    itermemory.CategoryConstraint,
		Content:     "Always keep SQLite WAL mode enabled.",
		Actor:       itermemory.ActorHuman,
		Source:      memory.Source{Kind: itermemory.SourceHuman, Ref: "me"},
	}); err != nil {
		t.Fatalf("put memory: %v", err)
	}
	turn := func(inTok, outTok int) TriggerResult {
		t.Helper()
		r, err := env.mgr.TriggerPlan(ctx, TriggerRequest{IterationID: id, Force: true})
		if err != nil || !r.Invoked {
			t.Fatalf("turn: %+v err=%v", r, err)
		}
		emitTurnEnded(t, env.mgr, r.TopicID, r.TurnID, gatewayplugin.TopicTurnStatusDone, inTok, outTok)
		return r
	}

	var first TriggerResult
	for i := 1; i <= 21; i++ {
		r := turn(30, 20)
		if i == 1 {
			first = r
		}
		if r.TopicID != first.TopicID || r.Generation != first.Generation {
			t.Fatalf("turn %d went elsewhere: %+v, first %+v", i, r, first)
		}
	}
	for i := 0; i < 3; i++ {
		turn(50_000, 10_000)
	}
	sess, err := env.st.GetManagerSession(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	if env.topics.resetCalls != 0 || sess.Generation != first.Generation || sess.ResetCount != 0 {
		t.Fatalf("the session was started over: resets=%d %+v", env.topics.resetCalls, sess)
	}
	if sess.TurnCount != 24 || sess.SessionTokens < 120_000 {
		t.Fatalf("what was used is no longer counted: turns=%d tokens=%d", sess.TurnCount, sess.SessionTokens)
	}

	reset, err := env.mgr.ResetSession(ctx, id, "")
	if err != nil {
		t.Fatalf("reset by the person: %v", err)
	}
	if env.topics.resetCalls != 1 || reset.Generation != first.Generation+1 || reset.TurnCount != 0 {
		t.Fatalf("reset: calls=%d %+v", env.topics.resetCalls, reset)
	}
	r := turn(10, 10)
	if r.TopicID != first.TopicID || r.Generation != reset.Generation || !strings.Contains(env.topics.lastPrompt, "Always keep SQLite WAL mode enabled.") {
		t.Fatalf("after the reset: %+v\n%s", r, env.topics.lastPrompt)
	}
	for i, p := range env.topics.prompts {
		if strings.Contains(strings.ToLower(p), "/compact") {
			t.Fatalf("prompt %d must never send compaction command", i)
		}
	}
}

// Case 4: the person changes the main agent and its model after its session was made. The next request goes to the
// new agent with the new model, the new agent's calls are taken and the old one's are not.
func TestTheMainAgentThePersonChoseNowIsTheOneAsked(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	const id = "iter-swap"
	env.seedIteration(t, id, "Ship v1")
	plan := func() TriggerResult {
		t.Helper()
		r, err := env.mgr.TriggerPlan(ctx, TriggerRequest{IterationID: id, Force: true})
		if err != nil || !r.Invoked {
			t.Fatalf("trigger: %+v err=%v", r, err)
		}
		return r
	}
	last := func() gatewayplugin.SendTopicMessageParams {
		t.Helper()
		return env.topics.sent[len(env.topics.sent)-1]
	}
	managers := func(c ...domain.RoleCandidate) {
		t.Helper()
		all := []domain.RoleCandidate{{Role: domain.RoleWorker, Ordinal: 0, AgentID: "worker-agent", Model: "flash"}}
		for i, m := range c {
			m.Role, m.Ordinal = domain.RoleManager, i
			all = append(all, m)
		}
		if err := env.st.SaveRoleCandidates(ctx, id, all); err != nil {
			t.Fatal(err)
		}
	}
	propose := func(agent string) error {
		_, err := env.mgr.HandleProposePlan(ctx, json.RawMessage(`{"tasks":[{"id":"A","title":"a","acceptanceCriteria":"a"}]}`),
			gatewayplugin.SessionActionContext{Conversation: env.topics.topicID, Agent: agent})
		return err
	}

	r1 := plan()
	if p := last(); p.AgentID != "mgr-agent" || p.Model != "pro" || p.Effort != "high" {
		t.Fatalf("first request: %+v", p)
	}
	emitTurnEnded(t, env.mgr, r1.TopicID, r1.TurnID, gatewayplugin.TopicTurnStatusDone, 10, 10)

	managers(domain.RoleCandidate{AgentID: "other-agent", Model: "ultra", Thinking: "low"})
	r2 := plan()
	if p := last(); p.AgentID != "other-agent" || p.Model != "ultra" || p.Effort != "low" || p.TopicID != r1.TopicID || r2.AgentID != "other-agent" {
		t.Fatalf("after the change: %+v %+v", p, r2)
	}
	if err := propose("other-agent"); err != nil {
		t.Fatalf("the new main agent's call was refused: %v", err)
	}
	if err := propose("mgr-agent"); !errors.Is(err, ErrAgentMismatch) {
		t.Fatalf("the old main agent's call: %v", err)
	}
	emitTurnEnded(t, env.mgr, r2.TopicID, r2.TurnID, gatewayplugin.TopicTurnStatusDone, 10, 10)

	managers(domain.RoleCandidate{AgentID: "other-agent", Model: "mega"})
	plan()
	if p := last(); p.AgentID != "other-agent" || p.Model != "mega" || p.Effort != "" {
		t.Fatalf("after a change of model only: %+v", p)
	}
	sess, _ := env.st.GetManagerSession(ctx, id)
	emitTurnEnded(t, env.mgr, sess.TopicID, sess.ActiveTurnID, gatewayplugin.TopicTurnStatusDone, 10, 10)

	// Nobody chosen any more: nothing is sent to whoever was asked before, and the lease is not kept.
	managers()
	sends := env.topics.sendCalls
	if _, err := env.mgr.TriggerPlan(ctx, TriggerRequest{IterationID: id, Force: true}); !errors.Is(err, ErrNoManagerCandidate) {
		t.Fatalf("without a main agent: %v", err)
	}
	if env.topics.sendCalls != sends {
		t.Fatalf("a request went out without a main agent")
	}
	managers(domain.RoleCandidate{AgentID: "third-agent"})
	plan()
	if p := last(); p.AgentID != "third-agent" || env.topics.ensureCalls != 1 {
		t.Fatalf("once there is one again: %+v ensure=%d", p, env.topics.ensureCalls)
	}
}

// With every main agent out, planning is not stopped until somebody looks: it is asked as before, and a turn that comes
// to nothing is tried again later by itself, with a time the run profile can wait for.
func TestPlanningGoesOnWhenEveryMainAgentIsOut(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	const id = "iter-out"
	env.seedIteration(t, id, "Ship v1")
	if err := env.st.SaveRoleCandidates(ctx, id, []domain.RoleCandidate{
		{Role: domain.RoleManager, Ordinal: 0, AgentID: "mgr-agent", Model: "pro"},
		{Role: domain.RoleManager, Ordinal: 1, AgentID: "backup-agent", Model: "flash"},
		{Role: domain.RoleWorker, Ordinal: 0, AgentID: "worker-agent"},
	}); err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	out := map[string]roles.AgentAvailability{}
	setOut := func(ids ...string) {
		mu.Lock()
		defer mu.Unlock()
		out = map[string]roles.AgentAvailability{}
		for _, a := range ids {
			out[a] = roles.AgentAvailability{Status: roles.AgentQuotaExhausted}
		}
	}
	mgr := NewManager(Dependencies{
		Store: env.st, PlanReview: env.pr, Memory: env.mem, Topics: env.topics, Scheduler: env.sched,
		Availability: scheduler.AgentAvailabilityFunc(func(context.Context, string) (map[string]roles.AgentAvailability, error) {
			mu.Lock()
			defer mu.Unlock()
			return maps.Clone(out), nil
		}),
	})
	last := func() string { return env.topics.sent[len(env.topics.sent)-1].AgentID }
	addTask := func(taskID string) {
		t.Helper()
		env.advance(time.Second)
		if _, _, err := env.st.CreateTask(ctx, domain.Task{IterationID: id, ID: taskID, Title: taskID, Source: domain.SourceManual, Status: domain.TaskQueued}, "ev-"+taskID, "human:me"); err != nil {
			t.Fatal(err)
		}
	}

	r, err := mgr.TriggerPlan(ctx, TriggerRequest{IterationID: id, Force: true})
	if err != nil || !r.Invoked || last() != "mgr-agent" {
		t.Fatalf("first: %+v %v", r, err)
	}
	emitTurnEnded(t, mgr, r.TopicID, r.TurnID, gatewayplugin.TopicTurnStatusDone, 10, 10)

	setOut("mgr-agent")
	addTask("A")
	if r, err = mgr.TriggerPlan(ctx, TriggerRequest{IterationID: id}); err != nil || !r.Invoked || last() != "backup-agent" {
		t.Fatalf("with the first out: %+v %v", r, err)
	}
	emitTurnEnded(t, mgr, r.TopicID, r.TurnID, gatewayplugin.TopicTurnStatusDone, 10, 10)

	setOut("mgr-agent", "backup-agent")
	addTask("B")
	if r, err = mgr.TriggerPlan(ctx, TriggerRequest{IterationID: id}); err != nil || !r.Invoked || last() != "backup-agent" {
		t.Fatalf("with everybody out it is asked as before: %+v %v", r, err)
	}
	emitTurnEnded(t, mgr, r.TopicID, r.TurnID, gatewayplugin.TopicTurnStatusFailed, 0, 0)
	env.advance(time.Second)
	sends := env.topics.sendCalls
	if r, err = mgr.TriggerPlan(ctx, TriggerRequest{IterationID: id}); err != nil || r.Invoked || r.SkipReason != "retry_backoff" || r.NextAllowedAt <= env.st.NowMs() {
		t.Fatalf("after the failed turn: %+v %v", r, err)
	}

	setOut()
	env.advance(2 * time.Minute)
	if r, err = mgr.TriggerPlan(ctx, TriggerRequest{IterationID: id}); err != nil || !r.Invoked || last() != "mgr-agent" || env.topics.sendCalls != sends+1 {
		t.Fatalf("once it is back: %+v %v", r, err)
	}

	// The one it was bound to is no longer the person's: nobody being free, their first is asked.
	emitTurnEnded(t, mgr, r.TopicID, r.TurnID, gatewayplugin.TopicTurnStatusDone, 10, 10)
	if err := env.st.SaveRoleCandidates(ctx, id, []domain.RoleCandidate{
		{Role: domain.RoleManager, Ordinal: 0, AgentID: "third-agent"},
		{Role: domain.RoleManager, Ordinal: 1, AgentID: "backup-agent"},
	}); err != nil {
		t.Fatal(err)
	}
	setOut("third-agent", "backup-agent")
	if r, err = mgr.TriggerPlan(ctx, TriggerRequest{IterationID: id, Force: true}); err != nil || !r.Invoked || last() != "third-agent" {
		t.Fatalf("bound one gone, everybody out: %+v %v", r, err)
	}
}
