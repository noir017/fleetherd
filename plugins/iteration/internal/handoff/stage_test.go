package handoff

import (
	"context"
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/artifacts"
	"github.com/noir017/fleetherd/plugins/iteration/internal/dag"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspaceclient"
	"github.com/noir017/fleetherd/plugins/iteration/internal/worktree"
)

type localFileOpsWorkspace struct {
	*localTestWorkspace
}

func newLocalFileOpsWorkspace() *localFileOpsWorkspace {
	return &localFileOpsWorkspace{localTestWorkspace: newLocalTestWorkspace()}
}

func (c *localFileOpsWorkspace) WriteFile(_ context.Context, params gatewayplugin.WorkspaceWriteFileParams) (gatewayplugin.WorkspaceWriteFileResult, error) {
	if err := workspaceclient.CheckWrite(params); err != nil {
		return gatewayplugin.WorkspaceWriteFileResult{}, err
	}
	abs := filepath.Join(c.roots[params.WorkspaceRef], filepath.FromSlash(params.Path))
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		return gatewayplugin.WorkspaceWriteFileResult{}, err
	}
	var data []byte
	if params.Encoding == "base64" {
		raw, err := base64.StdEncoding.DecodeString(params.Content)
		if err != nil {
			return gatewayplugin.WorkspaceWriteFileResult{}, err
		}
		data = raw
	} else {
		data = []byte(params.Content)
	}
	if err := os.WriteFile(abs, data, 0o644); err != nil {
		return gatewayplugin.WorkspaceWriteFileResult{}, err
	}
	return gatewayplugin.WorkspaceWriteFileResult{Size: int64(len(data))}, nil
}

func (c *localFileOpsWorkspace) Mkdirp(_ context.Context, params gatewayplugin.WorkspacePathParams) (gatewayplugin.WorkspaceMkdirpResult, error) {
	abs := filepath.Join(c.roots[params.WorkspaceRef], filepath.FromSlash(params.Path))
	if err := os.MkdirAll(abs, 0o755); err != nil {
		return gatewayplugin.WorkspaceMkdirpResult{}, err
	}
	return gatewayplugin.WorkspaceMkdirpResult{Created: true}, nil
}

func (c *localFileOpsWorkspace) Rename(_ context.Context, params gatewayplugin.WorkspaceRenameParams) (gatewayplugin.WorkspaceRenameResult, error) {
	from := filepath.Join(c.roots[params.WorkspaceRef], filepath.FromSlash(params.From))
	to := filepath.Join(c.roots[params.WorkspaceRef], filepath.FromSlash(params.To))
	if err := os.Rename(from, to); err != nil {
		return gatewayplugin.WorkspaceRenameResult{}, err
	}
	return gatewayplugin.WorkspaceRenameResult{Renamed: true}, nil
}

func (c *localFileOpsWorkspace) Remove(_ context.Context, params gatewayplugin.WorkspacePathParams) (gatewayplugin.WorkspaceRemoveResult, error) {
	abs := filepath.Join(c.roots[params.WorkspaceRef], filepath.FromSlash(params.Path))
	if err := os.RemoveAll(abs); err != nil {
		return gatewayplugin.WorkspaceRemoveResult{}, err
	}
	return gatewayplugin.WorkspaceRemoveResult{Removed: true}, nil
}

func TestStageTaskInputsIsolatedReadOnlyAndOversized(t *testing.T) {
	ctx := context.Background()
	fx := setupFixture(t)
	ws := newLocalFileOpsWorkspace()
	artMgr := artifacts.NewManager(fx.st, ws)
	mgr := NewManager(fx.st, ws)

	mustCreateTask(t, fx.st, "iter1", "T1", "Write secret")
	mustCreateTask(t, fx.st, "iter1", "T2", "Copy secret")
	if _, err := dag.ApplyUpdate(ctx, fx.st, "iter1", dag.GraphUpdate{
		Add: []dag.EdgeInput{{TaskID: "T2", DependsOnTaskID: "T1"}},
	}, "evt-dep-1", "test"); err != nil {
		t.Fatalf("ApplyUpdate: %v", err)
	}
	_, att := mustAcceptTaskWithSummary(t, fx.st, "iter1", "T1", "Wrote code.md and big.bin")

	preservedDir := t.TempDir()
	mustWriteFile(t, filepath.Join(preservedDir, "code.md"), "PASS=alpha-42\n")
	mustWriteFile(t, filepath.Join(preservedDir, "big.bin"), strings.Repeat("X", 2048))

	if _, err := artMgr.Register(ctx, artifacts.RegisterInput{
		IterationID: "iter1", TaskID: "T1", AttemptNo: att.AttemptNo,
		Kind: store.ArtifactKindFile, Title: "Code", Host: "local", WorkspaceRoot: preservedDir, RelPath: "code.md",
	}); err != nil {
		t.Fatalf("Register code.md: %v", err)
	}
	if _, err := artMgr.Register(ctx, artifacts.RegisterInput{
		IterationID: "iter1", TaskID: "T1", AttemptNo: att.AttemptNo,
		Kind: store.ArtifactKindFile, Title: "Big", Host: "local", WorkspaceRoot: preservedDir, RelPath: "big.bin",
	}); err != nil {
		t.Fatalf("Register big.bin: %v", err)
	}

	t2Dir := t.TempDir()
	t.Cleanup(func() { worktree.MakeLocalTreeWritable(filepath.Join(t2Dir, ".fleetherd-iter", "inputs")) })

	inputs, err := mgr.GetTaskInputs(ctx, GetTaskInputsRequest{IterationID: "iter1", TaskID: "T2", BindAttemptNo: 1})
	if err != nil {
		t.Fatalf("GetTaskInputs: %v", err)
	}
	staged, err := mgr.StageTaskInputs(ctx, StageInputsRequest{
		Host: "local", WorkDir: t2Dir, Inputs: inputs, MaxFileBytes: 512,
	})
	if err != nil {
		t.Fatalf("StageTaskInputs: %v", err)
	}

	stagedCode := filepath.Join(t2Dir, ".fleetherd-iter", "inputs", "T1", "code.md")
	got, err := os.ReadFile(stagedCode)
	if err != nil || string(got) != "PASS=alpha-42\n" {
		t.Fatalf("expected staged code.md, got %q err=%v", string(got), err)
	}
	if fi, err := os.Stat(stagedCode); err != nil || fi.Mode().Perm()&0o222 != 0 {
		t.Fatalf("expected read-only staged file, mode=%v err=%v", fi.Mode().Perm(), err)
	}
	if fi, err := os.Stat(filepath.Dir(stagedCode)); err != nil || fi.Mode().Perm()&0o200 == 0 {
		t.Fatalf("the person could not delete %s: mode=%v err=%v", filepath.Dir(stagedCode), fi.Mode().Perm(), err)
	}
	if _, err := os.Stat(filepath.Join(t2Dir, ".fleetherd-iter", "inputs", "T1", "big.bin")); !os.IsNotExist(err) {
		t.Fatalf("oversized big.bin should not be copied into inputs/")
	}
	manifestBytes, err := os.ReadFile(filepath.Join(t2Dir, ".fleetherd-iter", "inputs", "T1", "MANIFEST.md"))
	if err != nil {
		t.Fatalf("read MANIFEST.md: %v", err)
	}
	if !strings.Contains(string(manifestBytes), "big.bin") || !strings.Contains(string(manifestBytes), filepath.Join(preservedDir, "big.bin")) {
		t.Fatalf("manifest missing oversized readable path: %s", string(manifestBytes))
	}

	prompt := FormatPromptInputs(staged)
	if strings.Contains(prompt, "fetch artifact content on demand by refId") {
		t.Fatalf("prompt must not tell agent to fetch by refId: %s", prompt)
	}
	if !strings.Contains(prompt, "path=.fleetherd-iter/inputs/T1/code.md (read-only)") {
		t.Fatalf("prompt missing staged path: %s", prompt)
	}
	if !strings.Contains(prompt, "oversized (2048 bytes") || !strings.Contains(prompt, "MANIFEST.md") {
		t.Fatalf("prompt missing oversized manifest hint: %s", prompt)
	}
}

func TestStageTaskInputsGitCommitInPlaceSkipAndGitInfoExclude(t *testing.T) {
	ctx := context.Background()
	fx := setupFixture(t)
	ws := newLocalFileOpsWorkspace()
	artMgr := artifacts.NewManager(fx.st, ws)
	mgr := NewManager(fx.st, ws)

	repo := fx.repoDir
	mustWriteFile(t, filepath.Join(repo, "in_tree.txt"), "already here\n")
	mustWriteFile(t, filepath.Join(repo, "from_commit.txt"), "from landed commit\n")
	runGit(t, repo, "add", ".")
	runGit(t, repo, "commit", "-m", "land T1")
	landedSHA := runGit(t, repo, "rev-parse", "HEAD")

	mustCreateTask(t, fx.st, "iter1", "T1", "Code")
	mustCreateTask(t, fx.st, "iter1", "T2", "Next")
	if _, err := dag.ApplyUpdate(ctx, fx.st, "iter1", dag.GraphUpdate{
		Add: []dag.EdgeInput{{TaskID: "T2", DependsOnTaskID: "T1"}},
	}, "evt-dep-2", "test"); err != nil {
		t.Fatalf("ApplyUpdate: %v", err)
	}
	_, att := mustAcceptTaskWithSummary(t, fx.st, "iter1", "T1", "Landed")

	a1, err := artMgr.Register(ctx, artifacts.RegisterInput{
		IterationID: "iter1", TaskID: "T1", AttemptNo: att.AttemptNo,
		Kind: store.ArtifactKindFile, Host: "local", WorkspaceRoot: repo, RelPath: "in_tree.txt",
	})
	if err != nil {
		t.Fatalf("Register in_tree: %v", err)
	}
	a2, err := artMgr.Register(ctx, artifacts.RegisterInput{
		IterationID: "iter1", TaskID: "T1", AttemptNo: att.AttemptNo,
		Kind: store.ArtifactKindFile, Host: "local", WorkspaceRoot: repo, RelPath: "from_commit.txt",
	})
	if err != nil {
		t.Fatalf("Register from_commit: %v", err)
	}
	if _, err := fx.st.RelocateArtifactToGitCommit(ctx, a1.RefID, "local", repo, landedSHA, "", store.ArtifactStatusVerified, "landed"); err != nil {
		t.Fatalf("RelocateArtifactToGitCommit a1: %v", err)
	}
	if _, err := fx.st.RelocateArtifactToGitCommit(ctx, a2.RefID, "local", repo, landedSHA, "", store.ArtifactStatusVerified, "landed"); err != nil {
		t.Fatalf("RelocateArtifactToGitCommit a2: %v", err)
	}

	// Simulate T2 worktree where in_tree.txt is present, but from_commit.txt was removed later.
	if err := os.Remove(filepath.Join(repo, "from_commit.txt")); err != nil {
		t.Fatalf("remove from_commit.txt: %v", err)
	}
	t.Cleanup(func() { worktree.MakeLocalTreeWritable(filepath.Join(repo, ".fleetherd-iter", "inputs")) })

	inputs, err := mgr.GetTaskInputs(ctx, GetTaskInputsRequest{IterationID: "iter1", TaskID: "T2", BindAttemptNo: 1})
	if err != nil {
		t.Fatalf("GetTaskInputs: %v", err)
	}
	staged, err := mgr.StageTaskInputs(ctx, StageInputsRequest{
		Host: "local", WorkDir: repo, RepoRoot: repo, Inputs: inputs,
	})
	if err != nil {
		t.Fatalf("StageTaskInputs: %v", err)
	}

	if _, err := os.Stat(filepath.Join(repo, ".fleetherd-iter", "inputs", "T1", "in_tree.txt")); !os.IsNotExist(err) {
		t.Fatalf("in_tree.txt already in workspace should not be duplicated into inputs/")
	}
	got, err := os.ReadFile(filepath.Join(repo, ".fleetherd-iter", "inputs", "T1", "from_commit.txt"))
	if err != nil || string(got) != "from landed commit\n" {
		t.Fatalf("expected from_commit.txt from landed commit, got %q err=%v", string(got), err)
	}
	excludeBytes, err := os.ReadFile(filepath.Join(repo, ".git", "info", "exclude"))
	if err != nil {
		t.Fatalf("read .git/info/exclude: %v", err)
	}
	if !strings.Contains(string(excludeBytes), "/.fleetherd-iter/") || !strings.Contains(string(excludeBytes), "/.worktrees/") {
		t.Fatalf("expected /.fleetherd-iter/ and /.worktrees/ in .git/info/exclude, got:\n%s", string(excludeBytes))
	}
	if _, err := os.Stat(filepath.Join(repo, ".gitignore")); !os.IsNotExist(err) {
		t.Fatalf(".gitignore must not be modified or created")
	}
	status := runGit(t, repo, "status", "--porcelain")
	if strings.Contains(status, ".fleetherd-iter/inputs/") {
		t.Fatalf(".fleetherd-iter/inputs/ must be ignored by git status, got:\n%s", status)
	}
	prompt := FormatPromptInputs(staged)
	if !strings.Contains(prompt, "path=in_tree.txt (already in working directory)") ||
		!strings.Contains(prompt, "path=.fleetherd-iter/inputs/T1/from_commit.txt (read-only)") {
		t.Fatalf("unexpected prompt:\n%s", prompt)
	}
}

// A job may hand over a file of that very name, and its next one gets it as it was written.
func TestStagedManifestLeavesAHandedOverFileOfThatNameAlone(t *testing.T) {
	ctx := context.Background()
	fx := setupFixture(t)
	ws := newLocalFileOpsWorkspace()
	artMgr := artifacts.NewManager(fx.st, ws)
	mgr := NewManager(fx.st, ws)

	mustCreateTask(t, fx.st, "iter1", "T1", "List")
	mustCreateTask(t, fx.st, "iter1", "T2", "Read")
	if _, err := dag.ApplyUpdate(ctx, fx.st, "iter1", dag.GraphUpdate{
		Add: []dag.EdgeInput{{TaskID: "T2", DependsOnTaskID: "T1"}},
	}, "evt-dep-1", "test"); err != nil {
		t.Fatalf("ApplyUpdate: %v", err)
	}
	_, att := mustAcceptTaskWithSummary(t, fx.st, "iter1", "T1", "Wrote the list")
	from := t.TempDir()
	for name, body := range map[string]string{"MANIFEST.md": "the job's own list\n", "MANIFEST-1.md": "and its second\n", "big.bin": strings.Repeat("X", 2048)} {
		mustWriteFile(t, filepath.Join(from, name), body)
		if _, err := artMgr.Register(ctx, artifacts.RegisterInput{
			IterationID: "iter1", TaskID: "T1", AttemptNo: att.AttemptNo,
			Kind: store.ArtifactKindFile, Title: name, Host: "local", WorkspaceRoot: from, RelPath: name,
		}); err != nil {
			t.Fatalf("Register %s: %v", name, err)
		}
	}
	workDir := t.TempDir()
	t.Cleanup(func() { worktree.MakeLocalTreeWritable(filepath.Join(workDir, ".fleetherd-iter", "inputs")) })
	inputs, err := mgr.GetTaskInputs(ctx, GetTaskInputsRequest{IterationID: "iter1", TaskID: "T2", BindAttemptNo: 1})
	if err != nil {
		t.Fatalf("GetTaskInputs: %v", err)
	}
	dir := filepath.Join(workDir, ".fleetherd-iter", "inputs", "T1")
	// The second time over what the first left there, as a job that is done again has it.
	for round := 1; round <= 2; round++ {
		staged, err := mgr.StageTaskInputs(ctx, StageInputsRequest{Host: "local", WorkDir: workDir, Inputs: inputs, MaxFileBytes: 512})
		if err != nil {
			t.Fatalf("StageTaskInputs: %v", err)
		}
		for name, want := range map[string]string{"MANIFEST.md": "the job's own list\n", "MANIFEST-1.md": "and its second\n"} {
			if got, err := os.ReadFile(filepath.Join(dir, name)); err != nil || string(got) != want {
				t.Fatalf("round %d: %s = %q, %v", round, name, got, err)
			}
		}
		list, err := os.ReadFile(filepath.Join(dir, "MANIFEST-2.md"))
		if err != nil || !strings.Contains(string(list), "oversized (2048 bytes") {
			t.Fatalf("round %d: our own list: %q, %v", round, list, err)
		}
		if _, err := os.Stat(filepath.Join(dir, "MANIFEST-3.md")); !os.IsNotExist(err) {
			t.Fatalf("round %d: a list of the round before was left: %v", round, err)
		}
		for _, a := range staged.Prerequisites[0].Artifacts {
			if a.Oversized && a.ManifestPath != ".fleetherd-iter/inputs/T1/MANIFEST-2.md" {
				t.Fatalf("round %d: the brief points at %q", round, a.ManifestPath)
			}
		}
	}
}
