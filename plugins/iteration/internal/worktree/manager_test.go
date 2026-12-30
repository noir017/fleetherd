package worktree

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

type localWorkspaceClient struct {
	roots map[string]string
}

func newLocalWorkspaceClient() *localWorkspaceClient {
	return &localWorkspaceClient{roots: map[string]string{}}
}

func (c *localWorkspaceClient) Open(_ context.Context, params gatewayplugin.WorkspaceOpenParams) (gatewayplugin.WorkspaceOpenResult, error) {
	ref := "ws_" + params.Host + "_" + params.Root
	c.roots[ref] = params.Root
	return gatewayplugin.WorkspaceOpenResult{WorkspaceRef: ref, Host: params.Host, Root: params.Root}, nil
}

func (c *localWorkspaceClient) Close(_ context.Context, _ gatewayplugin.WorkspaceCloseParams) (gatewayplugin.WorkspaceCloseResult, error) {
	return gatewayplugin.WorkspaceCloseResult{Closed: true}, nil
}

func (c *localWorkspaceClient) Stat(_ context.Context, params gatewayplugin.WorkspaceStatParams) (gatewayplugin.WorkspaceStatResult, error) {
	root := c.roots[params.WorkspaceRef]
	fi, err := os.Stat(filepath.Join(root, params.Path))
	if errors.Is(err, os.ErrNotExist) {
		return gatewayplugin.WorkspaceStatResult{Exists: false}, nil
	}
	if err != nil {
		return gatewayplugin.WorkspaceStatResult{}, err
	}
	isDir := fi.IsDir()
	size := fi.Size()
	res := gatewayplugin.WorkspaceStatResult{Exists: true, Dir: &isDir, Size: &size}
	if params.IncludeSHA256 && !isDir {
		raw, err := os.ReadFile(filepath.Join(root, params.Path))
		if err != nil {
			return gatewayplugin.WorkspaceStatResult{}, err
		}
		sum := sha256.Sum256(raw)
		res.SHA256 = hex.EncodeToString(sum[:])
	}
	return res, nil
}

func (c *localWorkspaceClient) ListDir(_ context.Context, params gatewayplugin.WorkspaceListDirParams) (gatewayplugin.WorkspaceListDirResult, error) {
	entries, err := os.ReadDir(filepath.Join(c.roots[params.WorkspaceRef], params.Path))
	if err != nil {
		return gatewayplugin.WorkspaceListDirResult{}, err
	}
	var out gatewayplugin.WorkspaceListDirResult
	for _, e := range entries {
		out.Entries = append(out.Entries, gatewayplugin.WorkspaceDirEntry{Name: e.Name(), Dir: e.IsDir(), Link: e.Type()&os.ModeSymlink != 0})
	}
	return out, nil
}

func (c *localWorkspaceClient) ReadFile(_ context.Context, _ gatewayplugin.WorkspaceReadFileParams) (gatewayplugin.WorkspaceReadFileResult, error) {
	return gatewayplugin.WorkspaceReadFileResult{}, nil
}

func (c *localWorkspaceClient) Git(ctx context.Context, params gatewayplugin.WorkspaceGitParams) (gatewayplugin.WorkspaceGitResult, error) {
	root := c.roots[params.WorkspaceRef]
	args := append([]string{"-c", "core.hooksPath=/dev/null"}, params.Args...)
	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.Dir = filepath.Join(root, params.Cwd)
	if _, err := os.Stat(cmd.Dir); err != nil {
		return gatewayplugin.WorkspaceGitResult{}, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	}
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

func TestWorktreeCreateConcurrentBaselinesAndSafeReclaim(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	repoDir := t.TempDir()

	runGit(t, repoDir, "init", "-b", "main")
	runGit(t, repoDir, "config", "user.email", "test@example.com")
	runGit(t, repoDir, "config", "user.name", "Test User")
	if err := os.WriteFile(filepath.Join(repoDir, "app.txt"), []byte("v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(t, repoDir, "add", "app.txt")
	runGit(t, repoDir, "commit", "-m", "v1")
	commitV1 := runGit(t, repoDir, "rev-parse", "HEAD")

	if err := os.WriteFile(filepath.Join(repoDir, "app.txt"), []byte("v2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(t, repoDir, "add", "app.txt")
	runGit(t, repoDir, "commit", "-m", "v2")
	commitV2 := runGit(t, repoDir, "rev-parse", "HEAD")

	// Uncommitted user file in repo root must remain untouched by reclaim.
	userScratch := filepath.Join(repoDir, "user-scratch.txt")
	if err := os.WriteFile(userScratch, []byte("keep-me\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	st, err := store.Open(ctx, dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	if _, err := st.CreateIteration(ctx, domain.Iteration{ID: "iter1", Title: "Demo"}, "evt-iter1", "test"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.CreateTask(ctx, domain.Task{IterationID: "iter1", ID: "t1", Title: "Task 1", Source: domain.SourceManual}, "evt-t1", "test"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.CreateTask(ctx, domain.Task{IterationID: "iter1", ID: "t2", Title: "Task 2", Source: domain.SourceManual}, "evt-t2", "test"); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(st, newLocalWorkspaceClient())

	// Concurrent tasks from independent baselines.
	wt1, err := mgr.Create(ctx, CreateInput{
		IterationID: "iter1", TaskID: "t1", AttemptNo: 1,
		Host: "local", RepoRoot: repoDir, BaseRef: commitV1,
	})
	if err != nil {
		t.Fatalf("create wt1: %v", err)
	}
	wt2, err := mgr.Create(ctx, CreateInput{
		IterationID: "iter1", TaskID: "t2", AttemptNo: 1,
		Host: "local", RepoRoot: repoDir, BaseRef: commitV2,
	})
	if err != nil {
		t.Fatalf("create wt2: %v", err)
	}

	if wt1.BaseCommit != commitV1 || wt2.BaseCommit != commitV2 {
		t.Fatalf("expected independent baselines %s and %s, got %s and %s", commitV1, commitV2, wt1.BaseCommit, wt2.BaseCommit)
	}
	b1, err := os.ReadFile(filepath.Join(wt1.WorktreeAbs, "app.txt"))
	if err != nil || string(b1) != "v1\n" {
		t.Fatalf("wt1 baseline content mismatch: %q, err=%v", string(b1), err)
	}
	b2, err := os.ReadFile(filepath.Join(wt2.WorktreeAbs, "app.txt"))
	if err != nil || string(b2) != "v2\n" {
		t.Fatalf("wt2 baseline content mismatch: %q, err=%v", string(b2), err)
	}

	// Reclaim wt1: must remove wt1 only, never touch user dir or wt2.
	reclaimed, err := mgr.Reclaim(ctx, ReclaimInput{IterationID: "iter1", TaskID: "t1", AttemptNo: 1})
	if err != nil {
		t.Fatalf("reclaim wt1: %v", err)
	}
	if reclaimed.Status != store.WorktreeStatusReclaimed {
		t.Fatalf("expected reclaimed status, got %q", reclaimed.Status)
	}
	if _, err := os.Stat(wt1.WorktreeAbs); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected wt1 directory removed, stat err=%v", err)
	}
	if _, err := os.Stat(wt2.WorktreeAbs); err != nil {
		t.Fatalf("expected wt2 directory untouched, stat err=%v", err)
	}
	scratchBytes, err := os.ReadFile(userScratch)
	if err != nil || string(scratchBytes) != "keep-me\n" {
		t.Fatalf("expected user scratch file untouched, got %q err=%v", string(scratchBytes), err)
	}

	// Idempotent second reclaim succeeds.
	reclaimedAgain, err := mgr.Reclaim(ctx, ReclaimInput{IterationID: "iter1", TaskID: "t1", AttemptNo: 1})
	if err != nil || reclaimedAgain.Status != store.WorktreeStatusReclaimed {
		t.Fatalf("idempotent reclaim failed: %+v err=%v", reclaimedAgain, err)
	}
}

func TestValidateManagedRelPathRejectsEscapes(t *testing.T) {
	for _, bad := range []string{".", "..", "../outside", "/abs/path", ".worktrees/user-branch", "src/main.go"} {
		if err := ValidateManagedRelPath(bad); err == nil {
			t.Fatalf("expected ValidateManagedRelPath(%q) to fail", bad)
		}
	}
	if err := ValidateManagedRelPath(".worktrees/iter-i1-t1-a1"); err != nil {
		t.Fatalf("expected valid managed path, got %v", err)
	}
}

// The agent of the attempt before has put a link to the person's files in place of its worktree, or taken the repository
// out of it. Nobody goes on there, and what the link leads to stays as it is.
func TestAWorktreeThatIsALinkByNowIsNotGoneOnIn(t *testing.T) {
	for _, tc := range []struct {
		name string
		do   func(t *testing.T, tree, theirs string)
	}{
		{"a link to another repository", func(t *testing.T, tree, theirs string) {
			runGit(t, theirs, "init", "-q")
			if err := os.RemoveAll(tree); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(theirs, tree); err != nil {
				t.Fatal(err)
			}
		}},
		{"no repository in it any more", func(t *testing.T, tree, _ string) {
			if err := os.Remove(filepath.Join(tree, ".git")); err != nil {
				t.Fatal(err)
			}
		}},
		{"gone", func(t *testing.T, tree, _ string) {
			if err := os.RemoveAll(tree); err != nil {
				t.Fatal(err)
			}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			mgr, in := newWorktreeForTest(t)
			wt, err := mgr.Create(ctx, in)
			if err != nil {
				t.Fatal(err)
			}
			if again, err := mgr.Create(ctx, in); err != nil || again.WorktreeAbs != wt.WorktreeAbs {
				t.Fatalf("as it was made it is gone on in: %+v, %v", again, err)
			}
			theirs := t.TempDir()
			if err := os.WriteFile(filepath.Join(theirs, "mine.txt"), []byte("mine"), 0o600); err != nil {
				t.Fatal(err)
			}
			tc.do(t, wt.WorktreeAbs, theirs)
			if ok, err := mgr.InPlace(ctx, wt); err != nil || ok {
				t.Fatalf("in place: %v, %v", ok, err)
			}
			if again, err := mgr.Create(ctx, in); !errors.Is(err, ErrUnsafeWorktreePath) {
				t.Fatalf("handed out: %+v, %v", again, err)
			}
			if b, err := os.ReadFile(filepath.Join(theirs, "mine.txt")); err != nil || string(b) != "mine" {
				t.Fatalf("the person's file: %q, %v", b, err)
			}
		})
	}
}

func newWorktreeForTest(t *testing.T) (*Manager, CreateInput) {
	t.Helper()
	ctx := context.Background()
	repo := t.TempDir()
	runGit(t, repo, "init", "-b", "main")
	runGit(t, repo, "-c", "user.email=test@example.com", "-c", "user.name=Test User", "commit", "--allow-empty", "-m", "v1")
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
	return NewManager(st, newLocalWorkspaceClient()), CreateInput{IterationID: "it", TaskID: "T1", AttemptNo: 1, Host: "local", RepoRoot: repo, BaseRef: "main"}
}
