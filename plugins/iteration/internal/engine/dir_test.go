package engine

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// newDirRig is a plain folder, no repository, whose sessions write a file and say what they did.
func newDirRig(t *testing.T) *rig {
	t.Helper()
	base := t.TempDir()
	root := filepath.Join(base, "folder")
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	mustWrite(t, filepath.Join(root, "notes.txt"), "the person's notes\n")
	r := newRigAt(t, root, filepath.Join(base, "data"))
	r.gw.agent = func(_, cwd, prompt string) (string, error) {
		title := strings.SplitN(prompt, "\n", 2)[0]
		if strings.HasPrefix(prompt, "Review version") {
			return "looked", nil
		}
		time.Sleep(30 * time.Millisecond)
		return "Done: " + title, os.WriteFile(filepath.Join(cwd, strings.ReplaceAll(title, " ", "-")+".txt"), []byte(title), 0o644)
	}
	return r
}

func (r *rig) dirPlan(key string, titles ...string) Plan {
	cfg := store.Config{Title: "folder", Workspace: WorkspaceDir, Host: "local", Root: r.root,
		Workers: []store.Candidate{{Agent: "fake", Host: "local"}}, Concurrency: 1, Verification: "none", Acceptance: "auto",
		PlanReview: "auto", Collab: CollabAssist, Stop: "list"}
	return Plan{ID: NewID(), CreateKey: key, Config: cfg, Tasks: NewTasks(person, cfg, key, titled(titles...)), By: person}
}

func TestAFolderRunsOneTaskAfterAnotherWithoutGit(t *testing.T) {
	r := newDirRig(t)
	it, err := r.eng.Begin(context.Background(), r.dirPlan("k", "first task", "second task"), Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	_, sends, maxLive, tags := r.gw.counts()
	if sends != 2 || maxLive != 1 || tags != 0 {
		t.Fatalf("sends %d, at once %d, tags %d; want 2, 1, 0", sends, maxLive, tags)
	}
	if r.gw.gits != 0 {
		t.Fatalf("%d git commands in a folder iteration", r.gw.gits)
	}
	for _, f := range []string{"first-task.txt", "second-task.txt", "notes.txt"} {
		if _, err := os.Stat(filepath.Join(r.root, f)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := os.Stat(filepath.Join(r.root, ".worktrees")); !os.IsNotExist(err) {
		t.Fatalf(".worktrees made in the folder: %v", err)
	}
	cwds, _ := r.gw.cwds()
	for _, c := range cwds {
		if c != r.root {
			t.Fatalf("sessions opened in %v, not the folder", cwds)
		}
	}
	board, err := r.eng.Board(context.Background(), r.waitState(it.ID, store.StateCompleted, time.Second))
	if err != nil {
		t.Fatal(err)
	}
	if board.Iteration.Workspace != WorkspaceDir || board.Iteration.Tag != "" || board.Iteration.TargetBranch != "" {
		t.Fatalf("summary %s", mustJSONText(board.Iteration))
	}
	for _, row := range board.Tasks {
		if row.Delivery == nil || row.Delivery.Kind != "text" || row.Git != nil || !strings.HasPrefix(row.Reply.Status, "complete") {
			t.Fatalf("task %s: %s", row.ID, mustJSONText(row))
		}
		for _, a := range row.Actions {
			if a == "inspect" || a == "diff" {
				t.Fatalf("task %s offers %v in a folder", row.ID, row.Actions)
			}
		}
	}
	grant := GrantRequest(it.ID, it.Config, "")
	if grant.Git != nil || len(grant.Commands.Prepare) != 0 {
		t.Fatalf("grant %s", mustJSONText(grant))
	}
}

func TestAFolderReviewLooksAtTheReply(t *testing.T) {
	r := newDirRig(t)
	work := r.gw.agent
	r.roles(work, func(topic, _, prompt string) (string, error) {
		if !strings.Contains(prompt, "The work is the executor's reply") || !strings.Contains(prompt, "Done: only task") {
			t.Errorf("review brief without the reply:\n%s", prompt)
		}
		go r.toolVerdict(topic, "pass", "the reply says it was done")
		return "passed", nil
	})
	p := r.dirPlan("k", "only task")
	p.Config.Verification = "all"
	it, err := r.eng.Begin(context.Background(), p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	if r.gw.gits != 0 {
		t.Fatalf("%d git commands", r.gw.gits)
	}
}
