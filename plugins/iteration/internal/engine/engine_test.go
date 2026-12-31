package engine

import (
	"context"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"
	"github.com/noir017/fleetherd/sdk/go/memory"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

type rig struct {
	t    *testing.T
	root string
	data string
	gw   *fakeGateway
	mu   sync.Mutex
	eng  *Engine
	st   *store.Store
	mem  *memory.Store
	now  func() time.Time
	// minute is the engine's minute, for the main agent's wake interval.
	minute time.Duration
}

// newRig makes a repository whose checkout has the person's own unfinished work in it: a modified file, a staged
// change and an untracked file.
func newRig(t *testing.T) *rig {
	t.Helper()
	base := t.TempDir()
	root := filepath.Join(base, "repo")
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	gitOut(t, root, "init", "-q", "-b", "main")
	for name, body := range map[string]string{"README.md": "# demo\n", "a.txt": "a\n", "b.txt": "b\n"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	gitOut(t, root, "add", ".")
	gitOut(t, root, "-c", "user.name=p", "-c", "user.email=p@local", "commit", "-qm", "start")
	mustWrite(t, filepath.Join(root, "a.txt"), "a, edited by the person\n")
	mustWrite(t, filepath.Join(root, "b.txt"), "b, staged by the person\n")
	gitOut(t, root, "add", "b.txt")
	mustWrite(t, filepath.Join(root, "notes.txt"), "the person's untracked notes\n")
	return newRigAt(t, root, filepath.Join(base, "data"))
}

// newRigAt runs an engine on the given place, with sessions that commit what they are asked for.
func newRigAt(t *testing.T, root, data string) *rig {
	t.Helper()
	r := &rig{t: t, root: root, data: data, gw: newFakeGateway(t, root)}
	if err := os.MkdirAll(r.data, 0o700); err != nil {
		t.Fatal(err)
	}
	r.gw.agent = committer
	r.gw.sink = func(id string, turn sdk.TopicTurnRecord) {
		r.mu.Lock()
		eng := r.eng
		r.mu.Unlock()
		if eng != nil {
			_ = eng.TurnEnded(context.Background(), id, turn)
		}
	}
	r.start()
	t.Cleanup(func() { r.drain(); r.stop() })
	return r
}

// drain waits for the scripted sessions still at work, so none of them calls an engine that is gone.
func (r *rig) drain() {
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		r.gw.mu.Lock()
		live := r.gw.live
		r.gw.mu.Unlock()
		if live == 0 {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func mustWrite(t *testing.T, p, body string) {
	t.Helper()
	if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func (r *rig) start() {
	nowFn := r.now
	if nowFn == nil {
		nowFn = time.Now
	}
	st, err := store.Open(r.data, func() int64 { return nowFn().UnixMilli() })
	if err != nil {
		r.t.Fatal(err)
	}
	eng := New(Options{Store: st, Memory: r.mem, Gateway: r.gw, Now: nowFn, CheckEvery: time.Hour, Logf: r.t.Logf, Minute: r.minute})
	r.mu.Lock()
	r.eng, r.st = eng, st
	r.mu.Unlock()
	if err := eng.Start(); err != nil {
		r.t.Fatal(err)
	}
}

func (r *rig) stop() {
	r.mu.Lock()
	eng, st := r.eng, r.st
	r.eng, r.st = nil, nil
	r.mu.Unlock()
	if eng != nil {
		eng.Stop()
		_ = st.Close()
	}
}

func (r *rig) restart() {
	r.stop()
	r.start()
}

func (r *rig) personsWork() string {
	var b strings.Builder
	for _, line := range strings.Split(gitOut(r.t, r.root, "status", "--porcelain"), "\n") {
		if !strings.Contains(line, ".worktrees/") {
			b.WriteString(line + "\n")
		}
	}
	for _, f := range []string{"a.txt", "b.txt", "notes.txt"} {
		body, err := os.ReadFile(filepath.Join(r.root, f))
		if err != nil {
			r.t.Fatal(err)
		}
		b.WriteString(f + "=" + string(body))
	}
	b.WriteString("index b.txt=" + gitOut(r.t, r.root, "show", ":b.txt") + "\n")
	return b.String()
}

func (r *rig) plan(key string, titles ...string) Plan {
	tasks := make([]TaskInput, len(titles))
	for i, title := range titles {
		tasks[i] = TaskInput{Title: title}
	}
	cfg := store.Config{Title: "demo", Workspace: WorkspaceWorktree, Host: "local", Root: r.root, TargetBranch: "main",
		Workers: []store.Candidate{{Agent: "fake", Host: "local"}}, Concurrency: 2, Verification: "none", Acceptance: "auto",
		PlanReview: "auto", Stop: "list"}
	person := Actor{Kind: ActorHuman, ID: "owner"}
	return Plan{ID: NewID(), CreateKey: key, Config: cfg, Tasks: NewTasks(person, cfg, key, tasks),
		Baseline: gitOut(r.t, r.root, "rev-parse", "main"), By: person}
}

func (r *rig) waitState(iid, state string, within time.Duration) store.Iteration {
	r.t.Helper()
	deadline := time.Now().Add(within)
	for {
		r.mu.Lock()
		st := r.st
		r.mu.Unlock()
		it, err := st.Iteration(context.Background(), iid)
		if err == nil && it.State == state {
			return it
		}
		if time.Now().After(deadline) {
			tasks, _ := st.Tasks(context.Background(), iid)
			r.t.Logf("repository:\n%s", gitOut(r.t, r.root, "log", "--all", "--graph", "--format=%h %s (%an)", "--name-status"))
			r.t.Fatalf("iteration %s is %q (%s), not %q; tasks: %s", iid, it.State, said(it.StateReason), state, mustJSONText(tasks))
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestPlainRepliesFinishTheList(t *testing.T) {
	r := newRig(t)
	before := r.personsWork()
	p := r.plan("k1", "first task", "second task", "third task")
	it, err := r.eng.Begin(context.Background(), p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)

	if got := gitOut(t, r.root, "rev-parse", "refs/tags/"+TagName(it.ID)); got != p.Baseline {
		t.Fatalf("tag at %s, want %s", got, p.Baseline)
	}
	for _, f := range []string{"first-task.txt", "second-task.txt", "third-task.txt"} {
		gitOut(t, r.root, "cat-file", "-e", "main:"+f)
	}
	if after := r.personsWork(); after != before {
		t.Fatalf("the person's work changed:\nbefore:\n%s\nafter:\n%s", before, after)
	}
	opens, sends, maxLive, tags := r.gw.counts()
	if opens != 3 || sends != 3 || tags != 1 {
		t.Fatalf("opens %d, sends %d, tags %d; want 3, 3, 1", opens, sends, tags)
	}
	if maxLive > 2 {
		t.Fatalf("%d sessions worked at once, more than the 2 allowed", maxLive)
	}
	cwds, places := r.gw.cwds()
	for _, c := range cwds {
		if c != r.root {
			t.Fatalf("sessions opened in %v; each should be in the project's root %s", cwds, r.root)
		}
	}
	sort.Strings(places)
	seen := map[string]bool{}
	for _, c := range places {
		if seen[c] || !strings.HasPrefix(c, r.root+"/.worktrees/") {
			t.Fatalf("the places the messages named, %v, are not separate worktrees of %s", places, r.root)
		}
		seen[c] = true
	}
	for _, pair := range r.gw.changesDirs() {
		if pair[0] != pair[1] {
			t.Fatalf("session changesDir = %q, want worktree %q", pair[0], pair[1])
		}
	}
	board, err := r.eng.Board(context.Background(), r.waitState(it.ID, store.StateCompleted, time.Second))
	if err != nil {
		t.Fatal(err)
	}
	methods := map[string]int{}
	for _, row := range board.Tasks {
		if row.Delivery != nil {
			methods[row.Delivery.Method]++
		}
		if row.Phase != store.PhaseDone || row.Delivery == nil || row.WorkTopicID == "" || row.Review != nil {
			t.Fatalf("task %s: %s", row.ID, mustJSONText(row))
		}
	}
	if methods["checkout-ff"] != 3 {
		t.Fatalf("deliveries %v: the checked-out main should have moved by fast-forward each time", methods)
	}
	if n := gitOut(t, r.root, "rev-list", "--count", "--merges", p.Baseline+"..main"); n == "0" {
		t.Fatal("no merge commit, so the second task, started from the old main, was never merged onto the new one")
	}
}

func TestStartingTwiceMakesOneIteration(t *testing.T) {
	r := newRig(t)
	p := r.plan("same-key", "only task")
	first, err := r.eng.Begin(context.Background(), p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	again := p
	again.ID = NewID()
	second, err := r.eng.Begin(context.Background(), again, Approval{ViewToken: "approval-token-9876543210"})
	if err != nil {
		t.Fatal(err)
	}
	if second.ID != first.ID {
		t.Fatalf("a second start made %s besides %s", second.ID, first.ID)
	}
	r.waitState(first.ID, store.StateCompleted, 20*time.Second)
	its, _ := r.st.Iterations(context.Background())
	_, _, _, tags := r.gw.counts()
	if len(its) != 1 || tags != 1 || len(r.gw.grants) != 1 {
		t.Fatalf("%d iterations, %d tags, %d grants", len(its), tags, len(r.gw.grants))
	}
}

// Each case kills the engine at one point and starts a new one on the same database: nothing is opened or sent twice.
func TestRestartsDoNotRepeatWork(t *testing.T) {
	cases := []struct {
		name  string
		setup func(r *rig)
		kill  func(r *rig)
	}{
		{"after opening a session", func(r *rig) { r.gw.crash("open", 1) }, func(r *rig) { <-r.gw.crashed }},
		{"after sending", func(r *rig) { r.gw.crash("send", 2) }, func(r *rig) { <-r.gw.crashed }},
		{"before collecting", func(r *rig) { r.gw.holdTurn = make(chan struct{}) }, func(r *rig) {
			waitFor(r.t, func() bool { _, sends, _, _ := r.gw.counts(); return sends >= 2 })
			r.stop()
			close(r.gw.holdTurn)
			waitFor(r.t, func() bool { r.gw.mu.Lock(); defer r.gw.mu.Unlock(); return r.gw.live == 0 })
		}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			r := newRig(t)
			c.setup(r)
			it, err := r.eng.Begin(context.Background(), r.plan("k", "one", "two", "three"), Approval{ViewToken: "approval-token-0123456789"})
			if err != nil {
				t.Fatal(err)
			}
			c.kill(r)
			r.restart()
			r.waitState(it.ID, store.StateCompleted, 20*time.Second)
			opens, sends, _, tags := r.gw.counts()
			if opens != 3 || sends != 3 || tags != 1 {
				t.Fatalf("opens %d, sends %d, tags %d; want 3, 3, 1", opens, sends, tags)
			}
			outs, _ := r.st.Outputs(context.Background(), it.ID)
			if len(outs) != 3 {
				t.Fatalf("%d outputs, want 3", len(outs))
			}
		})
	}
}

func waitFor(t *testing.T, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatal("timed out")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// A "worktree add" cut off half way leaves the directory and the branch but no files; the task's executor must not
// start in it, or its first commit deletes everything it did not write.
func TestAHalfMadeWorktreeIsMadeAgain(t *testing.T) {
	r := newRig(t)
	p := r.plan("k", "only task")
	rel := worktreeRel(p.ID, "t1")
	gitOut(t, r.root, "worktree", "add", "--no-checkout", "-b", BranchPrefix(p.ID)+"t1", rel, p.Baseline)
	it, err := r.eng.Begin(context.Background(), p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	if got := gitOut(t, r.root, "diff", "--name-status", p.Baseline, "main"); got != "A\tonly-task.txt" {
		t.Fatalf("main changed by %q, want only the new file", got)
	}
}

func said(m *store.Msg) string { return mustJSONText(m) }
