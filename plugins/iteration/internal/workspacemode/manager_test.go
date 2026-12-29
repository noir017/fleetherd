package workspacemode

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/artifacts"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspaceclient"
)

// localFileOpsClient implements workspaceclient.FileOpsClient against real local temp directories.
type localFileOpsClient struct {
	mu      sync.Mutex
	nextRef int
	refs    map[string]string
}

func newLocalFileOpsClient() *localFileOpsClient {
	return &localFileOpsClient{refs: make(map[string]string)}
}

func (c *localFileOpsClient) Open(_ context.Context, params gatewayplugin.WorkspaceOpenParams) (gatewayplugin.WorkspaceOpenResult, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.nextRef++
	ref := "wsref-" + time.Now().Format("150405") + "-" + string(rune('a'+(c.nextRef%26))) + "-" + filepath.Base(params.Root)
	abs, err := filepath.Abs(params.Root)
	if err != nil {
		return gatewayplugin.WorkspaceOpenResult{}, err
	}
	c.refs[ref] = abs
	host := params.Host
	if host == "" {
		host = "local"
	}
	return gatewayplugin.WorkspaceOpenResult{
		WorkspaceRef: ref,
		Host:         host,
		Root:         abs,
	}, nil
}

func (c *localFileOpsClient) Close(_ context.Context, params gatewayplugin.WorkspaceCloseParams) (gatewayplugin.WorkspaceCloseResult, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.refs, params.WorkspaceRef)
	return gatewayplugin.WorkspaceCloseResult{Closed: true}, nil
}

func (c *localFileOpsClient) resolve(ref, rel string) (string, error) {
	c.mu.Lock()
	root, ok := c.refs[ref]
	c.mu.Unlock()
	if !ok {
		return "", errors.New("unknown workspaceRef")
	}
	if rel == "" || rel == "." {
		return root, nil
	}
	target := filepath.Clean(filepath.Join(root, filepath.FromSlash(rel)))
	if target != root && !strings.HasPrefix(target, root+string(filepath.Separator)) {
		return "", errors.New("path escapes workspace root")
	}
	return target, nil
}

func (c *localFileOpsClient) Stat(_ context.Context, params gatewayplugin.WorkspaceStatParams) (gatewayplugin.WorkspaceStatResult, error) {
	p, err := c.resolve(params.WorkspaceRef, params.Path)
	if err != nil {
		return gatewayplugin.WorkspaceStatResult{}, err
	}
	info, err := os.Stat(p)
	if errors.Is(err, os.ErrNotExist) {
		return gatewayplugin.WorkspaceStatResult{Exists: false}, nil
	}
	if err != nil {
		return gatewayplugin.WorkspaceStatResult{}, err
	}
	isDir := info.IsDir()
	size := info.Size()
	mtime := float64(info.ModTime().UnixMilli())
	res := gatewayplugin.WorkspaceStatResult{
		Exists:  true,
		Dir:     &isDir,
		Size:    &size,
		MtimeMs: &mtime,
	}
	if !isDir && params.IncludeSHA256 {
		raw, rErr := os.ReadFile(p)
		if rErr != nil {
			return gatewayplugin.WorkspaceStatResult{}, rErr
		}
		sum := sha256.Sum256(raw)
		res.SHA256 = hex.EncodeToString(sum[:])
	}
	return res, nil
}

func (c *localFileOpsClient) ListDir(_ context.Context, params gatewayplugin.WorkspaceListDirParams) (gatewayplugin.WorkspaceListDirResult, error) {
	p, err := c.resolve(params.WorkspaceRef, params.Path)
	if err != nil {
		return gatewayplugin.WorkspaceListDirResult{}, err
	}
	entries, err := os.ReadDir(p)
	if err != nil {
		return gatewayplugin.WorkspaceListDirResult{}, err
	}
	out := make([]gatewayplugin.WorkspaceDirEntry, 0, len(entries))
	for _, e := range entries {
		out = append(out, gatewayplugin.WorkspaceDirEntry{
			Name: e.Name(),
			Dir:  e.IsDir(),
		})
	}
	return gatewayplugin.WorkspaceListDirResult{Entries: out}, nil
}

func (c *localFileOpsClient) ReadFile(_ context.Context, params gatewayplugin.WorkspaceReadFileParams) (gatewayplugin.WorkspaceReadFileResult, error) {
	p, err := c.resolve(params.WorkspaceRef, params.Path)
	if err != nil {
		return gatewayplugin.WorkspaceReadFileResult{}, err
	}
	raw, err := os.ReadFile(p)
	if err != nil {
		return gatewayplugin.WorkspaceReadFileResult{}, err
	}
	if err := workspaceclient.CheckRead(params, len(raw)); err != nil {
		return gatewayplugin.WorkspaceReadFileResult{}, err
	}
	info, err := os.Stat(p)
	if err != nil {
		return gatewayplugin.WorkspaceReadFileResult{}, err
	}
	sum := sha256.Sum256(raw)
	enc := params.Encoding
	if enc == "" {
		enc = "utf8"
	}
	content := string(raw)
	if enc == "base64" {
		content = base64.StdEncoding.EncodeToString(raw)
	}
	return gatewayplugin.WorkspaceReadFileResult{
		Content:  content,
		Encoding: enc,
		Size:     int64(len(raw)),
		MtimeMs:  float64(info.ModTime().UnixMilli()),
		SHA256:   hex.EncodeToString(sum[:]),
	}, nil
}

func (c *localFileOpsClient) WriteFile(_ context.Context, params gatewayplugin.WorkspaceWriteFileParams) (gatewayplugin.WorkspaceWriteFileResult, error) {
	if err := workspaceclient.CheckWrite(params); err != nil {
		return gatewayplugin.WorkspaceWriteFileResult{}, err
	}
	p, err := c.resolve(params.WorkspaceRef, params.Path)
	if err != nil {
		return gatewayplugin.WorkspaceWriteFileResult{}, err
	}
	var raw []byte
	if params.Encoding == "base64" {
		raw, err = base64.StdEncoding.DecodeString(params.Content)
		if err != nil {
			return gatewayplugin.WorkspaceWriteFileResult{}, err
		}
	} else {
		raw = []byte(params.Content)
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return gatewayplugin.WorkspaceWriteFileResult{}, err
	}
	if err := os.WriteFile(p, raw, 0o644); err != nil {
		return gatewayplugin.WorkspaceWriteFileResult{}, err
	}
	info, _ := os.Stat(p)
	sum := sha256.Sum256(raw)
	var mtime float64
	if info != nil {
		mtime = float64(info.ModTime().UnixMilli())
	}
	return gatewayplugin.WorkspaceWriteFileResult{
		MtimeMs: mtime,
		Size:    int64(len(raw)),
		SHA256:  hex.EncodeToString(sum[:]),
	}, nil
}

func (c *localFileOpsClient) Mkdirp(_ context.Context, params gatewayplugin.WorkspacePathParams) (gatewayplugin.WorkspaceMkdirpResult, error) {
	p, err := c.resolve(params.WorkspaceRef, params.Path)
	if err != nil {
		return gatewayplugin.WorkspaceMkdirpResult{}, err
	}
	if err := os.MkdirAll(p, 0o755); err != nil {
		return gatewayplugin.WorkspaceMkdirpResult{}, err
	}
	return gatewayplugin.WorkspaceMkdirpResult{Created: true}, nil
}

func (c *localFileOpsClient) Rename(_ context.Context, params gatewayplugin.WorkspaceRenameParams) (gatewayplugin.WorkspaceRenameResult, error) {
	from, err := c.resolve(params.WorkspaceRef, params.From)
	if err != nil {
		return gatewayplugin.WorkspaceRenameResult{}, err
	}
	to, err := c.resolve(params.WorkspaceRef, params.To)
	if err != nil {
		return gatewayplugin.WorkspaceRenameResult{}, err
	}
	if err := os.Rename(from, to); err != nil {
		return gatewayplugin.WorkspaceRenameResult{}, err
	}
	return gatewayplugin.WorkspaceRenameResult{Renamed: true}, nil
}

func (c *localFileOpsClient) Remove(_ context.Context, params gatewayplugin.WorkspacePathParams) (gatewayplugin.WorkspaceRemoveResult, error) {
	p, err := c.resolve(params.WorkspaceRef, params.Path)
	if err != nil {
		return gatewayplugin.WorkspaceRemoveResult{}, err
	}
	info, err := os.Stat(p)
	if errors.Is(err, os.ErrNotExist) {
		return gatewayplugin.WorkspaceRemoveResult{Removed: false}, nil
	}
	if err != nil {
		return gatewayplugin.WorkspaceRemoveResult{}, err
	}
	if info.IsDir() {
		entries, err := os.ReadDir(p)
		if err != nil {
			return gatewayplugin.WorkspaceRemoveResult{}, err
		}
		if len(entries) > 0 {
			return gatewayplugin.WorkspaceRemoveResult{Removed: false, NotEmpty: true}, nil
		}
	}
	if err := os.Remove(p); err != nil {
		return gatewayplugin.WorkspaceRemoveResult{}, err
	}
	return gatewayplugin.WorkspaceRemoveResult{Removed: true}, nil
}

func (c *localFileOpsClient) Git(_ context.Context, _ gatewayplugin.WorkspaceGitParams) (gatewayplugin.WorkspaceGitResult, error) {
	return gatewayplugin.WorkspaceGitResult{}, errors.New("git not used in non-git workspace test")
}

func openTestStore(t *testing.T) (*store.Store, string) {
	t.Helper()
	dir := t.TempDir()
	st, err := store.Open(context.Background(), dir)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st, dir
}

func seedIterationAndTasks(t *testing.T, st *store.Store, iterID string, taskIDs ...string) domain.Iteration {
	t.Helper()
	ctx := context.Background()
	it, err := st.CreateIteration(ctx, domain.Iteration{
		ID:             iterID,
		Title:          "Test " + iterID,
		Direction:      "Verify workspace modes",
		Status:         domain.IterationRunning,
		MaxConcurrency: 3,
	}, "evt-create-"+iterID, "human:test")
	if err != nil {
		t.Fatalf("create iteration %s: %v", iterID, err)
	}
	for i, tid := range taskIDs {
		_, _, err := st.CreateTask(ctx, domain.Task{
			IterationID: iterID,
			ID:          tid,
			Title:       "Task " + tid,
			Kind:        domain.TaskKindComplete,
			Source:      domain.SourceManual,
			Priority:    10 - i,
			Status:      domain.TaskQueued,
		}, "evt-task-"+iterID+"-"+tid, "human:test")
		if err != nil {
			t.Fatalf("create task %s/%s: %v", iterID, tid, err)
		}
	}
	return it
}

func TestSharedDirSerialByDefaultParallelOptInAndPerDirectoryIsolation(t *testing.T) {
	ctx := context.Background()
	st, _ := openTestStore(t)
	wsClient := newLocalFileOpsClient()
	mgr := NewManager(Dependencies{Store: st, WS: wsClient})

	dirA := t.TempDir()
	dirB := t.TempDir()

	itA1 := seedIterationAndTasks(t, st, "iter-a1", "T1", "T2")
	itA2 := seedIterationAndTasks(t, st, "iter-a2", "T1")
	itB := seedIterationAndTasks(t, st, "iter-b", "T1")

	// Set shared_dir on dirA (default serial) and dirB (default serial).
	polA1, err := mgr.SetPolicy(ctx, SetPolicyInput{
		IterationID: itA1.ID,
		Mode:        store.WorkspaceModeSharedDir,
		Host:        "local",
		BaseRoot:    dirA,
		Actor:       "human:alice",
	})
	if err != nil {
		t.Fatalf("SetPolicy iter-a1: %v", err)
	}
	if polA1.AllowParallel {
		t.Fatalf("expected shared_dir default serial (allowParallel=false)")
	}
	if _, err := mgr.SetPolicy(ctx, SetPolicyInput{
		IterationID: itA2.ID,
		Mode:        store.WorkspaceModeSharedDir,
		Host:        "local",
		BaseRoot:    dirA,
		Actor:       "human:alice",
	}); err != nil {
		t.Fatalf("SetPolicy iter-a2: %v", err)
	}
	if _, err := mgr.SetPolicy(ctx, SetPolicyInput{
		IterationID: itB.ID,
		Mode:        store.WorkspaceModeSharedDir,
		Host:        "local",
		BaseRoot:    dirB,
		Actor:       "human:alice",
	}); err != nil {
		t.Fatalf("SetPolicy iter-b: %v", err)
	}

	gate := mgr.BuildSharedDirGate()

	// Empty directory -> allowed.
	dec, err := gate.Check(ctx, scheduler.DispatchGateContext{Iteration: itA1, ActiveClaims: 0})
	if err != nil || !dec.Allow {
		t.Fatalf("expected allow when idle, got allow=%v code=%s err=%v", dec.Allow, dec.Code, err)
	}

	// Simulate an active claim on iter-a1 (occupying dirA).
	err = st.WithTx(ctx, func(tx *sql.Tx) error {
		_, txErr := st.CreateDispatchClaimTx(ctx, tx, store.CreateDispatchClaimInput{
			IterationID: itA1.ID,
			TaskID:      "T1",
			AgentID:     "worker-a",
			Actor:       "plugin:iteration",
		})
		return txErr
	})
	if err != nil {
		t.Fatalf("CreateDispatchClaimTx: %v", err)
	}

	// Same iteration with 1 active claim -> blocked.
	dec, err = gate.Check(ctx, scheduler.DispatchGateContext{Iteration: itA1, ActiveClaims: 1})
	if err != nil || dec.Allow || dec.Code != "shared_dir_serial_busy" {
		t.Fatalf("expected shared_dir_serial_busy for iter-a1, got %+v err=%v", dec, err)
	}

	// Another iteration sharing the SAME dirA -> also blocked.
	dec, err = gate.Check(ctx, scheduler.DispatchGateContext{Iteration: itA2, ActiveClaims: 0})
	if err != nil || dec.Allow || dec.Code != "shared_dir_serial_busy" {
		t.Fatalf("expected shared_dir_serial_busy for iter-a2 sharing dirA, got %+v err=%v", dec, err)
	}

	// Another iteration using a DIFFERENT dirB -> NOT blocked!
	dec, err = gate.Check(ctx, scheduler.DispatchGateContext{Iteration: itB, ActiveClaims: 0})
	if err != nil || !dec.Allow {
		t.Fatalf("expected iter-b on different dirB to be allowed, got %+v err=%v", dec, err)
	}

	// Non-human cannot enable parallel on shared_dir.
	if _, err := mgr.SetPolicy(ctx, SetPolicyInput{
		IterationID:     itA1.ID,
		Mode:            store.WorkspaceModeSharedDir,
		Host:            "local",
		BaseRoot:        dirA,
		AllowParallel:   true,
		AckConflictRisk: true,
		Actor:           "agent:manager",
	}); !errors.Is(err, ErrHumanActorRequired) {
		t.Fatalf("expected ErrHumanActorRequired for agent enabling parallel, got %v", err)
	}

	// Human without acknowledging conflict risk is rejected.
	if _, err := mgr.SetPolicy(ctx, SetPolicyInput{
		IterationID:     itA1.ID,
		Mode:            store.WorkspaceModeSharedDir,
		Host:            "local",
		BaseRoot:        dirA,
		AllowParallel:   true,
		AckConflictRisk: false,
		Actor:           "human:alice",
	}); !errors.Is(err, ErrParallelRiskNotAcked) {
		t.Fatalf("expected ErrParallelRiskNotAcked, got %v", err)
	}

	// Human explicitly enables parallel with risk ack.
	polParallel, err := mgr.SetPolicy(ctx, SetPolicyInput{
		IterationID:     itA1.ID,
		Mode:            store.WorkspaceModeSharedDir,
		Host:            "local",
		BaseRoot:        dirA,
		AllowParallel:   true,
		AckConflictRisk: true,
		Actor:           "human:alice",
	})
	if err != nil {
		t.Fatalf("enable parallel: %v", err)
	}
	if !polParallel.AllowParallel || !polParallel.ParallelRiskAcked || !strings.Contains(polParallel.ConflictRiskNotice, "overwrite") {
		t.Fatalf("unexpected parallel policy: %+v", polParallel)
	}

	// Gate now allows parallel dispatch on iter-a1.
	dec, err = gate.Check(ctx, scheduler.DispatchGateContext{Iteration: itA1, ActiveClaims: 1})
	if err != nil || !dec.Allow {
		t.Fatalf("expected allow after parallel opt-in, got %+v err=%v", dec, err)
	}
}

func TestSharedDirNonGitBaselineDiffAndRejectionNotice(t *testing.T) {
	ctx := context.Background()
	st, _ := openTestStore(t)
	wsClient := newLocalFileOpsClient()
	mgr := NewManager(Dependencies{Store: st, WS: wsClient})

	// Plain non-git directory with existing files.
	sharedDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(sharedDir, "keep.txt"), []byte("unchanged\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sharedDir, "edit.txt"), []byte("before\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sharedDir, "obsolete.txt"), []byte("remove-me\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	it := seedIterationAndTasks(t, st, "iter-shared", "T1")
	if _, err := mgr.SetPolicy(ctx, SetPolicyInput{
		IterationID: it.ID,
		Mode:        store.WorkspaceModeSharedDir,
		Host:        "local",
		BaseRoot:    sharedDir,
		Actor:       "human:alice",
	}); err != nil {
		t.Fatal(err)
	}

	prep, err := mgr.Prepare(ctx, PrepareInput{
		IterationID: it.ID,
		TaskID:      "T1",
		AttemptNo:   1,
		Host:        "local",
		Cwd:         sharedDir,
	})
	if err != nil {
		t.Fatalf("Prepare shared_dir: %v", err)
	}
	if !strings.Contains(prep.PromptNotice, "in-place") || !strings.Contains(prep.PromptNotice, "roll back") {
		t.Fatalf("expected in-place and no-rollback notice in prompt, got: %s", prep.PromptNotice)
	}
	if prep.Workspace.BaselineCapturedAt == 0 || prep.Workspace.BaselineSnapshotJSON == "" {
		t.Fatalf("expected baseline snapshot captured before execution")
	}

	// Simulate worker edits in-place (no git repo).
	if err := os.WriteFile(filepath.Join(sharedDir, "edit.txt"), []byte("after-update\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sharedDir, "added.txt"), []byte("new-output\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(sharedDir, "obsolete.txt")); err != nil {
		t.Fatal(err)
	}

	diff, err := mgr.ComputeDiff(ctx, it.ID, "T1", 1)
	if err != nil {
		t.Fatalf("ComputeDiff: %v", err)
	}
	if !diff.HasChanges || len(diff.Added) != 1 || len(diff.Modified) != 1 || len(diff.Deleted) != 1 {
		t.Fatalf("unexpected diff: %+v", diff)
	}
	if diff.Added[0].RelPath != "added.txt" || diff.Modified[0].RelPath != "edit.txt" || diff.Deleted[0].RelPath != "obsolete.txt" {
		t.Fatalf("unexpected diff entries: added=%v mod=%v del=%v", diff.Added, diff.Modified, diff.Deleted)
	}

	// Build rejection notice and verify it warns writes remain on disk and includes the diff.
	notice, err := mgr.BuildRejectionNotice(ctx, it.ID, "T1", 1, "missing section 2", "human:alice")
	if err != nil {
		t.Fatalf("BuildRejectionNotice: %v", err)
	}
	if !notice.WritesRetained || !strings.Contains(notice.Notice, "NOT automatically rolled back") {
		t.Fatalf("expected writesRetained notice, got %+v", notice)
	}
	if notice.Diff == nil || !notice.Diff.HasChanges {
		t.Fatalf("expected diff attached to rejection notice")
	}
}

func TestIsolatedDirParallelNoOverwritePreserveCleanupAndRestartOwnership(t *testing.T) {
	ctx := context.Background()
	st, dbDir := openTestStore(t)
	wsClient := newLocalFileOpsClient()
	mgr := NewManager(Dependencies{Store: st, WS: wsClient})
	artMgr := artifacts.NewManager(st, wsClient)

	baseRoot := t.TempDir()
	// Pre-existing user file that cleanup must NEVER touch.
	userFile := filepath.Join(baseRoot, "user-important.txt")
	if err := os.WriteFile(userFile, []byte("hands-off\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	it := seedIterationAndTasks(t, st, "iter-iso", "T1", "T2")
	if _, err := mgr.SetPolicy(ctx, SetPolicyInput{
		IterationID: it.ID,
		Mode:        store.WorkspaceModeIsolatedDir,
		Host:        "local",
		BaseRoot:    baseRoot,
		Actor:       "human:alice",
	}); err != nil {
		t.Fatal(err)
	}

	// Gate allows immediate parallelism for isolated_dir.
	gate := mgr.BuildSharedDirGate()
	dec, err := gate.Check(ctx, scheduler.DispatchGateContext{Iteration: it, ActiveClaims: 2})
	if err != nil || !dec.Allow {
		t.Fatalf("expected isolated_dir to allow parallel dispatch, got %+v err=%v", dec, err)
	}

	// Prepare two isolated directories concurrently for T1 and T2.
	p1, err := mgr.Prepare(ctx, PrepareInput{IterationID: it.ID, TaskID: "T1", AttemptNo: 1, Host: "local"})
	if err != nil {
		t.Fatalf("Prepare T1: %v", err)
	}
	p2, err := mgr.Prepare(ctx, PrepareInput{IterationID: it.ID, TaskID: "T2", AttemptNo: 1, Host: "local"})
	if err != nil {
		t.Fatalf("Prepare T2: %v", err)
	}
	if p1.Workspace.WorkDirAbs == p2.Workspace.WorkDirAbs {
		t.Fatalf("expected distinct isolated directories, got %s", p1.Workspace.WorkDirAbs)
	}

	// Both tasks write same-named artifact outputs/report.txt without overwriting each other.
	if err := os.MkdirAll(filepath.Join(p1.Workspace.WorkDirAbs, "outputs", "bundle"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(p2.Workspace.WorkDirAbs, "outputs"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(p1.Workspace.WorkDirAbs, "outputs", "report.txt"), []byte("payload-T1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(p1.Workspace.WorkDirAbs, "outputs", "bundle", "data.bin"), []byte{0x00, 0x01, 0x02, 0xff}, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(p2.Workspace.WorkDirAbs, "outputs", "report.txt"), []byte("payload-T2\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	art1File, err := artMgr.Register(ctx, artifacts.RegisterInput{
		IterationID:   it.ID,
		TaskID:        "T1",
		AttemptNo:     1,
		Kind:          store.ArtifactKindFile,
		Title:         "T1 Report",
		Host:          "local",
		WorkspaceRoot: p1.Workspace.WorkDirAbs,
		RelPath:       "outputs/report.txt",
	})
	if err != nil {
		t.Fatalf("register T1 file artifact: %v", err)
	}
	art1Dir, err := artMgr.Register(ctx, artifacts.RegisterInput{
		IterationID:   it.ID,
		TaskID:        "T1",
		AttemptNo:     1,
		Kind:          store.ArtifactKindDirectory,
		Title:         "T1 Bundle",
		Host:          "local",
		WorkspaceRoot: p1.Workspace.WorkDirAbs,
		RelPath:       "outputs/bundle",
	})
	if err != nil {
		t.Fatalf("register T1 dir artifact: %v", err)
	}
	art2File, err := artMgr.Register(ctx, artifacts.RegisterInput{
		IterationID:   it.ID,
		TaskID:        "T2",
		AttemptNo:     1,
		Kind:          store.ArtifactKindFile,
		Title:         "T2 Report",
		Host:          "local",
		WorkspaceRoot: p2.Workspace.WorkDirAbs,
		RelPath:       "outputs/report.txt",
	})
	if err != nil {
		t.Fatalf("register T2 file artifact: %v", err)
	}
	if art1File.Digest == art2File.Digest {
		t.Fatalf("expected distinct digests for T1 and T2 same-named outputs")
	}

	// Refuse cleanup when autoPreserve=false and deliverables are not yet preserved.
	noAuto := false
	if _, err := mgr.CleanupIsolatedDir(ctx, CleanupInput{
		IterationID:      it.ID,
		TaskID:           "T1",
		AttemptNo:        1,
		AutoPreserve:     &noAuto,
		RequirePreserved: true,
	}); !errors.Is(err, ErrDeliverablesUnpreserved) {
		t.Fatalf("expected ErrDeliverablesUnpreserved, got %v", err)
	}

	// Cleanup T1 with default auto-preserve: preserves file + dir, removes T1 isolated dir only.
	cleanRes, err := mgr.CleanupIsolatedDir(ctx, CleanupInput{
		IterationID: it.ID,
		TaskID:      "T1",
		AttemptNo:   1,
		Actor:       "plugin:iteration",
	})
	if err != nil {
		t.Fatalf("CleanupIsolatedDir T1: %v", err)
	}
	if cleanRes.Preserved == nil || len(cleanRes.Preserved.Artifacts) != 2 {
		t.Fatalf("expected 2 preserved artifacts, got %+v", cleanRes.Preserved)
	}
	if _, err := os.Stat(p1.Workspace.WorkDirAbs); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected T1 isolated dir removed, stat err=%v", err)
	}
	// User file and sibling task T2 dir remain completely untouched.
	gotUser, err := os.ReadFile(userFile)
	if err != nil || string(gotUser) != "hands-off\n" {
		t.Fatalf("user file was touched! content=%q err=%v", string(gotUser), err)
	}
	gotT2, err := os.ReadFile(filepath.Join(p2.Workspace.WorkDirAbs, "outputs", "report.txt"))
	if err != nil || string(gotT2) != "payload-T2\n" {
		t.Fatalf("sibling T2 dir was touched! content=%q err=%v", string(gotT2), err)
	}

	// Preserved artifacts still verify cleanly via artifacts.Manager after temp dir removal!
	vFile, err := artMgr.Verify(ctx, artifacts.VerifyInput{IterationID: it.ID, RefID: art1File.RefID})
	if err != nil || vFile.NeedsRepair || vFile.Status != store.ArtifactStatusVerified {
		t.Fatalf("expected preserved file artifact verified after cleanup, got %+v err=%v", vFile, err)
	}
	vDir, err := artMgr.Verify(ctx, artifacts.VerifyInput{IterationID: it.ID, RefID: art1Dir.RefID})
	if err != nil || vDir.NeedsRepair || vDir.Status != store.ArtifactStatusVerified {
		t.Fatalf("expected preserved dir artifact verified after cleanup, got %+v err=%v", vDir, err)
	}

	// Simulate gateway/plugin restart by reopening SQLite store.
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}
	st2, err := store.Open(ctx, dbDir)
	if err != nil {
		t.Fatalf("reopen store: %v", err)
	}
	defer func() { _ = st2.Close() }()
	mgr2 := NewManager(Dependencies{Store: st2, WS: wsClient})

	owners, err := mgr2.ResolveOwner(ctx, "local", p2.Workspace.WorkDirAbs)
	if err != nil || len(owners) != 1 || owners[0].IterationID != it.ID || owners[0].TaskID != "T2" {
		t.Fatalf("expected ResolveOwner after restart to identify T2, got %+v err=%v", owners, err)
	}
	// Re-preparing T2 after restart idempotently reuses existing record.
	p2Again, err := mgr2.Prepare(ctx, PrepareInput{IterationID: it.ID, TaskID: "T2", AttemptNo: 1, Host: "local"})
	if err != nil || !p2Again.Reused || p2Again.Workspace.WorkDirAbs != p2.Workspace.WorkDirAbs {
		t.Fatalf("expected idempotent reuse after restart, got %+v err=%v", p2Again, err)
	}
	recRep, err := mgr2.Reconcile(ctx)
	if err != nil || recRep.Checked != 1 || recRep.Reachable != 1 || recRep.Missing != 0 {
		t.Fatalf("unexpected reconcile report: %+v err=%v", recRep, err)
	}
}

// A job sent back goes on in the directory it was in; once that is cleaned away, what was kept of it is brought back.
func TestIsolatedDirAcrossAttempts(t *testing.T) {
	ctx := context.Background()
	st, _ := openTestStore(t)
	wsClient := newLocalFileOpsClient()
	mgr := NewManager(Dependencies{Store: st, WS: wsClient})
	artMgr := artifacts.NewManager(st, wsClient)
	baseRoot := t.TempDir()
	it := seedIterationAndTasks(t, st, "iter-again", "T1")
	if _, err := mgr.SetPolicy(ctx, SetPolicyInput{IterationID: it.ID, Mode: store.WorkspaceModeIsolatedDir, Host: "local", BaseRoot: baseRoot, Actor: "human:alice"}); err != nil {
		t.Fatal(err)
	}
	prepare := func(no int) *PrepareResult {
		t.Helper()
		p, err := mgr.Prepare(ctx, PrepareInput{IterationID: it.ID, TaskID: "T1", AttemptNo: no, Host: "local"})
		if err != nil {
			t.Fatalf("attempt %d: %v", no, err)
		}
		return p
	}
	write := func(p *PrepareResult, body string) {
		t.Helper()
		f := filepath.Join(p.Workspace.WorkDirAbs, "out", "T1.txt")
		if err := os.MkdirAll(filepath.Dir(f), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(f, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	p1 := prepare(1)
	write(p1, "first")
	p2 := prepare(2)
	if p2.Workspace.WorkDirAbs != p1.Workspace.WorkDirAbs || !strings.Contains(p2.PromptNotice, "directory of attempt #1") {
		t.Fatalf("attempt 2 works in %s, not %s: %s", p2.Workspace.WorkDirAbs, p1.Workspace.WorkDirAbs, p2.PromptNotice)
	}
	write(p2, "second")
	if _, err := artMgr.Register(ctx, artifacts.RegisterInput{
		IterationID: it.ID, TaskID: "T1", AttemptNo: 2, Kind: store.ArtifactKindFile, Host: "local", WorkspaceRoot: p2.Workspace.WorkDirAbs, RelPath: "out/T1.txt",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.CleanupIsolatedDir(ctx, CleanupInput{IterationID: it.ID, TaskID: "T1", AttemptNo: 2, Actor: "plugin:iteration"}); err != nil {
		t.Fatalf("accepted and cleaned: %v", err)
	}
	if _, err := os.Stat(p1.Workspace.WorkDirAbs); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("the directory is left behind: %v", err)
	}

	// Reopened after that.
	p3 := prepare(3)
	got, err := os.ReadFile(filepath.Join(p3.Workspace.WorkDirAbs, "out", "T1.txt"))
	if err != nil || string(got) != "second" || p3.Reused {
		t.Fatalf("attempt 3 finds %q, %v", got, err)
	}
	if !strings.Contains(p3.PromptNotice, "1 of the deliverables") {
		t.Fatalf("not told: %s", p3.PromptNotice)
	}
	if _, err := mgr.CleanupIsolatedDir(ctx, CleanupInput{IterationID: it.ID, TaskID: "T1", AttemptNo: 3}); err != nil {
		t.Fatal(err)
	}
}

func TestValidateManagedIsolatedRelPathRefusesUnsafeTargets(t *testing.T) {
	bad := []string{
		"",
		".",
		"..",
		"../outside",
		"/etc/passwd",
		".fleetherd-iter/tasks/iter-1/T1",
		".fleetherd-iter/tasks/iter-1/T2/a1",
		"user-dir/iter-1/T1/a1",
	}
	for _, rel := range bad {
		if err := ValidateManagedIsolatedRelPath(store.DefaultIsolatedRootRel, "iter-1", "T1", 1, rel); err == nil {
			t.Fatalf("expected unsafe path %q to be rejected", rel)
		}
	}
	if err := ValidateManagedIsolatedRelPath(store.DefaultIsolatedRootRel, "iter-1", "T1", 1, ".fleetherd-iter/tasks/iter-1/T1/a1"); err != nil {
		t.Fatalf("expected valid managed path to pass, got %v", err)
	}
}
