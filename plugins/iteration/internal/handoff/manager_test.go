package handoff

import (
	"bytes"
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/artifacts"
	"github.com/noir017/fleetherd/plugins/iteration/internal/dag"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspaceclient"
)

type localTestWorkspace struct {
	roots map[string]string
}

func newLocalTestWorkspace() *localTestWorkspace {
	return &localTestWorkspace{roots: map[string]string{}}
}

func (c *localTestWorkspace) Open(_ context.Context, params gatewayplugin.WorkspaceOpenParams) (gatewayplugin.WorkspaceOpenResult, error) {
	ref := "ws_" + params.Host + "_" + params.Root
	c.roots[ref] = params.Root
	return gatewayplugin.WorkspaceOpenResult{WorkspaceRef: ref, Host: params.Host, Root: params.Root}, nil
}

func (c *localTestWorkspace) Close(_ context.Context, _ gatewayplugin.WorkspaceCloseParams) (gatewayplugin.WorkspaceCloseResult, error) {
	return gatewayplugin.WorkspaceCloseResult{Closed: true}, nil
}

func (c *localTestWorkspace) Stat(_ context.Context, params gatewayplugin.WorkspaceStatParams) (gatewayplugin.WorkspaceStatResult, error) {
	abs := filepath.Join(c.roots[params.WorkspaceRef], params.Path)
	fi, err := os.Stat(abs)
	if errors.Is(err, os.ErrNotExist) {
		return gatewayplugin.WorkspaceStatResult{Exists: false}, nil
	}
	if err != nil {
		return gatewayplugin.WorkspaceStatResult{}, err
	}
	isDir := fi.IsDir()
	size := fi.Size()
	mtime := float64(fi.ModTime().UnixMilli())
	res := gatewayplugin.WorkspaceStatResult{Exists: true, Dir: &isDir, Size: &size, MtimeMs: &mtime}
	if params.IncludeSHA256 && !isDir {
		data, err := os.ReadFile(abs)
		if err != nil {
			return gatewayplugin.WorkspaceStatResult{}, err
		}
		sum := sha256.Sum256(data)
		res.SHA256 = hex.EncodeToString(sum[:])
	}
	return res, nil
}

func (c *localTestWorkspace) ListDir(_ context.Context, params gatewayplugin.WorkspaceListDirParams) (gatewayplugin.WorkspaceListDirResult, error) {
	abs := filepath.Join(c.roots[params.WorkspaceRef], params.Path)
	entries, err := os.ReadDir(abs)
	if err != nil {
		return gatewayplugin.WorkspaceListDirResult{}, err
	}
	out := make([]gatewayplugin.WorkspaceDirEntry, 0, len(entries))
	for _, e := range entries {
		out = append(out, gatewayplugin.WorkspaceDirEntry{Name: e.Name(), Dir: e.IsDir()})
	}
	return gatewayplugin.WorkspaceListDirResult{Entries: out}, nil
}

func (c *localTestWorkspace) ReadFile(_ context.Context, params gatewayplugin.WorkspaceReadFileParams) (gatewayplugin.WorkspaceReadFileResult, error) {
	abs := filepath.Join(c.roots[params.WorkspaceRef], params.Path)
	data, err := os.ReadFile(abs)
	if err != nil {
		return gatewayplugin.WorkspaceReadFileResult{}, err
	}
	if err := workspaceclient.CheckRead(params, len(data)); err != nil {
		return gatewayplugin.WorkspaceReadFileResult{}, err
	}
	sum := sha256.Sum256(data)
	content := string(data)
	if params.Encoding == "base64" {
		content = base64.StdEncoding.EncodeToString(data)
	}
	return gatewayplugin.WorkspaceReadFileResult{
		Content:  content,
		Encoding: cmp.Or(params.Encoding, "utf8"),
		Size:     int64(len(data)),
		SHA256:   hex.EncodeToString(sum[:]),
	}, nil
}

func (c *localTestWorkspace) Git(ctx context.Context, params gatewayplugin.WorkspaceGitParams) (gatewayplugin.WorkspaceGitResult, error) {
	cmd := exec.CommandContext(ctx, "git", params.Args...)
	cmd.Dir = c.roots[params.WorkspaceRef]
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	code := 0
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			code = exitErr.ExitCode()
		} else {
			return gatewayplugin.WorkspaceGitResult{}, err
		}
	}
	return gatewayplugin.WorkspaceGitResult{ExitCode: &code, Stdout: stdout.String(), Stderr: stderr.String()}, nil
}

func runGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
	}
	return strings.TrimSpace(string(out))
}

type testFixture struct {
	st      *store.Store
	ws      *localTestWorkspace
	artMgr  *artifacts.Manager
	mgr     *Manager
	repoDir string
	headSHA string
}

func setupFixture(t *testing.T) *testFixture {
	t.Helper()
	ctx := context.Background()
	dataDir := t.TempDir()
	repoDir := t.TempDir()

	runGit(t, repoDir, "init", "-b", "main")
	runGit(t, repoDir, "config", "user.email", "test@example.com")
	runGit(t, repoDir, "config", "user.name", "Test User")

	mustWriteFile(t, filepath.Join(repoDir, "out", "spec.md"), "FULL_SPEC_BODY_SECRET_TOKEN\nline 2\n")
	mustWriteFile(t, filepath.Join(repoDir, "out", "old.md"), "FAILED_ATTEMPT_ARTIFACT\n")
	mustWriteFile(t, filepath.Join(repoDir, "dist", "a.txt"), "alpha content\n")
	mustWriteFile(t, filepath.Join(repoDir, "dist", "b.txt"), "beta content\n")
	runGit(t, repoDir, "add", ".")
	runGit(t, repoDir, "commit", "-m", "initial fixture")
	headSHA := runGit(t, repoDir, "rev-parse", "HEAD")

	st, err := store.Open(ctx, dataDir)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	if _, err := st.CreateIteration(ctx, domain.Iteration{ID: "iter1", Title: "Iter 1"}, "evt-i1", "test"); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateIteration(ctx, domain.Iteration{ID: "iter2", Title: "Iter 2"}, "evt-i2", "test"); err != nil {
		t.Fatal(err)
	}

	ws := newLocalTestWorkspace()
	return &testFixture{
		st:      st,
		ws:      ws,
		artMgr:  artifacts.NewManager(st, ws),
		mgr:     NewManager(st, ws),
		repoDir: repoDir,
		headSHA: headSHA,
	}
}

func mustWriteFile(t *testing.T, p, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func mustCreateTask(t *testing.T, st *store.Store, iterID, taskID, title string) domain.Task {
	t.Helper()
	task, _, err := st.CreateTask(context.Background(), domain.Task{
		IterationID: iterID,
		ID:          taskID,
		Title:       title,
		Source:      domain.SourceManual,
	}, "evt-create-"+iterID+"-"+taskID, "test")
	if err != nil {
		t.Fatalf("create task %s: %v", taskID, err)
	}
	return task
}

func mustAcceptTaskWithSummary(t *testing.T, st *store.Store, iterID, taskID, summary string) (domain.Task, domain.TaskAttempt) {
	t.Helper()
	ctx := context.Background()
	att, _, err := st.CreateAttempt(ctx, domain.TaskAttempt{
		IterationID: iterID,
		TaskID:      taskID,
		Role:        domain.RoleWorker,
		AgentID:     "worker-1",
		Status:      domain.AttemptRunning,
	}, "", "test")
	if err != nil {
		t.Fatalf("create attempt %s: %v", taskID, err)
	}
	att, err = st.UpdateAttemptStatus(ctx, iterID, taskID, att.AttemptNo, att.Version, domain.AttemptSucceeded, summary, "", "", "test")
	if err != nil {
		t.Fatalf("finish attempt %s: %v", taskID, err)
	}
	cur, err := st.GetTask(ctx, iterID, taskID)
	if err != nil {
		t.Fatal(err)
	}
	accepted, err := st.UpdateTaskStatus(ctx, iterID, taskID, cur.Version, domain.TaskAccepted, "", "", "test")
	if err != nil {
		t.Fatalf("accept task %s: %v", taskID, err)
	}
	return accepted, att
}

// I22: two accepted direct prerequisites deliver summary + stable refs only;
// grandparents, unaccepted prerequisites, and failed attempt artifacts are excluded.
func TestDirectAcceptedPrerequisitesOnlyAndOnDemandRead(t *testing.T) {
	ctx := context.Background()
	fx := setupFixture(t)

	mustCreateTask(t, fx.st, "iter1", "grandparent", "Grandparent")
	mustCreateTask(t, fx.st, "iter1", "preA", "Prereq A")
	mustCreateTask(t, fx.st, "iter1", "preB", "Prereq B")
	mustCreateTask(t, fx.st, "iter1", "prePending", "Prereq Pending")
	mustCreateTask(t, fx.st, "iter1", "target", "Downstream Target")

	// DAG: grandparent -> preA -> target; preB -> target; prePending -> target
	if _, err := dag.ApplyUpdate(ctx, fx.st, "iter1", dag.GraphUpdate{
		Add: []dag.EdgeInput{
			{TaskID: "preA", DependsOnTaskID: "grandparent"},
			{TaskID: "target", DependsOnTaskID: "preA"},
			{TaskID: "target", DependsOnTaskID: "preB"},
			{TaskID: "target", DependsOnTaskID: "prePending"},
		},
	}, "evt-dag", "test"); err != nil {
		t.Fatalf("apply dag: %v", err)
	}

	// Grandparent accepted with artifact (must NOT be auto-delivered to target).
	_, gpAtt := mustAcceptTaskWithSummary(t, fx.st, "iter1", "grandparent", "Grandparent summary")
	gpArt, err := fx.artMgr.Register(ctx, artifacts.RegisterInput{
		IterationID: "iter1", TaskID: "grandparent", AttemptNo: gpAtt.AttemptNo,
		Kind: store.ArtifactKindLink, Title: "GP Link", LinkURL: "https://example.com/gp",
	})
	if err != nil {
		t.Fatal(err)
	}

	// preA: attempt 1 fails (with old artifact), attempt 2 succeeds and is accepted.
	failedAtt, _, err := fx.st.CreateAttempt(ctx, domain.TaskAttempt{
		IterationID: "iter1", TaskID: "preA", Role: domain.RoleWorker, AgentID: "worker-1", Status: domain.AttemptRunning,
	}, "", "test")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fx.st.UpdateAttemptStatus(ctx, "iter1", "preA", failedAtt.AttemptNo, failedAtt.Version, domain.AttemptFailed, "bad draft", "boom", "", "test"); err != nil {
		t.Fatal(err)
	}
	oldArt, err := fx.artMgr.Register(ctx, artifacts.RegisterInput{
		IterationID: "iter1", TaskID: "preA", AttemptNo: failedAtt.AttemptNo,
		Kind: store.ArtifactKindFile, Title: "Old Draft",
		Host: "local", WorkspaceRoot: fx.repoDir, RelPath: "out/old.md",
	})
	if err != nil {
		t.Fatal(err)
	}

	_, preAAtt := mustAcceptTaskWithSummary(t, fx.st, "iter1", "preA", "Spec finalized for API v2")
	specArt, err := fx.artMgr.Register(ctx, artifacts.RegisterInput{
		IterationID: "iter1", TaskID: "preA", AttemptNo: preAAtt.AttemptNo,
		Kind: store.ArtifactKindFile, Title: "API Spec",
		Host: "local", WorkspaceRoot: fx.repoDir, RelPath: "out/spec.md",
	})
	if err != nil {
		t.Fatal(err)
	}
	linkArt, err := fx.artMgr.Register(ctx, artifacts.RegisterInput{
		IterationID: "iter1", TaskID: "preA", AttemptNo: preAAtt.AttemptNo,
		Kind: store.ArtifactKindLink, Title: "Design Doc", LinkURL: "https://example.com/spec",
	})
	if err != nil {
		t.Fatal(err)
	}

	// preB: accepted with directory and git commit artifacts.
	_, preBAtt := mustAcceptTaskWithSummary(t, fx.st, "iter1", "preB", "Built dist bundle and committed")
	dirArt, err := fx.artMgr.Register(ctx, artifacts.RegisterInput{
		IterationID: "iter1", TaskID: "preB", AttemptNo: preBAtt.AttemptNo,
		Kind: store.ArtifactKindDirectory, Title: "Dist Bundle",
		Host: "local", WorkspaceRoot: fx.repoDir, RelPath: "dist",
	})
	if err != nil {
		t.Fatal(err)
	}
	commitArt, err := fx.artMgr.Register(ctx, artifacts.RegisterInput{
		IterationID: "iter1", TaskID: "preB", AttemptNo: preBAtt.AttemptNo,
		Kind: store.ArtifactKindGitCommit, Title: "Fixture Commit",
		Host: "local", WorkspaceRoot: fx.repoDir, CommitSHA: fx.headSHA,
	})
	if err != nil {
		t.Fatal(err)
	}

	// prePending: still pending_accept (NOT accepted).
	pendTask, err := fx.st.GetTask(ctx, "iter1", "prePending")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fx.st.UpdateTaskStatus(ctx, "iter1", "prePending", pendTask.Version, domain.TaskPendingAccept, "", "", "test"); err != nil {
		t.Fatal(err)
	}
	pendArt, err := fx.artMgr.Register(ctx, artifacts.RegisterInput{
		IterationID: "iter1", TaskID: "prePending", AttemptNo: 0,
		Kind: store.ArtifactKindLink, Title: "Unaccepted Link", LinkURL: "https://example.com/pending",
	})
	if err != nil {
		t.Fatal(err)
	}

	inputs, err := fx.mgr.GetTaskInputs(ctx, GetTaskInputsRequest{
		IterationID:   "iter1",
		TaskID:        "target",
		BindAttemptNo: 1,
	})
	if err != nil {
		t.Fatalf("GetTaskInputs: %v", err)
	}
	if inputs.HasStaleInputs {
		t.Fatalf("expected fresh inputs, got warnings=%v", inputs.Warnings)
	}
	if len(inputs.Prerequisites) != 2 {
		t.Fatalf("expected 2 accepted direct prerequisites, got %d: %+v", len(inputs.Prerequisites), inputs.Prerequisites)
	}
	if inputs.Prerequisites[0].TaskID != "preA" || inputs.Prerequisites[1].TaskID != "preB" {
		t.Fatalf("unexpected prerequisite order/ids: %+v", inputs.Prerequisites)
	}
	if len(inputs.Prerequisites[0].Artifacts) != 2 {
		t.Fatalf("preA should only expose attempt 2's 2 artifacts (not attempt 1), got %+v", inputs.Prerequisites[0].Artifacts)
	}
	if len(inputs.Excluded) != 1 || inputs.Excluded[0].TaskID != "prePending" || inputs.Excluded[0].Reason != "not_accepted" {
		t.Fatalf("expected prePending excluded as not_accepted, got %+v", inputs.Excluded)
	}

	// Prompt rendering must include summaries & refIds, never full file body.
	promptText := FormatPromptInputs(inputs)
	if !strings.Contains(promptText, specArt.RefID) || !strings.Contains(promptText, "Spec finalized for API v2") {
		t.Fatalf("prompt missing summary or refId:\n%s", promptText)
	}
	if strings.Contains(promptText, "FULL_SPEC_BODY_SECRET_TOKEN") {
		t.Fatalf("prompt must not embed full artifact file content:\n%s", promptText)
	}
	if strings.Contains(promptText, "grandparent") || strings.Contains(promptText, "prePending") {
		t.Fatalf("prompt must not include grandparent or unaccepted prerequisite:\n%s", promptText)
	}

	// On-demand reads succeed for all 4 artifact kinds of accepted direct prerequisites.
	fileRes, err := fx.mgr.ReadArtifact(ctx, ReadArtifactRequest{
		IterationID: "iter1", TaskID: "target", AttemptNo: 1, RefID: specArt.RefID,
	})
	if err != nil || !strings.Contains(fileRes.Content, "FULL_SPEC_BODY_SECRET_TOKEN") {
		t.Fatalf("read file artifact: res=%+v err=%v", fileRes, err)
	}

	linkRes, err := fx.mgr.ReadArtifact(ctx, ReadArtifactRequest{
		IterationID: "iter1", TaskID: "target", AttemptNo: 1, RefID: linkArt.RefID,
	})
	if err != nil || linkRes.LinkURL != "https://example.com/spec" {
		t.Fatalf("read link artifact: res=%+v err=%v", linkRes, err)
	}

	dirListRes, err := fx.mgr.ReadArtifact(ctx, ReadArtifactRequest{
		IterationID: "iter1", TaskID: "target", AttemptNo: 1, RefID: dirArt.RefID,
	})
	if err != nil || len(dirListRes.Entries) != 2 {
		t.Fatalf("list dir artifact: res=%+v err=%v", dirListRes, err)
	}

	dirFileRes, err := fx.mgr.ReadArtifact(ctx, ReadArtifactRequest{
		IterationID: "iter1", TaskID: "target", AttemptNo: 1, RefID: dirArt.RefID, SubPath: "a.txt",
	})
	if err != nil || dirFileRes.Content != "alpha content\n" {
		t.Fatalf("read dir subfile: res=%+v err=%v", dirFileRes, err)
	}

	// Path escape in directory SubPath is refused.
	if _, err := fx.mgr.ReadArtifact(ctx, ReadArtifactRequest{
		IterationID: "iter1", TaskID: "target", AttemptNo: 1, RefID: dirArt.RefID, SubPath: "../out/spec.md",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for escaping subPath, got %v", err)
	}

	commitRes, err := fx.mgr.ReadArtifact(ctx, ReadArtifactRequest{
		IterationID: "iter1", TaskID: "target", AttemptNo: 1, RefID: commitArt.RefID,
	})
	if err != nil || !strings.Contains(commitRes.Content, "initial fixture") {
		t.Fatalf("read git_commit artifact: res=%+v err=%v", commitRes, err)
	}

	// Freshness check passes.
	fresh, err := fx.mgr.CheckFreshness(ctx, CheckFreshnessRequest{
		IterationID: "iter1", TaskID: "target", AttemptNo: 1,
	})
	if err != nil || !fresh.Fresh || len(fresh.Issues) != 0 {
		t.Fatalf("expected fresh report, got %+v err=%v", fresh, err)
	}

	// Rejections: grandparent, unaccepted prerequisite, superseded attempt, cross-iteration.
	if _, err := fx.mgr.ReadArtifact(ctx, ReadArtifactRequest{
		IterationID: "iter1", TaskID: "target", AttemptNo: 1, RefID: gpArt.RefID,
	}); !errors.Is(err, ErrNotDirectPrerequisite) {
		t.Fatalf("expected ErrNotDirectPrerequisite for grandparent ref, got %v", err)
	}
	if _, err := fx.mgr.ReadArtifact(ctx, ReadArtifactRequest{
		IterationID: "iter1", TaskID: "target", AttemptNo: 1, RefID: pendArt.RefID,
	}); !errors.Is(err, ErrStaleHandoff) || !errors.Is(err, ErrPrerequisiteNotAccepted) {
		t.Fatalf("expected ErrStaleHandoff+ErrPrerequisiteNotAccepted, got %v", err)
	}
	if _, err := fx.mgr.ReadArtifact(ctx, ReadArtifactRequest{
		IterationID: "iter1", TaskID: "target", AttemptNo: 1, RefID: oldArt.RefID,
	}); !errors.Is(err, ErrStaleHandoff) || !errors.Is(err, ErrArtifactSuperseded) {
		t.Fatalf("expected ErrStaleHandoff+ErrArtifactSuperseded, got %v", err)
	}

	mustCreateTask(t, fx.st, "iter2", "otherTarget", "Other Iter Target")
	if _, err := fx.mgr.ReadArtifact(ctx, ReadArtifactRequest{
		IterationID: "iter2", TaskID: "otherTarget", RefID: specArt.RefID,
	}); !errors.Is(err, ErrCrossIterationRef) {
		t.Fatalf("expected ErrCrossIterationRef, got %v", err)
	}
}

// I22: reopening an upstream task (and even re-accepting a newer attempt) is visible to downstream
// and blocks stale artifact reads.
func TestUpstreamReopenAndReacceptDetected(t *testing.T) {
	ctx := context.Background()
	fx := setupFixture(t)

	mustCreateTask(t, fx.st, "iter1", "up", "Upstream")
	mustCreateTask(t, fx.st, "iter1", "down", "Downstream")
	if _, err := dag.ApplyUpdate(ctx, fx.st, "iter1", dag.GraphUpdate{
		Add: []dag.EdgeInput{{TaskID: "down", DependsOnTaskID: "up"}},
	}, "evt-dag", "test"); err != nil {
		t.Fatal(err)
	}

	upTask, upAtt1 := mustAcceptTaskWithSummary(t, fx.st, "iter1", "up", "v1 summary")
	art1, err := fx.artMgr.Register(ctx, artifacts.RegisterInput{
		IterationID: "iter1", TaskID: "up", AttemptNo: upAtt1.AttemptNo,
		Kind: store.ArtifactKindFile, Title: "Spec v1",
		Host: "local", WorkspaceRoot: fx.repoDir, RelPath: "out/spec.md",
	})
	if err != nil {
		t.Fatal(err)
	}

	// Downstream binds inputs on attempt 1.
	if _, err := fx.mgr.GetTaskInputs(ctx, GetTaskInputsRequest{
		IterationID: "iter1", TaskID: "down", BindAttemptNo: 1,
	}); err != nil {
		t.Fatal(err)
	}

	// Upstream is reopened.
	if _, err := dag.ReopenTask(ctx, fx.st, "iter1", "up", upTask.Version, "spec changed", "evt-reopen", "human"); err != nil {
		t.Fatalf("reopen upstream: %v", err)
	}

	// Downstream sees stale status via CheckFreshness.
	fresh, err := fx.mgr.CheckFreshness(ctx, CheckFreshnessRequest{
		IterationID: "iter1", TaskID: "down", AttemptNo: 1,
	})
	if err != nil {
		t.Fatal(err)
	}
	if fresh.Fresh || !fresh.NeedsRecheck {
		t.Fatalf("expected stale+needsRecheck after reopen, got %+v", fresh)
	}
	hasReopenIssue := false
	for _, iss := range fresh.Issues {
		if iss.Code == "upstream_reopened" && iss.UpstreamTaskID == "up" {
			hasReopenIssue = true
		}
	}
	if !hasReopenIssue {
		t.Fatalf("expected upstream_reopened issue, got %+v", fresh.Issues)
	}

	// GetTaskInputs excludes reopened upstream and surfaces warning.
	reInputs, err := fx.mgr.GetTaskInputs(ctx, GetTaskInputsRequest{
		IterationID: "iter1", TaskID: "down",
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(reInputs.Prerequisites) != 0 || !reInputs.HasStaleInputs || !reInputs.NeedsRecheck {
		t.Fatalf("expected 0 prereqs and stale+recheck flags, got %+v", reInputs)
	}
	if len(reInputs.Excluded) != 1 || reInputs.Excluded[0].Reason != "reopened" {
		t.Fatalf("expected reopened in excluded, got %+v", reInputs.Excluded)
	}

	// Stale on-demand read is refused.
	if _, err := fx.mgr.ReadArtifact(ctx, ReadArtifactRequest{
		IterationID: "iter1", TaskID: "down", AttemptNo: 1, RefID: art1.RefID,
	}); !errors.Is(err, ErrStaleHandoff) || !errors.Is(err, ErrUpstreamReopened) {
		t.Fatalf("expected ErrStaleHandoff+ErrUpstreamReopened, got %v", err)
	}

	// Upstream is re-executed (attempt 2) and re-accepted.
	_, upAtt2 := mustAcceptTaskWithSummary(t, fx.st, "iter1", "up", "v2 summary")
	if _, err := fx.artMgr.Register(ctx, artifacts.RegisterInput{
		IterationID: "iter1", TaskID: "up", AttemptNo: upAtt2.AttemptNo,
		Kind: store.ArtifactKindFile, Title: "Spec v2",
		Host: "local", WorkspaceRoot: fx.repoDir, RelPath: "out/spec.md",
	}); err != nil {
		t.Fatal(err)
	}

	// Attempt 1's binding STILL detects upstream attempt change and refuses old ref.
	freshAfterReaccept, err := fx.mgr.CheckFreshness(ctx, CheckFreshnessRequest{
		IterationID: "iter1", TaskID: "down", AttemptNo: 1,
	})
	if err != nil {
		t.Fatal(err)
	}
	if freshAfterReaccept.Fresh {
		t.Fatalf("expected stale after upstream re-accepted new attempt, got %+v", freshAfterReaccept)
	}
	hasAttemptChange := false
	for _, iss := range freshAfterReaccept.Issues {
		if iss.Code == "upstream_attempt_changed" {
			hasAttemptChange = true
		}
	}
	if !hasAttemptChange {
		t.Fatalf("expected upstream_attempt_changed issue, got %+v", freshAfterReaccept.Issues)
	}
	if _, err := fx.mgr.ReadArtifact(ctx, ReadArtifactRequest{
		IterationID: "iter1", TaskID: "down", AttemptNo: 1, RefID: art1.RefID,
	}); !errors.Is(err, ErrStaleHandoff) || !errors.Is(err, ErrArtifactSuperseded) {
		t.Fatalf("expected ErrStaleHandoff+ErrArtifactSuperseded, got %v", err)
	}
}

// I22: silently replacing or deleting an upstream artifact is surfaced and blocks reads.
func TestArtifactReplacedOrMissingDetected(t *testing.T) {
	ctx := context.Background()
	fx := setupFixture(t)

	mustCreateTask(t, fx.st, "iter1", "up", "Upstream")
	mustCreateTask(t, fx.st, "iter1", "down", "Downstream")
	if _, err := dag.ApplyUpdate(ctx, fx.st, "iter1", dag.GraphUpdate{
		Add: []dag.EdgeInput{{TaskID: "down", DependsOnTaskID: "up"}},
	}, "evt-dag", "test"); err != nil {
		t.Fatal(err)
	}
	_, upAtt := mustAcceptTaskWithSummary(t, fx.st, "iter1", "up", "summary ok")
	art, err := fx.artMgr.Register(ctx, artifacts.RegisterInput{
		IterationID: "iter1", TaskID: "up", AttemptNo: upAtt.AttemptNo,
		Kind: store.ArtifactKindFile, Title: "Spec",
		Host: "local", WorkspaceRoot: fx.repoDir, RelPath: "out/spec.md",
	})
	if err != nil {
		t.Fatal(err)
	}

	if _, err := fx.mgr.GetTaskInputs(ctx, GetTaskInputsRequest{
		IterationID: "iter1", TaskID: "down", BindAttemptNo: 1,
	}); err != nil {
		t.Fatal(err)
	}

	// Tamper file on disk.
	specPath := filepath.Join(fx.repoDir, "out", "spec.md")
	mustWriteFile(t, specPath, "TAMPERED_CONTENT\n")

	// CheckFreshness detects replacement.
	rep, err := fx.mgr.CheckFreshness(ctx, CheckFreshnessRequest{
		IterationID: "iter1", TaskID: "down", AttemptNo: 1,
	})
	if err != nil || rep.Fresh {
		t.Fatalf("expected stale report for tampered artifact, got %+v err=%v", rep, err)
	}
	if len(rep.Issues) == 0 || rep.Issues[0].Code != "artifact_replaced" {
		t.Fatalf("expected artifact_replaced issue, got %+v", rep.Issues)
	}

	// GetTaskInputs flags NeedsRepair + HasStaleInputs.
	inputs, err := fx.mgr.GetTaskInputs(ctx, GetTaskInputsRequest{
		IterationID: "iter1", TaskID: "down",
	})
	if err != nil {
		t.Fatal(err)
	}
	if !inputs.HasStaleInputs || len(inputs.Prerequisites) != 1 || !inputs.Prerequisites[0].Artifacts[0].NeedsRepair {
		t.Fatalf("expected stale input with NeedsRepair=true, got %+v", inputs)
	}

	// ReadArtifact refuses tampered file.
	if _, err := fx.mgr.ReadArtifact(ctx, ReadArtifactRequest{
		IterationID: "iter1", TaskID: "down", AttemptNo: 1, RefID: art.RefID,
	}); !errors.Is(err, ErrStaleHandoff) || !errors.Is(err, ErrArtifactReplaced) {
		t.Fatalf("expected ErrStaleHandoff+ErrArtifactReplaced, got %v", err)
	}

	// Delete file on disk.
	if err := os.Remove(specPath); err != nil {
		t.Fatal(err)
	}
	repMiss, err := fx.mgr.CheckFreshness(ctx, CheckFreshnessRequest{
		IterationID: "iter1", TaskID: "down", AttemptNo: 1,
	})
	if err != nil || repMiss.Fresh || len(repMiss.Issues) == 0 || repMiss.Issues[0].Code != "artifact_missing" {
		t.Fatalf("expected artifact_missing issue, got %+v err=%v", repMiss, err)
	}
	if _, err := fx.mgr.ReadArtifact(ctx, ReadArtifactRequest{
		IterationID: "iter1", TaskID: "down", AttemptNo: 1, RefID: art.RefID,
	}); !errors.Is(err, ErrStaleHandoff) || !errors.Is(err, ErrArtifactMissing) {
		t.Fatalf("expected ErrStaleHandoff+ErrArtifactMissing, got %v", err)
	}
}

// I22: summary length is capped by UTF-8 runes and truncation is explicitly marked.
func TestSummaryTruncationExplicitNotice(t *testing.T) {
	ctx := context.Background()
	fx := setupFixture(t)

	mustCreateTask(t, fx.st, "iter1", "up", "Upstream")
	mustCreateTask(t, fx.st, "iter1", "down", "Downstream")
	if _, err := dag.ApplyUpdate(ctx, fx.st, "iter1", dag.GraphUpdate{
		Add: []dag.EdgeInput{{TaskID: "down", DependsOnTaskID: "up"}},
	}, "evt-dag", "test"); err != nil {
		t.Fatal(err)
	}

	longSummary := strings.Repeat("这是很长的中文摘要内容ABC", 15) // 210 runes
	mustAcceptTaskWithSummary(t, fx.st, "iter1", "up", longSummary)

	in, err := fx.mgr.GetTaskInputs(ctx, GetTaskInputsRequest{
		IterationID:     "iter1",
		TaskID:          "down",
		MaxSummaryRunes: 60,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(in.Prerequisites) != 1 {
		t.Fatalf("expected 1 prerequisite, got %d", len(in.Prerequisites))
	}
	p := in.Prerequisites[0]
	if !p.SummaryTruncated {
		t.Fatal("expected SummaryTruncated=true")
	}
	if p.SummaryOriginalRunes != utf8.RuneCountInString(longSummary) {
		t.Fatalf("SummaryOriginalRunes = %d, want %d", p.SummaryOriginalRunes, utf8.RuneCountInString(longSummary))
	}
	if !utf8.ValidString(p.Summary) {
		t.Fatalf("truncated summary is not valid UTF-8: %q", p.Summary)
	}
	if got := utf8.RuneCountInString(p.Summary); got > 60 {
		t.Fatalf("truncated summary rune len = %d, want <= 60 (%q)", got, p.Summary)
	}
	if !strings.Contains(p.Summary, "truncated") || p.TruncationNote == "" {
		t.Fatalf("expected explicit truncation notice in summary=%q note=%q", p.Summary, p.TruncationNote)
	}

	// Tiny limit still preserves valid UTF-8 and puts truncation note in prompt output.
	tiny, err := fx.mgr.GetTaskInputs(ctx, GetTaskInputsRequest{
		IterationID:     "iter1",
		TaskID:          "down",
		MaxSummaryRunes: 8,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !tiny.Prerequisites[0].SummaryTruncated || utf8.RuneCountInString(tiny.Prerequisites[0].Summary) != 8 {
		t.Fatalf("unexpected tiny truncation: %+v", tiny.Prerequisites[0])
	}
	prompt := FormatPromptInputs(tiny)
	if !strings.Contains(prompt, "truncated") {
		t.Fatalf("expected truncation notice in formatted prompt:\n%s", prompt)
	}
}
