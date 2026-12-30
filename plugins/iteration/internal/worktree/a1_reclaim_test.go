package worktree

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// gitCounter counts the git calls that would take a worktree or its branch away.
type gitCounter struct {
	*localWorkspaceClient
	branchD, removes int
}

func (c *gitCounter) Git(ctx context.Context, p gatewayplugin.WorkspaceGitParams) (gatewayplugin.WorkspaceGitResult, error) {
	if len(p.Args) > 1 && p.Args[0] == "branch" && slices.Contains(p.Args, "-D") {
		c.branchD++
	}
	if len(p.Args) > 1 && p.Args[0] == "worktree" && p.Args[1] == "remove" {
		c.removes++
	}
	return c.localWorkspaceClient.Git(ctx, p)
}

type reclaimFixture struct {
	t    *testing.T
	st   *store.Store
	git  *gitCounter
	mgr  *Manager
	repo string
	wt   store.TaskWorktree
}

func newReclaimFixture(t *testing.T) *reclaimFixture {
	t.Helper()
	ctx := context.Background()
	repo := t.TempDir()
	runGit(t, repo, "init", "-q", "-b", "main")
	for f, body := range map[string]string{"app.txt": "v1\n", ".gitignore": "*.log\nbuild/\n"} {
		if err := os.WriteFile(filepath.Join(repo, f), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	runGit(t, repo, "add", ".")
	runGit(t, repo, "-c", "user.email=me@example.com", "-c", "user.name=me", "commit", "-q", "-m", "v1")
	st, err := store.Open(ctx, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if _, err := st.CreateIteration(ctx, domain.Iteration{ID: "it", Title: "it"}, "ev", "test"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.CreateTask(ctx, domain.Task{IterationID: "it", ID: "T1", Title: "one", Source: domain.SourceManual}, "ev-t", "test"); err != nil {
		t.Fatal(err)
	}
	fx := &reclaimFixture{t: t, st: st, git: &gitCounter{localWorkspaceClient: newLocalWorkspaceClient()}, repo: repo}
	fx.mgr = NewManager(st, fx.git)
	if fx.wt, err = fx.mgr.Create(ctx, CreateInput{IterationID: "it", TaskID: "T1", AttemptNo: 1, Host: "local", RepoRoot: repo, BaseRef: "main"}); err != nil {
		t.Fatal(err)
	}
	return fx
}

func (fx *reclaimFixture) write(rel, body string) {
	fx.t.Helper()
	f := filepath.Join(fx.wt.WorktreeAbs, rel)
	if err := os.MkdirAll(filepath.Dir(f), 0o755); err != nil {
		fx.t.Fatal(err)
	}
	if err := os.WriteFile(f, []byte(body), 0o644); err != nil {
		fx.t.Fatal(err)
	}
}

func (fx *reclaimFixture) branchThere() bool {
	return exec.Command("git", "-C", fx.repo, "rev-parse", "--verify", "-q", "refs/heads/"+fx.wt.Branch).Run() == nil
}

func (fx *reclaimFixture) keptEvents() int {
	evs, err := fx.st.ListEvents(context.Background(), "it", 0, 500)
	if err != nil {
		fx.t.Fatal(err)
	}
	n := 0
	for _, ev := range evs {
		if ev.Kind == "worktree.kept" {
			n++
		}
	}
	return n
}

// keep records rel as kept at a copy outside the worktree, with body in the copy.
func (fx *reclaimFixture) keep(rel, body string) {
	fx.t.Helper()
	ctx := context.Background()
	keptRoot := filepath.Join(fx.repo, ".fleetherd-iter/preserved/it/T1/a1/art1")
	if err := os.MkdirAll(filepath.Dir(filepath.Join(keptRoot, rel)), 0o755); err != nil {
		fx.t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(keptRoot, rel), []byte(body), 0o644); err != nil {
		fx.t.Fatal(err)
	}
	if _, err := fx.st.UpsertTaskWorkspace(ctx, store.TaskWorkspace{
		ID: "ws1", IterationID: "it", TaskID: "T1", AttemptNo: 1, Mode: store.WorkspaceModeGitWorktree, Host: "local",
		BaseRoot: fx.repo, WorkDirRel: fx.wt.WorktreeRel, WorkDirAbs: fx.wt.WorktreeAbs,
	}); err != nil {
		fx.t.Fatal(err)
	}
	raw, _ := json.Marshal([]map[string]string{{
		"kind": store.ArtifactKindFile, "origWorkspace": fx.wt.WorktreeAbs, "origRelPath": rel, "preservedRoot": keptRoot, "preservedRelPath": rel,
	}})
	if _, err := fx.st.UpdateTaskWorkspacePreserved(ctx, "it", "T1", 1, ".fleetherd-iter/preserved/it/T1/a1", string(raw)); err != nil {
		fx.t.Fatal(err)
	}
}

// Work git does not have and nobody kept keeps the worktree and its branch where they are; the
// event that says so is written once for the same files however often it is tried.
func TestA1ReclaimKeepsAWorktreeWithUnsavedWork(t *testing.T) {
	for name, tc := range map[string]struct {
		do   func(fx *reclaimFixture)
		want string
	}{
		"untracked":           {func(fx *reclaimFixture) { fx.write("notes.md", "draft") }, "notes.md"},
		"untracked directory": {func(fx *reclaimFixture) { fx.write("out/new.txt", "new") }, "out/"},
		"untracked next to cache": {func(fx *reclaimFixture) {
			fx.write("build/out.bin", "bin")
			fx.write("notes.md", "draft")
		}, "notes.md"},
		"modified": {func(fx *reclaimFixture) { fx.write("app.txt", "v2\n") }, "app.txt"},
		"staged": {func(fx *reclaimFixture) {
			fx.write("staged.txt", "s")
			runGit(fx.t, fx.wt.WorktreeAbs, "add", "staged.txt")
		}, "staged.txt"},
		"kept, then changed": {func(fx *reclaimFixture) {
			fx.write("report.md", "v2")
			fx.keep("report.md", "v1")
		}, "report.md"},
	} {
		t.Run(name, func(t *testing.T) {
			ctx := context.Background()
			fx := newReclaimFixture(t)
			tc.do(fx)
			for range 2 {
				wt, err := fx.mgr.Reclaim(ctx, ReclaimInput{IterationID: "it", TaskID: "T1", AttemptNo: 1})
				if !errors.Is(err, ErrUnsavedWork) || !strings.Contains(err.Error(), fx.wt.WorktreeAbs) || !strings.Contains(err.Error(), tc.want) {
					t.Fatalf("reclaimed: %+v, %v", wt, err)
				}
			}
			if fx.git.branchD != 0 || fx.git.removes != 0 || !fx.branchThere() {
				t.Fatalf("branch -D %d time(s), worktree remove %d time(s), branch there: %v", fx.git.branchD, fx.git.removes, fx.branchThere())
			}
			if _, err := os.Stat(fx.wt.WorktreeAbs); err != nil {
				t.Fatalf("the worktree is gone: %v", err)
			}
			if wt, _ := fx.st.GetWorktreeByAttempt(ctx, "it", "T1", 1); wt.Status != store.WorktreeStatusActive {
				t.Fatalf("marked %s", wt.Status)
			}
			if n := fx.keptEvents(); n != 1 {
				t.Fatalf("%d worktree.kept event(s)", n)
			}
		})
	}
}

// What is the plugin's own in the worktree, what git ignores (cache), and an uncommitted file that was kept as it is, do
// not hold it back.
func TestA1ReclaimRemovesWhatIsSavedOrNobodysWork(t *testing.T) {
	for name, do := range map[string]func(fx *reclaimFixture){
		"clean":         func(*reclaimFixture) {},
		"staged inputs": func(fx *reclaimFixture) { fx.write(".fleetherd-iter/inputs/T0/in.txt", "from T0") },
		"ignored file":  func(fx *reclaimFixture) { fx.write("debug.log", "trace") },
		"ignored directory": func(fx *reclaimFixture) {
			fx.write("build/out.bin", "bin")
			fx.write("build/deep/x.o", "obj")
		},
		"kept as it is": func(fx *reclaimFixture) { fx.write("report.md", "v1"); fx.keep("report.md", "v1") },
		"committed change": func(fx *reclaimFixture) {
			fx.write("app.txt", "v2\n")
			runGit(fx.t, fx.wt.WorktreeAbs, "-c", "user.email=me@example.com", "-c", "user.name=me", "commit", "-qam", "v2")
		},
	} {
		t.Run(name, func(t *testing.T) {
			fx := newReclaimFixture(t)
			do(fx)
			wt, err := fx.mgr.Reclaim(context.Background(), ReclaimInput{IterationID: "it", TaskID: "T1", AttemptNo: 1})
			if err != nil || wt.Status != store.WorktreeStatusReclaimed || fx.git.branchD != 1 || fx.branchThere() {
				t.Fatalf("%+v, %v; branch -D %d time(s)", wt, err, fx.git.branchD)
			}
			if _, err := os.Stat(fx.wt.WorktreeAbs); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("the worktree is left: %v", err)
			}
		})
	}
}
