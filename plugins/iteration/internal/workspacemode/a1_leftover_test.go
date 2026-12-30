package workspacemode

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/artifacts"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// countingClient counts what would remove a directory.
type countingClient struct {
	*cutClient
	removes int
}

func (c *countingClient) RemoveTree(ctx context.Context, p gatewayplugin.WorkspacePathParams) (gatewayplugin.WorkspaceRemoveTreeResult, error) {
	c.removes++
	return c.cutClient.RemoveTree(ctx, p)
}

func newCountingFixture(t *testing.T) (*isoFixture, *countingClient) {
	fx := newIsoFixture(t)
	cc := &countingClient{cutClient: fx.ws}
	fx.mgr = NewManager(Dependencies{Store: fx.st, WS: cc})
	return fx, cc
}

// An attempt that goes on in the directory of the one before is compared with what the directory held when it was made:
// what the attempt before wrote and nobody kept is the task's, not the user's, and stays.
func TestA1AttemptThatGoesOnKeepsWhatTheOneBeforeLeft(t *testing.T) {
	ctx := context.Background()
	fx, cc := newCountingFixture(t)
	dir := fx.prepare(1, "").Workspace.WorkDirAbs
	fx.write(dir, "notes.md", []byte("from attempt 1"))
	if p2 := fx.prepare(2, ""); p2.Workspace.WorkDirAbs != dir || !p2.Reused {
		t.Fatalf("attempt 2 is not in the directory of attempt 1: %+v", p2.Workspace)
	}
	fx.write(dir, "out.txt", []byte("from attempt 2"))
	if _, err := fx.arts.Register(ctx, artifacts.RegisterInput{IterationID: "it", TaskID: "T1", AttemptNo: 2, Kind: store.ArtifactKindFile, Host: "local", WorkspaceRoot: dir, RelPath: "out.txt"}); err != nil {
		t.Fatal(err)
	}
	res, err := fx.mgr.CleanupIsolatedDir(ctx, CleanupInput{IterationID: "it", TaskID: "T1", AttemptNo: 2})
	if err != nil {
		t.Fatal(err)
	}
	if res.KeptAt != dir || !slices.Equal(res.Unsaved, []string{"notes.md"}) || cc.removes != 0 {
		t.Fatalf("kept at %q, unsaved %v, removed %d time(s)", res.KeptAt, res.Unsaved, cc.removes)
	}
	if got, err := os.ReadFile(filepath.Join(dir, "notes.md")); err != nil || string(got) != "from attempt 1" {
		t.Fatalf("notes.md: %q %v", got, err)
	}
	if res.Preserved == nil || len(res.Preserved.Artifacts) != 1 {
		t.Fatalf("out.txt was not saved first: %+v", res.Preserved)
	}
}

// A file of a directory handed in that changes after it was saved, or a file the user had there that the task changed,
// is not the copy that was kept: the directory stays.
func TestA1ChangedAfterSavingIsNotSaved(t *testing.T) {
	ctx := context.Background()
	fx, cc := newCountingFixture(t)
	dir := fx.prepare(1, "").Workspace.WorkDirAbs
	fx.write(dir, "out/a.txt", []byte("a"))
	fx.write(dir, "out/b.txt", []byte("b"))
	fx.register(dir, store.ArtifactKindDirectory, "out")
	if _, err := fx.mgr.PreserveDeliverables(ctx, "it", "T1", 1, ""); err != nil {
		t.Fatal(err)
	}
	fx.write(dir, "out/b.txt", []byte("b, changed"))
	res, err := fx.mgr.CleanupIsolatedDir(ctx, CleanupInput{IterationID: "it", TaskID: "T1", AttemptNo: 1})
	if err != nil {
		t.Fatal(err)
	}
	if res.KeptAt == "" || !slices.Equal(res.Unsaved, []string{"out/b.txt"}) || cc.removes != 0 {
		t.Fatalf("kept at %q, unsaved %v, removed %d time(s)", res.KeptAt, res.Unsaved, cc.removes)
	}
	// Changed back to what was kept, it goes.
	fx.write(dir, "out/b.txt", []byte("b"))
	if res, err = fx.mgr.CleanupIsolatedDir(ctx, CleanupInput{IterationID: "it", TaskID: "T1", AttemptNo: 1}); err != nil || res.KeptAt != "" || cc.removes != 1 {
		t.Fatalf("not cleaned: %+v %v, removed %d time(s)", res, err, cc.removes)
	}
}

// Without a baseline (a record from before there were any) all that is in the directory counts as the task's.
func TestA1NoBaselineCountsEverythingAsTheTasks(t *testing.T) {
	ctx := context.Background()
	fx, cc := newCountingFixture(t)
	p := fx.prepare(1, "")
	ws := p.Workspace
	ws.BaselineSnapshotJSON, ws.BaselineCapturedAt = "", 0
	if _, err := fx.st.UpsertTaskWorkspace(ctx, ws); err != nil {
		t.Fatal(err)
	}
	fx.write(ws.WorkDirAbs, "x.txt", []byte("x"))
	res, err := fx.mgr.CleanupIsolatedDir(ctx, CleanupInput{IterationID: "it", TaskID: "T1", AttemptNo: 1})
	if err != nil || res.KeptAt == "" || cc.removes != 0 {
		t.Fatalf("%+v %v, removed %d time(s)", res, err, cc.removes)
	}
}
