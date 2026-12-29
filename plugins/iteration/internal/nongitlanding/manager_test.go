package nongitlanding

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/acceptance"
	"github.com/noir017/fleetherd/plugins/iteration/internal/artifacts"
	"github.com/noir017/fleetherd/plugins/iteration/internal/dag"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/handoff"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspaceclient"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspacemode"
)

type localFileOps struct {
	mu      sync.Mutex
	nextRef int
	refs    map[string]string
}

func newLocalFileOps() *localFileOps {
	return &localFileOps{refs: make(map[string]string)}
}

func (c *localFileOps) Open(_ context.Context, params gatewayplugin.WorkspaceOpenParams) (gatewayplugin.WorkspaceOpenResult, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.nextRef++
	ref := fmt.Sprintf("wsref-%d", c.nextRef)
	abs, err := filepath.Abs(params.Root)
	if err != nil {
		return gatewayplugin.WorkspaceOpenResult{}, err
	}
	c.refs[ref] = abs
	host := params.Host
	if host == "" {
		host = "local"
	}
	return gatewayplugin.WorkspaceOpenResult{WorkspaceRef: ref, Host: host, Root: abs}, nil
}

func (c *localFileOps) Close(_ context.Context, params gatewayplugin.WorkspaceCloseParams) (gatewayplugin.WorkspaceCloseResult, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.refs, params.WorkspaceRef)
	return gatewayplugin.WorkspaceCloseResult{Closed: true}, nil
}

func (c *localFileOps) resolve(ref, rel string) (string, error) {
	c.mu.Lock()
	root, ok := c.refs[ref]
	c.mu.Unlock()
	if !ok {
		return "", errors.New("unknown workspaceRef")
	}
	if rel == "" || rel == "." {
		return root, nil
	}
	target := filepath.Clean(filepath.Join(root, filepath.FromSlash(rel)))
	if target != root && !strings.HasPrefix(target, root+string(filepath.Separator)) {
		return "", errors.New("path escapes workspace root")
	}
	return target, nil
}

func (c *localFileOps) Stat(_ context.Context, params gatewayplugin.WorkspaceStatParams) (gatewayplugin.WorkspaceStatResult, error) {
	p, err := c.resolve(params.WorkspaceRef, params.Path)
	if err != nil {
		return gatewayplugin.WorkspaceStatResult{}, err
	}
	info, err := os.Stat(p)
	if errors.Is(err, os.ErrNotExist) {
		return gatewayplugin.WorkspaceStatResult{Exists: false}, nil
	}
	if err != nil {
		return gatewayplugin.WorkspaceStatResult{}, err
	}
	isDir := info.IsDir()
	size := info.Size()
	mtime := float64(info.ModTime().UnixMilli())
	res := gatewayplugin.WorkspaceStatResult{Exists: true, Dir: &isDir, Size: &size, MtimeMs: &mtime}
	if !isDir && params.IncludeSHA256 {
		raw, rErr := os.ReadFile(p)
		if rErr != nil {
			return gatewayplugin.WorkspaceStatResult{}, rErr
		}
		sum := sha256.Sum256(raw)
		res.SHA256 = hex.EncodeToString(sum[:])
	}
	return res, nil
}

func (c *localFileOps) ListDir(_ context.Context, params gatewayplugin.WorkspaceListDirParams) (gatewayplugin.WorkspaceListDirResult, error) {
	p, err := c.resolve(params.WorkspaceRef, params.Path)
	if err != nil {
		return gatewayplugin.WorkspaceListDirResult{}, err
	}
	entries, err := os.ReadDir(p)
	if err != nil {
		return gatewayplugin.WorkspaceListDirResult{}, err
	}
	out := make([]gatewayplugin.WorkspaceDirEntry, 0, len(entries))
	for _, e := range entries {
		out = append(out, gatewayplugin.WorkspaceDirEntry{Name: e.Name(), Dir: e.IsDir()})
	}
	return gatewayplugin.WorkspaceListDirResult{Entries: out}, nil
}

func (c *localFileOps) ReadFile(_ context.Context, params gatewayplugin.WorkspaceReadFileParams) (gatewayplugin.WorkspaceReadFileResult, error) {
	p, err := c.resolve(params.WorkspaceRef, params.Path)
	if err != nil {
		return gatewayplugin.WorkspaceReadFileResult{}, err
	}
	raw, err := os.ReadFile(p)
	if err != nil {
		return gatewayplugin.WorkspaceReadFileResult{}, err
	}
	if err := workspaceclient.CheckRead(params, len(raw)); err != nil {
		return gatewayplugin.WorkspaceReadFileResult{}, err
	}
	sum := sha256.Sum256(raw)
	res := gatewayplugin.WorkspaceReadFileResult{
		Content: string(raw), Encoding: "utf8", Size: int64(len(raw)), SHA256: hex.EncodeToString(sum[:]),
	}
	if params.Encoding == "base64" {
		res.Content, res.Encoding = base64.StdEncoding.EncodeToString(raw), "base64"
	}
	return res, nil
}

func (c *localFileOps) WriteFile(_ context.Context, params gatewayplugin.WorkspaceWriteFileParams) (gatewayplugin.WorkspaceWriteFileResult, error) {
	if err := workspaceclient.CheckWrite(params); err != nil {
		return gatewayplugin.WorkspaceWriteFileResult{}, err
	}
	p, err := c.resolve(params.WorkspaceRef, params.Path)
	if err != nil {
		return gatewayplugin.WorkspaceWriteFileResult{}, err
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return gatewayplugin.WorkspaceWriteFileResult{}, err
	}
	var data []byte
	if params.Encoding == "base64" {
		data, err = base64.StdEncoding.DecodeString(params.Content)
		if err != nil {
			return gatewayplugin.WorkspaceWriteFileResult{}, err
		}
	} else {
		data = []byte(params.Content)
	}
	if err := os.WriteFile(p, data, 0o644); err != nil {
		return gatewayplugin.WorkspaceWriteFileResult{}, err
	}
	sum := sha256.Sum256(data)
	return gatewayplugin.WorkspaceWriteFileResult{
		Size:   int64(len(data)),
		SHA256: hex.EncodeToString(sum[:]),
	}, nil
}

func (c *localFileOps) Mkdirp(_ context.Context, params gatewayplugin.WorkspacePathParams) (gatewayplugin.WorkspaceMkdirpResult, error) {
	p, err := c.resolve(params.WorkspaceRef, params.Path)
	if err != nil {
		return gatewayplugin.WorkspaceMkdirpResult{}, err
	}
	if err := os.MkdirAll(p, 0o755); err != nil {
		return gatewayplugin.WorkspaceMkdirpResult{}, err
	}
	return gatewayplugin.WorkspaceMkdirpResult{Created: true}, nil
}

func (c *localFileOps) Remove(_ context.Context, params gatewayplugin.WorkspacePathParams) (gatewayplugin.WorkspaceRemoveResult, error) {
	p, err := c.resolve(params.WorkspaceRef, params.Path)
	if err != nil {
		return gatewayplugin.WorkspaceRemoveResult{}, err
	}
	if err := os.RemoveAll(p); err != nil {
		return gatewayplugin.WorkspaceRemoveResult{}, err
	}
	return gatewayplugin.WorkspaceRemoveResult{Removed: true}, nil
}

func (c *localFileOps) Rename(_ context.Context, params gatewayplugin.WorkspaceRenameParams) (gatewayplugin.WorkspaceRenameResult, error) {
	from, err := c.resolve(params.WorkspaceRef, params.From)
	if err != nil {
		return gatewayplugin.WorkspaceRenameResult{}, err
	}
	to, err := c.resolve(params.WorkspaceRef, params.To)
	if err != nil {
		return gatewayplugin.WorkspaceRenameResult{}, err
	}
	if err := os.Rename(from, to); err != nil {
		return gatewayplugin.WorkspaceRenameResult{}, err
	}
	return gatewayplugin.WorkspaceRenameResult{Renamed: true}, nil
}

func (c *localFileOps) Git(_ context.Context, _ gatewayplugin.WorkspaceGitParams) (gatewayplugin.WorkspaceGitResult, error) {
	return gatewayplugin.WorkspaceGitResult{}, errors.New("not a git repo")
}

type fakeTopics struct {
	mu            sync.Mutex
	controls      map[string]gatewayplugin.TopicControlStatus
	closedTopics  []string
	collapsed     []string
	visibilityErr map[string]error
}

func newFakeTopics() *fakeTopics {
	return &fakeTopics{
		controls:      make(map[string]gatewayplugin.TopicControlStatus),
		visibilityErr: make(map[string]error),
	}
}

func (f *fakeTopics) GetTopic(_ context.Context, params gatewayplugin.GetTopicParams) (gatewayplugin.GetTopicResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	ctrl := f.controls[params.TopicID]
	if ctrl == "" {
		ctrl = gatewayplugin.TopicControlStatusActive
	}
	return gatewayplugin.GetTopicResult{
		Topic: gatewayplugin.TopicSummary{
			TopicID:       params.TopicID,
			ControlStatus: ctrl,
		},
	}, nil
}

func (f *fakeTopics) CloseTopic(_ context.Context, params gatewayplugin.CloseTopicParams) (gatewayplugin.CloseTopicResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.controls[params.TopicID] == gatewayplugin.TopicControlStatusTakenOver {
		return gatewayplugin.CloseTopicResult{}, errors.New("topic is taken over by a human (control_blocked)")
	}
	f.closedTopics = append(f.closedTopics, params.TopicID)
	return gatewayplugin.CloseTopicResult{TopicID: params.TopicID, Closed: true}, nil
}

func (f *fakeTopics) SetTopicVisibility(_ context.Context, params gatewayplugin.SetTopicVisibilityParams) (gatewayplugin.SetTopicVisibilityResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if err := f.visibilityErr[params.TopicID]; err != nil {
		return gatewayplugin.SetTopicVisibilityResult{}, err
	}
	if params.Visibility == gatewayplugin.TopicVisibilityCollapsed {
		f.collapsed = append(f.collapsed, params.TopicID)
	}
	return gatewayplugin.SetTopicVisibilityResult{
		TopicID:    params.TopicID,
		Visibility: params.Visibility,
		Changed:    true,
	}, nil
}

type testHarness struct {
	st        *store.Store
	ws        *localFileOps
	wsMode    *workspacemode.Manager
	artMgr    *artifacts.Manager
	verifyMgr *verification.Manager
	acceptMgr *acceptance.Manager
	handoff   *handoff.Manager
	topics    *fakeTopics
	mgr       *Manager
	baseDir   string
	now       time.Time
	woke      []string
}

func newHarness(t *testing.T) *testHarness {
	t.Helper()
	dir := t.TempDir()
	baseDir := filepath.Join(dir, "workspace")
	if err := os.MkdirAll(baseDir, 0o755); err != nil {
		t.Fatal(err)
	}
	h := &testHarness{
		ws:      newLocalFileOps(),
		topics:  newFakeTopics(),
		baseDir: baseDir,
		now:     time.Unix(1700000000, 0),
	}
	nowFn := func() time.Time { return h.now }
	st, err := store.Open(context.Background(), dir, store.Options{Now: nowFn})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	h.st = st
	h.wsMode = workspacemode.NewManager(workspacemode.Dependencies{
		Store: st,
		WS:    h.ws,
		Now:   nowFn,
	})
	h.artMgr = artifacts.NewManager(st, h.ws)
	h.verifyMgr = verification.NewManager(verification.Dependencies{
		Store:     st,
		Artifacts: h.artMgr,
	})
	h.acceptMgr = acceptance.NewManager(acceptance.Dependencies{
		Store:        st,
		Verification: h.verifyMgr,
		Artifacts:    h.artMgr,
		WakeDownstream: func(_ context.Context, iterID, taskID, reason string) {
			h.woke = append(h.woke, fmt.Sprintf("%s/%s:%s", iterID, taskID, reason))
		},
	})
	h.handoff = handoff.NewManager(st, h.ws)
	h.mgr = NewManager(Dependencies{
		Store:         st,
		WorkspaceMode: h.wsMode,
		Artifacts:     h.artMgr,
		Verification:  h.verifyMgr,
		Topics:        h.topics,
		Now:           nowFn,
	})
	h.acceptMgr.RegisterPreAcceptHook(h.mgr.PreAcceptHook())
	h.acceptMgr.RegisterDecisionListener(DecisionListenerName, h.mgr.HandleAcceptanceDecision)
	return h
}

func (h *testHarness) seedIterationAndTasks(t *testing.T, iterID string, mode store.WorkspaceMode) {
	t.Helper()
	ctx := context.Background()
	if _, err := h.st.CreateIteration(ctx, domain.Iteration{
		ID:               iterID,
		Title:            "Non-Git Test",
		Status:           domain.IterationRunning,
		VerificationMode: domain.VerifyOnDemand,
	}, "ev-iter-"+iterID, "human:alice"); err != nil {
		t.Fatal(err)
	}
	if _, err := h.wsMode.SetPolicy(ctx, workspacemode.SetPolicyInput{
		IterationID: iterID,
		Mode:        mode,
		Host:        "local",
		BaseRoot:    h.baseDir,
		Actor:       "human:alice",
	}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := h.st.CreateTask(ctx, domain.Task{
		IterationID: iterID,
		ID:          "T1",
		Title:       "Produce report",
		Kind:        domain.TaskKindComplete,
		Source:      domain.SourceManual,
		Status:      domain.TaskPendingAccept,
	}, "ev-t1-"+iterID, "human:alice"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := h.st.CreateTask(ctx, domain.Task{
		IterationID: iterID,
		ID:          "T2",
		Title:       "Consume report",
		Kind:        domain.TaskKindComplete,
		Source:      domain.SourceManual,
		Status:      domain.TaskQueued,
	}, "ev-t2-"+iterID, "human:alice"); err != nil {
		t.Fatal(err)
	}
	if _, err := dag.ApplyUpdate(ctx, h.st, iterID, dag.GraphUpdate{
		Add: []dag.EdgeInput{{TaskID: "T2", DependsOnTaskID: "T1"}},
	}, "ev-edge-"+iterID, "human:alice"); err != nil {
		t.Fatal(err)
	}
	// Create attempt 1 for T1
	if _, _, err := h.st.CreateAttempt(ctx, domain.TaskAttempt{
		IterationID: iterID,
		TaskID:      "T1",
		Role:        domain.RoleWorker,
		AgentID:     "codex",
		Status:      domain.AttemptSucceeded,
	}, "ev-att-1-"+iterID, "human:alice"); err != nil {
		t.Fatal(err)
	}
}

func (h *testHarness) seedAttemptSession(t *testing.T, iterID, taskID string, attemptNo int, topicID string, state store.AttemptSessionState, ctrl string) {
	t.Helper()
	ctx := context.Background()
	_, _, err := h.st.CreateAttemptSession(ctx, store.AttemptSession{
		IterationID:     iterID,
		TaskID:          taskID,
		AttemptNo:       attemptNo,
		TopicKey:        fmt.Sprintf("k-%s-%s-a%d", iterID, taskID, attemptNo),
		TopicID:         topicID,
		AgentID:         "codex",
		OpenOperationID: fmt.Sprintf("op-%s-%s-a%d", iterID, taskID, attemptNo),
		State:           state,
		ControlStatus:   ctrl,
		CreatedAt:       h.now.UnixMilli(),
		UpdatedAt:       h.now.UnixMilli(),
		FinishedAt:      h.now.UnixMilli(),
	})
	if err != nil {
		t.Fatal(err)
	}
}

func (h *testHarness) passVerification(t *testing.T, iterID, taskID string) {
	t.Helper()
	ctx := context.Background()
	_, err := h.verifyMgr.SetPolicy(ctx, store.VerificationPolicy{
		IterationID: iterID,
		Mode:        domain.VerifyNone,
		UpdatedBy:   "human:alice",
	}, "human:alice", "ev-vp-"+taskID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.verifyMgr.StartVerification(ctx, verification.StartVerificationRequest{
		IterationID: iterID,
		TaskID:      taskID,
		Actor:       "system:test",
	}); err != nil {
		t.Fatal(err)
	}
}

func TestIsolatedDirAcceptancePreservesCleansAndWakesDownstream(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	iterID := "iter-iso-1"
	h.seedIterationAndTasks(t, iterID, store.WorkspaceModeIsolatedDir)
	h.seedAttemptSession(t, iterID, "T1", 1, "topic-t1", store.SessionStateSucceeded, "active")

	// Set policy all_confirm so pending_accept does NOT wake downstream until human accepts.
	if _, err := h.acceptMgr.SetPolicy(ctx, store.AcceptancePolicy{
		IterationID: iterID,
		Mode:        store.AcceptanceAllConfirm,
	}, "human:alice", "ev-ap-1"); err != nil {
		t.Fatal(err)
	}
	delayZero := 0
	if _, err := h.mgr.SetCollapsePolicy(ctx, SetCollapsePolicyInput{
		IterationID:  iterID,
		DelaySeconds: &delayZero,
		Actor:        "human:alice",
	}); err != nil {
		t.Fatal(err)
	}

	prep, err := h.wsMode.Prepare(ctx, workspacemode.PrepareInput{
		IterationID: iterID,
		TaskID:      "T1",
		AttemptNo:   1,
		Host:        "local",
		Cwd:         h.baseDir,
		Actor:       "system:scheduler",
	})
	if err != nil {
		t.Fatal(err)
	}
	reportPath := filepath.Join(prep.Workspace.WorkDirAbs, "report.md")
	if err := os.WriteFile(reportPath, []byte("# Final Report v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	art, err := h.artMgr.Register(ctx, artifacts.RegisterInput{
		IterationID:   iterID,
		TaskID:        "T1",
		AttemptNo:     1,
		Kind:          store.ArtifactKindFile,
		Title:         "Report",
		Host:          "local",
		WorkspaceRoot: prep.Workspace.WorkDirAbs,
		RelPath:       "report.md",
	})
	if err != nil {
		t.Fatal(err)
	}

	h.passVerification(t, iterID, "T1")

	// Step 1: ProcessTask -> waiting for human, MUST NOT wake downstream or collapse session.
	proc, err := h.acceptMgr.ProcessTask(ctx, acceptance.ProcessRequest{
		IterationID: iterID,
		TaskID:      "T1",
		EventID:     "ev-proc-1",
	})
	if err != nil {
		t.Fatalf("ProcessTask failed: %v", err)
	}
	if !proc.WaitingHuman || proc.Accepted {
		t.Fatalf("expected WaitingHuman=true Accepted=false, got %+v", proc)
	}
	if len(h.woke) != 0 {
		t.Fatalf("pending_accept must not wake downstream, got %v", h.woke)
	}
	if len(h.topics.closedTopics) != 0 {
		t.Fatalf("waiting-human session must stay visible, got closed %v", h.topics.closedTopics)
	}
	// Downstream handoff MUST exclude T1 while pending_accept.
	inputsBefore, err := h.handoff.GetTaskInputs(ctx, handoff.GetTaskInputsRequest{
		IterationID: iterID,
		TaskID:      "T2",
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(inputsBefore.Prerequisites) != 0 || len(inputsBefore.Excluded) != 1 {
		t.Fatalf("expected T1 excluded while pending_accept, got %+v", inputsBefore)
	}

	// Step 2: HumanAccept -> preserves deliverables, cleans isolated temp dir, wakes downstream, collapses session (delay=0).
	acc, err := h.acceptMgr.HumanAccept(ctx, acceptance.HumanAcceptRequest{
		IterationID: iterID,
		TaskID:      "T1",
		Actor:       "human:alice",
		Reason:      "looks great",
		EventID:     "ev-ha-1",
	})
	if err != nil {
		t.Fatalf("HumanAccept failed: %v", err)
	}
	if !acc.Accepted || !acc.WokeSched {
		t.Fatalf("expected Accepted=true WokeSched=true, got %+v", acc)
	}
	if len(h.woke) != 1 {
		t.Fatalf("expected 1 downstream wake, got %v", h.woke)
	}

	// Verify landing run recorded preservation + cleanup.
	run, err := h.mgr.GetLatestRun(ctx, iterID, "T1", 1)
	if err != nil {
		t.Fatal(err)
	}
	if run.Status != store.NonGitLandingStatusLanded || run.PreservedCount != 1 || !run.CleanedIsolated {
		t.Fatalf("unexpected landing run: %+v", run)
	}
	if _, err := os.Stat(prep.Workspace.WorkDirAbs); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected isolated temp dir cleaned, stat err=%v", err)
	}

	// Verify C8b handoff reads the preserved accepted version cleanly even after temp dir cleanup!
	inputsAfter, err := h.handoff.GetTaskInputs(ctx, handoff.GetTaskInputsRequest{
		IterationID:   iterID,
		TaskID:        "T2",
		BindAttemptNo: 1,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(inputsAfter.Prerequisites) != 1 || len(inputsAfter.Prerequisites[0].Artifacts) != 1 {
		t.Fatalf("expected 1 accepted prerequisite artifact, got %+v", inputsAfter)
	}
	readRes, err := h.handoff.ReadArtifact(ctx, handoff.ReadArtifactRequest{
		IterationID: iterID,
		TaskID:      "T2",
		RefID:       art.RefID,
	})
	if err != nil {
		t.Fatalf("ReadArtifact after preservation/cleanup failed: %v", err)
	}
	if readRes.Content != "# Final Report v1\n" {
		t.Fatalf("unexpected handoff content: %q", readRes.Content)
	}

	// Verify completed work session collapsed immediately (delay=0) and history remains queryable.
	if len(h.topics.closedTopics) != 1 || h.topics.closedTopics[0] != "topic-t1" {
		t.Fatalf("expected topic-t1 closed immediately, got %v", h.topics.closedTopics)
	}
	stCollapse, err := h.st.GetSessionCollapseState(ctx, iterID, "T1", 1)
	if err != nil {
		t.Fatal(err)
	}
	if stCollapse.Status != store.SessionCollapseStatusCollapsed || !stCollapse.GatewayClosed || stCollapse.SidebarCollapsePendingGatewayAPI {
		t.Fatalf("unexpected collapse state: %+v", stCollapse)
	}
	if len(h.topics.collapsed) != 1 || h.topics.collapsed[0] != "topic-t1" {
		t.Fatalf("expected topic-t1 collapsed via topics.set-visibility, got %v", h.topics.collapsed)
	}
	if _, err := h.st.GetAttemptSession(ctx, iterID, "T1", 1); err != nil {
		t.Fatalf("history must remain queryable after collapse: %v", err)
	}
}

func TestTamperAtAcceptanceBlocksAndInvalidatesVerification(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	iterID := "iter-tamper-1"
	h.seedIterationAndTasks(t, iterID, store.WorkspaceModeIsolatedDir)

	prep, err := h.wsMode.Prepare(ctx, workspacemode.PrepareInput{
		IterationID: iterID,
		TaskID:      "T1",
		AttemptNo:   1,
		Host:        "local",
		Cwd:         h.baseDir,
		Actor:       "system:scheduler",
	})
	if err != nil {
		t.Fatal(err)
	}
	reportPath := filepath.Join(prep.Workspace.WorkDirAbs, "deliverable.txt")
	if err := os.WriteFile(reportPath, []byte("verified content"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := h.artMgr.Register(ctx, artifacts.RegisterInput{
		IterationID:   iterID,
		TaskID:        "T1",
		AttemptNo:     1,
		Kind:          store.ArtifactKindFile,
		Title:         "Deliverable",
		Host:          "local",
		WorkspaceRoot: prep.Workspace.WorkDirAbs,
		RelPath:       "deliverable.txt",
	}); err != nil {
		t.Fatal(err)
	}

	h.passVerification(t, iterID, "T1")

	// Tamper with deliverable AFTER verification passed, right before acceptance!
	if err := os.WriteFile(reportPath, []byte("TAMPERED CONTENT"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Acceptance MUST fail, invalidate verification, and NOT wake downstream.
	_, err = h.acceptMgr.HumanAccept(ctx, acceptance.HumanAcceptRequest{
		IterationID:         iterID,
		TaskID:              "T1",
		Actor:               "human:alice",
		SkipArtifactRecheck: true, // exercise C8c hook-level tamper guard as well
	})
	if err == nil {
		t.Fatal("expected acceptance to fail on tampered deliverable")
	}
	if len(h.woke) != 0 {
		t.Fatalf("tampered acceptance must not wake downstream, got %v", h.woke)
	}
	task, err := h.st.GetTask(ctx, iterID, "T1")
	if err != nil {
		t.Fatal(err)
	}
	if task.Status == domain.TaskAccepted {
		t.Fatal("task must NOT be marked accepted after tamper")
	}
	fresh, err := h.verifyMgr.CheckVerdictFreshness(ctx, iterID, "T1")
	if err != nil {
		t.Fatal(err)
	}
	if fresh.Valid || fresh.Outcome != store.VerificationInvalidated {
		t.Fatalf("expected verification invalidated after tamper, got %+v", fresh)
	}

	// Also directly exercise C8c PreAcceptHook tamper guard (e.g. if file changes between freshness check and hook).
	hookRes, herr := h.mgr.PreAcceptHook().BeforeAccept(ctx, acceptance.PreAcceptRequest{
		IterationID: iterID,
		Task:        task,
		AttemptNo:   1,
		Actor:       "human:alice",
	})
	if herr != nil {
		t.Fatalf("hook returned unexpected error: %v", herr)
	}
	if hookRes.Allowed || hookRes.Reason != "artifact_changed_at_accept" || !hookRes.NeedsRework {
		t.Fatalf("expected hook tamper block, got %+v", hookRes)
	}
	run, err := h.mgr.GetLatestRun(ctx, iterID, "T1", 1)
	if err != nil {
		t.Fatal(err)
	}
	if run.Status != store.NonGitLandingStatusTampered || run.Reason != "artifact_changed_at_accept" {
		t.Fatalf("expected tampered landing run, got %+v", run)
	}
}

func TestSharedDirAcceptanceAndRejectionNotice(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	iterID := "iter-shared-1"
	h.seedIterationAndTasks(t, iterID, store.WorkspaceModeSharedDir)
	h.seedAttemptSession(t, iterID, "T1", 1, "topic-shared-t1", store.SessionStateSucceeded, "active")

	if _, err := h.wsMode.Prepare(ctx, workspacemode.PrepareInput{
		IterationID: iterID,
		TaskID:      "T1",
		AttemptNo:   1,
		Host:        "local",
		Cwd:         h.baseDir,
		Actor:       "system:scheduler",
	}); err != nil {
		t.Fatal(err)
	}
	docPath := filepath.Join(h.baseDir, "notes.md")
	if err := os.WriteFile(docPath, []byte("shared notes"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := h.artMgr.Register(ctx, artifacts.RegisterInput{
		IterationID:   iterID,
		TaskID:        "T1",
		AttemptNo:     1,
		Kind:          store.ArtifactKindFile,
		Title:         "Notes",
		Host:          "local",
		WorkspaceRoot: h.baseDir,
		RelPath:       "notes.md",
	}); err != nil {
		t.Fatal(err)
	}

	h.passVerification(t, iterID, "T1")

	// Reject first -> shared_dir rejection notice recorded, session stays exempt.
	if _, err := h.acceptMgr.HumanReject(ctx, acceptance.HumanRejectRequest{
		IterationID: iterID,
		TaskID:      "T1",
		Actor:       "human:alice",
		Reason:      "needs revision",
		EventID:     "ev-rej-1",
	}); err != nil {
		t.Fatal(err)
	}
	stCollapse, err := h.st.GetSessionCollapseState(ctx, iterID, "T1", 1)
	if err != nil {
		t.Fatal(err)
	}
	if stCollapse.Status != store.SessionCollapseStatusExempt || stCollapse.ExemptReason != store.SessionCollapseExemptAbnormal {
		t.Fatalf("expected rejected session exempt/abnormal, got %+v", stCollapse)
	}
	if len(h.topics.closedTopics) != 0 {
		t.Fatalf("rejected session must stay visible, got closed %v", h.topics.closedTopics)
	}
}

func TestWorkSessionAutoCollapseDelayAndExemptions(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	iterID := "iter-collapse-1"
	h.seedIterationAndTasks(t, iterID, store.WorkspaceModeSharedDir)

	// Mark T1 accepted for collapse tests.
	t1, err := h.st.GetTask(ctx, iterID, "T1")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.st.UpdateTaskStatus(ctx, iterID, "T1", t1.Version, domain.TaskAccepted, "", "ev-acc", "test"); err != nil {
		t.Fatal(err)
	}

	delay60 := 60
	if _, err := h.mgr.SetCollapsePolicy(ctx, SetCollapsePolicyInput{
		IterationID:  iterID,
		DelaySeconds: &delay60,
		Actor:        "human:alice",
	}); err != nil {
		t.Fatal(err)
	}

	// 1. Delayed normal session: pending -> not due yet -> advance clock -> collapsed.
	h.seedAttemptSession(t, iterID, "T1", 1, "topic-delay", store.SessionStateSucceeded, "active")
	st, err := h.mgr.ScheduleOrCollapseSession(ctx, iterID, "T1", 1, "human:alice")
	if err != nil {
		t.Fatal(err)
	}
	if st.Status != store.SessionCollapseStatusPending {
		t.Fatalf("expected pending, got %+v", st)
	}
	sweepEarly, err := h.mgr.SweepDueCollapses(ctx, iterID)
	if err != nil {
		t.Fatal(err)
	}
	if sweepEarly.Checked != 0 || len(h.topics.closedTopics) != 0 {
		t.Fatalf("should not collapse before delay, got %+v", sweepEarly)
	}

	h.now = h.now.Add(61 * time.Second)
	sweepDue, err := h.mgr.SweepDueCollapses(ctx, iterID)
	if err != nil {
		t.Fatal(err)
	}
	if len(sweepDue.Collapsed) != 1 || len(h.topics.closedTopics) != 1 || h.topics.closedTopics[0] != "topic-delay" {
		t.Fatalf("expected topic-delay collapsed, got %+v closed=%v", sweepDue, h.topics.closedTopics)
	}
	if !sweepDue.GatewaySidebar.Supported || len(h.topics.collapsed) != 1 || h.topics.collapsed[0] != "topic-delay" {
		t.Fatalf("expected topic-delay collapsed in sidebar, got %+v collapsed=%v", sweepDue.GatewaySidebar, h.topics.collapsed)
	}

	// 2. Mid-delay human takeover: pending -> human takes over before sweep -> exempted, NOT closed!
	if _, _, err := h.st.CreateAttempt(ctx, domain.TaskAttempt{
		IterationID: iterID,
		TaskID:      "T1",
		Role:        domain.RoleWorker,
		AgentID:     "codex",
		Status:      domain.AttemptSucceeded,
	}, "ev-att-2", "human:alice"); err != nil {
		t.Fatal(err)
	}
	h.seedAttemptSession(t, iterID, "T1", 2, "topic-takeover", store.SessionStateSucceeded, "active")
	if _, err := h.mgr.ScheduleOrCollapseSession(ctx, iterID, "T1", 2, "human:alice"); err != nil {
		t.Fatal(err)
	}
	// Human takes over during delay window!
	h.topics.controls["topic-takeover"] = gatewayplugin.TopicControlStatusTakenOver
	h.now = h.now.Add(61 * time.Second)
	sweepTO, err := h.mgr.SweepDueCollapses(ctx, iterID)
	if err != nil {
		t.Fatal(err)
	}
	if len(sweepTO.Exempted) != 1 || sweepTO.Exempted[0].ExemptReason != store.SessionCollapseExemptHumanTakenOver {
		t.Fatalf("expected human_taken_over exemption, got %+v", sweepTO)
	}
	if len(h.topics.closedTopics) != 1 {
		t.Fatalf("taken_over topic must NOT be closed, got %v", h.topics.closedTopics)
	}

	// 3. Failed (abnormal) session -> immediately exempt.
	if _, _, err := h.st.CreateAttempt(ctx, domain.TaskAttempt{
		IterationID: iterID,
		TaskID:      "T1",
		Role:        domain.RoleWorker,
		AgentID:     "codex",
		Status:      domain.AttemptFailed,
	}, "ev-att-3", "human:alice"); err != nil {
		t.Fatal(err)
	}
	h.seedAttemptSession(t, iterID, "T1", 3, "topic-failed", store.SessionStateFailed, "active")
	stFail, err := h.mgr.ScheduleOrCollapseSession(ctx, iterID, "T1", 3, "system")
	if err != nil {
		t.Fatal(err)
	}
	if stFail.Status != store.SessionCollapseStatusExempt || stFail.ExemptReason != store.SessionCollapseExemptAbnormal {
		t.Fatalf("expected abnormal exemption, got %+v", stFail)
	}

	// 4. Gateway rejects collapse because human recently opened/messaged -> exempted, NOT collapsed.
	if _, _, err := h.st.CreateAttempt(ctx, domain.TaskAttempt{
		IterationID: iterID,
		TaskID:      "T1",
		Role:        domain.RoleWorker,
		AgentID:     "codex",
		Status:      domain.AttemptSucceeded,
	}, "ev-att-4", "human:alice"); err != nil {
		t.Fatal(err)
	}
	h.seedAttemptSession(t, iterID, "T1", 4, "topic-human-open", store.SessionStateSucceeded, "active")
	h.topics.visibilityErr["topic-human-open"] = errors.New("topic was recently opened or messaged by a human (human_active)")
	if _, err := h.mgr.ScheduleOrCollapseSession(ctx, iterID, "T1", 4, "human:alice"); err != nil {
		t.Fatal(err)
	}
	h.now = h.now.Add(61 * time.Second)
	sweepHuman, err := h.mgr.SweepDueCollapses(ctx, iterID)
	if err != nil {
		t.Fatal(err)
	}
	if len(sweepHuman.Exempted) != 1 || sweepHuman.Exempted[0].ExemptReason != "human_active" {
		t.Fatalf("expected human_active exemption, got %+v", sweepHuman)
	}
	if len(h.topics.collapsed) != 1 {
		t.Fatalf("human-opened topic must not be collapsed, got %v", h.topics.collapsed)
	}
}

func TestPreAcceptHookSkipsReworkAttemptReusingGitWorktree(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	defer h.st.Close()

	iterID := "iter-rw-wt"
	h.seedIterationAndTasks(t, iterID, store.WorkspaceModeSharedDir)
	// Worktree row exists only for attempt 1; rework attempt 2 reuses it.
	if _, err := h.st.CreateWorktree(ctx, store.TaskWorktree{
		ID:          "wt-rw-1",
		IterationID: iterID,
		TaskID:      "T1",
		AttemptNo:   1,
		Host:        "local",
		RepoRoot:    h.baseDir,
		Branch:      "iter/rw/T1/a1",
		WorktreeRel: ".worktrees/iter-rw-T1-a1",
		Status:      store.WorktreeStatusActive,
	}); err != nil {
		t.Fatalf("CreateWorktree: %v", err)
	}
	res, err := h.mgr.beforeAccept(ctx, acceptance.PreAcceptRequest{
		IterationID: iterID,
		Task:        domain.Task{ID: "T1", IterationID: iterID, CurrentAttempt: 2},
		AttemptNo:   2,
		Actor:       "system:acceptance",
	})
	if err != nil {
		t.Fatalf("PreAccept: %v", err)
	}
	if !res.Allowed || res.NeedsRework {
		t.Fatalf("expected rework attempt reusing git worktree to pass through nongitlanding, got %+v", res)
	}

	// Even after C4d's hook runs first, lands attempt 2, and reclaims attempt 1's worktree
	// (leaving a shared_dir TaskWorkspace row whose directory no longer exists), nongitlanding
	// must still pass through without flagging tamper or triggering rework.
	if _, err := h.st.MarkWorktreeReclaimed(ctx, "wt-rw-1"); err != nil {
		t.Fatalf("MarkWorktreeReclaimed: %v", err)
	}
	if _, err := h.st.CreateLandingRun(ctx, store.LandingRun{
		ID:           "land-rw-2",
		IterationID:  iterID,
		TaskID:       "T1",
		AttemptNo:    2,
		State:        store.LandingStateLanded,
		TargetRef:    "main",
		LandedCommit: "cafebabe",
	}); err != nil {
		t.Fatalf("CreateLandingRun: %v", err)
	}
	if _, err := h.st.UpsertTaskWorkspace(ctx, store.TaskWorkspace{
		ID:          "ws-rw-2",
		IterationID: iterID,
		TaskID:      "T1",
		AttemptNo:   2,
		Mode:        store.WorkspaceModeSharedDir,
		Host:        "local",
		BaseRoot:    h.baseDir,
		WorkDirAbs:  h.baseDir + "/.worktrees/iter-rw-T1-a1",
		Status:      store.TaskWorkspaceStatusActive,
	}); err != nil {
		t.Fatalf("UpsertTaskWorkspace: %v", err)
	}
	resAfterReclaim, err := h.mgr.beforeAccept(ctx, acceptance.PreAcceptRequest{
		IterationID: iterID,
		Task:        domain.Task{ID: "T1", IterationID: iterID, CurrentAttempt: 2},
		AttemptNo:   2,
		Actor:       "system:acceptance",
	})
	if err != nil {
		t.Fatalf("PreAccept after reclaim: %v", err)
	}
	if !resAfterReclaim.Allowed || resAfterReclaim.NeedsRework {
		t.Fatalf("expected already-landed rework attempt after worktree reclaim to pass through nongitlanding, got %+v", resAfterReclaim)
	}
}
