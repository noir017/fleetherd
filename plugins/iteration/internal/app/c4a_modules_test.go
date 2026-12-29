package app

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/dag"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
)

func TestC4aManifestDeclaresVerificationTool(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "fleetherd-gateway-plugin.json"))
	if err != nil {
		t.Fatalf("read manifest: %v", err)
	}
	var manifest struct {
		Contributes struct {
			SessionActions []struct {
				ID string `json:"id"`
			} `json:"sessionActions"`
			Tools []struct {
				Name   string `json:"name"`
				Action string `json:"action"`
				Scope  string `json:"scope"`
			} `json:"tools"`
		} `json:"contributes"`
	}
	if err := json.Unmarshal(raw, &manifest); err != nil {
		t.Fatalf("parse manifest: %v", err)
	}
	foundAction := false
	for _, a := range manifest.Contributes.SessionActions {
		if a.ID == verification.SubmitVerificationActionID {
			foundAction = true
		}
	}
	if !foundAction {
		t.Fatalf("manifest missing sessionAction %q", verification.SubmitVerificationActionID)
	}
	foundTool := false
	for _, tool := range manifest.Contributes.Tools {
		if tool.Name == verification.SubmitVerificationToolName {
			foundTool = true
			if tool.Action != verification.SubmitVerificationActionID || tool.Scope != "bound" {
				t.Fatalf("submit_verification tool = %+v, want action=%s scope=bound", tool, verification.SubmitVerificationActionID)
			}
		}
	}
	if !foundTool {
		t.Fatalf("manifest missing tool %q", verification.SubmitVerificationToolName)
	}
}

func TestC4aAppRPCFlow(t *testing.T) {
	ctx := context.Background()
	a := New(Options{DataDirOverride: t.TempDir()})
	if err := a.initStorage(ctx, a.opts.DataDirOverride); err != nil {
		t.Fatalf("initStorage: %v", err)
	}
	t.Cleanup(func() { _ = a.closeStorage() })

	st, _ := a.Store()
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:               "iter-rpc",
		Title:            "RPC Verification Test",
		Status:           domain.IterationRunning,
		VerificationMode: domain.VerifyAll,
	}, "evt-rpc-1", "human:alice"); err != nil {
		t.Fatalf("create iteration: %v", err)
	}
	if _, _, err := st.CreateTask(ctx, domain.Task{
		IterationID: "iter-rpc",
		ID:          "T1",
		Title:       "Task 1",
		Kind:        domain.TaskKindComplete,
		Source:      domain.SourceManual,
		Status:      domain.TaskRunning,
	}, "evt-rpc-t1", "human:alice"); err != nil {
		t.Fatalf("create task: %v", err)
	}

	reg := NewRegistry()
	registerModules(reg, a)
	handlers := reg.Handlers()

	// 1. Set policy to on_demand with allowManagerDecide=true.
	if _, err := handlers["iteration.verification.policy.set"](ctx, json.RawMessage(`{
		"iterationId":"iter-rpc",
		"mode":"on_demand",
		"allowManagerDecide":true,
		"unifiedRequirements":"Must pass vet",
		"actor":"human:alice"
	}`)); err != nil {
		t.Fatalf("policy.set: %v", err)
	}

	// 2. Manager decides waive -> human overrides to require -> evaluate returns require.
	if _, err := handlers["iteration.verification.override.manager"](ctx, json.RawMessage(`{
		"iterationId":"iter-rpc",
		"taskId":"T1",
		"decision":"waive",
		"reason":"trivial",
		"actor":"manager:m1"
	}`)); err != nil {
		t.Fatalf("override.manager: %v", err)
	}
	if _, err := handlers["iteration.verification.override.human"](ctx, json.RawMessage(`{
		"iterationId":"iter-rpc",
		"taskId":"T1",
		"decision":"require",
		"reason":"must check",
		"actor":"human:alice"
	}`)); err != nil {
		t.Fatalf("override.human: %v", err)
	}
	evalAny, err := handlers["iteration.verification.evaluate"](ctx, json.RawMessage(`{
		"iterationId":"iter-rpc",
		"taskId":"T1"
	}`))
	if err != nil {
		t.Fatalf("evaluate: %v", err)
	}
	eval := evalAny.(verification.PolicyEvaluation)
	if eval.Action != verification.ActionRequire || !eval.HumanOverrodeManager {
		t.Fatalf("evaluate = %+v, want require with humanOverrodeManager=true", eval)
	}

	// 3. Unbound session call to reviewer.submit_verdict returns PermissionDenied.
	callRaw, _ := json.Marshal(gatewayplugin.SessionCallRequest{
		Action: verification.SubmitVerificationActionID,
		Params: json.RawMessage(`{"verdict":"pass","summary":"ok"}`),
		Context: gatewayplugin.SessionActionContext{
			Conversation: "unbound-topic",
			Agent:        "reviewer-a",
		},
	})
	if _, err := handlers[gatewayplugin.MethodSessionsCall](ctx, callRaw); err == nil {
		t.Fatalf("expected error for unbound reviewer.submit_verdict call")
	}
}

func TestC3cC4aVerificationAndSchedulingFlow(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 29, 13, 0, 0, 0, time.UTC)
	a := New(Options{
		Logger: io.Discard,
		Now:    func() time.Time { return now },
	})
	if err := a.initStorage(ctx, t.TempDir()); err != nil {
		t.Fatalf("initStorage: %v", err)
	}
	t.Cleanup(func() { _ = a.closeStorage() })

	topics := &fakeC3cTopics{}
	a.mu.Lock()
	a.topics = topics
	a.mu.Unlock()

	st, err := a.Store()
	if err != nil {
		t.Fatalf("store: %v", err)
	}
	const iterID = "iter-c3c-c4a"
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:               iterID,
		Title:            "C3c + C4a Flow",
		Status:           domain.IterationRunning,
		MaxConcurrency:   1,
		VerificationMode: domain.VerifyAll,
	}, "evt-iter", "human:tester"); err != nil {
		t.Fatalf("create iteration: %v", err)
	}
	if err := st.SaveRoleCandidates(ctx, iterID, roles.Flatten(roles.Config{
		Worker:   []domain.RoleCandidate{{AgentID: "worker-a"}},
		Reviewer: []domain.RoleCandidate{{AgentID: "reviewer-a"}},
	})); err != nil {
		t.Fatalf("save roles: %v", err)
	}
	for _, tk := range []domain.Task{
		{IterationID: iterID, ID: "T1", Title: "First", Priority: 10, Source: domain.SourceManual, Kind: domain.TaskKindComplete},
		{IterationID: iterID, ID: "T2", Title: "Second", Priority: 5, Source: domain.SourceManual, Kind: domain.TaskKindComplete},
		{IterationID: iterID, ID: "T3", Title: "Third (depends on T1)", Priority: 8, Source: domain.SourceManual, Kind: domain.TaskKindComplete},
	} {
		if _, _, err := st.CreateTask(ctx, tk, "evt-"+tk.ID, "human:tester"); err != nil {
			t.Fatalf("create task %s: %v", tk.ID, err)
		}
	}
	if _, err := dag.ApplyUpdate(ctx, st, iterID, dag.GraphUpdate{
		Add: []dag.EdgeInput{{TaskID: "T3", DependsOnTaskID: "T1"}},
	}, "evt-edge-t1-t3", "human:tester"); err != nil {
		t.Fatalf("apply edge T1->T3: %v", err)
	}
	pr := planreview.NewManager(st)
	prop, err := pr.ProposeVersion(ctx, planreview.ProposeInput{IterationID: iterID, CreatedBy: "human:tester"})
	if err != nil {
		t.Fatalf("propose: %v", err)
	}
	if _, err := pr.ApproveVersion(ctx, planreview.DecideInput{IterationID: iterID, VersionNo: prop.Version.VersionNo, HumanActor: "human:tester"}); err != nil {
		t.Fatalf("approve: %v", err)
	}

	reg := NewRegistry()
	registerModules(reg, a)
	handlers := reg.Handlers()

	// Human waives verification on T2 under VerifyAll to verify C3c OnTaskAttemptSucceeded respects C4a overrides.
	if _, err := handlers["iteration.verification.override.human"](ctx, json.RawMessage(`{
		"iterationId":"iter-c3c-c4a",
		"taskId":"T2",
		"decision":"waive",
		"reason":"docs-only",
		"actor":"human:tester"
	}`)); err != nil {
		t.Fatalf("override.human T2: %v", err)
	}

	cfgRaw, _ := json.Marshal(store.DispatchConfig{
		IterationID: iterID,
		Host:        "local",
		Cwd:         "/tmp/work",
		GrantID:     "grant-1",
		ScopeID:     "scope-1",
	})
	if _, err := handlers["iteration.scheduler.config.set"](ctx, cfgRaw); err != nil {
		t.Fatalf("config.set: %v", err)
	}
	if _, err := handlers["iteration.acceptance.policy.set"](ctx, json.RawMessage(`{
		"iterationId":"iter-c3c-c4a","mode":"all_confirm","actor":"human:tester"
	}`)); err != nil {
		t.Fatalf("acceptance.policy.set: %v", err)
	}

	// 1. Initial wake claims T1 only (MaxConcurrency=1).
	wakeRaw, _ := json.Marshal(scheduler.WakeRequest{IterationID: iterID, Reason: "start"})
	wakeAny, err := handlers["iteration.scheduler.wake"](ctx, wakeRaw)
	if err != nil {
		t.Fatalf("wake 1: %v", err)
	}
	wake1 := wakeAny.(scheduler.WakeResult)
	if len(wake1.Dispatched) != 1 || wake1.Dispatched[0].Claim.TaskID != "T1" {
		t.Fatalf("expected T1 dispatched, got %+v", wake1)
	}
	t1TopicID := wake1.Dispatched[0].TopicID

	// 2. Worker finishes T1 -> T1 enters verifying; per C3c, its worker concurrency slot is released
	// and T2 is immediately backfilled into the freed slot.
	submitT1, _ := json.Marshal(gatewayplugin.SessionCallRequest{
		Action: execution.SubmitResultActionID,
		Params: json.RawMessage(`{"status":"succeeded","summary":"T1 done","receiptId":"rcpt-t1"}`),
		Context: gatewayplugin.SessionActionContext{
			Platform:     "web",
			Conversation: t1TopicID,
			Agent:        "worker-a",
			Session:      "sess-1",
			Turn:         1,
		},
	})
	if _, err := handlers[gatewayplugin.MethodSessionsCall](ctx, submitT1); err != nil {
		t.Fatalf("submit_result T1: %v", err)
	}

	t1, _ := st.GetTask(ctx, iterID, "T1")
	if t1.Status != domain.TaskVerifying {
		t.Fatalf("expected T1 status verifying, got %s", t1.Status)
	}
	t2, _ := st.GetTask(ctx, iterID, "T2")
	if t2.Status != domain.TaskRunning {
		t.Fatalf("expected T2 immediately backfilled to running, got %s", t2.Status)
	}

	// 3. Start C4a verification on T1: reviewer session does NOT occupy a C3c worker concurrency slot,
	// and T1 in verifying is never re-claimed by the scheduler queue.
	vStartRaw, _ := json.Marshal(verification.StartVerificationRequest{
		IterationID:         iterID,
		TaskID:              "T1",
		Host:                "local",
		Cwd:                 "/tmp/work",
		GrantID:             "grant-1",
		ScopeID:             "scope-1",
		SkipArtifactRecheck: true,
	})
	vStartAny, err := handlers["iteration.verification.start"](ctx, vStartRaw)
	if err != nil {
		t.Fatalf("verification.start T1: %v", err)
	}
	vStart := vStartAny.(*verification.StartVerificationResult)
	if vStart.Run == nil || vStart.Run.TopicID == "" || vStart.Run.Outcome != store.VerificationRunning {
		t.Fatalf("unexpected verification start result: %+v", vStart)
	}

	statusAny, err := handlers["iteration.scheduler.status"](ctx, json.RawMessage(`{"iterationId":"iter-c3c-c4a"}`))
	if err != nil {
		t.Fatalf("scheduler.status: %v", err)
	}
	status := statusAny.(scheduler.QueueStatus)
	if status.ActiveCount != 1 || len(status.ActiveClaims) != 1 || status.ActiveClaims[0].TaskID != "T2" {
		t.Fatalf("expected only T2 occupying worker concurrency slot while T1 verifies, got %+v", status)
	}
	t2TopicID := status.ActiveClaims[0].TopicID

	// 4. Worker finishes T2 -> because human waived T2, OnTaskAttemptSucceeded moves T2 directly
	// to pending_accept. Now 0 worker slots are occupied; waking again must NOT re-claim verifying T1
	// or blocked downstream T3.
	submitT2, _ := json.Marshal(gatewayplugin.SessionCallRequest{
		Action: execution.SubmitResultActionID,
		Params: json.RawMessage(`{"status":"succeeded","summary":"T2 done","receiptId":"rcpt-t2"}`),
		Context: gatewayplugin.SessionActionContext{
			Platform:     "web",
			Conversation: t2TopicID,
			Agent:        "worker-a",
			Session:      "sess-2",
			Turn:         1,
		},
	})
	if _, err := handlers[gatewayplugin.MethodSessionsCall](ctx, submitT2); err != nil {
		t.Fatalf("submit_result T2: %v", err)
	}
	t2, _ = st.GetTask(ctx, iterID, "T2")
	if t2.Status != domain.TaskPendingAccept {
		t.Fatalf("expected waived T2 status pending_accept, got %s", t2.Status)
	}

	wakeIdleAny, err := handlers["iteration.scheduler.wake"](ctx, wakeRaw)
	if err != nil {
		t.Fatalf("wake while T1 verifying: %v", err)
	}
	wakeIdle := wakeIdleAny.(scheduler.WakeResult)
	if len(wakeIdle.Dispatched) != 0 || wakeIdle.ActiveAfter != 0 {
		t.Fatalf("expected no task claimed while T1 is verifying and T3 awaits T1 acceptance, got %+v", wakeIdle)
	}

	// 5. Reviewer submits passing verdict for T1 -> T1 moves to pending_accept; once accepted,
	// waking the scheduler immediately fills the free slot with downstream T3.
	verdictCall, _ := json.Marshal(gatewayplugin.SessionCallRequest{
		Action: verification.SubmitVerificationActionID,
		Params: json.RawMessage(`{
			"verdict":"pass",
			"summary":"All checks passed",
			"evidence":[{"kind":"test_result","command":"go test ./...","exitCode":0,"summary":"ok"}]
		}`),
		Context: gatewayplugin.SessionActionContext{
			Platform:     "web",
			Conversation: vStart.Run.TopicID,
			Agent:        "reviewer-a",
			Session:      "rev-sess-1",
			Turn:         1,
		},
	})
	if _, err := handlers[gatewayplugin.MethodSessionsCall](ctx, verdictCall); err != nil {
		t.Fatalf("submit_verdict T1: %v", err)
	}
	t1, _ = st.GetTask(ctx, iterID, "T1")
	if t1.Status != domain.TaskPendingAccept {
		t.Fatalf("expected T1 status pending_accept after passing verdict, got %s", t1.Status)
	}
	freshAny, err := handlers["iteration.verification.freshness"](ctx, json.RawMessage(`{"iterationId":"iter-c3c-c4a","taskId":"T1"}`))
	if err != nil {
		t.Fatalf("verification.freshness T1: %v", err)
	}
	fresh := freshAny.(verification.FreshnessResult)
	if !fresh.Valid || !fresh.Passed {
		t.Fatalf("expected fresh passing verdict for T1, got %+v", fresh)
	}

	if _, err := st.UpdateTaskStatus(ctx, iterID, "T1", t1.Version, domain.TaskAccepted, "", "evt-accept-t1", "human:tester"); err != nil {
		t.Fatalf("accept T1: %v", err)
	}
	wakeAfterAcceptRaw, _ := json.Marshal(scheduler.WakeRequest{IterationID: iterID, Reason: "task_accepted"})
	wakeAfterAny, err := handlers["iteration.scheduler.wake"](ctx, wakeAfterAcceptRaw)
	if err != nil {
		t.Fatalf("wake after T1 accepted: %v", err)
	}
	wakeAfter := wakeAfterAny.(scheduler.WakeResult)
	if len(wakeAfter.Dispatched) != 1 || wakeAfter.Dispatched[0].Claim.TaskID != "T3" || wakeAfter.ActiveAfter != 1 {
		t.Fatalf("expected downstream T3 immediately dispatched into free slot, got %+v", wakeAfter)
	}
	t3, _ := st.GetTask(ctx, iterID, "T3")
	if t3.Status != domain.TaskRunning {
		t.Fatalf("expected T3 status running, got %s", t3.Status)
	}
}
