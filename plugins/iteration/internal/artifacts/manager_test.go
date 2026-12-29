package artifacts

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

func (c *localTestWorkspace) ReadFile(_ context.Context, _ gatewayplugin.WorkspaceReadFileParams) (gatewayplugin.WorkspaceReadFileResult, error) {
	return gatewayplugin.WorkspaceReadFileResult{}, nil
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

func runGitCmd(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
	}
	return strings.TrimSpace(string(out))
}

func TestArtifactsRegisterAndDetectMissingOrReplaced(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	repoDir := t.TempDir()

	runGitCmd(t, repoDir, "init", "-b", "main")
	runGitCmd(t, repoDir, "config", "user.email", "test@example.com")
	runGitCmd(t, repoDir, "config", "user.name", "Test User")

	reportPath := filepath.Join(repoDir, "out", "report.md")
	if err := os.MkdirAll(filepath.Dir(reportPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(reportPath, []byte("initial report\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	bundleDir := filepath.Join(repoDir, "dist")
	if err := os.MkdirAll(bundleDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(bundleDir, "a.txt"), []byte("alpha\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGitCmd(t, repoDir, "add", ".")
	runGitCmd(t, repoDir, "commit", "-m", "initial")
	headSHA := runGitCmd(t, repoDir, "rev-parse", "HEAD")

	st, err := store.Open(ctx, dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	if _, err := st.CreateIteration(ctx, domain.Iteration{ID: "iter1", Title: "Iter 1"}, "evt-iter1", "test"); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateIteration(ctx, domain.Iteration{ID: "iter2", Title: "Iter 2"}, "evt-iter2", "test"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.CreateTask(ctx, domain.Task{IterationID: "iter1", ID: "t1", Title: "Build", Source: domain.SourceManual}, "evt-t1", "test"); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(st, newLocalTestWorkspace())

	// 1. File artifact
	fileArt, err := mgr.Register(ctx, RegisterInput{
		IterationID: "iter1", TaskID: "t1", AttemptNo: 1,
		Kind: store.ArtifactKindFile, Title: "Report",
		Host: "local", WorkspaceRoot: repoDir, RelPath: "out/report.md",
	})
	if err != nil {
		t.Fatalf("register file artifact: %v", err)
	}

	// 2. Directory artifact
	dirArt, err := mgr.Register(ctx, RegisterInput{
		IterationID: "iter1", TaskID: "t1", AttemptNo: 1,
		Kind: store.ArtifactKindDirectory, Title: "Dist",
		Host: "local", WorkspaceRoot: repoDir, RelPath: "dist",
	})
	if err != nil {
		t.Fatalf("register dir artifact: %v", err)
	}

	// 3. Git commit artifact
	commitArt, err := mgr.Register(ctx, RegisterInput{
		IterationID: "iter1", TaskID: "t1", AttemptNo: 1,
		Kind: store.ArtifactKindGitCommit, Title: "Commit",
		Host: "local", WorkspaceRoot: repoDir, CommitSHA: headSHA,
	})
	if err != nil {
		t.Fatalf("register commit artifact: %v", err)
	}

	// 4. Link artifact
	linkArt, err := mgr.Register(ctx, RegisterInput{
		IterationID: "iter1", TaskID: "t1", AttemptNo: 1,
		Kind: store.ArtifactKindLink, Title: "PR",
		LinkURL: "https://example.com/pull/42",
	})
	if err != nil {
		t.Fatalf("register link artifact: %v", err)
	}

	// Path escape refused
	if _, err := mgr.Register(ctx, RegisterInput{
		IterationID: "iter1", TaskID: "t1", Kind: store.ArtifactKindFile,
		Host: "local", WorkspaceRoot: repoDir, RelPath: "../escape.txt",
	}); !errors.Is(err, ErrInvalidArtifact) {
		t.Fatalf("expected ErrInvalidArtifact for escaping path, got %v", err)
	}

	// Cross-iteration verify refused
	if _, err := mgr.Verify(ctx, VerifyInput{IterationID: "iter2", RefID: fileArt.RefID}); !errors.Is(err, ErrCrossIterationRef) {
		t.Fatalf("expected ErrCrossIterationRef, got %v", err)
	}

	// Initial verify passes for all 4 kinds
	for _, ref := range []string{fileArt.RefID, dirArt.RefID, commitArt.RefID, linkArt.RefID} {
		res, err := mgr.Verify(ctx, VerifyInput{IterationID: "iter1", RefID: ref})
		if err != nil || res.Status != store.ArtifactStatusVerified || res.NeedsRepair {
			t.Fatalf("verify %s failed: %+v err=%v", ref, res, err)
		}
	}

	// Mutate file -> replaced & needsRepair
	if err := os.WriteFile(reportPath, []byte("tampered report\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	repRes, err := mgr.Verify(ctx, VerifyInput{IterationID: "iter1", RefID: fileArt.RefID})
	if err != nil || repRes.Status != store.ArtifactStatusReplaced || !repRes.NeedsRepair {
		t.Fatalf("expected replaced+needsRepair for modified file, got %+v err=%v", repRes, err)
	}

	// Delete file -> missing & needsRepair
	if err := os.Remove(reportPath); err != nil {
		t.Fatal(err)
	}
	missRes, err := mgr.Verify(ctx, VerifyInput{IterationID: "iter1", RefID: fileArt.RefID})
	if err != nil || missRes.Status != store.ArtifactStatusMissing || !missRes.NeedsRepair {
		t.Fatalf("expected missing+needsRepair for deleted file, got %+v err=%v", missRes, err)
	}

	// Mutate directory -> replaced & needsRepair
	if err := os.WriteFile(filepath.Join(bundleDir, "b.txt"), []byte("beta\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	dirRes, err := mgr.Verify(ctx, VerifyInput{IterationID: "iter1", RefID: dirArt.RefID})
	if err != nil || dirRes.Status != store.ArtifactStatusReplaced || !dirRes.NeedsRepair {
		t.Fatalf("expected replaced+needsRepair for modified dir, got %+v err=%v", dirRes, err)
	}
}
