package limits

import (
	"context"
	"encoding/json"
	"sync"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/recovery"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

type fakeClock struct {
	mu  sync.Mutex
	now time.Time
}

func newFakeClock(t time.Time) *fakeClock {
	return &fakeClock{now: t.UTC()}
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeClock) Set(t time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = t.UTC()
}

func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

type fakeHealthProvider struct {
	mu      sync.RWMutex
	records map[string]gatewayplugin.AgentHealthRecord
}

func newFakeHealthProvider() *fakeHealthProvider {
	return &fakeHealthProvider{records: make(map[string]gatewayplugin.AgentHealthRecord)}
}

func (h *fakeHealthProvider) Set(rec gatewayplugin.AgentHealthRecord) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.records[rec.AgentID] = rec
}

func (h *fakeHealthProvider) GetAgentsHealth(_ context.Context, agentIDs []string) ([]gatewayplugin.AgentHealthRecord, error) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	var out []gatewayplugin.AgentHealthRecord
	if len(agentIDs) == 0 {
		for _, r := range h.records {
			out = append(out, r)
		}
		return out, nil
	}
	for _, id := range agentIDs {
		if r, ok := h.records[id]; ok {
			out = append(out, r)
		}
	}
	return out, nil
}

type scheduledTrigger struct {
	Key     string
	At      time.Time
	Payload map[string]any
}

type fakeTriggerScheduler struct {
	mu        sync.Mutex
	scheduled []scheduledTrigger
	cancelled []string
}

func (t *fakeTriggerScheduler) ScheduleResume(_ context.Context, key string, at time.Time, payload map[string]any) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.scheduled = append(t.scheduled, scheduledTrigger{Key: key, At: at, Payload: payload})
	return nil
}

func (t *fakeTriggerScheduler) CancelResume(_ context.Context, key string) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.cancelled = append(t.cancelled, key)
	return nil
}

func (t *fakeTriggerScheduler) lastScheduled() (scheduledTrigger, bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if len(t.scheduled) == 0 {
		return scheduledTrigger{}, false
	}
	return t.scheduled[len(t.scheduled)-1], true
}

type fakeStarter struct {
	mu      sync.Mutex
	store   *store.Store
	started []execution.StartAttemptRequest
	nextNo  map[string]int
}

func newFakeStarter(st *store.Store) *fakeStarter {
	return &fakeStarter{
		store:  st,
		nextNo: make(map[string]int),
	}
}

func (s *fakeStarter) StartAttempt(ctx context.Context, req execution.StartAttemptRequest) (*execution.StartAttemptResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.started = append(s.started, req)
	key := req.IterationID + "/" + req.TaskID
	s.nextNo[key]++
	attemptNo := s.nextNo[key]
	topicID := "topic:" + req.IterationID + ":" + req.TaskID + ":" + req.AgentID
	att, _, err := s.store.CreateAttempt(ctx, domain.TaskAttempt{
		IterationID: req.IterationID,
		TaskID:      req.TaskID,
		AttemptNo:   attemptNo,
		Role:        domain.RoleWorker,
		AgentID:     req.AgentID,
		Status:      domain.AttemptRunning,
		OperationID: req.OperationID,
	}, "ev-att-"+req.OperationID, "test")
	if err != nil {
		return nil, err
	}
	return &execution.StartAttemptResult{
		Session: store.AttemptSession{
			IterationID: req.IterationID,
			TaskID:      req.TaskID,
			AttemptNo:   att.AttemptNo,
			TopicID:     topicID,
			AgentID:     req.AgentID,
			State:       store.SessionStateRunning,
		},
	}, nil
}

func setupTestEnv(t *testing.T, start time.Time) (string, *store.Store, *fakeClock, *scheduler.Manager, *Manager, *fakeHealthProvider, *fakeTriggerScheduler, *fakeStarter) {
	t.Helper()
	dir := t.TempDir()
	clk := newFakeClock(start)
	st, err := store.Open(context.Background(), dir, store.Options{Now: clk.Now})
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	starter := newFakeStarter(st)
	pr := planreview.NewManager(st)
	schedMgr := scheduler.NewManager(scheduler.Dependencies{
		Store:      st,
		PlanReview: pr,
		Starter:    starter,
	})
	health := newFakeHealthProvider()
	triggers := &fakeTriggerScheduler{}
	limMgr := NewManager(Dependencies{
		Store:    st,
		Health:   health,
		Triggers: triggers,
		Waker:    schedMgr,
		Now:      clk.Now,
	})
	schedMgr.RegisterGate(limMgr.DispatchGate())
	return dir, st, clk, schedMgr, limMgr, health, triggers, starter
}

func seedRunningIteration(t *testing.T, ctx context.Context, st *store.Store, iterID string, maxConc int, workers []string, taskIDs []string) {
	t.Helper()
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:               iterID,
		Title:            "Test " + iterID,
		Status:           domain.IterationRunning,
		MaxConcurrency:   maxConc,
		VerificationMode: domain.VerifyNone,
	}, "ev-create-"+iterID, "test"); err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}
	cands := make([]domain.RoleCandidate, 0, len(workers))
	for i, w := range workers {
		cands = append(cands, domain.RoleCandidate{
			Role:    domain.RoleWorker,
			Ordinal: i + 1,
			AgentID: w,
		})
	}
	if err := st.SaveRoleCandidates(ctx, iterID, cands); err != nil {
		t.Fatalf("SaveRoleCandidates: %v", err)
	}
	if _, err := st.SaveDispatchConfig(ctx, store.DispatchConfig{
		IterationID: iterID,
		Cwd:         "/tmp/work",
		GrantID:     "grant-1",
	}); err != nil {
		t.Fatalf("SaveDispatchConfig: %v", err)
	}
	for _, tid := range taskIDs {
		if _, _, err := st.CreateTask(ctx, domain.Task{
			IterationID: iterID,
			ID:          tid,
			Title:       "Task " + tid,
			Source:      domain.SourceManual,
			Kind:        domain.TaskKindComplete,
		}, "ev-task:"+iterID+":"+tid, "human:tester"); err != nil {
			t.Fatalf("CreateTask %s: %v", tid, err)
		}
	}
	pr := planreview.NewManager(st)
	if _, err := pr.SetPolicy(ctx, iterID, store.PlanReviewAuto, "human:tester", "ev-pol-"+iterID); err != nil {
		t.Fatalf("SetPolicy: %v", err)
	}
	prop, err := pr.ProposeVersion(ctx, planreview.ProposeInput{
		IterationID: iterID,
		CreatedBy:   "human:tester",
	})
	if err != nil {
		t.Fatalf("ProposeVersion: %v", err)
	}
	if prop.Version.Status == store.PlanVersionPendingApproval {
		if _, err := pr.ApproveVersion(ctx, planreview.DecideInput{
			IterationID: iterID,
			VersionNo:   prop.Version.VersionNo,
			HumanActor:  "human:tester",
		}); err != nil {
			t.Fatalf("ApproveVersion: %v", err)
		}
	}
}

func TestTimeWindowsOvernightAndDST(t *testing.T) {
	nyLoc, err := time.LoadLocation("America/New_York")
	if err != nil {
		t.Fatalf("LoadLocation NY: %v", err)
	}

	// 1. Overnight window crossing midnight on Friday (5) only: 22:00 -> 06:00.
	overnight := []TimeWindow{{DaysOfWeek: []int{int(time.Friday)}, Start: "22:00", End: "06:00"}}
	fri2159 := time.Date(2026, 3, 6, 21, 59, 0, 0, nyLoc)
	fri2200 := time.Date(2026, 3, 6, 22, 0, 0, 0, nyLoc)
	sat0230 := time.Date(2026, 3, 7, 2, 30, 0, 0, nyLoc)
	sat0600 := time.Date(2026, 3, 7, 6, 0, 0, 0, nyLoc)
	sat2300 := time.Date(2026, 3, 7, 23, 0, 0, 0, nyLoc)

	if InWindows(fri2159, overnight, nyLoc) {
		t.Fatalf("expected Fri 21:59 outside overnight window")
	}
	if !InWindows(fri2200, overnight, nyLoc) {
		t.Fatalf("expected Fri 22:00 inside overnight window")
	}
	if !InWindows(sat0230, overnight, nyLoc) {
		t.Fatalf("expected Sat 02:30 inside Fri overnight window")
	}
	if InWindows(sat0600, overnight, nyLoc) {
		t.Fatalf("expected Sat 06:00 outside overnight window")
	}
	if InWindows(sat2300, overnight, nyLoc) {
		t.Fatalf("expected Sat 23:00 outside Fri-only overnight window")
	}
	nextOpen, ok := NextWindowOpen(fri2159, overnight, nyLoc)
	if !ok || !nextOpen.Equal(fri2200) {
		t.Fatalf("NextWindowOpen(Fri 21:59) = %v (%v), want %v", nextOpen, ok, fri2200)
	}

	// 2. DST Spring Forward: 2026-03-08 in America/New_York jumps 01:59:59 EST -> 03:00:00 EDT.
	springGapWin := []TimeWindow{{Start: "02:30", End: "04:00"}}
	beforeGap := time.Date(2026, 3, 8, 1, 45, 0, 0, nyLoc) // EST (UTC-5)
	if InWindows(beforeGap, springGapWin, nyLoc) {
		t.Fatalf("expected 01:45 EST outside 02:30-04:00")
	}
	nextSpring, ok := NextWindowOpen(beforeGap, springGapWin, nyLoc)
	wantSpring := time.Date(2026, 3, 8, 3, 0, 0, 0, nyLoc) // 03:00 EDT (first real minute >= 02:30)
	if !ok || !nextSpring.Equal(wantSpring) {
		t.Fatalf("NextWindowOpen across spring-forward gap = %v (%v), want %v", nextSpring, ok, wantSpring)
	}
	// Verify NextLocalMidnight across 23-hour spring-forward day.
	midSpring := NextLocalMidnight(beforeGap, nyLoc)
	wantMidSpring := time.Date(2026, 3, 9, 0, 0, 0, 0, nyLoc)
	if !midSpring.Equal(wantMidSpring) {
		t.Fatalf("NextLocalMidnight(spring) = %v, want %v", midSpring, wantMidSpring)
	}

	// 3. DST Fall Back: 2026-11-01 in America/New_York repeats 01:00..01:59 (EDT then EST).
	fallWin := []TimeWindow{{Start: "01:30", End: "03:00"}}
	// 06:15 UTC = 01:15 EST (the second 01:15 after fall back!).
	second0115 := time.Date(2026, 11, 1, 6, 15, 0, 0, time.UTC).In(nyLoc)
	if InWindows(second0115, fallWin, nyLoc) {
		t.Fatalf("expected second 01:15 EST outside 01:30-03:00")
	}
	nextFall, ok := NextWindowOpen(second0115, fallWin, nyLoc)
	wantFall := time.Date(2026, 11, 1, 6, 30, 0, 0, time.UTC).In(nyLoc) // 01:30 EST
	if !ok || !nextFall.Equal(wantFall) {
		t.Fatalf("NextWindowOpen across fall-back repeated hour = %v (%v), want %v", nextFall, ok, wantFall)
	}
}

func TestConfigValidationRejectsBadInputs(t *testing.T) {
	ctx := context.Background()
	_, st, _, _, limMgr, _, _, _ := setupTestEnv(t, time.Date(2026, 12, 28, 10, 0, 0, 0, time.UTC))
	seedRunningIteration(t, ctx, st, "iter-bad", 1, []string{"w1"}, []string{"t1"})

	cases := []struct {
		name string
		cfg  Config
	}{
		{"invalid tz", Config{IterationID: "iter-bad", Timezone: "Mars/Olympus"}},
		{"equal start end", Config{IterationID: "iter-bad", Windows: []TimeWindow{{Start: "09:00", End: "09:00"}}}},
		{"bad day", Config{IterationID: "iter-bad", Windows: []TimeWindow{{DaysOfWeek: []int{7}, Start: "09:00", End: "10:00"}}}},
		{"negative max tasks", Config{IterationID: "iter-bad", MaxTasks: -1}},
		{"quota > 1", Config{IterationID: "iter-bad", MinQuotaRemaining: 1.2}},
		{"agent quota < 0", Config{IterationID: "iter-bad", AgentMinQuotaRemaining: map[string]float64{"w1": -0.1}}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := limMgr.SetConfig(ctx, tc.cfg); err == nil {
				t.Fatalf("expected validation error for %s, got nil", tc.name)
			}
		})
	}
}

func TestWindowDrainAndAutoResume(t *testing.T) {
	ctx := context.Background()
	shLoc, _ := time.LoadLocation("Asia/Shanghai")
	// Start at 2026-12-28 22:30 Asia/Shanghai (inside overnight window 22:00-06:00).
	start := time.Date(2026, 12, 28, 22, 30, 0, 0, shLoc)
	_, st, clk, schedMgr, limMgr, _, triggers, starter := setupTestEnv(t, start)
	seedRunningIteration(t, ctx, st, "iter-win", 1, []string{"w1"}, []string{"t1", "t2"})

	if _, err := limMgr.SetConfig(ctx, Config{
		IterationID: "iter-win",
		Timezone:    "Asia/Shanghai",
		Windows:     []TimeWindow{{Start: "22:00", End: "06:00"}},
	}); err != nil {
		t.Fatalf("SetConfig: %v", err)
	}

	// Inside window -> t1 dispatches.
	res1, err := schedMgr.Wake(ctx, scheduler.WakeRequest{IterationID: "iter-win", Reason: "initial"})
	if err != nil || len(res1.Dispatched) != 1 || res1.Dispatched[0].Claim.TaskID != "t1" {
		t.Fatalf("expected t1 dispatched, got res=%+v err=%v", res1, err)
	}

	// Clock moves past 06:00 next morning -> t1 finishes naturally, t2 MUST NOT dispatch.
	clk.Set(time.Date(2026, 12, 29, 6, 5, 0, 0, shLoc))
	drainRes, err := schedMgr.HandleAttemptFinished(ctx, execution.AttemptFinishedEvent{
		IterationID: "iter-win",
		TaskID:      "t1",
		AttemptNo:   1,
		State:       store.SessionStateSucceeded,
	})
	if err != nil {
		t.Fatalf("HandleAttemptFinished: %v", err)
	}
	if len(drainRes.Dispatched) != 0 {
		t.Fatalf("expected 0 dispatched outside window, got %d", len(drainRes.Dispatched))
	}
	if len(drainRes.Blocked) == 0 || drainRes.Blocked[0].Code != CodeOutsideTimeWindow {
		t.Fatalf("expected outside_time_window block, got %+v", drainRes.Blocked)
	}

	// Verify resume trigger armed for 2026-12-29 22:00 Asia/Shanghai.
	trig, ok := triggers.lastScheduled()
	wantResume := time.Date(2026, 12, 29, 22, 0, 0, 0, shLoc)
	if !ok || trig.Key != ResumeTriggerPrefix+"iter-win" || !trig.At.Equal(wantResume) {
		t.Fatalf("resume trigger = %+v (ok=%v), want key=%s at=%v", trig, ok, ResumeTriggerPrefix+"iter-win", wantResume)
	}

	// Window re-opens at 22:00 -> trigger fires -> t2 auto-dispatches without human click.
	clk.Set(wantResume)
	handled, err := limMgr.HandleTriggerFired(ctx, gatewayplugin.TriggerFiredEventData{
		Key: trig.Key,
	})
	if err != nil || !handled {
		t.Fatalf("HandleTriggerFired: handled=%v err=%v", handled, err)
	}
	if len(starter.started) != 2 || starter.started[1].TaskID != "t2" {
		t.Fatalf("expected t2 auto-dispatched on window open, started=%+v", starter.started)
	}
}

func TestDeadlineMaxTasksAndRestartPersistence(t *testing.T) {
	ctx := context.Background()
	start := time.Date(2026, 12, 28, 10, 0, 0, 0, time.UTC)
	dir, st, clk, schedMgr, limMgr, _, _, _ := setupTestEnv(t, start)
	seedRunningIteration(t, ctx, st, "iter-cap", 2, []string{"w1"}, []string{"t1", "t2", "t3"})

	deadline := start.Add(2 * time.Hour).UnixMilli()
	if _, err := limMgr.SetConfig(ctx, Config{
		IterationID: "iter-cap",
		Timezone:    "UTC",
		MaxTasks:    2,
		DeadlineAt:  deadline,
	}); err != nil {
		t.Fatalf("SetConfig: %v", err)
	}

	// Dispatch fills 2 slots (t1, t2) — hitting MaxTasks=2.
	res, err := schedMgr.Wake(ctx, scheduler.WakeRequest{IterationID: "iter-cap", Reason: "initial"})
	if err != nil || len(res.Dispatched) != 2 {
		t.Fatalf("expected 2 dispatched, got %+v err=%v", res, err)
	}

	// t1 finishes -> still 2 used tasks (t1 pending_accept + t2 running) -> t3 MUST NOT dispatch.
	res2, err := schedMgr.HandleAttemptFinished(ctx, execution.AttemptFinishedEvent{
		IterationID: "iter-cap",
		TaskID:      "t1",
		AttemptNo:   1,
		State:       store.SessionStateSucceeded,
	})
	if err != nil || len(res2.Dispatched) != 0 {
		t.Fatalf("expected 0 dispatched after hitting max_tasks, got %+v err=%v", res2, err)
	}
	if len(res2.Blocked) == 0 || res2.Blocked[0].Code != CodeTaskLimitReached {
		t.Fatalf("expected task_limit_reached, got %+v", res2.Blocked)
	}

	// Simulate restart: reopen SQLite store on same dir and verify task limit still enforced.
	st2, err := store.Open(ctx, dir, store.Options{Now: clk.Now})
	if err != nil {
		t.Fatalf("reopen store: %v", err)
	}
	defer st2.Close()

	sched2 := scheduler.NewManager(scheduler.Dependencies{
		Store:      st2,
		PlanReview: planreview.NewManager(st2),
		Starter:    newFakeStarter(st2),
	})
	lim2 := NewManager(Dependencies{Store: st2, Waker: sched2, Now: clk.Now})
	sched2.RegisterGate(lim2.DispatchGate())

	resAfterRestart, err := sched2.Wake(ctx, scheduler.WakeRequest{IterationID: "iter-cap", Reason: "restart"})
	if err != nil || len(resAfterRestart.Dispatched) != 0 || len(resAfterRestart.Blocked) == 0 || resAfterRestart.Blocked[0].Code != CodeTaskLimitReached {
		t.Fatalf("expected task_limit_reached after restart, got %+v err=%v", resAfterRestart, err)
	}

	// Advance past deadline -> deadline_reached takes precedence.
	clk.Advance(3 * time.Hour)
	status, err := lim2.Status(ctx, "iter-cap")
	if err != nil {
		t.Fatalf("Status: %v", err)
	}
	if status.Allowed || status.BlockCode != CodeDeadlineReached || status.NextRunnableAt != 0 {
		t.Fatalf("expected deadline_reached with nextRunnableAt=0, got %+v", status)
	}
}

func TestDailyUsageAccountingIdempotencyUnknownAndReset(t *testing.T) {
	ctx := context.Background()
	shLoc, _ := time.LoadLocation("Asia/Shanghai")
	// 2026-12-28 23:00 Asia/Shanghai (= 15:00 UTC).
	start := time.Date(2026, 12, 28, 23, 0, 0, 0, shLoc)
	_, st, clk, schedMgr, limMgr, _, triggers, starter := setupTestEnv(t, start)
	seedRunningIteration(t, ctx, st, "iter-usage", 1, []string{"w1"}, []string{"t1", "t2"})

	if _, err := limMgr.SetConfig(ctx, Config{
		IterationID:            "iter-usage",
		Timezone:               "Asia/Shanghai",
		ManagerDailyTokenLimit: 500,
		WorkerDailyTokenLimit:  1000,
	}); err != nil {
		t.Fatalf("SetConfig: %v", err)
	}
	if err := limMgr.BindUsageTopic(ctx, "topic-mgr", "iter-usage", domain.UsageScopeManager); err != nil {
		t.Fatalf("BindUsageTopic: %v", err)
	}

	// 1. Unknown usage turn -> explicitly marked unknown, NOT 0 in usage_ledger.
	unkRes, err := limMgr.RecordTurnUsage(ctx, TurnUsageInput{
		IterationID: "iter-usage",
		Scope:       domain.UsageScopeWorker,
		TopicID:     "topic-w",
		TurnID:      "turn-unk",
		Usage:       nil,
	})
	if err != nil || unkRes.UsageStatus != UsageStatusUnknown || unkRes.Replayed {
		t.Fatalf("expected unknown usage result, got %+v err=%v", unkRes, err)
	}
	sumBefore, err := st.SumDailyUsage(ctx, "iter-usage", domain.UsageScopeWorker, "2026-12-28")
	if err != nil || sumBefore != 0 {
		t.Fatalf("expected 0 ledger tokens for unknown turn, got %d err=%v", sumBefore, err)
	}

	// 2. Worker (700) + Reviewer (400) = 1100 >= 1000. Replay same worker turn -> must NOT double-count!
	wTurn := TurnUsageInput{
		IterationID: "iter-usage",
		Scope:       domain.UsageScopeWorker,
		TopicID:     "topic-w",
		TurnID:      "turn-1",
		Usage: &gatewayplugin.TopicTurnUsage{
			Tokens: &gatewayplugin.TopicTurnTokenCount{Input: 500, Output: 200, Total: 700},
		},
	}
	r1, err := limMgr.RecordTurnUsage(ctx, wTurn)
	if err != nil || r1.Replayed || r1.TotalTokens != 700 {
		t.Fatalf("first worker record: %+v err=%v", r1, err)
	}
	r1Dup, err := limMgr.RecordTurnUsage(ctx, wTurn)
	if err != nil || !r1Dup.Replayed {
		t.Fatalf("duplicate worker record must replay: %+v err=%v", r1Dup, err)
	}

	// Reviewer turn: 400 tokens.
	if _, err := limMgr.RecordTurnUsage(ctx, TurnUsageInput{
		IterationID: "iter-usage",
		Scope:       domain.UsageScopeReviewer,
		TopicID:     "topic-r",
		TurnID:      "turn-r1",
		Usage: &gatewayplugin.TopicTurnUsage{
			Tokens: &gatewayplugin.TopicTurnTokenCount{Input: 300, Output: 100, Total: 400},
		},
	}); err != nil {
		t.Fatalf("reviewer record: %v", err)
	}

	// Manager turn via HandleTopicTurnEnded: 200 tokens (under 500 limit).
	handled, err := limMgr.HandleTopicTurnEnded(ctx, gatewayplugin.TopicTurnRecord{
		TopicID: "topic-mgr",
		TurnID:  "turn-m1",
		AgentID: "mgr",
		Usage: &gatewayplugin.TopicTurnUsage{
			Tokens: &gatewayplugin.TopicTurnTokenCount{Input: 150, Output: 50, Total: 200},
		},
	})
	if err != nil || !handled {
		t.Fatalf("HandleTopicTurnEnded manager: handled=%v err=%v", handled, err)
	}

	// Manager is STILL allowed (200 < 500), even though worker+reviewer (1100 >= 1000) is over budget!
	mgrDec, err := limMgr.CheckManagerBudget(ctx, "iter-usage")
	if err != nil || !mgrDec.Allowed || mgrDec.UsedTokens != 200 {
		t.Fatalf("expected manager allowed at 200/500, got %+v err=%v", mgrDec, err)
	}

	// Worker dispatch is blocked by daily_token_limit and arms trigger for 2026-12-29 00:00 Asia/Shanghai.
	wakeRes, err := schedMgr.Wake(ctx, scheduler.WakeRequest{IterationID: "iter-usage", Reason: "over-budget"})
	if err != nil || len(wakeRes.Dispatched) != 0 || len(wakeRes.Blocked) == 0 || wakeRes.Blocked[0].Code != CodeDailyTokenLimit {
		t.Fatalf("expected daily_token_limit block, got %+v err=%v", wakeRes, err)
	}

	stSnap, err := limMgr.Status(ctx, "iter-usage")
	if err != nil {
		t.Fatalf("Status: %v", err)
	}
	if !stSnap.Usage.HasUnknownUsage || stSnap.Usage.UnknownUsageWarning == "" {
		t.Fatalf("expected unknown usage warning, got %+v", stSnap.Usage)
	}
	if stSnap.Usage.Worker.KnownTokens != 700 || stSnap.Usage.Reviewer.KnownTokens != 400 || stSnap.Usage.Manager.KnownTokens != 200 {
		t.Fatalf("expected separate scope totals (700/400/200), got %+v", stSnap.Usage)
	}

	// Manager hits its own 500 limit independently.
	if _, err := limMgr.RecordTurnUsage(ctx, TurnUsageInput{
		IterationID: "iter-usage",
		Scope:       domain.UsageScopeManager,
		TopicID:     "topic-mgr",
		TurnID:      "turn-m2",
		Usage: &gatewayplugin.TopicTurnUsage{
			Tokens: &gatewayplugin.TopicTurnTokenCount{Input: 200, Output: 100, Total: 300},
		},
	}); err != nil {
		t.Fatalf("manager record 2: %v", err)
	}
	mgrDec2, err := limMgr.CheckManagerBudget(ctx, "iter-usage")
	if err != nil || mgrDec2.Allowed || mgrDec2.Code != CodeManagerTokenLimit {
		t.Fatalf("expected manager blocked at 500/500, got %+v err=%v", mgrDec2, err)
	}

	// Cross local midnight in Asia/Shanghai (1 hour later -> 2026-12-29 00:00 +08:00) -> auto-resumes!
	trig, ok := triggers.lastScheduled()
	wantMidnight := time.Date(2026, 12, 29, 0, 0, 0, 0, shLoc)
	if !ok || !trig.At.Equal(wantMidnight) {
		t.Fatalf("expected next-day trigger at %v, got %+v (ok=%v)", wantMidnight, trig, ok)
	}
	clk.Set(wantMidnight)
	if _, err := limMgr.HandleTriggerFired(ctx, gatewayplugin.TriggerFiredEventData{Key: trig.Key}); err != nil {
		t.Fatalf("HandleTriggerFired next day: %v", err)
	}
	if len(starter.started) != 1 || starter.started[0].TaskID != "t1" {
		t.Fatalf("expected t1 dispatched on new day cycle, started=%+v", starter.started)
	}
}

func TestPerAgentQuotaProtectionFallbackAndUnknown(t *testing.T) {
	ctx := context.Background()
	start := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	_, st, clk, schedMgr, limMgr, health, _, starter := setupTestEnv(t, start)
	seedRunningIteration(t, ctx, st, "iter-quota", 1, []string{"agent-a", "agent-b", "agent-c"}, []string{"t1", "t2"})

	if _, err := limMgr.SetConfig(ctx, Config{
		IterationID:       "iter-quota",
		Timezone:          "UTC",
		MinQuotaRemaining: 0.20,
	}); err != nil {
		t.Fatalf("SetConfig: %v", err)
	}

	resetAt := start.Add(30 * time.Minute).UnixMilli()
	// agent-a is below 20% (12% remaining); agent-b has UNKNOWN quota (must NOT be treated as 0!); agent-c is 80%.
	health.Set(gatewayplugin.AgentHealthRecord{
		AgentID:      "agent-a",
		Availability: gatewayplugin.AgentAvailabilityAvailable,
		QuotaStatus:  gatewayplugin.AgentQuotaStatusKnown,
		Quota:        []gatewayplugin.AgentQuotaPool{{ID: "p1", Remaining: 0.12, ResetsAt: &resetAt}},
	})
	health.Set(gatewayplugin.AgentHealthRecord{
		AgentID:      "agent-b",
		Availability: gatewayplugin.AgentAvailabilityAvailable,
		QuotaStatus:  gatewayplugin.AgentQuotaStatusUnknown,
	})
	health.Set(gatewayplugin.AgentHealthRecord{
		AgentID:      "agent-c",
		Availability: gatewayplugin.AgentAvailabilityAvailable,
		QuotaStatus:  gatewayplugin.AgentQuotaStatusKnown,
		Quota:        []gatewayplugin.AgentQuotaPool{{ID: "p1", Remaining: 0.80}},
	})

	// Status explicitly marks agent-b as "unknown" with MinRemaining=nil (not 0).
	stSnap, err := limMgr.Status(ctx, "iter-quota")
	if err != nil {
		t.Fatalf("Status: %v", err)
	}
	byID := map[string]AgentQuotaSnapshot{}
	for _, a := range stSnap.Agents {
		byID[a.AgentID] = a
	}
	if !byID["agent-a"].Protected || byID["agent-a"].QuotaStatus != gatewayplugin.AgentQuotaStatusKnown {
		t.Fatalf("expected agent-a protected, got %+v", byID["agent-a"])
	}
	if byID["agent-b"].QuotaStatus != gatewayplugin.AgentQuotaStatusUnknown || byID["agent-b"].MinRemaining != nil || byID["agent-b"].Protected {
		t.Fatalf("expected agent-b explicitly unknown (not 0, not protected), got %+v", byID["agent-b"])
	}

	// Wake skips agent-a (quota_below_threshold) and selects agent-b (next priority candidate).
	wakeRes, err := schedMgr.Wake(ctx, scheduler.WakeRequest{IterationID: "iter-quota", Reason: "quota-fallback"})
	if err != nil || len(wakeRes.Dispatched) != 1 {
		t.Fatalf("expected 1 dispatched, got %+v err=%v", wakeRes, err)
	}
	if wakeRes.Dispatched[0].Claim.AgentID != "agent-b" {
		t.Fatalf("expected fallback to agent-b, got %s", wakeRes.Dispatched[0].Claim.AgentID)
	}

	// Finish t1, then make agent-a recover via gateway.agents event after reset -> t2 gets agent-a!
	clk.Advance(35 * time.Minute)
	health.Set(gatewayplugin.AgentHealthRecord{
		AgentID:      "agent-a",
		Availability: gatewayplugin.AgentAvailabilityAvailable,
		QuotaStatus:  gatewayplugin.AgentQuotaStatusKnown,
		Quota:        []gatewayplugin.AgentQuotaPool{{ID: "p1", Remaining: 1.0}},
	})
	// Release t1 slot first without waking yet, then trigger via quota_changed event.
	if _, _, err := st.ReleaseDispatchClaim(ctx, wakeRes.Dispatched[0].Claim.ID, store.ClaimStateReleased, "done", "", domain.TaskAccepted, "", "ev-rel-t1", "test"); err != nil {
		t.Fatalf("ReleaseDispatchClaim: %v", err)
	}
	evData, _ := json.Marshal(gatewayplugin.AgentQuotaChangedEventData{
		AgentID: "agent-a",
		Agent: gatewayplugin.AgentHealthRecord{
			AgentID:      "agent-a",
			Availability: gatewayplugin.AgentAvailabilityAvailable,
			QuotaStatus:  gatewayplugin.AgentQuotaStatusKnown,
			Quota:        []gatewayplugin.AgentQuotaPool{{ID: "p1", Remaining: 1.0}},
		},
	})
	handled, err := limMgr.HandleAgentHealthEvent(ctx, gatewayplugin.PluginEvent{
		Source: gatewayplugin.EventSourceGatewayAgents,
		Type:   gatewayplugin.EventAgentQuotaChanged,
		Data:   evData,
	})
	if err != nil || !handled {
		t.Fatalf("HandleAgentHealthEvent: handled=%v err=%v", handled, err)
	}
	if len(starter.started) != 2 || starter.started[1].AgentID != "agent-a" {
		t.Fatalf("expected agent-a selected after quota recovery, started=%+v", starter.started)
	}
}

type fakeRecoveryHooks struct {
	mu       sync.Mutex
	recorded []recovery.HealthObservation
	ticked   []string
	approved []map[string]struct{}
}

func (f *fakeRecoveryHooks) RecordAgentHealth(_ context.Context, obs recovery.HealthObservation) (store.AgentHealthRecord, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.recorded = append(f.recorded, obs)
	return store.AgentHealthRecord{AgentID: obs.AgentID, Status: string(obs.Status)}, nil
}

func (f *fakeRecoveryHooks) TickRecovery(_ context.Context, iterationID string, approvedAgents map[string]struct{}) (*recovery.RecoveryTickResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.ticked = append(f.ticked, iterationID)
	cp := make(map[string]struct{}, len(approvedAgents))
	for k := range approvedAgents {
		cp[k] = struct{}{}
	}
	f.approved = append(f.approved, cp)
	return &recovery.RecoveryTickResult{}, nil
}

func TestMaxTasksEnforcedWithinSingleMultiSlotBatch(t *testing.T) {
	ctx := context.Background()
	start := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	_, st, _, schedMgr, limMgr, _, _, starter := setupTestEnv(t, start)
	// MaxConcurrency=3 > MaxTasks=2 with 4 ready tasks: a single Wake batch must dispatch at most 2.
	seedRunningIteration(t, ctx, st, "iter-batch-cap", 3, []string{"w1", "w2", "w3"}, []string{"t1", "t2", "t3", "t4"})

	if _, err := limMgr.SetConfig(ctx, Config{
		IterationID: "iter-batch-cap",
		Timezone:    "UTC",
		MaxTasks:    2,
	}); err != nil {
		t.Fatalf("SetConfig: %v", err)
	}

	res, err := schedMgr.Wake(ctx, scheduler.WakeRequest{IterationID: "iter-batch-cap", Reason: "multi-slot"})
	if err != nil {
		t.Fatalf("Wake: %v", err)
	}
	if len(res.Dispatched) != 2 || len(starter.started) != 2 {
		t.Fatalf("expected exactly 2 dispatched under MaxTasks=2 with MaxConcurrency=3, got dispatched=%d started=%d", len(res.Dispatched), len(starter.started))
	}
	if len(res.Blocked) == 0 || res.Blocked[0].Code != CodeTaskLimitReached {
		t.Fatalf("expected remaining tasks blocked with task_limit_reached, got %+v", res.Blocked)
	}
}

func TestHealthProbeHostOfflineAndEventImmediateRecovery(t *testing.T) {
	ctx := context.Background()
	start := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	_, st, clk, schedMgr, _, health, triggers, starter := setupTestEnv(t, start)
	recHooks := &fakeRecoveryHooks{}
	limMgr := NewManager(Dependencies{
		Store:    st,
		Health:   health,
		Triggers: triggers,
		Waker:    schedMgr,
		Recovery: recHooks,
		Now:      clk.Now,
	})
	schedMgr = scheduler.NewManager(scheduler.Dependencies{
		Store:      st,
		PlanReview: planreview.NewManager(st),
		Starter:    starter,
	})
	limMgr.waker = schedMgr
	schedMgr.RegisterGate(limMgr.DispatchGate())

	seedRunningIteration(t, ctx, st, "iter-health", 1, []string{"agent-offline", "agent-low", "agent-unknown"}, []string{"t1", "t2"})
	if _, err := limMgr.SetConfig(ctx, Config{
		IterationID:       "iter-health",
		Timezone:          "UTC",
		MinQuotaRemaining: 0.15,
	}); err != nil {
		t.Fatalf("SetConfig: %v", err)
	}

	health.Set(gatewayplugin.AgentHealthRecord{
		AgentID:      "agent-offline",
		HostStatus:   gatewayplugin.AgentHostStatusOffline,
		Availability: gatewayplugin.AgentAvailabilityUnavailable,
		QuotaStatus:  gatewayplugin.AgentQuotaStatusUnknown,
	})
	health.Set(gatewayplugin.AgentHealthRecord{
		AgentID:      "agent-low",
		HostStatus:   gatewayplugin.AgentHostStatusOnline,
		Availability: gatewayplugin.AgentAvailabilityAvailable,
		QuotaStatus:  gatewayplugin.AgentQuotaStatusKnown,
		Quota:        []gatewayplugin.AgentQuotaPool{{ID: "p1", Remaining: 0.08}},
	})
	health.Set(gatewayplugin.AgentHealthRecord{
		AgentID:      "agent-unknown",
		HostStatus:   gatewayplugin.AgentHostStatusUnknown,
		Availability: gatewayplugin.AgentAvailabilityUnknown,
		QuotaStatus:  gatewayplugin.AgentQuotaStatusUnknown,
	})

	// 1. CheckAgent implements recovery.HealthProbe: offline and low-quota are unavailable; unknown is available.
	obsOff, okOff, err := limMgr.CheckAgent(ctx, "agent-offline")
	if err != nil || !okOff || obsOff.Status != string(roles.AgentUnavailable) {
		t.Fatalf("expected agent-offline unavailable, got obs=%+v ok=%v err=%v", obsOff, okOff, err)
	}
	obsLow, okLow, err := limMgr.CheckAgent(ctx, "agent-low")
	if err != nil || !okLow || obsLow.Status != string(roles.AgentQuotaExhausted) {
		t.Fatalf("expected agent-low quota_exhausted, got obs=%+v ok=%v err=%v", obsLow, okLow, err)
	}
	obsUnk, okUnk, err := limMgr.CheckAgent(ctx, "agent-unknown")
	if err != nil || !okUnk || obsUnk.Status != string(roles.AgentAvailable) {
		t.Fatalf("expected agent-unknown treated as available, got obs=%+v ok=%v err=%v", obsUnk, okUnk, err)
	}

	// 2. DispatchGate skips offline and low-quota candidates and dispatches directly to unknown candidate.
	wakeRes, err := schedMgr.Wake(ctx, scheduler.WakeRequest{IterationID: "iter-health", Reason: "proactive-fallback"})
	if err != nil || len(wakeRes.Dispatched) != 1 || wakeRes.Dispatched[0].Claim.AgentID != "agent-unknown" {
		t.Fatalf("expected fallback to agent-unknown, got %+v err=%v", wakeRes, err)
	}

	// Release t1 so t2 can be dispatched immediately upon recovery event.
	if _, _, err := st.ReleaseDispatchClaim(ctx, wakeRes.Dispatched[0].Claim.ID, store.ClaimStateReleased, "done", "", domain.TaskAccepted, "", "ev-rel-h1", "test"); err != nil {
		t.Fatalf("ReleaseDispatchClaim: %v", err)
	}

	// 3. gateway.agents availability_changed recovery event immediately updates C5a health, ticks recovery, and wakes scheduler.
	recovered := gatewayplugin.AgentHealthRecord{
		AgentID:      "agent-offline",
		HostStatus:   gatewayplugin.AgentHostStatusOnline,
		Availability: gatewayplugin.AgentAvailabilityAvailable,
		QuotaStatus:  gatewayplugin.AgentQuotaStatusUnknown,
	}
	health.Set(recovered)
	evData, _ := json.Marshal(gatewayplugin.AgentAvailabilityChangedEventData{
		AgentID:              "agent-offline",
		PreviousAvailability: gatewayplugin.AgentAvailabilityUnavailable,
		Agent:                recovered,
	})
	handled, err := limMgr.HandleAgentHealthEvent(ctx, gatewayplugin.PluginEvent{
		Source: gatewayplugin.EventSourceGatewayAgents,
		Type:   gatewayplugin.EventAgentAvailabilityChanged,
		Data:   evData,
	})
	if err != nil || !handled {
		t.Fatalf("HandleAgentHealthEvent recovery: handled=%v err=%v", handled, err)
	}
	if len(recHooks.recorded) != 1 || recHooks.recorded[0].Status != string(roles.AgentAvailable) {
		t.Fatalf("expected C5a RecordAgentHealth(available), got %+v", recHooks.recorded)
	}
	if len(recHooks.ticked) != 1 || recHooks.ticked[0] != "iter-health" {
		t.Fatalf("expected immediate C5a TickRecovery for iter-health, got %+v", recHooks.ticked)
	}
	if len(starter.started) != 2 || starter.started[1].AgentID != "agent-offline" {
		t.Fatalf("expected immediate dispatch to recovered agent-offline, started=%+v", starter.started)
	}
}

func TestWindowResumeTriggerDoesNotWakeHumanPausedIteration(t *testing.T) {
	ctx := context.Background()
	start := time.Date(2026, 6, 1, 8, 30, 0, 0, time.UTC) // outside 09:00-17:00
	_, st, clk, schedMgr, limMgr, _, trigs, starter := setupTestEnv(t, start)
	seedRunningIteration(t, ctx, st, "iter-hp", 1, []string{"agent-a"}, []string{"T1"})

	if _, err := limMgr.SetConfig(ctx, Config{
		IterationID: "iter-hp",
		Timezone:    "UTC",
		Windows:     []TimeWindow{{Start: "09:00", End: "17:00"}},
	}); err != nil {
		t.Fatalf("SetConfig: %v", err)
	}

	// First wake outside window: blocked by limits (NOT human paused), arms resume trigger.
	res1, err := schedMgr.Wake(ctx, scheduler.WakeRequest{IterationID: "iter-hp", Reason: "initial"})
	if err != nil {
		t.Fatalf("Wake: %v", err)
	}
	if len(res1.Dispatched) != 0 {
		t.Fatalf("expected 0 dispatched outside window, got %d", len(res1.Dispatched))
	}
	st1, err := limMgr.Status(ctx, "iter-hp")
	if err != nil {
		t.Fatalf("Status: %v", err)
	}
	if st1.HumanPaused || st1.Allowed || st1.BlockCode != CodeOutsideTimeWindow {
		t.Fatalf("expected limit-blocked running status, got %+v", st1)
	}
	trig, ok := trigs.lastScheduled()
	if !ok {
		t.Fatal("expected resume trigger armed")
	}

	// Human pauses scheduling while waiting for the window.
	itCurr, err := st.GetIteration(ctx, "iter-hp")
	if err != nil {
		t.Fatalf("GetIteration: %v", err)
	}
	itCurr, err = st.UpdateIterationStatus(ctx, "iter-hp", itCurr.Version, domain.IterationPausedScheduling, "evt-hp-pause", "alice")
	if err != nil {
		t.Fatalf("UpdateIterationStatus pause: %v", err)
	}
	stPaused, err := limMgr.Status(ctx, "iter-hp")
	if err != nil {
		t.Fatalf("Status paused: %v", err)
	}
	if !stPaused.HumanPaused || stPaused.IterationStatus != domain.IterationPausedScheduling {
		t.Fatalf("expected HumanPaused=true and paused_scheduling, got %+v", stPaused)
	}

	// Window opens and trigger fires: MUST NOT wake or resume the human-paused iteration.
	clk.Set(time.Date(2026, 6, 1, 9, 0, 0, 0, time.UTC))
	handled, err := limMgr.HandleTriggerFired(ctx, gatewayplugin.TriggerFiredEventData{Key: trig.Key})
	if err != nil || !handled {
		t.Fatalf("HandleTriggerFired while paused: handled=%v err=%v", handled, err)
	}
	if len(starter.started) != 0 {
		t.Fatalf("human-paused iteration must not dispatch on window open, got %d", len(starter.started))
	}
	itAfter, err := st.GetIteration(ctx, "iter-hp")
	if err != nil {
		t.Fatalf("GetIteration: %v", err)
	}
	if itAfter.Status != domain.IterationPausedScheduling {
		t.Fatalf("status must remain paused_scheduling, got %s", itAfter.Status)
	}

	// Human resumes: now inside window, Wake dispatches T1.
	if _, err := st.UpdateIterationStatus(ctx, "iter-hp", itAfter.Version, domain.IterationRunning, "evt-hp-resume", "alice"); err != nil {
		t.Fatalf("UpdateIterationStatus resume: %v", err)
	}
	res2, err := schedMgr.Wake(ctx, scheduler.WakeRequest{IterationID: "iter-hp", Reason: "human_resume"})
	if err != nil {
		t.Fatalf("Wake after human resume: %v", err)
	}
	if len(res2.Dispatched) != 1 {
		t.Fatalf("expected 1 dispatched after human resume inside window, got %d", len(res2.Dispatched))
	}
}
