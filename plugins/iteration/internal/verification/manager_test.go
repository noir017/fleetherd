package verification

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/artifacts"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

type fakeTopicsClient struct {
	mu           sync.Mutex
	openCalls    []gatewayplugin.OpenWorkSessionParams
	sendCalls    []gatewayplugin.SendTopicMessageParams
	revokeCalls  []gatewayplugin.SetTopicToolsParams
	topicsByID   map[string]gatewayplugin.TopicSummary
	topicsByKey  map[string]gatewayplugin.TopicSummary
	latestTurns  map[string]*gatewayplugin.TopicTurnRecord
	openFailErr  error
	nextTopicSeq int
	nextTurnSeq  int
}

func newFakeTopicsClient() *fakeTopicsClient {
	return &fakeTopicsClient{
		topicsByID:  make(map[string]gatewayplugin.TopicSummary),
		topicsByKey: make(map[string]gatewayplugin.TopicSummary),
		latestTurns: make(map[string]*gatewayplugin.TopicTurnRecord),
	}
}

func (f *fakeTopicsClient) OpenWorkSession(_ context.Context, params gatewayplugin.OpenWorkSessionParams) (gatewayplugin.OpenWorkSessionResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.openCalls = append(f.openCalls, params)
	if f.openFailErr != nil {
		return gatewayplugin.OpenWorkSessionResult{}, f.openFailErr
	}
	if existing, ok := f.topicsByKey[params.Key]; ok {
		return gatewayplugin.OpenWorkSessionResult{Topic: existing, Created: false}, nil
	}
	f.nextTopicSeq++
	f.nextTurnSeq++
	topicID := fmt.Sprintf("topic-v-%d", f.nextTopicSeq)
	turnID := fmt.Sprintf("turn-v-%d", f.nextTurnSeq)
	sum := gatewayplugin.TopicSummary{
		TopicID:       topicID,
		Key:           params.Key,
		Role:          gatewayplugin.ManagedTopicRoleWork,
		PluginID:      "iteration",
		AgentID:       params.AgentID,
		Title:         params.Title,
		Cwd:           params.Cwd,
		Tools:         append([]string(nil), params.Tools...),
		Busy:          true,
		ControlStatus: gatewayplugin.TopicControlStatusActive,
	}
	f.topicsByID[topicID] = sum
	f.topicsByKey[params.Key] = sum
	f.latestTurns[topicID] = &gatewayplugin.TopicTurnRecord{
		TurnID:  turnID,
		TopicID: topicID,
		AgentID: params.AgentID,
		Status:  gatewayplugin.TopicTurnStatusRunning,
	}
	turnRaw, _ := json.Marshal(map[string]string{"turnId": turnID})
	return gatewayplugin.OpenWorkSessionResult{
		Topic:   sum,
		Created: true,
		Turn:    turnRaw,
	}, nil
}

func (f *fakeTopicsClient) SendTopicMessage(_ context.Context, params gatewayplugin.SendTopicMessageParams) (gatewayplugin.SendTopicMessageResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sendCalls = append(f.sendCalls, params)
	f.nextTurnSeq++
	turnID := fmt.Sprintf("turn-v-%d", f.nextTurnSeq)
	f.latestTurns[params.TopicID] = &gatewayplugin.TopicTurnRecord{
		TurnID:  turnID,
		TopicID: params.TopicID,
		Status:  gatewayplugin.TopicTurnStatusRunning,
	}
	return gatewayplugin.SendTopicMessageResult{
		TopicID: params.TopicID,
		TurnID:  turnID,
		Status:  "running",
	}, nil
}

func (f *fakeTopicsClient) GetTopic(_ context.Context, params gatewayplugin.GetTopicParams) (gatewayplugin.GetTopicResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var sum gatewayplugin.TopicSummary
	var ok bool
	if params.TopicID != "" {
		sum, ok = f.topicsByID[params.TopicID]
	} else if params.Key != "" {
		sum, ok = f.topicsByKey[params.Key]
	}
	if !ok {
		return gatewayplugin.GetTopicResult{}, gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, "topic is not owned by this plugin", json.RawMessage(`{"reason":"not_topic_owner"}`))
	}
	return gatewayplugin.GetTopicResult{
		Topic:      sum,
		LatestTurn: f.latestTurns[sum.TopicID],
	}, nil
}

func (f *fakeTopicsClient) GetTopicTurn(_ context.Context, params gatewayplugin.GetTopicTurnParams) (gatewayplugin.GetTopicTurnResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return gatewayplugin.GetTopicTurnResult{Turn: f.latestTurns[params.TopicID]}, nil
}

func (f *fakeTopicsClient) ListTopics(_ context.Context, _ gatewayplugin.ListTopicsParams) (gatewayplugin.ListTopicsResult, error) {
	return gatewayplugin.ListTopicsResult{}, nil
}

func (f *fakeTopicsClient) SetTopicTools(_ context.Context, params gatewayplugin.SetTopicToolsParams) (gatewayplugin.SetTopicToolsResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.revokeCalls = append(f.revokeCalls, params)
	if sum, ok := f.topicsByID[params.TopicID]; ok {
		sum.Tools = append([]string(nil), params.Tools...)
		f.topicsByID[params.TopicID] = sum
	}
	return gatewayplugin.SetTopicToolsResult{TopicID: params.TopicID, Tools: params.Tools}, nil
}

func (f *fakeTopicsClient) CloseTopic(_ context.Context, _ gatewayplugin.CloseTopicParams) (gatewayplugin.CloseTopicResult, error) {
	return gatewayplugin.CloseTopicResult{Closed: true}, nil
}

func (f *fakeTopicsClient) ControlTopic(_ context.Context, _ gatewayplugin.ControlTopicParams) (gatewayplugin.ControlTopicResult, error) {
	return gatewayplugin.ControlTopicResult{}, nil
}

func (f *fakeTopicsClient) ResetTopicSession(_ context.Context, _ gatewayplugin.ResetTopicSessionParams) (gatewayplugin.ResetTopicSessionResult, error) {
	return gatewayplugin.ResetTopicSessionResult{}, nil
}

type fakeWorkspaceClient struct {
	mu    sync.Mutex
	files map[string]string // relPath -> content
}

func newFakeWorkspaceClient() *fakeWorkspaceClient {
	return &fakeWorkspaceClient{files: make(map[string]string)}
}

func (f *fakeWorkspaceClient) Open(_ context.Context, params gatewayplugin.WorkspaceOpenParams) (gatewayplugin.WorkspaceOpenResult, error) {
	return gatewayplugin.WorkspaceOpenResult{
		WorkspaceRef: "ws-1",
		Host:         params.Host,
		Root:         params.Root,
	}, nil
}

func (f *fakeWorkspaceClient) Close(_ context.Context, _ gatewayplugin.WorkspaceCloseParams) (gatewayplugin.WorkspaceCloseResult, error) {
	return gatewayplugin.WorkspaceCloseResult{Closed: true}, nil
}

func (f *fakeWorkspaceClient) Stat(_ context.Context, params gatewayplugin.WorkspaceStatParams) (gatewayplugin.WorkspaceStatResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	content, ok := f.files[params.Path]
	if !ok {
		return gatewayplugin.WorkspaceStatResult{Exists: false}, nil
	}
	sum := sha256.Sum256([]byte(content))
	sz := int64(len(content))
	isDir := false
	mtime := float64(1700000000000)
	return gatewayplugin.WorkspaceStatResult{
		Exists:  true,
		Dir:     &isDir,
		Size:    &sz,
		MtimeMs: &mtime,
		SHA256:  hex.EncodeToString(sum[:]),
	}, nil
}

func (f *fakeWorkspaceClient) ListDir(_ context.Context, _ gatewayplugin.WorkspaceListDirParams) (gatewayplugin.WorkspaceListDirResult, error) {
	return gatewayplugin.WorkspaceListDirResult{}, nil
}

func (f *fakeWorkspaceClient) ReadFile(_ context.Context, _ gatewayplugin.WorkspaceReadFileParams) (gatewayplugin.WorkspaceReadFileResult, error) {
	return gatewayplugin.WorkspaceReadFileResult{}, nil
}

func (f *fakeWorkspaceClient) Git(_ context.Context, _ gatewayplugin.WorkspaceGitParams) (gatewayplugin.WorkspaceGitResult, error) {
	return gatewayplugin.WorkspaceGitResult{}, nil
}

func setupTestEnv(t *testing.T) (*store.Store, *fakeTopicsClient, *fakeWorkspaceClient, *artifacts.Manager, *Manager, *[]VerificationCompletedEvent) {
	t.Helper()
	ctx := context.Background()
	now := time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC)
	st, err := store.Open(ctx, t.TempDir(), store.Options{Now: func() time.Time { return now }})
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	_, err = st.CreateIteration(ctx, domain.Iteration{
		ID:               "iter-1",
		Title:            "Overnight Iteration",
		Direction:        "Ship reliable verification",
		Status:           domain.IterationRunning,
		MaxConcurrency:   2,
		VerificationMode: domain.VerifyAll,
	}, "evt-init", "human:alice")
	if err != nil {
		t.Fatalf("create iteration: %v", err)
	}

	if err := st.SaveRoleCandidates(ctx, "iter-1", []domain.RoleCandidate{
		{Role: domain.RoleWorker, Ordinal: 0, AgentID: "worker-a"},
		{Role: domain.RoleReviewer, Ordinal: 0, AgentID: "reviewer-a", Model: "claude-sonnet"},
		{Role: domain.RoleReviewer, Ordinal: 1, AgentID: "reviewer-b"},
	}); err != nil {
		t.Fatalf("save roles: %v", err)
	}

	_, _, err = st.CreateTask(ctx, domain.Task{
		IterationID:        "iter-1",
		ID:                 "T1",
		Title:              "Implement feature X",
		Description:        "Write output.txt with valid JSON report.",
		AcceptanceCriteria: "output.txt exists and passes schema check.",
		Kind:               domain.TaskKindComplete,
		Source:             domain.SourceManual,
		Status:             domain.TaskRunning,
	}, "evt-t1", "human:alice")
	if err != nil {
		t.Fatalf("create task T1: %v", err)
	}

	// Simulate completed worker attempt #1 with self-praising summary that MUST NOT leak to reviewer.
	_, _, err = st.CreateAttempt(ctx, domain.TaskAttempt{
		IterationID: "iter-1",
		TaskID:      "T1",
		Role:        domain.RoleWorker,
		AgentID:     "worker-a",
		SessionID:   "worker-topic-999",
		OperationID: "op-work-1",
	}, "evt-a1-start", "system")
	if err != nil {
		t.Fatalf("create attempt: %v", err)
	}
	_, err = st.UpdateAttemptStatus(ctx, "iter-1", "T1", 1, 1, domain.AttemptSucceeded,
		"WORKER_SECRET_SELF_PRAISE: everything is 100% bug free", "", "evt-a1-done", "agent:worker-a")
	if err != nil {
		t.Fatalf("update attempt: %v", err)
	}

	topics := newFakeTopicsClient()
	ws := newFakeWorkspaceClient()
	artMgr := artifacts.NewManager(st, ws)

	var completed []VerificationCompletedEvent
	mgr := NewManager(Dependencies{
		Store:     st,
		Topics:    topics,
		Artifacts: artMgr,
		OnCompleted: func(_ context.Context, ev VerificationCompletedEvent) {
			completed = append(completed, ev)
		},
	})
	return st, topics, ws, artMgr, mgr, &completed
}

func TestI23_VerificationPoliciesAndPrecedence(t *testing.T) {
	ctx := context.Background()
	st, topics, _, _, mgr, completed := setupTestEnv(t)

	// 1. Non-human cannot change policy or set human override.
	if _, err := mgr.SetPolicy(ctx, store.VerificationPolicy{IterationID: "iter-1", Mode: domain.VerifyNone}, "agent:manager", ""); !errors.Is(err, ErrHumanActorRequired) {
		t.Fatalf("expected ErrHumanActorRequired for agent policy change, got %v", err)
	}
	if _, err := mgr.SetHumanTaskOverride(ctx, "iter-1", "T1", store.TaskVerifyWaive, "skip", "manager:m1", ""); !errors.Is(err, ErrHumanActorRequired) {
		t.Fatalf("expected ErrHumanActorRequired for manager setting human override, got %v", err)
	}

	// 2. Default mode is "all" -> requires verification, manager cannot decide.
	eval, err := mgr.EvaluateTaskPolicy(ctx, "iter-1", "T1")
	if err != nil || eval.Action != ActionRequire || eval.DecisionSource != "iteration_mode_all" {
		t.Fatalf("default eval = %+v, err=%v; want require/iteration_mode_all", eval, err)
	}
	if _, err := mgr.SetManagerTaskDecision(ctx, "iter-1", "T1", store.TaskVerifyWaive, "looks easy", "manager:m1", ""); !errors.Is(err, ErrManagerDecisionNotAllowed) {
		t.Fatalf("expected ErrManagerDecisionNotAllowed in mode=all, got %v", err)
	}

	// 3. Mode "none" -> waived (explicitly separated from passed, zero reviewer sessions opened, task moves to pending_accept).
	if _, err := mgr.SetPolicy(ctx, store.VerificationPolicy{
		IterationID: "iter-1",
		Mode:        domain.VerifyNone,
	}, "human:alice", ""); err != nil {
		t.Fatalf("set policy none: %v", err)
	}
	startRes, err := mgr.StartVerification(ctx, StartVerificationRequest{
		IterationID: "iter-1",
		TaskID:      "T1",
		AttemptNo:   1,
	})
	if err != nil {
		t.Fatalf("start verification (none): %v", err)
	}
	if !startRes.Waived || startRes.Run == nil || startRes.Run.Outcome != store.VerificationWaived {
		t.Fatalf("expected waived outcome, got %+v", startRes)
	}
	if len(topics.openCalls) != 0 {
		t.Fatalf("expected 0 reviewer sessions opened for waived task, got %d", len(topics.openCalls))
	}
	task, _ := st.GetTask(ctx, "iter-1", "T1")
	if task.Status != domain.TaskPendingAccept {
		t.Fatalf("waived task status = %s, want pending_accept (waiver must not bypass acceptance)", task.Status)
	}
	if len(*completed) != 1 || (*completed)[0].Outcome != store.VerificationWaived {
		t.Fatalf("completed events = %+v, want 1 waived event", *completed)
	}

	// Freshness distinguishes waived from passed!
	fresh, err := mgr.CheckVerdictFreshness(ctx, "iter-1", "T1")
	if err != nil || !fresh.Valid || !fresh.Waived || fresh.Passed {
		t.Fatalf("freshness for waived = %+v, err=%v; want valid=true waived=true passed=false", fresh, err)
	}

	// 4. Mode "on_demand" with allowManagerDecide=false (human-designated).
	if _, err := mgr.SetPolicy(ctx, store.VerificationPolicy{
		IterationID:        "iter-1",
		Mode:               domain.VerifyOnDemand,
		AllowManagerDecide: false,
	}, "human:alice", ""); err != nil {
		t.Fatalf("set policy on_demand human-only: %v", err)
	}
	eval, _ = mgr.EvaluateTaskPolicy(ctx, "iter-1", "T1")
	if eval.Action != ActionWaive || eval.DecisionSource != "on_demand_not_selected" {
		t.Fatalf("unmarked on_demand human-only eval = %+v, want waive/on_demand_not_selected", eval)
	}
	if _, err := mgr.SetManagerTaskDecision(ctx, "iter-1", "T1", store.TaskVerifyRequire, "try", "manager:m1", ""); !errors.Is(err, ErrManagerDecisionNotAllowed) {
		t.Fatalf("expected ErrManagerDecisionNotAllowed when allowManagerDecide=false, got %v", err)
	}

	// 5. Mode "on_demand" with allowManagerDecide=true.
	if _, err := mgr.SetPolicy(ctx, store.VerificationPolicy{
		IterationID:        "iter-1",
		Mode:               domain.VerifyOnDemand,
		AllowManagerDecide: true,
	}, "human:alice", ""); err != nil {
		t.Fatalf("set policy on_demand manager-allowed: %v", err)
	}
	pendingRes, err := mgr.StartVerification(ctx, StartVerificationRequest{IterationID: "iter-1", TaskID: "T1", AttemptNo: 1})
	if err != nil || !pendingRes.PendingManager || pendingRes.Run != nil {
		t.Fatalf("expected pending manager decision, got %+v err=%v", pendingRes, err)
	}

	// Manager suggests waive -> effective is waive.
	mgrOv, err := mgr.SetManagerTaskDecision(ctx, "iter-1", "T1", store.TaskVerifyWaive, "low risk docs", "manager:m1", "")
	if err != nil || mgrOv.Evaluation.Action != ActionWaive || mgrOv.Evaluation.DecisionSource != "manager_task_decision" {
		t.Fatalf("manager waive eval = %+v err=%v", mgrOv, err)
	}

	// Human overrides to require -> human ALWAYS beats manager!
	humOv, err := mgr.SetHumanTaskOverride(ctx, "iter-1", "T1", store.TaskVerifyRequire, "security critical", "human:alice", "")
	if err != nil || humOv.Evaluation.Action != ActionRequire || humOv.Evaluation.DecisionSource != "human_task_override" || !humOv.Evaluation.HumanOverrodeManager {
		t.Fatalf("human require over manager waive = %+v err=%v", humOv, err)
	}

	// Manager subsequently tries to waive again -> human override STILL wins!
	mgrOv2, err := mgr.SetManagerTaskDecision(ctx, "iter-1", "T1", store.TaskVerifyWaive, "still think waive", "manager:m1", "")
	if err != nil || mgrOv2.Evaluation.Action != ActionRequire || mgrOv2.Evaluation.DecisionSource != "human_task_override" || !mgrOv2.Evaluation.HumanOverrodeManager {
		t.Fatalf("human override must remain dominant after later manager decision: %+v err=%v", mgrOv2, err)
	}
}

func TestI24_CleanSessionAndEvidenceValidation(t *testing.T) {
	ctx := context.Background()
	st, topics, ws, artMgr, mgr, completed := setupTestEnv(t)

	ws.files["output.txt"] = `{"ok":true}`
	art, err := artMgr.Register(ctx, artifacts.RegisterInput{
		IterationID:   "iter-1",
		TaskID:        "T1",
		AttemptNo:     1,
		Kind:          store.ArtifactKindFile,
		Title:         "Report output",
		Host:          "local",
		WorkspaceRoot: "/repo",
		RelPath:       "output.txt",
	})
	if err != nil {
		t.Fatalf("register artifact: %v", err)
	}

	if _, err := mgr.SetPolicy(ctx, store.VerificationPolicy{
		IterationID:         "iter-1",
		Mode:                domain.VerifyAll,
		UnifiedRequirements: "All outputs must be valid JSON and verified by command.",
	}, "human:alice", ""); err != nil {
		t.Fatalf("set policy: %v", err)
	}

	if err := st.SetTaskHumanHint(ctx, "iter-1", "T1", "twenty words, not ten"); err != nil {
		t.Fatal(err)
	}

	startRes, err := mgr.StartVerification(ctx, StartVerificationRequest{
		IterationID:    "iter-1",
		TaskID:         "T1",
		AttemptNo:      1,
		ApprovedAgents: []string{"worker-a", "reviewer-a"},
		Host:           "local",
		Cwd:            "/repo/.worktrees/iter-1-T1-a1",
		GrantID:        "grant-startup-1",
		OperationID:    "op-verify-1",
	})
	if err != nil {
		t.Fatalf("start verification: %v", err)
	}
	if startRes.Run == nil || startRes.Run.Outcome != store.VerificationRunning || startRes.Run.TopicID == "" {
		t.Fatalf("unexpected startRes: %+v", startRes)
	}
	if len(topics.openCalls) != 1 {
		t.Fatalf("openCalls = %d, want 1", len(topics.openCalls))
	}

	openCall := topics.openCalls[0]
	// Covered by startup scope grant (no card needed).
	if openCall.GrantID != "grant-startup-1" || openCall.Purpose != DefaultVerificationPurpose || openCall.AgentID != "reviewer-a" {
		t.Fatalf("openCall grant/purpose/agent = (%q, %q, %q), want (grant-startup-1, review, reviewer-a)",
			openCall.GrantID, openCall.Purpose, openCall.AgentID)
	}
	if len(openCall.Tools) != 1 || openCall.Tools[0] != SubmitVerificationToolName {
		t.Fatalf("bound tools = %v, want [%s]", openCall.Tools, SubmitVerificationToolName)
	}
	// Clean session isolation: prompt has requirements/criteria/artifacts, NEVER worker summary or worker topic!
	for _, mustHave := range []string{
		"All outputs must be valid JSON",
		"Write output.txt with valid JSON report.",
		"output.txt exists and passes schema check.",
		"twenty words, not ten", // judged by what the person said last
		art.RefID,
		"output.txt",
		ExposedSubmitVerificationToolName,
	} {
		if !strings.Contains(openCall.Prompt, mustHave) {
			t.Fatalf("reviewer prompt missing %q:\n%s", mustHave, openCall.Prompt)
		}
	}
	for _, mustNotHave := range []string{"WORKER_SECRET_SELF_PRAISE", "worker-topic-999"} {
		if strings.Contains(openCall.Prompt, mustNotHave) {
			t.Fatalf("reviewer prompt leaked worker data %q!", mustNotHave)
		}
	}

	// Idempotent replay with same OperationID -> 0 extra OpenWorkSession calls!
	replayRes, err := mgr.StartVerification(ctx, StartVerificationRequest{
		IterationID:    "iter-1",
		TaskID:         "T1",
		AttemptNo:      1,
		ApprovedAgents: []string{"worker-a", "reviewer-a"},
		GrantID:        "grant-startup-1",
		OperationID:    "op-verify-1",
	})
	if err != nil || !replayRes.Replayed || len(topics.openCalls) != 1 {
		t.Fatalf("idempotent replay failed: res=%+v err=%v openCalls=%d", replayRes, err, len(topics.openCalls))
	}

	revCtx := gatewayplugin.SessionActionContext{
		Conversation: startRes.Run.TopicID,
		Agent:        "reviewer-a",
		Session:      "acp-rev-1",
		Turn:         1,
	}

	// Failure 1: Wrong agent rejected.
	if _, err := mgr.HandleSubmitVerdict(ctx, json.RawMessage(`{"verdict":"pass","summary":"ok"}`), gatewayplugin.SessionActionContext{
		Conversation: startRes.Run.TopicID,
		Agent:        "worker-a",
	}); !errors.Is(err, ErrAgentMismatch) {
		t.Fatalf("expected ErrAgentMismatch, got %v", err)
	}

	// Failure 2: Pass without evidence rejected (tools NOT revoked).
	if _, err := mgr.HandleSubmitVerdict(ctx, json.RawMessage(`{"verdict":"pass","summary":"looks good to me"}`), revCtx); !errors.Is(err, ErrMissingEvidence) {
		t.Fatalf("expected ErrMissingEvidence, got %v", err)
	}
	if len(topics.revokeCalls) != 0 {
		t.Fatalf("tools should not be revoked after rejected evidence submission")
	}

	// Failure 3: Pass with non-zero test_result exitCode rejected.
	if _, err := mgr.HandleSubmitVerdict(ctx, json.RawMessage(`{
		"verdict":"pass",
		"summary":"tests ran",
		"evidence":[{"kind":"test_result","command":"go test ./...","exitCode":1,"summary":"1 failed"}]
	}`), revCtx); !errors.Is(err, ErrInvalidEvidence) {
		t.Fatalf("expected ErrInvalidEvidence for non-zero exitCode, got %v", err)
	}

	// Failure 4: Pass referencing unknown artifactRef rejected.
	if _, err := mgr.HandleSubmitVerdict(ctx, json.RawMessage(`{
		"verdict":"pass",
		"summary":"checked",
		"evidence":[{"kind":"artifact_check","artifactRef":"art_unknown","summary":"checked"}]
	}`), revCtx); !errors.Is(err, ErrInvalidEvidence) {
		t.Fatalf("expected ErrInvalidEvidence for unknown artifactRef, got %v", err)
	}

	// Failure 5: Pass referencing mismatched artifact digest rejected as stale.
	if _, err := mgr.HandleSubmitVerdict(ctx, json.RawMessage(fmt.Sprintf(`{
		"verdict":"pass",
		"summary":"checked",
		"evidence":[{"kind":"artifact_check","artifactRef":%q,"artifactDigest":"deadbeef","summary":"checked"}]
	}`, art.RefID)), revCtx); !errors.Is(err, ErrStaleVerification) {
		t.Fatalf("expected ErrStaleVerification for wrong artifactDigest, got %v", err)
	}

	// Success: Pass with verifiable command + artifact_check evidence + human accept request.
	evPayload, _ := json.Marshal([]EvidenceItem{
		{Kind: "command", Command: "jq . output.txt", ExitCode: intPtr(0), Summary: "valid JSON output"},
		{Kind: "artifact_check", ArtifactRef: art.RefID, ArtifactDigest: art.Digest, Summary: "matches registered digest"},
	})
	verdictPayload, _ := json.Marshal(map[string]any{
		"verdict":            "pass",
		"summary":            "Verified JSON format and artifact integrity.",
		"evidenceJson":       string(evPayload),
		"requestHumanAccept": true,
		"humanAcceptReason":  "touches billing schema",
	})
	resp, err := mgr.HandleSubmitVerdict(ctx, verdictPayload, revCtx)
	if err != nil {
		t.Fatalf("submit valid pass verdict: %v", err)
	}
	if !resp.Accepted || resp.Deduplicated || resp.Outcome != store.VerificationPassed || !resp.RequestHumanAccept {
		t.Fatalf("unexpected verdict resp: %+v", resp)
	}
	if len(topics.revokeCalls) != 1 || len(topics.revokeCalls[0].Tools) != 0 {
		t.Fatalf("expected immediate bound tool revocation, got %+v", topics.revokeCalls)
	}
	if len(*completed) != 1 || (*completed)[0].Outcome != store.VerificationPassed || !(*completed)[0].RequestHumanAccept {
		t.Fatalf("completed events = %+v", *completed)
	}
	task, _ := st.GetTask(ctx, "iter-1", "T1")
	if task.Status != domain.TaskPendingAccept {
		t.Fatalf("task status = %s, want pending_accept", task.Status)
	}

	// Duplicate submission -> deduplicated, no extra OnCompleted callback!
	dupResp, err := mgr.HandleSubmitVerdict(ctx, verdictPayload, revCtx)
	if err != nil || !dupResp.Deduplicated || len(*completed) != 1 {
		t.Fatalf("duplicate verdict failed: resp=%+v err=%v completed=%d", dupResp, err, len(*completed))
	}
}

func TestI24_ArtifactChangeInvalidatesVerdict(t *testing.T) {
	ctx := context.Background()
	st, _, ws, artMgr, mgr, _ := setupTestEnv(t)

	ws.files["output.txt"] = `{"v":1}`
	art, err := artMgr.Register(ctx, artifacts.RegisterInput{
		IterationID:   "iter-1",
		TaskID:        "T1",
		AttemptNo:     1,
		Kind:          store.ArtifactKindFile,
		Host:          "local",
		WorkspaceRoot: "/repo",
		RelPath:       "output.txt",
	})
	if err != nil {
		t.Fatalf("register artifact: %v", err)
	}

	// Start verification #1 and pass it.
	start1, err := mgr.StartVerification(ctx, StartVerificationRequest{
		IterationID: "iter-1",
		TaskID:      "T1",
		AttemptNo:   1,
		GrantID:     "grant-1",
		OperationID: "op-v1",
	})
	if err != nil {
		t.Fatalf("start v1: %v", err)
	}
	passJSON, _ := json.Marshal(map[string]any{
		"verdict": "pass",
		"summary": "v1 verified",
		"evidence": []EvidenceItem{
			{Kind: "artifact_check", ArtifactRef: art.RefID, ArtifactDigest: art.Digest, Summary: "verified v1"},
		},
	})
	if _, err := mgr.HandleSubmitVerdict(ctx, passJSON, gatewayplugin.SessionActionContext{
		Conversation: start1.Run.TopicID,
		Agent:        "reviewer-a",
	}); err != nil {
		t.Fatalf("submit v1 pass: %v", err)
	}

	// Fresh right after passing.
	f1, err := mgr.CheckVerdictFreshness(ctx, "iter-1", "T1")
	if err != nil || !f1.Valid || !f1.Passed || f1.Stale {
		t.Fatalf("expected fresh pass, got %+v err=%v", f1, err)
	}

	// Now mutate the file on disk -> old verdict MUST become stale/invalidated!
	ws.files["output.txt"] = `{"v":2,"tampered":true}`
	f2, err := mgr.CheckVerdictFreshness(ctx, "iter-1", "T1")
	if err != nil {
		t.Fatalf("check freshness after mutation: %v", err)
	}
	if f2.Valid || !f2.Stale || f2.Outcome != store.VerificationInvalidated {
		t.Fatalf("expected stale invalidated verdict after file mutation, got %+v", f2)
	}
	task, _ := st.GetTask(ctx, "iter-1", "T1")
	if task.Status != domain.TaskVerifying || !task.NeedsRecheck {
		t.Fatalf("expected task pulled back to verifying with needsRecheck=true, got status=%s needsRecheck=%v", task.Status, task.NeedsRecheck)
	}

	// Case B: Mutate artifact DURING an active verification session -> pass verdict must be rejected as stale!
	ws.files["output2.txt"] = `{"v":1}`
	art2, err := artMgr.Register(ctx, artifacts.RegisterInput{
		IterationID:   "iter-1",
		TaskID:        "T1",
		AttemptNo:     2,
		Kind:          store.ArtifactKindFile,
		Host:          "local",
		WorkspaceRoot: "/repo",
		RelPath:       "output2.txt",
	})
	if err != nil {
		t.Fatalf("register art2: %v", err)
	}
	start2, err := mgr.StartVerification(ctx, StartVerificationRequest{
		IterationID: "iter-1",
		TaskID:      "T1",
		AttemptNo:   2,
		GrantID:     "grant-1",
		OperationID: "op-v2",
	})
	if err != nil {
		t.Fatalf("start v2: %v", err)
	}
	// Mutate output2.txt BEFORE reviewer submits pass!
	ws.files["output2.txt"] = `{"v":2}`
	pass2JSON, _ := json.Marshal(map[string]any{
		"verdict": "pass",
		"summary": "v2 verified",
		"evidence": []EvidenceItem{
			{Kind: "artifact_check", ArtifactRef: art2.RefID, ArtifactDigest: art2.Digest, Summary: "checked"},
		},
	})
	if _, err := mgr.HandleSubmitVerdict(ctx, pass2JSON, gatewayplugin.SessionActionContext{
		Conversation: start2.Run.TopicID,
		Agent:        "reviewer-a",
	}); !errors.Is(err, ErrStaleVerification) {
		t.Fatalf("expected ErrStaleVerification when artifact mutated mid-review, got %v", err)
	}
	run2, _ := mgr.GetRun(ctx, "iter-1", "T1", start2.Run.VerificationNo)
	if run2.Outcome != store.VerificationInvalidated {
		t.Fatalf("run2 outcome = %s, want invalidated", run2.Outcome)
	}
}

func TestI24_RejectVerdictRemindersControlAndReconcile(t *testing.T) {
	ctx := context.Background()
	st, topics, _, _, mgr, completed := setupTestEnv(t)

	// 1. Reject verdict (leaves clean findings for I30 rework).
	start1, err := mgr.StartVerification(ctx, StartVerificationRequest{
		IterationID: "iter-1",
		TaskID:      "T1",
		AttemptNo:   1,
		GrantID:     "grant-1",
		OperationID: "op-rej-1",
	})
	if err != nil {
		t.Fatalf("start reject test: %v", err)
	}
	rejResp, err := mgr.HandleSubmitVerdict(ctx, json.RawMessage(`{
		"verdict":"reject",
		"summary":"Missing error handling on nil input",
		"findingsJson":"[\"nil pointer deref in parser.go:42\"]"
	}`), gatewayplugin.SessionActionContext{
		Conversation: start1.Run.TopicID,
		Agent:        "reviewer-a",
	})
	if err != nil || rejResp.Outcome != store.VerificationRejected {
		t.Fatalf("reject verdict = %+v err=%v", rejResp, err)
	}
	task, _ := st.GetTask(ctx, "iter-1", "T1")
	if task.Status != domain.TaskFailed || task.WaitReason != "verification_rejected" {
		t.Fatalf("rejected task status=%s waitReason=%s", task.Status, task.WaitReason)
	}
	if len(*completed) != 1 || len((*completed)[0].Findings) != 1 {
		t.Fatalf("expected 1 completed reject event with 1 finding, got %+v", *completed)
	}

	// 2. Missing verdict reminder + deduplication + exhaustion.
	maxRem := 1
	start2, err := mgr.StartVerification(ctx, StartVerificationRequest{
		IterationID:  "iter-1",
		TaskID:       "T1",
		AttemptNo:    1,
		GrantID:      "grant-1",
		OperationID:  "op-rem-1",
		MaxReminders: &maxRem,
	})
	if err != nil {
		t.Fatalf("start reminder test: %v", err)
	}
	turnDone1, _ := json.Marshal(gatewayplugin.TopicTurnRecord{
		TurnID:  "turn-done-1",
		TopicID: start2.Run.TopicID,
		Status:  gatewayplugin.TopicTurnStatusDone,
	})
	topics.latestTurns[start2.Run.TopicID] = &gatewayplugin.TopicTurnRecord{TurnID: "turn-done-1", Status: gatewayplugin.TopicTurnStatusDone}
	ev1 := gatewayplugin.PluginEvent{
		Source: gatewayplugin.EventSourceGatewayTopics,
		Type:   gatewayplugin.EventTopicTurnEnded,
		Object: start2.Run.TopicID,
		Data:   turnDone1,
	}
	if err := mgr.HandleTopicEvent(ctx, ev1); err != nil {
		t.Fatalf("handle turn ended 1: %v", err)
	}
	// Duplicate event for same turnId must NOT send a second reminder!
	if err := mgr.HandleTopicEvent(ctx, ev1); err != nil {
		t.Fatalf("handle duplicate turn ended 1: %v", err)
	}
	if len(topics.sendCalls) != 1 {
		t.Fatalf("sendCalls = %d, want 1 (deduplicated per turnId)", len(topics.sendCalls))
	}

	// Second ended turn exhausts maxReminders=1 -> fails verification cleanly.
	turnDone2, _ := json.Marshal(gatewayplugin.TopicTurnRecord{
		TurnID:  "turn-done-2",
		TopicID: start2.Run.TopicID,
		Status:  gatewayplugin.TopicTurnStatusDone,
	})
	topics.latestTurns[start2.Run.TopicID] = &gatewayplugin.TopicTurnRecord{TurnID: "turn-done-2", Status: gatewayplugin.TopicTurnStatusDone}
	if err := mgr.HandleTopicEvent(ctx, gatewayplugin.PluginEvent{
		Source: gatewayplugin.EventSourceGatewayTopics,
		Type:   gatewayplugin.EventTopicTurnEnded,
		Object: start2.Run.TopicID,
		Data:   turnDone2,
	}); err != nil {
		t.Fatalf("handle turn ended 2: %v", err)
	}
	run2, _ := mgr.GetRun(ctx, "iter-1", "T1", start2.Run.VerificationNo)
	if run2.Outcome != store.VerificationFailed || run2.OutcomeReason != "missing_verdict_exhausted" {
		t.Fatalf("run2 = (%s, %s), want (failed, missing_verdict_exhausted)", run2.Outcome, run2.OutcomeReason)
	}

	// 3. Restart Reconcile respects paused topic and does not re-open.
	start3, err := mgr.StartVerification(ctx, StartVerificationRequest{
		IterationID: "iter-1",
		TaskID:      "T1",
		AttemptNo:   1,
		GrantID:     "grant-1",
		OperationID: "op-rec-1",
	})
	if err != nil {
		t.Fatalf("start reconcile test: %v", err)
	}
	openBefore := len(topics.openCalls)
	sum := topics.topicsByID[start3.Run.TopicID]
	sum.ControlStatus = gatewayplugin.TopicControlStatusPaused
	sum.Busy = false
	topics.topicsByID[start3.Run.TopicID] = sum

	rep, err := mgr.Reconcile(ctx)
	if err != nil {
		t.Fatalf("reconcile: %v", err)
	}
	if rep.Checked != 1 || rep.PausedOrTakenOver != 1 || len(topics.openCalls) != openBefore {
		t.Fatalf("reconcile report = %+v, openCalls=%d (before=%d)", rep, len(topics.openCalls), openBefore)
	}
}

func TestReconcileGatewayRestartLostTurnAndInterruptedOpen(t *testing.T) {
	ctx := context.Background()
	st, topics, _, _, mgr, _ := setupTestEnv(t)

	// Case 1: an opening of before session_openings, of which nobody knows what it was for -> fails instead of hanging.
	if _, _, err := st.CreateVerificationRun(ctx, store.VerificationRun{
		IterationID:     "iter-1",
		TaskID:          "T1",
		AttemptNo:       1,
		VerificationNo:  1,
		PolicyMode:      domain.VerifyAll,
		DecisionSource:  "policy",
		TopicKey:        "iter:verify:missing-open",
		OpenOperationID: "op-missing-open",
		Outcome:         store.VerificationOpening,
		MaxReminders:    2,
	}, "evt-v1", "system"); err != nil {
		t.Fatalf("CreateVerificationRun: %v", err)
	}

	rep1, err := mgr.Reconcile(ctx)
	if err != nil {
		t.Fatalf("Reconcile open_interrupted: %v", err)
	}
	if rep1.Finished != 1 {
		t.Fatalf("expected interrupted open finished, got %+v", rep1)
	}
	r1, err := mgr.GetRun(ctx, "iter-1", "T1", 1)
	if err != nil || r1.Outcome != store.VerificationFailed || !strings.HasPrefix(r1.OutcomeReason, "open_failed") {
		t.Fatalf("expected failed/open_failed, got (%s, %s) err=%v", r1.Outcome, r1.OutcomeReason, err)
	}

	// Case 2: gateway SIGKILL cleared in-memory turn while topic is idle -> reminds reviewer instead of hanging.
	start2, err := mgr.StartVerification(ctx, StartVerificationRequest{
		IterationID: "iter-1",
		TaskID:      "T1",
		AttemptNo:   1,
		GrantID:     "grant-1",
		OperationID: "op-vr-gwkill",
	})
	if err != nil {
		t.Fatalf("StartVerification: %v", err)
	}
	topics.mu.Lock()
	sum := topics.topicsByID[start2.Run.TopicID]
	sum.Busy = false
	sum.ControlStatus = gatewayplugin.TopicControlStatusActive
	topics.topicsByID[start2.Run.TopicID] = sum
	delete(topics.latestTurns, start2.Run.TopicID)
	topics.mu.Unlock()

	rep2, err := mgr.Reconcile(ctx)
	if err != nil {
		t.Fatalf("Reconcile lost turn: %v", err)
	}
	if rep2.Reminded != 1 || rep2.StillRunning != 0 {
		t.Fatalf("expected 1 reminder when gateway restart lost turn, got %+v", rep2)
	}
	// ... with the whole brief in it, and not counted against the reviewer.
	if last := topics.sendCalls[len(topics.sendCalls)-1]; !strings.Contains(last.Text, "# Independent Verification Brief") {
		t.Fatalf("sent without the brief: %s", last.Text)
	}
	if run, _ := mgr.GetRun(ctx, "iter-1", "T1", start2.Run.VerificationNo); run.ReminderCount != 0 || run.LastTurnID == start2.Run.LastTurnID {
		t.Fatalf("after sending the brief again: %+v", run)
	}

	// Case 3: the gateway goes away while the session opens -> the run stays open, and Reconcile opens the session.
	topics.openFailErr = gatewayplugin.NewRPCError(gatewayplugin.ErrCodeConnectionClosed, "Connection closed", nil)
	start3, err := mgr.StartVerification(ctx, StartVerificationRequest{IterationID: "iter-1", TaskID: "T1", AttemptNo: 1, GrantID: "grant-1", OperationID: "op-cut"})
	if err != nil || start3.Run.Outcome != store.VerificationOpening {
		t.Fatalf("cut off while opening: %+v %v", start3, err)
	}
	topics.openFailErr = nil
	if rep3, err := mgr.Reconcile(ctx); err != nil || rep3.Reattached != 1 {
		t.Fatalf("Reconcile after the gateway is back: %+v %v", rep3, err)
	}
	if run, _ := mgr.GetRun(ctx, "iter-1", "T1", start3.Run.VerificationNo); run.Outcome != store.VerificationRunning || run.TopicID == "" {
		t.Fatalf("the interrupted review: %+v", run)
	}
}

func TestCheckVerdictFreshnessSkipsInvalidationWhenAlreadyLanded(t *testing.T) {
	ctx := context.Background()
	st, _, _, _, mgr, _ := setupTestEnv(t)
	defer st.Close()

	if _, _, err := st.CreateVerificationRun(ctx, store.VerificationRun{
		IterationID:          "iter-1",
		TaskID:               "T1",
		AttemptNo:            1,
		VerificationNo:       1,
		PolicyMode:           domain.VerifyAll,
		DecisionSource:       "policy",
		TopicKey:             "iter:verify:landed",
		OpenOperationID:      "op-landed-v1",
		Outcome:              store.VerificationPassed,
		ArtifactManifestHash: "hash-v1",
		ArtifactSnapshotJSON: `[{"id":"art-1","kind":"file","relPath":"a.txt","digest":"sha256:abc","sizeBytes":10}]`,
	}, "evt-vl1", "system"); err != nil {
		t.Fatalf("CreateVerificationRun: %v", err)
	}
	if _, err := st.CreateLandingRun(ctx, store.LandingRun{
		ID:           "land-1",
		IterationID:  "iter-1",
		TaskID:       "T1",
		AttemptNo:    1,
		State:        store.LandingStateLanded,
		TargetRef:    "main",
		LandedCommit: "deadbeef",
	}); err != nil {
		t.Fatalf("CreateLandingRun: %v", err)
	}
	// Without a landing_runs row, CheckVerdictFreshness runs freshness checks;
	// with a landed row it skips invalidation even though the worktree is gone.
	res, err := mgr.CheckVerdictFreshness(ctx, "iter-1", "T1")
	if err != nil {
		t.Fatalf("CheckVerdictFreshness: %v", err)
	}
	if !res.Valid || !res.Passed || res.Stale {
		t.Fatalf("expected valid passed verdict for already-landed attempt, got %+v", res)
	}
}

func intPtr(v int) *int { return &v }
