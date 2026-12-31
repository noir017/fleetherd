package engine

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func taskDecision(r *rig, iid, tid string) *Decision {
	r.t.Helper()
	d, err := r.eng.Decisions(context.Background(), person, iid)
	if err != nil {
		r.t.Fatal(err)
	}
	for _, item := range d["items"].([]Decision) {
		if item.Row != nil && item.Row.ID == tid {
			return &item
		}
	}
	return nil
}

func TestConflictNoChangesStopsSkipsReviewRetriesAndSurvivesRestart(t *testing.T) {
	for _, verification := range []string{"none", "all"} {
		t.Run("verification="+verification, func(t *testing.T) {
			r := newRig(t)
			t1Done := make(chan struct{})
			var t1Once sync.Once
			var mu sync.Mutex
			t2WorkCalls, t2ReviewCalls := 0, 0

			r.roles(
				func(_, cwd, prompt string) (string, error) {
					if strings.HasPrefix(prompt, "task one") {
						return "t1 done", commitFiles(cwd, "t1 shared", map[string]string{"shared.txt": "from t1\n"})
					}
					mu.Lock()
					t2WorkCalls++
					call := t2WorkCalls
					mu.Unlock()
					switch call {
					case 1:
						<-t1Done
						return "t2 initial", commitFiles(cwd, "t2 shared", map[string]string{"shared.txt": "from t2\n"})
					case 2:
						// Conflict-fix turn makes no commit and no file changes.
						return "tools gone, changed nothing", nil
					default:
						// Retried turn resolves the conflict with a new commit.
						_ = agentGit(cwd, "merge", "main")
						if err := os.WriteFile(filepath.Join(cwd, "shared.txt"), []byte("from t1\nfrom t2\n"), 0o644); err != nil {
							return "", err
						}
						if err := agentGit(cwd, "add", "shared.txt"); err != nil {
							return "", err
						}
						if err := agentGit(cwd, "commit", "-qm", "resolve shared conflict"); err != nil {
							return "", err
						}
						return "resolved", nil
					}
				},
				func(topic, _, prompt string) (string, error) {
					if strings.Contains(prompt, "task two") {
						mu.Lock()
						t2ReviewCalls++
						mu.Unlock()
					}
					r.toolVerdict(topic, "pass", "ok")
					return "passed", nil
				},
			)

			it := r.begin(func(c *store.Config) {
				plainSettings(c)
				c.Concurrency = 2
				c.Verification = verification
			}, titled("task one", "task two")...)

			go func() {
				r.waitTask(it.ID, "t1", func(tk store.Task) bool { return tk.Phase == store.PhaseDone })
				t1Once.Do(func() { close(t1Done) })
			}()

			r.waitTask(it.ID, "t2", func(tk store.Task) bool {
				return tk.WaitReason == WaitMergeConflict
			})

			ctx := context.Background()
			tk, err := r.st.Task(ctx, it.ID, "t2")
			if err != nil {
				t.Fatal(err)
			}
			if tk.Phase != store.PhaseDeliver || tk.OutputRev != 1 {
				t.Fatalf("t2 phase=%s rev=%d, want deliver rev 1", tk.Phase, tk.OutputRev)
			}
			if tk.WaitDetail == nil || tk.WaitDetail.Code != WaitMergeConflict || tk.WaitDetail.Params["unchanged"] == nil {
				t.Fatalf("unexpected wait detail: %#v", tk.WaitDetail)
			}
			dec := taskDecision(r, it.ID, "t2")
			if dec == nil || !slices.Contains(dec.Actions, "retry") {
				t.Fatalf("expected t2 in Needs you with retry action, got %#v", dec)
			}

			wantReviews := 0
			if verification == "all" {
				wantReviews = 1
			}
			mu.Lock()
			gotWork, gotRev := t2WorkCalls, t2ReviewCalls
			mu.Unlock()
			if gotWork != 2 || gotRev != wantReviews {
				t.Fatalf("before restart: t2 work=%d (want 2), review=%d (want %d)", gotWork, gotRev, wantReviews)
			}

			// Restarting the plugin must not dispatch again while waiting.
			r.restart()
			time.Sleep(250 * time.Millisecond)
			mu.Lock()
			gotWorkAfterRestart := t2WorkCalls
			mu.Unlock()
			if gotWorkAfterRestart != 2 {
				t.Fatalf("after restart: t2 work=%d, want 2 (must not re-dispatch)", gotWorkAfterRestart)
			}

			// Retrying dispatches once more and lands after worker resolves the conflict.
			if _, err := r.eng.Retry(ctx, person, DecideInput{Iteration: it.ID, Task: "t2"}); err != nil {
				t.Fatal(err)
			}
			r.waitState(it.ID, store.StateCompleted, 20*time.Second)

			mu.Lock()
			finalWork := t2WorkCalls
			mu.Unlock()
			if finalWork != 3 {
				t.Fatalf("after retry: t2 work=%d, want 3", finalWork)
			}
			if got := gitOut(t, r.root, "show", "main:shared.txt"); !strings.Contains(got, "from t2") {
				t.Fatalf("main:shared.txt = %q, want t2 content", got)
			}
		})
	}
}

func TestCheckFailedNoChangesStopsRetriesAndSurvivesRestart(t *testing.T) {
	r := newRig(t)
	script := "#!/bin/sh\ntest -f fixed.txt || { echo 'missing fixed.txt' >&2; exit 1; }\n"
	mustWrite(t, filepath.Join(r.root, "check.sh"), script)
	if err := os.Chmod(filepath.Join(r.root, "check.sh"), 0o755); err != nil {
		t.Fatal(err)
	}
	gitOut(t, r.root, "add", "check.sh")
	gitOut(t, r.root, "-c", "user.name=p", "-c", "user.email=p@local", "commit", "-qm", "add check.sh")

	var workCalls atomic.Int32
	r.gw.agent = func(_, cwd, _ string) (string, error) {
		switch workCalls.Add(1) {
		case 1:
			return "initial", commitFiles(cwd, "initial", map[string]string{"work.txt": "v1\n"})
		case 2:
			// Check-fix turn makes no commit.
			return "no changes", nil
		default:
			return "fixed", commitFiles(cwd, "fix check", map[string]string{"fixed.txt": "ok\n"})
		}
	}

	it := r.begin(func(c *store.Config) {
		plainSettings(c)
		c.Commands.Check = []string{"./check.sh"}
	}, titled("checked task")...)

	r.waitTask(it.ID, "t1", func(tk store.Task) bool {
		return tk.WaitReason == WaitCheckFailed
	})

	ctx := context.Background()
	tk, err := r.st.Task(ctx, it.ID, "t1")
	if err != nil {
		t.Fatal(err)
	}
	if tk.Phase != store.PhaseDeliver || tk.OutputRev != 1 {
		t.Fatalf("t1 phase=%s rev=%d, want deliver rev 1", tk.Phase, tk.OutputRev)
	}
	if tk.WaitDetail == nil || tk.WaitDetail.Code != WaitCheckFailed || tk.WaitDetail.Params["unchanged"] == nil {
		t.Fatalf("unexpected wait detail: %#v", tk.WaitDetail)
	}
	dec := taskDecision(r, it.ID, "t1")
	if dec == nil || !slices.Contains(dec.Actions, "retry") {
		t.Fatalf("expected t1 in Needs you with retry action, got %#v", dec)
	}

	r.restart()
	time.Sleep(250 * time.Millisecond)
	if got := workCalls.Load(); got != 2 {
		t.Fatalf("after restart: work calls=%d, want 2", got)
	}

	if _, err := r.eng.Retry(ctx, person, DecideInput{Iteration: it.ID, Task: "t1"}); err != nil {
		t.Fatal(err)
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	if got := workCalls.Load(); got != 3 {
		t.Fatalf("after retry: work calls=%d, want 3", got)
	}
}

func TestConflictNoChangesLandsWhenTargetChanges(t *testing.T) {
	r := newRig(t)
	t1Done := make(chan struct{})
	var t1Once sync.Once
	var t2Calls atomic.Int32
	var it store.Iteration

	r.gw.agent = func(_, cwd, prompt string) (string, error) {
		if strings.HasPrefix(prompt, "task one") {
			return "t1", commitFiles(cwd, "t1 shared", map[string]string{"shared.txt": "from t1\n"})
		}
		if t2Calls.Add(1) == 1 {
			<-t1Done
			return "t2", commitFiles(cwd, "t2 shared", map[string]string{"shared.txt": "from t2\n"})
		}
		// Target branch changes while t2's conflict-fix turn runs, removing the conflict; t2 itself makes no commit.
		lock := r.eng.repoLock(it.Config.Host, it.Config.Root)
		lock.Lock()
		gitOut(t, r.root, "rm", "-q", "shared.txt")
		gitOut(t, r.root, "-c", "user.name=p", "-c", "user.email=p@local", "commit", "-qm", "drop shared.txt on main")
		lock.Unlock()
		return "no changes needed", nil
	}

	it = r.begin(func(c *store.Config) {
		plainSettings(c)
		c.Concurrency = 2
	}, titled("task one", "task two")...)

	go func() {
		r.waitTask(it.ID, "t1", func(tk store.Task) bool { return tk.Phase == store.PhaseDone })
		t1Once.Do(func() { close(t1Done) })
	}()

	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	if got := t2Calls.Load(); got != 2 {
		t.Fatalf("t2 calls=%d, want 2", got)
	}
	if got := gitOut(t, r.root, "show", "main:shared.txt"); got != "from t2" {
		t.Fatalf("main:shared.txt = %q, want from t2", got)
	}
}

func TestCheckFailedWithNewCommitsContinuesUnlimited(t *testing.T) {
	r := newRig(t)
	script := "#!/bin/sh\ntest \"$(cat count.txt 2>/dev/null)\" = '4' || { echo 'not 4 yet' >&2; exit 1; }\n"
	mustWrite(t, filepath.Join(r.root, "check.sh"), script)
	if err := os.Chmod(filepath.Join(r.root, "check.sh"), 0o755); err != nil {
		t.Fatal(err)
	}
	gitOut(t, r.root, "add", "check.sh")
	gitOut(t, r.root, "-c", "user.name=p", "-c", "user.email=p@local", "commit", "-qm", "add count check")

	var workCalls atomic.Int32
	r.gw.agent = func(_, cwd, _ string) (string, error) {
		n := workCalls.Add(1)
		return "attempt " + strconv.Itoa(int(n)), commitFiles(cwd, "count "+strconv.Itoa(int(n)), map[string]string{"count.txt": strconv.Itoa(int(n))})
	}

	it := r.begin(func(c *store.Config) {
		plainSettings(c)
		c.ReworkLimit = 1
		c.Commands.Check = []string{"./check.sh"}
	}, titled("multi-commit check fix")...)

	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	if got := workCalls.Load(); got != 4 {
		t.Fatalf("work calls=%d, want 4", got)
	}
	tk, err := r.st.Task(context.Background(), it.ID, "t1")
	if err != nil {
		t.Fatal(err)
	}
	if tk.Reworks != 0 {
		t.Fatalf("reworks=%d, want 0", tk.Reworks)
	}
}

func TestFallbackCheckFailedNoChangesStopsAndRetries(t *testing.T) {
	r := newRig(t)
	// check.sh passes when only task file exists, fails once main adds trigger.txt unless resolved.txt exists.
	script := "#!/bin/sh\nif [ -f trigger.txt ] && [ ! -f resolved.txt ]; then echo 'need resolved.txt' >&2; exit 1; fi\n"
	mustWrite(t, filepath.Join(r.root, "check.sh"), script)
	if err := os.Chmod(filepath.Join(r.root, "check.sh"), 0o755); err != nil {
		t.Fatal(err)
	}
	gitOut(t, r.root, "add", "check.sh")
	gitOut(t, r.root, "-c", "user.name=p", "-c", "user.email=p@local", "commit", "-qm", "add fallback check")
	// Keep main dirty so t1 lands on the fallback branch.
	mustWrite(t, filepath.Join(r.root, "notes.txt"), "uncommitted\n")

	var landingCalls atomic.Int32
	r.gw.agent = func(_, cwd, prompt string) (string, error) {
		if !strings.Contains(prompt, "Pre-merge check") {
			return "t1", commitFiles(cwd, "t1 on fallback", map[string]string{"notes.txt": "agent\n", "work.txt": "ok\n"})
		}
		n := landingCalls.Add(1)
		if n == 1 {
			return "no changes", nil
		}
		_, wt, _ := strings.Cut(prompt, "- Worktree: ")
		wt, _, _ = strings.Cut(wt, "\n")
		return "fixed", commitFiles(wt, "add resolved", map[string]string{"resolved.txt": "ok\n"})
	}

	it := r.begin(func(c *store.Config) {
		plainSettings(c)
		c.Concurrency = 1
		c.Commands.Check = []string{"./check.sh"}
	}, titled("fallback task")...)

	waitUntil(t, "iteration to wait for landing", func() bool {
		cur, _ := r.st.Iteration(context.Background(), it.ID)
		return cur.StateReason.Set()
	})

	lock := r.eng.repoLock(it.Config.Host, it.Config.Root)
	lock.Lock()
	if err := os.Remove(filepath.Join(r.root, "notes.txt")); err != nil {
		lock.Unlock()
		t.Fatal(err)
	}
	mustWrite(t, filepath.Join(r.root, "trigger.txt"), "trigger\n")
	gitOut(t, r.root, "add", "trigger.txt")
	gitOut(t, r.root, "-c", "user.name=p", "-c", "user.email=p@local", "commit", "-qm", "add trigger on main")
	lock.Unlock()

	ctx := context.Background()
	if _, err := r.eng.RetryLanding(ctx, person, it.ID); err != nil {
		t.Fatal(err)
	}

	waitUntil(t, "unresolved fallback check failure decision", func() bool {
		d := landingDecision(r, it.ID)
		return d != nil && d.Detail != nil && d.Detail.Code == WaitCheckFailed && d.Detail.Params["unchanged"] != nil && slices.Contains(d.Actions, "retry_landing")
	})

	r.restart()
	waitUntil(t, "landing memo after restart", func() bool {
		r.eng.mu.Lock()
		defer r.eng.mu.Unlock()
		return r.eng.landing[it.ID].conflict
	})
	if got := landingCalls.Load(); got != 1 {
		t.Fatalf("after restart: landing calls=%d, want 1", got)
	}

	if _, err := r.eng.RetryLanding(ctx, person, it.ID); err != nil {
		t.Fatal(err)
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	if got := landingCalls.Load(); got != 2 {
		t.Fatalf("after retry: landing calls=%d, want 2", got)
	}
}
