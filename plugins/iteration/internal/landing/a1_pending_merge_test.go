package landing

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/noir017/fleetherd/plugins/iteration/internal/dag"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func accepted(t *testing.T, st *store.Store, taskID string) {
	t.Helper()
	ctx := context.Background()
	task, err := st.GetTask(ctx, "iter-1", taskID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.UpdateTaskStatus(ctx, "iter-1", taskID, task.Version, domain.TaskAccepted, "", "ev-acc-"+taskID, "test"); err != nil {
		t.Fatal(err)
	}
}

func gate(t *testing.T, mgr *Manager, st *store.Store, taskID string) scheduler.GateDecision {
	t.Helper()
	ctx := context.Background()
	it, err := st.GetIteration(ctx, "iter-1")
	if err != nil {
		t.Fatal(err)
	}
	task, err := st.GetTask(ctx, "iter-1", taskID)
	if err != nil {
		t.Fatal(err)
	}
	dec, err := mgr.CheckPendingMerge(ctx, scheduler.DispatchGateContext{Iteration: it, Task: &task})
	if err != nil {
		t.Fatal(err)
	}
	return dec
}

func fileIs(t *testing.T, f, want string) {
	t.Helper()
	if got, err := os.ReadFile(f); err != nil || string(got) != want {
		t.Fatalf("%s = %q, %v; want %q", f, got, err, want)
	}
}

// Case 19: the task adds files the person has in their checkout under the same names, one untracked and one ignored,
// next to a change of theirs to another file. Their files stay as they are, the hold names each file in the way, and what
// waits on the fallback branch is not taken for merged: the task that needs it is held back, others are not, also after a
// restart, until it is in the target branch.
func TestA1FallbackWorkIsPendingMergeUntilTheTargetHasIt(t *testing.T) {
	for _, tc := range []struct {
		name  string
		files map[string]string // the person's, in their checkout
		want  []string          // named in the hold
	}{
		{"untracked and ignored", map[string]string{"notes.md": "their notes\n", "config.local": "their config\n"}, []string{"config.local", "notes.md"}},
		{"ignored only", map[string]string{"config.local": "their config\n"}, []string{"config.local"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			repo, st, ws, wtMgr, gitMgr := setupTestRepoAndStore(t)
			mgr := NewManager(Dependencies{Store: st, Workspace: ws, GitRecord: gitMgr, Worktree: wtMgr})
			ctx := context.Background()
			if err := os.WriteFile(filepath.Join(repo, ".gitignore"), []byte("*.local\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			runGit(t, repo, "add", ".gitignore")
			runGit(t, repo, "commit", "-m", "ignore")
			baseMain := runGit(t, repo, "rev-parse", "refs/heads/main")

			wt := createTaskWithCommit(t, st, wtMgr, repo, "T1", "notes.md", "agent notes\n")
			if err := os.WriteFile(filepath.Join(wt.WorktreeAbs, "config.local"), []byte("agent config\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			runGit(t, wt.WorktreeAbs, "add", "-f", "config.local")
			runGit(t, wt.WorktreeAbs, "commit", "-m", "config")
			for _, id := range []string{"T2", "T3"} {
				if _, _, err := st.CreateTask(ctx, domain.Task{IterationID: "iter-1", ID: id, Title: id, Source: domain.SourceManual, Status: domain.TaskQueued}, "ev-task-"+id, "test"); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := dag.ApplyUpdate(ctx, st, "iter-1", dag.GraphUpdate{Add: []dag.EdgeInput{{TaskID: "T2", DependsOnTaskID: "T1"}}}, "ev-edge", "test"); err != nil {
				t.Fatal(err)
			}

			theirs := map[string]string{"shared.txt": "their edit\n"}
			for f, body := range tc.files {
				theirs[f] = body
			}
			for f, body := range theirs {
				if err := os.WriteFile(filepath.Join(repo, f), []byte(body), 0o644); err != nil {
					t.Fatal(err)
				}
			}

			res, err := mgr.Land(ctx, LandInput{IterationID: "iter-1", TaskID: "T1", AttemptNo: 1})
			if err != nil || !res.Landed || res.FallbackBranch == "" {
				t.Fatalf("not landed on the fallback branch: %+v, %v", res, err)
			}
			if !strings.Contains(res.Detail, "pending merge into main") {
				t.Fatalf("the record does not say it waits: %s", res.Detail)
			}
			if got := runGit(t, repo, "rev-parse", "refs/heads/main"); got != baseMain {
				t.Fatalf("main moved: %s", got)
			}
			for f, body := range theirs {
				fileIs(t, filepath.Join(repo, f), body)
			}
			hold, ok, err := mgr.GetFallbackHold(ctx, "iter-1")
			if err != nil || !ok || !slices.Equal(hold.BlockingFiles, tc.want) || hold.BlockingReason != BlockingReasonOverlapFiles {
				t.Fatalf("the hold does not name what is in the way: %+v, %v", hold, err)
			}
			for _, f := range tc.want {
				if !strings.Contains(hold.Detail, f) {
					t.Fatalf("%s is not in %q", f, hold.Detail)
				}
			}

			accepted(t, st, "T1")
			p, pending := mgr.PendingMerge(ctx, "iter-1", "T1")
			if !pending || p.FallbackBranch != res.FallbackBranch || p.TargetRef != "main" || p.Unknown != "" {
				t.Fatalf("not pending merge: %+v %v", p, pending)
			}
			if dec := gate(t, mgr, st, "T2"); dec.Allow || dec.Code != CodePendingMerge || dec.Scope != scheduler.GateScopeTask || !strings.Contains(dec.Reason, res.FallbackBranch) {
				t.Fatalf("T2 let through: %+v", dec)
			}
			if dec := gate(t, mgr, st, "T3"); !dec.Allow {
				t.Fatalf("T3 needs nothing of T1 and is held back: %+v", dec)
			}
			// A restart knows it from what is on record and in git.
			again := NewManager(Dependencies{Store: st, Workspace: ws, GitRecord: gitMgr, Worktree: wtMgr})
			if dec := gate(t, again, st, "T2"); dec.Allow {
				t.Fatalf("T2 let through after a restart: %+v", dec)
			}

			for f := range tc.files {
				if err := os.Remove(filepath.Join(repo, f)); err != nil {
					t.Fatal(err)
				}
			}
			if m, err := mgr.MergeFallback(ctx, MergeFallbackInput{IterationID: "iter-1", Actor: "human"}); err != nil || !m.Merged {
				t.Fatalf("merge back: %+v, %v", m, err)
			}
			fileIs(t, filepath.Join(repo, "shared.txt"), "their edit\n")
			if _, pending := mgr.PendingMerge(ctx, "iter-1", "T1"); pending {
				t.Fatal("still pending once merged")
			}
			if dec := gate(t, again, st, "T2"); !dec.Allow {
				t.Fatalf("T2 held back once merged: %+v", dec)
			}
		})
	}
}

// What lands on the target branch straight away is not held back, nor is a task that has not been accepted asked about.
func TestA1DirectLandingIsNotPendingMerge(t *testing.T) {
	repo, st, ws, wtMgr, gitMgr := setupTestRepoAndStore(t)
	mgr := NewManager(Dependencies{Store: st, Workspace: ws, GitRecord: gitMgr, Worktree: wtMgr})
	ctx := context.Background()
	createTaskWithCommit(t, st, wtMgr, repo, "T1", "one.txt", "one\n")
	if _, _, err := st.CreateTask(ctx, domain.Task{IterationID: "iter-1", ID: "T2", Title: "T2", Source: domain.SourceManual, Status: domain.TaskQueued}, "ev-task-T2", "test"); err != nil {
		t.Fatal(err)
	}
	if _, err := dag.ApplyUpdate(ctx, st, "iter-1", dag.GraphUpdate{Add: []dag.EdgeInput{{TaskID: "T2", DependsOnTaskID: "T1"}}}, "ev-edge", "test"); err != nil {
		t.Fatal(err)
	}
	if res, err := mgr.Land(ctx, LandInput{IterationID: "iter-1", TaskID: "T1", AttemptNo: 1}); err != nil || !res.Landed || res.FallbackBranch != "" {
		t.Fatalf("%+v, %v", res, err)
	}
	accepted(t, st, "T1")
	if _, pending := mgr.PendingMerge(ctx, "iter-1", "T1"); pending {
		t.Fatal("pending though it is in main")
	}
	if dec := gate(t, mgr, st, "T2"); !dec.Allow {
		t.Fatalf("held back: %+v", dec)
	}
}
