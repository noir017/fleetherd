package app

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/session"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspaceclient"
)

// onDisk is a workspace client on the directories of this machine, as far as looking goes.
type onDisk struct{ workspaceclient.Client }

func (onDisk) Open(_ context.Context, p gatewayplugin.WorkspaceOpenParams) (gatewayplugin.WorkspaceOpenResult, error) {
	return gatewayplugin.WorkspaceOpenResult{WorkspaceRef: p.Root}, nil
}

func (onDisk) Close(context.Context, gatewayplugin.WorkspaceCloseParams) (gatewayplugin.WorkspaceCloseResult, error) {
	return gatewayplugin.WorkspaceCloseResult{}, nil
}

func (onDisk) Git(_ context.Context, p gatewayplugin.WorkspaceGitParams) (gatewayplugin.WorkspaceGitResult, error) {
	cmd := exec.Command("git", p.Args...)
	cmd.Dir = p.WorkspaceRef
	out, _ := cmd.Output()
	code := cmd.ProcessState.ExitCode()
	return gatewayplugin.WorkspaceGitResult{Stdout: string(out), ExitCode: &code}, nil
}

func (onDisk) Stat(_ context.Context, p gatewayplugin.WorkspaceStatParams) (gatewayplugin.WorkspaceStatResult, error) {
	st, err := os.Stat(filepath.Join(p.WorkspaceRef, p.Path))
	if err != nil {
		return gatewayplugin.WorkspaceStatResult{}, nil
	}
	at, dir := float64(st.ModTime().UnixMilli()), st.IsDir()
	return gatewayplugin.WorkspaceStatResult{Exists: true, MtimeMs: &at, Dir: &dir}, nil
}

func (onDisk) ListDir(_ context.Context, p gatewayplugin.WorkspaceListDirParams) (gatewayplugin.WorkspaceListDirResult, error) {
	var res gatewayplugin.WorkspaceListDirResult
	entries, err := os.ReadDir(filepath.Join(p.WorkspaceRef, p.Path))
	for _, e := range entries {
		res.Entries = append(res.Entries, gatewayplugin.WorkspaceDirEntry{Name: e.Name(), Dir: e.IsDir()})
	}
	return res, err
}

// An agent worked in the person's directory for a moment. The person is told which files changed there since, committed or
// not, and of none of their own from before; once they have seen to it, it is off the list.
func TestThePersonIsToldWhatWasLeftInTheirDirectory(t *testing.T) {
	for _, git := range []bool{true, false} {
		l := startLife(t, 1, domain.VerifyNone, 1, false, "T1: a")
		l.a.mu.Lock()
		l.a.ws = onDisk{}
		l.a.mu.Unlock()
		dir := t.TempDir()
		write := func(name string) {
			t.Helper()
			if err := os.MkdirAll(filepath.Dir(filepath.Join(dir, name)), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dir, name), []byte("x"), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		run := func(args ...string) {
			t.Helper()
			if !git {
				return
			}
			cmd := exec.Command("git", append([]string{"-c", "user.name=p", "-c", "user.email=p@example.test"}, args...)...)
			cmd.Dir = dir
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("git %v: %s", args, out)
			}
		}
		write("README.md")
		write("draft.txt")
		run("init", "-q", "-b", "main")
		run("add", "README.md")
		run("commit", "-qm", "init", "--date", "2020-01-01T00:00:00Z")
		since := time.Now().Add(-time.Hour)
		for _, name := range []string{"README.md", "draft.txt"} {
			if err := os.Chtimes(filepath.Join(dir, name), since.Add(-time.Hour), since.Add(-time.Hour)); err != nil {
				t.Fatal(err)
			}
		}
		misplaced := session.Misplaced{IterationID: "it", Key: "k", Title: "T1: a", Cwd: dir, WantCwd: dir + "/.worktrees/T1", Since: since.UnixMilli()}
		if git { // what is on the branch from before is the person's
			misplaced.Since = time.Now().Add(1100 * time.Millisecond).UnixMilli()
			time.Sleep(2 * time.Second)
		}
		l.a.onMisplaced(l.ctx, misplaced)
		l.wantNobodyAsked()

		write("out/t1.txt")
		write("out/new file.txt")
		run("add", "out/t1.txt")
		run("commit", "-qm", "did it")
		l.a.onMisplaced(l.ctx, misplaced)
		rows, err := l.a.listPendingDecisions(l.ctx, l.store(), "it")
		if err != nil || len(rows) != 1 || rows[0].Kind != "stray_files" || rows[0].BlockingDir != dir || !slices.Equal(rows[0].Reasons, []string{"out/new file.txt", "out/t1.txt"}) {
			t.Fatalf("git %v: %+v %v", git, rows, err)
		}
		if err := l.view("ui.decisions.stray.seen", map[string]any{"requestId": rows[0].RequestID}); err != nil {
			t.Fatal(err)
		}
		l.wantNobodyAsked()
		l.wantDone()
		l.end()
	}
}
