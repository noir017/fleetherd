package app

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/acceptance"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/rework"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
)

type fakeC5cTopics struct {
	fakeC3cTopics
	byID map[string]gatewayplugin.TopicSummary
	seq  int
}

func (f *fakeC5cTopics) OpenWorkSession(_ context.Context, p gatewayplugin.OpenWorkSessionParams) (gatewayplugin.OpenWorkSessionResult, error) {
	if f.byID == nil {
		f.byID = make(map[string]gatewayplugin.TopicSummary)
	}
	f.seq++
	id := fmt.Sprintf("web:main/c5c-%d", f.seq)
	sum := gatewayplugin.TopicSummary{
		TopicID:       id,
		Key:           p.Key,
		AgentID:       p.AgentID,
		ControlStatus: gatewayplugin.TopicControlStatusActive,
		Tools:         append([]string(nil), p.Tools...),
	}
	f.byID[id] = sum
	return gatewayplugin.OpenWorkSessionResult{
		Topic:   sum,
		Created: true,
		Turn:    json.RawMessage(fmt.Sprintf(`{"turnId":"turn-%d"}`, f.seq)),
	}, nil
}

func (f *fakeC5cTopics) GetTopic(_ context.Context, p gatewayplugin.GetTopicParams) (gatewayplugin.GetTopicResult, error) {
	if sum, ok := f.byID[p.TopicID]; ok {
		return gatewayplugin.GetTopicResult{Topic: sum}, nil
	}
	return gatewayplugin.GetTopicResult{}, fmt.Errorf("topic not found: %s", p.TopicID)
}

func TestC5cReworkRPCsAndVerificationRejectionWiring(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 29, 12, 0, 0, 0, time.UTC)
	a := New(Options{Now: func() time.Time { return now }})
	if err := a.initStorage(ctx, t.TempDir()); err != nil {
		t.Fatalf("initStorage: %v", err)
	}
	defer func() { _ = a.closeStorage() }()

	ft := &fakeC5cTopics{}
	a.mu.Lock()
	a.topics = ft
	a.mu.Unlock()

	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store: %v", err)
	}
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID: "iter-c5c", Title: "C5c RPC test", Status: domain.IterationRunning, MaxConcurrency: 2, VerificationMode: domain.VerifyAll,
	}, "evt-iter", "human"); err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}
	if err := st.SaveRoleCandidates(ctx, "iter-c5c", []domain.RoleCandidate{
		{Role: domain.RoleWorker, Ordinal: 1, AgentID: "worker-a"},
		{Role: domain.RoleWorker, Ordinal: 2, AgentID: "worker-b"},
		{Role: domain.RoleReviewer, Ordinal: 1, AgentID: "reviewer-1"},
		{Role: domain.RoleManager, Ordinal: 1, AgentID: "manager-1"},
	}); err != nil {
		t.Fatalf("SaveRoleCandidates: %v", err)
	}
	if _, _, err := st.CreateTask(ctx, domain.Task{
		ID: "T1", IterationID: "iter-c5c", Title: "Feature", Source: domain.SourceManual, Status: domain.TaskQueued,
	}, "evt-t1", "human"); err != nil {
		t.Fatalf("CreateTask: %v", err)
	}

	if _, err := st.SaveDispatchConfig(ctx, store.DispatchConfig{
		IterationID:       "iter-c5c",
		Host:              "local",
		Cwd:               "/tmp/c5c",
		GrantID:           "grant-c5c",
		ScopeID:           "iter-c5c",
		Purpose:           "work",
		ApprovedAgents:    []string{"worker-a", "worker-b", "reviewer-1", "manager-1"},
		HasApprovedAgents: true,
	}); err != nil {
		t.Fatalf("SetDispatchConfig: %v", err)
	}

	reg := NewRegistry()
	registerModules(reg, a)
	handlers := reg.Handlers()

	// Default policy is 3 reworks + 1 manager intervention.
	polOut, err := handlers["iteration.rework.policy.get"](ctx, json.RawMessage(`{"iterationId":"iter-c5c"}`))
	if err != nil {
		t.Fatalf("policy.get: %v", err)
	}
	pol := polOut.(store.ReworkPolicy)
	if pol.MaxReworks != 3 || pol.MaxManagerInterventions != 1 {
		t.Fatalf("unexpected default policy: %+v", pol)
	}

	// Override policy to 1 rework + 1 manager intervention.
	if _, err := handlers["iteration.rework.policy.set"](ctx, json.RawMessage(`{"iterationId":"iter-c5c","maxReworks":1,"maxManagerInterventions":1}`)); err != nil {
		t.Fatalf("policy.set: %v", err)
	}

	// Start and complete initial worker attempt.
	execMgr, err := a.ExecutionManager()
	if err != nil {
		t.Fatalf("ExecutionManager: %v", err)
	}
	initAttempt, err := execMgr.StartAttempt(ctx, execution.StartAttemptRequest{
		IterationID: "iter-c5c", TaskID: "T1", AgentID: "worker-a", Cwd: "/tmp/c5c", GrantID: "grant-c5c", ScopeID: "iter-c5c", OperationID: "op-init",
	})
	if err != nil {
		t.Fatalf("StartAttempt: %v", err)
	}
	if _, err := execMgr.HandleSubmitResult(ctx, json.RawMessage(`{"status":"succeeded","summary":"v1","receiptId":"r1"}`), gatewayplugin.SessionActionContext{
		Conversation: initAttempt.Session.TopicID,
		Agent:        "worker-a",
	}); err != nil {
		t.Fatalf("HandleSubmitResult init: %v", err)
	}

	// Trigger automatic rework via VerificationRejected callback (C4a -> C5c wiring).
	a.onVerificationCompleted(ctx, verification.VerificationCompletedEvent{
		IterationID:    "iter-c5c",
		TaskID:         "T1",
		AttemptNo:      initAttempt.Session.AttemptNo,
		VerificationNo: 1,
		Outcome:        store.VerificationRejected,
		Summary:        "unit tests failed",
		Findings:       []string{"nil pointer deref"},
	})

	stateOut, err := handlers["iteration.rework.get"](ctx, json.RawMessage(`{"iterationId":"iter-c5c","taskId":"T1"}`))
	if err != nil {
		t.Fatalf("rework.get: %v", err)
	}
	rwState := stateOut.(store.TaskReworkState)
	if rwState.ReworkCount != 1 || !rwState.LastReusedSession || rwState.LastWorkerTopicID != initAttempt.Session.TopicID {
		t.Fatalf("expected rework 1 reusing original topic, got %+v", rwState)
	}

	// Complete rework attempt #2, then trigger 2nd rejection via RPC -> manager intervention.
	if _, err := execMgr.HandleSubmitResult(ctx, json.RawMessage(`{"status":"succeeded","summary":"v2","receiptId":"r2"}`), gatewayplugin.SessionActionContext{
		Conversation: initAttempt.Session.TopicID,
		Agent:        "worker-a",
	}); err != nil {
		t.Fatalf("HandleSubmitResult rework: %v", err)
	}
	handleOut, err := handlers["iteration.rework.handle"](ctx, json.RawMessage(`{
		"iterationId":"iter-c5c",
		"taskId":"T1",
		"triggerKey":"verify:iter-c5c:T1:v2",
		"source":"verification_rejected",
		"summary":"still failing"
	}`))
	if err != nil {
		t.Fatalf("rework.handle: %v", err)
	}
	hRes := handleOut.(*rework.HandleResult)
	if hRes.Action != rework.ActionManagerIntervene || hRes.TopicID == "" {
		t.Fatalf("expected manager intervention, got %+v", hRes)
	}

	// Submit manager intervention via sessions.call (`manager.submit_intervention`).
	callRaw, _ := json.Marshal(gatewayplugin.SessionCallRequest{
		Action: rework.SubmitInterventionActionID,
		Params: json.RawMessage(`{"action":"change_approach","summary":"Use streaming parser","approach":"Switch from DOM to streaming parser","totalTokens":800}`),
		Context: gatewayplugin.SessionActionContext{
			Conversation: hRes.TopicID,
			Agent:        "manager-1",
			Platform:     "web",
		},
	})
	scOut, err := handlers["sessions.call"](ctx, callRaw)
	if err != nil {
		t.Fatalf("sessions.call manager.submit_intervention: %v", err)
	}
	scRes := scOut.(*rework.SubmitInterventionResponse)
	if !scRes.Accepted || scRes.Action != rework.InterventionChangeApproach || scRes.DispatchedAttempt != 3 {
		t.Fatalf("unexpected manager submission result: %+v", scRes)
	}

	// Verify manager usage recorded under scope="manager".
	mgrTokens, err := st.SumDailyUsage(ctx, "iter-c5c", domain.UsageScopeManager, "2026-12-29")
	if err != nil || mgrTokens != 800 {
		t.Fatalf("expected 800 manager tokens, got %d err=%v", mgrTokens, err)
	}

	// Verify C4c -> C5c wiring: human acceptance rejection triggers rework on another task T2.
	if _, _, err := st.CreateTask(ctx, domain.Task{
		ID: "T2", IterationID: "iter-c5c", Title: "Human rejected task", Source: domain.SourceManual, Status: domain.TaskQueued,
	}, "test", "ev-create-t2"); err != nil {
		t.Fatalf("CreateTask T2: %v", err)
	}
	t2Attempt, err := execMgr.StartAttempt(ctx, execution.StartAttemptRequest{
		IterationID: "iter-c5c", TaskID: "T2", AgentID: "worker-a", Cwd: "/tmp/c5c", GrantID: "grant-c5c", ScopeID: "iter-c5c", OperationID: "op-t2-init",
	})
	if err != nil {
		t.Fatalf("StartAttempt T2: %v", err)
	}
	if _, err := execMgr.HandleSubmitResult(ctx, json.RawMessage(`{"status":"succeeded","summary":"t2-v1","receiptId":"r-t2-1"}`), gatewayplugin.SessionActionContext{
		Conversation: t2Attempt.Session.TopicID,
		Agent:        "worker-a",
	}); err != nil {
		t.Fatalf("HandleSubmitResult T2: %v", err)
	}
	a.onAcceptanceDecisionForRework(ctx, acceptance.AcceptanceEvent{
		IterationID:  "iter-c5c",
		TaskID:       "T2",
		AcceptanceNo: 1,
		AttemptNo:    t2Attempt.Session.AttemptNo,
		Status:       store.AcceptanceStatusRejected,
		Reason:       "copy does not match brand tone",
		Actor:        "human-1",
	})
	t2StateOut, err := handlers["iteration.rework.get"](ctx, json.RawMessage(`{"iterationId":"iter-c5c","taskId":"T2"}`))
	if err != nil {
		t.Fatalf("rework.get T2: %v", err)
	}
	t2State := t2StateOut.(store.TaskReworkState)
	if t2State.ReworkCount != 1 || !t2State.LastReusedSession {
		t.Fatalf("expected C4c human reject to trigger rework 1 with session reuse, got %+v", t2State)
	}
}
