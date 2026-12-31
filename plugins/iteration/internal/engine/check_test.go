package engine

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func commitFile(t *testing.T, dir, name, body, msg string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{
		{"add", name},
		{"-c", "user.name=tester", "-c", "user.email=tester@local", "commit", "-qm", msg},
	} {
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v in %s: %v\n%s", args, dir, err, out)
		}
	}
}

func writeCheckScript(t *testing.T, root, name, script string) {
	t.Helper()
	p := filepath.Join(root, name)
	if err := os.WriteFile(p, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{
		{"add", name},
		{"-c", "user.name=tester", "-c", "user.email=tester@local", "commit", "-qm", "add " + name},
	} {
		cmd := exec.Command("git", args...)
		cmd.Dir = root
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
}

// TestPreMergeCheckMergedFailureThenFix proves the core scenario:
// two tasks each pass the check alone, but fail when merged together.
// Target branch and user working tree stay untouched, downstream stays blocked,
// the task returns to its executor without spending a rework, and after fixing it merges cleanly.
func TestPreMergeCheckMergedFailureThenFix(t *testing.T) {
	r := newRig(t)
	// Script passes if only feat-a.txt OR only feat-b.txt exists, fails when both exist without compat.txt.
	writeCheckScript(t, r.root, "check.sh", `#!/bin/sh
if [ -f feat-a.txt ] && [ -f feat-b.txt ] && [ ! -f compat.txt ]; then
  echo "INTEGRATION_BROKEN: feat-a and feat-b require compat.txt" >&2
  exit 1
fi
echo "CHECK_OK"
exit 0
`)
	beforeWork := r.personsWork()

	var (
		mu             sync.Mutex
		t2Prompts      []string
		t1Landed       = make(chan struct{})
		t2FixRelease   = make(chan struct{})
		t2FixEntered   = make(chan struct{}, 1)
		t3StartedEarly atomic.Bool
	)

	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		switch {
		case strings.HasPrefix(prompt, "task a"):
			commitFile(t, cwd, "feat-a.txt", "a\n", "add feat-a")
			return "added feat-a", nil
		case strings.HasPrefix(prompt, "task b"):
			commitFile(t, cwd, "feat-b.txt", "b\n", "add feat-b")
			// Wait until t1 has landed on main so t2 deterministically hits the merged check failure.
			<-t1Landed
			return "added feat-b", nil
		case strings.Contains(prompt, "failed a pre-merge check"):
			mu.Lock()
			t2Prompts = append(t2Prompts, prompt)
			mu.Unlock()
			select {
			case t2FixEntered <- struct{}{}:
			default:
			}
			<-t2FixRelease
			commitFile(t, cwd, "compat.txt", "compatible\n", "fix integration")
			return "fixed integration", nil
		case strings.HasPrefix(prompt, "downstream"):
			if _, err := os.Stat(filepath.Join(r.root, "compat.txt")); err != nil {
				t3StartedEarly.Store(true)
			}
			commitFile(t, cwd, "down.txt", "down\n", "downstream")
			return "done downstream", nil
		default:
			return committer(topic, cwd, prompt)
		}
	}

	tasks := []TaskInput{
		{Title: "task a", Ref: "a"},
		{Title: "task b", Ref: "b"},
		{Title: "downstream", Needs: []string{"b"}},
	}
	it := r.begin(func(c *store.Config) {
		plainSettings(c)
		c.Concurrency = 2
		c.Commands.Check = []string{"./check.sh"}
	}, tasks...)

	r.waitTask(it.ID, "t1", func(tk store.Task) bool { return tk.Phase == store.PhaseDone })
	close(t1Landed)

	// Wait until t2 is returned to its executor with the pre-merge check failure prompt.
	select {
	case <-t2FixEntered:
	case <-time.After(15 * time.Second):
		t.Fatal("timed out waiting for t2 to be returned on pre-merge check failure")
	}

	ctx := context.Background()
	// Verify main has feat-a.txt (t1 merged), does NOT have feat-b.txt (t2 blocked), and user worktree untouched.
	gitOut(t, r.root, "cat-file", "-e", "main:feat-a.txt")
	if out, err := exec.Command("git", "-C", r.root, "cat-file", "-e", "main:feat-b.txt").CombinedOutput(); err == nil {
		t.Fatalf("main unexpectedly has feat-b.txt before check passed: %s", out)
	}
	if after := r.personsWork(); after != beforeWork {
		t.Fatalf("user working tree was damaged:\nbefore:\n%s\nafter:\n%s", beforeWork, after)
	}

	// Verify t2 spent 0 reworks, reused its original work topic, and t3 is still waiting (not dispatched).
	t2, err := r.st.Task(ctx, it.ID, "t2")
	if err != nil {
		t.Fatal(err)
	}
	if t2.Reworks != 0 {
		t.Fatalf("t2 spent %d reworks on pre-merge check failure; want 0", t2.Reworks)
	}
	t2Runs, _ := r.st.TaskRuns(ctx, it.ID, "t2")
	if len(t2Runs) < 2 || t2Runs[0].TopicKey != t2Runs[1].TopicKey {
		t.Fatalf("expected t2 to reuse its original work session, got runs %+v", t2Runs)
	}
	t3Runs, _ := r.st.TaskRuns(ctx, it.ID, "t3")
	if len(t3Runs) != 0 {
		t.Fatalf("downstream t3 started before t2 passed pre-merge check: %+v", t3Runs)
	}
	mu.Lock()
	gotPrompt := t2Prompts[0]
	mu.Unlock()
	for _, want := range []string{"./check.sh", "Exit code: 1", "INTEGRATION_BROKEN", "Candidate commit:"} {
		if !strings.Contains(gotPrompt, want) {
			t.Fatalf("check failure brief missing %q:\n%s", want, gotPrompt)
		}
	}

	// Release t2 fix and verify everything completes cleanly.
	close(t2FixRelease)
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	if t3StartedEarly.Load() {
		t.Fatal("downstream t3 saw repo before compat.txt landed")
	}
	for _, f := range []string{"feat-a.txt", "feat-b.txt", "compat.txt", "down.txt"} {
		gitOut(t, r.root, "cat-file", "-e", "main:"+f)
	}
}

// TestPreMergeCheckTargetMovedDuringCheck verifies that if the target branch advances while a check is running
// on candidate M, the old pass on M is NOT reused: a fresh candidate M' is built and checked again.
func TestPreMergeCheckTargetMovedDuringCheck(t *testing.T) {
	r := newRig(t)
	writeCheckScript(t, r.root, "check.sh", "#!/bin/sh\necho ok\n")

	var moved atomic.Bool
	var checkCount atomic.Int32
	r.gw.execHook = func(p sdk.WorkspaceExecParams) (sdk.WorkspaceExecReceipt, error, bool) {
		if p.Kind != sdk.WorkspaceExecCheck {
			return sdk.WorkspaceExecReceipt{}, nil, false
		}
		n := checkCount.Add(1)
		if n == 1 && moved.CompareAndSwap(false, true) {
			// Simulate external push/commit advancing main while check #1 is running.
			commitFile(t, r.root, "external.txt", "external\n", "external move on main")
		}
		return sdk.WorkspaceExecReceipt{}, nil, false
	}

	r.gw.agent = writes("task one", "one.txt", "one\n")
	it := r.begin(func(c *store.Config) {
		plainSettings(c)
		c.Concurrency = 1
		c.Commands.Check = []string{"./check.sh"}
	}, TaskInput{Title: "task one"})

	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	if got := checkCount.Load(); got < 2 {
		t.Fatalf("expected check to re-run on new candidate M' after target moved; got %d run(s)", got)
	}
	gitOut(t, r.root, "cat-file", "-e", "main:external.txt")
	gitOut(t, r.root, "cat-file", "-e", "main:one.txt")
}

// TestPreMergeCheckRestartReceiptRecovery verifies that if the plugin crashes after workspace.exec completes
// (before the plugin receives the response), restarting recovers the receipt via workspace.exec.receipt
// and does NOT run the check command a second time.
func TestPreMergeCheckRestartReceiptRecovery(t *testing.T) {
	r := newRig(t)
	writeCheckScript(t, r.root, "check.sh", "#!/bin/sh\necho passed\n")

	var checkExecCount atomic.Int32
	crashed := make(chan struct{}, 1)
	r.gw.execHook = func(p sdk.WorkspaceExecParams) (sdk.WorkspaceExecReceipt, error, bool) {
		if p.Kind != sdk.WorkspaceExecCheck {
			return sdk.WorkspaceExecReceipt{}, nil, false
		}
		n := checkExecCount.Add(1)
		if n == 1 {
			// Execute and store receipt in gateway, then simulate connection drop before plugin sees response.
			code := 0
			rec := sdk.WorkspaceExecReceipt{
				ExecID: p.ExecID, Kind: p.Kind, CommandHash: hashCommand(p.Command),
				Status: sdk.WorkspaceExecStatusCompleted, ExitCode: &code, Tail: "passed\n", Bytes: 7,
			}
			select {
			case crashed <- struct{}{}:
			default:
			}
			return rec, errConnClosed, true
		}
		return sdk.WorkspaceExecReceipt{}, nil, false
	}

	r.gw.agent = writes("task one", "one.txt", "one\n")
	it := r.begin(func(c *store.Config) {
		plainSettings(c)
		c.Concurrency = 1
		c.Commands.Check = []string{"./check.sh"}
	}, TaskInput{Title: "task one"})

	select {
	case <-crashed:
	case <-time.After(15 * time.Second):
		t.Fatal("timed out waiting for simulated crash after workspace.exec")
	}

	// Simulate plugin restart: stop old engine, reopen store (which calls RunningToReady), start new engine.
	r.restart()

	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	if got := checkExecCount.Load(); got != 1 {
		t.Fatalf("expected exactly 1 workspace.exec call (recovered via receipt), got %d", got)
	}
	gitOut(t, r.root, "cat-file", "-e", "main:one.txt")
}

// TestPreMergeCheckFallbackAndReland verifies both:
// 1. Failing pre-merge check on fallback branch does not advance fallback branch or unblock downstream;
//    after executor fixes it, fallback branch advances.
// 2. When target branch later unblocks and has a change that breaks re-landing check, RoleLanding is dispatched,
//    fixes the fallback branch, and re-landing passes check and moves main.
func TestPreMergeCheckFallbackAndReland(t *testing.T) {
	r := newRig(t)
	writeCheckScript(t, r.root, "check.sh", `#!/bin/sh
if [ -f notes.txt ] && [ -f part2.txt ] && [ ! -f fb-fix.txt ]; then
  echo "FALLBACK_CHECK_FAILED" >&2
  exit 1
fi
if [ -f main-change.txt ] && [ -f notes.txt ] && [ ! -f reland-fix.txt ]; then
  echo "RELAND_CHECK_FAILED" >&2
  exit 1
fi
exit 0
`)

	var relandDispatched atomic.Bool
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		switch {
		case strings.HasPrefix(prompt, "first task"):
			// Collides with person's untracked notes.txt in main checkout -> forces fallback branch.
			commitFile(t, cwd, "notes.txt", "agent notes\n", "first task")
			return "wrote notes.txt", nil
		case strings.HasPrefix(prompt, "second task"):
			commitFile(t, cwd, "part2.txt", "part2\n", "second task")
			return "wrote part2.txt", nil
		case strings.Contains(prompt, "FALLBACK_CHECK_FAILED"):
			commitFile(t, cwd, "fb-fix.txt", "fixed on fallback\n", "fix fallback check")
			return "fixed fallback check", nil
		case strings.Contains(prompt, "RELAND_CHECK_FAILED"):
			relandDispatched.Store(true)
			commitFile(t, cwd, "reland-fix.txt", "fixed for reland\n", "fix reland check")
			return "fixed reland check", nil
		default:
			return committer(topic, cwd, prompt)
		}
	}

	it := r.begin(func(c *store.Config) {
		plainSettings(c)
		c.Concurrency = 1
		c.Commands.Check = []string{"./check.sh"}
	}, TaskInput{Title: "first task", Ref: "a"}, TaskInput{Title: "second task", Needs: []string{"a"}})

	r.waitTask(it.ID, "t2", func(tk store.Task) bool { return tk.Phase == store.PhaseDone })
	fb := FallbackBranch(it.ID)
	for _, f := range []string{"notes.txt", "part2.txt", "fb-fix.txt"} {
		gitOut(t, r.root, "cat-file", "-e", fb+":"+f)
	}
	// Main still untouched.
	if out, err := exec.Command("git", "-C", r.root, "cat-file", "-e", "main:fb-fix.txt").CombinedOutput(); err == nil {
		t.Fatalf("main unexpectedly has fb-fix.txt while blocked: %s", out)
	}

	// Unblock main checkout by removing person's untracked notes.txt, AND add main-change.txt on main
	// so re-landing fallback onto main fails check.sh until RoleLanding fixes it.
	if err := os.Remove(filepath.Join(r.root, "notes.txt")); err != nil {
		t.Fatal(err)
	}
	commitFile(t, r.root, "main-change.txt", "main moved\n", "main change")

	if _, err := r.eng.RetryLanding(context.Background(), person, it.ID); err != nil {
		t.Fatal(err)
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	if !relandDispatched.Load() {
		t.Fatal("expected RoleLanding session to be dispatched for re-landing check failure")
	}
	for _, f := range []string{"notes.txt", "part2.txt", "fb-fix.txt", "main-change.txt", "reland-fix.txt"} {
		gitOut(t, r.root, "cat-file", "-e", "main:"+f)
	}
}

// TestPreMergeCheckEnvFailureAndDenied verifies that:
// 1. Environment failures (timed_out / exit 127) pause the task with WaitCheckEnv (in Needs, not returned to agent),
//    and Retry resumes and completes cleanly.
// 2. Command permission denial pauses with WaitCheckDenied (in Needs), and Retry/re-grant completes cleanly.
func TestPreMergeCheckEnvFailureAndDenied(t *testing.T) {
	t.Run("env_timeout_then_retry", func(t *testing.T) {
		r := newRig(t)
		writeCheckScript(t, r.root, "check.sh", "#!/bin/sh\nexit 0\n")

		var failEnv atomic.Bool
		failEnv.Store(true)
		r.gw.execHook = func(p sdk.WorkspaceExecParams) (sdk.WorkspaceExecReceipt, error, bool) {
			if p.Kind == sdk.WorkspaceExecCheck && failEnv.Load() {
				return sdk.WorkspaceExecReceipt{
					ExecID: p.ExecID, Kind: p.Kind, CommandHash: hashCommand(p.Command),
					Status: sdk.WorkspaceExecStatusTimedOut, TimedOut: true, Tail: "timed out",
				}, nil, true
			}
			return sdk.WorkspaceExecReceipt{}, nil, false
		}

		r.gw.agent = writes("task one", "one.txt", "one\n")
		it := r.begin(func(c *store.Config) {
			plainSettings(c)
			c.Commands.Check = []string{"./check.sh"}
		}, TaskInput{Title: "task one"})

		r.waitTask(it.ID, "t1", func(tk store.Task) bool { return tk.WaitReason == WaitCheckEnv })
		ctx := context.Background()
		runs, _ := r.st.TaskRuns(ctx, it.ID, "t1")
		if len(runs) != 1 {
			t.Fatalf("env failure must not bounce back to executor; got %d runs", len(runs))
		}
		decs, err := r.eng.Decisions(ctx, person, it.ID)
		if err != nil || !strings.Contains(mustJSONText(decs), `"kind":"check_env"`) {
			t.Fatalf("expected check_env in decisions, got %s %v", mustJSONText(decs), err)
		}

		failEnv.Store(false)
		if _, err := r.eng.Retry(ctx, person, DecideInput{Iteration: it.ID, Task: "t1"}); err != nil {
			t.Fatal(err)
		}
		r.waitState(it.ID, store.StateCompleted, 15*time.Second)
		gitOut(t, r.root, "cat-file", "-e", "main:one.txt")
	})

	t.Run("permission_denied_then_regrant", func(t *testing.T) {
		r := newRig(t)
		writeCheckScript(t, r.root, "check.sh", "#!/bin/sh\nexit 0\n")

		var denyOnce atomic.Bool
		denyOnce.Store(true)
		r.gw.execHook = func(p sdk.WorkspaceExecParams) (sdk.WorkspaceExecReceipt, error, bool) {
			if p.Kind == sdk.WorkspaceExecCheck && denyOnce.Load() {
				return sdk.WorkspaceExecReceipt{}, sdk.NewRPCError(sdk.ErrCodePermissionDenied, "command not approved", mustJSON(map[string]any{"reason": "command_not_granted"})), true
			}
			return sdk.WorkspaceExecReceipt{}, nil, false
		}

		r.gw.agent = writes("task one", "one.txt", "one\n")
		it := r.begin(func(c *store.Config) {
			plainSettings(c)
			c.Commands.Check = []string{"./check.sh"}
		}, TaskInput{Title: "task one"})

		r.waitTask(it.ID, "t1", func(tk store.Task) bool { return tk.WaitReason == WaitCheckDenied })
		ctx := context.Background()
		decs, err := r.eng.Decisions(ctx, person, it.ID)
		if err != nil || !strings.Contains(mustJSONText(decs), `"kind":"check_denied"`) {
			t.Fatalf("expected check_denied in decisions, got %s %v", mustJSONText(decs), err)
		}

		denyOnce.Store(false)
		if _, err := r.eng.Retry(ctx, person, DecideInput{Iteration: it.ID, Task: "t1"}); err != nil {
			t.Fatal(err)
		}
		r.waitState(it.ID, store.StateCompleted, 15*time.Second)
		gitOut(t, r.root, "cat-file", "-e", "main:one.txt")
	})
}

// TestNoCheckCommandsZeroExtraExec verifies that when no check commands are configured,
// zero WorkspaceExecCheck calls are made for both fast-forward and real merges.
func TestNoCheckCommandsZeroExtraExec(t *testing.T) {
	r := newRig(t)
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		if strings.HasPrefix(prompt, "task a") {
			commitFile(t, cwd, "na.txt", "na\n", "na")
			return "na", nil
		}
		commitFile(t, cwd, "nb.txt", "nb\n", "nb")
		return "nb", nil
	}
	it := r.begin(func(c *store.Config) {
		plainSettings(c)
		c.Concurrency = 2
	}, TaskInput{Title: "task a"}, TaskInput{Title: "task b"})

	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	r.gw.mu.Lock()
	n := len(r.gw.checkExecs)
	r.gw.mu.Unlock()
	if n != 0 {
		t.Fatalf("expected 0 check execs when commands.check is empty, got %d", n)
	}
}

// TestSettingsCommandsCheckAndRegrant verifies that changing commands.check via Reconfigure
// requests a new grant (because covers() checks CommandHashes.Check sha256) and Settings() returns commands.check.
func TestSettingsCommandsCheckAndRegrant(t *testing.T) {
	r := newRig(t)
	it := r.begin(func(c *store.Config) {
		plainSettings(c)
		c.Commands.Check = []string{"echo v1"}
	}, TaskInput{Title: "task one"})

	ctx := context.Background()
	view, err := r.eng.Settings(ctx, person, IterationInput{Iteration: it.ID})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(mustJSONText(view.Config), `"echo v1"`) {
		t.Fatalf("Settings() missing commands.check: %s", mustJSONText(view.Config))
	}

	r.gw.mu.Lock()
	asksBefore := len(r.gw.asks)
	r.gw.mu.Unlock()

	res, err := r.eng.Reconfigure(ctx, person, it.ID, Approval{ViewToken: "tok"}, func(cur store.Iteration) (store.Config, []*store.Msg) {
		next := cur.Config
		next.Commands.Check = []string{"echo v2"}
		return next, nil
	})
	if err != nil || !res.OK {
		t.Fatalf("Reconfigure failed: %+v %v", res, err)
	}
	r.gw.mu.Lock()
	asksAfter := len(r.gw.asks)
	r.gw.mu.Unlock()
	if asksAfter <= asksBefore {
		t.Fatalf("changing commands.check must request a new grant; asks before=%d after=%d", asksBefore, asksAfter)
	}
	if !strings.Contains(mustJSONText(res.Config), `"echo v2"`) {
		t.Fatalf("updated Settings() missing echo v2: %s", mustJSONText(res.Config))
	}
}

// TestPreMergeCheckNonFFRestartReceiptRecovery verifies that on a real non-fast-forward (!ff) merge with
// multiple check commands, restarting after a connection drop (even across a >=1s git timestamp boundary that
// would yield a different merge OID) reuses both the already-passed check #1 and the gateway receipt for
// check #2 without re-executing either command.
func TestPreMergeCheckNonFFRestartReceiptRecovery(t *testing.T) {
	r := newRig(t)
	writeCheckScript(t, r.root, "check1.sh", "#!/bin/sh\necho ok1\n")
	writeCheckScript(t, r.root, "check2.sh", "#!/bin/sh\necho ok2\n")

	t1Landed := make(chan struct{})
	var t1Once sync.Once
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		switch {
		case strings.HasPrefix(prompt, "task one"):
			commitFile(t, cwd, "one.txt", "one\n", "task one")
			return "wrote one.txt", nil
		case strings.HasPrefix(prompt, "task two"):
			// Wait until task one has landed on main so task two is a real !ff merge.
			<-t1Landed
			commitFile(t, cwd, "two.txt", "two\n", "task two")
			return "wrote two.txt", nil
		default:
			return committer(topic, cwd, prompt)
		}
	}

	var c1Count, c2Count atomic.Int32
	crashed := make(chan struct{}, 1)
	r.gw.execHook = func(p sdk.WorkspaceExecParams) (sdk.WorkspaceExecReceipt, error, bool) {
		if p.Kind != sdk.WorkspaceExecCheck {
			return sdk.WorkspaceExecReceipt{}, nil, false
		}
		// Only intercept task two's non-ff merge (when both one.txt and two.txt exist in the merge worktree).
		wtDir := filepath.Join(r.root, p.Cwd)
		_, hasOne := os.Stat(filepath.Join(wtDir, "one.txt"))
		_, hasTwo := os.Stat(filepath.Join(wtDir, "two.txt"))
		if hasOne != nil || hasTwo != nil {
			return sdk.WorkspaceExecReceipt{}, nil, false
		}
		if p.Command == "./check1.sh" {
			c1Count.Add(1)
			return sdk.WorkspaceExecReceipt{}, nil, false
		}
		if p.Command == "./check2.sh" {
			n := c2Count.Add(1)
			if n == 1 {
				code := 0
				rec := sdk.WorkspaceExecReceipt{
					ExecID: p.ExecID, Kind: p.Kind, CommandHash: hashCommand(p.Command),
					Status: sdk.WorkspaceExecStatusCompleted, ExitCode: &code, Tail: "ok2\n", Bytes: 4,
				}
				select {
				case crashed <- struct{}{}:
				default:
				}
				return rec, errConnClosed, true
			}
		}
		return sdk.WorkspaceExecReceipt{}, nil, false
	}

	it := r.begin(func(c *store.Config) {
		plainSettings(c)
		c.Concurrency = 2
		c.Commands.Check = []string{"./check1.sh", "./check2.sh"}
	}, TaskInput{Title: "task one"}, TaskInput{Title: "task two"})

	go func() {
		r.waitTask(it.ID, "t1", func(tk store.Task) bool { return tk.Phase == store.PhaseDone })
		t1Once.Do(func() { close(t1Landed) })
	}()

	select {
	case <-crashed:
	case <-time.After(15 * time.Second):
		t.Fatal("timed out waiting for !ff check2 simulated crash")
	}

	// Advance past git's 1-second commit timestamp granularity so any fresh MergeInto would produce M2 != M1.
	time.Sleep(1100 * time.Millisecond)
	r.restart()

	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	if got := c1Count.Load(); got != 1 {
		t.Fatalf("expected check1.sh to run once on !ff candidate (not re-run on restart), got %d", got)
	}
	if got := c2Count.Load(); got != 1 {
		t.Fatalf("expected check2.sh to run once on !ff candidate (recovered via receipt), got %d", got)
	}
	gitOut(t, r.root, "cat-file", "-e", "main:one.txt")
	gitOut(t, r.root, "cat-file", "-e", "main:two.txt")
}

// TestPreMergeCheckRestartWhileStillRunningKeepsWorktree verifies that if the plugin restarts while a gateway
// check command is still running, the merge worktree is NOT removed and no duplicate workspace.exec is started;
// once the receipt transitions to completed, the check settles and lands cleanly.
func TestPreMergeCheckRestartWhileStillRunningKeepsWorktree(t *testing.T) {
	r := newRig(t)
	writeCheckScript(t, r.root, "check.sh", "#!/bin/sh\necho ok\n")
	r.gw.receiptHit = make(chan string, 16)

	t1Landed := make(chan struct{})
	var t1Once sync.Once
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		switch {
		case strings.HasPrefix(prompt, "task one"):
			commitFile(t, cwd, "one.txt", "one\n", "task one")
			return "wrote one.txt", nil
		case strings.HasPrefix(prompt, "task two"):
			<-t1Landed
			commitFile(t, cwd, "two.txt", "two\n", "task two")
			return "wrote two.txt", nil
		default:
			return committer(topic, cwd, prompt)
		}
	}

	var t2ExecCount atomic.Int32
	runningExec := make(chan string, 1)
	r.gw.execHook = func(p sdk.WorkspaceExecParams) (sdk.WorkspaceExecReceipt, error, bool) {
		if p.Kind != sdk.WorkspaceExecCheck {
			return sdk.WorkspaceExecReceipt{}, nil, false
		}
		wtDir := filepath.Join(r.root, p.Cwd)
		_, hasOne := os.Stat(filepath.Join(wtDir, "one.txt"))
		_, hasTwo := os.Stat(filepath.Join(wtDir, "two.txt"))
		if hasOne != nil || hasTwo != nil {
			return sdk.WorkspaceExecReceipt{}, nil, false
		}
		if t2ExecCount.Add(1) == 1 {
			rec := sdk.WorkspaceExecReceipt{
				ExecID: p.ExecID, Kind: p.Kind, CommandHash: hashCommand(p.Command),
				Status: sdk.WorkspaceExecStatusRunning,
			}
			select {
			case runningExec <- p.ExecID:
			default:
			}
			return rec, errConnClosed, true
		}
		return sdk.WorkspaceExecReceipt{}, nil, false
	}

	it := r.begin(func(c *store.Config) {
		plainSettings(c)
		c.Concurrency = 2
		c.Commands.Check = []string{"./check.sh"}
	}, TaskInput{Title: "task one"}, TaskInput{Title: "task two"})

	go func() {
		r.waitTask(it.ID, "t1", func(tk store.Task) bool { return tk.Phase == store.PhaseDone })
		t1Once.Do(func() { close(t1Landed) })
	}()

	var execID string
	select {
	case execID = <-runningExec:
	case <-time.After(15 * time.Second):
		t.Fatal("timed out waiting for running !ff check")
	}

	wtPath := filepath.Join(r.root, mergeWorktree(it.ID))
	if _, err := os.Stat(wtPath); err != nil {
		t.Fatalf("merge worktree %s was deleted after transient exec error while still running: %v", wtPath, err)
	}

	// Restart while gateway receipt is still WorkspaceExecStatusRunning.
	r.restart()

	// Wait for restarted engine to poll WorkspaceExecReceipt for execID.
	deadline := time.After(10 * time.Second)
	for {
		select {
		case hit := <-r.gw.receiptHit:
			if hit == execID {
				goto polled
			}
		case <-deadline:
			t.Fatalf("timed out waiting for restarted engine to poll receipt %s", execID)
		}
	}
polled:
	// Give prepareCandidate a moment to finish its early return and confirm worktree still exists.
	time.Sleep(150 * time.Millisecond)
	if _, err := os.Stat(wtPath); err != nil {
		t.Fatalf("merge worktree %s was deleted while gateway check %s was still running: %v", wtPath, execID, err)
	}
	if got := t2ExecCount.Load(); got != 1 {
		t.Fatalf("expected no duplicate workspace.exec while still running; got %d", got)
	}

	// Now transition the gateway receipt to completed (exit 0) and wake the engine.
	code := 0
	r.gw.mu.Lock()
	rec := r.gw.receipts[execID]
	rec.Status = sdk.WorkspaceExecStatusCompleted
	rec.ExitCode = &code
	rec.Tail = "ok\n"
	rec.Bytes = 3
	r.gw.receipts[execID] = rec
	r.gw.mu.Unlock()
	r.eng.Wake(it.ID)

	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	if got := t2ExecCount.Load(); got != 1 {
		t.Fatalf("expected exactly 1 workspace.exec call for !ff check, got %d", got)
	}
	if _, err := os.Stat(wtPath); !os.IsNotExist(err) {
		t.Fatalf("expected merge worktree %s to be cleaned up after completion", wtPath)
	}
	gitOut(t, r.root, "cat-file", "-e", "main:one.txt")
	gitOut(t, r.root, "cat-file", "-e", "main:two.txt")
}

// TestPreMergeCheckCompletedNilExitCodeIsEnvFailure verifies that a completed receipt with nil ExitCode
// is treated as WaitCheckEnv rather than passing.
func TestPreMergeCheckCompletedNilExitCodeIsEnvFailure(t *testing.T) {
	r := newRig(t)
	writeCheckScript(t, r.root, "check.sh", "#!/bin/sh\nexit 0\n")

	r.gw.execHook = func(p sdk.WorkspaceExecParams) (sdk.WorkspaceExecReceipt, error, bool) {
		if p.Kind == sdk.WorkspaceExecCheck {
			return sdk.WorkspaceExecReceipt{
				ExecID: p.ExecID, Kind: p.Kind, CommandHash: hashCommand(p.Command),
				Status: sdk.WorkspaceExecStatusCompleted, ExitCode: nil, Tail: "missing exit code",
			}, nil, true
		}
		return sdk.WorkspaceExecReceipt{}, nil, false
	}

	r.gw.agent = writes("task one", "one.txt", "one\n")
	it := r.begin(func(c *store.Config) {
		plainSettings(c)
		c.Commands.Check = []string{"./check.sh"}
	}, TaskInput{Title: "task one"})

	r.waitTask(it.ID, "t1", func(tk store.Task) bool { return tk.WaitReason == WaitCheckEnv })
}
