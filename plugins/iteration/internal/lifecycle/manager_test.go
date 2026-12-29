package lifecycle

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"sync"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
	"github.com/noir017/fleetherd/sdk/go/memory"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/itermemory"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/sources"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
	"github.com/noir017/fleetherd/plugins/iteration/internal/worktree"
)

type fakeTopics struct {
	mu           sync.Mutex
	topics       map[string]gatewayplugin.TopicSummary
	controlCalls []gatewayplugin.ControlTopicParams
	sendCalls    []gatewayplugin.SendTopicMessageParams
	toolCalls    []gatewayplugin.SetTopicToolsParams
}

func newFakeTopics() *fakeTopics {
	return &fakeTopics{topics: make(map[string]gatewayplugin.TopicSummary)}
}

func (f *fakeTopics) set(t gatewayplugin.TopicSummary) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.topics[t.TopicID] = t
}

func (f *fakeTopics) GetTopic(_ context.Context, p gatewayplugin.GetTopicParams) (gatewayplugin.GetTopicResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	t, ok := f.topics[p.TopicID]
	if !ok {
		return gatewayplugin.GetTopicResult{}, errors.New("topic not found")
	}
	return gatewayplugin.GetTopicResult{Topic: t}, nil
}

func (f *fakeTopics) ControlTopic(_ context.Context, p gatewayplugin.ControlTopicParams) (gatewayplugin.ControlTopicResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.controlCalls = append(f.controlCalls, p)
	t := f.topics[p.TopicID]
	switch p.Action {
	case gatewayplugin.TopicControlActionPause:
		t.ControlStatus = gatewayplugin.TopicControlStatusPaused
		t.PausedBy = gatewayplugin.TopicControlActorPlugin
		t.Busy = false
	case gatewayplugin.TopicControlActionResume:
		t.ControlStatus = gatewayplugin.TopicControlStatusActive
		t.PausedBy = ""
	case gatewayplugin.TopicControlActionTerminate:
		t.ControlStatus = gatewayplugin.TopicControlStatusTerminated
		t.Busy = false
	}
	f.topics[p.TopicID] = t
	return gatewayplugin.ControlTopicResult{Topic: t, Changed: true}, nil
}

func (f *fakeTopics) SendTopicMessage(_ context.Context, p gatewayplugin.SendTopicMessageParams) (gatewayplugin.SendTopicMessageResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sendCalls = append(f.sendCalls, p)
	return gatewayplugin.SendTopicMessageResult{TopicID: p.TopicID, TurnID: "turn-cont"}, nil
}

func (f *fakeTopics) SetTopicTools(_ context.Context, p gatewayplugin.SetTopicToolsParams) (gatewayplugin.SetTopicToolsResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.toolCalls = append(f.toolCalls, p)
	return gatewayplugin.SetTopicToolsResult{TopicID: p.TopicID, Tools: p.Tools}, nil
}

type fakeTriggers struct {
	mu          sync.Mutex
	triggers    map[string]gatewayplugin.TriggerSummary
	deleteCalls []string
}

func newFakeTriggers() *fakeTriggers {
	return &fakeTriggers{triggers: make(map[string]gatewayplugin.TriggerSummary)}
}

func (f *fakeTriggers) add(key string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.triggers[key] = gatewayplugin.TriggerSummary{TriggerID: "trg_" + key, Key: key, State: gatewayplugin.TriggerStateActive}
}

func (f *fakeTriggers) ListTriggers(_ context.Context, _ gatewayplugin.ListTriggersParams) (gatewayplugin.ListTriggersResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]gatewayplugin.TriggerSummary, 0, len(f.triggers))
	for _, t := range f.triggers {
		out = append(out, t)
	}
	return gatewayplugin.ListTriggersResult{Triggers: out}, nil
}

func (f *fakeTriggers) DeleteTrigger(_ context.Context, p gatewayplugin.MutateTriggerParams) (gatewayplugin.DeleteTriggerResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if _, ok := f.triggers[p.Key]; !ok {
		return gatewayplugin.DeleteTriggerResult{Deleted: false}, nil
	}
	delete(f.triggers, p.Key)
	f.deleteCalls = append(f.deleteCalls, p.Key)
	return gatewayplugin.DeleteTriggerResult{Deleted: true}, nil
}

type fakeGrants struct {
	mu          sync.Mutex
	revoked     []string
	callOrder   *[]string
}

func (f *fakeGrants) RevokeScopeGrant(_ context.Context, p gatewayplugin.RevokeScopeGrantParams) (gatewayplugin.RevokeScopeGrantResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.revoked = append(f.revoked, p.GrantID)
	if f.callOrder != nil {
		*f.callOrder = append(*f.callOrder, "grant:"+p.GrantID)
	}
	return gatewayplugin.RevokeScopeGrantResult{GrantID: p.GrantID, Revoked: true}, nil
}

type fakeWorktrees struct {
	mu        sync.Mutex
	st        *store.Store
	reclaimed []string
	callOrder *[]string
}

func (f *fakeWorktrees) List(ctx context.Context, iterationID string) ([]store.TaskWorktree, error) {
	return f.st.ListWorktrees(ctx, iterationID)
}

func (f *fakeWorktrees) Reclaim(ctx context.Context, in worktree.ReclaimInput) (store.TaskWorktree, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	wt, err := f.st.GetWorktreeByAttempt(ctx, in.IterationID, in.TaskID, in.AttemptNo)
	if err != nil {
		return store.TaskWorktree{}, err
	}
	if wt.Status == store.WorktreeStatusReclaimed {
		return wt, nil
	}
	f.reclaimed = append(f.reclaimed, wt.WorktreeRel)
	if f.callOrder != nil {
		*f.callOrder = append(*f.callOrder, "worktree:"+wt.WorktreeRel)
	}
	return f.st.MarkWorktreeReclaimed(ctx, wt.ID)
}

type fakeCards struct {
	mu     sync.Mutex
	posted []gatewayplugin.PostCardParams
	closed []gatewayplugin.CloseCardParams
}

func (f *fakeCards) PostCard(_ context.Context, p gatewayplugin.PostCardParams) (gatewayplugin.PostCardResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.posted = append(f.posted, p)
	return gatewayplugin.PostCardResult{
		Card: gatewayplugin.CardSummary{CardID: "card_" + p.CardKey, CardKey: p.CardKey, State: gatewayplugin.CardStateOpen},
	}, nil
}

func (f *fakeCards) UpdateCard(_ context.Context, p gatewayplugin.UpdateCardParams) (gatewayplugin.GetCardResult, error) {
	return gatewayplugin.GetCardResult{Card: gatewayplugin.CardSummary{CardID: p.CardID}}, nil
}

func (f *fakeCards) CloseCard(_ context.Context, p gatewayplugin.CloseCardParams) (gatewayplugin.GetCardResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.closed = append(f.closed, p)
	return gatewayplugin.GetCardResult{Card: gatewayplugin.CardSummary{CardID: p.CardID, State: p.State}}, nil
}

type fakeWaker struct {
	mu    sync.Mutex
	calls []scheduler.WakeRequest
}

func (f *fakeWaker) Wake(_ context.Context, req scheduler.WakeRequest) (scheduler.WakeResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, req)
	return scheduler.WakeResult{IterationID: req.IterationID, Reason: req.Reason}, nil
}

func openTestEnv(t *testing.T) (*store.Store, *itermemory.Manager, *fakeTopics, *fakeTriggers, *fakeGrants, *fakeWorktrees, *fakeCards, *fakeWaker, *Manager, *time.Time) {
	t.Helper()
	dir := t.TempDir()
	now := time.Date(2026, 12, 29, 12, 0, 0, 0, time.UTC)
	nowFn := func() time.Time { return now }

	st, err := store.Open(context.Background(), dir, store.Options{Now: nowFn})
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	memStore, err := memory.Open(context.Background(), dir, memory.Options{Now: nowFn})
	if err != nil {
		t.Fatalf("open memory: %v", err)
	}
	t.Cleanup(func() { _ = memStore.Close() })
	memMgr := itermemory.NewManager(st, memStore)

	topics := newFakeTopics()
	triggers := newFakeTriggers()
	grants := &fakeGrants{}
	wts := &fakeWorktrees{st: st}
	cards := &fakeCards{}
	waker := &fakeWaker{}

	mgr := NewManager(Dependencies{
		Store:     st,
		Topics:    topics,
		Triggers:  triggers,
		Grants:    grants,
		Cards:     cards,
		Worktrees: wts,
		Memory:    memMgr,
		Scheduler: waker,
		Now:       nowFn,
	})
	return st, memMgr, topics, triggers, grants, wts, cards, waker, mgr, &now
}

func seedRunningIteration(t *testing.T, st *store.Store, iterID string) {
	t.Helper()
	ctx := context.Background()
	_, err := st.CreateIteration(ctx, domain.Iteration{
		ID:               iterID,
		Title:            "Test " + iterID,
		Direction:        "ship feature",
		Status:           domain.IterationRunning,
		MaxConcurrency:   2,
		VerificationMode: domain.VerifyAll,
	}, "evt-create-"+iterID, "human")
	if err != nil {
		t.Fatalf("create iteration: %v", err)
	}
}

func seedActiveSession(t *testing.T, st *store.Store, iterID, taskID string, attemptNo int, topicID string, status domain.TaskStatus) {
	t.Helper()
	ctx := context.Background()
	_, _, err := st.CreateTask(ctx, domain.Task{
		IterationID: iterID,
		ID:          taskID,
		Title:       "Task " + taskID,
		Source:      domain.SourceManual,
		Status:      status,
	}, "evt-task-"+iterID+"-"+taskID, "human")
	if err != nil {
		t.Fatalf("create task %s: %v", taskID, err)
	}
	_, _, err = st.CreateAttempt(ctx, domain.TaskAttempt{
		IterationID: iterID,
		TaskID:      taskID,
		AttemptNo:   attemptNo,
		Role:        domain.RoleWorker,
		AgentID:     "worker-a",
		Status:      domain.AttemptRunning,
		SessionID:   topicID,
		OperationID: "op-att-" + iterID + "-" + taskID,
	}, "evt-att-"+iterID+"-"+taskID, "plugin:iteration")
	if err != nil {
		t.Fatalf("create attempt: %v", err)
	}
	_, _, err = st.CreateAttemptSession(ctx, store.AttemptSession{
		IterationID:     iterID,
		TaskID:          taskID,
		AttemptNo:       attemptNo,
		TopicKey:        "key:" + iterID + ":" + taskID,
		TopicID:         topicID,
		AgentID:         "worker-a",
		Host:            "local",
		Cwd:             "/tmp/repo/.worktrees/iter-" + iterID + "-" + taskID + "-a1",
		WorktreeRelPath: ".worktrees/iter-" + iterID + "-" + taskID + "-a1",
		OpenOperationID: "op-open-" + iterID + "-" + taskID,
		State:           store.SessionStateRunning,
		ControlStatus:   "active",
	})
	if err != nil {
		t.Fatalf("create attempt session: %v", err)
	}
}

func TestHumanOnlyRestriction(t *testing.T) {
	st, _, topics, _, _, _, _, waker, mgr, _ := openTestEnv(t)
	ctx := context.Background()
	seedRunningIteration(t, st, "iter-auth")

	nonHumans := []string{"", "manager", "manager:main", "agent:main", "worker:a", "reviewer:b", "plugin:iteration", "system:cron"}
	for _, actor := range nonHumans {
		if _, err := mgr.PauseScheduling(ctx, PauseRequest{IterationID: "iter-auth", Actor: actor}); !errors.Is(err, ErrHumanActorRequired) {
			t.Fatalf("PauseScheduling(%q): want ErrHumanActorRequired, got %v", actor, err)
		}
		if _, err := mgr.PauseImmediate(ctx, PauseRequest{IterationID: "iter-auth", Actor: actor}); !errors.Is(err, ErrHumanActorRequired) {
			t.Fatalf("PauseImmediate(%q): want ErrHumanActorRequired, got %v", actor, err)
		}
		if _, err := mgr.Resume(ctx, ResumeRequest{IterationID: "iter-auth", Actor: actor}); !errors.Is(err, ErrHumanActorRequired) {
			t.Fatalf("Resume(%q): want ErrHumanActorRequired, got %v", actor, err)
		}
		if _, err := mgr.RequestConfirmation(ctx, ConfirmRequest{IterationID: "iter-auth", Action: store.ConfirmActionTerminate, Actor: actor}); !errors.Is(err, ErrHumanActorRequired) {
			t.Fatalf("RequestConfirmation(%q): want ErrHumanActorRequired, got %v", actor, err)
		}
		if _, err := mgr.Terminate(ctx, TerminateRequest{IterationID: "iter-auth", Actor: actor, Confirmed: true, ConfirmationID: "x"}); !errors.Is(err, ErrHumanActorRequired) {
			t.Fatalf("Terminate(%q): want ErrHumanActorRequired, got %v", actor, err)
		}
		if _, err := mgr.Delete(ctx, DeleteRequest{IterationID: "iter-auth", Actor: actor, Confirmed: true, ConfirmationID: "x"}); !errors.Is(err, ErrHumanActorRequired) {
			t.Fatalf("Delete(%q): want ErrHumanActorRequired, got %v", actor, err)
		}
	}

	// Verify 0 side effects and status unchanged.
	it, _ := st.GetIteration(ctx, "iter-auth")
	if it.Status != domain.IterationRunning {
		t.Fatalf("expected iteration still running, got %s", it.Status)
	}
	if len(topics.controlCalls) != 0 || len(waker.calls) != 0 {
		t.Fatalf("expected 0 side effects, got control=%d wakes=%d", len(topics.controlCalls), len(waker.calls))
	}
}

func TestPauseSchedulingAllowsInFlightAndBlocksNewDispatch(t *testing.T) {
	st, _, topics, _, _, _, _, waker, mgr, _ := openTestEnv(t)
	ctx := context.Background()
	seedRunningIteration(t, st, "iter-ps")
	seedActiveSession(t, st, "iter-ps", "T1", 1, "topic-t1", domain.TaskRunning)
	topics.set(gatewayplugin.TopicSummary{TopicID: "topic-t1", ControlStatus: gatewayplugin.TopicControlStatusActive, Busy: true})

	// Pause scheduling: 0 topic pauses, 0 worktree reclaims.
	res, err := mgr.PauseScheduling(ctx, PauseRequest{IterationID: "iter-ps", Actor: "alice", Reason: "drain"})
	if err != nil {
		t.Fatalf("PauseScheduling: %v", err)
	}
	if !res.Changed || res.Status != domain.IterationPausedScheduling {
		t.Fatalf("unexpected result: %+v", res)
	}
	if res.SideEffects != (SideEffects{}) || len(topics.controlCalls) != 0 {
		t.Fatalf("pause_scheduling must have 0 side effects, got %+v controlCalls=%d", res.SideEffects, len(topics.controlCalls))
	}

	// Idempotent repeat has 0 side effects.
	res2, err := mgr.PauseScheduling(ctx, PauseRequest{IterationID: "iter-ps", Actor: "alice"})
	if err != nil || res2.Changed {
		t.Fatalf("repeat PauseScheduling: changed=%v err=%v", res2.Changed, err)
	}

	// DispatchGate blocks new dispatch while paused_scheduling.
	it, _ := st.GetIteration(ctx, "iter-ps")
	dec, err := mgr.DispatchGate().Check(ctx, scheduler.DispatchGateContext{Iteration: it})
	if err != nil || dec.Allow {
		t.Fatalf("expected DispatchGate to deny paused_scheduling, got allow=%v err=%v", dec.Allow, err)
	}

	// In-flight task can still submit its result normally!
	execMgr := execution.NewManager(execution.Dependencies{Store: st})
	rawParams, _ := json.Marshal(map[string]any{"status": "succeeded", "summary": "finished cleanly"})
	subRes, err := execMgr.HandleSubmitResult(ctx, rawParams, gatewayplugin.SessionActionContext{
		Conversation: "topic-t1",
		Agent:        "worker-a",
	})
	if err != nil || !subRes.Accepted {
		t.Fatalf("in-flight submit_result during paused_scheduling must succeed, got res=%+v err=%v", subRes, err)
	}

	// Resume transitions back to running and wakes scheduler exactly once (0 topic resumes).
	resumed, err := mgr.Resume(ctx, ResumeRequest{IterationID: "iter-ps", Actor: "alice"})
	if err != nil {
		t.Fatalf("Resume: %v", err)
	}
	if !resumed.Changed || resumed.Status != domain.IterationRunning {
		t.Fatalf("unexpected resume result: %+v", resumed)
	}
	if resumed.SideEffects.TopicsResumed != 0 || resumed.SideEffects.ContinueMessages != 0 || resumed.SideEffects.SchedulerWakes != 1 {
		t.Fatalf("unexpected resume side effects: %+v", resumed.SideEffects)
	}
	if len(waker.calls) != 1 {
		t.Fatalf("expected 1 scheduler wake, got %d", len(waker.calls))
	}
}

func TestPauseImmediateAndSelectiveResumePreservesHumanControl(t *testing.T) {
	st, _, topics, _, _, wts, _, waker, mgr, _ := openTestEnv(t)
	ctx := context.Background()
	seedRunningIteration(t, st, "iter-pi")

	// 4 sessions:
	// T1: active (paused by iteration -> resumed + continued)
	// T2: already paused by human (skipped on pause -> untouched on resume)
	// T3: already taken over by human (skipped on pause -> untouched on resume)
	// T4: active on pause (paused by iteration), then human takes over during pause -> untouched on resume
	seedActiveSession(t, st, "iter-pi", "T1", 1, "topic-1", domain.TaskRunning)
	seedActiveSession(t, st, "iter-pi", "T2", 1, "topic-2", domain.TaskRunning)
	seedActiveSession(t, st, "iter-pi", "T3", 1, "topic-3", domain.TaskRunning)
	seedActiveSession(t, st, "iter-pi", "T4", 1, "topic-4", domain.TaskRunning)

	topics.set(gatewayplugin.TopicSummary{TopicID: "topic-1", ControlStatus: gatewayplugin.TopicControlStatusActive, Busy: true})
	topics.set(gatewayplugin.TopicSummary{TopicID: "topic-2", ControlStatus: gatewayplugin.TopicControlStatusPaused, PausedBy: gatewayplugin.TopicControlActorHuman})
	topics.set(gatewayplugin.TopicSummary{TopicID: "topic-3", ControlStatus: gatewayplugin.TopicControlStatusTakenOver})
	topics.set(gatewayplugin.TopicSummary{TopicID: "topic-4", ControlStatus: gatewayplugin.TopicControlStatusActive, Busy: true})

	// Immediate pause: only topic-1 and topic-4 should receive ControlTopic(pause).
	pRes, err := mgr.PauseImmediate(ctx, PauseRequest{IterationID: "iter-pi", Actor: "alice", Reason: "stop now"})
	if err != nil {
		t.Fatalf("PauseImmediate: %v", err)
	}
	if !pRes.Changed || pRes.Status != domain.IterationPausedImmediate {
		t.Fatalf("unexpected pause result: %+v", pRes)
	}
	if pRes.SideEffects.TopicsPaused != 2 || pRes.SideEffects.WorktreesReclaimed != 0 || pRes.SideEffects.ClaimsReleased != 0 {
		t.Fatalf("unexpected pause side effects: %+v", pRes.SideEffects)
	}
	if len(topics.controlCalls) != 2 {
		t.Fatalf("expected exactly 2 ControlTopic(pause) calls, got %d", len(topics.controlCalls))
	}
	if len(wts.reclaimed) != 0 {
		t.Fatalf("expected 0 worktree reclaims during immediate pause, got %d", len(wts.reclaimed))
	}

	// Repeat immediate pause -> 0 extra side effects.
	pRes2, err := mgr.PauseImmediate(ctx, PauseRequest{IterationID: "iter-pi", Actor: "alice"})
	if err != nil || pRes2.Changed || len(topics.controlCalls) != 2 {
		t.Fatalf("repeat PauseImmediate should be no-op, changed=%v calls=%d err=%v", pRes2.Changed, len(topics.controlCalls), err)
	}

	// Simulate human taking over topic-4 while iteration is paused.
	topics.set(gatewayplugin.TopicSummary{TopicID: "topic-4", ControlStatus: gatewayplugin.TopicControlStatusTakenOver})

	// Resume: ONLY topic-1 should be resumed + sent 1 continuation message!
	rRes, err := mgr.Resume(ctx, ResumeRequest{IterationID: "iter-pi", Actor: "alice"})
	if err != nil {
		t.Fatalf("Resume: %v", err)
	}
	if !rRes.Changed || rRes.Status != domain.IterationRunning {
		t.Fatalf("unexpected resume result: %+v", rRes)
	}
	if rRes.SideEffects.TopicsResumed != 1 || rRes.SideEffects.ContinueMessages != 1 || rRes.SideEffects.SchedulerWakes != 1 {
		t.Fatalf("unexpected resume side effects: %+v", rRes.SideEffects)
	}
	if len(topics.sendCalls) != 1 || topics.sendCalls[0].TopicID != "topic-1" {
		t.Fatalf("expected exactly 1 continue message to topic-1, got %+v", topics.sendCalls)
	}
	// Verify topic-2 and topic-3 and topic-4 still belong to human.
	t2, _ := topics.GetTopic(ctx, gatewayplugin.GetTopicParams{TopicID: "topic-2"})
	t3, _ := topics.GetTopic(ctx, gatewayplugin.GetTopicParams{TopicID: "topic-3"})
	t4, _ := topics.GetTopic(ctx, gatewayplugin.GetTopicParams{TopicID: "topic-4"})
	if t2.Topic.ControlStatus != gatewayplugin.TopicControlStatusPaused || t2.Topic.PausedBy != gatewayplugin.TopicControlActorHuman {
		t.Fatalf("topic-2 human pause was altered: %+v", t2.Topic)
	}
	if t3.Topic.ControlStatus != gatewayplugin.TopicControlStatusTakenOver || t4.Topic.ControlStatus != gatewayplugin.TopicControlStatusTakenOver {
		t.Fatalf("human takeover altered: t3=%s t4=%s", t3.Topic.ControlStatus, t4.Topic.ControlStatus)
	}
	if len(waker.calls) != 1 {
		t.Fatalf("expected 1 scheduler wake, got %d", len(waker.calls))
	}

	// Repeat resume -> 0 extra side effects.
	rRes2, err := mgr.Resume(ctx, ResumeRequest{IterationID: "iter-pi", Actor: "alice"})
	if err != nil || rRes2.Changed || len(topics.sendCalls) != 1 || len(waker.calls) != 1 {
		t.Fatalf("repeat Resume should be no-op")
	}
}

func TestTerminateRequiresConfirmationStopsEverythingReclaimsWorktreesRejectsLateResults(t *testing.T) {
	st, memMgr, topics, triggers, grants, wts, _, _, mgr, now := openTestEnv(t)
	ctx := context.Background()
	seedRunningIteration(t, st, "iter-term")

	var order []string
	grants.callOrder = &order
	wts.callOrder = &order

	// Dispatch config with grantId.
	_, err := st.SaveDispatchConfig(ctx, store.DispatchConfig{
		IterationID: "iter-term",
		GrantID:     "grant-1",
	})
	if err != nil {
		t.Fatalf("save dispatch config: %v", err)
	}

	// Tasks: T1 accepted (must stay), T2 running with active session + worktree, T3 queued (must cancel).
	_, _, _ = st.CreateTask(ctx, domain.Task{
		IterationID: "iter-term", ID: "T1", Title: "Done", Source: domain.SourceManual, Status: domain.TaskAccepted,
	}, "evt-t1", "human")
	seedActiveSession(t, st, "iter-term", "T2", 1, "topic-t2", domain.TaskRunning)
	topics.set(gatewayplugin.TopicSummary{TopicID: "topic-t2", ControlStatus: gatewayplugin.TopicControlStatusActive, Busy: true})
	_, _, _ = st.CreateTask(ctx, domain.Task{
		IterationID: "iter-term", ID: "T3", Title: "Queued", Source: domain.SourceManual, Status: domain.TaskQueued,
	}, "evt-t3", "human")

	// Active managed worktree for T2.
	_, err = st.CreateWorktree(ctx, store.TaskWorktree{
		ID:          "wt-1",
		IterationID: "iter-term",
		TaskID:      "T2",
		AttemptNo:   1,
		Host:        "local",
		RepoRoot:    "/tmp/repo",
		WorktreeRel: ".worktrees/iter-term-T2-a1",
		Branch:      "iter/iter-term/T2/a1",
		BaseRef:     "HEAD",
		Status:      store.WorktreeStatusActive,
	})
	if err != nil {
		t.Fatalf("create worktree: %v", err)
	}

	// Schedule rule + gateway triggers (schedule + recovery).
	schedKey := sources.ScheduleTriggerKey("iter-term", "rule-1")
	err = st.WithTx(ctx, func(tx *sql.Tx) error {
		_, _, uErr := st.UpsertScheduleRuleTx(ctx, tx, store.ScheduleRuleRecord{
			IterationID: "iter-term",
			ID:          "rule-1",
			Cron:        "0 * * * *",
			Mode:        "enqueue_task",
			TaskTitle:   "Scheduled",
			TriggerKey:  schedKey,
			Enabled:     true,
		})
		return uErr
	})
	if err != nil {
		t.Fatalf("upsert schedule rule: %v", err)
	}
	triggers.add(schedKey)
	triggers.add("recovery:iter-term:T2")

	// Memory note (must be preserved on terminate; only purged on delete).
	_, err = memMgr.Put(ctx, itermemory.PutRequest{
		IterationID: "iter-term",
		Actor:       itermemory.ActorHuman,
		Key:         "decision-1",
		Title:       "Keep on terminate",
		Content:     "preserve me",
	})
	if err != nil {
		t.Fatalf("put memory: %v", err)
	}

	// 1. Terminate without confirmation -> rejected, 0 side effects.
	if _, err := mgr.Terminate(ctx, TerminateRequest{IterationID: "iter-term", Actor: "alice"}); !errors.Is(err, ErrConfirmationRequired) {
		t.Fatalf("want ErrConfirmationRequired, got %v", err)
	}

	// 2. Request confirmation, test expiry handling on a separate short-lived confirmation.
	shortConf, err := mgr.RequestConfirmation(ctx, ConfirmRequest{
		IterationID: "iter-term",
		Action:      store.ConfirmActionTerminate,
		Actor:       "alice",
		TTLSeconds:  10,
	})
	if err != nil {
		t.Fatalf("RequestConfirmation: %v", err)
	}
	*now = now.Add(30 * time.Second)
	if _, err := mgr.Terminate(ctx, TerminateRequest{
		IterationID:    "iter-term",
		Actor:          "alice",
		ConfirmationID: shortConf.Confirmation.ConfirmationID,
		Confirmed:      true,
	}); !errors.Is(err, ErrConfirmationExpired) {
		t.Fatalf("want ErrConfirmationExpired, got %v", err)
	}

	// 3. Request valid confirmation and execute terminate.
	conf, err := mgr.RequestConfirmation(ctx, ConfirmRequest{
		IterationID: "iter-term",
		Action:      store.ConfirmActionTerminate,
		Actor:       "alice",
		Reason:      "no longer needed",
	})
	if err != nil {
		t.Fatalf("RequestConfirmation: %v", err)
	}
	termRes, err := mgr.Terminate(ctx, TerminateRequest{
		IterationID:    "iter-term",
		Actor:          "alice",
		ConfirmationID: conf.Confirmation.ConfirmationID,
		Confirmed:      true,
	})
	if err != nil {
		t.Fatalf("Terminate: %v", err)
	}
	if !termRes.Changed || termRes.Status != domain.IterationTerminated {
		t.Fatalf("unexpected terminate result: %+v", termRes)
	}
	// Verify exact side effects!
	if termRes.SideEffects.TopicsTerminated != 1 ||
		termRes.SideEffects.ToolsRevoked != 1 ||
		termRes.SideEffects.TriggersDeleted != 2 ||
		termRes.SideEffects.WorktreesReclaimed != 1 ||
		termRes.SideEffects.GrantsRevoked != 1 ||
		termRes.SideEffects.TasksCancelled != 2 ||
		termRes.SideEffects.MemoryPurged != 0 {
		t.Fatalf("unexpected terminate side effects: %+v", termRes.SideEffects)
	}
	// Verify worktree was reclaimed BEFORE grant was revoked!
	if len(order) != 2 || order[0] != "worktree:.worktrees/iter-term-T2-a1" || order[1] != "grant:grant-1" {
		t.Fatalf("expected worktree reclaim before grant revoke, got order=%v", order)
	}

	// Verify T1 preserved as accepted, T2 & T3 cancelled, memory preserved.
	t1, _ := st.GetTask(ctx, "iter-term", "T1")
	t2, _ := st.GetTask(ctx, "iter-term", "T2")
	t3, _ := st.GetTask(ctx, "iter-term", "T3")
	if t1.Status != domain.TaskAccepted || t2.Status != domain.TaskCancelled || t3.Status != domain.TaskCancelled {
		t.Fatalf("unexpected task statuses: T1=%s T2=%s T3=%s", t1.Status, t2.Status, t3.Status)
	}
	notes, err := memMgr.List(ctx, itermemory.ListRequest{IterationID: "iter-term"})
	if err != nil || len(notes.Notes) != 1 {
		t.Fatalf("memory must be preserved after terminate, got len=%d err=%v", len(notes.Notes), err)
	}

	// Late submit_result MUST be rejected!
	execMgr := execution.NewManager(execution.Dependencies{Store: st})
	rawParams, _ := json.Marshal(map[string]any{"status": "succeeded", "summary": "late result"})
	if _, err := execMgr.HandleSubmitResult(ctx, rawParams, gatewayplugin.SessionActionContext{
		Conversation: "topic-t2",
		Agent:        "worker-a",
	}); !errors.Is(err, execution.ErrSessionClosed) {
		t.Fatalf("late submit_result must fail with ErrSessionClosed, got %v", err)
	}

	// Late submit_verdict MUST be rejected!
	vMgr := verification.NewManager(verification.Dependencies{Store: st})
	_, _, _ = st.CreateVerificationRun(ctx, store.VerificationRun{
		IterationID: "iter-term", TaskID: "T1", VerificationNo: 1, AttemptNo: 1,
		PolicyMode: domain.VerifyAll, DecisionSource: "policy", Outcome: store.VerificationRunning,
		TopicID: "topic-v1", AgentID: "reviewer-a",
	}, "evt-v1", "system")
	rawV, _ := json.Marshal(map[string]any{"verdict": "reject", "summary": "late"})
	if _, err := vMgr.HandleSubmitVerdict(ctx, rawV, gatewayplugin.SessionActionContext{
		Conversation: "topic-v1",
		Agent:        "reviewer-a",
	}); !errors.Is(err, verification.ErrStaleVerification) {
		t.Fatalf("late submit_verdict must fail with ErrStaleVerification, got %v", err)
	}

	// Cannot revive terminated iteration via Resume or Pause.
	if _, err := mgr.Resume(ctx, ResumeRequest{IterationID: "iter-term", Actor: "alice"}); !errors.Is(err, ErrIterationTerminated) {
		t.Fatalf("Resume after terminate must fail with ErrIterationTerminated, got %v", err)
	}
	if _, err := mgr.PauseScheduling(ctx, PauseRequest{IterationID: "iter-term", Actor: "alice"}); !errors.Is(err, ErrIterationTerminated) {
		t.Fatalf("PauseScheduling after terminate must fail with ErrIterationTerminated, got %v", err)
	}

	// Repeat terminate is idempotent with 0 extra side effects.
	termRes2, err := mgr.Terminate(ctx, TerminateRequest{IterationID: "iter-term", Actor: "alice"})
	if err != nil || termRes2.Changed || termRes2.SideEffects != (SideEffects{}) {
		t.Fatalf("repeat Terminate should be idempotent no-op, got %+v err=%v", termRes2, err)
	}

	// Startup reconcile preserves terminated without reviving, and never auto-pauses running iterations.
	seedRunningIteration(t, st, "iter-still-running")
	recRep, err := mgr.ReconcileStartup(ctx)
	if err != nil {
		t.Fatalf("ReconcileStartup: %v", err)
	}
	if recRep.TerminatedChecked != 1 {
		t.Fatalf("expected 1 terminated checked, got %+v", recRep)
	}
	stillRun, _ := st.GetIteration(ctx, "iter-still-running")
	stillTerm, _ := st.GetIteration(ctx, "iter-term")
	if stillRun.Status != domain.IterationRunning || stillTerm.Status != domain.IterationTerminated {
		t.Fatalf("restart must preserve statuses: run=%s term=%s", stillRun.Status, stillTerm.Status)
	}
}

func TestDeleteTerminatesPurgesMemoryAndLeavesOtherIterationsIntact(t *testing.T) {
	st, memMgr, topics, _, _, _, cards, _, mgr, _ := openTestEnv(t)
	ctx := context.Background()
	seedRunningIteration(t, st, "iter-del")
	seedRunningIteration(t, st, "iter-keep")

	seedActiveSession(t, st, "iter-del", "T1", 1, "topic-del-1", domain.TaskRunning)
	topics.set(gatewayplugin.TopicSummary{TopicID: "topic-del-1", ControlStatus: gatewayplugin.TopicControlStatusActive, Busy: true})

	// Put memory in both iterations.
	_, _ = memMgr.Put(ctx, itermemory.PutRequest{IterationID: "iter-del", Actor: itermemory.ActorHuman, Key: "k1", Title: "Del", Content: "gone"})
	_, _ = memMgr.Put(ctx, itermemory.PutRequest{IterationID: "iter-keep", Actor: itermemory.ActorHuman, Key: "k1", Title: "Keep", Content: "stay"})

	// Request confirmation with card.
	conf, err := mgr.RequestConfirmation(ctx, ConfirmRequest{
		IterationID: "iter-del",
		Action:      store.ConfirmActionDelete,
		Actor:       "alice",
		TopicID:     "main-topic",
	})
	if err != nil || !conf.CardPosted {
		t.Fatalf("RequestConfirmation with card: posted=%v err=%v", conf.CardPosted, err)
	}
	if len(cards.posted) != 1 {
		t.Fatalf("expected 1 posted card, got %d", len(cards.posted))
	}

	// Execute delete via card.action confirm event!
	evData, _ := json.Marshal(gatewayplugin.CardActionEventData{
		CardID:   conf.Confirmation.CardID,
		ActionID: "confirm",
		Actor:    gatewayplugin.CardActor{Platform: "web", UserID: "alice"},
	})
	handled, err := mgr.HandleCardEvent(ctx, gatewayplugin.PluginEvent{
		Source: gatewayplugin.CardsEventSource,
		Type:   gatewayplugin.CardEventAction,
		Data:   evData,
	})
	if err != nil || !handled {
		t.Fatalf("HandleCardEvent confirm: handled=%v err=%v", handled, err)
	}

	// Verify iteration deleted, tombstone recorded, memory purged, other iteration untouched.
	if _, err := st.GetIteration(ctx, "iter-del"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("expected iter-del deleted, got err=%v", err)
	}
	status, err := mgr.Status(ctx, "iter-del")
	if err != nil || status.Exists || status.Tombstone == nil || status.Tombstone.FinalAction != "deleted" || !status.Tombstone.MemoryPurged {
		t.Fatalf("unexpected deleted status: %+v err=%v", status, err)
	}
	// Re-create a stub iteration with the same ID? No: verify List rejects deleted iteration AND PurgeIteration is idempotent with 0 remaining notes.
	if _, listErr := memMgr.List(ctx, itermemory.ListRequest{IterationID: "iter-del"}); !errors.Is(listErr, domain.ErrNotFound) {
		t.Fatalf("expected ErrNotFound listing memory for deleted iteration, got %v", listErr)
	}
	purgeCheck, err := memMgr.PurgeIteration(ctx, itermemory.PurgeIterationRequest{
		IterationID: "iter-del",
		Actor:       itermemory.ActorHuman,
	})
	if err != nil || purgeCheck.NotesDeleted != 0 || purgeCheck.RevisionsDeleted != 0 {
		t.Fatalf("expected 0 remaining memory notes/revisions after delete, got %+v err=%v", purgeCheck, err)
	}
	keepNotes, err := memMgr.List(ctx, itermemory.ListRequest{IterationID: "iter-keep"})
	if err != nil || len(keepNotes.Notes) != 1 {
		t.Fatalf("expected iter-keep intact (1), got %+v err=%v", keepNotes, err)
	}
	if len(cards.closed) != 1 || cards.closed[0].State != gatewayplugin.CardStateResolved {
		t.Fatalf("expected confirmation card resolved, got %+v", cards.closed)
	}

	// Idempotent replay with same operationId -> 0 side effects.
	replay, err := mgr.Delete(ctx, DeleteRequest{
		IterationID: "iter-del",
		Actor:       "alice",
		OperationID: "op-card-confirm:" + conf.Confirmation.ConfirmationID,
	})
	if err != nil || !replay.Deleted || replay.Changed || replay.SideEffects != (SideEffects{}) {
		t.Fatalf("replay Delete should be idempotent no-op, got %+v err=%v", replay, err)
	}
}
