package workspacemode

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/artifacts"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspaceclient"
)

var errCut = errors.New("the plugin was killed here")

// cutClient stops at the n-th file it links, after it was made: as if the plugin had been killed there.
type cutClient struct {
	*localFileOpsClient
	at    int
	grant string // the only one it opens anything with, when set
}

func (c *cutClient) LinkFile(ctx context.Context, p gatewayplugin.WorkspaceLinkFileParams) (gatewayplugin.WorkspaceLinkFileResult, error) {
	res, err := c.localFileOpsClient.LinkFile(ctx, p)
	if c.at--; err == nil && c.at == 0 {
		return res, errCut
	}
	return res, err
}

func (c *cutClient) Open(ctx context.Context, p gatewayplugin.WorkspaceOpenParams) (gatewayplugin.WorkspaceOpenResult, error) {
	if c.grant != "" && p.GrantID != c.grant {
		return gatewayplugin.WorkspaceOpenResult{}, errors.New("grant " + p.GrantID + " has been revoked")
	}
	return c.localFileOpsClient.Open(ctx, p)
}

type isoFixture struct {
	t    *testing.T
	st   *store.Store
	ws   *cutClient
	mgr  *Manager
	arts *artifacts.Manager
	base string
}

func newIsoFixture(t *testing.T) *isoFixture {
	t.Helper()
	st, _ := openTestStore(t)
	fx := &isoFixture{t: t, st: st, ws: &cutClient{localFileOpsClient: newLocalFileOpsClient()}, base: t.TempDir()}
	fx.mgr, fx.arts = NewManager(Dependencies{Store: st, WS: fx.ws}), artifacts.NewManager(st, fx.ws)
	seedIterationAndTasks(t, st, "it", "T1")
	if _, err := fx.mgr.SetPolicy(context.Background(), SetPolicyInput{IterationID: "it", Mode: store.WorkspaceModeIsolatedDir, Host: "local", BaseRoot: fx.base, Actor: "human:alice"}); err != nil {
		t.Fatal(err)
	}
	return fx
}

func (fx *isoFixture) prepare(no int, grant string) *PrepareResult {
	fx.t.Helper()
	p, err := fx.mgr.Prepare(context.Background(), PrepareInput{IterationID: "it", TaskID: "T1", AttemptNo: no, Host: "local", GrantID: grant})
	if err != nil {
		fx.t.Fatal(err)
	}
	return p
}

func (fx *isoFixture) write(dir, rel string, body []byte) {
	fx.t.Helper()
	f := filepath.Join(dir, rel)
	if err := os.MkdirAll(filepath.Dir(f), 0o755); err != nil {
		fx.t.Fatal(err)
	}
	if err := os.WriteFile(f, body, 0o644); err != nil {
		fx.t.Fatal(err)
	}
}

func (fx *isoFixture) register(dir, kind, rel string) store.TaskArtifact {
	fx.t.Helper()
	a, err := fx.arts.Register(context.Background(), artifacts.RegisterInput{IterationID: "it", TaskID: "T1", AttemptNo: 1, Kind: kind, Host: "local", WorkspaceRoot: dir, RelPath: rel})
	if err != nil {
		fx.t.Fatal(err)
	}
	return a
}

func (fx *isoFixture) clean(no int) error {
	_, err := fx.mgr.CleanupIsolatedDir(context.Background(), CleanupInput{IterationID: "it", TaskID: "T1", AttemptNo: no})
	return err
}

// What is over the gateway's limit for one file cannot be copied. It is kept all the same, also when that is cut off
// half way, also when it is handed in both on its own and in a directory.
func TestLargeDeliverablesAreKept(t *testing.T) {
	ctx := context.Background()
	big := func(b byte) []byte { return bytes.Repeat([]byte{b}, workspaceclient.MaxFileBytes+1) }
	for cut := range 3 {
		fx := newIsoFixture(t)
		dir := fx.prepare(1, "").Workspace.WorkDirAbs
		outside := filepath.Join(fx.base, "shared")
		fx.write(dir, "out/a.bin", big('a'))
		fx.write(dir, "out/deep/note.txt", []byte("note"))
		fx.write(dir, "b.bin", big('b'))
		fx.write(outside, "c.bin", big('c'))
		arts := []store.TaskArtifact{
			fx.register(dir, store.ArtifactKindFile, "out/a.bin"),
			fx.register(dir, store.ArtifactKindFile, "out/deep/note.txt"),
			fx.register(dir, store.ArtifactKindDirectory, "out/deep"),
			fx.register(dir, store.ArtifactKindDirectory, "out"),
			fx.register(dir, store.ArtifactKindFile, "b.bin"),
			fx.register(outside, store.ArtifactKindFile, "c.bin"),
		}
		if fx.ws.at = cut; cut > 0 {
			if err := fx.clean(1); !errors.Is(err, errCut) {
				t.Fatalf("cut %d: %v", cut, err)
			}
			if _, err := os.Stat(dir); err != nil {
				t.Fatalf("cut %d: the directory went before all was kept: %v", cut, err)
			}
		}
		if err := fx.clean(1); err != nil {
			t.Fatalf("cut %d: %v", cut, err)
		}
		if _, err := os.Stat(dir); !os.IsNotExist(err) {
			t.Fatalf("cut %d: the directory is left behind: %v", cut, err)
		}
		for _, a := range arts {
			v, err := fx.arts.Verify(ctx, artifacts.VerifyInput{IterationID: "it", RefID: a.RefID})
			if err != nil || v.Status != store.ArtifactStatusVerified {
				t.Fatalf("cut %d: %s is %s (%s) %v", cut, a.RelPath, v.Status, v.Reason, err)
			}
		}
		if _, err := os.Stat(filepath.Join(outside, "c.bin")); err != nil {
			t.Fatalf("cut %d: a file outside the task's directory was taken away: %v", cut, err)
		}

		p2 := fx.prepare(2, "")
		if got, err := os.ReadFile(filepath.Join(p2.Workspace.WorkDirAbs, "out/deep/note.txt")); err != nil || string(got) != "note" {
			t.Fatalf("cut %d: the next attempt finds %q, %v", cut, got, err)
		}
		_, named, _ := strings.Cut(p2.PromptNotice, "read them where they are kept: ")
		paths := strings.Split(strings.TrimSuffix(named, "."), ", ")
		if len(paths) != 2 {
			t.Fatalf("cut %d: the next attempt is told %q", cut, p2.PromptNotice)
		}
		for _, p := range paths {
			if _, err := os.Stat(p); err != nil {
				t.Fatalf("cut %d: told to read %s: %v", cut, p, err)
			}
		}
	}
}

// Access taken back and given again comes with a new grant; what was prepared under the old one goes on with it.
func TestIsolatedDirGoesOnWithTheNewGrant(t *testing.T) {
	fx := newIsoFixture(t)
	fx.ws.grant = "old"
	dir := fx.prepare(1, "old").Workspace.WorkDirAbs
	fx.write(dir, "a.txt", []byte("a"))
	a, err := fx.st.InsertArtifact(context.Background(), store.TaskArtifact{
		RefID: "art1", IterationID: "it", TaskID: "T1", AttemptNo: 1, Kind: store.ArtifactKindFile, Host: "local", WorkspaceRoot: dir, RelPath: "a.txt",
	})
	if err != nil {
		t.Fatal(err)
	}
	fx.ws.grant = "new"
	if err := fx.clean(1); err == nil {
		t.Fatal("opened with a grant that is gone")
	}
	if err := fx.st.SyncIterationGrantID(context.Background(), "it", "new", "it"); err != nil {
		t.Fatal(err)
	}
	if err := fx.clean(1); err != nil {
		t.Fatal(err)
	}
	if got, _ := fx.st.GetArtifact(context.Background(), a.RefID); got.WorkspaceRoot == dir {
		t.Fatalf("not kept: %+v", got)
	}
}

func TestIsolatedDirStaysOutOfGitStatus(t *testing.T) {
	fx := newIsoFixture(t)
	git := func(args ...string) string {
		t.Helper()
		out, err := exec.Command("git", append([]string{"-C", fx.base}, args...)...).CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %s", args, out)
		}
		return string(out)
	}
	git("init", "-q")
	fx.write(fx.prepare(1, "").Workspace.WorkDirAbs, "a.txt", []byte("a"))
	if out := git("status", "--porcelain"); out != "" {
		t.Fatalf("the person's repository shows %s", out)
	}
}
