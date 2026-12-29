package reconcile_test

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand"
	"os"
	"strconv"
	"sync"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/acceptance"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/lifecycle"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planner"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/reconcile"
	"github.com/noir017/fleetherd/plugins/iteration/internal/rework"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
)

// chaosGateway simulates the gateway topics API with operationId idempotency,
// exact side-effect counting, and simulated gateway restarts.
type chaosGateway struct {
	mu           sync.Mutex
	generation   int
	nextTopicSeq int
	nextTurnSeq  int
	byID         map[string]*chaosTopic
	byKey        map[string]*chaosTopic
	byOpID       map[string]*chaosTopic
	sendOps      map[string]string // opID -> turnID

	openCalls    int
	sendCalls    int
	controlCalls int
	setToolCalls int
}

type chaosTopic struct {
	summary    gatewayplugin.TopicSummary
	latestTurn *gatewayplugin.TopicTurnRecord
	tools      []string
}

func newChaosGateway() *chaosGateway {
	return &chaosGateway{
		generation: 1,
		byID:       make(map[string]*chaosTopic),
		byKey:      make(map[string]*chaosTopic),
		byOpID:     make(map[string]*chaosTopic),
		sendOps:    make(map[string]string),
	}
}

func (g *chaosGateway) killGateway() {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.generation++
}

func (g *chaosGateway) OpenWorkSession(_ context.Context, p gatewayplugin.OpenWorkSessionParams) (gatewayplugin.OpenWorkSessionResult, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if p.OperationID != "" {
		if existing, ok := g.byOpID[p.OperationID]; ok {
			turnRaw, _ := json.Marshal(existing.latestTurn)
			return gatewayplugin.OpenWorkSessionResult{
				Topic:   existing.summary,
				Created: false,
				Turn:    turnRaw,
			}, nil
		}
	}
	if p.Key != "" {
		if existing, ok := g.byKey[p.Key]; ok {
			turnRaw, _ := json.Marshal(existing.latestTurn)
			return gatewayplugin.OpenWorkSessionResult{
				Topic:   existing.summary,
				Created: false,
				Turn:    turnRaw,
			}, nil
		}
	}
	g.openCalls++
	g.nextTopicSeq++
	g.nextTurnSeq++
	tid := fmt.Sprintf("topic-%d", g.nextTopicSeq)
	turnID := fmt.Sprintf("turn-%d", g.nextTurnSeq)
	turn := &gatewayplugin.TopicTurnRecord{
		TurnID:  turnID,
		TopicID: tid,
		AgentID: p.AgentID,
		Status:  gatewayplugin.TopicTurnStatusRunning,
	}
	ct := &chaosTopic{
		summary: gatewayplugin.TopicSummary{
			TopicID:       tid,
			Key:           p.Key,
			AgentID:       p.AgentID,
			Cwd:           p.Cwd,
			ControlStatus: gatewayplugin.TopicControlStatusActive,
			Busy:          true,
		},
		latestTurn: turn,
		tools:      append([]string(nil), p.Tools...),
	}
	g.byID[tid] = ct
	if p.Key != "" {
		g.byKey[p.Key] = ct
	}
	if p.OperationID != "" {
		g.byOpID[p.OperationID] = ct
	}
	turnRaw, _ := json.Marshal(turn)
	return gatewayplugin.OpenWorkSessionResult{
		Topic:   ct.summary,
		Created: true,
		Turn:    turnRaw,
	}, nil
}

func (g *chaosGateway) SendTopicMessage(_ context.Context, p gatewayplugin.SendTopicMessageParams) (gatewayplugin.SendTopicMessageResult, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	ct, ok := g.byID[p.TopicID]
	if !ok {
		return gatewayplugin.SendTopicMessageResult{}, fmt.Errorf("topic not found: %s", p.TopicID)
	}
	if p.OperationID != "" {
		if turnID, dup := g.sendOps[p.OperationID]; dup {
			return gatewayplugin.SendTopicMessageResult{TopicID: p.TopicID, TurnID: turnID}, nil
		}
	}
	g.sendCalls++
	g.nextTurnSeq++
	turnID := fmt.Sprintf("turn-%d", g.nextTurnSeq)
	ct.latestTurn = &gatewayplugin.TopicTurnRecord{
		TurnID:  turnID,
		TopicID: p.TopicID,
		Status:  gatewayplugin.TopicTurnStatusRunning,
	}
	ct.summary.Busy = true
	if p.OperationID != "" {
		g.sendOps[p.OperationID] = turnID
	}
	return gatewayplugin.SendTopicMessageResult{TopicID: p.TopicID, TurnID: turnID}, nil
}

// ended has the gateway know a topic's last turn, as it does before it tells anybody.
func (g *chaosGateway) ended(turn gatewayplugin.TopicTurnRecord) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if ct := g.byID[turn.TopicID]; ct != nil {
		ct.summary.Busy, ct.latestTurn = false, &turn
	}
}

func (g *chaosGateway) GetTopic(_ context.Context, p gatewayplugin.GetTopicParams) (gatewayplugin.GetTopicResult, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	var ct *chaosTopic
	if p.TopicID != "" {
		ct = g.byID[p.TopicID]
	} else if p.Key != "" {
		ct = g.byKey[p.Key]
	}
	if ct == nil {
		return gatewayplugin.GetTopicResult{}, fmt.Errorf("topic not found")
	}
	return gatewayplugin.GetTopicResult{Topic: ct.summary, LatestTurn: ct.latestTurn}, nil
}

func (g *chaosGateway) ListTopics(_ context.Context, _ gatewayplugin.ListTopicsParams) (gatewayplugin.ListTopicsResult, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	out := make([]gatewayplugin.TopicSummary, 0, len(g.byID))
	for _, ct := range g.byID {
		out = append(out, ct.summary)
	}
	return gatewayplugin.ListTopicsResult{Topics: out}, nil
}

func (g *chaosGateway) GetTopicTurn(_ context.Context, p gatewayplugin.GetTopicTurnParams) (gatewayplugin.GetTopicTurnResult, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	ct, ok := g.byID[p.TopicID]
	if !ok || ct.latestTurn == nil {
		return gatewayplugin.GetTopicTurnResult{}, fmt.Errorf("turn not found")
	}
	return gatewayplugin.GetTopicTurnResult{Turn: ct.latestTurn}, nil
}

func (g *chaosGateway) ResetTopicSession(_ context.Context, p gatewayplugin.ResetTopicSessionParams) (gatewayplugin.ResetTopicSessionResult, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if ct, ok := g.byID[p.TopicID]; ok {
		ct.summary.Busy = false
	}
	return gatewayplugin.ResetTopicSessionResult{}, nil
}

func (g *chaosGateway) EnsureTopic(_ context.Context, p gatewayplugin.EnsureTopicParams) (gatewayplugin.EnsureTopicResult, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if p.Key != "" {
		if existing, ok := g.byKey[p.Key]; ok {
			return gatewayplugin.EnsureTopicResult{Topic: existing.summary, Created: false}, nil
		}
	}
	g.nextTopicSeq++
	tid := fmt.Sprintf("topic-%d", g.nextTopicSeq)
	ct := &chaosTopic{
		summary: gatewayplugin.TopicSummary{
			TopicID:       tid,
			Key:           p.Key,
			AgentID:       p.AgentID,
			ControlStatus: gatewayplugin.TopicControlStatusActive,
		},
		tools: append([]string(nil), p.Tools...),
	}
	g.byID[tid] = ct
	if p.Key != "" {
		g.byKey[p.Key] = ct
	}
	return gatewayplugin.EnsureTopicResult{Topic: ct.summary, Created: true}, nil
}

func (g *chaosGateway) CloseTopic(_ context.Context, p gatewayplugin.CloseTopicParams) (gatewayplugin.CloseTopicResult, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if ct, ok := g.byID[p.TopicID]; ok {
		ct.summary.ControlStatus = gatewayplugin.TopicControlStatusTerminated
		ct.summary.Busy = false
	}
	return gatewayplugin.CloseTopicResult{TopicID: p.TopicID, Closed: true}, nil
}

func (g *chaosGateway) SetTopicTools(_ context.Context, p gatewayplugin.SetTopicToolsParams) (gatewayplugin.SetTopicToolsResult, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.setToolCalls++
	if ct, ok := g.byID[p.TopicID]; ok {
		ct.tools = append([]string(nil), p.Tools...)
	}
	return gatewayplugin.SetTopicToolsResult{TopicID: p.TopicID, Tools: p.Tools}, nil
}

func (g *chaosGateway) ControlTopic(_ context.Context, p gatewayplugin.ControlTopicParams) (gatewayplugin.ControlTopicResult, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.controlCalls++
	ct, ok := g.byID[p.TopicID]
	if !ok {
		return gatewayplugin.ControlTopicResult{}, fmt.Errorf("topic not found: %s", p.TopicID)
	}
	switch p.Action {
	case gatewayplugin.TopicControlActionPause:
		ct.summary.ControlStatus = gatewayplugin.TopicControlStatusPaused
		ct.summary.PausedBy = gatewayplugin.TopicControlActorPlugin
		ct.summary.Busy = false
	case gatewayplugin.TopicControlActionResume:
		ct.summary.ControlStatus = gatewayplugin.TopicControlStatusActive
		ct.summary.PausedBy = ""
	case gatewayplugin.TopicControlActionTerminate:
		ct.summary.ControlStatus = gatewayplugin.TopicControlStatusTerminated
		ct.summary.Busy = false
	}
	return gatewayplugin.ControlTopicResult{Topic: ct.summary}, nil
}

func (g *chaosGateway) markTurnDone(topicID string) gatewayplugin.TopicTurnRecord {
	g.mu.Lock()
	defer g.mu.Unlock()
	ct := g.byID[topicID]
	ct.summary.Busy = false
	ct.latestTurn.Status = gatewayplugin.TopicTurnStatusDone
	return *ct.latestTurn
}

// chaosNode holds one live plugin instance wired to a shared SQLite path and chaosGateway.
type chaosNode struct {
	st        *store.Store
	execMgr   *execution.Manager
	verifyMgr *verification.Manager
	acceptMgr *acceptance.Manager
	reworkMgr *rework.Manager
	lifeMgr   *lifecycle.Manager
	planMgr   *planner.Manager
	schedMgr  *scheduler.Manager
	coord     *reconcile.Coordinator
	now       func() time.Time
}

func newChaosNode(t *testing.T, dataDir string, gw *chaosGateway, now func() time.Time) *chaosNode {
	t.Helper()
	st, err := store.Open(context.Background(), dataDir, store.Options{Now: now})
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	n := &chaosNode{st: st, now: now}

	n.execMgr = execution.NewManager(execution.Dependencies{
		Store:  st,
		Topics: gw,
		OnFinished: func(ctx context.Context, ev execution.AttemptFinishedEvent) {
			_, _ = n.schedMgr.HandleAttemptFinished(ctx, ev)
			if ev.State == store.SessionStateSucceeded {
				task, err := st.GetTask(ctx, ev.IterationID, ev.TaskID)
				if err == nil && task.Status == domain.TaskVerifying {
					cfg, _, _ := st.GetDispatchConfig(ctx, ev.IterationID)
					_, _ = n.verifyMgr.StartVerification(ctx, verification.StartVerificationRequest{
						IterationID:   ev.IterationID,
						TaskID:        ev.TaskID,
						AttemptNo:     ev.AttemptNo,
						Host:          cfg.Host,
						Cwd:           cfg.Cwd,
						GrantID:       cfg.GrantID,
						ScopeID:       cfg.ScopeID,
						ParentTopicID: cfg.ParentTopicID,
					})
				}
			}
		},
	})

	n.verifyMgr = verification.NewManager(verification.Dependencies{
		Store:  st,
		Topics: gw,
		OnCompleted: func(ctx context.Context, ev verification.VerificationCompletedEvent) {
			if ev.Outcome == store.VerificationPassed || ev.Outcome == store.VerificationWaived {
				_, _ = n.acceptMgr.HandleVerificationCompleted(ctx, ev)
			} else if ev.Outcome == store.VerificationRejected {
				_, _ = n.reworkMgr.HandleTrigger(ctx, rework.TriggerInput{
					IterationID:          ev.IterationID,
					TaskID:               ev.TaskID,
					TriggerKey:           fmt.Sprintf("verify:%s:%s:v%d", ev.IterationID, ev.TaskID, ev.VerificationNo),
					Source:               rework.SourceVerificationRejected,
					AttemptNo:            ev.AttemptNo,
					VerificationNo:       ev.VerificationNo,
					Summary:              ev.Summary,
					Reason:               ev.Summary,
					Findings:             ev.Findings,
					Evidence:             ev.Evidence,
					ArtifactManifestHash: ev.ArtifactManifestHash,
					Actor:                "verification",
				})
			}
		},
	})

	n.acceptMgr = acceptance.NewManager(acceptance.Dependencies{
		Store:        st,
		Verification: n.verifyMgr,
		WakeDownstream: func(ctx context.Context, iterID, _ string, reason string) {
			_, _ = n.schedMgr.Wake(ctx, scheduler.WakeRequest{
				IterationID: iterID,
				Reason:      reason,
			})
		},
	})

	n.schedMgr = scheduler.NewManager(scheduler.Dependencies{
		Store:   st,
		Starter: n.execMgr,
	})

	n.reworkMgr = rework.NewManager(rework.Dependencies{
		Store:         st,
		Topics:        gw,
		Starter:       n.execMgr,
		Verifier:      n.verifyMgr,
		Lease:         n.schedMgr,
		PlanReview:    planreview.NewManager(st),
		Now:           now,
		WakeScheduler: func(ctx context.Context, iterID, reason string) { _, _ = n.schedMgr.Wake(ctx, scheduler.WakeRequest{IterationID: iterID, Reason: reason}) },
	})

	n.lifeMgr = lifecycle.NewManager(lifecycle.Dependencies{
		Store:     st,
		Topics:    gw,
		Scheduler: n.schedMgr,
		Now:       now,
	})
	n.schedMgr.RegisterGate(n.lifeMgr.DispatchGate())

	n.planMgr = planner.NewManager(planner.Dependencies{
		Store:  st,
		Topics: gw,
	})

	n.coord = reconcile.NewCoordinator(reconcile.Dependencies{
		Store:        st,
		Execution:    n.execMgr,
		Verification: n.verifyMgr,
		Acceptance:   n.acceptMgr,
		Rework:       n.reworkMgr,
		Planner:      n.planMgr,
		Lifecycle:    n.lifeMgr,
		Scheduler:    n.schedMgr,
		Now:          now,
	})
	return n
}

func (n *chaosNode) close() {
	if n.st != nil {
		_ = n.st.Close()
	}
}

type chaosSummary struct {
	TaskStatuses    map[string]domain.TaskStatus
	AttemptCounts   map[string]int
	VerifyCounts    map[string]int
	AcceptCounts    map[string]int
	ReworkCounts    map[string]int
	OpenCalls       int
	ManagerUsage    int64
	StaleRejections int
}

func runChaosScenario(t *testing.T, seed int64, enableChaos bool) chaosSummary {
	t.Helper()
	ctx := context.Background()
	rng := rand.New(rand.NewSource(seed))
	baseTime := time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC)
	nowFn := func() time.Time { return baseTime }

	dataDir := t.TempDir()
	gw := newChaosGateway()
	node := newChaosNode(t, dataDir, gw, nowFn)
	defer func() { node.close() }()

	// Seed iteration: T1 -> T2, plus independent T3; concurrency=2; verify=all; accept=auto.
	_, err := node.st.CreateIteration(ctx, domain.Iteration{
		ID:               "iter-chaos",
		Title:            "Chaos Test",
		Status:           domain.IterationRunning,
		VerificationMode: domain.VerifyAll,
		MaxConcurrency:   2,
	}, "evt-iter-chaos", "human")
	if err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}
	if err := node.st.SaveRoleCandidates(ctx, "iter-chaos", []domain.RoleCandidate{
		{Role: domain.RoleWorker, Ordinal: 1, AgentID: "worker-a"},
		{Role: domain.RoleReviewer, Ordinal: 1, AgentID: "reviewer-a"},
		{Role: domain.RoleManager, Ordinal: 1, AgentID: "manager-a"},
	}); err != nil {
		t.Fatalf("SaveRoleCandidates: %v", err)
	}
	if _, err := node.schedMgr.SaveDispatchConfig(ctx, store.DispatchConfig{
		IterationID:    "iter-chaos",
		Cwd:            "/tmp/chaos-work",
		GrantID:        "grant-1",
		ScopeID:        "iter-chaos",
		Purpose:        "work",
		ApprovedAgents: []string{"worker-a", "reviewer-a", "manager-a"},
	}); err != nil {
		t.Fatalf("SaveDispatchConfig: %v", err)
	}
	if _, err := node.acceptMgr.SetPolicy(ctx, store.AcceptancePolicy{
		IterationID: "iter-chaos",
		Mode:        store.AcceptanceAuto,
	}, "human", "evt-acc-pol"); err != nil {
		t.Fatalf("SetPolicy: %v", err)
	}
	for _, tk := range []domain.Task{
		{IterationID: "iter-chaos", ID: "T1", Title: "First", Kind: domain.TaskKindComplete, Source: domain.SourceManual, Status: domain.TaskQueued, Priority: 10, Seq: 1},
		{IterationID: "iter-chaos", ID: "T2", Title: "Downstream", Kind: domain.TaskKindComplete, Source: domain.SourceManual, Status: domain.TaskQueued, Priority: 5, Seq: 2},
		{IterationID: "iter-chaos", ID: "T3", Title: "Independent", Kind: domain.TaskKindComplete, Source: domain.SourceManual, Status: domain.TaskQueued, Priority: 8, Seq: 3},
	} {
		if _, _, err := node.st.CreateTask(ctx, tk, "evt-tk-"+tk.ID, "human"); err != nil {
			t.Fatalf("CreateTask(%s): %v", tk.ID, err)
		}
	}
	if err := node.st.WithTx(ctx, func(tx *sql.Tx) error {
		return node.st.ReplaceEdgesTx(ctx, tx, "iter-chaos", []domain.TaskEdge{
			{IterationID: "iter-chaos", TaskID: "T2", DependsOnTaskID: "T1"},
		})
	}); err != nil {
		t.Fatalf("ReplaceEdgesTx: %v", err)
	}

	maybeKill := func(stage string) {
		if !enableChaos {
			return
		}
		roll := rng.Intn(4)
		switch roll {
		case 0:
			// Kill plugin only
			node.close()
			node = newChaosNode(t, dataDir, gw, nowFn)
			if _, err := node.coord.ReconcileAll(ctx, "startup", "chaos_plugin_kill:"+stage); err != nil {
				t.Fatalf("seed=%d stage=%s ReconcileAll(plugin): %v", seed, stage, err)
			}
		case 1:
			// Kill gateway only (triggers gap reconcile)
			gw.killGateway()
			if _, err := node.coord.ReconcileAll(ctx, "gap", "chaos_gateway_kill:"+stage); err != nil {
				t.Fatalf("seed=%d stage=%s ReconcileAll(gateway): %v", seed, stage, err)
			}
		case 2:
			// Kill both plugin and gateway
			node.close()
			gw.killGateway()
			node = newChaosNode(t, dataDir, gw, nowFn)
			if _, err := node.coord.ReconcileAll(ctx, "startup", "chaos_both_kill:"+stage); err != nil {
				t.Fatalf("seed=%d stage=%s ReconcileAll(both): %v", seed, stage, err)
			}
		default:
			// No kill at this point
		}
	}

	// Track stale handles to replay later!
	var t1Attempt1Topic string
	var t1Verify1Topic string
	var t3Attempt1Topic string
	t1RejectedOnce := false
	pausedOnce := false

	// Initial wake -> dispatches T1 and T3.
	maybeKill("before_initial_wake")
	if _, err := node.schedMgr.Wake(ctx, scheduler.WakeRequest{IterationID: "iter-chaos", Reason: "start"}); err != nil {
		t.Fatalf("Wake: %v", err)
	}
	maybeKill("after_initial_wake")

	// Drive workflow to completion in bounded steps.
	for step := 0; step < 30; step++ {
		tasks, err := node.st.ListTasks(ctx, "iter-chaos")
		if err != nil {
			t.Fatalf("ListTasks: %v", err)
		}
		allDone := true
		for _, tk := range tasks {
			if tk.Status != domain.TaskAccepted {
				allDone = false
				break
			}
		}
		if allDone {
			break
		}

		// Optionally exercise PauseImmediate -> Kill -> Resume mid-flight on chaos runs.
		if enableChaos && !pausedOnce && step == 2 && rng.Intn(2) == 0 {
			pausedOnce = true
			if _, err := node.lifeMgr.PauseImmediate(ctx, lifecycle.PauseRequest{
				IterationID: "iter-chaos", Actor: "human", Reason: "chaos_pause",
			}); err != nil {
				t.Fatalf("PauseImmediate: %v", err)
			}
			maybeKill("mid_pause")
			if _, err := node.lifeMgr.Resume(ctx, lifecycle.ResumeRequest{
				IterationID: "iter-chaos", Actor: "human", Reason: "chaos_resume",
			}); err != nil {
				t.Fatalf("Resume: %v", err)
			}
			maybeKill("after_resume")
		}

		// Collect pending events to deliver (in chaos mode: duplicate and shuffle!).
		var pendingEvents []gatewayplugin.PluginEvent

		// 1. Drive any active execution attempts to submit_result.
		activeExec, _ := node.st.ListActiveAttemptSessionsByIteration(ctx, "iter-chaos")
		for _, sess := range activeExec {
			if sess.TopicID == "" || sess.ReceiptID != "" {
				continue
			}
			if sess.TaskID == "T1" && sess.AttemptNo == 1 {
				t1Attempt1Topic = sess.TopicID
			}
			if sess.TaskID == "T3" && sess.AttemptNo == 1 {
				t3Attempt1Topic = sess.TopicID
			}
			maybeKill("before_submit_" + sess.TaskID)
			raw, _ := json.Marshal(map[string]any{
				"status":    "succeeded",
				"summary":   fmt.Sprintf("completed %s attempt %d", sess.TaskID, sess.AttemptNo),
				"receiptId": fmt.Sprintf("rcpt-%s-a%d", sess.TaskID, sess.AttemptNo),
			})
			if _, err := node.execMgr.HandleSubmitResult(ctx, raw, gatewayplugin.SessionActionContext{
				Conversation: sess.TopicID,
				Agent:        sess.AgentID,
				Session:      "acp-" + sess.TopicID,
				Turn:         1,
			}); err != nil {
				t.Fatalf("seed=%d HandleSubmitResult(%s#a%d): %v", seed, sess.TaskID, sess.AttemptNo, err)
			}
			// Duplicate submit_result in chaos mode -> must deduplicate cleanly.
			if enableChaos && rng.Intn(2) == 0 {
				if dupRes, dErr := node.execMgr.HandleSubmitResult(ctx, raw, gatewayplugin.SessionActionContext{
					Conversation: sess.TopicID,
					Agent:        sess.AgentID,
					Session:      "acp-" + sess.TopicID,
					Turn:         1,
				}); dErr != nil || !dupRes.Deduplicated {
					t.Fatalf("seed=%d duplicate submit_result expected deduplicated, got res=%+v err=%v", seed, dupRes, dErr)
				}
			}
			turnRec := gw.markTurnDone(sess.TopicID)
			evData, _ := json.Marshal(turnRec)
			pendingEvents = append(pendingEvents, gatewayplugin.PluginEvent{
				ID:     fmt.Sprintf("ev-exec-%s-a%d", sess.TaskID, sess.AttemptNo),
				Source: gatewayplugin.EventSourceGatewayTopics,
				Type:   gatewayplugin.EventTopicTurnEnded,
				Cursor: fmt.Sprintf("gen%d:%d", gw.generation, step*10+1),
				Data:   evData,
			})
			maybeKill("after_submit_" + sess.TaskID)
		}

		// 2. Drive any active verification runs to submit_verdict.
		activeVer, _ := node.st.ListActiveVerificationRunsByIteration(ctx, "iter-chaos")
		for _, run := range activeVer {
			if run.TopicID == "" || run.VerdictID != "" {
				continue
			}
			maybeKill("before_verify_" + run.TaskID)
			verdict := "pass"
			summary := fmt.Sprintf("verified %s v%d", run.TaskID, run.VerificationNo)
			var findingsJSON string
			if run.TaskID == "T1" && !t1RejectedOnce {
				t1RejectedOnce = true
				t1Verify1Topic = run.TopicID
				verdict = "reject"
				summary = "needs polish"
				findingsJSON = `["fix edge case"]`
			}
			evItems := `[{"kind":"command","command":"go test","exitCode":0,"summary":"ok"}]`
			payload := map[string]any{
				"verdict":      verdict,
				"summary":      summary,
				"evidenceJson": evItems,
				"verdictId":    fmt.Sprintf("vrd-%s-v%d", run.TaskID, run.VerificationNo),
			}
			if findingsJSON != "" {
				payload["findingsJson"] = findingsJSON
			}
			raw, _ := json.Marshal(payload)
			if _, err := node.verifyMgr.HandleSubmitVerdict(ctx, raw, gatewayplugin.SessionActionContext{
				Conversation: run.TopicID,
				Agent:        run.AgentID,
				Session:      "acp-" + run.TopicID,
				Turn:         1,
			}); err != nil {
				t.Fatalf("seed=%d HandleSubmitVerdict(%s#v%d): %v", seed, run.TaskID, run.VerificationNo, err)
			}
			// Duplicate submit_verdict in chaos mode -> must deduplicate.
			if enableChaos && rng.Intn(2) == 0 {
				if dupRes, dErr := node.verifyMgr.HandleSubmitVerdict(ctx, raw, gatewayplugin.SessionActionContext{
					Conversation: run.TopicID,
					Agent:        run.AgentID,
					Session:      "acp-" + run.TopicID,
					Turn:         1,
				}); dErr != nil || !dupRes.Deduplicated {
					t.Fatalf("seed=%d duplicate submit_verdict expected deduplicated, got res=%+v err=%v", seed, dupRes, dErr)
				}
			}
			turnRec := gw.markTurnDone(run.TopicID)
			evData, _ := json.Marshal(turnRec)
			pendingEvents = append(pendingEvents, gatewayplugin.PluginEvent{
				ID:     fmt.Sprintf("ev-ver-%s-v%d", run.TaskID, run.VerificationNo),
				Source: gatewayplugin.EventSourceGatewayTopics,
				Type:   gatewayplugin.EventTopicTurnEnded,
				Cursor: fmt.Sprintf("gen%d:%d", gw.generation, step*10+2),
				Data:   evData,
			})
			maybeKill("after_verify_" + run.TaskID)
		}

		// Deliver events (shuffled & duplicated in chaos mode!).
		if enableChaos && len(pendingEvents) > 0 {
			// Duplicate random events
			extra := make([]gatewayplugin.PluginEvent, 0, len(pendingEvents)*2)
			extra = append(extra, pendingEvents...)
			for _, ev := range pendingEvents {
				if rng.Intn(2) == 0 {
					extra = append(extra, ev)
				}
			}
			rng.Shuffle(len(extra), func(i, j int) { extra[i], extra[j] = extra[j], extra[i] })
			pendingEvents = extra
		}
		for _, ev := range pendingEvents {
			_ = node.coord.RecordEventCursor(ctx, ev)
			_ = node.execMgr.HandleTopicEvent(ctx, ev)
			_ = node.verifyMgr.HandleTopicEvent(ctx, ev)
		}
	}

	// Inject late/stale writes after completion/rework and assert they NEVER mutate state and ARE recorded.
	if enableChaos {
		// 1. Late verification reject from T1's real verification #1 topic (superseded by attempt 2 & accepted)
		if t1Verify1Topic != "" {
			lateReject, _ := json.Marshal(map[string]any{
				"verdict":   "reject",
				"summary":   "very late reject from attempt 1",
				"verdictId": "vrd-late-stale-1",
			})
			_, err := node.verifyMgr.HandleSubmitVerdict(ctx, lateReject, gatewayplugin.SessionActionContext{
				Conversation: t1Verify1Topic,
				Agent:        "reviewer-a",
			})
			if !errors.Is(err, verification.ErrStaleVerification) {
				t.Fatalf("seed=%d expected ErrStaleVerification for late reject on accepted task, got %v", seed, err)
			}
		}
		// 2. Late submit_result from T3's real finished topic with a new receiptId
		if t3Attempt1Topic != "" {
			lateRes, _ := json.Marshal(map[string]any{
				"status":    "failed",
				"summary":   "late failure from old attempt",
				"receiptId": "rcpt-late-stale-t3",
			})
			_, err := node.execMgr.HandleSubmitResult(ctx, lateRes, gatewayplugin.SessionActionContext{
				Conversation: t3Attempt1Topic,
				Agent:        "worker-a",
			})
			if !errors.Is(err, execution.ErrSessionClosed) {
				t.Fatalf("seed=%d expected ErrSessionClosed for late submit_result on terminal attempt, got %v", seed, err)
			}
		}
		_ = t1Attempt1Topic
	}

	// Collect summary for exact baseline comparison.
	out := chaosSummary{
		TaskStatuses:  make(map[string]domain.TaskStatus),
		AttemptCounts: make(map[string]int),
		VerifyCounts:  make(map[string]int),
		AcceptCounts:  make(map[string]int),
		ReworkCounts:  make(map[string]int),
		OpenCalls:     gw.openCalls,
	}
	tasks, _ := node.st.ListTasks(ctx, "iter-chaos")
	for _, tk := range tasks {
		out.TaskStatuses[tk.ID] = tk.Status
		sessList, _ := node.st.ListAttemptSessions(ctx, "iter-chaos", tk.ID)
		for _, s := range sessList {
			if s.TopicKey != "stale-t3-a99" {
				out.AttemptCounts[tk.ID]++
			}
		}
		verList, _ := node.st.ListVerificationRuns(ctx, "iter-chaos", tk.ID)
		for _, v := range verList {
			if v.VerificationNo < 90 {
				out.VerifyCounts[tk.ID]++
			}
		}
		accList, _ := node.st.ListAcceptanceRecords(ctx, "iter-chaos", tk.ID, "")
		out.AcceptCounts[tk.ID] = len(accList)
		rwSt, _ := node.st.GetTaskReworkState(ctx, "iter-chaos", tk.ID)
		out.ReworkCounts[tk.ID] = rwSt.ReworkCount
	}
	out.ManagerUsage, _ = node.st.SumDailyUsage(ctx, "iter-chaos", domain.UsageScopeManager, "2026-12-29")
	staleList, _ := node.st.ListStaleWriteRejections(ctx, "iter-chaos", "", 100)
	out.StaleRejections = len(staleList)
	return out
}

func TestRandomizedChaosRestartEquivalence(t *testing.T) {
	baseline := runChaosScenario(t, 0, false)
	for _, id := range []string{"T1", "T2", "T3"} {
		if baseline.TaskStatuses[id] != domain.TaskAccepted {
			t.Fatalf("baseline task %s expected accepted, got %s", id, baseline.TaskStatuses[id])
		}
	}
	if baseline.AttemptCounts["T1"] != 2 || baseline.AttemptCounts["T2"] != 1 || baseline.AttemptCounts["T3"] != 1 {
		t.Fatalf("unexpected baseline attempts: %+v", baseline.AttemptCounts)
	}
	if baseline.ReworkCounts["T1"] != 1 {
		t.Fatalf("expected baseline T1 rework=1, got %+v", baseline.ReworkCounts)
	}

	seeds := []int64{1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 42, 99}
	if raw := os.Getenv("ITERATION_CHAOS_SEED"); raw != "" {
		if parsed, err := strconv.ParseInt(raw, 10, 64); err == nil {
			seeds = []int64{parsed}
		}
	}

	for _, seed := range seeds {
		got := runChaosScenario(t, seed, true)
		for _, id := range []string{"T1", "T2", "T3"} {
		if got.TaskStatuses[id] != baseline.TaskStatuses[id] {
			t.Fatalf("seed=%d task %s status=%s want %s (attempts=%+v verifies=%+v accepts=%+v reworks=%+v)", seed, id, got.TaskStatuses[id], baseline.TaskStatuses[id], got.AttemptCounts, got.VerifyCounts, got.AcceptCounts, got.ReworkCounts)
		}
			if got.AttemptCounts[id] != baseline.AttemptCounts[id] {
				t.Fatalf("seed=%d task %s attempts=%d want %d", seed, id, got.AttemptCounts[id], baseline.AttemptCounts[id])
			}
			if got.VerifyCounts[id] != baseline.VerifyCounts[id] {
				t.Fatalf("seed=%d task %s verifications=%d want %d", seed, id, got.VerifyCounts[id], baseline.VerifyCounts[id])
			}
			if got.AcceptCounts[id] != baseline.AcceptCounts[id] {
				t.Fatalf("seed=%d task %s acceptances=%d want %d", seed, id, got.AcceptCounts[id], baseline.AcceptCounts[id])
			}
			if got.ReworkCounts[id] != baseline.ReworkCounts[id] {
				t.Fatalf("seed=%d task %s reworks=%d want %d", seed, id, got.ReworkCounts[id], baseline.ReworkCounts[id])
			}
		}
		if got.OpenCalls != baseline.OpenCalls {
			t.Fatalf("seed=%d openCalls=%d want %d (duplicate topic open detected!)", seed, got.OpenCalls, baseline.OpenCalls)
		}
		if got.ManagerUsage != baseline.ManagerUsage {
			t.Fatalf("seed=%d managerUsage=%d want %d", seed, got.ManagerUsage, baseline.ManagerUsage)
		}
		if got.StaleRejections < 2 {
			t.Fatalf("seed=%d expected >=2 recorded stale write rejections, got %d", seed, got.StaleRejections)
		}
	}
}

type fakeLandingReconciler struct {
	calls int
}

func (f *fakeLandingReconciler) Name() string { return "c4d.landing" }
func (f *fakeLandingReconciler) ReconcileLanding(_ context.Context, _ string) (reconcile.LandingReconcileStats, error) {
	f.calls++
	return reconcile.LandingReconcileStats{Checked: 1, Resumed: 1}, nil
}

func TestEventCursorCatchupAndC4dLandingSeam(t *testing.T) {
	ctx := context.Background()
	nowFn := func() time.Time { return time.Date(2026, 12, 29, 12, 0, 0, 0, time.UTC) }
	dataDir := t.TempDir()
	gw := newChaosGateway()
	node := newChaosNode(t, dataDir, gw, nowFn)
	defer node.close()

	_, err := node.st.CreateIteration(ctx, domain.Iteration{
		ID:               "iter-cur",
		Title:            "Cursor Test",
		Status:           domain.IterationRunning,
		VerificationMode: domain.VerifyAll,
		MaxConcurrency:   1,
	}, "evt-iter-cur", "human")
	if err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}

	// 1. Record event cursor on normal delivery.
	if err := node.coord.RecordEventCursor(ctx, gatewayplugin.PluginEvent{
		ID:     "ev-1",
		Source: gatewayplugin.EventSourceGatewayTopics,
		Cursor: "gen1:42",
	}); err != nil {
		t.Fatalf("RecordEventCursor: %v", err)
	}

	// 2. On restart, ResumeSubscriptions passes after="gen1:42".
	var gotAfter string
	rep, err := node.coord.ResumeSubscriptions(ctx, []string{gatewayplugin.EventSourceGatewayTopics, gatewayplugin.TriggersEventSource}, func(_ context.Context, source, after string) (string, error) {
		if source == gatewayplugin.EventSourceGatewayTopics {
			gotAfter = after
			return "gen1:45", nil
		}
		return "", nil
	})
	if err != nil {
		t.Fatalf("ResumeSubscriptions: %v", err)
	}
	if gotAfter != "gen1:42" || rep.Resumed != 1 || rep.Skipped != 1 {
		t.Fatalf("unexpected resume result: after=%q rep=%+v", gotAfter, rep)
	}
	cur, err := node.st.GetEventCursor(ctx, gatewayplugin.EventSourceGatewayTopics)
	if err != nil || cur.Cursor != "gen1:45" {
		t.Fatalf("expected updated cursor gen1:45, got %+v err=%v", cur, err)
	}

	// 3. C4d landing seam is invoked during ReconcileAll and recorded in reconcile_runs.
	lr := &fakeLandingReconciler{}
	node.coord.SetLandingReconciler(lr)
	recRep, err := node.coord.ReconcileAll(ctx, "gap", "cursor_expired")
	if err != nil {
		t.Fatalf("ReconcileAll: %v", err)
	}
	if lr.calls != 1 || recRep.Landing.Checked != 1 || recRep.Landing.Resumed != 1 {
		t.Fatalf("expected C4d landing reconciler called once, got calls=%d stats=%+v", lr.calls, recRep.Landing)
	}
	runs, err := node.st.ListReconcileRuns(ctx, 10)
	if err != nil || len(runs) == 0 || runs[0].TriggerKind != "gap" {
		t.Fatalf("expected reconcile_runs audit record, got %+v err=%v", runs, err)
	}
}

func TestC5cReworkRespectsC5bPauseAndC6bManagerDailyCap(t *testing.T) {
	ctx := context.Background()
	nowFn := func() time.Time { return time.Date(2026, 12, 29, 12, 0, 0, 0, time.UTC) }
	dataDir := t.TempDir()
	gw := newChaosGateway()
	node := newChaosNode(t, dataDir, gw, nowFn)
	defer node.close()

	itAlign, err := node.st.CreateIteration(ctx, domain.Iteration{
		ID:                     "iter-align",
		Title:                  "Align Test",
		Status:                 domain.IterationPausedImmediate,
		VerificationMode:       domain.VerifyAll,
		MaxConcurrency:         1,
		ManagerDailyTokenLimit: 1000,
	}, "evt-iter-align", "human")
	if err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}
	_ = node.st.SaveRoleCandidates(ctx, "iter-align", []domain.RoleCandidate{
		{Role: domain.RoleWorker, Ordinal: 1, AgentID: "worker-a"},
		{Role: domain.RoleManager, Ordinal: 1, AgentID: "manager-a"},
	})
	_, _, _ = node.st.CreateTask(ctx, domain.Task{
		IterationID: "iter-align", ID: "T1", Title: "Paused Task", Kind: domain.TaskKindComplete, Source: domain.SourceManual, Status: domain.TaskVerifying,
	}, "evt-align-t1", "human")

	// 1. Paused iteration must NOT trigger rework or open any topic.
	res, err := node.reworkMgr.HandleTrigger(ctx, rework.TriggerInput{
		IterationID: "iter-align",
		TaskID:      "T1",
		TriggerKey:  "tr-paused",
		Source:      rework.SourceVerificationRejected,
		Reason:      "failed",
	})
	if err != nil || res.Action != rework.ActionIterationPaused || gw.openCalls != 0 {
		t.Fatalf("expected ActionIterationPaused with 0 opens, got res=%+v opens=%d err=%v", res, gw.openCalls, err)
	}

	// 2. Resume iteration, exhaust rework budget (maxReworks=0), exhaust manager daily token limit (1000/1000) ->
	//    must block for human instead of waking manager!
	_, _ = node.st.UpdateIterationStatus(ctx, "iter-align", itAlign.Version, domain.IterationRunning, "evt-resume-align", "human")
	_, _ = node.reworkMgr.SetPolicy(ctx, "iter-align", 0, 1, "human")
	_, _ = node.st.RecordUsage(ctx, domain.UsageRecord{
		IterationID:    "iter-align",
		Scope:          domain.UsageScopeManager,
		DayKey:         "2026-12-29",
		TotalTokens:    1000,
		IdempotencyKey: "c6b-prior-manager-turn",
	})
	res2, err := node.reworkMgr.HandleTrigger(ctx, rework.TriggerInput{
		IterationID: "iter-align",
		TaskID:      "T1",
		TriggerKey:  "tr-cap",
		Source:      rework.SourceVerificationRejected,
		Reason:      "still failing",
	})
	if err != nil || res2.Action != rework.ActionBlockedHuman || gw.openCalls != 0 {
		t.Fatalf("expected ActionBlockedHuman when manager daily cap reached (0 opens), got res=%+v opens=%d err=%v", res2, gw.openCalls, err)
	}
}

type confirmLandingReconciler struct {
	st     *store.Store
	iterID string
	taskID string
	calls  int
}

func (r *confirmLandingReconciler) Name() string { return "confirm.landing" }

func (r *confirmLandingReconciler) ReconcileLanding(ctx context.Context, iterID string) (reconcile.LandingReconcileStats, error) {
	if iterID != r.iterID {
		return reconcile.LandingReconcileStats{}, nil
	}
	r.calls++
	task, err := r.st.GetTask(ctx, r.iterID, r.taskID)
	if err != nil {
		return reconcile.LandingReconcileStats{}, err
	}
	if _, err := r.st.UpdateTaskStatus(ctx, r.iterID, r.taskID, task.Version, domain.TaskAccepted, "", "evt-landing-confirmed", "system:landing-reconcile"); err != nil {
		return reconcile.LandingReconcileStats{}, err
	}
	return reconcile.LandingReconcileStats{Checked: 1, Finished: 1}, nil
}

func TestReconcileLandingRunsBeforeStitchMissingAcceptance(t *testing.T) {
	ctx := context.Background()
	nowFn := func() time.Time { return time.Date(2026, 12, 29, 12, 0, 0, 0, time.UTC) }
	gw := newChaosGateway()
	node := newChaosNode(t, t.TempDir(), gw, nowFn)
	defer node.close()

	const iterID = "iter-land-order"
	if _, err := node.st.CreateIteration(ctx, domain.Iteration{
		ID:               iterID,
		Title:            "Landing Order Test",
		Status:           domain.IterationRunning,
		VerificationMode: domain.VerifyNone,
		MaxConcurrency:   1,
	}, "evt-iter", "human"); err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}
	if _, _, err := node.st.CreateTask(ctx, domain.Task{
		IterationID:    iterID,
		ID:             "T1",
		Title:          "Already Landed Task",
		Kind:           domain.TaskKindComplete,
		Source:         domain.SourceManual,
		Status:         domain.TaskPendingAccept,
		CurrentAttempt: 1,
	}, "evt-t1", "human"); err != nil {
		t.Fatalf("CreateTask: %v", err)
	}
	if _, _, err := node.st.CreateAttempt(ctx, domain.TaskAttempt{
		IterationID: iterID,
		TaskID:      "T1",
		Role:        domain.RoleWorker,
		AgentID:     "worker-a",
		OperationID: "op-t1",
	}, "evt-att", "plugin:iteration"); err != nil {
		t.Fatalf("CreateAttempt: %v", err)
	}
	if _, _, err := node.st.CreateAttemptSession(ctx, store.AttemptSession{
		IterationID:     iterID,
		TaskID:          "T1",
		AttemptNo:       1,
		TopicID:         "web:main/t1",
		TopicKey:        "iter:t1:a1",
		AgentID:         "worker-a",
		OpenOperationID: "open-t1",
		State:           store.SessionStateSucceeded,
	}); err != nil {
		t.Fatalf("CreateAttemptSession: %v", err)
	}

	lr := &confirmLandingReconciler{st: node.st, iterID: iterID, taskID: "T1"}
	node.coord.SetLandingReconciler(lr)

	rep, err := node.coord.ReconcileAll(ctx, "startup", "after_kill")
	if err != nil {
		t.Fatalf("ReconcileAll: %v", err)
	}
	if lr.calls != 1 {
		t.Fatalf("expected ReconcileLanding called once, got %d", lr.calls)
	}
	if rep.AcceptancesProcessed != 0 {
		t.Fatalf("expected 0 stitched acceptances after landing confirmed task accepted, got %d", rep.AcceptancesProcessed)
	}
}
