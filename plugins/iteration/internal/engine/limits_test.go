package engine

import (
	"context"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

type limitClock struct {
	mu  sync.Mutex
	cur time.Time
}

func newLimitClock(t time.Time) *limitClock { return &limitClock{cur: t} }
func (c *limitClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.cur
}
func (c *limitClock) Set(t time.Time) {
	c.mu.Lock()
	c.cur = t
	c.mu.Unlock()
}
func (c *limitClock) Add(d time.Duration) {
	c.mu.Lock()
	c.cur = c.cur.Add(d)
	c.mu.Unlock()
}

func newClockRig(t *testing.T, start time.Time) (*rig, *limitClock) {
	t.Helper()
	clk := newLimitClock(start)
	r := newRig(t)
	r.stop()
	r.now = clk.Now
	r.gw.now = clk.Now
	r.start()
	return r, clk
}

func mustLoc(t *testing.T, name string) *time.Location {
	t.Helper()
	loc, err := time.LoadLocation(name)
	if err != nil {
		t.Fatalf("load location %s: %v", name, err)
	}
	return loc
}

func TestLimitsTimeWindowCrossMidnightAndDST(t *testing.T) {
	ny := mustLoc(t, "America/New_York")

	// Cross-midnight window: 23:00 - 07:00
	w := &store.TimeWindow{Start: "23:00", End: "07:00"}
	if ok, _ := evalWindow(time.Date(2026, 3, 7, 23, 30, 0, 0, ny), w, ny); !ok {
		t.Fatal("expected 23:30 inside 23:00-07:00")
	}
	if ok, _ := evalWindow(time.Date(2026, 3, 8, 1, 30, 0, 0, ny), w, ny); !ok {
		t.Fatal("expected 01:30 inside 23:00-07:00")
	}
	ok, next := evalWindow(time.Date(2026, 3, 8, 10, 0, 0, 0, ny), w, ny)
	if ok {
		t.Fatal("expected 10:00 outside 23:00-07:00")
	}
	wantOpen := time.Date(2026, 3, 8, 23, 0, 0, 0, ny)
	if !next.Equal(wantOpen) {
		t.Fatalf("expected nextOpen=%v, got %v", wantOpen, next)
	}

	// DST spring-forward day in America/New_York: 2026-03-08 is a 23-hour day.
	sSpring, eSpring := localDayBounds(time.Date(2026, 3, 8, 12, 0, 0, 0, ny), ny)
	if got := eSpring.Sub(sSpring); got != 23*time.Hour {
		t.Fatalf("expected spring-forward day = 23h, got %v", got)
	}

	// DST fall-back day in America/New_York: 2026-11-01 is a 25-hour day.
	sFall, eFall := localDayBounds(time.Date(2026, 11, 1, 12, 0, 0, 0, ny), ny)
	if got := eFall.Sub(sFall); got != 25*time.Hour {
		t.Fatalf("expected fall-back day = 25h, got %v", got)
	}
}

func TestLimitsNoLimitsIdenticalBehavior(t *testing.T) {
	r := newRig(t)
	it := r.begin(func(*store.Config) {}, TaskInput{Title: "no limits task"})
	r.waitState(it.ID, store.StateCompleted, 10*time.Second)

	cur, _ := r.st.Iteration(context.Background(), it.ID)
	board, err := r.eng.Board(context.Background(), cur)
	if err != nil {
		t.Fatal(err)
	}
	if board.Iteration.Limits != nil {
		t.Fatalf("expected nil Limits summary when no limits configured, got %+v", board.Iteration.Limits)
	}
}

func TestLimitsWindowWaitRestartAndAutoResume(t *testing.T) {
	sh := mustLoc(t, "Asia/Shanghai")
	// Start at 14:00 CST, outside cross-midnight window 23:00-07:00.
	r, clk := newClockRig(t, time.Date(2026, 6, 1, 14, 0, 0, 0, sh))
	var calls atomic.Int32
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		calls.Add(1)
		return committer(topic, cwd, prompt)
	}

	it := r.begin(func(c *store.Config) {
		c.Limits = &store.Limits{
			Timezone: "Asia/Shanghai",
			Window:   &store.TimeWindow{Start: "23:00", End: "07:00"},
		}
	}, TaskInput{Title: "night shift task"})
	wantWake := time.Date(2026, 6, 1, 23, 0, 0, 0, sh).UnixMilli()
	waitFor(t, func() bool {
		cur, err := r.st.Iteration(context.Background(), it.ID)
		return err == nil && cur.State == store.StateRunning && cur.StateReason.Set() &&
			cur.StateReason.Code == "limit_window" && cur.WakeAt == wantWake
	})
	if calls.Load() != 0 {
		t.Fatalf("expected 0 dispatches outside window, got %d", calls.Load())
	}

	// Restart while waiting: must stay waiting with 0 dispatches and same WakeAt.
	r.stop()
	r.start()
	time.Sleep(150 * time.Millisecond)
	if calls.Load() != 0 {
		t.Fatalf("expected 0 dispatches after restart while still outside window, got %d", calls.Load())
	}
	cur, _ := r.st.Iteration(context.Background(), it.ID)
	if cur.StateReason == nil || cur.StateReason.Code != "limit_window" || cur.WakeAt != wantWake {
		t.Fatalf("lost wait state across restart: reason=%+v wakeAt=%d", cur.StateReason, cur.WakeAt)
	}

	// Advance clock into window (23:05) and wake: must dispatch once and complete.
	clk.Set(time.Date(2026, 6, 1, 23, 5, 0, 0, sh))
	r.eng.Wake(it.ID)
	r.waitState(it.ID, store.StateCompleted, 10*time.Second)
	if calls.Load() != 1 {
		t.Fatalf("expected exactly 1 dispatch after window opened, got %d", calls.Load())
	}
}

func TestLimitsManualPauseDoesNotAutoResumeOnWindowOpen(t *testing.T) {
	sh := mustLoc(t, "Asia/Shanghai")
	r, clk := newClockRig(t, time.Date(2026, 6, 1, 8, 0, 0, 0, sh))
	var calls atomic.Int32
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		calls.Add(1)
		return committer(topic, cwd, prompt)
	}

	it := r.begin(func(c *store.Config) {
		c.Limits = &store.Limits{
			Timezone: "Asia/Shanghai",
			Window:   &store.TimeWindow{Start: "09:00", End: "18:00"},
		}
	}, TaskInput{Title: "paused before window"})
	waitFor(t, func() bool {
		cur, _ := r.st.Iteration(context.Background(), it.ID)
		return cur.StateReason.Set() && cur.StateReason.Code == "limit_window"
	})

	if _, err := r.eng.Pause(context.Background(), person, PauseInput{IterationInput: IterationInput{Iteration: it.ID}}); err != nil {
		t.Fatal(err)
	}

	// Cross into allowed window 10:00: must remain paused!
	clk.Set(time.Date(2026, 6, 1, 10, 0, 0, 0, sh))
	r.eng.Wake(it.ID)
	time.Sleep(200 * time.Millisecond)
	cur, _ := r.st.Iteration(context.Background(), it.ID)
	if cur.State != store.StatePaused {
		t.Fatalf("expected iteration to stay paused after entering window, got %s", cur.State)
	}
	if calls.Load() != 0 {
		t.Fatalf("expected 0 dispatches while paused, got %d", calls.Load())
	}

	// Explicit Resume now dispatches and completes.
	if _, err := r.eng.Resume(context.Background(), person, IterationInput{Iteration: it.ID}); err != nil {
		t.Fatal(err)
	}
	r.waitState(it.ID, store.StateCompleted, 10*time.Second)
	if calls.Load() != 1 {
		t.Fatalf("expected 1 dispatch after explicit resume, got %d", calls.Load())
	}
}

func TestLimitsDailyTokenLimitDedupUnknownAndCrossDayReset(t *testing.T) {
	sh := mustLoc(t, "Asia/Shanghai")
	r, clk := newClockRig(t, time.Date(2026, 6, 1, 10, 0, 0, 0, sh))

	var calls atomic.Int32
	r.gw.usage = func(topic, agent string, seq int) *sdk.TopicTurnUsage {
		n := calls.Load()
		switch n {
		case 1:
			// Turn 1: unknown usage (nil) — must be tracked as unknown, not 0
			return nil
		case 2:
			// Turn 2: 1200 tokens >= 1000 daily limit
			return &sdk.TopicTurnUsage{Tokens: &sdk.TopicTurnTokenCount{Total: 1200, Input: 800, Output: 400}}
		default:
			return &sdk.TopicTurnUsage{Tokens: &sdk.TopicTurnTokenCount{Total: 300}}
		}
	}
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		calls.Add(1)
		return committer(topic, cwd, prompt)
	}

	it := r.begin(func(c *store.Config) {
		c.Concurrency = 1
		c.Limits = &store.Limits{
			Timezone:        "Asia/Shanghai",
			DailyTokenLimit: 1000,
		}
	}, TaskInput{Title: "tok-1"}, TaskInput{Title: "tok-2"}, TaskInput{Title: "tok-3"})

	wantMidnight := time.Date(2026, 6, 2, 0, 0, 0, 0, sh).UnixMilli()
	waitFor(t, func() bool {
		cur, err := r.st.Iteration(context.Background(), it.ID)
		return err == nil && cur.State == store.StateRunning && cur.StateReason.Set() &&
			cur.StateReason.Code == "limit_daily_tokens" && cur.WakeAt == wantMidnight
	})
	if calls.Load() != 2 {
		t.Fatalf("expected 2 calls before hitting daily token limit, got %d", calls.Load())
	}

	// Verify duplicate TurnEnded event does NOT double-count tokens.
	cur, _ := r.st.Iteration(context.Background(), it.ID)
	runs, _ := r.st.TaskRuns(context.Background(), it.ID, "t2")
	for _, run := range runs {
		if run.Result.Last != nil {
			_ = r.eng.TurnEnded(context.Background(), "dup-evt-1", sdk.TopicTurnRecord{
				TopicID: run.TopicID,
				TurnID:  run.Result.Last.TurnID,
				TurnSeq: run.Result.Last.TurnSeq,
				Status:  sdk.TopicTurnStatusDone,
				EndedAt: run.Result.Last.EndedAt,
				Usage:   &sdk.TopicTurnUsage{Tokens: &sdk.TopicTurnTokenCount{Total: 1200}},
			})
		}
	}
	board, err := r.eng.Board(context.Background(), cur)
	if err != nil {
		t.Fatal(err)
	}
	if board.Iteration.Limits == nil {
		t.Fatal("expected Limits status on board")
	}
	if board.Iteration.Limits.TodayTokens != 1200 {
		t.Fatalf("expected TodayTokens=1200 (deduplicated), got %d", board.Iteration.Limits.TodayTokens)
	}
	if board.Iteration.Limits.UnknownTurns != 1 {
		t.Fatalf("expected UnknownTurns=1, got %d", board.Iteration.Limits.UnknownTurns)
	}

	// Advance clock across local midnight to 2026-06-02 00:05 CST: resets and completes t3.
	clk.Set(time.Date(2026, 6, 2, 0, 5, 0, 0, sh))
	r.eng.Wake(it.ID)
	r.waitState(it.ID, store.StateCompleted, 10*time.Second)
	if calls.Load() != 3 {
		t.Fatalf("expected 3 total calls after next-day reset, got %d", calls.Load())
	}
}

func TestLimitsDeadlineDrainsInFlightReviewAndLands(t *testing.T) {
	sh := mustLoc(t, "Asia/Shanghai")
	start := time.Date(2026, 6, 1, 10, 0, 0, 0, sh)
	deadline := start.Add(1 * time.Hour)
	r, clk := newClockRig(t, start)

	hold := make(chan struct{})
	r.gw.holdTurn = hold
	var workCalls, reviewCalls atomic.Int32
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		ag := r.gw.agentOf(topic)
		if ag == "rev" {
			reviewCalls.Add(1)
			// Verdict pass via engine API
			runs, _ := r.st.RunsByTopic(context.Background(), topic)
			run := runs[len(runs)-1]
			_, err := r.eng.Verify(context.Background(), Actor{Kind: ActorAgent, ID: topic, Agent: "rev"}, VerifyInput{
				Iteration: run.IID, Task: run.Task, Rev: run.Input.OutputRev, Decision: "pass", Basis: "looks good",
			})
			return "verified pass", err
		}
		workCalls.Add(1)
		mustWrite(t, filepath.Join(cwd, "in-flight.txt"), "finished\n")
		gitOut(t, cwd, "add", "in-flight.txt")
		gitOut(t, cwd, "-c", "user.name=agent", "-c", "user.email=agent@local", "commit", "-qm", "in-flight work")
		return "done", nil
	}

	it := r.begin(func(c *store.Config) {
		c.Concurrency = 1
		c.Verification = "all"
		c.Reviewers = []store.Candidate{{Agent: "rev", Host: "local"}}
		c.Limits = &store.Limits{
			Timezone: "Asia/Shanghai",
			Deadline: deadline.UnixMilli(),
		}
	}, TaskInput{Title: "in-flight task"}, TaskInput{Title: "never started"})

	// Wait until t1 is actively working.
	waitFor(t, func() bool { return sends(r) == 1 })

	// Cross deadline while t1 is in-flight.
	clk.Set(deadline.Add(1 * time.Minute))
	r.eng.Wake(it.ID)
	waitFor(t, func() bool {
		cur, _ := r.st.Iteration(context.Background(), it.ID)
		return cur.State == store.StateDraining && cur.StateReason.Set() && cur.StateReason.Code == "limit_deadline"
	})

	// Release t1: it must finish work, be reviewed by rev, accepted, and landed; t2 must never start!
	close(hold)
	r.waitState(it.ID, store.StateCompleted, 10*time.Second)

	cur, _ := r.st.Iteration(context.Background(), it.ID)
	if !cur.StateReason.Set() || cur.StateReason.Code != "limit_deadline" {
		t.Fatalf("expected completed iteration to record limit_deadline, got %+v", cur.StateReason)
	}
	if workCalls.Load() != 1 {
		t.Fatalf("expected only 1 work call (t2 must not start), got %d", workCalls.Load())
	}
	if reviewCalls.Load() != 1 {
		t.Fatalf("expected in-flight t1 to still be reviewed, got %d review calls", reviewCalls.Load())
	}
	t1, _ := r.st.Task(context.Background(), it.ID, "t1")
	t2, _ := r.st.Task(context.Background(), it.ID, "t2")
	if t1.Phase != store.PhaseDone || t2.Phase != store.PhaseWork {
		t.Fatalf("expected t1=done, t2=work; got t1=%s, t2=%s", t1.Phase, t2.Phase)
	}
	if _, err := os.Stat(filepath.Join(r.root, "in-flight.txt")); err != nil {
		t.Fatalf("expected in-flight.txt to be landed on target branch: %v", err)
	}
}

func TestLimitsMaxTasksStopsDispatchAndRecordsReason(t *testing.T) {
	r := newRig(t)
	var calls atomic.Int32
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		calls.Add(1)
		return committer(topic, cwd, prompt)
	}
	it := r.begin(func(c *store.Config) {
		c.Concurrency = 2
		c.Limits = &store.Limits{MaxTasks: 1}
	}, TaskInput{Title: "max-1"}, TaskInput{Title: "max-2"}, TaskInput{Title: "max-3"})
	r.waitState(it.ID, store.StateCompleted, 10*time.Second)

	cur, _ := r.st.Iteration(context.Background(), it.ID)
	if !cur.StateReason.Set() || cur.StateReason.Code != "limit_max_tasks" {
		t.Fatalf("expected limit_max_tasks reason, got %+v", cur.StateReason)
	}
	if calls.Load() != 1 {
		t.Fatalf("expected exactly 1 task dispatched with maxTasks=1, got %d", calls.Load())
	}
	t1, _ := r.st.Task(context.Background(), it.ID, "t1")
	t2, _ := r.st.Task(context.Background(), it.ID, "t2")
	if t1.Phase != store.PhaseDone || t2.Phase != store.PhaseWork {
		t.Fatalf("expected t1=done, t2=work; got t1=%s t2=%s", t1.Phase, t2.Phase)
	}
}

func TestLimitsQuotaReserveFailoverWaitAndUnknown(t *testing.T) {
	// 1) Failover when primary is below reserve (15% < 20%) and backup is 60%.
	r := newRig(t)
	resetAt := time.Now().Add(time.Hour).UnixMilli()
	r.gw.setHealth(
		sdk.AgentHealthRecord{
			AgentID: "fake", Availability: sdk.AgentAvailabilityAvailable, QuotaStatus: sdk.AgentQuotaStatusKnown,
			Quota: []sdk.AgentQuotaPool{{ID: "default", Remaining: 0.15, ResetsAt: &resetAt}},
		},
		sdk.AgentHealthRecord{
			AgentID: "other", Availability: sdk.AgentAvailabilityAvailable, QuotaStatus: sdk.AgentQuotaStatusKnown,
			Quota: []sdk.AgentQuotaPool{{ID: "default", Remaining: 0.60}},
		},
	)
	var usedAgent string
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		usedAgent = r.gw.agentOf(topic)
		return committer(topic, cwd, prompt)
	}
	it := r.begin(func(c *store.Config) {
		twoWorkers(c)
		c.Limits = &store.Limits{QuotaReservePct: 20}
	}, TaskInput{Title: "reserve failover"})
	r.waitState(it.ID, store.StateCompleted, 10*time.Second)
	if usedAgent != "other" {
		t.Fatalf("expected failover to other when fake is at 15%% < 20%%, got %s", usedAgent)
	}

	// 2) Single worker below reserve -> waits with quota_reserve, recovers when quota rises.
	r2 := newRig(t)
	r2.gw.setHealth(sdk.AgentHealthRecord{
		AgentID: "fake", Availability: sdk.AgentAvailabilityAvailable, QuotaStatus: sdk.AgentQuotaStatusKnown,
		Quota: []sdk.AgentQuotaPool{{ID: "default", Remaining: 0.10, ResetsAt: &resetAt}},
	})
	it2 := r2.begin(func(c *store.Config) {
		c.Limits = &store.Limits{QuotaReservePct: 20}
	}, TaskInput{Title: "reserve wait"})
	waitFor(t, func() bool {
		t1, err := r2.st.Task(context.Background(), it2.ID, "t1")
		return err == nil && t1.WaitReason == WaitQuota && t1.WaitDetail.Set() && t1.WaitDetail.Code == "quota_reserve" && t1.WakeAt == resetAt
	})
	cur2, _ := r2.st.Iteration(context.Background(), it2.ID)
	b2, _ := r2.eng.Board(context.Background(), cur2)
	if b2.Iteration.Limits == nil || b2.Iteration.Limits.BlockedBy != LimitBlockedQuotaReserve || b2.Iteration.Limits.QuotaStatus != "below_reserve" {
		t.Fatalf("expected board Limits blockedBy=quota_reserve, got %+v", b2.Iteration.Limits)
	}
	// Quota recovers to 50% -> AgentChanged triggers resume and completion.
	r2.gw.setHealth(sdk.AgentHealthRecord{
		AgentID: "fake", Availability: sdk.AgentAvailabilityAvailable, QuotaStatus: sdk.AgentQuotaStatusKnown,
		Quota: []sdk.AgentQuotaPool{{ID: "default", Remaining: 0.50}},
	})
	r2.eng.AgentHealthChanged(context.Background(), "fake")
	r2.waitState(it2.ID, store.StateCompleted, 10*time.Second)

	// 3) Unknown quota from gateway -> explicitly marked unknown, does not guess.
	r3 := newRig(t)
	r3.gw.setHealth(sdk.AgentHealthRecord{
		AgentID: "fake", Availability: sdk.AgentAvailabilityAvailable, QuotaStatus: sdk.AgentQuotaStatusUnknown,
	})
	it3 := r3.begin(func(c *store.Config) {
		c.Limits = &store.Limits{QuotaReservePct: 20}
	}, TaskInput{Title: "unknown quota"})
	r3.waitState(it3.ID, store.StateCompleted, 10*time.Second)
	cur3, _ := r3.st.Iteration(context.Background(), it3.ID)
	sv, err := r3.eng.Settings(context.Background(), person, IterationInput{Iteration: cur3.ID})
	if err != nil {
		t.Fatal(err)
	}
	if sv.LimitsStatus == nil || sv.LimitsStatus.QuotaStatus != "unknown" {
		t.Fatalf("expected unknown quotaStatus when gateway cannot report quota, got %+v", sv.LimitsStatus)
	}
}

func TestLimitsCombinedWindowAndDailyTokens(t *testing.T) {
	sh := mustLoc(t, "Asia/Shanghai")
	// 15:00 CST, window is 23:00-07:00 (nextOpen = today 23:00), daily tokens already hit (nextMidnight = tomorrow 00:00).
	// Combined resumeAt must be tomorrow 00:00 (which is inside 23:00-07:00).
	now := time.Date(2026, 6, 1, 15, 0, 0, 0, sh)
	it := store.Iteration{
		ID:    "i-comb",
		State: store.StateRunning,
		Config: store.Config{
			Limits: &store.Limits{
				Timezone:        "Asia/Shanghai",
				Window:          &store.TimeWindow{Start: "23:00", End: "07:00"},
				DailyTokenLimit: 1000,
			},
		},
	}
	ev := evaluateLimits(now, it, nil, store.UsageSummary{KnownTokens: 1500, KnownTurns: 2, TotalTurns: 2})
	want := time.Date(2026, 6, 2, 0, 0, 0, 0, sh).UnixMilli()
	if !ev.TempWait || ev.WakeAt != want {
		t.Fatalf("expected combined WakeAt=%v, got %v (ev=%+v)", time.UnixMilli(want).In(sh), time.UnixMilli(ev.WakeAt).In(sh), ev)
	}

	// Now with same-day window 09:00-18:00: at 19:00 CST with tokens hit, nextMidnight is 00:00 (outside window),
	// so combined resumeAt must advance to tomorrow 09:00!
	it.Config.Limits.Window = &store.TimeWindow{Start: "09:00", End: "18:00"}
	ev2 := evaluateLimits(time.Date(2026, 6, 1, 19, 0, 0, 0, sh), it, nil, store.UsageSummary{KnownTokens: 1500, KnownTurns: 2, TotalTurns: 2})
	want2 := time.Date(2026, 6, 2, 9, 0, 0, 0, sh).UnixMilli()
	if !ev2.TempWait || ev2.WakeAt != want2 {
		t.Fatalf("expected combined WakeAt=%v, got %v", time.UnixMilli(want2).In(sh), time.UnixMilli(ev2.WakeAt).In(sh))
	}
}

func TestLimitsDrainingWaitsForManualAcceptance(t *testing.T) {
	start := time.Date(2026, 7, 1, 10, 0, 0, 0, time.UTC)
	deadline := start.Add(30 * time.Minute)
	r, clk := newClockRig(t, start)

	hold := make(chan struct{})
	r.gw.holdTurn = hold
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		mustWrite(t, filepath.Join(cwd, "accept-demo.txt"), "ready for accept\n")
		gitOut(t, cwd, "add", "accept-demo.txt")
		gitOut(t, cwd, "-c", "user.name=agent", "-c", "user.email=agent@local", "commit", "-qm", "work awaiting accept")
		return "done", nil
	}

	it := r.begin(func(c *store.Config) {
		c.Concurrency = 1
		c.Acceptance = "all"
		c.Verification = "none"
		c.Limits = &store.Limits{Deadline: deadline.UnixMilli(), Timezone: "UTC"}
	}, TaskInput{Title: "in-flight needs manual accept"}, TaskInput{Title: "should not start"})

	waitFor(t, func() bool { return sends(r) == 1 })

	// Hit deadline while t1 is in-flight, then release t1 so it enters PhaseAccept.
	clk.Set(deadline.Add(1 * time.Minute))
	r.eng.Wake(it.ID)
	waitFor(t, func() bool {
		cur, _ := r.st.Iteration(context.Background(), it.ID)
		return cur.State == store.StateDraining && cur.StateReason.Set() && cur.StateReason.Code == "limit_deadline"
	})
	close(hold)

	waitFor(t, func() bool {
		tk, err := r.st.Task(context.Background(), it.ID, "t1")
		return err == nil && tk.Phase == store.PhaseAccept
	})
	// Iteration MUST remain draining while t1 awaits manual acceptance (must not complete prematurely).
	time.Sleep(150 * time.Millisecond)
	cur, _ := r.st.Iteration(context.Background(), it.ID)
	if cur.State != store.StateDraining {
		t.Fatalf("expected iteration to stay draining while t1 awaits acceptance, got %s", cur.State)
	}

	// Accepting t1 lands it and then completes the draining iteration with limit_deadline.
	if _, err := r.eng.Accept(context.Background(), person, DecideInput{Iteration: it.ID, Task: "t1", OutputRev: 1}); err != nil {
		t.Fatalf("accept t1: %v", err)
	}
	r.waitState(it.ID, store.StateCompleted, 10*time.Second)
	cur, _ = r.st.Iteration(context.Background(), it.ID)
	if !cur.StateReason.Set() || cur.StateReason.Code != "limit_deadline" {
		t.Fatalf("expected limit_deadline on completion, got %+v", cur.StateReason)
	}
	tk1, _ := r.st.Task(context.Background(), it.ID, "t1")
	tk2, _ := r.st.Task(context.Background(), it.ID, "t2")
	if tk1.Phase != store.PhaseDone || tk2.Phase != store.PhaseWork {
		t.Fatalf("expected t1=done and t2 unstarted (work), got t1=%s t2=%s", tk1.Phase, tk2.Phase)
	}
}
