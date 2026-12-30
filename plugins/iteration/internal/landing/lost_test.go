package landing

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/artifacts"
	"github.com/noir017/fleetherd/plugins/iteration/internal/gitrecord"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/worktree"
)

// faulty is a gateway whose git commands named in blind cannot read the fallback branch, and which cannot write while full is set.
type faulty struct {
	*realWorkspaceClient
	blind []string
	full  bool
}

func (c *faulty) Git(ctx context.Context, p gatewayplugin.WorkspaceGitParams) (gatewayplugin.WorkspaceGitResult, error) {
	if slices.Contains(c.blind, p.Args[0]) && strings.Contains(p.Args[len(p.Args)-1], "refs/heads/iteration/") {
		code := 128
		return gatewayplugin.WorkspaceGitResult{ExitCode: &code, Stderr: "fatal: Needed a single revision"}, nil
	}
	return c.realWorkspaceClient.Git(ctx, p)
}

func (c *faulty) at(ref, rel string) string {
	root, _ := c.rootOf(ref)
	return filepath.Join(root, rel)
}

func (c *faulty) Stat(ctx context.Context, p gatewayplugin.WorkspaceStatParams) (gatewayplugin.WorkspaceStatResult, error) {
	st, err := c.realWorkspaceClient.Stat(ctx, p)
	if b, rErr := os.ReadFile(c.at(p.WorkspaceRef, p.Path)); rErr == nil && p.IncludeSHA256 {
		sum := sha256.Sum256(b)
		st.SHA256 = hex.EncodeToString(sum[:])
	}
	return st, err
}

func (c *faulty) ReadFile(_ context.Context, p gatewayplugin.WorkspaceReadFileParams) (gatewayplugin.WorkspaceReadFileResult, error) {
	b, err := os.ReadFile(c.at(p.WorkspaceRef, p.Path))
	sum := sha256.Sum256(b)
	return gatewayplugin.WorkspaceReadFileResult{Content: base64.StdEncoding.EncodeToString(b), SHA256: hex.EncodeToString(sum[:])}, err
}

func (c *faulty) WriteFile(_ context.Context, p gatewayplugin.WorkspaceWriteFileParams) (gatewayplugin.WorkspaceWriteFileResult, error) {
	if c.full {
		return gatewayplugin.WorkspaceWriteFileResult{}, errors.New("no space left on device")
	}
	b := []byte(p.Content)
	if p.Encoding == "base64" {
		b, _ = base64.StdEncoding.DecodeString(p.Content)
	}
	return gatewayplugin.WorkspaceWriteFileResult{}, os.WriteFile(c.at(p.WorkspaceRef, p.Path), b, 0o644)
}

func (c *faulty) Mkdirp(_ context.Context, p gatewayplugin.WorkspacePathParams) (gatewayplugin.WorkspaceMkdirpResult, error) {
	return gatewayplugin.WorkspaceMkdirpResult{}, os.MkdirAll(c.at(p.WorkspaceRef, p.Path), 0o755)
}

func (c *faulty) RemoveTree(context.Context, gatewayplugin.WorkspacePathParams) (gatewayplugin.WorkspaceRemoveTreeResult, error) {
	return gatewayplugin.WorkspaceRemoveTreeResult{}, errors.New("not here")
}

func (c *faulty) LinkFile(context.Context, gatewayplugin.WorkspaceLinkFileParams) (gatewayplugin.WorkspaceLinkFileResult, error) {
	return gatewayplugin.WorkspaceLinkFileResult{}, errors.New("not here")
}

func newFaulty(t *testing.T) (repo string, st *store.Store, ws *faulty, wtMgr *worktree.Manager, m *Manager) {
	t.Helper()
	repo, st, plain, _, _ := setupTestRepoAndStore(t)
	ws = &faulty{realWorkspaceClient: plain}
	wtMgr = worktree.NewManager(st, ws)
	return repo, st, ws, wtMgr, NewManager(Dependencies{Store: st, Workspace: ws, GitRecord: gitrecord.NewManager(st, ws), Worktree: wtMgr})
}

func landTask(t *testing.T, m *Manager, taskID string) LandResult {
	t.Helper()
	res, err := m.Land(context.Background(), LandInput{IterationID: "iter-1", TaskID: taskID, AttemptNo: 1})
	if err != nil {
		t.Fatal(err)
	}
	return res
}

// beside lands T1 on the fallback branch, T2 being ready to land too, and clears what was in the way.
func beside(t *testing.T) (repo, branch string, ws *faulty, m *Manager) {
	t.Helper()
	repo, st, ws, wtMgr, m := newFaulty(t)
	createTaskWithCommit(t, st, wtMgr, repo, "T1", "one.txt", "one\n")
	createTaskWithCommit(t, st, wtMgr, repo, "T2", "two.txt", "two\n")
	put(t, repo, "one.txt", "mine\n")
	if branch = landTask(t, m, "T1").FallbackBranch; branch == "" {
		t.Fatal("T1 is not on the fallback branch")
	}
	if err := os.Remove(filepath.Join(repo, "one.txt")); err != nil {
		t.Fatal(err)
	}
	return repo, branch, ws, m
}

func held(t *testing.T, m *Manager) bool {
	t.Helper()
	_, ok, err := m.GetFallbackHold(context.Background(), "iter-1")
	if err != nil {
		t.Fatal(err)
	}
	return ok
}

// What is on the fallback branch was accepted. That git cannot read the branch for a moment does not mean it is back.
func TestAFallbackBranchGitCannotReadIsStillThere(t *testing.T) {
	ctx := context.Background()
	for _, blind := range [][]string{{"rev-parse"}, {"rev-parse", "for-each-ref"}} {
		t.Run(strings.Join(blind, " and "), func(t *testing.T) {
			repo, branch, ws, m := beside(t)
			ws.blind = blind
			if res, err := m.MergeFallback(ctx, MergeFallbackInput{IterationID: "iter-1"}); err == nil || res.Merged {
				t.Fatalf("merged back unread: %+v", res)
			}
			if res, err := m.RetryFallback(ctx, "iter-1", "sweep"); err == nil || res.Merged {
				t.Fatalf("merged back unread by the sweep: %+v", res)
			}
			if res := landTask(t, m, "T2"); res.Landed || res.NeedsRework || len(blind) == 1 && !res.Retryable {
				t.Fatalf("want T2 tried again by itself, got %+v", res)
			}
			if ws.blind = nil; !held(t, m) || runGit(t, repo, "show", branch+":one.txt") != "one" {
				t.Fatal("T1 is on no branch, or nobody is told")
			}
			if res := landTask(t, m, "T2"); !res.Landed || runGit(t, repo, "show", "main:one.txt") != "one" || runGit(t, repo, "show", "main:two.txt") != "two" {
				t.Fatalf("not both on main: %+v", res)
			}
			if held(t, m) || runGit(t, repo, "branch", "--list", branch) != "" {
				t.Fatal("the fallback branch stays although all of it is on main")
			}
		})
	}
}

func TestAFallbackBranchIsDeletedOnlyWhenTheTargetHasAllOfIt(t *testing.T) {
	for _, what := range []string{"cannot be read", "has moved on"} {
		t.Run(what, func(t *testing.T) {
			repo, branch, ws, m := beside(t)
			ws.before(func() {
				if what == "cannot be read" {
					ws.blind = []string{"rev-parse"}
					return
				}
				more := runGit(t, repo, "commit-tree", branch+"^{tree}", "-p", branch, "-m", "more")
				runGit(t, repo, "update-ref", "refs/heads/"+branch, more)
			}, "merge", "--ff-only")
			if res := landTask(t, m, "T2"); !res.Landed {
				t.Fatalf("%+v", res)
			}
			ws.before(nil)
			if ws.blind = nil; !held(t, m) || runGit(t, repo, "branch", "--list", branch) == "" {
				t.Fatal("deleted without a look")
			}
			if res, err := m.RetryFallback(context.Background(), "iter-1", "sweep"); err != nil || !res.Merged || held(t, m) || runGit(t, repo, "branch", "--list", branch) != "" {
				t.Fatalf("the sweep does not finish it: %+v, %v", res, err)
			}
		})
	}
}

func TestAFallbackBranchThePersonDeletedIsGone(t *testing.T) {
	repo, branch, _, m := beside(t)
	runGit(t, repo, "branch", "-D", branch)
	if res, err := m.RetryFallback(context.Background(), "iter-1", "sweep"); err != nil || !res.Merged || held(t, m) {
		t.Fatalf("still waits for it: %+v, %v", res, err)
	}
}

// Git writes over a file it ignores without a word. In the person's directory it is one of theirs like any other.
func TestAnIgnoredFileInThePersonsDirectoryIsInTheWay(t *testing.T) {
	for name, mine := range map[string]string{"a file": "local.json", "a directory where a file goes": "local.json/deep/1"} {
		t.Run(name, func(t *testing.T) {
			repo, st, _, wtMgr, m := newFaulty(t)
			put(t, repo, ".gitignore", "local.json\n")
			runGit(t, repo, "add", ".")
			runGit(t, repo, "commit", "-m", "ignore")
			wt := createTaskWithCommit(t, st, wtMgr, repo, "T1", ".gitignore", "")
			put(t, wt.WorktreeAbs, "local.json", "the job's\n")
			runGit(t, wt.WorktreeAbs, "add", ".")
			runGit(t, wt.WorktreeAbs, "commit", "-m", "no longer ignored")
			if err := os.MkdirAll(filepath.Dir(filepath.Join(repo, mine)), 0o755); err != nil {
				t.Fatal(err)
			}
			put(t, repo, mine, "the only copy\n")

			res := landTask(t, m, "T1")
			if b, err := os.ReadFile(filepath.Join(repo, mine)); err != nil || string(b) != "the only copy\n" {
				t.Fatalf("the person's file is now %q, %v", b, err)
			}
			hold, ok, _ := m.GetFallbackHold(context.Background(), "iter-1")
			if !res.Landed || !ok || hold.BlockingReason != BlockingReasonOverlapFiles || !slices.Equal(hold.BlockingFiles, []string{"local.json"}) {
				t.Fatalf("want it on the fallback branch and the person told of local.json, got %+v, hold %+v", res, hold)
			}
		})
	}
}

// A result git ignores is nowhere but in the worktree, which goes once the task is accepted.
func TestAResultGitIgnoresIsKeptBeforeItLands(t *testing.T) {
	// An attempt that goes on in the worktree after a restart is written down as one in a shared directory.
	for _, mode := range []store.WorkspaceMode{store.WorkspaceModeGitWorktree, store.WorkspaceModeSharedDir} {
		t.Run(string(mode), func(t *testing.T) { keptBeforeItLands(t, mode) })
	}
}

func keptBeforeItLands(t *testing.T, mode store.WorkspaceMode) {
	ctx := context.Background()
	repo, st, ws, wtMgr, m := newFaulty(t)
	put(t, repo, ".gitignore", "output/\n")
	runGit(t, repo, "add", ".")
	runGit(t, repo, "commit", "-m", "ignore")
	wt := createTaskWithCommit(t, st, wtMgr, repo, "T1", "code.txt", "code\n")
	if err := os.Mkdir(filepath.Join(wt.WorktreeAbs, "output"), 0o755); err != nil {
		t.Fatal(err)
	}
	put(t, wt.WorktreeAbs, "output/report.csv", "an hour of work\n")
	rec := store.TaskWorkspace{
		ID: "w1", IterationID: "iter-1", TaskID: "T1", AttemptNo: 1, Mode: mode, Host: "local",
		BaseRoot: repo, WorkDirRel: wt.WorktreeRel, WorkDirAbs: wt.WorktreeAbs, Status: store.TaskWorkspaceStatusActive,
	}
	if mode == store.WorkspaceModeSharedDir {
		rec.BaseRoot, rec.WorkDirRel = wt.WorktreeAbs, ""
	}
	if _, err := st.UpsertTaskWorkspace(ctx, rec); err != nil {
		t.Fatal(err)
	}
	arts := map[string]string{}
	for _, rel := range []string{"output/report.csv", "code.txt"} {
		a, err := artifacts.NewManager(st, ws).Register(ctx, artifacts.RegisterInput{
			IterationID: "iter-1", TaskID: "T1", AttemptNo: 1, Kind: store.ArtifactKindFile, Host: "local", WorkspaceRoot: wt.WorktreeAbs, RelPath: rel,
		})
		if err != nil {
			t.Fatal(err)
		}
		arts[rel] = a.RefID
	}

	ws.full = true
	main := runGit(t, repo, "rev-parse", "main")
	res, err := m.LandAndReclaim(ctx, LandInput{IterationID: "iter-1", TaskID: "T1", AttemptNo: 1})
	if err != nil || res.Landed || res.Reason != "preserve_failed" || runGit(t, repo, "rev-parse", "main") != main {
		t.Fatalf("landed although the report could not be kept: %+v, %v", res, err)
	}
	if _, err := os.Stat(filepath.Join(wt.WorktreeAbs, "output/report.csv")); err != nil {
		t.Fatal(err)
	}

	ws.full = false
	if res := landTask(t, m, "T1"); !res.Landed {
		t.Fatalf("%+v", res)
	}
	if _, err := os.Stat(wt.WorktreeAbs); !os.IsNotExist(err) {
		t.Fatalf("the worktree is still there: %v", err)
	}
	report, err := st.GetArtifact(ctx, arts["output/report.csv"])
	if err != nil {
		t.Fatal(err)
	}
	if b, err := os.ReadFile(filepath.Join(report.WorkspaceRoot, report.RelPath)); err != nil || string(b) != "an hour of work\n" {
		t.Fatalf("the report is gone: %q, %v", b, err)
	}
	if code, err := st.GetArtifact(ctx, arts["code.txt"]); err != nil || code.WorkspaceRoot != wt.WorktreeAbs {
		t.Fatalf("what is committed is kept twice: %+v, %v", code, err)
	}
	if status := runGit(t, repo, "status", "--porcelain=v1"); status != "" {
		t.Fatalf("the person's git status: %s", status)
	}
}
