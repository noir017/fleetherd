package engine

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// writes is an executor that commits the named file with the given text for prompts starting with title, and
// does what committer does for the rest.
func writes(title, name, body string) func(topic, cwd, prompt string) (string, error) {
	return func(topic, cwd, prompt string) (string, error) {
		if !strings.HasPrefix(prompt, title) {
			return committer(topic, cwd, prompt)
		}
		if err := os.WriteFile(filepath.Join(cwd, name), []byte(body), 0o644); err != nil {
			return "", err
		}
		for _, args := range [][]string{{"add", name}, {"-c", "user.name=agent", "-c", "user.email=agent@local", "commit", "-qm", title}} {
			cmd := exec.Command("git", args...)
			cmd.Dir = cwd
			if out, err := cmd.CombinedOutput(); err != nil {
				return "", &os.PathError{Op: string(out), Path: cwd, Err: err}
			}
		}
		return "wrote " + name, nil
	}
}

func plainSettings(c *store.Config) { c.Verification = "none"; c.Acceptance = "auto" }

func TestABlockedTargetKeepsWorkOnTheFallbackBranch(t *testing.T) {
	r := newRig(t)
	before := r.personsWork()
	r.gw.agent = writes("first task", "notes.txt", "the agent's notes\n")
	tasks := []TaskInput{{Title: "first task", Ref: "a"}, {Title: "second task", Needs: []string{"a"}}, {Title: "third task"}}
	it := r.begin(func(c *store.Config) { plainSettings(c); c.Concurrency = 1 }, tasks...)
	for _, id := range []string{"t1", "t2", "t3"} {
		r.waitTask(it.ID, id, func(t store.Task) bool { return t.Phase == store.PhaseDone })
	}
	ctx := context.Background()
	base := gitOut(t, r.root, "rev-parse", "refs/tags/"+TagName(it.ID))
	if main := gitOut(t, r.root, "rev-parse", "main"); main != base {
		t.Fatalf("main moved to %s while the person's notes.txt was in the way", main)
	}
	if after := r.personsWork(); after != before {
		t.Fatalf("the person's work changed:\n%s\n%s", before, after)
	}
	fb := FallbackBranch(it.ID)
	for _, f := range []string{"notes.txt", "second-task.txt", "third-task.txt"} {
		gitOut(t, r.root, "cat-file", "-e", fb+":"+f)
	}
	runs, _ := r.st.TaskRuns(ctx, it.ID, "t2")
	if runs[0].Input.BaseFrom != fb {
		t.Fatalf("the downstream task started from %q, not from %s", runs[0].Input.BaseFrom, fb)
	}
	var cur store.Iteration
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
		if cur, _ = r.st.Iteration(ctx, it.ID); cur.StateReason.Set() {
			break
		}
	}
	if cur.State != store.StateRunning || !strings.Contains(said(cur.StateReason), `"landing_pending"`) {
		t.Fatalf("iteration %s: %s", cur.State, said(cur.StateReason))
	}
	d, err := r.eng.Decisions(ctx, person, it.ID)
	if err != nil || !strings.Contains(mustJSONText(d), `"kind":"landing"`) {
		t.Fatalf("decisions %s %v", mustJSONText(d), err)
	}
	board, _ := r.eng.Board(ctx, cur)
	for _, row := range board.Tasks {
		if row.Landing == nil || row.Landing.State != "pending" || row.Landing.Branch != fb {
			t.Fatalf("task %s: landing %s", row.ID, mustJSONText(row.Landing))
		}
	}

	if err := os.Remove(filepath.Join(r.root, "notes.txt")); err != nil {
		t.Fatal(err)
	}
	if _, err := r.eng.RetryLanding(ctx, person, it.ID); err != nil {
		t.Fatal(err)
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	for _, f := range []string{"notes.txt", "second-task.txt", "third-task.txt"} {
		gitOut(t, r.root, "cat-file", "-e", "main:"+f)
	}
	if got := gitOut(t, r.root, "show", ":b.txt"); got != "b, staged by the person" {
		t.Fatalf("the person's staged b.txt is now %q", got)
	}
	outs, _ := r.st.Outputs(ctx, it.ID)
	for _, o := range outs {
		if o.Delivery == nil || o.Delivery.Pending() || o.Delivery.Fallback == nil || o.Delivery.Fallback.LandedTo == "" {
			t.Fatalf("task %s delivery %s", o.Task, mustJSONText(o.Delivery))
		}
	}
	if _, err := os.Stat(filepath.Join(r.root, fallbackWorktree(it.ID))); err != nil {
		t.Fatalf("the plugin's checkout of the fallback branch is gone: %v", err)
	}
	gitOut(t, r.root, "rev-parse", "--verify", "refs/heads/"+fb)
}

func TestARealConflictReturnsToExecutorAndLands(t *testing.T) {
	r := newRig(t)
	before := r.personsWork()
	var mu sync.Mutex
	started := 0
	both := make(chan struct{})
	topics := map[string]string{}
	var conflictPrompt string
	var conflictTopic string
	conflictHit := make(chan struct{})
	releaseConflict := make(chan struct{})
	var conflictOnce sync.Once

	shared := func(title string) func(topic, cwd, prompt string) (string, error) {
		return func(topic, cwd, prompt string) (string, error) {
			mu.Lock()
			topics[title] = topic
			started++
			if started == 2 {
				close(both)
			}
			mu.Unlock()
			<-both
			return writes(title, "shared.txt", title+" wrote this\n")(topic, cwd, prompt)
		}
	}
	workAgent := func(topic, cwd, prompt string) (string, error) {
		if strings.Contains(prompt, "could not be merged") {
			mu.Lock()
			conflictPrompt = prompt
			conflictTopic = topic
			mu.Unlock()
			conflictOnce.Do(func() { close(conflictHit) })
			<-releaseConflict
			// Resolve the conflict by merging main and keeping both lines.
			cmd := exec.Command("git", "merge", "--no-commit", "--no-ff", "main")
			cmd.Dir = cwd
			_, _ = cmd.CombinedOutput()
			if err := os.WriteFile(filepath.Join(cwd, "shared.txt"), []byte("one wrote this\ntwo wrote this\n"), 0o644); err != nil {
				return "", err
			}
			for _, args := range [][]string{{"add", "shared.txt"}, {"-c", "user.name=agent", "-c", "user.email=agent@local", "commit", "-qm", "resolve conflict"}} {
				c := exec.Command("git", args...)
				c.Dir = cwd
				if out, err := c.CombinedOutput(); err != nil {
					return "", &os.PathError{Op: string(out), Path: cwd, Err: err}
				}
			}
			return "resolved shared.txt conflict", nil
		}
		switch {
		case strings.HasPrefix(prompt, "one"):
			return shared("one")(topic, cwd, prompt)
		case strings.HasPrefix(prompt, "two"):
			return shared("two")(topic, cwd, prompt)
		}
		return committer(topic, cwd, prompt)
	}
	reviews := 0
	r.roles(workAgent, func(topic, _, _ string) (string, error) {
		mu.Lock()
		reviews++
		mu.Unlock()
		r.toolVerdict(topic, "pass", "verified")
		return "passed", nil
	})
	it := r.begin(func(c *store.Config) {
		c.Verification = "all"
		c.Acceptance = "auto"
		c.Concurrency = 3
	}, titled("one", "two", "three")...)

	select {
	case <-conflictHit:
	case <-time.After(20 * time.Second):
		t.Fatal("conflict was never returned to executor")
	}

	// Other ready task continues undisturbed and lands on main.
	r.waitTask(it.ID, "t3", func(t store.Task) bool { return t.Phase == store.PhaseDone })
	gitOut(t, r.root, "cat-file", "-e", "main:three.txt")

	ctx := context.Background()
	cur, err := r.st.Iteration(ctx, it.ID)
	if err != nil {
		t.Fatal(err)
	}
	board, err := r.eng.Board(ctx, cur)
	if err != nil {
		t.Fatal(err)
	}
	if board.Iteration.Needs != 0 {
		t.Fatalf("expected Needs == 0 during conflict resolution, got %d", board.Iteration.Needs)
	}

	// Find which task hit the conflict and verify its state & session reuse.
	var conflictTask store.Task
	for _, id := range []string{"t1", "t2"} {
		tk, _ := r.st.Task(ctx, it.ID, id)
		if tk.Phase == store.PhaseWork {
			conflictTask = tk
		}
	}
	if conflictTask.ID == "" {
		t.Fatal("expected one of t1/t2 to be in PhaseWork for conflict resolution")
	}
	if conflictTask.Reworks != 0 {
		t.Fatalf("expected Reworks == 0, got %d", conflictTask.Reworks)
	}
	if conflictTask.WaitReason != "" {
		t.Fatalf("expected empty WaitReason during conflict resolution, got %q", conflictTask.WaitReason)
	}
	mu.Lock()
	origTopic := topics[conflictTask.Spec.Title]
	gotTopic := conflictTopic
	gotPrompt := conflictPrompt
	mu.Unlock()
	if gotTopic != origTopic {
		t.Fatalf("expected conflict to reuse original work topic %q, got %q", origTopic, gotTopic)
	}
	for _, want := range []string{"main", BranchPrefix(it.ID) + conflictTask.ID, worktreeRel(it.ID, conflictTask.ID), "shared.txt"} {
		if !strings.Contains(gotPrompt, want) {
			t.Fatalf("conflict prompt missing %q:\n%s", want, gotPrompt)
		}
	}
	if _, err := os.Stat(filepath.Join(r.root, worktreeRel(it.ID, conflictTask.ID), "shared.txt")); err != nil {
		t.Fatalf("the conflicting task's worktree is gone: %v", err)
	}
	if s := gitOut(t, r.root, "status", "--porcelain", "--untracked-files=no"); strings.Contains(s, "UU") {
		t.Fatalf("a conflict was left in the person's checkout: %s", s)
	}

	// Let executor resolve the conflict; it must go through normal review -> accept -> deliver.
	close(releaseConflict)
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)

	got := gitOut(t, r.root, "show", "main:shared.txt")
	if !strings.Contains(got, "one wrote this") || !strings.Contains(got, "two wrote this") {
		t.Fatalf("main:shared.txt missing merged content: %q", got)
	}
	finalTask, _ := r.st.Task(ctx, it.ID, conflictTask.ID)
	if finalTask.Reworks != 0 {
		t.Fatalf("expected final Reworks == 0, got %d", finalTask.Reworks)
	}
	mu.Lock()
	gotReviews := reviews
	mu.Unlock()
	if gotReviews < 4 {
		t.Fatalf("expected conflict resolution output to go through review (at least 4 reviews for 3 tasks + 1 conflict rev), got %d", gotReviews)
	}
	if after := r.personsWork(); after != before {
		t.Fatalf("the person's work changed:\n%s\n%s", before, after)
	}
}

func TestFallbackMergeConflictReturnsToExecutor(t *testing.T) {
	r := newRig(t)
	var mu sync.Mutex
	started := 0
	both := make(chan struct{})
	var conflictPrompt string

	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		if strings.Contains(prompt, "could not be merged") {
			mu.Lock()
			conflictPrompt = prompt
			mu.Unlock()
			// Merge the fallback branch and resolve shared.txt.
			fb := ""
			for _, line := range strings.Split(prompt, "\n") {
				if strings.HasPrefix(line, "- Target branch: ") {
					fb = strings.Fields(strings.TrimPrefix(line, "- Target branch: "))[0]
				}
			}
			cmd := exec.Command("git", "merge", "--no-commit", "--no-ff", fb)
			cmd.Dir = cwd
			_, _ = cmd.CombinedOutput()
			if err := os.WriteFile(filepath.Join(cwd, "shared.txt"), []byte("one on fb\ntwo on fb\n"), 0o644); err != nil {
				return "", err
			}
			for _, args := range [][]string{{"add", "shared.txt"}, {"-c", "user.name=agent", "-c", "user.email=agent@local", "commit", "-qm", "resolve fallback conflict"}} {
				c := exec.Command("git", args...)
				c.Dir = cwd
				if out, err := c.CombinedOutput(); err != nil {
					return "", &os.PathError{Op: string(out), Path: cwd, Err: err}
				}
			}
			return "resolved fallback conflict", nil
		}
		mu.Lock()
		started++
		if started == 2 {
			close(both)
		}
		mu.Unlock()
		<-both
		// Both tasks write notes.txt (which is untracked in person's checkout, forcing fallback) and conflicting shared.txt.
		if err := os.WriteFile(filepath.Join(cwd, "notes.txt"), []byte("agent notes\n"), 0o644); err != nil {
			return "", err
		}
		title := strings.SplitN(prompt, "\n", 2)[0]
		if err := os.WriteFile(filepath.Join(cwd, "shared.txt"), []byte(title+" on fb\n"), 0o644); err != nil {
			return "", err
		}
		for _, args := range [][]string{{"add", "notes.txt", "shared.txt"}, {"-c", "user.name=agent", "-c", "user.email=agent@local", "commit", "-qm", title}} {
			c := exec.Command("git", args...)
			c.Dir = cwd
			if out, err := c.CombinedOutput(); err != nil {
				return "", &os.PathError{Op: string(out), Path: cwd, Err: err}
			}
		}
		return "committed " + title, nil
	}

	it := r.begin(func(c *store.Config) { plainSettings(c); c.Concurrency = 2 }, titled("one", "two")...)
	for _, id := range []string{"t1", "t2"} {
		r.waitTask(it.ID, id, func(tk store.Task) bool { return tk.Phase == store.PhaseDone })
	}
	fb := FallbackBranch(it.ID)
	mu.Lock()
	gotPrompt := conflictPrompt
	mu.Unlock()
	for _, want := range []string{fb, "shared.txt"} {
		if !strings.Contains(gotPrompt, want) {
			t.Fatalf("fallback conflict prompt missing %q:\n%s", want, gotPrompt)
		}
	}
	got := gitOut(t, r.root, "show", fb+":shared.txt")
	if !strings.Contains(got, "one on fb") || !strings.Contains(got, "two on fb") {
		t.Fatalf("%s:shared.txt missing merged content: %q", fb, got)
	}
	for _, id := range []string{"t1", "t2"} {
		tk, _ := r.st.Task(context.Background(), it.ID, id)
		if tk.Reworks != 0 {
			t.Fatalf("task %s Reworks == %d, want 0", id, tk.Reworks)
		}
	}
}

func TestFallbackToTargetConflictDispatchesExecutorAndLands(t *testing.T) {
	r := newRig(t)
	var mu sync.Mutex
	var landingPrompt string
	landingHit := make(chan struct{})
	releaseLanding := make(chan struct{})
	var once sync.Once

	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		if strings.Contains(prompt, "could not be merged back into") {
			mu.Lock()
			landingPrompt = prompt
			mu.Unlock()
			once.Do(func() { close(landingHit) })
			<-releaseLanding
			wt := cwd
			for _, line := range strings.Split(prompt, "\n") {
				if strings.HasPrefix(line, "- Worktree: ") {
					wt = strings.TrimSpace(strings.TrimPrefix(line, "- Worktree: "))
				}
			}
			// Resolve by rebasing fallback branch onto main (tests rebase + markLanded).
			cmd := exec.Command("git", "-c", "user.name=agent", "-c", "user.email=agent@local", "rebase", "main")
			cmd.Dir = wt
			_, _ = cmd.CombinedOutput()
			if err := os.WriteFile(filepath.Join(wt, "shared.txt"), []byte("main line\nagent line\n"), 0o644); err != nil {
				return "", err
			}
			for _, args := range [][]string{{"add", "shared.txt"}, {"-c", "user.name=agent", "-c", "user.email=agent@local", "-c", "core.editor=true", "rebase", "--continue"}} {
				c := exec.Command("git", args...)
				c.Dir = wt
				if out, err := c.CombinedOutput(); err != nil {
					return "", &os.PathError{Op: string(out), Path: wt, Err: err}
				}
			}
			return "rebased fallback branch onto main", nil
		}
		if err := os.WriteFile(filepath.Join(cwd, "notes.txt"), []byte("agent notes\n"), 0o644); err != nil {
			return "", err
		}
		if err := os.WriteFile(filepath.Join(cwd, "shared.txt"), []byte("agent line\n"), 0o644); err != nil {
			return "", err
		}
		for _, args := range [][]string{{"add", "notes.txt", "shared.txt"}, {"-c", "user.name=agent", "-c", "user.email=agent@local", "commit", "-qm", "task on fallback"}} {
			c := exec.Command("git", args...)
			c.Dir = cwd
			if out, err := c.CombinedOutput(); err != nil {
				return "", &os.PathError{Op: string(out), Path: cwd, Err: err}
			}
		}
		return "committed on fallback", nil
	}

	it := r.begin(plainSettings, titled("first task")...)
	r.waitTask(it.ID, "t1", func(tk store.Task) bool { return tk.Phase == store.PhaseDone })

	// Wait until landing_pending is recorded, then lock repo while simulating user's commit on main.
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
		if cur, _ := r.st.Iteration(context.Background(), it.ID); cur.StateReason.Set() {
			break
		}
	}
	lock := r.eng.repoLock(it.Config.Host, it.Config.Root)
	lock.Lock()
	if err := os.Remove(filepath.Join(r.root, "notes.txt")); err != nil {
		lock.Unlock()
		t.Fatal(err)
	}
	mustWrite(t, filepath.Join(r.root, "shared.txt"), "main line\n")
	gitOut(t, r.root, "add", "shared.txt")
	gitOut(t, r.root, "-c", "user.name=p", "-c", "user.email=p@local", "commit", "-qm", "main shared")
	lock.Unlock()

	if _, err := r.eng.RetryLanding(context.Background(), person, it.ID); err != nil {
		t.Fatal(err)
	}
	select {
	case <-landingHit:
	case <-time.After(20 * time.Second):
		t.Fatal("fallback-to-target conflict was never dispatched to executor")
	}

	ctx := context.Background()
	cur, _ := r.st.Iteration(ctx, it.ID)
	board, err := r.eng.Board(ctx, cur)
	if err != nil {
		t.Fatal(err)
	}
	if board.Iteration.Landing == nil || !board.Iteration.Landing.Resolving {
		t.Fatalf("expected Landing.Resolving == true, got %s", mustJSONText(board.Iteration.Landing))
	}
	if board.Iteration.Needs != 0 {
		t.Fatalf("expected Needs == 0 while resolving fallback conflict, got %d", board.Iteration.Needs)
	}
	mu.Lock()
	gotPrompt := landingPrompt
	mu.Unlock()
	for _, want := range []string{"main", FallbackBranch(it.ID), fallbackWorktree(it.ID), "shared.txt"} {
		if !strings.Contains(gotPrompt, want) {
			t.Fatalf("landing conflict prompt missing %q:\n%s", want, gotPrompt)
		}
	}

	close(releaseLanding)
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	got := gitOut(t, r.root, "show", "main:shared.txt")
	if !strings.Contains(got, "main line") || !strings.Contains(got, "agent line") {
		t.Fatalf("main:shared.txt missing resolved content: %q", got)
	}
}

// landingConflict runs the tasks while the person's notes.txt keeps them on the fallback branch, then has main change
// shared.txt as well and asks for the landing again. Each session sent to resolve that is given to resolve, counted
// from 1, with the fallback branch's checkout.
func landingConflict(r *rig, work, resolve func(n int, wt string) error, titles ...string) store.Iteration {
	t := r.t
	t.Helper()
	var mu sync.Mutex
	worked, landings := 0, 0
	r.gw.agent = func(_, cwd, prompt string) (string, error) {
		mu.Lock()
		defer mu.Unlock()
		if !strings.Contains(prompt, "could not be merged back into") {
			worked++
			return "worked", work(worked, cwd)
		}
		landings++
		_, wt, _ := strings.Cut(prompt, "- Worktree: ")
		wt, _, _ = strings.Cut(wt, "\n")
		return "done", resolve(landings, wt)
	}
	it := r.begin(func(c *store.Config) { plainSettings(c); c.Concurrency = 1 }, titled(titles...)...)
	waitUntil(t, "the iteration to wait for its landing", func() bool {
		cur, _ := r.st.Iteration(context.Background(), it.ID)
		return cur.StateReason.Set()
	})
	lock := r.eng.repoLock(it.Config.Host, it.Config.Root)
	lock.Lock()
	defer lock.Unlock()
	if err := os.Remove(filepath.Join(r.root, "notes.txt")); err != nil {
		t.Fatal(err)
	}
	mustWrite(t, filepath.Join(r.root, "shared.txt"), "main line\n")
	gitOut(t, r.root, "add", "shared.txt")
	gitOut(t, r.root, "-c", "user.name=p", "-c", "user.email=p@local", "commit", "-qm", "main shared")
	if _, err := r.eng.RetryLanding(context.Background(), person, it.ID); err != nil {
		t.Fatal(err)
	}
	return it
}

func waitUntil(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for deadline := time.Now().Add(20 * time.Second); !ok(); time.Sleep(20 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
	}
}

func agentGit(cwd string, args ...string) error {
	cmd := exec.Command("git", append([]string{"-c", "user.name=agent", "-c", "user.email=agent@local", "-c", "core.editor=true"}, args...)...)
	cmd.Dir = cwd
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("git %v: %w: %s", args, err, out)
	}
	return nil
}

func commitFiles(cwd, msg string, files map[string]string) error {
	for name, body := range files {
		if err := os.WriteFile(filepath.Join(cwd, name), []byte(body), 0o644); err != nil {
			return err
		}
		if err := agentGit(cwd, "add", name); err != nil {
			return err
		}
	}
	return agentGit(cwd, "commit", "-qm", msg)
}

func landingDecision(r *rig, iid string) *Decision {
	r.t.Helper()
	d, err := r.eng.Decisions(context.Background(), person, iid)
	if err != nil {
		r.t.Fatal(err)
	}
	for _, item := range d["items"].([]Decision) {
		if item.Kind == "landing" {
			return &item
		}
	}
	return nil
}

func TestALandingConflictLeftUnresolvedWaitsForSomeoneAndIsRetried(t *testing.T) {
	for name, first := range map[string]func(wt string) error{
		"nothing done": func(string) error { return nil },
		"a rebase left half done": func(wt string) error {
			if agentGit(wt, "rebase", "main") == nil {
				return fmt.Errorf("the rebase did not stop")
			}
			return nil
		},
	} {
		t.Run(name, func(t *testing.T) {
			r := newRig(t)
			work := func(_ int, cwd string) error {
				return commitFiles(cwd, "task on fallback", map[string]string{"notes.txt": "agent notes\n", "shared.txt": "agent line\n"})
			}
			it := landingConflict(r, work, func(n int, wt string) error {
				if n == 1 {
					return first(wt)
				}
				_ = agentGit(wt, "rebase", "main")
				if err := os.WriteFile(filepath.Join(wt, "shared.txt"), []byte("main line\nagent line\n"), 0o644); err != nil {
					return err
				}
				if err := agentGit(wt, "add", "shared.txt"); err != nil {
					return err
				}
				return agentGit(wt, "rebase", "--continue")
			}, "first task")
			isLanding := func(p prompt) bool { return strings.Contains(p.text, "could not be merged back into") }

			waitUntil(t, "the unresolved conflict to be shown", func() bool {
				d := landingDecision(r, it.ID)
				return d != nil && strings.Contains(mustJSONText(d), "shared.txt") && slicesContains(d.Actions, "retry_landing")
			})

			r.restart()
			waitUntil(t, "the landing to be tried after the restart", func() bool {
				r.eng.mu.Lock()
				defer r.eng.mu.Unlock()
				return r.eng.landing[it.ID].conflict
			})
			if n := r.count(isLanding); n != 1 || landingDecision(r, it.ID) == nil {
				t.Fatalf("%d sessions sent without anyone asking again, decision %s", n, mustJSONText(landingDecision(r, it.ID)))
			}

			if _, err := r.eng.RetryLanding(context.Background(), person, it.ID); err != nil {
				t.Fatal(err)
			}
			r.waitState(it.ID, store.StateCompleted, 20*time.Second)
			if n := r.count(isLanding); n != 2 {
				t.Fatalf("%d sessions sent, want one more for the retry", n)
			}
			if got := gitOut(t, r.root, "show", "main:shared.txt"); !strings.Contains(got, "agent line") {
				t.Fatalf("main:shared.txt %q", got)
			}
		})
	}
}

func TestAnOutputDroppedWhileResolvingIsNotMarkedLanded(t *testing.T) {
	r := newRig(t)
	work := func(n int, cwd string) error {
		if n == 1 {
			return commitFiles(cwd, "dropped later", map[string]string{"notes.txt": "agent notes\n", "shared.txt": "agent line\n"})
		}
		return commitFiles(cwd, "kept", map[string]string{"kept.txt": "kept\n"})
	}
	it := landingConflict(r, work, func(_ int, wt string) error {
		if agentGit(wt, "rebase", "main") == nil {
			return fmt.Errorf("the rebase did not stop")
		}
		return agentGit(wt, "rebase", "--skip")
	}, "first task", "second task")

	ctx := context.Background()
	pending := func(task string) bool {
		o, err := r.st.Output(ctx, it.ID, task, 1)
		if err != nil {
			t.Fatal(err)
		}
		return o.Delivery.Pending()
	}
	waitUntil(t, "the kept output to be marked landed", func() bool { return !pending("t2") })
	gitOut(t, r.root, "cat-file", "-e", "main:kept.txt")
	if !pending("t1") {
		t.Fatal("t1 is marked landed, and main does not have it")
	}
	waitUntil(t, "the dropped output to be shown", func() bool {
		d := landingDecision(r, it.ID)
		return d != nil && strings.Contains(mustJSONText(d), "t1 at ")
	})

	gitOut(t, r.root, "-c", "user.name=p", "-c", "user.email=p@local", "merge", "-q", "-X", "theirs", "-m", "bring t1 in", BranchPrefix(it.ID)+"t1")
	if _, err := r.eng.RetryLanding(ctx, person, it.ID); err != nil {
		t.Fatal(err)
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
}

func TestConflictPluginRestartDoesNotDispatchTwice(t *testing.T) {
	r := newRig(t)
	var mu sync.Mutex
	started := 0
	both := make(chan struct{})
	conflictCalls := 0
	conflictHit := make(chan struct{})
	release := make(chan struct{})
	var once sync.Once

	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		if strings.Contains(prompt, "could not be merged") {
			mu.Lock()
			conflictCalls++
			mu.Unlock()
			once.Do(func() { close(conflictHit) })
			<-release
			cmd := exec.Command("git", "merge", "--no-commit", "--no-ff", "main")
			cmd.Dir = cwd
			_, _ = cmd.CombinedOutput()
			if err := os.WriteFile(filepath.Join(cwd, "shared.txt"), []byte("one\ntwo\n"), 0o644); err != nil {
				return "", err
			}
			for _, args := range [][]string{{"add", "shared.txt"}, {"-c", "user.name=agent", "-c", "user.email=agent@local", "commit", "-qm", "resolve"}} {
				c := exec.Command("git", args...)
				c.Dir = cwd
				if out, err := c.CombinedOutput(); err != nil {
					return "", &os.PathError{Op: string(out), Path: cwd, Err: err}
				}
			}
			return "resolved", nil
		}
		mu.Lock()
		started++
		if started == 2 {
			close(both)
		}
		mu.Unlock()
		<-both
		title := strings.SplitN(prompt, "\n", 2)[0]
		return writes(title, "shared.txt", title+"\n")(topic, cwd, prompt)
	}

	it := r.begin(func(c *store.Config) { plainSettings(c); c.Concurrency = 2 }, titled("one", "two")...)
	select {
	case <-conflictHit:
	case <-time.After(20 * time.Second):
		t.Fatal("conflict was never dispatched")
	}
	r.restart()
	r.restart()
	close(release)
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	mu.Lock()
	gotCalls := conflictCalls
	mu.Unlock()
	if gotCalls != 1 {
		t.Fatalf("expected conflict resolution to be dispatched once across restarts, got %d", gotCalls)
	}
}

func TestATargetUnderRebaseIsNotMovedUnderIt(t *testing.T) {
	r := newRig(t)
	gitOut(t, r.root, "reset", "-q", "--hard")
	_ = os.Remove(filepath.Join(r.root, "notes.txt"))
	gitOut(t, r.root, "branch", "other")
	mustWrite(t, filepath.Join(r.root, "README.md"), "# demo, as on main\n")
	gitOut(t, r.root, "-c", "user.name=p", "-c", "user.email=p@local", "commit", "-qam", "main's readme")
	gitOut(t, r.root, "checkout", "-q", "other")
	mustWrite(t, filepath.Join(r.root, "README.md"), "# demo, as on other\n")
	gitOut(t, r.root, "-c", "user.name=p", "-c", "user.email=p@local", "commit", "-qam", "other's readme")
	gitOut(t, r.root, "checkout", "-q", "main")
	rebase := exec.Command("git", "-c", "user.name=p", "-c", "user.email=p@local", "rebase", "other")
	rebase.Dir = r.root
	if out, err := rebase.CombinedOutput(); err == nil {
		t.Fatalf("the rebase did not stop: %s", out)
	}
	mainBefore := gitOut(t, r.root, "rev-parse", "main")
	p := r.plan("rebase", "only task")
	p.Config.Verification, p.Config.Acceptance = "none", "auto"
	p.Baseline = mainBefore
	it, err := r.eng.Begin(context.Background(), p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	r.waitTask(it.ID, "t1", func(t store.Task) bool { return t.Phase == store.PhaseDone })
	if got := gitOut(t, r.root, "rev-parse", "main"); got != mainBefore {
		t.Fatalf("main moved under the rebase: %s", got)
	}
	out, _ := r.st.Output(context.Background(), it.ID, "t1", 1)
	if !out.Delivery.Pending() || !strings.Contains(said(out.Delivery.Fallback.Detail), "rebase") {
		t.Fatalf("delivery %s", mustJSONText(out.Delivery))
	}
	gitOut(t, r.root, "rebase", "--abort")
	if _, err := r.eng.RetryLanding(context.Background(), person, it.ID); err != nil {
		t.Fatal(err)
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
}

func TestDownstreamIsGivenWhatItsPrerequisitesSaid(t *testing.T) {
	r := newRig(t)
	long := strings.Repeat("the finding, line by line. ", 200) + "THE END"
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		if strings.HasPrefix(prompt, "survey") {
			return long, nil
		}
		return committer(topic, cwd, prompt)
	}
	tasks := []TaskInput{{Title: "survey", Ref: "s"}, {Title: "act on it", Needs: []string{"s"}}}
	it := r.begin(plainSettings, tasks...)
	r.waitTask(it.ID, "t1", func(t store.Task) bool { return t.WaitReason == WaitNeedsDecision })
	if _, err := r.eng.Accept(context.Background(), Actor{Kind: ActorHuman, ID: "owner"}, DecideInput{Iteration: it.ID, Task: "t1", OutputRev: 1}); err != nil {
		t.Fatal(err)
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	var second prompt
	for _, p := range r.gw.sent() {
		if strings.HasPrefix(p.text, "act on it") {
			second = p
		}
	}
	if !strings.Contains(second.text, `This task comes after:`) || !strings.Contains(second.text, `t1 "survey", version 1`) ||
		!strings.Contains(second.text, "the finding, line by line.") || strings.Contains(second.text, "THE END") {
		t.Fatalf("downstream message:\n%s", second.text)
	}
	i := strings.Index(second.text, "the whole of it is in ")
	if i < 0 {
		t.Fatalf("no reference to the whole reply:\n%s", second.text)
	}
	note := strings.Fields(second.text[i+len("the whole of it is in "):])[0]
	body, err := os.ReadFile(note)
	if err != nil || string(body) != long {
		t.Fatalf("note %s: %v (%d bytes)", note, err, len(body))
	}
	runs, _ := r.st.TaskRuns(context.Background(), it.ID, "t2")
	if strings.HasPrefix(note, runs[0].Input.Cwd+"/") || len(runs[0].Input.Inputs) != 1 || runs[0].Input.Inputs[0].Rev != 1 {
		t.Fatalf("note %s, inputs %s", note, mustJSONText(runs[0].Input))
	}
}

func TestAMessageTooLongToSendIsWrittenForTheSession(t *testing.T) {
	r := newRig(t)
	it := r.begin(func(c *store.Config) {
		plainSettings(c)
		c.Direction = strings.Repeat("go carefully; ", 6000)
	}, titled("long task")...)
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	got := r.gw.sent()[0].text
	i := strings.Index(got, "it is written in full in ")
	if i < 0 || len(got) > 2000 {
		t.Fatalf("message (%d chars): %.300s", len(got), got)
	}
	file := strings.TrimSuffix(strings.Fields(got[i+len("it is written in full in "):])[0], ".")
	body, err := os.ReadFile(file)
	if err != nil || !strings.HasPrefix(string(body), "long task") || !strings.Contains(string(body), "go carefully; go carefully;") {
		t.Fatalf("%s: %v", file, err)
	}
}

// Row 7 of the checks: stopped right after the verdict, and right after the target moved, and started again twice
// each time; nothing is opened, sent or merged twice.
func TestRestartsAfterAVerdictAndAfterLandingRepeatNothing(t *testing.T) {
	t.Run("after the verdict", func(t *testing.T) {
		r := newRig(t)
		given, release := make(chan struct{}), make(chan struct{})
		r.roles(committer, func(topic, _, _ string) (string, error) {
			r.toolVerdict(topic, "pass", "checked")
			close(given)
			<-release
			return "passed", nil
		})
		it := r.begin(func(c *store.Config) { c.Verification = "all"; c.Acceptance = "auto" }, titled("only task")...)
		<-given
		r.restart()
		r.restart()
		close(release)
		r.waitState(it.ID, store.StateCompleted, 20*time.Second)
		opens, sends, _, _ := r.gw.counts()
		outs, _ := r.st.Outputs(context.Background(), it.ID)
		if opens != 2 || sends != 2 || len(outs) != 1 {
			t.Fatalf("opens %d, sends %d, outputs %d; want 2, 2, 1", opens, sends, len(outs))
		}
	})
	t.Run("after the target moved", func(t *testing.T) {
		r := newRig(t)
		r.gw.gitCrash = func(args []string) bool { return len(args) > 1 && args[0] == "merge" && args[1] == "--ff-only" }
		it := r.begin(plainSettings, titled("first task", "second task")...)
		<-r.gw.crashed
		r.restart()
		r.restart()
		r.waitState(it.ID, store.StateCompleted, 20*time.Second)
		base := gitOut(t, r.root, "rev-parse", "refs/tags/"+TagName(it.ID))
		if n := gitOut(t, r.root, "rev-list", "--count", "--merges", base+"..main"); n != "1" {
			t.Fatalf("%s merge commits on main, want the one", n)
		}
		opens, sends, _, _ := r.gw.counts()
		if opens != 2 || sends != 2 {
			t.Fatalf("opens %d, sends %d", opens, sends)
		}
		methods := map[string]int{}
		outs, _ := r.st.Outputs(context.Background(), it.ID)
		for _, o := range outs {
			methods[o.Delivery.Method]++
		}
		if methods["already"] != 1 {
			t.Fatalf("deliveries %v: the one cut off is found landed", methods)
		}
	})
}

func TestAReplyTheGatewayCannotGiveIsAGapNotAnEmptyReply(t *testing.T) {
	r := newRig(t)
	r.gw.unavailable = true
	it := r.begin(plainSettings, titled("only task")...)
	task := r.waitTask(it.ID, "t1", waitingFor(WaitNeedsDecision))
	out, _ := r.st.Output(context.Background(), it.ID, "t1", 1)
	if out.Manifest.Reply.Status != "unavailable" || !strings.Contains(said(task.WaitDetail), GapReplyUnavailable) || strings.Contains(said(task.WaitDetail), GapNothingDelivered) {
		t.Fatalf("%s / %s", mustJSONText(out.Manifest), said(task.WaitDetail))
	}
	brief := ReviewBrief(it, task, store.Run{}, out, "")
	if !strings.Contains(brief, "could not give the executor's reply") {
		t.Fatalf("review brief:\n%s", brief)
	}
}

func TestReopeningAnUpstreamTaskMarksOnlyWhatUsedIt(t *testing.T) {
	r := newRig(t)
	tasks := []TaskInput{{Title: "base", Ref: "b"}, {Title: "built on it", Needs: []string{"b"}}, {Title: "unrelated"}}
	it := r.begin(plainSettings, tasks...)
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	ctx := context.Background()
	if _, err := r.eng.Reject(ctx, person, DecideInput{Iteration: it.ID, Task: "t1", OutputRev: 1, Reason: "base needs another line"}); err != nil {
		t.Fatal(err)
	}
	r.waitTask(it.ID, "t1", func(t store.Task) bool { return t.OutputRev == 2 && t.Phase == store.PhaseDone })
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	cur, _ := r.st.Iteration(ctx, it.ID)
	board, _ := r.eng.Board(ctx, cur)
	rows := map[string]TaskRow{}
	for _, row := range board.Tasks {
		rows[row.ID] = row
	}
	if rows["t1"].OutputRev != 2 || rows["t1"].Reworks != 0 {
		t.Fatalf("t1 %s: reopening a taken-in version does not count as a rework", mustJSONText(rows["t1"]))
	}
	if s := rows["t2"].StaleInputs; len(s) != 1 || s[0].Task != "t1" || s[0].UsedRev != 1 || s[0].NowRev != 2 {
		t.Fatalf("t2 stale inputs %s", mustJSONText(s))
	}
	if len(rows["t3"].StaleInputs) != 0 || r.count(func(p prompt) bool { return strings.HasPrefix(p.text, "built on it") }) != 1 {
		t.Fatal("something was run again besides the reopened task")
	}
}

func TestInspectTakesWhatAFailedTurnLeft(t *testing.T) {
	r := newRig(t)
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		if _, err := committer(topic, cwd, prompt); err != nil {
			return "", err
		}
		return "", fmt.Errorf("the connection to the model dropped")
	}
	it := r.begin(plainSettings, titled("only task")...)
	r.waitTask(it.ID, "t1", waitingFor(WaitRunFailed))
	ctx := context.Background()
	ch, err := r.eng.Inspect(ctx, Actor{Kind: ActorAgent, ID: "web:x", Agent: "other"}, DecideInput{Iteration: it.ID, Task: "t1"})
	if err != nil || len(ch.Tasks) != 1 || ch.Tasks[0].OutputRev != 1 {
		t.Fatalf("%s %v", mustJSONText(ch), err)
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	gitOut(t, r.root, "cat-file", "-e", "main:only-task.txt")
	out, _ := r.st.Output(ctx, it.ID, "t1", 1)
	if out.Manifest.Inspected == nil || out.Manifest.Inspected.Agent != "other" || out.Manifest.Reply.Status != "none" {
		t.Fatalf("%s", mustJSONText(out.Manifest))
	}
	if n := r.count(isWork); n != 1 {
		t.Fatalf("%d executor prompts; inspecting opens no session", n)
	}
}
