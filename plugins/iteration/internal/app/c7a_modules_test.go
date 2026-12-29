package app

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/limits"
	"github.com/noir017/fleetherd/plugins/iteration/internal/recovery"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
)

func TestC7aLimitsRPCsAndEvents(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 28, 14, 0, 0, 0, time.UTC)
	a := New(Options{Now: func() time.Time { return now }})
	if err := a.initStorage(ctx, t.TempDir()); err != nil {
		t.Fatalf("initStorage: %v", err)
	}
	defer func() { _ = a.closeStorage() }()

	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store: %v", err)
	}
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:     "iter-rpc",
		Title:  "RPC Limits Test",
		Status: domain.IterationRunning,
	}, "ev-create-iter-rpc", "test"); err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}

	reg := a.activeRegistry()
	handlers := reg.Handlers()

	// 1. iteration.limits.set
	setRaw, _ := json.Marshal(limits.Config{
		IterationID:            "iter-rpc",
		Timezone:               "Asia/Shanghai",
		Windows:                []limits.TimeWindow{{Start: "09:00", End: "23:00"}},
		MaxTasks:               5,
		ManagerDailyTokenLimit: 1000,
		WorkerDailyTokenLimit:  5000,
		MinQuotaRemaining:      0.2,
	})
	if _, err := handlers["iteration.limits.set"](ctx, setRaw); err != nil {
		t.Fatalf("iteration.limits.set: %v", err)
	}

	// 2. iteration.limits.get
	getRaw := json.RawMessage(`{"iterationId":"iter-rpc"}`)
	gotAny, err := handlers["iteration.limits.get"](ctx, getRaw)
	if err != nil {
		t.Fatalf("iteration.limits.get: %v", err)
	}
	gotMap := gotAny.(map[string]any)
	gotCfg := gotMap["config"].(limits.Config)
	if gotCfg.Timezone != "Asia/Shanghai" || gotCfg.MaxTasks != 5 || gotCfg.ManagerDailyTokenLimit != 1000 {
		t.Fatalf("unexpected config: %+v", gotCfg)
	}

	// 3. iteration.limits.usage.bind-topic + events.deliver topic.turn.ended
	bindRaw := json.RawMessage(`{"topicId":"mgr-topic-1","iterationId":"iter-rpc","scope":"manager"}`)
	if _, err := handlers["iteration.limits.usage.bind-topic"](ctx, bindRaw); err != nil {
		t.Fatalf("bind-topic: %v", err)
	}
	turnData, _ := json.Marshal(gatewayplugin.TopicTurnRecord{
		TopicID: "mgr-topic-1",
		TurnID:  "turn-99",
		AgentID: "mgr-1",
		Usage: &gatewayplugin.TopicTurnUsage{
			Tokens: &gatewayplugin.TopicTurnTokenCount{Input: 700, Output: 400, Total: 1100},
		},
	})
	evDeliver, _ := json.Marshal(map[string]any{
		"subscriptionId": "sub-1",
		"events": []gatewayplugin.PluginEvent{{
			ID:     "ev-1",
			Source: gatewayplugin.EventSourceGatewayTopics,
			Type:   gatewayplugin.EventTopicTurnEnded,
			Object: "mgr-topic-1",
			Data:   turnData,
		}},
	})
	if _, err := handlers[gatewayplugin.MethodEventsDeliver](ctx, evDeliver); err != nil {
		t.Fatalf("events.deliver: %v", err)
	}

	// 4. iteration.limits.check-manager -> exceeded (1100 >= 1000)
	chkAny, err := handlers["iteration.limits.check-manager"](ctx, getRaw)
	if err != nil {
		t.Fatalf("check-manager: %v", err)
	}
	chk := chkAny.(limits.ManagerBudgetDecision)
	if chk.Allowed || chk.Code != limits.CodeManagerTokenLimit {
		t.Fatalf("expected manager budget exceeded, got %+v", chk)
	}

	// 5. iteration.limits.status
	if _, err := handlers["iteration.limits.status"](ctx, getRaw); err != nil {
		t.Fatalf("iteration.limits.status: %v", err)
	}

	// 6. Invalid config rejected with InvalidParams RPC error.
	if _, err := handlers["iteration.limits.set"](ctx, json.RawMessage(`{"iterationId":"iter-rpc","timezone":"Invalid/Zone"}`)); err == nil {
		t.Fatalf("expected error for invalid timezone")
	}
}

func TestC7aGatewayAgentsRecoveryClearsC5aCooldownImmediately(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 28, 15, 0, 0, 0, time.UTC)
	a := New(Options{Now: func() time.Time { return now }})
	if err := a.initStorage(ctx, t.TempDir()); err != nil {
		t.Fatalf("initStorage: %v", err)
	}
	defer func() { _ = a.closeStorage() }()

	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store: %v", err)
	}
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:     "iter-ev-rec",
		Title:  "Event Recovery Test",
		Status: domain.IterationRunning,
	}, "ev-create-iter-ev-rec", "test"); err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}
	if err := st.SaveRoleCandidates(ctx, "iter-ev-rec", []domain.RoleCandidate{
		{Role: domain.RoleWorker, Ordinal: 1, AgentID: "agent-x"},
	}); err != nil {
		t.Fatalf("SaveRoleCandidates: %v", err)
	}

	// Seed agent-x as unavailable with an active cooldown in C5a store.
	recMgr, err := a.RecoveryManager()
	if err != nil {
		t.Fatalf("RecoveryManager: %v", err)
	}
	if _, err := recMgr.RecordAgentHealth(ctx, recovery.HealthObservation{
		AgentID:       "agent-x",
		Status:        string(roles.AgentUnavailable),
		Reason:        "host offline",
		CooldownUntil: now.Add(30 * time.Minute).UnixMilli(),
	}); err != nil {
		t.Fatalf("RecordAgentHealth: %v", err)
	}

	// Deliver gateway.agents agent.availability_changed recovery event via App event router.
	reg := a.activeRegistry()
	handlers := reg.Handlers()
	evData, _ := json.Marshal(gatewayplugin.AgentAvailabilityChangedEventData{
		AgentID:              "agent-x",
		PreviousAvailability: gatewayplugin.AgentAvailabilityUnavailable,
		Agent: gatewayplugin.AgentHealthRecord{
			AgentID:      "agent-x",
			HostStatus:   gatewayplugin.AgentHostStatusOnline,
			Availability: gatewayplugin.AgentAvailabilityAvailable,
			QuotaStatus:  gatewayplugin.AgentQuotaStatusUnknown,
		},
	})
	deliverRaw, _ := json.Marshal(map[string]any{
		"subscriptionId": "sub-agents",
		"events": []gatewayplugin.PluginEvent{{
			ID:     "ev-agent-rec-1",
			Source: gatewayplugin.EventSourceGatewayAgents,
			Type:   gatewayplugin.EventAgentAvailabilityChanged,
			Object: "agent-x",
			Data:   evData,
		}},
	})
	if _, err := handlers[gatewayplugin.MethodEventsDeliver](ctx, deliverRaw); err != nil {
		t.Fatalf("events.deliver: %v", err)
	}

	// Verify C5a agent_health was immediately updated to available with cooldown cleared.
	rec, err := st.GetAgentHealth(ctx, "agent-x")
	if err != nil {
		t.Fatalf("GetAgentHealth: %v", err)
	}
	if rec.Status != string(roles.AgentAvailable) || rec.CooldownUntil != 0 {
		t.Fatalf("expected agent-x immediately available with cooldown=0, got %+v", rec)
	}
}
