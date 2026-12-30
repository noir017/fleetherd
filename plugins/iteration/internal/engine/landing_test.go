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

func TestARealConflictWaitsAndTheOthersGoOn(t *testing.T) {
	r := newRig(t)
	var mu sync.Mutex
	started := 0
	both := make(chan struct{})
	shared := func(title string) func(topic, cwd, prompt string) (string, error) {
		return func(topic, cwd, prompt string) (string, error) {
			mu.Lock()
			started++
			if started == 2 {
				close(both)
			}
			mu.Unlock()
			<-both
			return writes(title, "shared.txt", title+" wrote this\n")(topic, cwd, prompt)
		}
	}
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		switch {
		case strings.HasPrefix(prompt, "one"):
			return shared("one")(topic, cwd, prompt)
		case strings.HasPrefix(prompt, "two"):
			return shared("two")(topic, cwd, prompt)
		}
		return committer(topic, cwd, prompt)
	}
	it := r.begin(func(c *store.Config) { plainSettings(c); c.Concurrency = 3 }, titled("one", "two", "three")...)
	var stuck string
	deadline := time.Now().Add(20 * time.Second)
	for stuck == "" && time.Now().Before(deadline) {
		for _, id := range []string{"t1", "t2"} {
			if task, _ := r.st.Task(context.Background(), it.ID, id); task.WaitReason == WaitMergeConflict {
				stuck = id
				if !strings.Contains(said(task.WaitDetail), "shared.txt") {
					t.Fatalf("conflict detail %s", said(task.WaitDetail))
				}
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	if stuck == "" {
		t.Fatal("no task waits on its conflict")
	}
	r.waitTask(it.ID, "t3", func(t store.Task) bool { return t.Phase == store.PhaseDone })
	gitOut(t, r.root, "cat-file", "-e", "main:three.txt")
	if _, err := os.Stat(filepath.Join(r.root, worktreeRel(it.ID, stuck), "shared.txt")); err != nil {
		t.Fatalf("the conflicting task's worktree is gone: %v", err)
	}
	gitOut(t, r.root, "rev-parse", "--verify", "refs/heads/"+BranchPrefix(it.ID)+stuck)
	if s := gitOut(t, r.root, "status", "--porcelain", "--untracked-files=no"); strings.Contains(s, "UU") {
		t.Fatalf("a conflict was left in the person's checkout: %s", s)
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
