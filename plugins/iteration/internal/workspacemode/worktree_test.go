package workspacemode

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/worktree"
)

// inGit is a gateway that runs git where it is told to.
type inGit struct {
	*localFileOpsClient
	root string
}

func (c inGit) Git(_ context.Context, p gatewayplugin.WorkspaceGitParams) (gatewayplugin.WorkspaceGitResult, error) {
	cmd := exec.Command("git", p.Args...)
	cmd.Dir = filepath.Join(c.root, p.Cwd)
	out, err := cmd.Output()
	code := 0
	if err != nil {
		code = 1
	}
	return gatewayplugin.WorkspaceGitResult{ExitCode: &code, Stdout: string(out)}, nil
}

// The next attempt goes on in the worktree of the one before, unless its agent has put a link in its place: then it gets
// one of its own, and nobody works where the link leads to.
func TestTheNextAttemptGoesOnInAWorktreeOnlyWhereItWasMade(t *testing.T) {
	ctx := context.Background()
	repo, theirs := t.TempDir(), t.TempDir()
	for _, dir := range []string{repo, theirs} {
		for _, args := range [][]string{{"init", "-q", "-b", "main"}, {"-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "--allow-empty", "-m", "v1"}} {
			cmd := exec.Command("git", args...)
			cmd.Dir = dir
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("git %v: %v %s", args, err, out)
			}
		}
	}
	st, err := store.Open(ctx, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if _, err := st.CreateIteration(ctx, domain.Iteration{ID: "it", Title: "it"}, "ev", "test"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.CreateTask(ctx, domain.Task{IterationID: "it", ID: "T1", Title: "one", Source: domain.SourceManual}, "ev-t", "test"); err != nil {
		t.Fatal(err)
	}
	ws := inGit{newLocalFileOpsClient(), repo}
	mgr := NewManager(Dependencies{Store: st, WS: ws, Worktree: worktree.NewManager(st, ws)})
	prepare := func(no int, cwd string) string {
		t.Helper()
		res, err := mgr.Prepare(ctx, PrepareInput{IterationID: "it", TaskID: "T1", AttemptNo: no, Host: "local", Cwd: cwd, RepoRoot: repo, BaseRef: "main", UseWorktree: true})
		if err != nil {
			t.Fatal(err)
		}
		return res.Workspace.WorkDirAbs
	}
	first := prepare(1, "")
	if again := prepare(2, first); again != first {
		t.Fatalf("attempt 2 works in %s, want %s", again, first)
	}
	if err := os.RemoveAll(first); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(theirs, first); err != nil {
		t.Fatal(err)
	}
	if third := prepare(3, first); third == first || !strings.HasSuffix(third, "-a3") {
		t.Fatalf("attempt 3 works in %s, which leads to the person's files", third)
	}
}
