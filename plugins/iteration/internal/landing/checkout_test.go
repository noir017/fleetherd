package landing

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/recovery"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func TestCheckoutFastForwardCleanAndThreeConsecutiveLandings(t *testing.T) {
	repo, st, ws, wtMgr, gitMgr := setupTestRepoAndStore(t)
	mgr := NewManager(Dependencies{Store: st, Workspace: ws, GitRecord: gitMgr, Worktree: wtMgr})
	ctx := context.Background()

	for _, tc := range []struct {
		id, file, body string
	}{
		{"T1", "one.txt", "one\n"},
		{"T2", "two.txt", "two\n"},
		{"T3", "three.txt", "three\n"},
	} {
		createTaskWithCommit(t, st, wtMgr, repo, tc.id, tc.file, tc.body)
		res, err := mgr.Land(ctx, LandInput{IterationID: "iter-1", TaskID: tc.id, AttemptNo: 1})
		if err != nil {
			t.Fatalf("Land %s failed: %v", tc.id, err)
		}
		if !res.Landed || res.FallbackBranch != "" {
			t.Fatalf("expected direct landing for %s, got %+v", tc.id, res)
		}
	}

	// Working tree, index, and HEAD must all be cleanly at the latest merge commit.
	status := runGit(t, repo, "status", "--porcelain=v1")
	if status != "" {
		t.Fatalf("expected clean git status after 3 consecutive landings, got:\n%s", status)
	}
	for _, tc := range []struct{ file, body string }{
		{"one.txt", "one\n"},
		{"two.txt", "two\n"},
		{"three.txt", "three\n"},
	} {
		got, err := os.ReadFile(filepath.Join(repo, tc.file))
		if err != nil || string(got) != tc.body {
			t.Fatalf("file %s = %q (err=%v), want %q", tc.file, string(got), err, tc.body)
		}
	}
}

func TestCheckoutFastForwardPreservesUnrelatedUnstagedStagedAndUntracked(t *testing.T) {
	repo, st, ws, wtMgr, gitMgr := setupTestRepoAndStore(t)
	mgr := NewManager(Dependencies{Store: st, Workspace: ws, GitRecord: gitMgr, Worktree: wtMgr})
	ctx := context.Background()

	createTaskWithCommit(t, st, wtMgr, repo, "T1", "incoming.txt", "from-agent\n")

	// Human makes unrelated unstaged, staged, and untracked changes in main checkout.
	unstagedBytes := "human-unstaged-line\n\x00binary-ish"
	stagedBytes := "human-staged-content\n"
	untrackedBytes := "human-untracked-note\n"

	if err := os.WriteFile(filepath.Join(repo, "shared.txt"), []byte(unstagedBytes), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "staged.txt"), []byte(stagedBytes), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(t, repo, "add", "staged.txt")
	if err := os.WriteFile(filepath.Join(repo, "untracked.txt"), []byte(untrackedBytes), 0o644); err != nil {
		t.Fatal(err)
	}

	res, err := mgr.Land(ctx, LandInput{IterationID: "iter-1", TaskID: "T1", AttemptNo: 1})
	if err != nil {
		t.Fatalf("Land failed: %v", err)
	}
	if !res.Landed || res.FallbackBranch != "" {
		t.Fatalf("expected direct fast-forward landing, got %+v", res)
	}

	// Verify incoming file arrived AND all human files are byte-for-byte identical.
	if got, _ := os.ReadFile(filepath.Join(repo, "incoming.txt")); string(got) != "from-agent\n" {
		t.Fatalf("incoming.txt = %q", string(got))
	}
	if got, _ := os.ReadFile(filepath.Join(repo, "shared.txt")); string(got) != unstagedBytes {
		t.Fatalf("shared.txt modified! got %q want %q", string(got), unstagedBytes)
	}
	if got, _ := os.ReadFile(filepath.Join(repo, "staged.txt")); string(got) != stagedBytes {
		t.Fatalf("staged.txt modified! got %q want %q", string(got), stagedBytes)
	}
	if got, _ := os.ReadFile(filepath.Join(repo, "untracked.txt")); string(got) != untrackedBytes {
		t.Fatalf("untracked.txt modified! got %q want %q", string(got), untrackedBytes)
	}
	status := runGit(t, repo, "status", "--porcelain=v1")
	if strings.Contains(status, "incoming.txt") {
		t.Fatalf("incoming.txt should not appear in git status:\n%s", status)
	}
	if !strings.Contains(status, "M shared.txt") || !strings.Contains(status, "A  staged.txt") || !strings.Contains(status, "?? untracked.txt") {
		t.Fatalf("expected human status preserved, got:\n%s", status)
	}
}

func TestCheckoutOverlapUntrackedAndModifiedFallsBackAndAutoMergesBack(t *testing.T) {
	repo, st, ws, wtMgr, gitMgr := setupTestRepoAndStore(t)
	mgr := NewManager(Dependencies{Store: st, Workspace: ws, GitRecord: gitMgr, Worktree: wtMgr})
	ctx := context.Background()

	baseMain := runGit(t, repo, "rev-parse", "refs/heads/main")
	createTaskWithCommit(t, st, wtMgr, repo, "T1", "overlap.txt", "agent-t1\n")

	// Human has an untracked file with the same name.
	humanUntracked := "human-draft-do-not-overwrite\n"
	if err := os.WriteFile(filepath.Join(repo, "overlap.txt"), []byte(humanUntracked), 0o644); err != nil {
		t.Fatal(err)
	}

	res1, err := mgr.Land(ctx, LandInput{IterationID: "iter-1", TaskID: "T1", AttemptNo: 1})
	if err != nil {
		t.Fatalf("Land T1 failed: %v", err)
	}
	if !res1.Landed || res1.FallbackBranch == "" {
		t.Fatalf("expected fallback branch landing, got %+v", res1)
	}
	// Main must NOT have moved; human's file must be byte-for-byte intact.
	if got := runGit(t, repo, "rev-parse", "refs/heads/main"); got != baseMain {
		t.Fatalf("main moved despite overlap! got %s want %s", got, baseMain)
	}
	if got, _ := os.ReadFile(filepath.Join(repo, "overlap.txt")); string(got) != humanUntracked {
		t.Fatalf("human overlap.txt changed! got %q", string(got))
	}

	hold, ok, err := mgr.GetFallbackHold(ctx, "iter-1")
	if err != nil || !ok {
		t.Fatalf("expected active fallback hold, ok=%v err=%v", ok, err)
	}
	if hold.BlockingReason != BlockingReasonOverlapFiles || len(hold.BlockingFiles) != 1 || hold.BlockingFiles[0] != "overlap.txt" {
		t.Fatalf("unexpected hold: %+v", hold)
	}

	// Next task T2 must automatically base on the fallback branch and continue running!
	wt2 := createTaskWithCommit(t, st, wtMgr, repo, "T2", "t2.txt", "agent-t2\n")
	if wt2.BaseRef != hold.FallbackBranch {
		t.Fatalf("expected T2 worktree to base on fallback branch %q, got %q", hold.FallbackBranch, wt2.BaseRef)
	}
	res2, err := mgr.Land(ctx, LandInput{IterationID: "iter-1", TaskID: "T2", AttemptNo: 1})
	if err != nil {
		t.Fatalf("Land T2 failed: %v", err)
	}
	if !res2.Landed || res2.FallbackBranch != hold.FallbackBranch {
		t.Fatalf("expected T2 to land on fallback branch while still blocked, got %+v", res2)
	}
	if got := runGit(t, repo, "rev-parse", "refs/heads/main"); got != baseMain {
		t.Fatalf("main should still not move while overlap persists")
	}

	// Human clears overlap.txt -> clicking MergeFallback merges fallback branch back into main!
	if err := os.Remove(filepath.Join(repo, "overlap.txt")); err != nil {
		t.Fatal(err)
	}
	mRes, err := mgr.MergeFallback(ctx, MergeFallbackInput{IterationID: "iter-1", Actor: "human"})
	if err != nil {
		t.Fatalf("MergeFallback failed: %v", err)
	}
	if !mRes.Merged {
		t.Fatalf("expected MergeFallback to succeed, got %+v", mRes)
	}
	if got, _ := os.ReadFile(filepath.Join(repo, "overlap.txt")); string(got) != "agent-t1\n" {
		t.Fatalf("overlap.txt after merge back = %q", string(got))
	}
	if got, _ := os.ReadFile(filepath.Join(repo, "t2.txt")); string(got) != "agent-t2\n" {
		t.Fatalf("t2.txt after merge back = %q", string(got))
	}
	if status := runGit(t, repo, "status", "--porcelain=v1"); status != "" {
		t.Fatalf("expected clean status after MergeFallback, got:\n%s", status)
	}
	if _, ok, _ := mgr.GetFallbackHold(ctx, "iter-1"); ok {
		t.Fatalf("expected fallback hold resolved after MergeFallback")
	}
}

func TestCheckoutRebaseInProgressFallsBackWithoutTouchingRepo(t *testing.T) {
	repo, st, ws, wtMgr, gitMgr := setupTestRepoAndStore(t)
	mgr := NewManager(Dependencies{Store: st, Workspace: ws, GitRecord: gitMgr, Worktree: wtMgr})
	ctx := context.Background()

	// Create a conflicting branch and start a git rebase on main.
	runGit(t, repo, "checkout", "-b", "other")
	if err := os.WriteFile(filepath.Join(repo, "shared.txt"), []byte("other-line\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(t, repo, "add", ".")
	runGit(t, repo, "commit", "-m", "other")
	runGit(t, repo, "checkout", "main")
	if err := os.WriteFile(filepath.Join(repo, "shared.txt"), []byte("main-line\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(t, repo, "add", ".")
	runGit(t, repo, "commit", "-m", "main-change")

	baseMain := runGit(t, repo, "rev-parse", "refs/heads/main")
	createTaskWithCommit(t, st, wtMgr, repo, "T1", "newfile.txt", "agent-t1\n")

	// Start rebase that pauses on conflict in shared.txt.
	cmd := exec.Command("git", "rebase", "other")
	cmd.Dir = repo
	_ = cmd.Run() // expected non-zero (conflict)

	res, err := mgr.Land(ctx, LandInput{IterationID: "iter-1", TaskID: "T1", AttemptNo: 1})
	if err != nil {
		t.Fatalf("Land during rebase failed: %v", err)
	}
	if !res.Landed || res.FallbackBranch == "" {
		t.Fatalf("expected fallback landing during rebase, got %+v", res)
	}
	if got := runGit(t, repo, "rev-parse", "refs/heads/main"); got != baseMain {
		t.Fatalf("main moved during rebase! got %s want %s", got, baseMain)
	}
	hold, ok, _ := mgr.GetFallbackHold(ctx, "iter-1")
	if !ok || hold.BlockingReason != BlockingReasonOperationInProgress {
		t.Fatalf("expected operation_in_progress hold, got ok=%v hold=%+v", ok, hold)
	}

	// Abort rebase -> MergeFallback succeeds cleanly.
	runGit(t, repo, "rebase", "--abort")
	mRes, err := mgr.MergeFallback(ctx, MergeFallbackInput{IterationID: "iter-1"})
	if err != nil || !mRes.Merged {
		t.Fatalf("expected MergeFallback after rebase abort, res=%+v err=%v", mRes, err)
	}
	if got, _ := os.ReadFile(filepath.Join(repo, "newfile.txt")); string(got) != "agent-t1\n" {
		t.Fatalf("newfile.txt = %q", string(got))
	}
}

func TestCheckoutTOCTOUOverlapInsideBeforeAdvanceFallsBackSafely(t *testing.T) {
	repo, st, ws, wtMgr, gitMgr := setupTestRepoAndStore(t)
	ctx := context.Background()

	humanLateWrite := "written-at-the-exact-moment\n"
	mgr := NewManager(Dependencies{
		Store:     st,
		Workspace: ws,
		GitRecord: gitMgr,
		Worktree:  wtMgr,
		BeforeAdvance: func(_ context.Context, _ store.LandingRun) error {
			// Simulate human creating an overlapping file AFTER pre-check passed, right before merge --ff-only.
			return os.WriteFile(filepath.Join(repo, "race.txt"), []byte(humanLateWrite), 0o644)
		},
	})

	baseMain := runGit(t, repo, "rev-parse", "refs/heads/main")
	createTaskWithCommit(t, st, wtMgr, repo, "T1", "race.txt", "agent-race\n")

	res, err := mgr.Land(ctx, LandInput{IterationID: "iter-1", TaskID: "T1", AttemptNo: 1})
	if err != nil {
		t.Fatalf("Land with TOCTOU failed: %v", err)
	}
	if !res.Landed || res.FallbackBranch == "" {
		t.Fatalf("expected fallback on TOCTOU overlap, got %+v", res)
	}
	if got := runGit(t, repo, "rev-parse", "refs/heads/main"); got != baseMain {
		t.Fatalf("main moved despite TOCTOU overlap")
	}
	if got, _ := os.ReadFile(filepath.Join(repo, "race.txt")); string(got) != humanLateWrite {
		t.Fatalf("human late write overwritten! got %q want %q", string(got), humanLateWrite)
	}
}

func TestCheckoutMergeFallbackConflictPreservesHumanCommit(t *testing.T) {
	repo, st, ws, wtMgr, gitMgr := setupTestRepoAndStore(t)
	mgr := NewManager(Dependencies{Store: st, Workspace: ws, GitRecord: gitMgr, Worktree: wtMgr})
	ctx := context.Background()

	createTaskWithCommit(t, st, wtMgr, repo, "T1", "shared.txt", "agent-version\n")
	// Human edits shared.txt locally -> overlap -> lands on fallback branch.
	if err := os.WriteFile(filepath.Join(repo, "shared.txt"), []byte("human-committed-version\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	res1, err := mgr.Land(ctx, LandInput{IterationID: "iter-1", TaskID: "T1", AttemptNo: 1})
	if err != nil || !res1.Landed || res1.FallbackBranch == "" {
		t.Fatalf("expected fallback landing, res=%+v err=%v", res1, err)
	}

	// Human commits their conflicting change to main.
	runGit(t, repo, "add", "shared.txt")
	runGit(t, repo, "commit", "-m", "human commit")
	humanTip := runGit(t, repo, "rev-parse", "refs/heads/main")

	// Merging fallback back must detect merge conflict, request rework, and NOT lose human's commit!
	mRes, err := mgr.MergeFallback(ctx, MergeFallbackInput{IterationID: "iter-1"})
	if err != nil {
		t.Fatalf("MergeFallback returned error: %v", err)
	}
	if mRes.Merged || !mRes.NeedsRework || mRes.Reason != "merge_conflict" {
		t.Fatalf("expected merge_conflict rework, got %+v", mRes)
	}
	if got := runGit(t, repo, "rev-parse", "refs/heads/main"); got != humanTip {
		t.Fatalf("human commit on main was altered!")
	}
	if got, _ := os.ReadFile(filepath.Join(repo, "shared.txt")); string(got) != "human-committed-version\n" {
		t.Fatalf("human shared.txt altered!")
	}
}

func TestCheckoutConcurrentHumanCommitRetriesAndFastForwards(t *testing.T) {
	repo, st, ws, wtMgr, gitMgr := setupTestRepoAndStore(t)
	ctx := context.Background()

	committedOnce := false
	mgr := NewManager(Dependencies{
		Store:     st,
		Workspace: ws,
		GitRecord: gitMgr,
		Worktree:  wtMgr,
		BeforeAdvance: func(_ context.Context, _ store.LandingRun) error {
			if committedOnce {
				return nil
			}
			committedOnce = true
			if err := os.WriteFile(filepath.Join(repo, "human-commit.txt"), []byte("human-work\n"), 0o644); err != nil {
				return err
			}
			runGit(t, repo, "add", "human-commit.txt")
			runGit(t, repo, "commit", "-m", "concurrent human commit")
			return nil
		},
	})

	createTaskWithCommit(t, st, wtMgr, repo, "T1", "agent.txt", "agent-work\n")
	res, err := mgr.Land(ctx, LandInput{IterationID: "iter-1", TaskID: "T1", AttemptNo: 1})
	if err != nil {
		t.Fatalf("Land failed: %v", err)
	}
	if !res.Landed || res.FallbackBranch != "" {
		t.Fatalf("expected CAS retry + direct fast-forward, got %+v", res)
	}
	if got, _ := os.ReadFile(filepath.Join(repo, "human-commit.txt")); string(got) != "human-work\n" {
		t.Fatalf("human commit lost!")
	}
	if got, _ := os.ReadFile(filepath.Join(repo, "agent.txt")); string(got) != "agent-work\n" {
		t.Fatalf("agent file missing!")
	}
	if status := runGit(t, repo, "status", "--porcelain=v1"); status != "" {
		t.Fatalf("expected clean status, got:\n%s", status)
	}
}

type fakeGrantReader struct {
	grants map[string]gatewayplugin.ScopeGrant
}

func (f *fakeGrantReader) GetScopeGrant(_ context.Context, params gatewayplugin.GetScopeGrantParams) (gatewayplugin.GetScopeGrantResult, error) {
	if g, ok := f.grants[params.GrantID]; ok {
		return gatewayplugin.GetScopeGrantResult{Grant: g}, nil
	}
	return gatewayplugin.GetScopeGrantResult{}, errors.New("grant not found")
}

type permDeniedFallbackWS struct {
	WorkspaceClient
}

func (w *permDeniedFallbackWS) Git(ctx context.Context, params gatewayplugin.WorkspaceGitParams) (gatewayplugin.WorkspaceGitResult, error) {
	if len(params.Args) >= 2 && (params.Args[0] == "branch" || params.Args[0] == "update-ref") &&
		strings.Contains(params.Args[1], "iteration/") {
		return gatewayplugin.WorkspaceGitResult{}, gatewayplugin.NewRPCError(
			gatewayplugin.ErrCodePermissionDenied,
			"git target branch \""+params.Args[1]+"\" is not authorized in grant",
			nil,
		)
	}
	return w.WorkspaceClient.Git(ctx, params)
}

func TestLegacyGrantOverlapWaitsForHumanWithoutCreatingFallbackBranchOrFailing(t *testing.T) {
	repo, st, ws, wtMgr, gitMgr := setupTestRepoAndStore(t)
	ctx := context.Background()

	grants := &fakeGrantReader{
		grants: map[string]gatewayplugin.ScopeGrant{
			"grant-legacy": {
				GrantID: "grant-legacy",
				ScopeID: "iter-1",
				Host:    "local",
				Roots:   []string{repo},
				Git: &gatewayplugin.ScopeGrantGit{
					TargetBranches:           []string{"main"},
					AllowCheckoutFastForward: true,
				},
			},
		},
	}
	mgr := NewManager(Dependencies{
		Store:     st,
		Workspace: ws,
		GitRecord: gitMgr,
		Worktree:  wtMgr,
		Grants:    grants,
	})
	if _, err := mgr.SetConfig(ctx, Config{
		IterationID: "iter-1",
		Host:        "local",
		RepoRoot:    repo,
		TargetRef:   "main",
		GrantID:     "grant-legacy",
	}); err != nil {
		t.Fatalf("SetConfig: %v", err)
	}

	createTaskWithCommit(t, st, wtMgr, repo, "T1", "shared.txt", "agent-t1\n")
	createTaskWithCommit(t, st, wtMgr, repo, "T2", "independent.txt", "agent-t2\n")

	// Human edits shared.txt (overlaps T1, does NOT overlap T2).
	humanContent := "human-edit-keep-me\n"
	if err := os.WriteFile(filepath.Join(repo, "shared.txt"), []byte(humanContent), 0o644); err != nil {
		t.Fatal(err)
	}

	// T1 hits overlap, cannot use unauthorized fallback branch -> enters waiting_human, NOT failed_error.
	res1, err := mgr.Land(ctx, LandInput{IterationID: "iter-1", TaskID: "T1", AttemptNo: 1})
	if err != nil {
		t.Fatalf("Land T1 returned error: %v", err)
	}
	if res1.Landed || !res1.WaitingHuman || res1.NeedsRework || res1.Run.State != store.LandingStateWaitingHuman {
		t.Fatalf("expected T1 waiting_human without failure/rework, got %+v", res1)
	}
	if res1.Reason != BlockingReasonFallbackNotGranted {
		t.Fatalf("expected reason=%q, got %q", BlockingReasonFallbackNotGranted, res1.Reason)
	}
	// Must NOT create unauthorized fallback branch or active fallback hold.
	branches := runGit(t, repo, "branch", "--list", "iteration/*")
	if strings.TrimSpace(branches) != "" {
		t.Fatalf("expected no unauthorized fallback branch created, got: %q", branches)
	}
	if _, ok, _ := mgr.GetFallbackHold(ctx, "iter-1"); ok {
		t.Fatalf("expected no active fallback hold when fallback branch was not created")
	}
	if got, _ := os.ReadFile(filepath.Join(repo, "shared.txt")); string(got) != humanContent {
		t.Fatalf("human file altered: got %q want %q", string(got), humanContent)
	}

	// Independent task T2 (non-overlapping) still lands directly onto main!
	res2, err := mgr.Land(ctx, LandInput{IterationID: "iter-1", TaskID: "T2", AttemptNo: 1})
	if err != nil || !res2.Landed || res2.FallbackBranch != "" {
		t.Fatalf("expected independent T2 to land directly onto main, res=%+v err=%v", res2, err)
	}
	if got, _ := os.ReadFile(filepath.Join(repo, "independent.txt")); string(got) != "agent-t2\n" {
		t.Fatalf("independent.txt = %q", string(got))
	}
	if got, _ := os.ReadFile(filepath.Join(repo, "shared.txt")); string(got) != humanContent {
		t.Fatalf("human file altered after T2 landing: got %q", string(got))
	}

	// Once human resolves the overlap, re-running Land for T1 succeeds cleanly onto main.
	runGit(t, repo, "checkout", "--", "shared.txt")
	res1Retry, err := mgr.Land(ctx, LandInput{IterationID: "iter-1", TaskID: "T1", AttemptNo: 1})
	if err != nil || !res1Retry.Landed || res1Retry.FallbackBranch != "" {
		t.Fatalf("expected T1 to land after overlap cleared, res=%+v err=%v", res1Retry, err)
	}
	if got, _ := os.ReadFile(filepath.Join(repo, "shared.txt")); string(got) != "agent-t1\n" {
		t.Fatalf("shared.txt = %q", string(got))
	}
}

func TestLegacyGrantPermissionDeniedOnFallbackRPCWaitsForHuman(t *testing.T) {
	repo, st, ws, wtMgr, gitMgr := setupTestRepoAndStore(t)
	ctx := context.Background()

	// Grants is nil (fallback defense-in-depth): gateway rejects fallback branch write with PERMISSION_DENIED.
	mgr := NewManager(Dependencies{
		Store:     st,
		Workspace: &permDeniedFallbackWS{WorkspaceClient: ws},
		GitRecord: gitMgr,
		Worktree:  wtMgr,
	})
	createTaskWithCommit(t, st, wtMgr, repo, "T1", "shared.txt", "agent-t1\n")
	if err := os.WriteFile(filepath.Join(repo, "shared.txt"), []byte("human-overlap\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	res, err := mgr.Land(ctx, LandInput{IterationID: "iter-1", TaskID: "T1", AttemptNo: 1})
	if err != nil {
		t.Fatalf("Land returned error: %v", err)
	}
	if res.Landed || !res.WaitingHuman || res.NeedsRework || res.Run.State != store.LandingStateWaitingHuman {
		t.Fatalf("expected waiting_human on PERMISSION_DENIED fallback, got %+v", res)
	}
}

// takenBackWS is a gateway whose person takes the permission g1 back just before the first git command with that word.
type takenBackWS struct {
	WorkspaceClient
	before string
	grants *fakeGrantReader
}

func (w *takenBackWS) Git(ctx context.Context, p gatewayplugin.WorkspaceGitParams) (gatewayplugin.WorkspaceGitResult, error) {
	g := w.grants.grants["g1"]
	if slices.Contains(p.Args, w.before) {
		g.RevokedAt = 1
		w.grants.grants["g1"] = g
	}
	if p.GrantID == "g1" && g.RevokedAt > 0 {
		return gatewayplugin.WorkspaceGitResult{}, gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, `workspace grant "g1" has been revoked`, nil)
	}
	return w.WorkspaceClient.Git(ctx, p)
}

// Nobody has to clear anything then: it waits for the permission like any other step, and lands under the new one.
func TestAPermissionTakenBackDuringTheLastStepsIsWaitedFor(t *testing.T) {
	for _, tc := range []struct{ before, theirs string }{{"--ff-only", ""}, {"branch", "being written\n"}} {
		t.Run(tc.before, func(t *testing.T) {
			repo, st, ws, wtMgr, gitMgr := setupTestRepoAndStore(t)
			git := &gatewayplugin.ScopeGrantGit{TargetBranches: []string{"main", NewManager(Dependencies{Store: st}).resolveFallbackBranchName(context.Background(), "iter-1")}}
			grants := &fakeGrantReader{grants: map[string]gatewayplugin.ScopeGrant{"g1": {GrantID: "g1", Git: git}, "g2": {GrantID: "g2", Git: git}}}
			m := NewManager(Dependencies{Store: st, Workspace: &takenBackWS{ws, tc.before, grants}, GitRecord: gitMgr, Worktree: wtMgr, Grants: grants})
			createTaskWithCommit(t, st, wtMgr, repo, "T1", "shared.txt", "one\n")
			if tc.theirs != "" { // in the way, so that it goes to the fallback branch
				put(t, repo, "shared.txt", tc.theirs)
			}
			land := func(grant string) LandResult {
				res, err := m.Land(context.Background(), LandInput{IterationID: "iter-1", TaskID: "T1", AttemptNo: 1, GrantID: grant})
				if err != nil {
					t.Fatal(err)
				}
				return res
			}
			res := land("g1")
			if res.Landed || res.WaitingHuman || res.NeedsRework || res.Run.State != store.LandingStateFailedError ||
				classifyErr(errors.New(res.Detail)).Class != recovery.ClassNotAuthorized {
				t.Fatalf("taken back before %s: %+v", tc.before, res)
			}
			if res = land("g2"); !res.Landed || (res.FallbackBranch != "") != (tc.theirs != "") {
				t.Fatalf("given again: %+v", res)
			}
		})
	}
}
