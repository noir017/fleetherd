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
	"github.com/noir017/fleetherd/plugins/iteration/internal/worktree"
)

func fileIs(t *testing.T, f, want string) {
	t.Helper()
	if got, err := os.ReadFile(f); err != nil || string(got) != want {
		t.Fatalf("%s = %q, %v; want %q", f, got, err, want)
	}
}

// Case 19: the task adds files the person has in their checkout under the same names, one untracked and one ignored,
// next to a change of theirs to another file. Their files stay as they are and the hold names each file in the way. What
// needs the task goes on on the fallback branch, with its work, until both are merged back.
func TestA1FallbackKeepsTheirFilesAndWorkGoesOnThere(t *testing.T) {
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
			for _, id := range []string{"T2"} {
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

			// T2 needs T1: its worktree starts from the fallback branch, with T1's work in it, and lands there.
			wt2, err := wtMgr.Create(ctx, worktree.CreateInput{IterationID: "iter-1", TaskID: "T2", AttemptNo: 1, Host: "local", RepoRoot: repo, BaseRef: "main"})
			if err != nil || wt2.BaseRef != res.FallbackBranch {
				t.Fatalf("T2 does not go on on the fallback branch: %+v, %v", wt2, err)
			}
			fileIs(t, filepath.Join(wt2.WorktreeAbs, "notes.md"), "agent notes\n")
			if err := os.WriteFile(filepath.Join(wt2.WorktreeAbs, "t2.txt"), []byte("on top of T1\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			runGit(t, wt2.WorktreeAbs, "add", "t2.txt")
			runGit(t, wt2.WorktreeAbs, "commit", "-m", "T2")
			if _, _, err := st.CreateAttempt(ctx, domain.TaskAttempt{IterationID: "iter-1", TaskID: "T2", AttemptNo: 1, Role: domain.RoleWorker, AgentID: "worker-a", Status: domain.AttemptSucceeded}, "ev-att-T2", "test"); err != nil {
				t.Fatal(err)
			}
			if r2, err := mgr.Land(ctx, LandInput{IterationID: "iter-1", TaskID: "T2", AttemptNo: 1}); err != nil || !r2.Landed || r2.FallbackBranch != res.FallbackBranch {
				t.Fatalf("T2 not landed on the fallback branch: %+v, %v", r2, err)
			}
			for f, body := range theirs {
				fileIs(t, filepath.Join(repo, f), body)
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
			fileIs(t, filepath.Join(repo, "notes.md"), "agent notes\n")
			fileIs(t, filepath.Join(repo, "t2.txt"), "on top of T1\n")
		})
	}
}
