package app

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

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

	schedMgr, err := a.SchedulerManager()
	if err != nil {
		t.Fatalf("SchedulerManager: %v", err)
	}
	start := func(taskID string) string {
		t.Helper()
		res, err := schedMgr.StartInSlot(ctx, execution.StartAttemptRequest{
			IterationID: "iter-c5c", TaskID: taskID, AgentID: "worker-a", Cwd: "/tmp/c5c", GrantID: "grant-c5c", ScopeID: "iter-c5c", OperationID: "op-init-" + taskID,
		})
		if err != nil {
			t.Fatalf("start %s: %v", taskID, err)
		}
		return res.Session.TopicID
	}
	call := func(action, topicID, agent, params string) any {
		t.Helper()
		raw, _ := json.Marshal(gatewayplugin.SessionCallRequest{
			Action: action, Params: json.RawMessage(params),
			Context: gatewayplugin.SessionActionContext{Conversation: topicID, Agent: agent, Platform: "web"},
		})
		out, err := handlers["sessions.call"](ctx, raw)
		if err != nil {
			t.Fatalf("%s from %s: %v", action, topicID, err)
		}
		return out
	}
	// What the reviewer of the task's latest attempt says.
	verdict := func(taskID, params string) {
		t.Helper()
		run, err := st.GetLatestVerificationRun(ctx, "iter-c5c", taskID)
		if err != nil || run.TopicID == "" || run.Outcome != store.VerificationRunning {
			t.Fatalf("no reviewer at work on %s: %+v, %v", taskID, run, err)
		}
		call(verification.SubmitVerificationActionID, run.TopicID, "reviewer-1", params)
	}
	state := func(taskID string) store.TaskReworkState {
		t.Helper()
		out, err := handlers["iteration.rework.get"](ctx, json.RawMessage(`{"iterationId":"iter-c5c","taskId":"`+taskID+`"}`))
		if err != nil {
			t.Fatalf("rework.get %s: %v", taskID, err)
		}
		return out.(store.TaskReworkState)
	}

	// Handed in -> verified by itself -> turned down -> reworked in the same session.
	topic := start("T1")
	call(execution.SubmitResultActionID, topic, "worker-a", `{"status":"succeeded","summary":"v1","receiptId":"r1"}`)
	verdict("T1", `{"verdict":"reject","summary":"unit tests failed","findingsJson":"[\"nil pointer deref\"]"}`)
	if rw := state("T1"); rw.ReworkCount != 1 || !rw.LastReusedSession || rw.LastWorkerTopicID != topic {
		t.Fatalf("expected rework 1 reusing original topic, got %+v", rw)
	}

	// Turned down again, with the one rework used up -> the main agent is asked, once.
	call(execution.SubmitResultActionID, topic, "worker-a", `{"status":"succeeded","summary":"v2","receiptId":"r2"}`)
	verdict("T1", `{"verdict":"reject","summary":"still failing"}`)
	ivs, err := st.ListReworkInterventions(ctx, "iter-c5c", "T1")
	if err != nil || len(ivs) != 1 || ivs[0].TopicID == "" {
		t.Fatalf("expected one manager intervention, got %+v, %v", ivs, err)
	}
	scRes := call(rework.SubmitInterventionActionID, ivs[0].TopicID, "manager-1",
		`{"action":"change_approach","summary":"Use streaming parser","approach":"Switch from DOM to streaming parser","totalTokens":800}`).(*rework.SubmitInterventionResponse)
	if !scRes.Accepted || scRes.Action != rework.InterventionChangeApproach {
		t.Fatalf("unexpected manager submission result: %+v", scRes)
	}
	if n, err := st.GetLatestAttemptNo(ctx, "iter-c5c", "T1"); err != nil || n != 3 {
		t.Fatalf("latest attempt = %d, %v; want 3, started after the main agent's decision", n, err)
	}

	// Verify manager usage recorded under scope="manager".
	mgrTokens, err := st.SumDailyUsage(ctx, "iter-c5c", domain.UsageScopeManager, "2026-12-29")
	if err != nil || mgrTokens != 800 {
		t.Fatalf("expected 800 manager tokens, got %d err=%v", mgrTokens, err)
	}

	// A person turns a finished task down -> rework too.
	if _, _, err := st.CreateTask(ctx, domain.Task{
		ID: "T2", IterationID: "iter-c5c", Title: "Human rejected task", Source: domain.SourceManual, Status: domain.TaskQueued,
	}, "test", "ev-create-t2"); err != nil {
		t.Fatalf("CreateTask T2: %v", err)
	}
	if _, err := handlers["iteration.acceptance.policy.set"](ctx, json.RawMessage(`{"iterationId":"iter-c5c","mode":"all_confirm","actor":"human-1"}`)); err != nil {
		t.Fatalf("acceptance policy: %v", err)
	}
	call(execution.SubmitResultActionID, start("T2"), "worker-a", `{"status":"succeeded","summary":"t2-v1","receiptId":"r-t2-1"}`)
	verdict("T2", `{"verdict":"pass","summary":"fine","evidenceJson":"[{\"kind\":\"command\",\"command\":\"go test\",\"exitCode\":0,\"summary\":\"ok\"}]"}`)
	if _, err := handlers["iteration.acceptance.human.reject"](ctx, json.RawMessage(`{"iterationId":"iter-c5c","taskId":"T2","actor":"human-1","reason":"copy does not match brand tone"}`)); err != nil {
		t.Fatalf("human reject: %v", err)
	}
	if rw := state("T2"); rw.ReworkCount != 1 || !rw.LastReusedSession {
		t.Fatalf("expected human reject to trigger rework 1 with session reuse, got %+v", rw)
	}
}
