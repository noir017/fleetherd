package rework

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/recovery"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
)

type fakeTopics struct {
	seq         int
	topics      map[string]gatewayplugin.TopicSummary
	latestTurns map[string]*gatewayplugin.TopicTurnRecord
	openCalls   []gatewayplugin.OpenWorkSessionParams
	sendCalls   []gatewayplugin.SendTopicMessageParams
	toolCalls   []gatewayplugin.SetTopicToolsParams
	openErr     error
	getErr      error
	sendErr     error
}

func newFakeTopics() *fakeTopics {
	return &fakeTopics{
		topics:      make(map[string]gatewayplugin.TopicSummary),
		latestTurns: make(map[string]*gatewayplugin.TopicTurnRecord),
	}
}

func (f *fakeTopics) OpenWorkSession(_ context.Context, p gatewayplugin.OpenWorkSessionParams) (gatewayplugin.OpenWorkSessionResult, error) {
	f.openCalls = append(f.openCalls, p)
	if f.openErr != nil {
		return gatewayplugin.OpenWorkSessionResult{}, f.openErr
	}
	f.seq++
	id := fmt.Sprintf("topic-%d", f.seq)
	sum := gatewayplugin.TopicSummary{
		TopicID:       id,
		Key:           p.Key,
		AgentID:       p.AgentID,
		Cwd:           p.Cwd,
		Tools:         append([]string(nil), p.Tools...),
		ControlStatus: gatewayplugin.TopicControlStatusActive,
	}
	f.topics[id] = sum
	return gatewayplugin.OpenWorkSessionResult{
		Topic:   sum,
		Created: true,
		Turn:    json.RawMessage(fmt.Sprintf(`{"turnId":"turn-%d"}`, f.seq)),
	}, nil
}

func (f *fakeTopics) SendTopicMessage(_ context.Context, p gatewayplugin.SendTopicMessageParams) (gatewayplugin.SendTopicMessageResult, error) {
	f.sendCalls = append(f.sendCalls, p)
	if f.sendErr != nil {
		return gatewayplugin.SendTopicMessageResult{}, f.sendErr
	}
	f.seq++
	return gatewayplugin.SendTopicMessageResult{
		TopicID: p.TopicID,
		TurnID:  fmt.Sprintf("turn-%d", f.seq),
		Status:  "running",
	}, nil
}

func (f *fakeTopics) GetTopic(_ context.Context, p gatewayplugin.GetTopicParams) (gatewayplugin.GetTopicResult, error) {
	if f.getErr != nil {
		return gatewayplugin.GetTopicResult{}, f.getErr
	}
	id := p.TopicID
	for _, t := range f.topics {
		if id == "" && t.Key == p.Key {
			id = t.TopicID
		}
	}
	sum, ok := f.topics[id]
	if !ok {
		return gatewayplugin.GetTopicResult{}, gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, "topic is not owned by this plugin", json.RawMessage(`{"reason":"not_topic_owner"}`))
	}
	return gatewayplugin.GetTopicResult{Topic: sum, LatestTurn: f.latestTurns[id]}, nil
}

func (f *fakeTopics) GetTopicTurn(_ context.Context, p gatewayplugin.GetTopicTurnParams) (gatewayplugin.GetTopicTurnResult, error) {
	return gatewayplugin.GetTopicTurnResult{Turn: f.latestTurns[p.TopicID]}, nil
}

func (f *fakeTopics) ListTopics(_ context.Context, _ gatewayplugin.ListTopicsParams) (gatewayplugin.ListTopicsResult, error) {
	var out []gatewayplugin.TopicSummary
	for _, v := range f.topics {
		out = append(out, v)
	}
	return gatewayplugin.ListTopicsResult{Topics: out}, nil
}

func (f *fakeTopics) SetTopicTools(_ context.Context, p gatewayplugin.SetTopicToolsParams) (gatewayplugin.SetTopicToolsResult, error) {
	f.toolCalls = append(f.toolCalls, p)
	if sum, ok := f.topics[p.TopicID]; ok {
		sum.Tools = append([]string(nil), p.Tools...)
		f.topics[p.TopicID] = sum
	}
	return gatewayplugin.SetTopicToolsResult{TopicID: p.TopicID, Tools: p.Tools}, nil
}

func (f *fakeTopics) CloseTopic(_ context.Context, p gatewayplugin.CloseTopicParams) (gatewayplugin.CloseTopicResult, error) {
	delete(f.topics, p.TopicID)
	return gatewayplugin.CloseTopicResult{TopicID: p.TopicID, Closed: true}, nil
}

func (f *fakeTopics) ControlTopic(_ context.Context, _ gatewayplugin.ControlTopicParams) (gatewayplugin.ControlTopicResult, error) {
	return gatewayplugin.ControlTopicResult{}, nil
}

func (f *fakeTopics) ResetTopicSession(_ context.Context, _ gatewayplugin.ResetTopicSessionParams) (gatewayplugin.ResetTopicSessionResult, error) {
	return gatewayplugin.ResetTopicSessionResult{}, nil
}

type fakeVerifier struct {
	invalidated []string
}

func (f *fakeVerifier) InvalidateForRework(_ context.Context, iterID, taskID, reason, _ string) (int, error) {
	f.invalidated = append(f.invalidated, fmt.Sprintf("%s/%s:%s", iterID, taskID, reason))
	return 1, nil
}

type testEnv struct {
	st       *store.Store
	topics   *fakeTopics
	execMgr  *execution.Manager
	schedMgr *scheduler.Manager
	verifier *fakeVerifier
	mgr      *Manager
	wakes    []string
	now      time.Time
}

func newTestEnv(t *testing.T, withManager bool) *testEnv {
	t.Helper()
	ctx := context.Background()
	now := time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC)
	env := &testEnv{now: now}
	st, err := store.Open(ctx, t.TempDir(), store.Options{Now: func() time.Time { return env.now }})
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	ft := newFakeTopics()
	execMgr := execution.NewManager(execution.Dependencies{Store: st, Topics: ft})
	schedMgr := scheduler.NewManager(scheduler.Dependencies{
		Store:      st,
		PlanReview: planreview.NewManager(st),
		Starter:    execMgr,
	})
	fv := &fakeVerifier{}
	mgr := NewManager(Dependencies{
		Store:      st,
		Topics:     ft,
		Starter:    execMgr,
		Verifier:   fv,
		Lease:      schedMgr,
		PlanReview: planreview.NewManager(st),
		WakeScheduler: func(_ context.Context, iterID, reason string) {
			env.wakes = append(env.wakes, iterID+":"+reason)
		},
		Now: func() time.Time { return env.now },
	})

	env.st = st
	env.topics = ft
	env.execMgr = execMgr
	env.schedMgr = schedMgr
	env.verifier = fv
	env.mgr = mgr

	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:               "iter-1",
		Title:            "Test Iter",
		Direction:        "Ship reliable code",
		Status:           domain.IterationRunning,
		MaxConcurrency:   2,
		VerificationMode: domain.VerifyAll,
	}, "evt-iter-1", "human"); err != nil {
		t.Fatalf("create iteration: %v", err)
	}

	cands := []domain.RoleCandidate{
		{Role: domain.RoleWorker, Ordinal: 1, AgentID: "worker-a"},
		{Role: domain.RoleWorker, Ordinal: 2, AgentID: "worker-b"},
		{Role: domain.RoleReviewer, Ordinal: 1, AgentID: "reviewer-1"},
	}
	approved := []string{"worker-a", "worker-b", "reviewer-1"}
	if withManager {
		cands = append(cands, domain.RoleCandidate{Role: domain.RoleManager, Ordinal: 1, AgentID: "manager-1"})
		approved = append(approved, "manager-1")
	}
	if err := st.SaveRoleCandidates(ctx, "iter-1", cands); err != nil {
		t.Fatalf("save roles: %v", err)
	}
	if _, err := st.SaveDispatchConfig(ctx, store.DispatchConfig{
		IterationID:       "iter-1",
		Host:              "local",
		Cwd:               "/tmp/work",
		GrantID:           "grant-1",
		ScopeID:           "iter-1",
		Purpose:           "work",
		ApprovedAgents:    approved,
		HasApprovedAgents: true,
	}); err != nil {
		t.Fatalf("set dispatch config: %v", err)
	}
	return env
}

func (e *testEnv) seedTaskWithAttempt(t *testing.T, taskID string) *execution.StartAttemptResult {
	t.Helper()
	ctx := context.Background()
	if _, _, err := e.st.CreateTask(ctx, domain.Task{
		IterationID:        "iter-1",
		ID:                 taskID,
		Title:              "Task " + taskID,
		Description:        "Implement " + taskID,
		AcceptanceCriteria: "Tests pass",
		Kind:               domain.TaskKindComplete,
		Source:             domain.SourceManual,
		Status:             domain.TaskQueued,
	}, "evt-task-"+taskID, "human"); err != nil {
		t.Fatalf("create task %s: %v", taskID, err)
	}
	started, err := e.execMgr.StartAttempt(ctx, execution.StartAttemptRequest{
		IterationID: "iter-1",
		TaskID:      taskID,
		AgentID:     "worker-a",
		Cwd:         "/tmp/work",
		GrantID:     "grant-1",
		ScopeID:     "iter-1",
		Purpose:     "work",
		OperationID: "op-init-" + taskID,
	})
	if err != nil {
		t.Fatalf("start initial attempt: %v", err)
	}
	// Complete initial attempt via real HandleSubmitResult so topic is free for sequential rework attempts.
	e.submitAttemptSuccess(t, started.Session.TopicID, "worker-a", "initial-"+taskID)
	return started
}

func (e *testEnv) submitAttemptSuccess(t *testing.T, topicID, agentID, receiptID string) {
	t.Helper()
	ctx := context.Background()
	raw, _ := json.Marshal(map[string]any{
		"status":    "succeeded",
		"summary":   "completed " + receiptID,
		"receiptId": receiptID,
	})
	if _, err := e.execMgr.HandleSubmitResult(ctx, raw, gatewayplugin.SessionActionContext{
		Conversation: topicID,
		Agent:        agentID,
	}); err != nil {
		t.Fatalf("HandleSubmitResult(%s, %s): %v", topicID, receiptID, err)
	}
}

func TestDefaultThreePlusOneLifecycleAndIndependentBranch(t *testing.T) {
	ctx := context.Background()
	env := newTestEnv(t, true)
	initRes := env.seedTaskWithAttempt(t, "T1")
	origTopic := initRes.Session.TopicID

	// Add independent task T2 and downstream task T3 (depends on T1).
	if _, _, err := env.st.CreateTask(ctx, domain.Task{
		IterationID: "iter-1", ID: "T2", Title: "Independent", Kind: domain.TaskKindComplete, Source: domain.SourceManual, Status: domain.TaskQueued,
	}, "evt-t2", "human"); err != nil {
		t.Fatalf("create T2: %v", err)
	}
	if _, _, err := env.st.CreateTask(ctx, domain.Task{
		IterationID: "iter-1", ID: "T3", Title: "Downstream", Kind: domain.TaskKindComplete, Source: domain.SourceManual, Status: domain.TaskQueued,
	}, "evt-t3", "human"); err != nil {
		t.Fatalf("create T3: %v", err)
	}

	exit1 := 1
	// 3 automatic reworks (all reuse original worker topic).
	for i := 1; i <= 3; i++ {
		res, err := env.mgr.HandleTrigger(ctx, TriggerInput{
			IterationID:          "iter-1",
			TaskID:               "T1",
			TriggerKey:           fmt.Sprintf("verify:v%d", i),
			Source:               SourceVerificationRejected,
			VerificationNo:       i,
			Summary:              fmt.Sprintf("tests failed round %d", i),
			Findings:             []string{fmt.Sprintf("missing edge case %d", i)},
			Evidence:             []verification.EvidenceItem{{Kind: "command", Command: "go test", ExitCode: &exit1, Summary: "failed"}},
			ArtifactManifestHash: fmt.Sprintf("hash-v%d", i),
		})
		if err != nil {
			t.Fatalf("rework %d: %v", i, err)
		}
		if res.Action != ActionRework || !res.ReusedSession || res.TopicID != origTopic || res.ReworkCount != i {
			t.Fatalf("rework %d unexpected: %+v", i, res)
		}
		// Verify rework message delivered findings & evidence into original topic.
		lastSend := env.topics.sendCalls[len(env.topics.sendCalls)-1]
		if !strings.Contains(lastSend.Text, fmt.Sprintf("missing edge case %d", i)) || !strings.Contains(lastSend.Text, "go test") {
			t.Fatalf("rework prompt missing findings/evidence: %s", lastSend.Text)
		}
		// Finish the rework attempt so next round can run.
		env.submitAttemptSuccess(t, res.TopicID, "worker-a", fmt.Sprintf("rw-%d", i))
	}

	if len(env.verifier.invalidated) != 3 {
		t.Fatalf("expected 3 InvalidateForRework calls, got %d", len(env.verifier.invalidated))
	}

	// 4th rejection -> manager intervention ONCE under C3c planner lease.
	ivRes, err := env.mgr.HandleTrigger(ctx, TriggerInput{
		IterationID:    "iter-1",
		TaskID:         "T1",
		TriggerKey:     "verify:v4",
		Source:         SourceVerificationRejected,
		VerificationNo: 4,
		Summary:        "still failing after 3 reworks",
		Findings:       []string{"root cause unresolved"},
	})
	if err != nil {
		t.Fatalf("4th trigger: %v", err)
	}
	if ivRes.Action != ActionManagerIntervene || ivRes.ManagerInterventions != 1 || ivRes.PlannerLeaseToken == "" || ivRes.TopicID == "" {
		t.Fatalf("expected manager intervention with lease, got %+v", ivRes)
	}
	// Confirm planner lease is actively held.
	leaseStatus, err := env.schedMgr.GetPlannerLease(ctx, "iter-1")
	if err != nil || !leaseStatus.Active {
		t.Fatalf("expected active planner lease during manager intervention, got %+v err=%v", leaseStatus, err)
	}

	// Manager submits `reassign` to worker-b with token usage.
	subRes, err := env.mgr.HandleSubmitIntervention(ctx, json.RawMessage(`{
		"action":"reassign",
		"summary":"Switch to worker-b for fresh perspective",
		"targetAgentId":"worker-b",
		"approach":"Rewrite parser cleanly",
		"inputTokens":1200,
		"outputTokens":300
	}`), gatewayplugin.SessionActionContext{
		Conversation: ivRes.TopicID,
		Agent:        "manager-1",
	})
	if err != nil {
		t.Fatalf("submit intervention: %v", err)
	}
	if !subRes.Accepted || subRes.Action != InterventionReassign || subRes.DispatchedAttempt == 0 {
		t.Fatalf("unexpected submit response: %+v", subRes)
	}

	// Confirm planner lease was released and manager usage recorded under scope="manager".
	leaseAfter, _ := env.schedMgr.GetPlannerLease(ctx, "iter-1")
	if leaseAfter.Active {
		t.Fatalf("expected planner lease released after submission, got %+v", leaseAfter)
	}
	mgrUsage, err := env.st.SumDailyUsage(ctx, "iter-1", domain.UsageScopeManager, "2026-12-29")
	if err != nil || mgrUsage != 1500 {
		t.Fatalf("expected manager daily usage 1500, got %d err=%v", mgrUsage, err)
	}
	workerUsage, _ := env.st.SumDailyUsage(ctx, "iter-1", domain.UsageScopeWorker, "2026-12-29")
	if workerUsage != 0 {
		t.Fatalf("expected worker usage 0 (manager usage must stay under manager scope), got %d", workerUsage)
	}

	// Finish worker-b's attempt, then 5th rejection -> blocked for human (manager already used once).
	env.submitAttemptSuccess(t, subRes.DispatchedTopicID, "worker-b", "wb-1")
	blkRes, err := env.mgr.HandleTrigger(ctx, TriggerInput{
		IterationID:    "iter-1",
		TaskID:         "T1",
		TriggerKey:     "verify:v5",
		Source:         SourceVerificationRejected,
		VerificationNo: 5,
		Summary:        "worker-b also failed verification",
		Findings:       []string{"persistent spec ambiguity"},
	})
	if err != nil {
		t.Fatalf("5th trigger: %v", err)
	}
	if blkRes.Action != ActionBlockedHuman || blkRes.BlockReport == nil {
		t.Fatalf("expected blocked_human with report, got %+v", blkRes)
	}
	if blkRes.BlockReport.StuckOn == "" || blkRes.BlockReport.DecisionNeeded == "" || len(blkRes.BlockReport.Tried) < 4 {
		t.Fatalf("incomplete block report: %+v", blkRes.BlockReport)
	}
	t1, _ := env.st.GetTask(ctx, "iter-1", "T1")
	t2, _ := env.st.GetTask(ctx, "iter-1", "T2")
	if t1.Status != domain.TaskBlocked {
		t.Fatalf("expected T1 blocked, got %s", t1.Status)
	}
	if t2.Status != domain.TaskQueued {
		t.Fatalf("independent task T2 must not be blocked, got %s", t2.Status)
	}
	if len(env.wakes) == 0 {
		t.Fatalf("expected scheduler wake so independent tasks continue running")
	}
}

func TestReworkFallsBackToNewSessionWhenOriginalUnusable(t *testing.T) {
	ctx := context.Background()
	env := newTestEnv(t, true)
	initRes := env.seedTaskWithAttempt(t, "T1")

	// Simulate original topic closed/gone on gateway.
	delete(env.topics.topics, initRes.Session.TopicID)

	res, err := env.mgr.HandleTrigger(ctx, TriggerInput{
		IterationID: "iter-1",
		TaskID:      "T1",
		TriggerKey:  "verify:v1",
		Source:      SourceVerificationRejected,
		Summary:     "broken build",
	})
	if err != nil {
		t.Fatalf("rework fallback: %v", err)
	}
	if res.Action != ActionRework || res.ReusedSession || res.TopicID == initRes.Session.TopicID || res.TopicID == "" {
		t.Fatalf("expected fallback to new session, got %+v", res)
	}
}

func TestNoManagerConfiguredBlocksDirectlyAfterReworks(t *testing.T) {
	ctx := context.Background()
	env := newTestEnv(t, false)
	env.seedTaskWithAttempt(t, "T1")

	if _, err := env.mgr.SetPolicy(ctx, "iter-1", 1, 1, "human"); err != nil {
		t.Fatalf("set policy: %v", err)
	}
	r1, err := env.mgr.HandleTrigger(ctx, TriggerInput{
		IterationID: "iter-1", TaskID: "T1", TriggerKey: "v1", Source: SourceVerificationRejected, Summary: "fail 1",
	})
	if err != nil || r1.Action != ActionRework {
		t.Fatalf("expected rework 1, got %+v err=%v", r1, err)
	}
	env.submitAttemptSuccess(t, r1.TopicID, "worker-a", "no-mgr-rw-1")

	r2, err := env.mgr.HandleTrigger(ctx, TriggerInput{
		IterationID: "iter-1", TaskID: "T1", TriggerKey: "v2", Source: SourceVerificationRejected, Summary: "fail 2",
	})
	if err != nil {
		t.Fatalf("2nd trigger: %v", err)
	}
	if r2.Action != ActionBlockedHuman || r2.ManagerInterventions != 0 || r2.BlockReport == nil {
		t.Fatalf("expected direct human block with 0 manager calls, got %+v", r2)
	}
	t1, _ := env.st.GetTask(ctx, "iter-1", "T1")
	if t1.Status != domain.TaskBlocked || t1.WaitReason != "waiting_human_no_manager" {
		t.Fatalf("expected waiting_human_no_manager, got status=%s wait=%s", t1.Status, t1.WaitReason)
	}
}

func TestNetworkAndQuotaFailuresDoNotCountTowardRework(t *testing.T) {
	ctx := context.Background()
	env := newTestEnv(t, true)
	env.seedTaskWithAttempt(t, "T1")

	nonCounting := []struct {
		key string
		sig recovery.FailureSignal
	}{
		{"net-1", recovery.FailureSignal{TurnFailureReason: "connection", ErrorMessage: "connection reset"}},
		{"quota-1", recovery.FailureSignal{TurnFailureReason: "limit", ErrorMessage: "HTTP 429 quota exceeded"}},
		{"unavail-1", recovery.FailureSignal{TurnFailureReason: "startup", ErrorMessage: "host offline"}},
		{"unknown-1", recovery.FailureSignal{DisconnectedAfterSubmit: true}},
		{"cancel-1", recovery.FailureSignal{TurnFailureReason: "stopped"}},
	}
	for _, tc := range nonCounting {
		res, err := env.mgr.HandleTrigger(ctx, TriggerInput{
			IterationID:   "iter-1",
			TaskID:        "T1",
			TriggerKey:    tc.key,
			Source:        SourceExecutionFailed,
			FailureSignal: &tc.sig,
		})
		if err != nil {
			t.Fatalf("%s: %v", tc.key, err)
		}
		if res.Action != ActionIgnoredNonCounting || res.Counted || res.ReworkCount != 0 {
			t.Fatalf("%s should not count toward rework, got %+v", tc.key, res)
		}
	}

	// Real verification rejection still starts at rework 1 of 3.
	r1, err := env.mgr.HandleTrigger(ctx, TriggerInput{
		IterationID: "iter-1", TaskID: "T1", TriggerKey: "verify:v1", Source: SourceVerificationRejected, Summary: "real defect",
	})
	if err != nil || r1.Action != ActionRework || r1.ReworkCount != 1 {
		t.Fatalf("expected rework 1 after non-counting failures, got %+v err=%v", r1, err)
	}
}

func TestManagerActionsSplitChangeApproachEscalateAndGuard(t *testing.T) {
	ctx := context.Background()
	env := newTestEnv(t, true)
	env.seedTaskWithAttempt(t, "T1")
	_, _ = env.mgr.SetPolicy(ctx, "iter-1", 0, 1, "human")

	ivRes, err := env.mgr.HandleTrigger(ctx, TriggerInput{
		IterationID: "iter-1", TaskID: "T1", TriggerKey: "v1", Source: SourceVerificationRejected, Summary: "too big",
	})
	if err != nil || ivRes.Action != ActionManagerIntervene {
		t.Fatalf("expected manager intervention, got %+v err=%v", ivRes, err)
	}

	// Unapproved worker reassignment must be rejected without consuming decision or releasing lease.
	_, err = env.mgr.HandleSubmitIntervention(ctx, json.RawMessage(`{
		"action":"reassign",
		"summary":"Try rogue agent",
		"targetAgentId":"rogue-agent"
	}`), gatewayplugin.SessionActionContext{Conversation: ivRes.TopicID, Agent: "manager-1"})
	if !errors.Is(err, ErrUnapprovedWorker) {
		t.Fatalf("expected ErrUnapprovedWorker, got %v", err)
	}

	// Split under PlanReviewEveryChange creates pending_approval subtasks.
	pr := planreview.NewManager(env.st)
	if _, err := pr.SetPolicy(ctx, "iter-1", store.PlanReviewEveryChange, "evt-plan-pol", "human"); err != nil {
		t.Fatalf("set plan policy: %v", err)
	}
	splitRes, err := env.mgr.HandleSubmitIntervention(ctx, json.RawMessage(`{
		"action":"split",
		"summary":"Split into two focused tasks",
		"subtasksJson":"[{\"id\":\"T1a\",\"title\":\"Part A\"},{\"id\":\"T1b\",\"title\":\"Part B\",\"dependsOn\":[\"T1a\"]}]"
	}`), gatewayplugin.SessionActionContext{Conversation: ivRes.TopicID, Agent: "manager-1"})
	if err != nil {
		t.Fatalf("split failed: %v", err)
	}
	if !splitRes.PendingPlanApprove || len(splitRes.CreatedSubtasks) != 2 {
		t.Fatalf("unexpected split result: %+v", splitRes)
	}
	t1a, err := env.st.GetTask(ctx, "iter-1", "T1a")
	if err != nil || t1a.Status != domain.TaskPendingApproval {
		t.Fatalf("expected T1a pending_approval, got %+v err=%v", t1a, err)
	}

	// Test escalate on T2.
	env.seedTaskWithAttempt(t, "T2")
	iv2, err := env.mgr.HandleTrigger(ctx, TriggerInput{
		IterationID: "iter-1", TaskID: "T2", TriggerKey: "v1", Source: SourceHumanRejected, Reason: "wrong API contract",
	})
	if err != nil || iv2.Action != ActionManagerIntervene {
		t.Fatalf("expected manager intervention for T2, got %+v err=%v", iv2, err)
	}
	escRes, err := env.mgr.HandleSubmitIntervention(ctx, json.RawMessage(`{
		"action":"escalate",
		"summary":"External credential required",
		"cannotSolveReason":"Missing OAuth client secret",
		"triedSummary":"Tried local mock but real endpoint needed",
		"humanDecisionNeeded":"Provide staging OAuth secret or approve mock-only scope",
		"totalTokens":420
	}`), gatewayplugin.SessionActionContext{Conversation: iv2.TopicID, Agent: "manager-1"})
	if err != nil || escRes.BlockReport == nil || escRes.BlockReport.DecisionNeeded == "" {
		t.Fatalf("unexpected escalate result: %+v err=%v", escRes, err)
	}
	t2, _ := env.st.GetTask(ctx, "iter-1", "T2")
	if t2.Status != domain.TaskBlocked || t2.WaitReason != "waiting_human_manager_escalated" {
		t.Fatalf("expected T2 blocked by manager escalation, got status=%s wait=%s", t2.Status, t2.WaitReason)
	}
}

func TestPlannerLeaseContentionAndDuplicateRestartIdempotency(t *testing.T) {
	ctx := context.Background()
	env := newTestEnv(t, true)
	env.seedTaskWithAttempt(t, "T1")
	_, _ = env.mgr.SetPolicy(ctx, "iter-1", 1, 1, "human")

	// First rework + duplicate replay of exact same trigger.
	r1, err := env.mgr.HandleTrigger(ctx, TriggerInput{
		IterationID: "iter-1", TaskID: "T1", TriggerKey: "verify:v1", Source: SourceVerificationRejected, Summary: "defect",
	})
	if err != nil || r1.Action != ActionRework || r1.ReworkCount != 1 {
		t.Fatalf("r1: %+v err=%v", r1, err)
	}
	dup, err := env.mgr.HandleTrigger(ctx, TriggerInput{
		IterationID: "iter-1", TaskID: "T1", TriggerKey: "verify:v1", Source: SourceVerificationRejected, Summary: "defect",
	})
	if err != nil || !dup.Deduplicated || dup.ReworkCount != 1 {
		t.Fatalf("expected deduplicated replay with rework_count=1, got %+v err=%v", dup, err)
	}
	env.submitAttemptSuccess(t, r1.TopicID, "worker-a", "lease-rw-1")

	// Acquire planner lease externally -> manager intervention must wait without incrementing count.
	extLease, err := env.schedMgr.AcquirePlannerLease(ctx, "iter-1", "other-planner", 5*time.Minute)
	if err != nil {
		t.Fatalf("acquire external lease: %v", err)
	}
	held, err := env.mgr.HandleTrigger(ctx, TriggerInput{
		IterationID: "iter-1", TaskID: "T1", TriggerKey: "verify:v2", Source: SourceVerificationRejected, Summary: "still broken",
	})
	if err != nil || held.Action != ActionManagerLeaseHeld || held.ManagerInterventions != 0 {
		t.Fatalf("expected manager_lease_held with 0 interventions, got %+v err=%v", held, err)
	}

	// Release external lease -> retry succeeds ONCE.
	_, _ = env.schedMgr.ReleasePlannerLease(ctx, "iter-1", "other-planner", extLease.Token)
	ivRes, err := env.mgr.HandleTrigger(ctx, TriggerInput{
		IterationID: "iter-1", TaskID: "T1", TriggerKey: "verify:v2", Source: SourceVerificationRejected, Summary: "still broken",
	})
	if err != nil || ivRes.Action != ActionManagerIntervene || ivRes.ManagerInterventions != 1 {
		t.Fatalf("expected manager intervention once lease released, got %+v err=%v", ivRes, err)
	}
	openCountBeforeRestart := len(env.topics.openCalls)

	// Simulate plugin restart (new Manager instance on same DB) + duplicate event + Reconcile.
	restarted := NewManager(Dependencies{
		Store:    env.st,
		Topics:   env.topics,
		Starter:  env.execMgr,
		Verifier: env.verifier,
		Lease:    env.schedMgr,
		Now:      func() time.Time { return env.now },
	})
	dupAfterRestart, err := restarted.HandleTrigger(ctx, TriggerInput{
		IterationID: "iter-1", TaskID: "T1", TriggerKey: "verify:v2", Source: SourceVerificationRejected, Summary: "still broken",
	})
	if err != nil || !dupAfterRestart.Deduplicated || dupAfterRestart.ManagerInterventions != 1 {
		t.Fatalf("expected deduplicated after restart, got %+v err=%v", dupAfterRestart, err)
	}
	env.topics.latestTurns[ivRes.TopicID] = &gatewayplugin.TopicTurnRecord{TurnID: "turn-mgr", Status: gatewayplugin.TopicTurnStatusRunning}
	recRep, err := restarted.Reconcile(ctx)
	if err != nil || recRep.Checked != 1 || recRep.StillRunning != 1 {
		t.Fatalf("expected active intervention kept running on reconcile, got %+v err=%v", recRep, err)
	}
	if len(env.topics.openCalls) != openCountBeforeRestart {
		t.Fatalf("restart/reconcile must not open duplicate manager sessions: before=%d after=%d", openCountBeforeRestart, len(env.topics.openCalls))
	}
}
