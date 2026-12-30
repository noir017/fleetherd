package nongitlanding

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/noir017/fleetherd/plugins/iteration/internal/acceptance"
	"github.com/noir017/fleetherd/plugins/iteration/internal/artifacts"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspacemode"
)

// isoTask readies T1 of an isolated-dir iteration up to a person's accept, and returns its directory.
func (h *testHarness) isoTask(t *testing.T, iterID string, write map[string]string, register ...string) string {
	t.Helper()
	ctx := context.Background()
	h.seedIterationAndTasks(t, iterID, store.WorkspaceModeIsolatedDir)
	h.seedAttemptSession(t, iterID, "T1", 1, "topic-t1", store.SessionStateSucceeded, "active")
	if _, err := h.acceptMgr.SetPolicy(ctx, store.AcceptancePolicy{IterationID: iterID, Mode: store.AcceptanceAllConfirm}, "human:alice", "ev-ap-"+iterID); err != nil {
		t.Fatal(err)
	}
	prep, err := h.wsMode.Prepare(ctx, workspacemode.PrepareInput{IterationID: iterID, TaskID: "T1", AttemptNo: 1, Host: "local", Cwd: h.baseDir})
	if err != nil {
		t.Fatal(err)
	}
	dir := prep.Workspace.WorkDirAbs
	for rel, body := range write {
		h.put(t, dir, rel, body)
	}
	for _, rel := range register {
		kind := store.ArtifactKindFile
		if st, err := os.Stat(filepath.Join(dir, rel)); err == nil && st.IsDir() {
			kind = store.ArtifactKindDirectory
		}
		if _, err := h.artMgr.Register(ctx, artifacts.RegisterInput{
			IterationID: iterID, TaskID: "T1", AttemptNo: 1, Kind: kind, Host: "local", WorkspaceRoot: dir, RelPath: rel,
		}); err != nil {
			t.Fatal(err)
		}
	}
	h.passVerification(t, iterID, "T1")
	if proc, err := h.acceptMgr.ProcessTask(ctx, acceptance.ProcessRequest{IterationID: iterID, TaskID: "T1", EventID: "ev-proc-" + iterID}); err != nil || !proc.WaitingHuman {
		t.Fatalf("not waiting for the person: %+v %v", proc, err)
	}
	return dir
}

func (h *testHarness) put(t *testing.T, dir, rel, body string) {
	t.Helper()
	f := filepath.Join(dir, rel)
	if err := os.MkdirAll(filepath.Dir(f), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(f, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func (h *testHarness) accept(t *testing.T, iterID string, n int) (*acceptance.ProcessResult, error) {
	t.Helper()
	return h.acceptMgr.HumanAccept(context.Background(), acceptance.HumanAcceptRequest{
		IterationID: iterID, TaskID: "T1", Actor: "human:alice", EventID: fmt.Sprintf("ev-ha-%s-%d", iterID, n),
	})
}

func reads(t *testing.T, f, want string) {
	t.Helper()
	got, err := os.ReadFile(f)
	if err != nil || string(got) != want {
		t.Fatalf("%s reads %q, %v; want %q", f, got, err, want)
	}
}

// ranOnce says the task was not done again: one attempt, no rework, the verification it had still stands.
func (h *testHarness) ranOnce(t *testing.T, iterID string) {
	t.Helper()
	ctx := context.Background()
	atts, err := h.st.ListAttempts(ctx, iterID, "T1")
	if err != nil || len(atts) != 1 {
		t.Fatalf("attempts: %d, %v", len(atts), err)
	}
	task, err := h.st.GetTask(ctx, iterID, "T1")
	if err != nil || task.CurrentAttempt != 1 || task.Status != domain.TaskPendingAccept && task.Status != domain.TaskAccepted {
		t.Fatalf("task: %+v, %v", task, err)
	}
	runs, err := h.st.ListVerificationRuns(ctx, iterID, "T1")
	if err != nil || len(runs) != 1 || runs[0].Outcome == store.VerificationFailed || runs[0].InvalidatedAt != 0 {
		t.Fatalf("verification: %+v, %v", runs, err)
	}
}

// Case 2: a report written in the task's directory and handed in by name nowhere is still there after the accept, at
// the place it was written; nothing is published of it, and the directory is not removed.
func TestA1ReportNobodyRegisteredOutlivesTheAccept(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	dir := h.isoTask(t, "it-report", map[string]string{"report.md": "# findings\n"})

	acc, err := h.accept(t, "it-report", 1)
	if err != nil || !acc.Accepted {
		t.Fatalf("accept: %+v %v", acc, err)
	}
	reads(t, filepath.Join(dir, "report.md"), "# findings\n")
	if h.ws.removes != 0 {
		t.Fatalf("the directory was removed %d time(s)", h.ws.removes)
	}
	ws, err := h.st.GetTaskWorkspace(ctx, "it-report", "T1", 1)
	if err != nil || ws.PreservedAt != 0 || ws.Status == store.TaskWorkspaceStatusCleaned {
		t.Fatalf("marked saved or cleaned: %+v %v", ws, err)
	}
	if arts, _ := h.st.ListArtifacts(ctx, "it-report", "T1"); len(arts) != 0 {
		t.Fatalf("published without anybody handing it in: %+v", arts)
	}
	run, err := h.mgr.GetLatestRun(ctx, "it-report", "T1", 1)
	if err != nil || run.CleanedIsolated || !strings.Contains(run.Detail, dir) || !strings.Contains(run.Detail, "report.md") {
		t.Fatalf("the record does not say where it is: %+v %v", run, err)
	}
	h.ranOnce(t, "it-report")
}

// A job that leaves no file is done with its directory as before.
func TestA1TextOnlyTaskStillCleansItsDirectory(t *testing.T) {
	h := newHarness(t)
	dir := h.isoTask(t, "it-text", nil)
	if acc, err := h.accept(t, "it-text", 1); err != nil || !acc.Accepted {
		t.Fatalf("accept: %+v %v", acc, err)
	}
	if _, err := os.Stat(dir); !errors.Is(err, os.ErrNotExist) || h.ws.removes != 1 {
		t.Fatalf("left: %v, removed %d time(s)", err, h.ws.removes)
	}
}

// Case 18: saving cut off half way, a copy that does not read back, a reference that cannot be moved, and a file that
// turns up after saving. The original or a checked copy can be read all along, nothing unsaved is removed, and only
// saving is done again, never the work.
func TestA1SavingThatFailsIsDoneAgainAndNothingIsLost(t *testing.T) {
	files := map[string]string{"report.md": "# report\n", "data/a.txt": "a\n", "data/b.txt": "b\n"}
	for name, fault := range map[string]func(h *testHarness) (undo func()){
		"cut off at the second copy": func(h *testHarness) func() {
			n := 0
			h.ws.write = func(_ string, data []byte) ([]byte, error) {
				if n++; n == 2 {
					return nil, errors.New("connection reset by peer")
				}
				return data, nil
			}
			return func() { h.ws.write = nil }
		},
		"a copy that does not read back": func(h *testHarness) func() {
			h.ws.write = func(_ string, data []byte) ([]byte, error) { return data[:len(data)-1], nil }
			return func() { h.ws.write = nil }
		},
		"the reference cannot be moved": func(h *testHarness) func() {
			trigger := func(stmt string) {
				if err := h.st.WithTx(context.Background(), func(tx *sql.Tx) error { _, err := tx.Exec(stmt); return err }); err != nil {
					panic(err)
				}
			}
			trigger(`CREATE TRIGGER no_move BEFORE UPDATE OF rel_path ON task_artifacts BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`)
			return func() { trigger(`DROP TRIGGER no_move`) }
		},
	} {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t)
			ctx := context.Background()
			dir := h.isoTask(t, "it-save", files, "report.md", "data")
			undo := fault(h)
			if acc, err := h.accept(t, "it-save", 1); err == nil || acc != nil && acc.Accepted {
				t.Fatalf("accepted though saving failed: %+v", acc)
			}
			for rel, body := range files {
				reads(t, filepath.Join(dir, rel), body)
			}
			run, _ := h.mgr.GetLatestRun(ctx, "it-save", "T1", 1)
			if h.ws.removes != 0 || run.Status != store.NonGitLandingStatusFailed || run.Reason != "preserve_failed" {
				t.Fatalf("removed %d time(s); run %+v", h.ws.removes, run)
			}
			if woke := len(h.woke); woke != 0 {
				t.Fatalf("downstream woken %d time(s) before its input was saved", woke)
			}
			h.ranOnce(t, "it-save")

			undo()
			if acc, err := h.accept(t, "it-save", 2); err != nil || !acc.Accepted {
				t.Fatalf("saving again: %+v %v", acc, err)
			}
			h.savedCopies(t, "it-save", files)
			if _, err := os.Stat(dir); !errors.Is(err, os.ErrNotExist) || h.ws.removes != 1 || len(h.woke) != 1 {
				t.Fatalf("after saving: dir %v, removed %d time(s), woke %v", err, h.ws.removes, h.woke)
			}
			h.ranOnce(t, "it-save")
		})
	}
}

// savedCopies reads every registered deliverable where its reference says it is now, which is not the task's directory.
func (h *testHarness) savedCopies(t *testing.T, iterID string, files map[string]string) {
	t.Helper()
	arts, err := h.st.ListArtifacts(context.Background(), iterID, "T1")
	if err != nil || len(arts) == 0 {
		t.Fatalf("artifacts: %+v %v", arts, err)
	}
	for _, a := range arts {
		if !strings.Contains(a.WorkspaceRoot, ".fleetherd-iter/preserved/") {
			t.Fatalf("%s still points into the task's directory: %s", a.RefID, a.WorkspaceRoot)
		}
		for rel, body := range files {
			if sub, in := strings.CutPrefix(rel, a.RelPath+"/"); in && a.Kind == store.ArtifactKindDirectory {
				reads(t, filepath.Join(a.WorkspaceRoot, a.RelPath, sub), body)
			} else if rel == a.RelPath {
				reads(t, filepath.Join(a.WorkspaceRoot, a.RelPath), body)
			}
		}
	}
}

// Case 18, last part: a file that turns up once the deliverables are saved keeps the directory where it is. The accept
// stands, and what was saved is what the next task reads.
func TestA1FileThatTurnsUpAfterSavingKeepsTheDirectory(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	dir := h.isoTask(t, "it-late", map[string]string{"report.md": "# report\n"}, "report.md")
	h.ws.write = func(abs string, data []byte) ([]byte, error) {
		if strings.Contains(abs, ".fleetherd-iter/preserved/") {
			h.put(t, dir, "late.log", "still writing\n")
			h.put(t, dir, "report.md", "# report, changed\n")
		}
		return data, nil
	}
	acc, err := h.accept(t, "it-late", 1)
	if err != nil || !acc.Accepted {
		t.Fatalf("accept: %+v %v", acc, err)
	}
	h.savedCopies(t, "it-late", map[string]string{"report.md": "# report\n"})
	reads(t, filepath.Join(dir, "late.log"), "still writing\n")
	reads(t, filepath.Join(dir, "report.md"), "# report, changed\n")
	if h.ws.removes != 0 {
		t.Fatalf("removed %d time(s)", h.ws.removes)
	}
	run, _ := h.mgr.GetLatestRun(ctx, "it-late", "T1", 1)
	if run.CleanedIsolated || !strings.Contains(run.Detail, "late.log") || !strings.Contains(run.Detail, "report.md") || !strings.Contains(run.Detail, dir) {
		t.Fatalf("the record does not say what stays where: %+v", run)
	}
	ws, _ := h.st.GetTaskWorkspace(ctx, "it-late", "T1", 1)
	if ws.Status == store.TaskWorkspaceStatusCleaned {
		t.Fatalf("marked cleaned: %+v", ws)
	}
	h.ranOnce(t, "it-late")
}
