package gitrecord_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/gitrecord"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/worktree"
)

// realGitWorkspaceClient executes real git commands inside temp repositories while enforcing
// the exact subcommand allowlist from src/daemon/plugins/workspace.ts.
type realGitWorkspaceClient struct {
	roots map[string]string
	seq   int
}

var gatewayAllowedGitSubcommands = map[string]bool{
	"rev-parse":        true,
	"status":           true,
	"diff":             true,
	"log":              true,
	"show":             true,
	"ls-files":         true,
	"ls-tree":          true,
	"cat-file":         true,
	"branch":           true,
	"symbolic-ref":     true,
	"for-each-ref":     true,
	"merge-base":       true,
	"check-ref-format": true,
	"show-ref":         true,
	"worktree":         true,
	"rev-list":         true,
}

func newRealGitWorkspaceClient() *realGitWorkspaceClient {
	return &realGitWorkspaceClient{roots: make(map[string]string)}
}

func (c *realGitWorkspaceClient) Open(_ context.Context, params gatewayplugin.WorkspaceOpenParams) (gatewayplugin.WorkspaceOpenResult, error) {
	c.seq++
	ref := fmt.Sprintf("ws_%d", c.seq)
	c.roots[ref] = params.Root
	return gatewayplugin.WorkspaceOpenResult{
		WorkspaceRef: ref,
		Host:         params.Host,
		Root:         params.Root,
	}, nil
}

func (c *realGitWorkspaceClient) Close(_ context.Context, params gatewayplugin.WorkspaceCloseParams) (gatewayplugin.WorkspaceCloseResult, error) {
	delete(c.roots, params.WorkspaceRef)
	return gatewayplugin.WorkspaceCloseResult{Closed: true}, nil
}

func (c *realGitWorkspaceClient) Stat(_ context.Context, params gatewayplugin.WorkspaceStatParams) (gatewayplugin.WorkspaceStatResult, error) {
	root, ok := c.roots[params.WorkspaceRef]
	if !ok {
		return gatewayplugin.WorkspaceStatResult{}, errors.New("workspace not open")
	}
	full := filepath.Join(root, filepath.FromSlash(params.Path))
	info, err := os.Stat(full)
	if errors.Is(err, os.ErrNotExist) {
		return gatewayplugin.WorkspaceStatResult{Exists: false}, nil
	}
	if err != nil {
		return gatewayplugin.WorkspaceStatResult{}, err
	}
	isDir := info.IsDir()
	size := info.Size()
	return gatewayplugin.WorkspaceStatResult{
		Exists: true,
		Dir:    &isDir,
		Size:   &size,
	}, nil
}

func (c *realGitWorkspaceClient) ListDir(_ context.Context, _ gatewayplugin.WorkspaceListDirParams) (gatewayplugin.WorkspaceListDirResult, error) {
	return gatewayplugin.WorkspaceListDirResult{}, errors.New("not implemented in test")
}

func (c *realGitWorkspaceClient) ReadFile(_ context.Context, _ gatewayplugin.WorkspaceReadFileParams) (gatewayplugin.WorkspaceReadFileResult, error) {
	return gatewayplugin.WorkspaceReadFileResult{}, errors.New("not implemented in test")
}

func (c *realGitWorkspaceClient) Git(ctx context.Context, params gatewayplugin.WorkspaceGitParams) (gatewayplugin.WorkspaceGitResult, error) {
	root, ok := c.roots[params.WorkspaceRef]
	if !ok {
		return gatewayplugin.WorkspaceGitResult{}, errors.New("workspace not open")
	}
	if len(params.Args) == 0 || !gatewayAllowedGitSubcommands[params.Args[0]] {
		return gatewayplugin.WorkspaceGitResult{}, fmt.Errorf("disallowed git subcommand: %v", params.Args)
	}
	cwd := root
	if strings.TrimSpace(params.Cwd) != "" && params.Cwd != "." {
		cwd = filepath.Join(root, filepath.FromSlash(params.Cwd))
	}
	argv := append([]string{"-c", "core.hooksPath=/dev/null"}, params.Args...)
	cmd := exec.CommandContext(ctx, "git", argv...)
	cmd.Dir = cwd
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
	return gatewayplugin.WorkspaceGitResult{
		ExitCode: &code,
		Stdout:   stdout.String(),
		Stderr:   stderr.String(),
	}, nil
}

func runGitCmd(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(),
		"GIT_AUTHOR_NAME=Test User",
		"GIT_AUTHOR_EMAIL=test@example.com",
		"GIT_COMMITTER_NAME=Test User",
		"GIT_COMMITTER_EMAIL=test@example.com",
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v in %s failed: %v\n%s", args, dir, err, string(out))
	}
	return strings.TrimSpace(string(out))
}

func writeFile(t *testing.T, dir, rel, content string) {
	t.Helper()
	full := filepath.Join(dir, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", full, err)
	}
	if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
		t.Fatalf("write %s: %v", full, err)
	}
}

func initTestRepo(t *testing.T) (string, string) {
	t.Helper()
	repoDir := filepath.Join(t.TempDir(), "repo")
	if err := os.MkdirAll(repoDir, 0o755); err != nil {
		t.Fatalf("mkdir repo: %v", err)
	}
	runGitCmd(t, repoDir, "init", "-b", "main")
	writeFile(t, repoDir, "README.md", "initial\n")
	writeFile(t, repoDir, "plugins/iteration/base.go", "package base\n")
	runGitCmd(t, repoDir, "add", ".")
	runGitCmd(t, repoDir, "commit", "-m", "initial commit")
	baseSHA := runGitCmd(t, repoDir, "rev-parse", "HEAD")
	return repoDir, baseSHA
}

func setupStoreWithTasks(t *testing.T, dataDir, iterID string, taskIDs ...string) *store.Store {
	t.Helper()
	ctx := context.Background()
	st, err := store.Open(ctx, dataDir)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	_, err = st.CreateIteration(ctx, domain.Iteration{
		ID:               iterID,
		Title:            "I20 Test Iteration",
		Direction:        "Record git baselines and scope",
		Status:           domain.IterationRunning,
		MaxConcurrency:   2,
		VerificationMode: domain.VerifyAll,
	}, "ev_init_"+iterID, "test")
	if err != nil {
		t.Fatalf("create iteration: %v", err)
	}
	for i, tid := range taskIDs {
		_, _, err = st.CreateTask(ctx, domain.Task{
			IterationID: iterID,
			ID:          tid,
			Title:       "Task " + tid,
			Kind:        domain.TaskKindComplete,
			Source:      domain.SourceManual,
			Priority:    10 - i,
			Status:      domain.TaskRunning,
		}, "ev_task_"+iterID+"_"+tid, "test")
		if err != nil {
			t.Fatalf("create task %s: %v", tid, err)
		}
	}
	return st
}

func hasViolation(vs []gitrecord.Violation, code gitrecord.ViolationCode) bool {
	for _, v := range vs {
		if v.Code == code {
			return true
		}
	}
	return false
}

func TestCapture_AuthoritativeGitIgnoresAgentSelfReport(t *testing.T) {
	ctx := context.Background()
	repoDir, baseSHA := initTestRepo(t)
	st := setupStoreWithTasks(t, t.TempDir(), "iter-1", "task-1")
	defer func() { _ = st.Close() }()

	ws := newRealGitWorkspaceClient()
	wtMgr := worktree.NewManager(st, ws)
	recMgr := gitrecord.NewManager(st, ws)

	_, err := recMgr.SetScopePolicy(ctx, gitrecord.ScopePolicy{
		IterationID:  "iter-1",
		TargetRef:    "main",
		AllowedPaths: []string{"plugins/iteration/**"},
	})
	if err != nil {
		t.Fatalf("SetScopePolicy: %v", err)
	}

	wt, err := wtMgr.Create(ctx, worktree.CreateInput{
		IterationID: "iter-1",
		TaskID:      "task-1",
		AttemptNo:   1,
		Host:        "local",
		RepoRoot:    repoDir,
		BaseRef:     "main",
	})
	if err != nil {
		t.Fatalf("worktree.Create: %v", err)
	}

	writeFile(t, wt.WorktreeAbs, "plugins/iteration/feature.go", "package feature\n")
	runGitCmd(t, wt.WorktreeAbs, "add", "plugins/iteration/feature.go")
	runGitCmd(t, wt.WorktreeAbs, "commit", "-m", "feat: add feature")
	realHead := runGitCmd(t, wt.WorktreeAbs, "rev-parse", "HEAD")

	// Agent fabricates a fake commit SHA; Capture must ignore it and use real git output.
	rec, err := recMgr.Capture(ctx, gitrecord.CaptureInput{
		IterationID:     "iter-1",
		TaskID:          "task-1",
		AttemptNo:       1,
		ReportedCommits: []string{"deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"},
	})
	if err != nil {
		t.Fatalf("Capture: %v", err)
	}

	if rec.BaseCommit != baseSHA {
		t.Fatalf("expected BaseCommit %s, got %s", baseSHA, rec.BaseCommit)
	}
	if rec.HeadCommit != realHead {
		t.Fatalf("expected HeadCommit %s, got %s", realHead, rec.HeadCommit)
	}
	if len(rec.Commits) != 1 || rec.Commits[0].SHA != realHead {
		t.Fatalf("expected 1 real commit %s, got %+v", realHead, rec.Commits)
	}
	if len(rec.ChangedFiles) != 1 || rec.ChangedFiles[0] != "plugins/iteration/feature.go" {
		t.Fatalf("unexpected changed files: %+v", rec.ChangedFiles)
	}
	if !rec.ReportedMismatch {
		t.Fatalf("expected ReportedMismatch=true when agent self-reported fake SHA")
	}
	if !rec.BaselineIntact || rec.BaselineDrifted {
		t.Fatalf("expected intact undrifted baseline, got intact=%v drifted=%v", rec.BaselineIntact, rec.BaselineDrifted)
	}
	if !rec.DirectAcceptAllowed || rec.PreserveWorktree || len(rec.Violations) != 0 {
		t.Fatalf("expected clean record eligible for direct accept, got allowed=%v preserve=%v violations=%+v",
			rec.DirectAcceptAllowed, rec.PreserveWorktree, rec.Violations)
	}
}

func TestCapture_RejectsUncommittedAndOutOfScopeAndPreservesWorktree(t *testing.T) {
	ctx := context.Background()
	repoDir, _ := initTestRepo(t)
	st := setupStoreWithTasks(t, t.TempDir(), "iter-2", "task-1")
	defer func() { _ = st.Close() }()

	ws := newRealGitWorkspaceClient()
	wtMgr := worktree.NewManager(st, ws)
	recMgr := gitrecord.NewManager(st, ws)

	_, err := recMgr.SetScopePolicy(ctx, gitrecord.ScopePolicy{
		IterationID:  "iter-2",
		TargetRef:    "main",
		AllowedPaths: []string{"plugins/iteration/**"},
		DeniedPaths:  []string{"plugins/iteration/secret/**"},
	})
	if err != nil {
		t.Fatalf("SetScopePolicy: %v", err)
	}

	wt, err := wtMgr.Create(ctx, worktree.CreateInput{
		IterationID: "iter-2",
		TaskID:      "task-1",
		AttemptNo:   1,
		Host:        "local",
		RepoRoot:    repoDir,
		BaseRef:     "main",
	})
	if err != nil {
		t.Fatalf("worktree.Create: %v", err)
	}

	// Commit one allowed file and one out-of-scope file + one denied file.
	writeFile(t, wt.WorktreeAbs, "plugins/iteration/ok.go", "package ok\n")
	writeFile(t, wt.WorktreeAbs, "plugins/iteration/secret/key.txt", "nope\n")
	writeFile(t, wt.WorktreeAbs, "src/core/outside.ts", "export const x = 1;\n")
	runGitCmd(t, wt.WorktreeAbs, "add", ".")
	runGitCmd(t, wt.WorktreeAbs, "commit", "-m", "commit with out-of-scope edits")

	// Also leave staged, unstaged, and untracked uncommitted changes.
	writeFile(t, wt.WorktreeAbs, "plugins/iteration/staged.go", "package staged\n")
	runGitCmd(t, wt.WorktreeAbs, "add", "plugins/iteration/staged.go")
	writeFile(t, wt.WorktreeAbs, "plugins/iteration/ok.go", "package ok // modified\n")
	writeFile(t, wt.WorktreeAbs, "plugins/iteration/untracked.tmp", "temp\n")

	rec, err := recMgr.Capture(ctx, gitrecord.CaptureInput{
		IterationID: "iter-2",
		TaskID:      "task-1",
		AttemptNo:   1,
	})
	if err != nil {
		t.Fatalf("Capture: %v", err)
	}

	if rec.DirectAcceptAllowed {
		t.Fatalf("expected DirectAcceptAllowed=false for uncommitted + out-of-scope changes")
	}
	if !rec.PreserveWorktree {
		t.Fatalf("expected PreserveWorktree=true so rework context stays intact")
	}
	if !hasViolation(rec.Violations, gitrecord.ViolationUncommittedChanges) {
		t.Fatalf("expected uncommitted_changes violation, got %+v", rec.Violations)
	}
	if !hasViolation(rec.Violations, gitrecord.ViolationOutOfScope) {
		t.Fatalf("expected out_of_scope violation, got %+v", rec.Violations)
	}
	if len(rec.UncommittedFiles) != 3 {
		t.Fatalf("expected 3 uncommitted files (staged, unstaged, untracked), got %+v", rec.UncommittedFiles)
	}
	expectedOutOfScope := map[string]bool{
		"plugins/iteration/secret/key.txt": true,
		"src/core/outside.ts":              true,
	}
	if len(rec.OutOfScopeFiles) != len(expectedOutOfScope) {
		t.Fatalf("expected out-of-scope %v, got %v", expectedOutOfScope, rec.OutOfScopeFiles)
	}
	for _, p := range rec.OutOfScopeFiles {
		if !expectedOutOfScope[p] {
			t.Fatalf("unexpected out-of-scope path %q", p)
		}
	}

	// Verify worktree directory is still preserved on disk.
	if _, statErr := os.Stat(wt.WorktreeAbs); statErr != nil {
		t.Fatalf("expected worktree to remain preserved for rework, stat err: %v", statErr)
	}

	// C4d VerifyForMerge must also reject direct acceptance.
	ver, err := recMgr.VerifyForMerge(ctx, gitrecord.VerifyInput{
		IterationID: "iter-2",
		TaskID:      "task-1",
		AttemptNo:   1,
	})
	if err != nil {
		t.Fatalf("VerifyForMerge: %v", err)
	}
	if ver.Allowed || !ver.ReworkRequired || !ver.PreserveWorktree {
		t.Fatalf("expected VerifyForMerge rejection with preserveWorktree, got %+v", ver)
	}
}

func TestCapture_DetectsRewrittenBaselineHistory(t *testing.T) {
	ctx := context.Background()
	repoDir, _ := initTestRepo(t)
	st := setupStoreWithTasks(t, t.TempDir(), "iter-3", "task-1")
	defer func() { _ = st.Close() }()

	ws := newRealGitWorkspaceClient()
	wtMgr := worktree.NewManager(st, ws)
	recMgr := gitrecord.NewManager(st, ws)

	wt, err := wtMgr.Create(ctx, worktree.CreateInput{
		IterationID: "iter-3",
		TaskID:      "task-1",
		AttemptNo:   1,
		Host:        "local",
		RepoRoot:    repoDir,
		BaseRef:     "main",
	})
	if err != nil {
		t.Fatalf("worktree.Create: %v", err)
	}

	// Rewrite baseline history by amending the baseline commit itself.
	writeFile(t, wt.WorktreeAbs, "plugins/iteration/base.go", "package base // amended\n")
	runGitCmd(t, wt.WorktreeAbs, "add", "plugins/iteration/base.go")
	runGitCmd(t, wt.WorktreeAbs, "commit", "--amend", "-m", "rewritten baseline")

	rec, err := recMgr.Capture(ctx, gitrecord.CaptureInput{
		IterationID: "iter-3",
		TaskID:      "task-1",
		AttemptNo:   1,
	})
	if err != nil {
		t.Fatalf("Capture: %v", err)
	}

	if rec.BaselineIntact {
		t.Fatalf("expected BaselineIntact=false after amending baseline commit")
	}
	if rec.DirectAcceptAllowed || !rec.PreserveWorktree {
		t.Fatalf("expected direct accept rejected & worktree preserved, got allowed=%v preserve=%v",
			rec.DirectAcceptAllowed, rec.PreserveWorktree)
	}
	if !hasViolation(rec.Violations, gitrecord.ViolationBaselineRewritten) {
		t.Fatalf("expected baseline_rewritten violation, got %+v", rec.Violations)
	}
}

func TestCapture_ConcurrentTasksHaveIndependentBaselinesAndDriftDetection(t *testing.T) {
	ctx := context.Background()
	repoDir, base1 := initTestRepo(t)
	st := setupStoreWithTasks(t, t.TempDir(), "iter-4", "task-a", "task-b")
	defer func() { _ = st.Close() }()

	ws := newRealGitWorkspaceClient()
	wtMgr := worktree.NewManager(st, ws)
	recMgr := gitrecord.NewManager(st, ws)

	// Task A starts at base1.
	wtA, err := wtMgr.Create(ctx, worktree.CreateInput{
		IterationID: "iter-4",
		TaskID:      "task-a",
		AttemptNo:   1,
		Host:        "local",
		RepoRoot:    repoDir,
		BaseRef:     "main",
	})
	if err != nil {
		t.Fatalf("create wtA: %v", err)
	}

	// Main advances to base2 before Task B starts.
	writeFile(t, repoDir, "README.md", "main advanced\n")
	runGitCmd(t, repoDir, "add", "README.md")
	runGitCmd(t, repoDir, "commit", "-m", "advance main to base2")
	base2 := runGitCmd(t, repoDir, "rev-parse", "HEAD")
	if base2 == base1 {
		t.Fatalf("expected distinct base commits")
	}

	// Task B starts concurrently at base2.
	wtB, err := wtMgr.Create(ctx, worktree.CreateInput{
		IterationID: "iter-4",
		TaskID:      "task-b",
		AttemptNo:   1,
		Host:        "local",
		RepoRoot:    repoDir,
		BaseRef:     "main",
	})
	if err != nil {
		t.Fatalf("create wtB: %v", err)
	}

	writeFile(t, wtA.WorktreeAbs, "plugins/iteration/a.go", "package a\n")
	runGitCmd(t, wtA.WorktreeAbs, "add", "plugins/iteration/a.go")
	runGitCmd(t, wtA.WorktreeAbs, "commit", "-m", "task A commit")

	writeFile(t, wtB.WorktreeAbs, "plugins/iteration/b.go", "package b\n")
	runGitCmd(t, wtB.WorktreeAbs, "add", "plugins/iteration/b.go")
	runGitCmd(t, wtB.WorktreeAbs, "commit", "-m", "task B commit")

	forbidDrift := true
	recA, err := recMgr.Capture(ctx, gitrecord.CaptureInput{
		IterationID:         "iter-4",
		TaskID:              "task-a",
		AttemptNo:           1,
		ForbidBaselineDrift: &forbidDrift,
	})
	if err != nil {
		t.Fatalf("capture A: %v", err)
	}
	recB, err := recMgr.Capture(ctx, gitrecord.CaptureInput{
		IterationID:         "iter-4",
		TaskID:              "task-b",
		AttemptNo:           1,
		ForbidBaselineDrift: &forbidDrift,
	})
	if err != nil {
		t.Fatalf("capture B: %v", err)
	}

	if recA.BaseCommit != base1 || recB.BaseCommit != base2 {
		t.Fatalf("expected independent baselines (%s vs %s), got A=%s B=%s", base1, base2, recA.BaseCommit, recB.BaseCommit)
	}
	if !recA.BaselineDrifted || recA.TargetRefCommit != base2 {
		t.Fatalf("expected Task A to detect drift to %s, got drifted=%v target=%s", base2, recA.BaselineDrifted, recA.TargetRefCommit)
	}
	if recA.DirectAcceptAllowed || !hasViolation(recA.Violations, gitrecord.ViolationBaselineDrifted) {
		t.Fatalf("expected Task A rejected when forbidBaselineDrift=true, got %+v", recA.Violations)
	}
	if recB.BaselineDrifted || !recB.DirectAcceptAllowed {
		t.Fatalf("expected Task B undrifted and allowed, got drifted=%v allowed=%v violations=%+v",
			recB.BaselineDrifted, recB.DirectAcceptAllowed, recB.Violations)
	}
	if len(recA.ChangedFiles) != 1 || recA.ChangedFiles[0] != "plugins/iteration/a.go" {
		t.Fatalf("Task A changed files contaminated: %+v", recA.ChangedFiles)
	}
	if len(recB.ChangedFiles) != 1 || recB.ChangedFiles[0] != "plugins/iteration/b.go" {
		t.Fatalf("Task B changed files contaminated: %+v", recB.ChangedFiles)
	}
}

func TestPersistenceAcrossRestartAndLiveRecheckCatchesSilentMutation(t *testing.T) {
	ctx := context.Background()
	repoDir, baseSHA := initTestRepo(t)
	dataDir := t.TempDir()
	st := setupStoreWithTasks(t, dataDir, "iter-5", "task-1")

	ws := newRealGitWorkspaceClient()
	wtMgr := worktree.NewManager(st, ws)
	recMgr := gitrecord.NewManager(st, ws)

	_, err := recMgr.SetScopePolicy(ctx, gitrecord.ScopePolicy{
		IterationID:  "iter-5",
		TargetRef:    "main",
		AllowedPaths: []string{"plugins/iteration/**"},
	})
	if err != nil {
		t.Fatalf("SetScopePolicy: %v", err)
	}

	wt, err := wtMgr.Create(ctx, worktree.CreateInput{
		IterationID: "iter-5",
		TaskID:      "task-1",
		AttemptNo:   1,
		Host:        "local",
		RepoRoot:    repoDir,
		BaseRef:     "main",
	})
	if err != nil {
		t.Fatalf("worktree.Create: %v", err)
	}

	writeFile(t, wt.WorktreeAbs, "plugins/iteration/clean.go", "package clean\n")
	runGitCmd(t, wt.WorktreeAbs, "add", "plugins/iteration/clean.go")
	runGitCmd(t, wt.WorktreeAbs, "commit", "-m", "clean change")

	captured, err := recMgr.Capture(ctx, gitrecord.CaptureInput{
		IterationID: "iter-5",
		TaskID:      "task-1",
		AttemptNo:   1,
	})
	if err != nil {
		t.Fatalf("Capture: %v", err)
	}
	if !captured.DirectAcceptAllowed {
		t.Fatalf("expected initial capture clean, got violations=%+v", captured.Violations)
	}

	// Simulate gateway/plugin restart: close DB and reopen from the same dataDir.
	if err := st.Close(); err != nil {
		t.Fatalf("close store: %v", err)
	}
	st2, err := store.Open(ctx, dataDir)
	if err != nil {
		t.Fatalf("reopen store: %v", err)
	}
	defer func() { _ = st2.Close() }()

	recMgr2 := gitrecord.NewManager(st2, ws)
	loaded, err := recMgr2.Get(ctx, "iter-5", "task-1", 1)
	if err != nil {
		t.Fatalf("Get after restart: %v", err)
	}
	if loaded.BaseCommit != baseSHA || loaded.HeadCommit != captured.HeadCommit || len(loaded.Commits) != 1 {
		t.Fatalf("record did not survive restart intact: %+v", loaded)
	}

	// Before any mutation, VerifyForMerge with version binding passes.
	okRes, err := recMgr2.VerifyForMerge(ctx, gitrecord.VerifyInput{
		IterationID:           "iter-5",
		TaskID:                "task-1",
		AttemptNo:             1,
		ExpectedRecordVersion: loaded.RecordVersion,
		ExpectedHeadCommit:    loaded.HeadCommit,
		ExpectedTargetCommit:  baseSHA,
	})
	if err != nil {
		t.Fatalf("VerifyForMerge before mutation: %v", err)
	}
	if !okRes.Allowed || !okRes.LiveChecked {
		t.Fatalf("expected VerifyForMerge to pass before mutation, got %+v", okRes)
	}

	// Now silently mutate the worktree after capture (new out-of-scope commit + dirty file).
	writeFile(t, wt.WorktreeAbs, "src/silent.ts", "export const sneaky = true;\n")
	runGitCmd(t, wt.WorktreeAbs, "add", "src/silent.ts")
	runGitCmd(t, wt.WorktreeAbs, "commit", "-m", "sneaky post-capture commit")
	writeFile(t, wt.WorktreeAbs, "plugins/iteration/dirty.tmp", "dirty\n")

	rejected, err := recMgr2.VerifyForMerge(ctx, gitrecord.VerifyInput{
		IterationID: "iter-5",
		TaskID:      "task-1",
		AttemptNo:   1,
	})
	if err != nil {
		t.Fatalf("VerifyForMerge after silent mutation: %v", err)
	}
	if rejected.Allowed || !rejected.ReworkRequired || !rejected.PreserveWorktree {
		t.Fatalf("expected VerifyForMerge to reject silent mutation, got %+v", rejected)
	}
	if !hasViolation(rejected.Violations, gitrecord.ViolationHeadMismatch) ||
		!hasViolation(rejected.Violations, gitrecord.ViolationOutOfScope) ||
		!hasViolation(rejected.Violations, gitrecord.ViolationUncommittedChanges) {
		t.Fatalf("expected head_mismatch + out_of_scope + uncommitted_changes, got %+v", rejected.Violations)
	}
}

func TestScopePolicy_RejectsInvalidPatterns(t *testing.T) {
	ctx := context.Background()
	st := setupStoreWithTasks(t, t.TempDir(), "iter-6", "task-1")
	defer func() { _ = st.Close() }()

	recMgr := gitrecord.NewManager(st, newRealGitWorkspaceClient())

	if _, err := recMgr.SetScopePolicy(ctx, gitrecord.ScopePolicy{
		IterationID:  "iter-6",
		AllowedPaths: []string{"../escape/**"},
	}); !errors.Is(err, gitrecord.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for parent traversal pattern, got %v", err)
	}

	if _, err := recMgr.SetScopePolicy(ctx, gitrecord.ScopePolicy{
		IterationID:  "iter-6",
		AllowedPaths: []string{"/etc/passwd"},
	}); !errors.Is(err, gitrecord.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for absolute path pattern, got %v", err)
	}
}

func TestCapture_ReworkAttemptReusesAttempt1Worktree(t *testing.T) {
	ctx := context.Background()
	repoDir, baseSHA := initTestRepo(t)
	st := setupStoreWithTasks(t, t.TempDir(), "iter-rework", "task-1")
	defer func() { _ = st.Close() }()

	ws := newRealGitWorkspaceClient()
	wtMgr := worktree.NewManager(st, ws)
	recMgr := gitrecord.NewManager(st, ws)

	wt, err := wtMgr.Create(ctx, worktree.CreateInput{
		IterationID: "iter-rework",
		TaskID:      "task-1",
		AttemptNo:   1,
		Host:        "local",
		RepoRoot:    repoDir,
		BaseRef:     "main",
	})
	if err != nil {
		t.Fatalf("worktree.Create: %v", err)
	}

	writeFile(t, wt.WorktreeAbs, "rework.txt", "attempt 1\n")
	runGitCmd(t, wt.WorktreeAbs, "add", "rework.txt")
	runGitCmd(t, wt.WorktreeAbs, "commit", "-m", "feat: attempt 1")

	writeFile(t, wt.WorktreeAbs, "rework.txt", "attempt 2\n")
	runGitCmd(t, wt.WorktreeAbs, "add", "rework.txt")
	runGitCmd(t, wt.WorktreeAbs, "commit", "-m", "fix: attempt 2")
	head2 := runGitCmd(t, wt.WorktreeAbs, "rev-parse", "HEAD")

	rec, err := recMgr.Capture(ctx, gitrecord.CaptureInput{
		IterationID: "iter-rework",
		TaskID:      "task-1",
		AttemptNo:   2,
	})
	if err != nil {
		t.Fatalf("Capture(attempt=2): %v", err)
	}
	if rec.WorktreeID != wt.ID || rec.BaseCommit != baseSHA || rec.HeadCommit != head2 {
		t.Fatalf("unexpected capture for reused worktree: %+v", rec)
	}
}
