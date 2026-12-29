package retrospective

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
	"github.com/noir017/fleetherd/sdk/go/memory"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/itermemory"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

type fakeTopics struct {
	mu           sync.Mutex
	openCalls    []gatewayplugin.OpenWorkSessionParams
	turnStatus   map[string]gatewayplugin.TopicTurnStatus
	turnTokens   map[string]int
	toolCalls    int
	nextTopicNum int
}

func newFakeTopics() *fakeTopics {
	return &fakeTopics{
		turnStatus: make(map[string]gatewayplugin.TopicTurnStatus),
		turnTokens: make(map[string]int),
	}
}

func (f *fakeTopics) OpenWorkSession(_ context.Context, p gatewayplugin.OpenWorkSessionParams) (gatewayplugin.OpenWorkSessionResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.nextTopicNum++
	f.openCalls = append(f.openCalls, p)
	tid := fmt.Sprintf("topic-retro-%d", f.nextTopicNum)
	turnID := fmt.Sprintf("turn-retro-%d", f.nextTopicNum)
	f.turnStatus[turnID] = gatewayplugin.TopicTurnStatusRunning
	turnRaw, _ := json.Marshal(map[string]string{"turnId": turnID})
	return gatewayplugin.OpenWorkSessionResult{
		Topic:   gatewayplugin.TopicSummary{TopicID: tid, Key: p.Key, AgentID: p.AgentID},
		Created: true,
		Turn:    turnRaw,
	}, nil
}

func (f *fakeTopics) GetTopic(_ context.Context, p gatewayplugin.GetTopicParams) (gatewayplugin.GetTopicResult, error) {
	return gatewayplugin.GetTopicResult{Topic: gatewayplugin.TopicSummary{TopicID: p.TopicID}}, nil
}

func (f *fakeTopics) GetTopicTurn(_ context.Context, p gatewayplugin.GetTopicTurnParams) (gatewayplugin.GetTopicTurnResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	st := f.turnStatus[p.TurnID]
	if st == "" {
		st = gatewayplugin.TopicTurnStatusDone
	}
	rec := gatewayplugin.TopicTurnRecord{TurnID: p.TurnID, Status: st}
	if tok := f.turnTokens[p.TurnID]; tok > 0 {
		rec.Usage = &gatewayplugin.TopicTurnUsage{Tokens: &gatewayplugin.TopicTurnTokenCount{Total: tok}}
	}
	return gatewayplugin.GetTopicTurnResult{Turn: &rec}, nil
}

func (f *fakeTopics) SetTopicTools(_ context.Context, _ gatewayplugin.SetTopicToolsParams) (gatewayplugin.SetTopicToolsResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.toolCalls++
	return gatewayplugin.SetTopicToolsResult{}, nil
}

type fakeTriggers struct {
	mu        sync.Mutex
	scheduled map[string]time.Time
	cancelled []string
}

func newFakeTriggers() *fakeTriggers {
	return &fakeTriggers{scheduled: make(map[string]time.Time)}
}

func (f *fakeTriggers) ScheduleInterval(_ context.Context, key string, at time.Time, _ map[string]any) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.scheduled[key] = at
	return nil
}

func (f *fakeTriggers) CancelInterval(_ context.Context, key string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.scheduled, key)
	f.cancelled = append(f.cancelled, key)
	return nil
}

type fakeWaker struct {
	mu    sync.Mutex
	wakes []scheduler.WakeRequest
}

func (f *fakeWaker) Wake(_ context.Context, req scheduler.WakeRequest) (scheduler.WakeResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.wakes = append(f.wakes, req)
	return scheduler.WakeResult{IterationID: req.IterationID}, nil
}

type testEnv struct {
	st       *store.Store
	mem      *itermemory.Manager
	pr       *planreview.Manager
	topics   *fakeTopics
	triggers *fakeTriggers
	waker    *fakeWaker
	mgr      *Manager
	now      time.Time
}

func newTestEnv(t *testing.T) *testEnv {
	t.Helper()
	dir := t.TempDir()
	ctx := context.Background()
	now := time.Date(2026, 12, 29, 8, 0, 0, 0, time.UTC)
	env := &testEnv{now: now}
	clock := func() time.Time { return env.now }

	st, err := store.Open(ctx, filepath.Join(dir, "store"), store.Options{Now: clock})
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	memStore, err := memory.Open(ctx, filepath.Join(dir, "memory"), memory.Options{Now: clock})
	if err != nil {
		t.Fatalf("open memory store: %v", err)
	}
	t.Cleanup(func() { _ = memStore.Close() })

	env.st = st
	env.mem = itermemory.NewManager(st, memStore)
	env.pr = planreview.NewManager(st)
	env.topics = newFakeTopics()
	env.triggers = newFakeTriggers()
	env.waker = &fakeWaker{}
	env.mgr = NewManager(Dependencies{
		Store:      st,
		PlanReview: env.pr,
		Memory:     env.mem,
		Topics:     env.topics,
		Triggers:   env.triggers,
		Scheduler:  env.waker,
	})
	return env
}

func (e *testEnv) advance(d time.Duration) {
	e.now = e.now.Add(d)
}

func (e *testEnv) seedIteration(t *testing.T, id string, withManager bool) domain.Iteration {
	t.Helper()
	ctx := context.Background()
	it, err := e.st.CreateIteration(ctx, domain.Iteration{
		ID:               id,
		Title:            "Iter " + id,
		Direction:        "Build reliable backend services",
		Status:           domain.IterationRunning,
		MaxConcurrency:   2,
		VerificationMode: domain.VerifyAll,
	}, "evt-iter-"+id, "human")
	if err != nil {
		t.Fatalf("create iteration: %v", err)
	}
	rolesList := []domain.RoleCandidate{
		{Role: domain.RoleWorker, Ordinal: 0, AgentID: "worker-1"},
	}
	if withManager {
		rolesList = append(rolesList, domain.RoleCandidate{Role: domain.RoleManager, Ordinal: 0, AgentID: "manager-1"})
	}
	if err := e.st.SaveRoleCandidates(ctx, id, rolesList); err != nil {
		t.Fatalf("replace roles: %v", err)
	}
	return it
}

func (e *testEnv) addTask(t *testing.T, iterID, taskID string, src domain.TaskSource, status domain.TaskStatus, prio int) domain.Task {
	t.Helper()
	ctx := context.Background()
	tk, _, err := e.st.CreateTask(ctx, domain.Task{
		IterationID:        iterID,
		ID:                 taskID,
		Title:              "Task " + taskID,
		Description:        "Description for " + taskID,
		AcceptanceCriteria: "Tests pass",
		Kind:               domain.TaskKindComplete,
		Source:             src,
		Priority:           prio,
		Status:             status,
	}, "evt-create-"+iterID+"-"+taskID, "human")
	if err != nil {
		t.Fatalf("create task %s: %v", taskID, err)
	}
	return tk
}

func TestCoalescingAllFourTriggersAndDisabledNoAutoCalls(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.seedIteration(t, "iter-coal", true)

	// 1. Seed 10 accepted tasks (meets completed_count=10).
	for i := 1; i <= 10; i++ {
		env.addTask(t, "iter-coal", fmt.Sprintf("T%d", i), domain.SourceGoal, domain.TaskAccepted, 0)
	}
	// 2. Advance 6 hours (meets interval=6h).
	env.advance(6 * time.Hour)
	// 3. Seed 3 recent failed tasks within the anomaly window (meets anomaly_threshold=3).
	for i := 1; i <= 3; i++ {
		env.addTask(t, "iter-coal", fmt.Sprintf("FAIL%d", i), domain.SourceGoal, domain.TaskFailed, 0)
	}

	// 4. Human triggers at the exact same moment as 10 items + 6h + anomalies.
	res, err := env.mgr.Trigger(ctx, TriggerRequest{
		IterationID: "iter-coal",
		TriggerKind: ReasonHuman,
		Actor:       "human",
	})
	if err != nil {
		t.Fatalf("trigger: %v", err)
	}
	if res.Action != "started" || res.RunNo != 1 {
		t.Fatalf("expected started run #1, got %+v", res)
	}
	wantReasons := []string{ReasonAnomalyBurst, ReasonCompletedCount, ReasonHuman, ReasonInterval}
	if !reflect.DeepEqual(res.TriggerReasons, wantReasons) {
		t.Fatalf("expected all 4 reasons coalesced %v, got %v", wantReasons, res.TriggerReasons)
	}
	if len(env.topics.openCalls) != 1 {
		t.Fatalf("expected exactly 1 manager call, got %d", len(env.topics.openCalls))
	}

	// Simultaneous/subsequent auto trigger while run #1 is still active coalesces without a 2nd call.
	res2, err := env.mgr.Evaluate(ctx, TriggerRequest{IterationID: "iter-coal"})
	if err != nil {
		t.Fatalf("evaluate while active: %v", err)
	}
	if !res2.Coalesced || res2.RunNo != 1 {
		t.Fatalf("expected coalesced into run #1, got %+v", res2)
	}
	if len(env.topics.openCalls) != 1 {
		t.Fatalf("expected still 1 manager call, got %d", len(env.topics.openCalls))
	}

	// Complete run #1.
	_, err = env.mgr.HandleSubmitRetrospective(ctx, json.RawMessage(`{"summary":"ok","accomplishedJson":"[\"10 done\"]"}`), gatewayplugin.SessionActionContext{
		Topic: res.TopicID,
		Agent: "manager-1",
	})
	if err != nil {
		t.Fatalf("submit retro #1: %v", err)
	}

	// Now disable automatic retrospective.
	disabled := false
	if _, err := env.mgr.SaveConfig(ctx, ConfigInput{
		IterationID: "iter-coal",
		Enabled:     &disabled,
	}); err != nil {
		t.Fatalf("disable retro: %v", err)
	}

	// Add 10 more accepted tasks, 3 anomalies, and advance 6 hours.
	for i := 11; i <= 20; i++ {
		env.addTask(t, "iter-coal", fmt.Sprintf("T%d", i), domain.SourceGoal, domain.TaskAccepted, 0)
	}
	for i := 4; i <= 6; i++ {
		env.addTask(t, "iter-coal", fmt.Sprintf("FAIL%d", i), domain.SourceGoal, domain.TaskFailed, 0)
	}
	env.advance(6 * time.Hour)

	evalRes, err := env.mgr.Evaluate(ctx, TriggerRequest{IterationID: "iter-coal"})
	if err != nil {
		t.Fatalf("evaluate when disabled: %v", err)
	}
	if !evalRes.Skipped || evalRes.SkipReason != "retrospective_disabled" {
		t.Fatalf("expected retrospective_disabled skip, got %+v", evalRes)
	}
	if len(env.topics.openCalls) != 1 {
		t.Fatalf("expected 0 new automatic calls when disabled, got %d total", len(env.topics.openCalls))
	}
}

func TestNothingNewSkipsWithoutCost(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.seedIteration(t, "iter-idle", true)

	// Empty iteration, 6 hours pass -> skip nothing_new, 0 calls.
	env.advance(6 * time.Hour)
	res, err := env.mgr.Evaluate(ctx, TriggerRequest{IterationID: "iter-idle"})
	if err != nil {
		t.Fatalf("evaluate idle: %v", err)
	}
	if !res.Skipped || res.SkipReason != "nothing_new" {
		t.Fatalf("expected nothing_new on idle iteration, got %+v", res)
	}
	if len(env.topics.openCalls) != 0 {
		t.Fatalf("expected 0 manager calls, got %d", len(env.topics.openCalls))
	}

	// Complete 1 task and run a human retrospective.
	env.addTask(t, "iter-idle", "T1", domain.SourceGoal, domain.TaskAccepted, 0)
	res1, err := env.mgr.Trigger(ctx, TriggerRequest{IterationID: "iter-idle", TriggerKind: ReasonHuman})
	if err != nil || res1.Action != "started" {
		t.Fatalf("start human retro: res=%+v err=%v", res1, err)
	}
	if _, err := env.mgr.HandleSubmitRetrospective(ctx, json.RawMessage(`{"summary":"first"}`), gatewayplugin.SessionActionContext{
		Topic: res1.TopicID,
		Agent: "manager-1",
	}); err != nil {
		t.Fatalf("submit first retro: %v", err)
	}

	// Advance another 6 hours with NO new work -> must skip with nothing_new, 0 extra calls!
	env.advance(6 * time.Hour)
	res2, err := env.mgr.Evaluate(ctx, TriggerRequest{IterationID: "iter-idle"})
	if err != nil {
		t.Fatalf("evaluate unchanged: %v", err)
	}
	if !res2.Skipped || res2.SkipReason != "nothing_new" {
		t.Fatalf("expected nothing_new after unchanged 6h, got %+v", res2)
	}
	if len(env.topics.openCalls) != 1 {
		t.Fatalf("expected still 1 manager call, got %d", len(env.topics.openCalls))
	}
}

func TestNoManagerConfiguredKeepsProgrammaticOnly(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.seedIteration(t, "iter-nomgr", false)

	for i := 1; i <= 10; i++ {
		env.addTask(t, "iter-nomgr", fmt.Sprintf("T%d", i), domain.SourceManual, domain.TaskAccepted, 0)
	}
	res, err := env.mgr.Evaluate(ctx, TriggerRequest{IterationID: "iter-nomgr"})
	if err != nil {
		t.Fatalf("evaluate without manager: %v", err)
	}
	if !res.Skipped || res.SkipReason != "no_manager_configured" {
		t.Fatalf("expected no_manager_configured, got %+v", res)
	}
	if !strings.Contains(res.ProgrammaticNote, "accepted=10") {
		t.Fatalf("expected programmatic stats note, got %q", res.ProgrammaticNote)
	}
	if len(env.topics.openCalls) != 0 {
		t.Fatalf("expected 0 manager calls, got %d", len(env.topics.openCalls))
	}
}

func TestManagerLeaseAndDailyTokenLimitWorkersUnaffected(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.seedIteration(t, "iter-cap", true)
	env.addTask(t, "iter-cap", "T1", domain.SourceGoal, domain.TaskAccepted, 0)
	env.addTask(t, "iter-cap", "T2", domain.SourceGoal, domain.TaskQueued, 5)

	// 1. Planner holds the single-active-planner lease -> retrospective must skip with planner_lease_held.
	lease, err := env.st.AcquirePlannerLease(ctx, "iter-cap", "planner-main:gen1", 10*time.Minute)
	if err != nil {
		t.Fatalf("acquire planner lease: %v", err)
	}
	resHeld, err := env.mgr.Trigger(ctx, TriggerRequest{IterationID: "iter-cap", TriggerKind: ReasonHuman})
	if err != nil {
		t.Fatalf("trigger while lease held: %v", err)
	}
	if !resHeld.Skipped || resHeld.SkipReason != "planner_lease_held" || resHeld.LeaseHeldBy != "planner-main:gen1" {
		t.Fatalf("expected planner_lease_held, got %+v", resHeld)
	}
	if len(env.topics.openCalls) != 0 {
		t.Fatalf("expected 0 calls while lease held")
	}
	_, _ = env.st.ReleasePlannerLease(ctx, "iter-cap", "planner-main:gen1", lease.Token)

	// 2. Set manager daily token limit to 500 and consume 500 manager tokens.
	if _, err := env.st.SetManagerDailyTokenLimit(ctx, "iter-cap", 500, "human"); err != nil {
		t.Fatalf("set manager limit: %v", err)
	}
	if _, err := env.st.RecordUsage(ctx, domain.UsageRecord{
		IterationID:    "iter-cap",
		Scope:          domain.UsageScopeManager,
		DayKey:         env.now.UTC().Format("2006-01-02"),
		TotalTokens:    500,
		IdempotencyKey: "prior-mgr-usage",
	}); err != nil {
		t.Fatalf("record usage: %v", err)
	}

	resCap, err := env.mgr.Trigger(ctx, TriggerRequest{IterationID: "iter-cap", TriggerKind: ReasonHuman})
	if err != nil {
		t.Fatalf("trigger at limit: %v", err)
	}
	if !resCap.Skipped || resCap.SkipReason != "manager_daily_token_limit_reached" {
		t.Fatalf("expected manager_daily_token_limit_reached, got %+v", resCap)
	}
	if len(env.topics.openCalls) != 0 {
		t.Fatalf("expected 0 calls at token limit")
	}

	// Verify iteration & queued worker task are NOT paused/blocked.
	it, _ := env.st.GetIteration(ctx, "iter-cap")
	if it.Status != domain.IterationRunning {
		t.Fatalf("expected iteration still running, got %s", it.Status)
	}
	t2, _ := env.st.GetTask(ctx, "iter-cap", "T2")
	if t2.Status != domain.TaskQueued {
		t.Fatalf("expected worker task T2 still queued, got %s", t2.Status)
	}
}

func TestSubmitRetrospectiveMemoryPlanReviewAndShortReport(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.seedIteration(t, "iter-full", true)

	// Seed tasks: T1 (goal, queued), T2 (goal, duplicate of T1), T3 (goal, depends on T2),
	// T4 (goal, obsolete), T5 (manual/user-assigned, queued), T0 (accepted).
	env.addTask(t, "iter-full", "T0", domain.SourceGoal, domain.TaskAccepted, 0)
	env.addTask(t, "iter-full", "T1", domain.SourceGoal, domain.TaskQueued, 5)
	env.addTask(t, "iter-full", "T2", domain.SourceGoal, domain.TaskQueued, 5)
	env.addTask(t, "iter-full", "T3", domain.SourceGoal, domain.TaskQueued, 1)
	env.addTask(t, "iter-full", "T4", domain.SourceGoal, domain.TaskQueued, 1)
	env.addTask(t, "iter-full", "T5", domain.SourceManual, domain.TaskQueued, 10)
	if err := env.st.WithTx(ctx, func(tx *sql.Tx) error {
		return env.st.ReplaceEdgesTx(ctx, tx, "iter-full", []domain.TaskEdge{
			{IterationID: "iter-full", TaskID: "T3", DependsOnTaskID: "T2"},
		})
	}); err != nil {
		t.Fatalf("replace edges: %v", err)
	}

	// Establish initial human-approved plan (so first_review allows in-scope auto changes).
	v1, err := env.pr.ProposeVersion(ctx, planreview.ProposeInput{
		IterationID: "iter-full",
		CreatedBy:   "manager",
	})
	if err != nil {
		t.Fatalf("propose v1: %v", err)
	}
	if _, err := env.pr.ApproveVersion(ctx, planreview.DecideInput{
		IterationID: "iter-full",
		VersionNo:   v1.Version.VersionNo,
		HumanActor:  "human",
	}); err != nil {
		t.Fatalf("approve v1: %v", err)
	}

	// Seed a human-protected memory note so we verify retrospective never overwrites it.
	if _, err := env.mem.Put(ctx, itermemory.PutRequest{
		IterationID: "iter-full",
		Key:         "human-rule",
		Category:    itermemory.CategoryConstraint,
		Title:       "Human Rule",
		Content:     "Never touch billing tables",
		Actor:       itermemory.ActorHuman,
	}); err != nil {
		t.Fatalf("seed human note: %v", err)
	}

	// Trigger retrospective #1.
	tr1, err := env.mgr.Trigger(ctx, TriggerRequest{IterationID: "iter-full", TriggerKind: ReasonHuman})
	if err != nil || tr1.Action != "started" {
		t.Fatalf("trigger #1: res=%+v err=%v", tr1, err)
	}

	// Submit retrospective #1:
	// - memory: 1 experience, 1 human-owned (must skip), 1 reserved key "direction" (must skip)
	// - rework analysis
	// - in-scope plan adjustment: merge T2 into T1, drop T4, reprioritize T3 -> 20
	payload1, _ := json.Marshal(SubmitRetrospectiveInput{
		Summary:          "Merged duplicate task and cleaned obsolete item.",
		AccomplishedJson: `["Completed T0"]`,
		BlockersJson:     `["Flaky integration fixture on T3"]`,
		DecisionsJson:    `[]`,
		NextStepsJson:    `["Execute T3 with higher priority"]`,
		MemoryUpdatesJson: `[
			{"key":"pitfall-fixture","category":"experience","title":"Fixture Pitfall","content":"Reset temp db between runs","sourceNote":"from T0/T3"},
			{"key":"human-rule","category":"constraint","title":"Try Overwrite","content":"bad"},
			{"key":"direction","category":"decision","title":"Hack Direction","content":"bad"}
		]`,
		ReworkAnalysesJson: `[{"taskId":"T0","reworkCount":2,"rootCause":"Missing migration check","recommendation":"Run migrate check before submit"}]`,
		PlanChangesJson: `{
			"summary":"Merge T2 into T1, drop T4, boost T3",
			"mergeDuplicates":[{"keepTaskId":"T1","removeTaskIds":["T2"],"mergedTitle":"Task T1+T2"}],
			"dropObsolete":[{"taskId":"T4","reason":"superseded"}],
			"reprioritize":[{"taskId":"T3","priority":20,"reason":"unblock downstream"}]
		}`,
		InputTokens:  120,
		OutputTokens: 80,
	})
	sub1, err := env.mgr.HandleSubmitRetrospective(ctx, payload1, gatewayplugin.SessionActionContext{
		Topic: tr1.TopicID,
		Agent: "manager-1",
	})
	if err != nil {
		t.Fatalf("submit #1: %v", err)
	}
	if sub1.PlanStatus != "auto_applied" {
		t.Fatalf("expected auto_applied for in-scope plan change, got %+v", sub1)
	}
	if len(sub1.MemoryResults) != 3 || !sub1.MemoryResults[0].Applied ||
		sub1.MemoryResults[1].Skipped != "human_owned" ||
		sub1.MemoryResults[2].Skipped != "authority_boundary" {
		t.Fatalf("unexpected memory results: %+v", sub1.MemoryResults)
	}
	// Verify memory provenance in C9b.
	note, err := env.mem.Get(ctx, "iter-full", "pitfall-fixture")
	if err != nil || note.Source.Kind != itermemory.SourceRetrospective || !strings.Contains(note.Source.Ref, "retro:iter-full:r1") {
		t.Fatalf("expected retrospective provenance on memory note, got %+v err=%v", note, err)
	}
	// Verify live tasks updated: T2 & T4 cancelled, T1 renamed, T3 priority=20, edge remapped T3->T1.
	t1, _ := env.st.GetTask(ctx, "iter-full", "T1")
	t2, _ := env.st.GetTask(ctx, "iter-full", "T2")
	t3, _ := env.st.GetTask(ctx, "iter-full", "T3")
	t4, _ := env.st.GetTask(ctx, "iter-full", "T4")
	if t1.Title != "Task T1+T2" || t2.Status != domain.TaskCancelled || t4.Status != domain.TaskCancelled || t3.Priority != 20 {
		t.Fatalf("plan mutations not applied cleanly: t1=%+v t2=%s t3.prio=%d t4=%s", t1.Title, t2.Status, t3.Priority, t4.Status)
	}
	edges, _ := env.st.ListEdges(ctx, "iter-full")
	if len(edges) != 1 || edges[0].TaskID != "T3" || edges[0].DependsOnTaskID != "T1" {
		t.Fatalf("expected edge remapped to T3->T1, got %+v", edges)
	}
	// Verify short report markdown contains all 4 sections.
	for _, sec := range []string{"做成什么", "卡在哪", "要人定什么", "下一步", "反复返工原因"} {
		if !strings.Contains(sub1.ReportMarkdown, sec) {
			t.Fatalf("report markdown missing section %q:\n%s", sec, sub1.ReportMarkdown)
		}
	}
	// Verify lease was released and scheduler woken (doesn't wait for human to read report).
	leaseStatus, _ := env.st.GetPlannerLease(ctx, "iter-full")
	if leaseStatus.Active {
		t.Fatalf("expected planner lease released after submit")
	}
	if len(env.waker.wakes) == 0 {
		t.Fatalf("expected scheduler wake after auto-applied plan change")
	}

	// Now do new work and trigger retrospective #2 that attempts to cancel user-assigned T5 & change direction!
	env.addTask(t, "iter-full", "T6", domain.SourceGoal, domain.TaskAccepted, 0)
	tr2, err := env.mgr.Trigger(ctx, TriggerRequest{IterationID: "iter-full", TriggerKind: ReasonHuman})
	if err != nil || tr2.Action != "started" {
		t.Fatalf("trigger #2: res=%+v err=%v", tr2, err)
	}
	payload2, _ := json.Marshal(SubmitRetrospectiveInput{
		Summary:       "Propose direction pivot and dropping T5",
		DecisionsJson: `["Approve cancelling T5 and shifting direction"]`,
		PlanChangesJson: `{
			"summary":"Pivot direction and cancel T5",
			"direction":"Pivot to streaming architecture",
			"dropObsolete":[{"taskId":"T5","reason":"out of new scope"}]
		}`,
	})
	sub2, err := env.mgr.HandleSubmitRetrospective(ctx, payload2, gatewayplugin.SessionActionContext{
		Topic: tr2.TopicID,
		Agent: "manager-1",
	})
	if err != nil {
		t.Fatalf("submit #2: %v", err)
	}
	if sub2.PlanStatus != "pending_human" || sub2.PlanVersionNo <= 0 {
		t.Fatalf("expected pending_human for direction+user-task cancel, got %+v", sub2)
	}
	// Live T5 and direction MUST remain unchanged while awaiting human confirmation!
	t5Before, _ := env.st.GetTask(ctx, "iter-full", "T5")
	itBefore, _ := env.st.GetIteration(ctx, "iter-full")
	if t5Before.Status != domain.TaskQueued || itBefore.Direction != "Build reliable backend services" {
		t.Fatalf("live plan must not mutate while pending human: t5=%s dir=%q", t5Before.Status, itBefore.Direction)
	}

	// After human approves in C3a, ApplyApprovedPlan applies the changes cleanly.
	if _, err := env.pr.ApproveVersion(ctx, planreview.DecideInput{
		IterationID: "iter-full",
		VersionNo:   sub2.PlanVersionNo,
		HumanActor:  "human",
	}); err != nil {
		t.Fatalf("human approve v%d: %v", sub2.PlanVersionNo, err)
	}
	appliedRun, err := env.mgr.ApplyApprovedPlan(ctx, "iter-full", tr2.RunNo, "human")
	if err != nil || appliedRun.PlanStatus != "applied" {
		t.Fatalf("apply approved plan: run=%+v err=%v", appliedRun, err)
	}
	t5After, _ := env.st.GetTask(ctx, "iter-full", "T5")
	itAfter, _ := env.st.GetIteration(ctx, "iter-full")
	if t5After.Status != domain.TaskCancelled || itAfter.Direction != "Pivot to streaming architecture" {
		t.Fatalf("approved plan not applied: t5=%s dir=%q", t5After.Status, itAfter.Direction)
	}
}

func TestRestartAndDuplicateEventsNoExtraCall(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.seedIteration(t, "iter-idem", true)
	env.addTask(t, "iter-idem", "T1", domain.SourceGoal, domain.TaskAccepted, 0)
	env.advance(6 * time.Hour)

	// Duplicate gateway trigger event -> only 1 manager call.
	evPayload, _ := json.Marshal(gatewayplugin.TriggerFiredEventData{
		Key:     IntervalTriggerKey("iter-idem"),
		FiredAt: env.now.UTC().Format(time.RFC3339),
	})
	ev := gatewayplugin.PluginEvent{
		ID:     "ev-trig-1",
		Source: gatewayplugin.TriggersEventSource,
		Type:   gatewayplugin.TriggerEventFired,
		Data:   evPayload,
	}
	if _, err := env.mgr.HandleTriggerEvent(ctx, ev); err != nil {
		t.Fatalf("first trigger event: %v", err)
	}
	if _, err := env.mgr.HandleTriggerEvent(ctx, ev); err != nil {
		t.Fatalf("duplicate trigger event: %v", err)
	}
	if len(env.topics.openCalls) != 1 {
		t.Fatalf("expected 1 manager call for duplicate trigger event, got %d", len(env.topics.openCalls))
	}

	// Simulate restart reconciliation while turn is still running -> leaves it alive, 0 new calls.
	rec1, err := env.mgr.Reconcile(ctx)
	if err != nil {
		t.Fatalf("reconcile live: %v", err)
	}
	if rec1.ActiveStillRunning != 1 || rec1.ActiveFailed != 0 || len(env.topics.openCalls) != 1 {
		t.Fatalf("unexpected reconcile live result: %+v openCalls=%d", rec1, len(env.topics.openCalls))
	}

	// Duplicate turn.ended event -> records manager tokens once, fails unsubmitted run cleanly & releases lease.
	turnEndedPayload, _ := json.Marshal(map[string]any{
		"topicId": "topic-retro-1",
		"turn": gatewayplugin.TopicTurnRecord{
			TurnID: "turn-retro-1",
			Status: gatewayplugin.TopicTurnStatusDone,
			Usage:  &gatewayplugin.TopicTurnUsage{Tokens: &gatewayplugin.TopicTurnTokenCount{Total: 320, Input: 200, Output: 120}},
		},
	})
	turnEv := gatewayplugin.PluginEvent{
		ID:     "ev-turn-end-1",
		Source: gatewayplugin.EventSourceGatewayTopics,
		Type:   gatewayplugin.EventTopicTurnEnded,
		Data:   turnEndedPayload,
	}
	if handled, err := env.mgr.HandleTopicEvent(ctx, turnEv); err != nil || !handled {
		t.Fatalf("first turn.ended: handled=%v err=%v", handled, err)
	}
	if handled, err := env.mgr.HandleTopicEvent(ctx, turnEv); err != nil || !handled {
		t.Fatalf("duplicate turn.ended: handled=%v err=%v", handled, err)
	}

	used, err := env.st.SumDailyUsage(ctx, "iter-idem", domain.UsageScopeManager, env.now.UTC().Format("2006-01-02"))
	if err != nil || used != 320 {
		t.Fatalf("expected 320 tokens counted once, got %d err=%v", used, err)
	}
	leaseStatus, _ := env.st.GetPlannerLease(ctx, "iter-idem")
	if leaseStatus.Active {
		t.Fatalf("expected lease released after unsubmitted turn ended")
	}
}

type leaseAcquiringWaker struct {
	st    *store.Store
	wakes int
}

func (w *leaseAcquiringWaker) Wake(ctx context.Context, req scheduler.WakeRequest) (scheduler.WakeResult, error) {
	w.wakes++
	// Mirrors real scheduler.Manager.Wake: acquires and releases the planner lease
	// (which appends a planner.lease_acquired event) even when 0 tasks are claimed.
	lease, err := w.st.AcquirePlannerLease(ctx, req.IterationID, "scheduler:test", time.Minute)
	if err != nil {
		return scheduler.WakeResult{IterationID: req.IterationID}, err
	}
	_, _ = w.st.ReleasePlannerLease(ctx, req.IterationID, "scheduler:test", lease.Token)
	return scheduler.WakeResult{IterationID: req.IterationID}, nil
}

func TestSelfSideEffectsDoNotTriggerAndNewWorkDoesAcrossRestart(t *testing.T) {
	dir := t.TempDir()
	ctx := context.Background()
	now := time.Date(2026, 12, 29, 8, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }

	openStack := func(topics *fakeTopics) (*store.Store, *memory.Store, *planreview.Manager, *leaseAcquiringWaker, *Manager) {
		st, err := store.Open(ctx, filepath.Join(dir, "store"), store.Options{Now: clock})
		if err != nil {
			t.Fatalf("open store: %v", err)
		}
		memStore, err := memory.Open(ctx, filepath.Join(dir, "memory"), memory.Options{Now: clock})
		if err != nil {
			_ = st.Close()
			t.Fatalf("open memory: %v", err)
		}
		pr := planreview.NewManager(st)
		waker := &leaseAcquiringWaker{st: st}
		mgr := NewManager(Dependencies{
			Store:      st,
			PlanReview: pr,
			Memory:     itermemory.NewManager(st, memStore),
			Topics:     topics,
			Triggers:   newFakeTriggers(),
			Scheduler:  waker,
		})
		return st, memStore, pr, waker, mgr
	}

	topics := newFakeTopics()
	st, memStore, pr, waker, mgr := openStack(topics)
	iterID := "iter-self-effects"

	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:             iterID,
		Title:          "Self Effects",
		Direction:      "Ship cleanly",
		Status:         domain.IterationRunning,
		MaxConcurrency: 1,
		CreatedAt:      now.UnixMilli(),
		UpdatedAt:      now.UnixMilli(),
	}, "evt-create-self", "human"); err != nil {
		t.Fatalf("create iteration: %v", err)
	}
	if err := st.SaveRoleCandidates(ctx, iterID, []domain.RoleCandidate{
		{Role: domain.RoleManager, Ordinal: 0, AgentID: "manager-a"},
	}); err != nil {
		t.Fatalf("save roles: %v", err)
	}

	for i, spec := range []struct {
		id     string
		status domain.TaskStatus
	}{
		{"T1", domain.TaskAccepted},
		{"T2", domain.TaskAccepted},
		{"T3", domain.TaskQueued},
		{"T4", domain.TaskQueued},
	} {
		if _, _, err := st.CreateTask(ctx, domain.Task{
			IterationID:        iterID,
			ID:                 spec.id,
			Title:              "Task " + spec.id,
			AcceptanceCriteria: "tests pass",
			Kind:               domain.TaskKindComplete,
			Source:             domain.SourceGoal,
			Priority:           5,
			Seq:                int64(i + 1),
			Status:             spec.status,
			CreatedAt:          now.UnixMilli(),
			UpdatedAt:          now.UnixMilli(),
		}, fmt.Sprintf("evt-task-%s", spec.id), "human"); err != nil {
			t.Fatalf("create task %s: %v", spec.id, err)
		}
	}

	// Approve initial plan so retrospective plan changes auto-apply and wake the scheduler.
	v1, err := pr.ProposeVersion(ctx, planreview.ProposeInput{
		IterationID: iterID,
		CreatedBy:   "manager",
	})
	if err != nil {
		t.Fatalf("propose v1: %v", err)
	}
	if _, err := pr.ApproveVersion(ctx, planreview.DecideInput{
		IterationID: iterID,
		VersionNo:   v1.Version.VersionNo,
		HumanActor:  "human",
	}); err != nil {
		t.Fatalf("approve v1: %v", err)
	}

	completedThreshold := 2
	if _, err := mgr.SaveConfig(ctx, ConfigInput{
		IterationID:        iterID,
		CompletedThreshold: &completedThreshold,
	}); err != nil {
		t.Fatalf("save config: %v", err)
	}

	// 1. Trigger retrospective #1.
	tr1, err := mgr.Evaluate(ctx, TriggerRequest{IterationID: iterID})
	if err != nil || tr1.Action != "started" || tr1.RunNo != 1 {
		t.Fatalf("expected run #1 started, got %+v err=%v", tr1, err)
	}
	if len(topics.openCalls) != 1 {
		t.Fatalf("expected 1 manager call after run #1 start, got %d", len(topics.openCalls))
	}

	// Submit retrospective #1 with memory write, report, auto-applied plan changes, usage,
	// and scheduler wake (which acquires & releases the planner lease).
	payload1, _ := json.Marshal(SubmitRetrospectiveInput{
		Summary:          "Completed T1-T2, dropped T4, boosted T3",
		AccomplishedJson: `["T1 and T2 done"]`,
		BlockersJson:     `[]`,
		DecisionsJson:    `[]`,
		NextStepsJson:    `["Work on T3"]`,
		MemoryUpdatesJson: `[{"key":"self-mem","category":"experience","title":"Pitfall","content":"Watch leases","sourceNote":"r1"}]`,
		PlanChangesJson:  `{"summary":"Drop T4, boost T3","dropObsolete":[{"taskId":"T4","reason":"obsolete"}],"reprioritize":[{"taskId":"T3","priority":20}]}`,
		InputTokens:      120,
		OutputTokens:     80,
	})
	sub1, err := mgr.HandleSubmitRetrospective(ctx, payload1, gatewayplugin.SessionActionContext{
		Topic: tr1.TopicID,
		Agent: "manager-a",
	})
	if err != nil || sub1.PlanStatus != "auto_applied" {
		t.Fatalf("submit run #1: res=%+v err=%v", sub1, err)
	}
	if waker.wakes != 1 {
		t.Fatalf("expected scheduler wake after auto-applied plan, got %d", waker.wakes)
	}

	// Simulate turn.ended usage recording + limits bookkeeping event after submission.
	turnEnd1, _ := json.Marshal(map[string]any{
		"topicId": tr1.TopicID,
		"turn": gatewayplugin.TopicTurnRecord{
			TurnID: "turn-retro-1",
			Status: gatewayplugin.TopicTurnStatusDone,
			Usage:  &gatewayplugin.TopicTurnUsage{Tokens: &gatewayplugin.TopicTurnTokenCount{Input: 10, Output: 5, Total: 15}},
		},
	})
	if _, err := mgr.HandleTopicEvent(ctx, gatewayplugin.PluginEvent{
		ID:     "ev-turn-end-self-1",
		Source: gatewayplugin.EventSourceGatewayTopics,
		Type:   gatewayplugin.EventTopicTurnEnded,
		Data:   turnEnd1,
	}); err != nil {
		t.Fatalf("turn ended event: %v", err)
	}
	_, _ = st.AppendEvent(ctx, domain.Event{
		EventID:     "evt-limits-bookkeeping",
		IterationID: iterID,
		Kind:        "limits.usage_unknown",
		Actor:       "plugin:iteration",
	})

	// 2. Re-evaluate immediately (human trigger) AND after 6h interval -> MUST skip nothing_new, 0 extra manager calls.
	resHuman, err := mgr.Trigger(ctx, TriggerRequest{IterationID: iterID, TriggerKind: ReasonHuman})
	if err != nil || !resHuman.Skipped || resHuman.SkipReason != "nothing_new" {
		t.Fatalf("expected nothing_new on human trigger after self side-effects, got %+v err=%v", resHuman, err)
	}
	now = now.Add(6 * time.Hour)
	resInterval, err := mgr.Evaluate(ctx, TriggerRequest{IterationID: iterID})
	if err != nil || !resInterval.Skipped || resInterval.SkipReason != "nothing_new" {
		t.Fatalf("expected nothing_new on 6h interval after self side-effects, got %+v err=%v", resInterval, err)
	}
	if len(topics.openCalls) != 1 {
		t.Fatalf("expected manager calls to remain 1, got %d", len(topics.openCalls))
	}

	// 3. Simulate restart: close and reopen SQLite + memory store + fresh Manager.
	_ = st.Close()
	_ = memStore.Close()
	st, memStore, _, waker, mgr = openStack(topics)
	t.Cleanup(func() {
		_ = st.Close()
		_ = memStore.Close()
	})

	if _, err := mgr.Reconcile(ctx); err != nil {
		t.Fatalf("reconcile after restart: %v", err)
	}
	resAfterRestart, err := mgr.Trigger(ctx, TriggerRequest{IterationID: iterID, TriggerKind: ReasonHuman})
	if err != nil || !resAfterRestart.Skipped || resAfterRestart.SkipReason != "nothing_new" {
		t.Fatalf("expected nothing_new after restart with no new work, got %+v err=%v", resAfterRestart, err)
	}
	if len(topics.openCalls) != 1 {
		t.Fatalf("expected manager calls to remain 1 after restart, got %d", len(topics.openCalls))
	}

	// 4. Complete a real task (T3 -> accepted) -> NOW it counts as new work and triggers run #2.
	t3, err := st.GetTask(ctx, iterID, "T3")
	if err != nil {
		t.Fatalf("get T3: %v", err)
	}
	if _, err := st.UpdateTaskStatus(ctx, iterID, "T3", t3.Version, domain.TaskAccepted, "", "evt-t3-accepted", "worker-a"); err != nil {
		t.Fatalf("accept T3: %v", err)
	}

	tr2, err := mgr.Trigger(ctx, TriggerRequest{IterationID: iterID, TriggerKind: ReasonHuman})
	if err != nil || tr2.Action != "started" || tr2.RunNo != 2 {
		t.Fatalf("expected run #2 started after real task completion, got %+v err=%v", tr2, err)
	}
	if len(topics.openCalls) != 2 {
		t.Fatalf("expected 2 manager calls after real task completion, got %d", len(topics.openCalls))
	}

	// Submit run #2 (no plan changes) and verify re-evaluate skips again with 2 total calls.
	payload2, _ := json.Marshal(SubmitRetrospectiveInput{
		Summary:          "Completed T3",
		AccomplishedJson: `["T3 done"]`,
		BlockersJson:     `[]`,
		DecisionsJson:    `[]`,
		NextStepsJson:    `["Done"]`,
		InputTokens:      60,
		OutputTokens:     40,
	})
	if _, err := mgr.HandleSubmitRetrospective(ctx, payload2, gatewayplugin.SessionActionContext{
		Topic: tr2.TopicID,
		Agent: "manager-a",
	}); err != nil {
		t.Fatalf("submit run #2: %v", err)
	}
	resAfterRun2, err := mgr.Trigger(ctx, TriggerRequest{IterationID: iterID, TriggerKind: ReasonHuman})
	if err != nil || !resAfterRun2.Skipped || resAfterRun2.SkipReason != "nothing_new" {
		t.Fatalf("expected nothing_new after run #2, got %+v err=%v", resAfterRun2, err)
	}
	if len(topics.openCalls) != 2 {
		t.Fatalf("expected total manager calls to stay 2, got %d", len(topics.openCalls))
	}
}
