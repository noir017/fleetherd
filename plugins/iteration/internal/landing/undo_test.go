package landing

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

// atWork is a repository the person is at work in: something staged, something not, a file git does not know, and a
// file of their own in what T1 changes too.
func atWork(t *testing.T) (repo string, m *Manager, ws *realWorkspaceClient, land func() LandResult, look func() string) {
	t.Helper()
	repo, st, ws, wtMgr, gitMgr := setupTestRepoAndStore(t)
	m = NewManager(Dependencies{Store: st, Workspace: ws, GitRecord: gitMgr, Worktree: wtMgr})
	put(t, repo, "staged.txt", "base\n")
	put(t, repo, ".git/info/exclude", ".worktrees/\n")
	runGit(t, repo, "add", ".")
	runGit(t, repo, "commit", "-m", "more")
	createTaskWithCommit(t, st, wtMgr, repo, "T1", "one.txt", "one\n")
	put(t, repo, "shared.txt", "being written\n")
	put(t, repo, "staged.txt", "staged\n")
	runGit(t, repo, "add", "staged.txt")
	put(t, repo, "note.txt", "not in git\n")
	land = func() LandResult {
		t.Helper()
		res, err := m.Land(context.Background(), LandInput{IterationID: "iter-1", TaskID: "T1", AttemptNo: 1})
		if err != nil && !strings.Contains(err.Error(), "another git is at work") {
			t.Fatal(err)
		}
		return res
	}
	look = func() string {
		t.Helper()
		out := runGit(t, repo, "status", "--porcelain=v1", "-uall") + "\n" + runGit(t, repo, "show", ":staged.txt")
		for _, f := range []string{"shared.txt", "staged.txt", "note.txt"} {
			b, err := os.ReadFile(filepath.Join(repo, f))
			if err != nil {
				t.Fatal(err)
			}
			out += "\n" + string(b)
		}
		return out
	}
	return repo, m, ws, land, look
}

func put(t *testing.T, dir, name, text string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
}

// before runs do once, before the first git command that begins with args.
func (c *realWorkspaceClient) before(do func(), args ...string) {
	c.onGit = func(p gatewayplugin.WorkspaceGitParams) {
		if do != nil && len(p.Args) >= len(args) && slices.Equal(p.Args[:len(args)], args) {
			run := do
			do = nil
			run()
		}
	}
}

func noHold(t *testing.T, m *Manager) {
	t.Helper()
	if hold, ok, err := m.GetFallbackHold(context.Background(), "iter-1"); err != nil || ok {
		t.Fatalf("landed beside the target branch: %+v, %v", hold, err)
	}
}

func landedOnMain(t *testing.T, repo string, res LandResult) {
	t.Helper()
	if !res.Landed || res.FallbackBranch != "" || runGit(t, repo, "show", "main:one.txt") != "one" {
		t.Fatalf("not on main: %+v", res)
	}
}

func TestALockedBranchLeavesThePersonsDirectoryAsItWas(t *testing.T) {
	for _, lock := range []string{"refs/heads/main.lock", "HEAD.lock", "index.lock"} {
		for _, when := range []string{"before it is looked at", "right before the merge"} {
			t.Run(lock+" "+when, func(t *testing.T) {
				repo, m, ws, land, look := atWork(t)
				before, head := look(), runGit(t, repo, "rev-parse", "HEAD")
				set := func() { put(t, repo, ".git/"+lock, "") }
				if when == "right before the merge" {
					ws.before(set, "merge", "--ff-only")
				} else {
					set()
					ws.before(func() { t.Error("the directory is touched although it is locked") }, "merge", "--ff-only")
				}
				res := land()
				ws.before(nil)
				if res.Landed || !res.Retryable || res.NeedsRework || res.WaitingHuman {
					t.Fatalf("want it tried again by itself, got %+v", res)
				}
				if err := os.Remove(filepath.Join(repo, ".git", lock)); err != nil {
					t.Fatal(err)
				}
				if after := look(); after != before || runGit(t, repo, "rev-parse", "HEAD") != head {
					t.Fatalf("was\n%s\nis\n%s", before, after)
				}
				noHold(t, m)
				landedOnMain(t, repo, land())
				if after := look(); after != before {
					t.Fatalf("landed over what the person was doing: was\n%s\nis\n%s", before, after)
				}
			})
		}
	}
}

// What cannot be taken back at once, or was not because the plugin was killed, is taken back by the sweep.
func TestWhatIsLeftInThePersonsDirectoryIsTakenBackLater(t *testing.T) {
	repo, m, ws, land, look := atWork(t)
	before := look()
	ws.before(func() {
		put(t, repo, ".git/HEAD.lock", "")
		ws.before(func() { put(t, repo, ".git/index.lock", "") }, "read-tree")
	}, "merge", "--ff-only")
	if res := land(); res.Landed || !res.Retryable {
		t.Fatalf("%+v", res)
	}
	os.Remove(filepath.Join(repo, ".git/HEAD.lock"))
	if look() == before {
		t.Fatal("this test needs git to have left something")
	}
	if res := land(); res.Landed {
		t.Fatal("landed while the directory was not in order")
	}
	noHold(t, m)
	os.Remove(filepath.Join(repo, ".git/index.lock"))
	if rep, err := m.RecoverIteration(context.Background(), "iter-1"); err != nil || len(rep.Errors) > 0 {
		t.Fatalf("%+v, %v", rep, err)
	}
	if after := look(); after != before {
		t.Fatalf("was\n%s\nis\n%s", before, after)
	}
	landedOnMain(t, repo, land())
}

// The person commits in between: what they committed is theirs alone, and T1 lands on top of it.
func TestThePersonCommitsWhileTheBranchIsLocked(t *testing.T) {
	repo, m, ws, land, _ := atWork(t)
	ws.before(func() {
		put(t, repo, ".git/refs/heads/main.lock", "")
		ws.before(func() {
			os.Remove(filepath.Join(repo, ".git/refs/heads/main.lock"))
			runGit(t, repo, "commit", "-m", "mine", "staged.txt")
		}, "read-tree")
	}, "merge", "--ff-only")
	land()
	if got := runGit(t, repo, "show", "--name-only", "--format=", ":/mine"); got != "staged.txt" {
		t.Fatalf("the person's commit has %q", got)
	}
	if got := runGit(t, repo, "status", "--porcelain=v1", "-uall"); got != "M shared.txt\n?? note.txt" {
		t.Fatalf("left behind:\n%s", got)
	}
	landedOnMain(t, repo, land())
	noHold(t, m)
	runGit(t, repo, "merge-base", "--is-ancestor", ":/mine", "main")
}

// They have gone on with the very file: git takes nothing back then, and nothing of theirs is lost.
func TestWhatThePersonHasGoneOnWithIsLeftToThem(t *testing.T) {
	repo, m, ws, land, _ := atWork(t)
	ws.before(func() {
		put(t, repo, ".git/HEAD.lock", "")
		ws.before(func() {
			os.Remove(filepath.Join(repo, ".git/HEAD.lock"))
			put(t, repo, "one.txt", "one, and mine\n")
		}, "read-tree")
	}, "merge", "--ff-only")
	land()
	if res := land(); !res.Landed || res.FallbackBranch == "" {
		t.Fatalf("want it beside the target branch, got %+v", res)
	}
	if b, _ := os.ReadFile(filepath.Join(repo, "one.txt")); string(b) != "one, and mine\n" {
		t.Fatalf("one.txt is %q", b)
	}
	if hold, ok, _ := m.GetFallbackHold(context.Background(), "iter-1"); !ok || !slices.Contains(hold.BlockingFiles, "one.txt") {
		t.Fatalf("%+v", hold)
	}
}

func TestALockedBranchWhenTheFallbackIsMergedBack(t *testing.T) {
	ctx := context.Background()
	repo, m, ws, land, look := atWork(t)
	put(t, repo, "one.txt", "in the way\n")
	if res := land(); res.FallbackBranch == "" {
		t.Fatalf("%+v", res)
	}
	os.Remove(filepath.Join(repo, "one.txt"))
	before := look()
	ws.before(func() { put(t, repo, ".git/HEAD.lock", "") }, "merge", "--ff-only")
	if res, err := m.MergeFallback(ctx, MergeFallbackInput{IterationID: "iter-1"}); err == nil || res.Merged {
		t.Fatalf("%+v, %v", res, err)
	}
	os.Remove(filepath.Join(repo, ".git/HEAD.lock"))
	if after := look(); after != before {
		t.Fatalf("was\n%s\nis\n%s", before, after)
	}
	if res, err := m.MergeFallback(ctx, MergeFallbackInput{IterationID: "iter-1"}); err != nil || !res.Merged {
		t.Fatalf("%+v, %v", res, err)
	}
	if after := look(); after != before {
		t.Fatalf("was\n%s\nis\n%s", before, after)
	}
}

// The iteration goes on in another repository. What is on the fallback branch goes back if it can, and is left to the
// person if it cannot: nobody asks about it again.
func TestLeavingARepositoryWithSomethingOnTheFallbackBranch(t *testing.T) {
	ctx := context.Background()
	for _, inTheWay := range []bool{true, false} {
		repo, m, _, land, _ := atWork(t)
		put(t, repo, "one.txt", "in the way\n")
		if res := land(); res.FallbackBranch == "" {
			t.Fatalf("%+v", res)
		}
		if !inTheWay {
			os.Remove(filepath.Join(repo, "one.txt"))
		}
		if _, err := m.SetConfig(ctx, Config{IterationID: "iter-1", Host: "local", RepoRoot: t.TempDir(), TargetRef: "main"}); err != nil {
			t.Fatal(err)
		}
		if err := m.LeaveDirectory(ctx, "iter-1", ""); err != nil {
			t.Fatal(err)
		}
		noHold(t, m)
		evs, err := m.store.ListEvents(ctx, "iter-1", 0, 500)
		if err != nil {
			t.Fatal(err)
		}
		said := slices.ContainsFunc(evs, func(e domain.Event) bool { return e.Kind == "landing.fallback_left" })
		_, err = exec.Command("git", "-C", repo, "show", "main:one.txt").Output()
		if onMain := err == nil; said != inTheWay || onMain == inTheWay {
			t.Fatalf("in the way %v: said %v, on main %v", inTheWay, said, onMain)
		}
	}
}
