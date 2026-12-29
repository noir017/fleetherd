package app

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planner"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

type fakeC6bTopics struct {
	sendCalls  int
	resetCalls int
	generation int
	topicID    string
}

func (f *fakeC6bTopics) EnsureTopic(_ context.Context, params gatewayplugin.EnsureTopicParams) (gatewayplugin.EnsureTopicResult, error) {
	if f.generation == 0 {
		f.generation = 1
	}
	if f.topicID == "" {
		f.topicID = "topic-c6b-main"
	}
	return gatewayplugin.EnsureTopicResult{
		Topic: gatewayplugin.TopicSummary{
			TopicID:       f.topicID,
			Key:           params.Key,
			Role:          params.Role,
			AgentID:       params.AgentID,
			ControlStatus: gatewayplugin.TopicControlStatusActive,
			Generation:    f.generation,
		},
		Created: true,
	}, nil
}

func (f *fakeC6bTopics) SendTopicMessage(_ context.Context, params gatewayplugin.SendTopicMessageParams) (gatewayplugin.SendTopicMessageResult, error) {
	f.sendCalls++
	return gatewayplugin.SendTopicMessageResult{
		TopicID: params.TopicID,
		TurnID:  "c6b-turn-1",
		Status:  "queued",
		AgentID: params.AgentID,
	}, nil
}

func (f *fakeC6bTopics) GetTopic(_ context.Context, _ gatewayplugin.GetTopicParams) (gatewayplugin.GetTopicResult, error) {
	return gatewayplugin.GetTopicResult{}, nil
}

func (f *fakeC6bTopics) GetTopicTurn(_ context.Context, _ gatewayplugin.GetTopicTurnParams) (gatewayplugin.GetTopicTurnResult, error) {
	return gatewayplugin.GetTopicTurnResult{}, nil
}

func (f *fakeC6bTopics) SetTopicTools(_ context.Context, _ gatewayplugin.SetTopicToolsParams) (gatewayplugin.SetTopicToolsResult, error) {
	return gatewayplugin.SetTopicToolsResult{}, nil
}

func (f *fakeC6bTopics) ResetTopicSession(_ context.Context, params gatewayplugin.ResetTopicSessionParams) (gatewayplugin.ResetTopicSessionResult, error) {
	f.resetCalls++
	f.generation++
	return gatewayplugin.ResetTopicSessionResult{
		Topic:      gatewayplugin.TopicSummary{TopicID: params.TopicID, Generation: f.generation},
		Generation: f.generation,
	}, nil
}

func TestC6bModules_RPCAndSessionActions(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 29, 12, 0, 0, 0, time.UTC)
	a := New(Options{
		DataDirOverride: t.TempDir(),
		Now:             func() time.Time { return now },
	})
	if err := a.initStorage(ctx, a.opts.DataDirOverride); err != nil {
		t.Fatalf("initStorage: %v", err)
	}
	t.Cleanup(func() { _ = a.closeStorage() })

	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store: %v", err)
	}
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:               "iter-c6b",
		Title:            "C6b Wire Test",
		Direction:        "Deliver manager planner",
		Status:           domain.IterationRunning,
		MaxConcurrency:   2,
		VerificationMode: domain.VerifyNone,
	}, "ev-c6b-1", "human:alice"); err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}
	if err := st.SaveRoleCandidates(ctx, "iter-c6b", []domain.RoleCandidate{
		{Role: domain.RoleManager, Ordinal: 0, AgentID: "mgr-1"},
	}); err != nil {
		t.Fatalf("SaveRoleCandidates: %v", err)
	}

	ft := &fakeC6bTopics{topicID: "topic-c6b-1", generation: 1}
	pMgr := planner.NewManager(planner.Dependencies{
		Store:      st,
		PlanReview: planreview.NewManager(st),
		Topics:     ft,
	})
	a.setService("c6b.planner", pMgr)

	// 1. Configure manager & limit via RPC handlers.
	if _, err := a.handleManagerConfigSet(ctx, json.RawMessage(`{
		"iterationId":"iter-c6b",
		"exploreEnabled":true,
		"exploreMinReadyTasks":2,
		"exploreBatchSize":2,
		"exploreAllowedScopes":["plugins/iteration"]
	}`)); err != nil {
		t.Fatalf("config.set: %v", err)
	}
	if _, err := a.handleManagerLimitSet(ctx, json.RawMessage(`{
		"iterationId":"iter-c6b",
		"managerDailyTokenLimit":5000,
		"actor":"human:alice"
	}`)); err != nil {
		t.Fatalf("limit.set: %v", err)
	}

	// 2. Ensure primary topic & trigger plan via RPC.
	if _, err := a.handleManagerTopicEnsure(ctx, json.RawMessage(`{"iterationId":"iter-c6b"}`)); err != nil {
		t.Fatalf("topic.ensure: %v", err)
	}
	trigAny, err := a.handleManagerPlanTrigger(ctx, json.RawMessage(`{"iterationId":"iter-c6b"}`))
	if err != nil {
		t.Fatalf("plan.trigger: %v", err)
	}
	trig := trigAny.(planner.TriggerResult)
	if !trig.Invoked || ft.sendCalls != 1 {
		t.Fatalf("expected invoked with 1 sendCall, got %+v calls=%d", trig, ft.sendCalls)
	}

	// 3. Call sessions.call for manager.propose_plan.
	scRaw, _ := json.Marshal(map[string]any{
		"action": planner.ActionProposePlan,
		"params": map[string]any{
			"tasksJson": `[{"id":"T1","title":"Write tests","acceptanceCriteria":"tests pass"}]`,
		},
		"context": map[string]any{
			"platform":     "web",
			"channel":      "main",
			"conversation": "topic-c6b-1",
			"agent":        "mgr-1",
			"session":      "sess-1",
			"turn":         1,
		},
	})
	resAny, err := a.handleSessionsCall(ctx, scRaw)
	if err != nil {
		t.Fatalf("sessions.call propose_plan: %v", err)
	}
	propRes := resAny.(planner.ProposePlanResult)
	if !propRes.RequiresHuman || len(propRes.CreatedTasks) != 1 {
		t.Fatalf("unexpected propose_plan result: %+v", propRes)
	}

	// 4. Deliver topic.turn.ended event via events.deliver -> records manager usage & releases lease.
	turnData, _ := json.Marshal(gatewayplugin.TopicTurnRecord{
		TurnID:  trig.TurnID,
		TopicID: "topic-c6b-1",
		AgentID: "mgr-1",
		Status:  gatewayplugin.TopicTurnStatusDone,
		Usage: &gatewayplugin.TopicTurnUsage{
			Tokens: &gatewayplugin.TopicTurnTokenCount{Input: 400, Output: 200, Total: 600},
		},
	})
	deliverRaw, _ := json.Marshal(map[string]any{
		"subscriptionId": "sub-c6b-1",
		"events": []map[string]any{
			{
				"id":     "ev-c6b-turn-1",
				"source": gatewayplugin.EventSourceGatewayTopics,
				"type":   gatewayplugin.EventTopicTurnEnded,
				"ts":     now.UnixMilli(),
				"data":   json.RawMessage(turnData),
			},
		},
	})
	if _, err := a.handleEventsDeliver(ctx, deliverRaw); err != nil {
		t.Fatalf("events.deliver: %v", err)
	}

	// 5. Verify status & usage via RPC.
	stAny, err := a.handleManagerStatus(ctx, json.RawMessage(`{"iterationId":"iter-c6b"}`))
	if err != nil {
		t.Fatalf("manager.status: %v", err)
	}
	mgrSt := stAny.(planner.ManagerStatus)
	if mgrSt.Usage.ManagerDailyUsedTokens != 600 || mgrSt.Usage.ManagerDailyLimit != 5000 {
		t.Fatalf("unexpected usage in status: %+v", mgrSt.Usage)
	}
	if mgrSt.Lease.Active {
		t.Fatalf("expected lease released after turn ended, got %+v", mgrSt.Lease)
	}
	_ = store.DefaultExploreBatchSize
}
