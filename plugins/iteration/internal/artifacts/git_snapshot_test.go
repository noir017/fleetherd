package artifacts

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

type realGitWorkspaceClient struct {
	t          *testing.T
	expectHost string
	roots      map[string]string
	seenHosts  []string
}

func newRealGitWorkspaceClient(t *testing.T, expectHost string) *realGitWorkspaceClient {
	t.Helper()
	return &realGitWorkspaceClient{
		t:          t,
		expectHost: expectHost,
		roots:      make(map[string]string),
	}
}

func (c *realGitWorkspaceClient) Open(_ context.Context, p gatewayplugin.WorkspaceOpenParams) (gatewayplugin.WorkspaceOpenResult, error) {
	c.seenHosts = append(c.seenHosts, p.Host)
	if c.expectHost != "" && p.Host != c.expectHost {
		c.t.Fatalf("unexpected host %q, want %q", p.Host, c.expectHost)
	}
	if _, err := os.Stat(p.Root); err != nil {
		return gatewayplugin.WorkspaceOpenResult{}, err
	}
	ref := "ws_" + p.Host + "_" + filepath.Base(p.Root)
	c.roots[ref] = p.Root
	return gatewayplugin.WorkspaceOpenResult{WorkspaceRef: ref, Host: p.Host, Root: p.Root}, nil
}

func (c *realGitWorkspaceClient) Close(_ context.Context, p gatewayplugin.WorkspaceCloseParams) (gatewayplugin.WorkspaceCloseResult, error) {
	c.seenHosts = append(c.seenHosts, p.Host)
	return gatewayplugin.WorkspaceCloseResult{Closed: true}, nil
}

func (c *realGitWorkspaceClient) Stat(_ context.Context, p gatewayplugin.WorkspaceStatParams) (gatewayplugin.WorkspaceStatResult, error) {
	c.seenHosts = append(c.seenHosts, p.Host)
	root := c.roots[p.WorkspaceRef]
	full := filepath.Join(root, filepath.FromSlash(p.Path))
	info, err := os.Stat(full)
	if os.IsNotExist(err) {
		return gatewayplugin.WorkspaceStatResult{Exists: false}, nil
	}
	if err != nil {
		return gatewayplugin.WorkspaceStatResult{}, err
	}
	isDir := info.IsDir()
	sz := info.Size()
	res := gatewayplugin.WorkspaceStatResult{Exists: true, Dir: &isDir, Size: &sz}
	if !isDir && p.IncludeSHA256 {
		data, rerr := os.ReadFile(full)
		if rerr != nil {
			return gatewayplugin.WorkspaceStatResult{}, rerr
		}
		sum := sha256.Sum256(data)
		res.SHA256 = hex.EncodeToString(sum[:])
	}
	return res, nil
}

func (c *realGitWorkspaceClient) ListDir(_ context.Context, p gatewayplugin.WorkspaceListDirParams) (gatewayplugin.WorkspaceListDirResult, error) {
	c.seenHosts = append(c.seenHosts, p.Host)
	root := c.roots[p.WorkspaceRef]
	full := filepath.Join(root, filepath.FromSlash(p.Path))
	des, err := os.ReadDir(full)
	if err != nil {
		return gatewayplugin.WorkspaceListDirResult{}, err
	}
	entries := make([]gatewayplugin.WorkspaceDirEntry, 0, len(des))
	for _, de := range des {
		entries = append(entries, gatewayplugin.WorkspaceDirEntry{Name: de.Name(), Dir: de.IsDir()})
	}
	return gatewayplugin.WorkspaceListDirResult{Entries: entries}, nil
}

func (c *realGitWorkspaceClient) ReadFile(_ context.Context, p gatewayplugin.WorkspaceReadFileParams) (gatewayplugin.WorkspaceReadFileResult, error) {
	c.seenHosts = append(c.seenHosts, p.Host)
	root := c.roots[p.WorkspaceRef]
	data, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(p.Path)))
	if err != nil {
		return gatewayplugin.WorkspaceReadFileResult{}, err
	}
	sum := sha256.Sum256(data)
	return gatewayplugin.WorkspaceReadFileResult{
		Content:  string(data),
		Encoding: "utf8",
		SHA256:   hex.EncodeToString(sum[:]),
	}, nil
}

func (c *realGitWorkspaceClient) Git(_ context.Context, p gatewayplugin.WorkspaceGitParams) (gatewayplugin.WorkspaceGitResult, error) {
	c.seenHosts = append(c.seenHosts, p.Host)
	root := c.roots[p.WorkspaceRef]
	cmd := exec.Command("git", p.Args...)
	cmd.Dir = root
	var stdout, stderr strings.Builder
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	code := 0
	if err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			code = ee.ExitCode()
		} else {
			return gatewayplugin.WorkspaceGitResult{}, err
		}
	}
	return gatewayplugin.WorkspaceGitResult{
		Stdout:   stdout.String(),
		Stderr:   stderr.String(),
		ExitCode: &code,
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

func TestUnquoteGitPath(t *testing.T) {
	if got := unquoteGitPath("plain.txt"); got != "plain.txt" {
		t.Fatalf("plain: got %q", got)
	}
	// UTF-8 bytes of "报告.md": \346\212\245\345\221\212.md
	if got := unquoteGitPath(`"\346\212\245\345\221\212.md"`); got != "报告.md" {
		t.Fatalf("utf8 octal: got %q", got)
	}
	if got := unquoteGitPath(`"a\tb\"c\\d"`); got != "a\tb\"c\\d" {
		t.Fatalf("escapes: got %q", got)
	}
}

func TestGitSnapshotRepointFallbackAndRemoteHost(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(ctx, filepath.Join(t.TempDir(), "iter.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	iterID := "iter-snap"
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID: iterID, Title: "Snap", Direction: "Test", Status: domain.IterationRunning,
	}, "evt-iter-snap", "test"); err != nil {
		t.Fatalf("create iter: %v", err)
	}
	if _, _, err := st.CreateTask(ctx, domain.Task{
		IterationID: iterID, ID: "T1", Title: "T1", Source: domain.SourceManual, Status: domain.TaskPendingAccept, CurrentAttempt: 1,
	}, "evt-t1", "test"); err != nil {
		t.Fatalf("create task: %v", err)
	}

	repo := t.TempDir()
	runGit(t, repo, "init", "-b", "main")
	runGit(t, repo, "config", "user.email", "dev@example.com")
	runGit(t, repo, "config", "user.name", "Dev")
	if err := os.WriteFile(filepath.Join(repo, "shared.txt"), []byte("line1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(t, repo, "add", "shared.txt")
	runGit(t, repo, "commit", "-m", "base")

	// Create task worktree, write file + dir, commit -> taskHead
	wt := filepath.Join(repo, ".worktrees", "iter-t1")
	runGit(t, repo, "worktree", "add", "-b", "task/t1", wt, "main")
	if err := os.WriteFile(filepath.Join(wt, "shared.txt"), []byte("line1\ntask-line\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(wt, "out"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wt, "out", "报告.md"), []byte("# ok\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(t, wt, "add", "shared.txt", "out")
	runGit(t, wt, "commit", "-m", "task work")
	taskHead := runGit(t, wt, "rev-parse", "HEAD")

	// Simulate remote host workspace client
	ws := newRealGitWorkspaceClient(t, "remote-box")
	mgr := NewManager(st, ws)

	artFile, err := mgr.Register(ctx, RegisterInput{
		IterationID: iterID, TaskID: "T1", AttemptNo: 1,
		Kind: store.ArtifactKindFile, Host: "remote-box", WorkspaceRoot: wt, RelPath: "shared.txt",
	})
	if err != nil {
		t.Fatalf("register file: %v", err)
	}
	artDir, err := mgr.Register(ctx, RegisterInput{
		IterationID: iterID, TaskID: "T1", AttemptNo: 1,
		Kind: store.ArtifactKindDirectory, Host: "remote-box", WorkspaceRoot: wt, RelPath: "out",
	})
	if err != nil {
		t.Fatalf("register dir: %v", err)
	}

	// Main also modifies shared.txt differently in a merge commit so landedCommit:shared.txt != taskHead:shared.txt
	runGit(t, repo, "merge", "--no-ff", "-m", "merge task", "task/t1")
	if err := os.WriteFile(filepath.Join(repo, "shared.txt"), []byte("line1\ntask-line\npost-merge\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(t, repo, "add", "shared.txt")
	runGit(t, repo, "commit", "--amend", "--no-edit")
	landedCommit := runGit(t, repo, "rev-parse", "HEAD")

	// Repoint before reclaiming worktree: shared.txt must fall back to taskHead, out/ matches landedCommit
	n, err := mgr.RepointTaskArtifactsOnLanding(ctx, store.LandingRun{
		IterationID:    iterID,
		TaskID:         "T1",
		AttemptNo:      1,
		Host:           "remote-box",
		RepoRoot:       repo,
		TaskHeadCommit: taskHead,
		LandedCommit:   landedCommit,
		State:          store.LandingStateLanded,
	})
	if err != nil || n != 2 {
		t.Fatalf("repoint got n=%d err=%v, want n=2", n, err)
	}

	// Delete the task worktree completely
	runGit(t, repo, "worktree", "remove", "--force", wt)

	// Verify both artifacts still pass after worktree removal, and commit_sha stayed empty!
	vFile, err := mgr.Verify(ctx, VerifyInput{IterationID: iterID, RefID: artFile.RefID})
	if err != nil || vFile.Status != store.ArtifactStatusVerified || vFile.NeedsRepair {
		t.Fatalf("verify file failed: %+v err=%v", vFile, err)
	}
	if vFile.Artifact.CommitSHA != "" || vFile.Artifact.LandedCommit != taskHead {
		t.Fatalf("expected commit_sha empty & landed_commit=%s, got commit_sha=%q landed=%q",
			taskHead, vFile.Artifact.CommitSHA, vFile.Artifact.LandedCommit)
	}

	vDir, err := mgr.Verify(ctx, VerifyInput{IterationID: iterID, RefID: artDir.RefID})
	if err != nil || vDir.Status != store.ArtifactStatusVerified || vDir.NeedsRepair {
		t.Fatalf("verify dir failed: %+v err=%v", vDir, err)
	}
	if vDir.Artifact.LandedCommit != landedCommit {
		t.Fatalf("expected dir landed_commit=%s, got %q", landedCommit, vDir.Artifact.LandedCommit)
	}

	// ListGitDir must unquote non-ASCII filename cleanly
	opened, cleanup, err := mgr.openWorkspace(ctx, "remote-box", repo)
	if err != nil {
		t.Fatal(err)
	}
	defer cleanup()
	entries, ok, err := ListGitDir(ctx, ws, opened.WorkspaceRef, "remote-box", "", landedCommit, "out")
	if err != nil || !ok || len(entries) != 1 || entries[0].Name != "报告.md" {
		t.Fatalf("ListGitDir got entries=%+v ok=%v err=%v", entries, ok, err)
	}

	// Tampered LandedObjectID must report replaced (not verified)
	if _, err := st.RelocateArtifactToGitCommit(ctx, artFile.RefID, "remote-box", repo, taskHead, "deadbeef", store.ArtifactStatusVerified, ""); err != nil {
		t.Fatal(err)
	}
	vTampered, err := mgr.Verify(ctx, VerifyInput{IterationID: iterID, RefID: artFile.RefID})
	if err != nil || vTampered.Status != store.ArtifactStatusReplaced || !vTampered.NeedsRepair {
		t.Fatalf("expected tampered object to be replaced, got %+v err=%v", vTampered, err)
	}

	// Confirm no leftover iter-read-* temp worktrees
	wtEntries, _ := os.ReadDir(filepath.Join(repo, ".worktrees"))
	for _, e := range wtEntries {
		if strings.HasPrefix(e.Name(), "iter-read-") {
			t.Fatalf("leftover temp read worktree %q", e.Name())
		}
	}
}

// A snapshot of a process that was killed is removed by the next one; one in use, and another gateway's, are not.
func TestStaleSnapshotsAreDropped(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(ctx, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if _, err := st.CreateIteration(ctx, domain.Iteration{ID: "it", Title: "t", Direction: "d", Status: domain.IterationRunning}, "e1", "test"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.CreateTask(ctx, domain.Task{IterationID: "it", ID: "T1", Title: "T1", Source: domain.SourceManual, Status: domain.TaskAccepted, CurrentAttempt: 1}, "e2", "test"); err != nil {
		t.Fatal(err)
	}
	repo := t.TempDir()
	runGit(t, repo, "init", "-b", "main")
	runGit(t, repo, "-c", "user.email=dev@example.com", "-c", "user.name=Dev", "commit", "--allow-empty", "-m", "base")
	head := runGit(t, repo, "rev-parse", "HEAD")
	if _, err := st.CreateLandingRun(ctx, store.LandingRun{ID: "run1", IterationID: "it", TaskID: "T1", AttemptNo: 1, RepoRoot: repo, State: store.LandingStateLanded}); err != nil {
		t.Fatal(err)
	}
	ws := newRealGitWorkspaceClient(t, "local")
	mgr := NewManager(st, ws)
	opened, _, err := mgr.openWorkspace(ctx, "local", repo)
	if err != nil {
		t.Fatal(err)
	}
	inUse, err := OpenGitSnapshot(ctx, st, ws, opened.WorkspaceRef, "local", "", head)
	if err != nil {
		t.Fatal(err)
	}
	before := startedAt.Add(-time.Minute).UnixMilli()
	stale := fmt.Sprintf(".worktrees/iter-read-%s-%d-00", snapshotOwner(st), before)
	others := fmt.Sprintf(".worktrees/iter-read-ffffffff-%d-00", before)
	runGit(t, repo, "worktree", "add", "--detach", stale, head)
	runGit(t, repo, "worktree", "add", "--detach", others, head)
	if err := mgr.DropStaleSnapshots(ctx); err != nil {
		t.Fatal(err)
	}
	list := runGit(t, repo, "worktree", "list")
	if strings.Contains(list, stale) || !strings.Contains(list, others) || !strings.Contains(list, inUse.worktreeRel) {
		t.Fatalf("left:\n%s", list)
	}
}
