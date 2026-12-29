package landing

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/acceptance"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/gitrecord"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
	"github.com/noir017/fleetherd/plugins/iteration/internal/worktree"
)

type realWorkspaceClient struct {
	mu      sync.Mutex
	nextRef int
	handles map[string]string
	onGit   func(gatewayplugin.WorkspaceGitParams)
}

func newRealWorkspaceClient() *realWorkspaceClient {
	return &realWorkspaceClient{handles: map[string]string{}}
}

func (c *realWorkspaceClient) Open(_ context.Context, params gatewayplugin.WorkspaceOpenParams) (gatewayplugin.WorkspaceOpenResult, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.nextRef++
	ref := fmt.Sprintf("ws_%d", c.nextRef)
	c.handles[ref] = params.Root
	return gatewayplugin.WorkspaceOpenResult{WorkspaceRef: ref, Host: params.Host, Root: params.Root}, nil
}

func (c *realWorkspaceClient) Close(_ context.Context, params gatewayplugin.WorkspaceCloseParams) (gatewayplugin.WorkspaceCloseResult, error) {
	c.mu.Lock()
	delete(c.handles, params.WorkspaceRef)
	c.mu.Unlock()
	return gatewayplugin.WorkspaceCloseResult{Closed: true}, nil
}

func (c *realWorkspaceClient) rootOf(ref string) (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	r, ok := c.handles[ref]
	if !ok {
		return "", fmt.Errorf("unknown workspaceRef %s", ref)
	}
	return r, nil
}

func (c *realWorkspaceClient) Stat(_ context.Context, params gatewayplugin.WorkspaceStatParams) (gatewayplugin.WorkspaceStatResult, error) {
	root, err := c.rootOf(params.WorkspaceRef)
	if err != nil {
		return gatewayplugin.WorkspaceStatResult{}, err
	}
	full := filepath.Join(root, params.Path)
	st, err := os.Stat(full)
	if os.IsNotExist(err) {
		return gatewayplugin.WorkspaceStatResult{Exists: false}, nil
	}
	if err != nil {
		return gatewayplugin.WorkspaceStatResult{}, err
	}
	isDir := st.IsDir()
	size := st.Size()
	return gatewayplugin.WorkspaceStatResult{Exists: true, Dir: &isDir, Size: &size}, nil
}

func (c *realWorkspaceClient) ListDir(_ context.Context, _ gatewayplugin.WorkspaceListDirParams) (gatewayplugin.WorkspaceListDirResult, error) {
	return gatewayplugin.WorkspaceListDirResult{}, nil
}

func (c *realWorkspaceClient) ReadFile(_ context.Context, params gatewayplugin.WorkspaceReadFileParams) (gatewayplugin.WorkspaceReadFileResult, error) {
	root, err := c.rootOf(params.WorkspaceRef)
	if err != nil {
		return gatewayplugin.WorkspaceReadFileResult{}, err
	}
	b, err := os.ReadFile(filepath.Join(root, params.Path))
	if err != nil {
		return gatewayplugin.WorkspaceReadFileResult{}, err
	}
	return gatewayplugin.WorkspaceReadFileResult{Content: string(b)}, nil
}

func (c *realWorkspaceClient) Git(ctx context.Context, params gatewayplugin.WorkspaceGitParams) (gatewayplugin.WorkspaceGitResult, error) {
	root, err := c.rootOf(params.WorkspaceRef)
	if err != nil {
		return gatewayplugin.WorkspaceGitResult{}, err
	}
	c.mu.Lock()
	onGit := c.onGit
	c.mu.Unlock()
	if onGit != nil {
		onGit(params)
	}
	cwd := root
	if params.Cwd != "" && params.Cwd != "." {
		cwd = filepath.Join(root, params.Cwd)
	}
	args := append([]string{"-c", "core.hooksPath=/dev/null"}, params.Args...)
	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.Dir = cwd
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err = cmd.Run()
	code := 0
	if err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			code = ee.ExitCode()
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

func (c *realWorkspaceClient) Exec(ctx context.Context, params gatewayplugin.WorkspaceExecParams) (gatewayplugin.WorkspaceExecReceipt, error) {
	root, err := c.rootOf(params.WorkspaceRef)
	if err != nil {
		return gatewayplugin.WorkspaceExecReceipt{}, err
	}
	cwd := root
	if params.Cwd != "" && params.Cwd != "." {
		cwd = filepath.Join(root, params.Cwd)
	}
	cmd := exec.CommandContext(ctx, "bash", "-lc", params.Command)
	cmd.Dir = cwd
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	err = cmd.Run()
	code := 0
	status := gatewayplugin.WorkspaceExecStatusCompleted
	if err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			code = ee.ExitCode()
			status = gatewayplugin.WorkspaceExecStatusFailed
		} else {
			return gatewayplugin.WorkspaceExecReceipt{}, err
		}
	}
	return gatewayplugin.WorkspaceExecReceipt{
		Status:   status,
		ExitCode: &code,
		Tail:     out.String(),
	}, nil
}

func runGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v in %s failed: %v\n%s", args, dir, err, string(out))
	}
	return strings.TrimSpace(string(out))
}

func setupTestRepoAndStore(t *testing.T) (string, *store.Store, *realWorkspaceClient, *worktree.Manager, *gitrecord.Manager) {
	t.Helper()
	tmp := t.TempDir()
	repo := filepath.Join(tmp, "repo")
	if err := os.MkdirAll(repo, 0o755); err != nil {
		t.Fatal(err)
	}
	runGit(t, repo, "init", "-b", "main")
	runGit(t, repo, "config", "user.email", "test@example.com")
	runGit(t, repo, "config", "user.name", "Test User")
	if err := os.WriteFile(filepath.Join(repo, "shared.txt"), []byte("line1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(t, repo, "add", ".")
	runGit(t, repo, "commit", "-m", "init")

	st, err := store.Open(context.Background(), filepath.Join(tmp, "data"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	ctx := context.Background()
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:               "iter-1",
		Title:            "I26 Test",
		Status:           domain.IterationRunning,
		MaxConcurrency:   2,
		VerificationMode: domain.VerifyNone,
	}, "ev-init", "test"); err != nil {
		t.Fatal(err)
	}

	ws := newRealWorkspaceClient()
	wtMgr := worktree.NewManager(st, ws)
	gitMgr := gitrecord.NewManager(st, ws)
	return repo, st, ws, wtMgr, gitMgr
}

func createTaskWithCommit(
	t *testing.T,
	st *store.Store,
	wtMgr *worktree.Manager,
	repo, taskID, fileName, content string,
) store.TaskWorktree {
	t.Helper()
	ctx := context.Background()
	if _, _, err := st.CreateTask(ctx, domain.Task{
		IterationID: "iter-1",
		ID:          taskID,
		Title:       "Task " + taskID,
		Source:      domain.SourceManual,
		Status:      domain.TaskPendingAccept,
	}, "ev-task-"+taskID, "test"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.CreateAttempt(ctx, domain.TaskAttempt{
		IterationID: "iter-1",
		TaskID:      taskID,
		AttemptNo:   1,
		Role:        domain.RoleWorker,
		AgentID:     "worker-a",
		Status:      domain.AttemptSucceeded,
	}, "ev-att-"+taskID, "test"); err != nil {
		t.Fatal(err)
	}
	wt, err := wtMgr.Create(ctx, worktree.CreateInput{
		IterationID: "iter-1",
		TaskID:      taskID,
		AttemptNo:   1,
		Host:        "local",
		RepoRoot:    repo,
		BaseRef:     "main",
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wt.WorktreeAbs, fileName), []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(t, wt.WorktreeAbs, "add", ".")
	runGit(t, wt.WorktreeAbs, "commit", "-m", "work for "+taskID)
	return wt
}

func TestLandingConcurrentTwoTasksPreservesUserUncommittedChanges(t *testing.T) {
	ctx := context.Background()
	repo, st, ws, wtMgr, gitMgr := setupTestRepoAndStore(t)
	mgr := NewManager(Dependencies{Store: st, Workspace: ws, GitRecord: gitMgr, Worktree: wtMgr})

	if _, err := mgr.SetConfig(ctx, Config{
		IterationID:   "iter-1",
		Host:          "local",
		RepoRoot:      repo,
		TargetRef:     "main",
		CheckCommands: []string{"test -f shared.txt"},
	}); err != nil {
		t.Fatal(err)
	}

	// Put uncommitted user edits in repo root — must NEVER be touched!
	userDraftPath := filepath.Join(repo, "user-draft.txt")
	if err := os.WriteFile(userDraftPath, []byte("do not touch\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "shared.txt"), []byte("line1\nuser-uncommitted\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	createTaskWithCommit(t, st, wtMgr, repo, "T1", "t1.txt", "from-t1\n")
	createTaskWithCommit(t, st, wtMgr, repo, "T2", "t2.txt", "from-t2\n")

	var wg sync.WaitGroup
	results := make([]LandResult, 2)
	errs := make([]error, 2)
	for i, tid := range []string{"T1", "T2"} {
		wg.Add(1)
		go func(idx int, taskID string) {
			defer wg.Done()
			results[idx], errs[idx] = mgr.Land(ctx, LandInput{IterationID: "iter-1", TaskID: taskID, AttemptNo: 1})
		}(i, tid)
	}
	wg.Wait()

	for i := range 2 {
		if errs[i] != nil {
			t.Fatalf("task %d land err: %v", i, errs[i])
		}
		if !results[i].Landed {
			t.Fatalf("task %d expected landed, got state=%s detail=%s", i, results[i].Run.State, results[i].Detail)
		}
	}

	// Verify both files exist on refs/heads/main!
	if got := runGit(t, repo, "show", "refs/heads/main:t1.txt"); got != "from-t1" {
		t.Fatalf("expected t1.txt on main, got %q", got)
	}
	if got := runGit(t, repo, "show", "refs/heads/main:t2.txt"); got != "from-t2" {
		t.Fatalf("expected t2.txt on main, got %q", got)
	}

	// Verify user's uncommitted files in repo root are completely untouched!
	draftBytes, err := os.ReadFile(userDraftPath)
	if err != nil || string(draftBytes) != "do not touch\n" {
		t.Fatalf("user draft file was altered: %q %v", string(draftBytes), err)
	}
	sharedBytes, err := os.ReadFile(filepath.Join(repo, "shared.txt"))
	if err != nil || string(sharedBytes) != "line1\nuser-uncommitted\n" {
		t.Fatalf("user uncommitted shared.txt was altered: %q %v", string(sharedBytes), err)
	}

	// Verify no leftover merge worktrees remain.
	wtList := runGit(t, repo, "worktree", "list", "--porcelain")
	if strings.Contains(wtList, "iter-merge-") {
		t.Fatalf("leftover merge worktree found:\n%s", wtList)
	}
}

func TestLandingMergeConflictLeavesTargetUnchanged(t *testing.T) {
	ctx := context.Background()
	repo, st, ws, wtMgr, gitMgr := setupTestRepoAndStore(t)
	mgr := NewManager(Dependencies{Store: st, Workspace: ws, GitRecord: gitMgr, Worktree: wtMgr})
	if _, err := mgr.SetConfig(ctx, Config{IterationID: "iter-1", Host: "local", RepoRoot: repo, TargetRef: "main"}); err != nil {
		t.Fatal(err)
	}

	createTaskWithCommit(t, st, wtMgr, repo, "T1", "shared.txt", "change-from-T1\n")
	wt2 := createTaskWithCommit(t, st, wtMgr, repo, "T2", "shared.txt", "conflicting-change-from-T2\n")

	r1, err := mgr.Land(ctx, LandInput{IterationID: "iter-1", TaskID: "T1", AttemptNo: 1})
	if err != nil || !r1.Landed {
		t.Fatalf("T1 should land: %v %+v", err, r1)
	}
	mainAfterT1 := runGit(t, repo, "rev-parse", "refs/heads/main")

	r2, err := mgr.Land(ctx, LandInput{IterationID: "iter-1", TaskID: "T2", AttemptNo: 1})
	if err != nil {
		t.Fatalf("T2 returned unexpected err: %v", err)
	}
	if r2.Landed || !r2.NeedsRework || r2.Run.State != store.LandingStateFailedConflict {
		t.Fatalf("expected failed_conflict + needsRework, got %+v", r2)
	}
	if len(r2.Run.ConflictFiles) != 1 || r2.Run.ConflictFiles[0] != "shared.txt" {
		t.Fatalf("expected conflictFiles=[shared.txt], got %v", r2.Run.ConflictFiles)
	}
	// Target branch must remain unchanged!
	if got := runGit(t, repo, "rev-parse", "refs/heads/main"); got != mainAfterT1 {
		t.Fatalf("target branch moved on conflict: %s != %s", got, mainAfterT1)
	}
	// Task T2's worktree must remain preserved for rework, while merge worktree is cleaned.
	if _, err := os.Stat(wt2.WorktreeAbs); err != nil {
		t.Fatalf("task worktree should be preserved for rework: %v", err)
	}
	if strings.Contains(runGit(t, repo, "worktree", "list", "--porcelain"), "iter-merge-") {
		t.Fatalf("merge worktree was not cleaned up after conflict")
	}
}

func TestLandingCheckFailureLeavesTargetUnchanged(t *testing.T) {
	ctx := context.Background()
	repo, st, ws, wtMgr, gitMgr := setupTestRepoAndStore(t)
	mgr := NewManager(Dependencies{Store: st, Workspace: ws, GitRecord: gitMgr, Worktree: wtMgr})
	if _, err := mgr.SetConfig(ctx, Config{
		IterationID:   "iter-1",
		Host:          "local",
		RepoRoot:      repo,
		TargetRef:     "main",
		CheckCommands: []string{"echo 'boom-check-error' && exit 1"},
	}); err != nil {
		t.Fatal(err)
	}

	baseMain := runGit(t, repo, "rev-parse", "refs/heads/main")
	createTaskWithCommit(t, st, wtMgr, repo, "T1", "a.txt", "hello\n")

	res, err := mgr.Land(ctx, LandInput{IterationID: "iter-1", TaskID: "T1", AttemptNo: 1})
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	if res.Landed || !res.NeedsRework || res.Run.State != store.LandingStateFailedCheck {
		t.Fatalf("expected failed_check + needsRework, got %+v", res)
	}
	if !strings.Contains(res.Run.FailureOutput, "boom-check-error") {
		t.Fatalf("expected failure output to contain command stderr/stdout, got %q", res.Run.FailureOutput)
	}
	if got := runGit(t, repo, "rev-parse", "refs/heads/main"); got != baseMain {
		t.Fatalf("target branch moved despite check failure")
	}
}

func TestLandingCASRaceRetriesAndPostMergeFailureDoesNotRollback(t *testing.T) {
	ctx := context.Background()
	repo, st, ws, wtMgr, gitMgr := setupTestRepoAndStore(t)

	// Simulate an external commit moving refs/heads/main right before the first update-ref!
	racedOnce := false
	mgr := NewManager(Dependencies{
		Store:     st,
		Workspace: ws,
		GitRecord: gitMgr,
		Worktree:  wtMgr,
		BeforeAdvance: func(_ context.Context, _ store.LandingRun) error {
			if racedOnce {
				return nil
			}
			racedOnce = true
			// Advance main via a temporary worktree so repo root stays untouched.
			extWT := filepath.Join(t.TempDir(), "ext")
			runGit(t, repo, "worktree", "add", "--detach", extWT, "refs/heads/main")
			if err := os.WriteFile(filepath.Join(extWT, "ext.txt"), []byte("external\n"), 0o644); err != nil {
				return err
			}
			runGit(t, extWT, "add", ".")
			runGit(t, extWT, "commit", "-m", "external advance")
			extSHA := runGit(t, extWT, "rev-parse", "HEAD")
			runGit(t, repo, "update-ref", "refs/heads/main", extSHA)
			runGit(t, repo, "worktree", "remove", "--force", extWT)
			return nil
		},
	})
	if _, err := mgr.SetConfig(ctx, Config{
		IterationID:   "iter-1",
		Host:          "local",
		RepoRoot:      repo,
		TargetRef:     "main",
		CheckCommands: []string{"test -f task.txt"},
		PostCommands:  []string{"echo 'post-hook-failed' && exit 2"},
	}); err != nil {
		t.Fatal(err)
	}

	createTaskWithCommit(t, st, wtMgr, repo, "T1", "task.txt", "task-work\n")
	res, err := mgr.Land(ctx, LandInput{IterationID: "iter-1", TaskID: "T1", AttemptNo: 1})
	if err != nil {
		t.Fatalf("land err: %v", err)
	}
	if !res.Landed || res.Run.CASAttempts != 2 {
		t.Fatalf("expected landed on CAS attempt 2, got landed=%v cas=%d state=%s detail=%s",
			res.Landed, res.Run.CASAttempts, res.Run.State, res.Detail)
	}
	// Both external commit and task commit must be present on main!
	if got := runGit(t, repo, "show", "refs/heads/main:ext.txt"); got != "external" {
		t.Fatalf("external commit lost: %q", got)
	}
	if got := runGit(t, repo, "show", "refs/heads/main:task.txt"); got != "task-work" {
		t.Fatalf("task commit missing: %q", got)
	}
	// Post-merge failure must be recorded without rolling back!
	if len(res.Run.PostResults) != 1 || res.Run.PostResults[0].Error == "" || !strings.Contains(res.Run.PostResults[0].Tail, "post-hook-failed") {
		t.Fatalf("expected recorded post-merge failure, got %+v", res.Run.PostResults)
	}
}

func TestLandingCrashRecoveryBeforeAndAfterAdvance(t *testing.T) {
	ctx := context.Background()
	repo, st, ws, wtMgr, gitMgr := setupTestRepoAndStore(t)
	mgr := NewManager(Dependencies{Store: st, Workspace: ws, GitRecord: gitMgr, Worktree: wtMgr})
	if _, err := mgr.SetConfig(ctx, Config{IterationID: "iter-1", Host: "local", RepoRoot: repo, TargetRef: "main"}); err != nil {
		t.Fatal(err)
	}

	// Case A: killed during merging (before advance), leaving a stray merge worktree.
	createTaskWithCommit(t, st, wtMgr, repo, "T1", "a.txt", "a\n")
	baseMain := runGit(t, repo, "rev-parse", "refs/heads/main")
	strayRel := ".worktrees/iter-merge-crash-a"
	runGit(t, repo, "worktree", "add", "--detach", strayRel, baseMain)
	if _, err := st.CreateLandingRun(ctx, store.LandingRun{
		ID:               "land-crash-a",
		IterationID:      "iter-1",
		TaskID:           "T1",
		AttemptNo:        1,
		RepoKey:          "local\x00" + repo + "\x00main",
		Host:             "local",
		RepoRoot:         repo,
		TargetRef:        "main",
		BaseTargetCommit: baseMain,
		MergeWorktreeRel: strayRel,
		State:            store.LandingStateMerging,
		WorktreeCleaned:  false,
	}); err != nil {
		t.Fatal(err)
	}

	// Case B: killed right after update-ref succeeded (state still 'advancing', merge worktree still on disk).
	wt2 := createTaskWithCommit(t, st, wtMgr, repo, "T2", "b.txt", "b\n")
	t2Head := runGit(t, wt2.WorktreeAbs, "rev-parse", "HEAD")
	strayRelB := ".worktrees/iter-merge-crash-b"
	runGit(t, repo, "worktree", "add", "--detach", strayRelB, baseMain)
	runGit(t, filepath.Join(repo, strayRelB), "merge", "--no-ff", "--no-edit", "-m", "merge T2", t2Head)
	mergedB := runGit(t, filepath.Join(repo, strayRelB), "rev-parse", "HEAD")
	runGit(t, repo, "update-ref", "refs/heads/main", mergedB, baseMain)
	if _, err := st.CreateLandingRun(ctx, store.LandingRun{
		ID:               "land-crash-b",
		IterationID:      "iter-1",
		TaskID:           "T2",
		AttemptNo:        1,
		RepoKey:          "local\x00" + repo + "\x00main",
		Host:             "local",
		RepoRoot:         repo,
		TargetRef:        "main",
		TaskHeadCommit:   t2Head,
		BaseTargetCommit: baseMain,
		MergedCommit:     mergedB,
		MergeWorktreeRel: strayRelB,
		State:            store.LandingStateAdvancing,
		WorktreeCleaned:  false,
	}); err != nil {
		t.Fatal(err)
	}

	// Simulate restart recovery!
	report, err := mgr.Recover(ctx)
	if err != nil {
		t.Fatalf("recover err: %v", err)
	}
	if report.Checked != 2 || report.MarkedFailed != 1 || report.ConfirmedLanded != 1 || report.CleanedWorktrees != 2 {
		t.Fatalf("unexpected recover report: %+v", report)
	}
	if strings.Contains(runGit(t, repo, "worktree", "list", "--porcelain"), "iter-merge-") {
		t.Fatalf("stray merge worktrees were not cleaned on recovery")
	}

	// Re-invoking Land for T2 must be idempotent (AlreadyLanded=true, no duplicate commit on main).
	revCountBefore := runGit(t, repo, "rev-list", "--count", "refs/heads/main")
	again, err := mgr.Land(ctx, LandInput{IterationID: "iter-1", TaskID: "T2", AttemptNo: 1})
	if err != nil || !again.Landed || !again.AlreadyLanded {
		t.Fatalf("expected idempotent AlreadyLanded for T2, got %+v err=%v", again, err)
	}
	revCountAfter := runGit(t, repo, "rev-list", "--count", "refs/heads/main")
	if revCountAfter != revCountBefore {
		t.Fatalf("duplicate commit created on idempotent Land: %s -> %s", revCountBefore, revCountAfter)
	}
}

func TestLandingPreAcceptHookRespectsHumanConfirmAndEmitsLandingFailed(t *testing.T) {
	ctx := context.Background()
	repo, st, ws, wtMgr, gitMgr := setupTestRepoAndStore(t)
	landMgr := NewManager(Dependencies{Store: st, Workspace: ws, GitRecord: gitMgr, Worktree: wtMgr})
	if _, err := landMgr.SetConfig(ctx, Config{
		IterationID:   "iter-1",
		Host:          "local",
		RepoRoot:      repo,
		TargetRef:     "main",
		CheckCommands: []string{"test -f ok.txt"},
	}); err != nil {
		t.Fatal(err)
	}

	verMgr := verification.NewManager(verification.Dependencies{Store: st})
	var events []acceptance.AcceptanceEvent
	woke := 0
	acceptMgr := acceptance.NewManager(acceptance.Dependencies{
		Store:        st,
		Verification: verMgr,
		WakeDownstream: func(_ context.Context, _, _, _ string) {
			woke++
		},
		OnDecision: func(_ context.Context, ev acceptance.AcceptanceEvent) {
			events = append(events, ev)
		},
	})
	acceptMgr.RegisterPreAcceptHook(landMgr.PreAcceptHook())

	// 1. Human-confirm mode: must wait for human BEFORE landing; lands only after HumanAccept.
	if _, err := acceptMgr.SetPolicy(ctx, store.AcceptancePolicy{
		IterationID: "iter-1",
		Mode:        store.AcceptanceAllConfirm,
	}, "human:owner", "ev-pol-1"); err != nil {
		t.Fatal(err)
	}
	createTaskWithCommit(t, st, wtMgr, repo, "T1", "ok.txt", "good\n")
	if _, err := verMgr.StartVerification(ctx, verification.StartVerificationRequest{IterationID: "iter-1", TaskID: "T1"}); err != nil {
		t.Fatal(err)
	}
	baseMain := runGit(t, repo, "rev-parse", "refs/heads/main")

	p1, err := acceptMgr.ProcessTask(ctx, acceptance.ProcessRequest{IterationID: "iter-1", TaskID: "T1", SkipArtifactRecheck: true})
	if err != nil {
		t.Fatal(err)
	}
	if !p1.WaitingHuman || p1.Accepted {
		t.Fatalf("expected waiting human before landing, got %+v", p1)
	}
	if got := runGit(t, repo, "rev-parse", "refs/heads/main"); got != baseMain {
		t.Fatalf("main moved before human confirmed!")
	}

	h1, err := acceptMgr.HumanAccept(ctx, acceptance.HumanAcceptRequest{
		IterationID: "iter-1", TaskID: "T1", Actor: "human:owner", SkipArtifactRecheck: true,
	})
	if err != nil || !h1.Accepted {
		t.Fatalf("expected accepted after human confirm + landing, got %+v err=%v", h1, err)
	}
	if got := runGit(t, repo, "show", "refs/heads/main:ok.txt"); got != "good" {
		t.Fatalf("T1 did not land on main after human confirm: %q", got)
	}
	if woke != 1 {
		t.Fatalf("expected downstream woke once after landing, got %d", woke)
	}

	// 2. Auto mode + check failure: emits landing_failed, does NOT accept, does NOT wake downstream.
	if _, err := acceptMgr.SetPolicy(ctx, store.AcceptancePolicy{
		IterationID: "iter-1",
		Mode:        store.AcceptanceAuto,
	}, "human:owner", "ev-pol-2"); err != nil {
		t.Fatal(err)
	}
	if _, err := landMgr.SetConfig(ctx, Config{
		IterationID:   "iter-1",
		Host:          "local",
		RepoRoot:      repo,
		TargetRef:     "main",
		CheckCommands: []string{"test -f nonexistent.txt"},
	}); err != nil {
		t.Fatal(err)
	}
	createTaskWithCommit(t, st, wtMgr, repo, "T2", "other.txt", "bad\n")
	if _, err := verMgr.StartVerification(ctx, verification.StartVerificationRequest{IterationID: "iter-1", TaskID: "T2"}); err != nil {
		t.Fatal(err)
	}
	mainBeforeT2 := runGit(t, repo, "rev-parse", "refs/heads/main")

	p2, err := acceptMgr.ProcessTask(ctx, acceptance.ProcessRequest{IterationID: "iter-1", TaskID: "T2", SkipArtifactRecheck: true})
	if !errors.Is(err, acceptance.ErrLandingFailed) {
		t.Fatalf("expected ErrLandingFailed, got err=%v res=%+v", err, p2)
	}
	if p2.Accepted || !p2.NeedsRework || p2.Record.Status != store.AcceptanceStatusLandingFailed {
		t.Fatalf("expected landing_failed + needsRework, got %+v", p2)
	}
	if got := runGit(t, repo, "rev-parse", "refs/heads/main"); got != mainBeforeT2 {
		t.Fatalf("main moved despite failing pre-merge check!")
	}
	if woke != 1 {
		t.Fatalf("downstream must not wake on landing_failed, woke=%d", woke)
	}
	lastEv := events[len(events)-1]
	if lastEv.Status != store.AcceptanceStatusLandingFailed || !lastEv.NeedsRework {
		t.Fatalf("expected landing_failed AcceptanceEvent with NeedsRework=true, got %+v", lastEv)
	}
}

func TestLandingReworkAttemptReusesAttempt1WorktreeAndReclaimsIt(t *testing.T) {
	ctx := context.Background()
	repo, st, ws, wtMgr, gitMgr := setupTestRepoAndStore(t)
	mgr := NewManager(Dependencies{Store: st, Workspace: ws, GitRecord: gitMgr, Worktree: wtMgr})
	reclaimTrue := true
	if _, err := mgr.SetConfig(ctx, Config{
		IterationID:         "iter-1",
		Host:                "local",
		RepoRoot:            repo,
		TargetRef:           "main",
		ReclaimTaskWorktree: &reclaimTrue,
	}); err != nil {
		t.Fatal(err)
	}

	// Attempt 1 creates the worktree; attempt 2 reuses it with an additional commit.
	wt1 := createTaskWithCommit(t, st, wtMgr, repo, "T1", "rework.txt", "v1\n")
	if err := os.WriteFile(filepath.Join(wt1.WorktreeAbs, "rework.txt"), []byte("v2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(t, wt1.WorktreeAbs, "add", "rework.txt")
	runGit(t, wt1.WorktreeAbs, "commit", "-m", "fix T1 attempt 2")

	isGit, err := mgr.isGitWorktreeTask(ctx, "iter-1", "T1", 2)
	if err != nil || !isGit {
		t.Fatalf("expected attempt 2 reusing attempt 1 worktree to be recognized as git worktree task, got isGit=%v err=%v", isGit, err)
	}

	res, err := mgr.Land(ctx, LandInput{IterationID: "iter-1", TaskID: "T1", AttemptNo: 2})
	if err != nil || !res.Landed {
		t.Fatalf("Land(attempt=2) failed: res=%+v err=%v", res, err)
	}
	gotBytes, err := os.ReadFile(filepath.Join(repo, "rework.txt"))
	if err != nil || string(gotBytes) != "v2\n" {
		// Working tree may not be checked out to main tip if bare/detached; check git show main:rework.txt.
		if shown := runGit(t, repo, "show", "refs/heads/main:rework.txt"); shown != "v2" {
			t.Fatalf("expected v2 landed on main, got %q", shown)
		}
	}

	// Attempt 1's worktree must be reclaimed after attempt 2 landed.
	wtAfter, err := st.GetWorktreeByAttempt(ctx, "iter-1", "T1", 1)
	if err != nil {
		t.Fatalf("GetWorktreeByAttempt(1): %v", err)
	}
	if wtAfter.Status != store.WorktreeStatusReclaimed {
		t.Fatalf("expected attempt 1 worktree reclaimed after attempt 2 landed, got %s", wtAfter.Status)
	}
}

// What is looked at before a merge is the task's own worktree: one that waits for its turn has that behind it already.
func TestLandingChecksItsOwnWorktreeWhileAnotherLands(t *testing.T) {
	ctx := context.Background()
	for _, forbidDrift := range []bool{false, true} {
		t.Run(fmt.Sprintf("forbidDrift=%v", forbidDrift), func(t *testing.T) {
			repo, st, ws, wtMgr, gitMgr := setupTestRepoAndStore(t)
			landing, goOn := make(chan struct{}), make(chan struct{})
			var once sync.Once
			mgr := NewManager(Dependencies{Store: st, Workspace: ws, GitRecord: gitMgr, Worktree: wtMgr,
				BeforeAdvance: func(_ context.Context, run store.LandingRun) error {
					once.Do(func() { close(landing); <-goOn })
					return nil
				}})
			if _, err := mgr.SetConfig(ctx, Config{IterationID: "iter-1", Host: "local", RepoRoot: repo, TargetRef: "main"}); err != nil {
				t.Fatal(err)
			}
			if _, err := gitMgr.SetScopePolicy(ctx, gitrecord.ScopePolicy{IterationID: "iter-1", ForbidBaselineDrift: forbidDrift}); err != nil {
				t.Fatal(err)
			}
			createTaskWithCommit(t, st, wtMgr, repo, "T1", "t1.txt", "one\n")
			wt2 := createTaskWithCommit(t, st, wtMgr, repo, "T2", "t2.txt", "two\n")
			land := func(id string) (chan LandResult, chan error) {
				res, errs := make(chan LandResult, 1), make(chan error, 1)
				go func() {
					r, err := mgr.Land(ctx, LandInput{IterationID: "iter-1", TaskID: id, AttemptNo: 1})
					res <- r
					errs <- err
				}()
				return res, errs
			}
			res1, err1 := land("T1")
			<-landing
			looked := make(chan struct{})
			var lookedOnce sync.Once
			ws.mu.Lock()
			ws.onGit = func(p gatewayplugin.WorkspaceGitParams) {
				if p.Cwd == wt2.WorktreeRel && p.Args[0] == "status" {
					lookedOnce.Do(func() { close(looked) })
				}
			}
			ws.mu.Unlock()
			res2, err2 := land("T2")
			if !forbidDrift {
				select {
				case <-looked:
				case <-time.After(20 * time.Second):
					t.Fatal("T2 was not looked at while T1 was landing")
				}
			}
			close(goOn)
			if r, err := <-res1, <-err1; err != nil || !r.Landed {
				t.Fatalf("T1: %+v %v", r, err)
			}
			r, err := <-res2, <-err2
			if err != nil {
				t.Fatal(err)
			}
			if forbidDrift && (r.Landed || !strings.Contains(r.Detail, "baseline")) {
				t.Fatalf("T1 moved the branch while T2 waited, and T2 landed on it all the same: %+v", r)
			}
			if !forbidDrift && !r.Landed {
				t.Fatalf("T2: %+v", r)
			}
		})
	}
}
