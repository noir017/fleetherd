package app

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/acceptance"
	"github.com/noir017/fleetherd/plugins/iteration/internal/dag"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/recovery"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
)

// TestC4cEndToEndSelectiveBlockingAndAutoWake verifies:
//   - Reviewer escalation via submit_verification automatically routes into I25 acceptance -> pending_human
//   - Waiting on T1 only blocks T1's downstream (T3), while independent T2 auto-accepts and wakes its downstream (T4)
//   - Human accepting T1 immediately wakes T3
//   - Acceptance policy & records survive plugin store restart
func TestC4cEndToEndSelectiveBlockingAndAutoWake(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	a := New(Options{DataDirOverride: dataDir})
	if err := a.initStorage(ctx, dataDir); err != nil {
		t.Fatalf("initStorage: %v", err)
	}
	topics := &fakeC3cTopics{}
	a.mu.Lock()
	a.topics = topics
	a.mu.Unlock()

	reg := NewRegistry()
	registerModules(reg, a)
	handlers := reg.Handlers()

	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store: %v", err)
	}
	iterID := "iter-c4c-e2e"
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:               iterID,
		Title:            "C4c E2E",
		Status:           domain.IterationRunning,
		MaxConcurrency:   2,
		VerificationMode: domain.VerifyAll,
	}, "evt-iter", "human:owner"); err != nil {
		t.Fatalf("create iteration: %v", err)
	}
	if err := st.SaveRoleCandidates(ctx, iterID, roles.Flatten(roles.Config{
		Worker:   []domain.RoleCandidate{{AgentID: "worker-a"}},
		Reviewer: []domain.RoleCandidate{{AgentID: "reviewer-a"}},
	})); err != nil {
		t.Fatalf("save roles: %v", err)
	}

	// DAG: T1 -> T3, and independent T2 -> T4.
	for _, tk := range []domain.Task{
		{IterationID: iterID, ID: "T1", Title: "Needs human", Kind: domain.TaskKindComplete, Source: domain.SourceManual, Status: domain.TaskVerifying, CurrentAttempt: 1},
		{IterationID: iterID, ID: "T2", Title: "Auto accept", Kind: domain.TaskKindComplete, Source: domain.SourceManual, Status: domain.TaskVerifying, CurrentAttempt: 1},
		{IterationID: iterID, ID: "T3", Title: "Downstream of T1", Kind: domain.TaskKindComplete, Source: domain.SourceManual, Status: domain.TaskQueued, Priority: 10},
		{IterationID: iterID, ID: "T4", Title: "Downstream of T2", Kind: domain.TaskKindComplete, Source: domain.SourceManual, Status: domain.TaskQueued, Priority: 5},
	} {
		if _, _, err := st.CreateTask(ctx, tk, "evt-"+tk.ID, "human:owner"); err != nil {
			t.Fatalf("create %s: %v", tk.ID, err)
		}
	}
	if _, err := dag.ApplyUpdate(ctx, st, iterID, dag.GraphUpdate{
		Add: []dag.EdgeInput{
			{TaskID: "T3", DependsOnTaskID: "T1"},
			{TaskID: "T4", DependsOnTaskID: "T2"},
		},
	}, "evt-deps", "human:owner"); err != nil {
		t.Fatalf("apply deps: %v", err)
	}
	pr := planreview.NewManager(st)
	prop, err := pr.ProposeVersion(ctx, planreview.ProposeInput{IterationID: iterID, CreatedBy: "human:owner"})
	if err != nil {
		t.Fatalf("propose: %v", err)
	}
	if _, err := pr.ApproveVersion(ctx, planreview.DecideInput{IterationID: iterID, VersionNo: prop.Version.VersionNo, HumanActor: "human:owner"}); err != nil {
		t.Fatalf("approve: %v", err)
	}

	cfgRaw, _ := json.Marshal(store.DispatchConfig{
		IterationID: iterID,
		Cwd:         "/tmp/repo",
		GrantID:     "grant-1",
		ScopeID:     "scope-1",
	})
	if _, err := handlers["iteration.scheduler.config.set"](ctx, cfgRaw); err != nil {
		t.Fatalf("scheduler config.set: %v", err)
	}

	// Default policy is on_demand; confirm via RPC.
	polAny, err := handlers["iteration.acceptance.policy.get"](ctx, json.RawMessage(`{"iterationId":"iter-c4c-e2e"}`))
	if err != nil {
		t.Fatalf("policy.get: %v", err)
	}
	if polAny.(store.AcceptancePolicy).Mode != store.AcceptanceOnDemand {
		t.Fatalf("expected default mode on_demand, got %+v", polAny)
	}

	// Start verification for T1 and T2.
	startV1Raw, _ := json.Marshal(verification.StartVerificationRequest{
		IterationID: iterID, TaskID: "T1", GrantID: "grant-1", ScopeID: "scope-1", SkipArtifactRecheck: true,
	})
	v1Any, err := handlers["iteration.verification.start"](ctx, startV1Raw)
	if err != nil {
		t.Fatalf("start verify T1: %v", err)
	}
	v1Topic := v1Any.(*verification.StartVerificationResult).Run.TopicID

	startV2Raw, _ := json.Marshal(verification.StartVerificationRequest{
		IterationID: iterID, TaskID: "T2", GrantID: "grant-1", ScopeID: "scope-1", SkipArtifactRecheck: true,
	})
	v2Any, err := handlers["iteration.verification.start"](ctx, startV2Raw)
	if err != nil {
		t.Fatalf("start verify T2: %v", err)
	}
	v2Topic := v2Any.(*verification.StartVerificationResult).Run.TopicID

	// Reviewer passes T1 WITH requestHumanAccept=true -> T1 stays pending_accept (waiting human), T3 stays queued!
	verdictT1, _ := json.Marshal(gatewayplugin.SessionCallRequest{
		Action: verification.SubmitVerificationActionID,
		Params: json.RawMessage(`{
			"verdict":"pass",
			"summary":"Tests pass but touches auth",
			"evidence":[{"kind":"test_result","command":"go test","exitCode":0,"summary":"ok"}],
			"requestHumanAccept":true,
			"humanAcceptReason":"auth flow changed"
		}`),
		Context: gatewayplugin.SessionActionContext{Platform: "web", Conversation: v1Topic, Agent: "reviewer-a", Session: "s1", Turn: 1},
	})
	if _, err := handlers[gatewayplugin.MethodSessionsCall](ctx, verdictT1); err != nil {
		t.Fatalf("submit verdict T1: %v", err)
	}
	t1, _ := st.GetTask(ctx, iterID, "T1")
	t3, _ := st.GetTask(ctx, iterID, "T3")
	if t1.Status != domain.TaskPendingAccept || t3.Status != domain.TaskQueued {
		t.Fatalf("expected T1 pending_accept & T3 queued while awaiting human, got T1=%s T3=%s", t1.Status, t3.Status)
	}

	// Reviewer passes T2 WITHOUT requestHumanAccept -> T2 auto-accepts immediately and wakes T4 (independent branch)!
	verdictT2, _ := json.Marshal(gatewayplugin.SessionCallRequest{
		Action: verification.SubmitVerificationActionID,
		Params: json.RawMessage(`{
			"verdict":"pass",
			"summary":"Clean",
			"evidence":[{"kind":"test_result","command":"go test","exitCode":0,"summary":"ok"}]
		}`),
		Context: gatewayplugin.SessionActionContext{Platform: "web", Conversation: v2Topic, Agent: "reviewer-a", Session: "s2", Turn: 1},
	})
	if _, err := handlers[gatewayplugin.MethodSessionsCall](ctx, verdictT2); err != nil {
		t.Fatalf("submit verdict T2: %v", err)
	}
	t2, _ := st.GetTask(ctx, iterID, "T2")
	t4, _ := st.GetTask(ctx, iterID, "T4")
	if t2.Status != domain.TaskAccepted {
		t.Fatalf("expected T2 auto-accepted in on_demand mode, got %s", t2.Status)
	}
	if t4.Status != domain.TaskRunning {
		t.Fatalf("expected independent downstream T4 immediately woken and running while T1 waits for human, got %s", t4.Status)
	}
	t3, _ = st.GetTask(ctx, iterID, "T3")
	if t3.Status != domain.TaskQueued {
		t.Fatalf("expected T3 still blocked on T1, got %s", t3.Status)
	}

	// Human accepts T1 via RPC -> T1 becomes accepted and T3 immediately wakes and starts running!
	accT1Raw, _ := json.Marshal(acceptance.HumanAcceptRequest{
		IterationID:         iterID,
		TaskID:              "T1",
		Actor:               "human:owner",
		Reason:              "reviewed auth diff",
		SkipArtifactRecheck: true,
	})
	accResAny, err := handlers["iteration.acceptance.human.accept"](ctx, accT1Raw)
	if err != nil {
		t.Fatalf("human.accept T1: %v", err)
	}
	accRes := accResAny.(*acceptance.ProcessResult)
	if !accRes.Accepted || !accRes.WokeSched {
		t.Fatalf("expected T1 accepted + scheduler woken, got %+v", accRes)
	}
	t3, _ = st.GetTask(ctx, iterID, "T3")
	if t3.Status != domain.TaskRunning {
		t.Fatalf("expected T3 running after human accepted T1, got %s", t3.Status)
	}

	// Restart persistence check: close and reopen App on same dataDir.
	if err := a.closeStorage(); err != nil {
		t.Fatalf("closeStorage: %v", err)
	}
	a2 := New(Options{DataDirOverride: dataDir})
	if err := a2.initStorage(ctx, dataDir); err != nil {
		t.Fatalf("reopen initStorage: %v", err)
	}
	t.Cleanup(func() { _ = a2.closeStorage() })
	reg2 := NewRegistry()
	registerModules(reg2, a2)
	h2 := reg2.Handlers()

	recAny, err := h2["iteration.acceptance.get"](ctx, json.RawMessage(`{"iterationId":"iter-c4c-e2e","taskId":"T1"}`))
	if err != nil {
		t.Fatalf("acceptance.get after restart: %v", err)
	}
	rec := recAny.(store.AcceptanceRecord)
	if rec.Status != store.AcceptanceStatusAccepted || rec.DecidedBy != "human:owner" {
		t.Fatalf("expected persisted human acceptance after restart, got %+v", rec)
	}
	schedStatusAny, err := h2["iteration.scheduler.status"](ctx, json.RawMessage(`{"iterationId":"iter-c4c-e2e"}`))
	if err != nil {
		t.Fatalf("scheduler.status after restart: %v", err)
	}
	if schedStatusAny.(scheduler.QueueStatus).ActiveCount != 2 {
		t.Fatalf("expected T3 and T4 active claims persisted, got %+v", schedStatusAny)
	}
}

// TestC5aHandoffVerificationAcceptanceAndC3cDownstreamDispatch verifies the full cross-package chain:
//   - C3c dispatches T1 (attempt #1 on worker-a), which fails with quota limit
//   - C5a hands off T1 to worker-b (attempt #2), updating task.CurrentAttempt and dispatch claim
//   - worker-b completes attempt #2 with its own artifact -> C4a starts verification bound to attempt #2
//   - reviewer-a fails with quota limit -> C5a hands off verification to reviewer-b (verification #2, attempt #2)
//   - reviewer-b passes verification -> C4a OnCompleted routes into C4c acceptance
//   - C4c binds acceptance to the final attempt (#2) and its artifact, auto-accepts T1, and wakes C3c to dispatch T2
func TestC5aHandoffVerificationAcceptanceAndC3cDownstreamDispatch(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	a := New(Options{DataDirOverride: dataDir})
	if err := a.initStorage(ctx, dataDir); err != nil {
		t.Fatalf("initStorage: %v", err)
	}
	defer func() { _ = a.closeStorage() }()

	topics := &fakeC3cTopics{}
	a.mu.Lock()
	a.topics = topics
	a.mu.Unlock()

	reg := NewRegistry()
	registerModules(reg, a)
	handlers := reg.Handlers()

	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store: %v", err)
	}
	iterID := "iter-c5a-c4a-c4c-c3c"
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:               iterID,
		Title:            "C5a->C4a->C4c->C3c chain",
		Status:           domain.IterationRunning,
		MaxConcurrency:   2,
		VerificationMode: domain.VerifyAll,
	}, "evt-iter", "human:owner"); err != nil {
		t.Fatalf("create iteration: %v", err)
	}
	if err := st.SaveRoleCandidates(ctx, iterID, roles.Flatten(roles.Config{
		Worker: []domain.RoleCandidate{
			{AgentID: "worker-a"},
			{AgentID: "worker-b"},
		},
		Reviewer: []domain.RoleCandidate{
			{AgentID: "reviewer-a"},
			{AgentID: "reviewer-b"},
		},
	})); err != nil {
		t.Fatalf("save roles: %v", err)
	}

	for _, tk := range []domain.Task{
		{IterationID: iterID, ID: "T1", Title: "Upstream handed-off task", Kind: domain.TaskKindComplete, Source: domain.SourceManual, Status: domain.TaskQueued, Priority: 10},
		{IterationID: iterID, ID: "T2", Title: "Downstream task", Kind: domain.TaskKindComplete, Source: domain.SourceManual, Status: domain.TaskQueued, Priority: 5},
	} {
		if _, _, err := st.CreateTask(ctx, tk, "evt-"+tk.ID, "human:owner"); err != nil {
			t.Fatalf("create %s: %v", tk.ID, err)
		}
	}
	if _, err := dag.ApplyUpdate(ctx, st, iterID, dag.GraphUpdate{
		Add: []dag.EdgeInput{{TaskID: "T2", DependsOnTaskID: "T1"}},
	}, "evt-deps", "human:owner"); err != nil {
		t.Fatalf("apply deps: %v", err)
	}
	pr := planreview.NewManager(st)
	prop, err := pr.ProposeVersion(ctx, planreview.ProposeInput{IterationID: iterID, CreatedBy: "human:owner"})
	if err != nil {
		t.Fatalf("propose: %v", err)
	}
	if _, err := pr.ApproveVersion(ctx, planreview.DecideInput{IterationID: iterID, VersionNo: prop.Version.VersionNo, HumanActor: "human:owner"}); err != nil {
		t.Fatalf("approve: %v", err)
	}

	cfgRaw, _ := json.Marshal(store.DispatchConfig{
		IterationID: iterID,
		Cwd:         "/tmp/repo",
		GrantID:     "grant-1",
		ScopeID:     "scope-1",
	})
	if _, err := handlers["iteration.scheduler.config.set"](ctx, cfgRaw); err != nil {
		t.Fatalf("scheduler config.set: %v", err)
	}

	// 1. C3c dispatches T1 -> attempt #1 on worker-a.
	wakeRaw, _ := json.Marshal(scheduler.WakeRequest{IterationID: iterID, Reason: "initial"})
	wakeOut, err := handlers["iteration.scheduler.wake"](ctx, wakeRaw)
	if err != nil {
		t.Fatalf("initial wake: %v", err)
	}
	if len(wakeOut.(scheduler.WakeResult).Dispatched) != 1 {
		t.Fatalf("expected T1 dispatched, got %+v", wakeOut)
	}
	if _, err := st.InsertArtifact(ctx, store.TaskArtifact{
		RefID:       "art-attempt-1",
		IterationID: iterID,
		TaskID:      "T1",
		AttemptNo:   1,
		Kind:        "file",
		RelPath:     "old.txt",
		Digest:      "sha256:old-attempt-1",
		Status:      store.ArtifactStatusVerified,
	}); err != nil {
		t.Fatalf("insert attempt #1 artifact: %v", err)
	}

	// 2. worker-a hits quota limit -> C5a hands off T1 to worker-b (attempt #2).
	failRaw, _ := json.Marshal(map[string]any{
		"iterationId": iterID,
		"taskId":      "T1",
		"attemptNo":   1,
		"agentId":     "worker-a",
		"cwd":         "/tmp/repo",
		"signal": map[string]any{
			"turnFailureReason": "limit",
			"errorMessage":      "quota exceeded",
		},
	})
	failOut, err := handlers["iteration.recovery.handle-failure"](ctx, failRaw)
	if err != nil {
		t.Fatalf("recovery.handle-failure: %v", err)
	}
	failRes := failOut.(*recovery.HandleFailureResult)
	if failRes.Action != "handoff" || failRes.Dispatched == nil || failRes.Dispatched.AttemptNo != 2 {
		t.Fatalf("expected handoff to attempt #2, got %+v", failRes)
	}
	attempt2Topic := failRes.Dispatched.TopicID

	// worker-b registers attempt #2's artifact and submits result -> T1 moves to verifying.
	if _, err := st.InsertArtifact(ctx, store.TaskArtifact{
		RefID:       "art-attempt-2",
		IterationID: iterID,
		TaskID:      "T1",
		AttemptNo:   2,
		Kind:        "file",
		RelPath:     "final.txt",
		Digest:      "sha256:final-attempt-2",
		Status:      store.ArtifactStatusVerified,
	}); err != nil {
		t.Fatalf("insert attempt #2 artifact: %v", err)
	}
	submitWorker2, _ := json.Marshal(gatewayplugin.SessionCallRequest{
		Action: execution.SubmitResultActionID,
		Params: json.RawMessage(`{"status":"succeeded","summary":"completed by worker-b"}`),
		Context: gatewayplugin.SessionActionContext{
			Platform:     "web",
			Conversation: attempt2Topic,
			Agent:        "worker-b",
			Session:      "s-w2",
			Turn:         1,
		},
	})
	if _, err := handlers[gatewayplugin.MethodSessionsCall](ctx, submitWorker2); err != nil {
		t.Fatalf("worker-b submit_result: %v", err)
	}
	t1, _ := st.GetTask(ctx, iterID, "T1")
	if t1.Status != domain.TaskVerifying || t1.CurrentAttempt != 2 {
		t.Fatalf("expected T1 verifying at attempt #2, got status=%s attempt=%d", t1.Status, t1.CurrentAttempt)
	}
	t2, _ := st.GetTask(ctx, iterID, "T2")
	if t2.Status != domain.TaskQueued {
		t.Fatalf("expected T2 still queued before acceptance, got %s", t2.Status)
	}

	// 3. C4a starts verification (defaults to latest attempt #2) on reviewer-a.
	startVRaw, _ := json.Marshal(verification.StartVerificationRequest{
		IterationID:         iterID,
		TaskID:              "T1",
		Cwd:                 "/tmp/repo",
		GrantID:             "grant-1",
		ScopeID:             "scope-1",
		SkipArtifactRecheck: true,
	})
	v1Out, err := handlers["iteration.verification.start"](ctx, startVRaw)
	if err != nil {
		t.Fatalf("verification.start: %v", err)
	}
	v1Run := v1Out.(*verification.StartVerificationResult).Run
	if v1Run.AttemptNo != 2 || v1Run.AgentID != "reviewer-a" {
		t.Fatalf("expected verification #1 on reviewer-a for attempt #2, got %+v", v1Run)
	}

	// reviewer-a fails with quota limit -> C5a hands off verification to reviewer-b (verification #2, attempt #2).
	turnFailData, _ := json.Marshal(gatewayplugin.TopicTurnRecord{
		TopicID:       v1Run.TopicID,
		TurnID:        "turn-rv1",
		Status:        gatewayplugin.TopicTurnStatusFailed,
		FailureReason: "limit",
		Error:         "quota exceeded",
	})
	vMgr, err := a.VerificationManager()
	if err != nil {
		t.Fatalf("VerificationManager: %v", err)
	}
	if err := vMgr.HandleTopicEvent(ctx, gatewayplugin.PluginEvent{
		ID:     "ev-rv1-fail",
		Source: gatewayplugin.EventSourceGatewayTopics,
		Type:   gatewayplugin.EventTopicTurnEnded,
		Object: v1Run.TopicID,
		Data:   turnFailData,
	}); err != nil {
		t.Fatalf("HandleTopicEvent reviewer-a fail: %v", err)
	}
	runs, err := vMgr.ListRuns(ctx, iterID, "T1")
	if err != nil || len(runs) != 2 || runs[1].AgentID != "reviewer-b" || runs[1].AttemptNo != 2 {
		t.Fatalf("expected reviewer-b failover verification #2 for attempt #2, got %+v err=%v", runs, err)
	}

	// 4. reviewer-b passes verification -> C4a OnCompleted -> C4c acceptance -> C3c wakes downstream T2.
	verdictRaw, _ := json.Marshal(gatewayplugin.SessionCallRequest{
		Action: verification.SubmitVerificationActionID,
		Params: json.RawMessage(`{
			"verdict":"pass",
			"summary":"Verified attempt #2 output",
			"evidence":[{"kind":"test_result","command":"go test","exitCode":0,"summary":"ok"}]
		}`),
		Context: gatewayplugin.SessionActionContext{
			Platform:     "web",
			Conversation: runs[1].TopicID,
			Agent:        "reviewer-b",
			Session:      "s-r2",
			Turn:         1,
		},
	})
	if _, err := handlers[gatewayplugin.MethodSessionsCall](ctx, verdictRaw); err != nil {
		t.Fatalf("reviewer-b submit_verdict: %v", err)
	}

	// Assert T1 is accepted on attempt #2 / verification #2 with attempt #2's artifact only.
	t1, _ = st.GetTask(ctx, iterID, "T1")
	if t1.Status != domain.TaskAccepted {
		t.Fatalf("expected T1 accepted after verification pass, got %s", t1.Status)
	}
	recAny, err := handlers["iteration.acceptance.get"](ctx, json.RawMessage(`{"iterationId":"`+iterID+`","taskId":"T1"}`))
	if err != nil {
		t.Fatalf("acceptance.get: %v", err)
	}
	rec := recAny.(store.AcceptanceRecord)
	if rec.Status != store.AcceptanceStatusAccepted || rec.AttemptNo != 2 || rec.VerificationNo != 2 {
		t.Fatalf("expected accepted record bound to attempt #2 / verification #2, got %+v", rec)
	}
	if !strings.Contains(rec.ArtifactSnapshotJSON, "art-attempt-2") || strings.Contains(rec.ArtifactSnapshotJSON, "art-attempt-1") {
		t.Fatalf("expected acceptance snapshot to bind only final attempt #2 artifact, got %s", rec.ArtifactSnapshotJSON)
	}

	// Assert C3c immediately dispatched downstream T2.
	t2, _ = st.GetTask(ctx, iterID, "T2")
	if t2.Status != domain.TaskRunning {
		t.Fatalf("expected downstream T2 immediately dispatched and running, got %s", t2.Status)
	}
	claims, err := st.ListActiveDispatchClaims(ctx, iterID)
	if err != nil || len(claims) != 1 || claims[0].TaskID != "T2" {
		t.Fatalf("expected 1 active C3c dispatch claim for T2, got %+v err=%v", claims, err)
	}
}

func TestC4cVerificationPassedInitializesLandingManagerBeforeAcceptance(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	a := New(Options{DataDirOverride: dataDir})
	if err := a.initStorage(ctx, dataDir); err != nil {
		t.Fatalf("initStorage: %v", err)
	}
	defer func() { _ = a.closeStorage() }()
	a.mu.Lock()
	a.topics = &fakeC3cTopics{}
	a.mu.Unlock()

	st, _ := a.Store()
	iterID := "iter-c4c-land-init"
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:               iterID,
		Title:            "Landing Init On Verify Pass",
		Status:           domain.IterationRunning,
		MaxConcurrency:   1,
		VerificationMode: domain.VerifyAll,
	}, "evt-iter", "human:owner"); err != nil {
		t.Fatalf("create iteration: %v", err)
	}
	if _, _, err := st.CreateTask(ctx, domain.Task{
		IterationID:    iterID,
		ID:             "T1",
		Title:          "Verified Task",
		Kind:           domain.TaskKindComplete,
		Source:         domain.SourceManual,
		Status:         domain.TaskPendingAccept,
		CurrentAttempt: 1,
	}, "evt-t1", "human:owner"); err != nil {
		t.Fatalf("create T1: %v", err)
	}

	if _, ok := a.service("c4d.landing"); ok {
		t.Fatalf("precondition failed: landing manager should not be initialized before verification passes")
	}
	a.onVerificationPassedForAcceptance(ctx, verification.VerificationCompletedEvent{
		IterationID:    iterID,
		TaskID:         "T1",
		AttemptNo:      1,
		VerificationNo: 1,
		Outcome:        store.VerificationPassed,
	})

	if _, ok := a.service("c4d.landing"); !ok {
		t.Fatalf("expected LandingManager initialized before AcceptanceManager runs")
	}
	t1, err := st.GetTask(ctx, iterID, "T1")
	if err != nil || t1.Status != domain.TaskAccepted {
		t.Fatalf("expected T1 accepted after verification pass, got status=%s err=%v", t1.Status, err)
	}
}
