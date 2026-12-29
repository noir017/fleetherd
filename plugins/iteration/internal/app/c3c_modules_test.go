package app

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"sync"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

type fakeC3cTopics struct {
	mu     sync.Mutex
	opened []gatewayplugin.OpenWorkSessionParams
	seq    int
	ended  map[string]gatewayplugin.TopicTurnRecord // the last turn of a topic, once it is over
}

// turnEnded has a's gateway show that a turn has ended, as it does before it tells of it.
func turnEnded(a *App, data []byte) {
	var turn gatewayplugin.TopicTurnRecord
	_ = json.Unmarshal(data, &turn)
	f := a.topics.(*fakeC3cTopics)
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.ended == nil {
		f.ended = map[string]gatewayplugin.TopicTurnRecord{}
	}
	f.ended[turn.TopicID] = turn
}

func (f *fakeC3cTopics) OpenWorkSession(_ context.Context, p gatewayplugin.OpenWorkSessionParams) (gatewayplugin.OpenWorkSessionResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.seq++
	f.opened = append(f.opened, p)
	return gatewayplugin.OpenWorkSessionResult{
		Topic: gatewayplugin.TopicSummary{
			TopicID: fmt.Sprintf("web:main/c3c-%d", f.seq),
			Key:     p.Key,
			AgentID: p.AgentID,
		},
		Turn:    json.RawMessage(fmt.Sprintf(`{"turnId":"turn-%d"}`, f.seq)),
		Created: true,
	}, nil
}

func (f *fakeC3cTopics) SendTopicMessage(_ context.Context, _ gatewayplugin.SendTopicMessageParams) (gatewayplugin.SendTopicMessageResult, error) {
	return gatewayplugin.SendTopicMessageResult{}, nil
}

func (f *fakeC3cTopics) GetTopic(_ context.Context, p gatewayplugin.GetTopicParams) (gatewayplugin.GetTopicResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if turn, ok := f.ended[p.TopicID]; ok {
		return gatewayplugin.GetTopicResult{Topic: gatewayplugin.TopicSummary{TopicID: p.TopicID, ControlStatus: gatewayplugin.TopicControlStatusActive}, LatestTurn: &turn}, nil
	}
	return gatewayplugin.GetTopicResult{
		Topic: gatewayplugin.TopicSummary{TopicID: p.TopicID, ControlStatus: gatewayplugin.TopicControlStatusActive},
		LatestTurn: &gatewayplugin.TopicTurnRecord{
			TurnID: "turn-1",
			Status: gatewayplugin.TopicTurnStatusRunning,
		},
	}, nil
}

func (f *fakeC3cTopics) ListTopics(_ context.Context, _ gatewayplugin.ListTopicsParams) (gatewayplugin.ListTopicsResult, error) {
	return gatewayplugin.ListTopicsResult{}, nil
}

func (f *fakeC3cTopics) GetTopicTurn(_ context.Context, p gatewayplugin.GetTopicTurnParams) (gatewayplugin.GetTopicTurnResult, error) {
	return gatewayplugin.GetTopicTurnResult{
		Turn: &gatewayplugin.TopicTurnRecord{TurnID: p.TurnID, Status: gatewayplugin.TopicTurnStatusRunning},
	}, nil
}

func (f *fakeC3cTopics) CloseTopic(_ context.Context, p gatewayplugin.CloseTopicParams) (gatewayplugin.CloseTopicResult, error) {
	return gatewayplugin.CloseTopicResult{}, nil
}

func (f *fakeC3cTopics) SetTopicTools(_ context.Context, _ gatewayplugin.SetTopicToolsParams) (gatewayplugin.SetTopicToolsResult, error) {
	return gatewayplugin.SetTopicToolsResult{}, nil
}

func (f *fakeC3cTopics) ControlTopic(_ context.Context, _ gatewayplugin.ControlTopicParams) (gatewayplugin.ControlTopicResult, error) {
	return gatewayplugin.ControlTopicResult{}, nil
}

func (f *fakeC3cTopics) ResetTopicSession(_ context.Context, _ gatewayplugin.ResetTopicSessionParams) (gatewayplugin.ResetTopicSessionResult, error) {
	return gatewayplugin.ResetTopicSessionResult{}, nil
}

func TestC3cEndToEndSubmitResultTriggersImmediateBackfill(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 29, 12, 0, 0, 0, time.UTC)
	a := New(Options{
		Logger: io.Discard,
		Now:    func() time.Time { return now },
	})
	if err := a.initStorage(ctx, t.TempDir()); err != nil {
		t.Fatalf("initStorage: %v", err)
	}
	defer func() { _ = a.closeStorage() }()

	topics := &fakeC3cTopics{}
	a.mu.Lock()
	a.topics = topics
	a.mu.Unlock()

	st, err := a.Store()
	if err != nil {
		t.Fatalf("store: %v", err)
	}
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:               "iter-e2e",
		Title:            "E2E Queue",
		Status:           domain.IterationRunning,
		MaxConcurrency:   1,
		VerificationMode: domain.VerifyNone,
	}, "evt-iter", "human:tester"); err != nil {
		t.Fatalf("create iteration: %v", err)
	}
	if err := st.SaveRoleCandidates(ctx, "iter-e2e", roles.Flatten(roles.Config{
		Worker: []domain.RoleCandidate{{AgentID: "worker-a"}},
	})); err != nil {
		t.Fatalf("save roles: %v", err)
	}
	for _, tk := range []domain.Task{
		{IterationID: "iter-e2e", ID: "T1", Title: "First", Priority: 10, Source: domain.SourceManual, Kind: domain.TaskKindComplete},
		{IterationID: "iter-e2e", ID: "T2", Title: "Second", Priority: 5, Source: domain.SourceManual, Kind: domain.TaskKindComplete},
	} {
		if _, _, err := st.CreateTask(ctx, tk, "evt-"+tk.ID, "human:tester"); err != nil {
			t.Fatalf("create task %s: %v", tk.ID, err)
		}
	}
	pr := planreview.NewManager(st)
	prop, err := pr.ProposeVersion(ctx, planreview.ProposeInput{IterationID: "iter-e2e", CreatedBy: "human:tester"})
	if err != nil {
		t.Fatalf("propose: %v", err)
	}
	if _, err := pr.ApproveVersion(ctx, planreview.DecideInput{IterationID: "iter-e2e", VersionNo: prop.Version.VersionNo, HumanActor: "human:tester"}); err != nil {
		t.Fatalf("approve: %v", err)
	}

	// Before config.set, Wake must block with dispatch_config_missing and open 0 topics.
	preWakeRaw, _ := json.Marshal(scheduler.WakeRequest{IterationID: "iter-e2e", Reason: "before_config"})
	preWakeAny, err := a.handleSchedulerWake(ctx, preWakeRaw)
	if err != nil {
		t.Fatalf("pre-config wake: %v", err)
	}
	preWake := preWakeAny.(scheduler.WakeResult)
	if len(preWake.Dispatched) != 0 || len(preWake.Blocked) == 0 || preWake.Blocked[0].Code != "dispatch_config_missing" {
		t.Fatalf("expected dispatch_config_missing before config.set, got %+v", preWake)
	}

	// Save dispatch config via RPC handler -> auto-wakes and dispatches T1 immediately (MaxConcurrency=1).
	cfgRaw, _ := json.Marshal(store.DispatchConfig{
		IterationID: "iter-e2e",
		Host:        "local",
		Cwd:         "/tmp/work",
		GrantID:     "grant-1",
		ScopeID:     "scope-1",
	})
	if _, err := a.handleSchedulerConfigSet(ctx, cfgRaw); err != nil {
		t.Fatalf("config.set: %v", err)
	}

	t1Sess, err := st.GetAttemptSession(ctx, "iter-e2e", "T1", 1)
	if err != nil || t1Sess.TopicID == "" {
		t.Fatalf("expected T1 auto-dispatched after config.set, got sess=%+v err=%v", t1Sess, err)
	}
	t1TopicID := t1Sess.TopicID

	// Subsequent manual Wake while T1 holds the single slot is a clean no-op.
	wakeRaw, _ := json.Marshal(scheduler.WakeRequest{IterationID: "iter-e2e", Reason: "start"})
	wakeAny, err := a.handleSchedulerWake(ctx, wakeRaw)
	if err != nil {
		t.Fatalf("wake: %v", err)
	}
	wakeRes := wakeAny.(scheduler.WakeResult)
	if wakeRes.ActiveBefore != 1 || len(wakeRes.Dispatched) != 0 {
		t.Fatalf("expected T1 already active and 0 extra dispatches, got %+v", wakeRes)
	}

	// Worker submits result for T1 via bound MCP session action -> must IMMEDIATELY dispatch T2!
	submitParams, _ := json.Marshal(map[string]any{
		"status":    "succeeded",
		"summary":   "T1 done",
		"receiptId": "rcpt-t1",
	})
	callRaw, _ := json.Marshal(gatewayplugin.SessionCallRequest{
		Action: execution.SubmitResultActionID,
		Params: submitParams,
		Context: gatewayplugin.SessionActionContext{
			Platform:     "web",
			Conversation: t1TopicID,
			Agent:        "worker-a",
			Session:      "sess-1",
			Turn:         1,
		},
	})
	if _, err := a.handleSessionsCall(ctx, callRaw); err != nil {
		t.Fatalf("submit_result: %v", err)
	}

	topics.mu.Lock()
	openedCount := len(topics.opened)
	topics.mu.Unlock()
	if openedCount != 2 {
		t.Fatalf("expected 2 work sessions opened (T1 + immediate backfill T2), got %d", openedCount)
	}

	t2, err := st.GetTask(ctx, "iter-e2e", "T2")
	if err != nil {
		t.Fatalf("get T2: %v", err)
	}
	if t2.Status != domain.TaskRunning {
		t.Fatalf("expected T2 status running after T1 finished, got %s", t2.Status)
	}
}

func TestC3cAttemptSucceededAdvancesToVerificationAndAcceptance(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 29, 12, 0, 0, 0, time.UTC)

	t.Run("verifying starts verification automatically", func(t *testing.T) {
		a := New(Options{Logger: io.Discard, Now: func() time.Time { return now }})
		if err := a.initStorage(ctx, t.TempDir()); err != nil {
			t.Fatalf("initStorage: %v", err)
		}
		defer func() { _ = a.closeStorage() }()
		topics := &fakeC3cTopics{}
		a.mu.Lock()
		a.topics = topics
		a.mu.Unlock()

		st, _ := a.Store()
		if _, err := st.CreateIteration(ctx, domain.Iteration{
			ID:               "iter-v",
			Title:            "Auto Verify",
			Status:           domain.IterationRunning,
			MaxConcurrency:   1,
			VerificationMode: domain.VerifyAll,
		}, "evt-iter", "human:tester"); err != nil {
			t.Fatalf("create iteration: %v", err)
		}
		if err := st.SaveRoleCandidates(ctx, "iter-v", roles.Flatten(roles.Config{
			Worker:   []domain.RoleCandidate{{AgentID: "worker-a"}},
			Reviewer: []domain.RoleCandidate{{AgentID: "reviewer-a"}},
		})); err != nil {
			t.Fatalf("save roles: %v", err)
		}
		if _, _, err := st.CreateTask(ctx, domain.Task{
			IterationID: "iter-v", ID: "T1", Title: "Needs Verify", Priority: 10, Source: domain.SourceManual, Kind: domain.TaskKindComplete,
		}, "evt-t1", "human:tester"); err != nil {
			t.Fatalf("create T1: %v", err)
		}
		pr := planreview.NewManager(st)
		prop, _ := pr.ProposeVersion(ctx, planreview.ProposeInput{IterationID: "iter-v", CreatedBy: "human:tester"})
		_, _ = pr.ApproveVersion(ctx, planreview.DecideInput{IterationID: "iter-v", VersionNo: prop.Version.VersionNo, HumanActor: "human:tester"})

		cfgRaw, _ := json.Marshal(store.DispatchConfig{IterationID: "iter-v", Host: "local", Cwd: "/tmp/work", GrantID: "grant-1", ScopeID: "scope-1"})
		if _, err := a.handleSchedulerConfigSet(ctx, cfgRaw); err != nil {
			t.Fatalf("config.set: %v", err)
		}
		wakeRaw, _ := json.Marshal(scheduler.WakeRequest{IterationID: "iter-v", Reason: "start"})
		if _, err := a.handleSchedulerWake(ctx, wakeRaw); err != nil {
			t.Fatalf("wake: %v", err)
		}
		sess, err := st.GetAttemptSession(ctx, "iter-v", "T1", 1)
		if err != nil || sess.TopicID == "" {
			t.Fatalf("expected T1 attempt 1 session dispatched, got %+v err=%v", sess, err)
		}
		t1TopicID := sess.TopicID

		submitParams, _ := json.Marshal(map[string]any{"status": "succeeded", "summary": "done", "receiptId": "rcpt-v1"})
		callRaw, _ := json.Marshal(gatewayplugin.SessionCallRequest{
			Action:  execution.SubmitResultActionID,
			Params:  submitParams,
			Context: gatewayplugin.SessionActionContext{Platform: "web", Conversation: t1TopicID, Agent: "worker-a", Session: "s-1", Turn: 1},
		})
		if _, err := a.handleSessionsCall(ctx, callRaw); err != nil {
			t.Fatalf("submit_result: %v", err)
		}

		runs, err := st.ListVerificationRuns(ctx, "iter-v", "T1")
		if err != nil || len(runs) != 1 {
			t.Fatalf("expected 1 verification run started automatically, got %d (err=%v)", len(runs), err)
		}
	})

	t.Run("pending_accept initializes landing and runs acceptance", func(t *testing.T) {
		a := New(Options{Logger: io.Discard, Now: func() time.Time { return now }})
		if err := a.initStorage(ctx, t.TempDir()); err != nil {
			t.Fatalf("initStorage: %v", err)
		}
		defer func() { _ = a.closeStorage() }()
		topics := &fakeC3cTopics{}
		a.mu.Lock()
		a.topics = topics
		a.mu.Unlock()

		st, _ := a.Store()
		if _, err := st.CreateIteration(ctx, domain.Iteration{
			ID:               "iter-a",
			Title:            "Auto Accept",
			Status:           domain.IterationRunning,
			MaxConcurrency:   1,
			VerificationMode: domain.VerifyNone,
		}, "evt-iter", "human:tester"); err != nil {
			t.Fatalf("create iteration: %v", err)
		}
		if err := st.SaveRoleCandidates(ctx, "iter-a", roles.Flatten(roles.Config{
			Worker: []domain.RoleCandidate{{AgentID: "worker-a"}},
		})); err != nil {
			t.Fatalf("save roles: %v", err)
		}
		if _, _, err := st.CreateTask(ctx, domain.Task{
			IterationID: "iter-a", ID: "T1", Title: "Direct Accept", Priority: 10, Source: domain.SourceManual, Kind: domain.TaskKindComplete,
		}, "evt-t1", "human:tester"); err != nil {
			t.Fatalf("create T1: %v", err)
		}
		pr := planreview.NewManager(st)
		prop, _ := pr.ProposeVersion(ctx, planreview.ProposeInput{IterationID: "iter-a", CreatedBy: "human:tester"})
		_, _ = pr.ApproveVersion(ctx, planreview.DecideInput{IterationID: "iter-a", VersionNo: prop.Version.VersionNo, HumanActor: "human:tester"})

		cfgRaw, _ := json.Marshal(store.DispatchConfig{IterationID: "iter-a", Host: "local", Cwd: "/tmp/work", GrantID: "grant-1", ScopeID: "scope-1"})
		if _, err := a.handleSchedulerConfigSet(ctx, cfgRaw); err != nil {
			t.Fatalf("config.set: %v", err)
		}
		wakeRaw, _ := json.Marshal(scheduler.WakeRequest{IterationID: "iter-a", Reason: "start"})
		if _, err := a.handleSchedulerWake(ctx, wakeRaw); err != nil {
			t.Fatalf("wake: %v", err)
		}
		sess, err := st.GetAttemptSession(ctx, "iter-a", "T1", 1)
		if err != nil || sess.TopicID == "" {
			t.Fatalf("expected T1 attempt 1 session dispatched, got %+v err=%v", sess, err)
		}
		t1TopicID := sess.TopicID

		submitParams, _ := json.Marshal(map[string]any{"status": "succeeded", "summary": "done", "receiptId": "rcpt-a1"})
		callRaw, _ := json.Marshal(gatewayplugin.SessionCallRequest{
			Action:  execution.SubmitResultActionID,
			Params:  submitParams,
			Context: gatewayplugin.SessionActionContext{Platform: "web", Conversation: t1TopicID, Agent: "worker-a", Session: "s-1", Turn: 1},
		})
		if _, err := a.handleSessionsCall(ctx, callRaw); err != nil {
			t.Fatalf("submit_result: %v", err)
		}

		t1, err := st.GetTask(ctx, "iter-a", "T1")
		if err != nil {
			t.Fatalf("get T1: %v", err)
		}
		if t1.Status != domain.TaskAccepted {
			t.Fatalf("expected T1 accepted automatically, got %s", t1.Status)
		}
		if _, ok := a.service("c4d.landing"); !ok {
			t.Fatalf("expected LandingManager initialized before acceptance")
		}
	})
}
