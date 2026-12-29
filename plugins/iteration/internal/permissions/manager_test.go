package permissions

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"path/filepath"
	"sync"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/recovery"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

type fakeTopicsClient struct {
	mu      sync.Mutex
	topics  map[string]gatewayplugin.GetTopicResult
	sent    []gatewayplugin.SendTopicMessageParams
	revoked []gatewayplugin.SetTopicToolsParams
}

func newFakeTopicsClient() *fakeTopicsClient {
	return &fakeTopicsClient{
		topics: make(map[string]gatewayplugin.GetTopicResult),
	}
}

func (f *fakeTopicsClient) OpenWorkSession(_ context.Context, _ gatewayplugin.OpenWorkSessionParams) (gatewayplugin.OpenWorkSessionResult, error) {
	return gatewayplugin.OpenWorkSessionResult{}, nil
}

func (f *fakeTopicsClient) SendTopicMessage(_ context.Context, p gatewayplugin.SendTopicMessageParams) (gatewayplugin.SendTopicMessageResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sent = append(f.sent, p)
	return gatewayplugin.SendTopicMessageResult{TopicID: p.TopicID, TurnID: "turn-rem"}, nil
}

func (f *fakeTopicsClient) GetTopic(_ context.Context, p gatewayplugin.GetTopicParams) (gatewayplugin.GetTopicResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if res, ok := f.topics[p.TopicID]; ok {
		return res, nil
	}
	return gatewayplugin.GetTopicResult{Topic: gatewayplugin.TopicSummary{TopicID: p.TopicID}}, nil
}

func (f *fakeTopicsClient) GetTopicTurn(_ context.Context, _ gatewayplugin.GetTopicTurnParams) (gatewayplugin.GetTopicTurnResult, error) {
	return gatewayplugin.GetTopicTurnResult{}, nil
}

func (f *fakeTopicsClient) ListTopics(_ context.Context, _ gatewayplugin.ListTopicsParams) (gatewayplugin.ListTopicsResult, error) {
	return gatewayplugin.ListTopicsResult{}, nil
}

func (f *fakeTopicsClient) SetTopicTools(_ context.Context, p gatewayplugin.SetTopicToolsParams) (gatewayplugin.SetTopicToolsResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.revoked = append(f.revoked, p)
	return gatewayplugin.SetTopicToolsResult{TopicID: p.TopicID, Tools: p.Tools}, nil
}

func (f *fakeTopicsClient) CloseTopic(_ context.Context, p gatewayplugin.CloseTopicParams) (gatewayplugin.CloseTopicResult, error) {
	return gatewayplugin.CloseTopicResult{TopicID: p.TopicID, Closed: true}, nil
}

func (f *fakeTopicsClient) ControlTopic(_ context.Context, p gatewayplugin.ControlTopicParams) (gatewayplugin.ControlTopicResult, error) {
	return gatewayplugin.ControlTopicResult{Topic: gatewayplugin.TopicSummary{TopicID: p.TopicID}}, nil
}

func (f *fakeTopicsClient) ResetTopicSession(_ context.Context, p gatewayplugin.ResetTopicSessionParams) (gatewayplugin.ResetTopicSessionResult, error) {
	return gatewayplugin.ResetTopicSessionResult{Topic: gatewayplugin.TopicSummary{TopicID: p.TopicID}}, nil
}

func openTestStore(t *testing.T) *store.Store {
	t.Helper()
	st, err := store.Open(context.Background(), filepath.Join(t.TempDir(), "iter.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func seedRunningAttempt(t *testing.T, st *store.Store, iterID, taskID, topicID string) store.AttemptSession {
	t.Helper()
	ctx := context.Background()
	if _, err := st.GetIteration(ctx, iterID); errors.Is(err, domain.ErrNotFound) {
		if _, err := st.CreateIteration(ctx, domain.Iteration{
			ID:               iterID,
			Title:            "Perm Test",
			Status:           domain.IterationRunning,
			MaxConcurrency:   1,
			VerificationMode: domain.VerifyNone,
		}, "evt-iter-"+iterID, "human"); err != nil {
			t.Fatalf("create iteration: %v", err)
		}
	}
	if _, _, err := st.CreateTask(ctx, domain.Task{
		IterationID: iterID,
		ID:          taskID,
		Title:       "Task " + taskID,
		Source:      domain.SourceManual,
		Kind:        domain.TaskKindComplete,
		Status:      domain.TaskQueued,
	}, "evt-task-"+taskID, "human"); err != nil {
		t.Fatalf("create task: %v", err)
	}
	var claim store.DispatchClaim
	if err := st.WithTx(ctx, func(tx *sql.Tx) error {
		var cErr error
			claim, cErr = st.CreateDispatchClaimTx(ctx, tx, store.CreateDispatchClaimInput{
				IterationID: iterID,
				TaskID:      taskID,
				AgentID:     "worker-a",
				Actor:       "plugin:iteration",
			})
		return cErr
	}); err != nil {
		t.Fatalf("claim task: %v", err)
	}
	if _, _, err := st.CreateAttempt(ctx, domain.TaskAttempt{
		IterationID: iterID,
		TaskID:      taskID,
		AttemptNo:   1,
		Role:        domain.RoleWorker,
		AgentID:     "worker-a",
		Status:      domain.AttemptStarting,
		OperationID: "op-att-" + taskID,
	}, "evt-att-"+taskID, "plugin:iteration"); err != nil {
		t.Fatalf("create attempt: %v", err)
	}
	sess, _, err := st.CreateAttemptSession(ctx, store.AttemptSession{
		IterationID:     iterID,
		TaskID:          taskID,
		AttemptNo:       1,
		AgentID:         "worker-a",
		TopicKey:        "iter:" + iterID + ":task:" + taskID + ":a1",
		OpenOperationID: "op-sess-" + taskID,
		State:           store.SessionStateOpening,
	})
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	sess, err = st.BindAttemptSessionTopic(ctx, iterID, taskID, 1, topicID, "turn-1", "evt-bind-"+taskID, "plugin:iteration")
	if err != nil {
		t.Fatalf("bind topic: %v", err)
	}
	if _, err := st.MarkDispatchClaimDispatched(ctx, claim.ID, 1, topicID); err != nil {
		t.Fatalf("mark dispatched: %v", err)
	}
	return sess
}

func TestPermissionWaitingYieldsSlotAndApprovalResumesToCompletion(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	seedRunningAttempt(t, st, "iter-1", "T1", "web:t:main:th-1")

	var wakes []string
	mgr := NewManager(Dependencies{
		Store: st,
		Waker: SchedulerWakerFunc(func(_ context.Context, iterID, reason string) error {
			wakes = append(wakes, iterID+":"+reason)
			return nil
		}),
	})

	pending := gatewayplugin.TopicPermissionPending{
		RequestID: "perm-001",
		TopicID:   "web:t:main:th-1",
		TurnID:    "turn-1",
		AgentID:   "worker-a",
		Summary:   "Bash: npm run build",
		AskedAt:   1000,
		ExpiresAt: 601000,
	}
	if err := mgr.HandlePermissionWaiting(ctx, pending); err != nil {
		t.Fatalf("waiting: %v", err)
	}
	// Duplicate waiting event must be idempotent (no second wake).
	if err := mgr.HandlePermissionWaiting(ctx, pending); err != nil {
		t.Fatalf("duplicate waiting: %v", err)
	}
	if len(wakes) != 1 {
		t.Fatalf("expected exactly 1 scheduler wake, got %v", wakes)
	}

	// Claim slot must be released so another task can run immediately.
	claims, err := st.ListActiveDispatchClaims(ctx, "iter-1")
	if err != nil {
		t.Fatalf("list active claims: %v", err)
	}
	if len(claims) != 0 {
		t.Fatalf("expected 0 active claims after slot yield, got %d", len(claims))
	}

	task, err := st.GetTask(ctx, "iter-1", "T1")
	if err != nil {
		t.Fatalf("get task: %v", err)
	}
	if task.Status != domain.TaskBlocked || task.WaitReason != WaitReasonWaitingPermission {
		t.Fatalf("expected task blocked(waiting_permission), got %s(%s)", task.Status, task.WaitReason)
	}

	// Human approves permission -> task automatically returns to running.
	if err := mgr.HandlePermissionResolved(ctx, gatewayplugin.TopicPermissionResolution{
		RequestID:  "perm-001",
		TopicID:    "web:t:main:th-1",
		TurnID:     "turn-1",
		AgentID:    "worker-a",
		Summary:    "Bash: npm run build",
		Outcome:    gatewayplugin.TopicPermissionOutcomeApproved,
		Scope:      gatewayplugin.TopicPermissionScopeOnce,
		AskedAt:    1000,
		ResolvedAt: 5000,
	}); err != nil {
		t.Fatalf("resolved approved: %v", err)
	}

	task, _ = st.GetTask(ctx, "iter-1", "T1")
	if task.Status != domain.TaskRunning || task.WaitReason != "" {
		t.Fatalf("expected task running after approval, got %s(%s)", task.Status, task.WaitReason)
	}

	// When the approved attempt later finishes, scheduler transitions task cleanly even though claim was yielded.
	sched := scheduler.NewManager(scheduler.Dependencies{Store: st})
	if _, err := sched.HandleAttemptFinished(ctx, execution.AttemptFinishedEvent{
		IterationID:   "iter-1",
		TaskID:        "T1",
		AttemptNo:     1,
		TopicID:       "web:t:main:th-1",
		AgentID:       "worker-a",
		State:         store.SessionStateSucceeded,
		OutcomeReason: "receipt_accepted",
	}); err != nil {
		t.Fatalf("handle finished: %v", err)
	}
	task, _ = st.GetTask(ctx, "iter-1", "T1")
	if task.Status != domain.TaskPendingAccept {
		t.Fatalf("expected task pending_accept after approved completion, got %s", task.Status)
	}
}

func TestPermissionDeniedAndTimeoutDoNotRemindReworkOrFailoverAndRequireHumanRetry(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	topics := newFakeTopicsClient()
	seedRunningAttempt(t, st, "iter-1", "T1", "web:t:main:th-deny")
	seedRunningAttempt(t, st, "iter-1", "T2", "web:t:main:th-timeout")

	now := int64(2000)
	var wakes []string
	mgr := NewManager(Dependencies{
		Store:  st,
		Topics: topics,
		Now:    func() int64 { return now },
		Waker: SchedulerWakerFunc(func(_ context.Context, iterID, reason string) error {
			wakes = append(wakes, iterID+":"+reason)
			return nil
		}),
	})
	execMgr := execution.NewManager(execution.Dependencies{
		Store:  st,
		Topics: topics,
	})

	// 1. T1 denied by human.
	_ = mgr.HandlePermissionWaiting(ctx, gatewayplugin.TopicPermissionPending{
		RequestID: "perm-deny",
		TopicID:   "web:t:main:th-deny",
		Summary:   "Bash: rm -rf build",
		AskedAt:   1000,
	})
	if err := mgr.HandlePermissionResolved(ctx, gatewayplugin.TopicPermissionResolution{
		RequestID:  "perm-deny",
		TopicID:    "web:t:main:th-deny",
		Summary:    "Bash: rm -rf build",
		Outcome:    gatewayplugin.TopicPermissionOutcomeDenied,
		AskedAt:    1000,
		ResolvedAt: 2000,
	}); err != nil {
		t.Fatalf("resolve deny: %v", err)
	}

	// Subsequent turn.ended (done) without submit_result must NOT send a reminder (never re-ask).
	turnData, _ := json.Marshal(gatewayplugin.TopicTurnRecord{
		TurnID:  "turn-1",
		TopicID: "web:t:main:th-deny",
		Status:  gatewayplugin.TopicTurnStatusDone,
	})
	if err := execMgr.HandleTopicEvent(ctx, gatewayplugin.PluginEvent{
		Source: gatewayplugin.EventSourceGatewayTopics,
		Type:   gatewayplugin.EventTopicTurnEnded,
		Object: "web:t:main:th-deny",
		Data:   turnData,
	}); err != nil {
		t.Fatalf("turn ended after deny: %v", err)
	}
	if len(topics.sent) != 0 {
		t.Fatalf("expected 0 missing-receipt reminders after permission denial, got %d", len(topics.sent))
	}

	pwDeny, err := mgr.Get(ctx, "perm-deny")
	if err != nil {
		t.Fatalf("get perm-deny: %v", err)
	}
	if !pwDeny.ReworkExempt || !pwDeny.NoFailover || pwDeny.RetryGuidance == "" {
		t.Fatalf("expected reworkExempt, noFailover, and retryGuidance on denied permission, got %+v", pwDeny)
	}

	// 2. T2 timed out at gateway deadline.
	_ = mgr.HandlePermissionWaiting(ctx, gatewayplugin.TopicPermissionPending{
		RequestID: "perm-timeout",
		TopicID:   "web:t:main:th-timeout",
		Summary:   "Edit config.yaml",
		AskedAt:   1000,
		ExpiresAt: 601000,
	})
	if err := mgr.HandlePermissionResolved(ctx, gatewayplugin.TopicPermissionResolution{
		RequestID:  "perm-timeout",
		TopicID:    "web:t:main:th-timeout",
		Summary:    "Edit config.yaml",
		Outcome:    gatewayplugin.TopicPermissionOutcomeTimeout,
		AskedAt:    1000,
		ResolvedAt: 601000,
		WaitedMs:   600000,
	}); err != nil {
		t.Fatalf("resolve timeout: %v", err)
	}

	t2, _ := st.GetTask(ctx, "iter-1", "T2")
	if t2.Status != domain.TaskBlocked || t2.WaitReason != WaitReasonPermissionTimeout {
		t.Fatalf("expected T2 blocked(permission_timeout), got %s(%s)", t2.Status, t2.WaitReason)
	}

	// Recovery classifier must NOT treat permission_timeout as transient retry or agent failover.
	cls := recovery.Classify(recovery.FailureSignal{
		TurnFailureReason: WaitReasonPermissionTimeout,
		ErrorMessage:      "No one answered this permission request within 10 minutes, so it was declined automatically.",
	})
	if cls.Class != recovery.ClassPermission || cls.SafeToRetry {
		t.Fatalf("expected permission_timeout classified as non-retryable permanent (no failover), got %+v", cls)
	}

	// 3. Non-human actors cannot retry a permission-blocked task; human actor can.
	for _, badActor := range []string{"", "manager", "worker", "agent:worker-a", "plugin:iteration", "system"} {
		if _, err := mgr.RetryBlockedTask(ctx, RetryRequest{
			IterationID: "iter-1",
			TaskID:      "T2",
			Actor:       badActor,
		}); !errors.Is(err, ErrHumanActorOnly) {
			t.Fatalf("expected ErrHumanActorOnly for actor %q, got %v", badActor, err)
		}
	}
	res, err := mgr.RetryBlockedTask(ctx, RetryRequest{
		IterationID: "iter-1",
		TaskID:      "T2",
		Actor:       "human:alice",
	})
	if err != nil || !res.Requeued || !res.Woken {
		t.Fatalf("expected human retry to succeed and wake, got res=%+v err=%v", res, err)
	}
	t2, _ = st.GetTask(ctx, "iter-1", "T2")
	if t2.Status != domain.TaskQueued || t2.WaitReason != "" {
		t.Fatalf("expected T2 queued after human retry, got %s(%s)", t2.Status, t2.WaitReason)
	}
}

func TestPermissionReconcileAcrossPluginAndGatewayRestarts(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	topics := newFakeTopicsClient()
	seedRunningAttempt(t, st, "iter-1", "T1", "web:t:main:th-still")
	seedRunningAttempt(t, st, "iter-1", "T2", "web:t:main:th-gwrestart")
	seedRunningAttempt(t, st, "iter-1", "T3", "web:t:main:th-missed")

	now := int64(50_000)
	mgr := NewManager(Dependencies{
		Store:  st,
		Topics: topics,
		Now:    func() int64 { return now },
	})

	// T1: waiting before plugin restart, still pending on gateway after plugin restart.
	_ = mgr.HandlePermissionWaiting(ctx, gatewayplugin.TopicPermissionPending{
		RequestID: "perm-still",
		TopicID:   "web:t:main:th-still",
		Summary:   "Bash: git status",
		AskedAt:   10_000,
		ExpiresAt: 610_000,
	})
	topics.topics["web:t:main:th-still"] = gatewayplugin.GetTopicResult{
		Topic: gatewayplugin.TopicSummary{
			TopicID: "web:t:main:th-still",
			Busy:    true,
			PendingPermission: &gatewayplugin.TopicPermissionPending{
				RequestID: "perm-still",
				TopicID:   "web:t:main:th-still",
				Summary:   "Bash: git status",
				AskedAt:   10_000,
				ExpiresAt: 610_000,
			},
		},
	}

	// T2: waiting before gateway restart; after gateway restart, pendingPermission is gone and topic is not busy.
	_ = mgr.HandlePermissionWaiting(ctx, gatewayplugin.TopicPermissionPending{
		RequestID: "perm-gwrestart",
		TopicID:   "web:t:main:th-gwrestart",
		Summary:   "Write deploy.txt",
		AskedAt:   10_000,
		ExpiresAt: 610_000,
	})
	topics.topics["web:t:main:th-gwrestart"] = gatewayplugin.GetTopicResult{
		Topic: gatewayplugin.TopicSummary{
			TopicID: "web:t:main:th-gwrestart",
			Busy:    false,
		},
	}

	// T3: gateway started waiting while plugin was crashed (event missed); reconcile discovers it via topics.get.
	topics.topics["web:t:main:th-missed"] = gatewayplugin.GetTopicResult{
		Topic: gatewayplugin.TopicSummary{
			TopicID: "web:t:main:th-missed",
			Busy:    true,
			PendingPermission: &gatewayplugin.TopicPermissionPending{
				RequestID: "perm-missed",
				TopicID:   "web:t:main:th-missed",
				Summary:   "Bash: ls -la",
				AskedAt:   45_000,
				ExpiresAt: 645_000,
			},
		},
	}

	report, err := mgr.Reconcile(ctx)
	if err != nil {
		t.Fatalf("reconcile: %v", err)
	}
	if report.StillWaiting != 1 || report.ResolvedInterrupted != 1 || report.RecoveredWaiting != 1 || report.Errors != 0 {
		t.Fatalf("unexpected reconcile report: %+v", report)
	}

	// T1 still waiting (not re-asked).
	w1, _ := mgr.Get(ctx, "perm-still")
	if w1.Status != store.PermissionWaitWaiting {
		t.Fatalf("expected perm-still to remain waiting, got %s", w1.Status)
	}
	// T2's card went down with the gateway: written down as that, and the session is free to ask again.
	w2, _ := mgr.Get(ctx, "perm-gwrestart")
	if w2.Status != store.PermissionWaitInterrupted || w2.Reason != ReasonNoAnswerWhileDown {
		t.Fatalf("expected perm-gwrestart interrupted, got %+v", w2)
	}
	t2, _ := st.GetTask(ctx, "iter-1", "T2")
	if t2.Status != domain.TaskRunning || t2.WaitReason != "" {
		t.Fatalf("expected T2 back with its session, got %s(%s)", t2.Status, t2.WaitReason)
	}
	// T3 discovered as waiting and blocked.
	t3, _ := st.GetTask(ctx, "iter-1", "T3")
	if t3.Status != domain.TaskBlocked || t3.WaitReason != WaitReasonWaitingPermission {
		t.Fatalf("expected T3 blocked(waiting_permission), got %s(%s)", t3.Status, t3.WaitReason)
	}
	if len(topics.sent) != 0 {
		t.Fatalf("expected 0 messages sent during reconcile, got %d", len(topics.sent))
	}
}

// Nobody tapped anything while the gateway was down. Whatever the session is found doing afterwards, the record of the
// old request must not say that a person allowed it (docs/security-invariants.md, 1).
func TestARequestNobodyAnsweredIsNeverRecordedAsApproved(t *testing.T) {
	ctx := context.Background()
	for _, tc := range []struct {
		name string
		now  int64
		live gatewayplugin.TopicSummary
		done bool
	}{
		{name: "the session is at work again", now: 50_000, live: gatewayplugin.TopicSummary{Busy: true}},
		{name: "the session is idle", now: 50_000},
		{name: "its time ran out meanwhile", now: 9_000_000},
		{name: "the session has handed in meanwhile", now: 50_000, done: true},
		{name: "a new request is up", now: 50_000, live: gatewayplugin.TopicSummary{Busy: true, PendingPermission: &gatewayplugin.TopicPermissionPending{
			RequestID: "perm-new", TopicID: "web:t:main:th-1", Summary: "Bash: rm -rf build", AskedAt: 40_000,
		}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := openTestStore(t)
			topics := newFakeTopicsClient()
			seedRunningAttempt(t, st, "iter-1", "T1", "web:t:main:th-1")
			mgr := NewManager(Dependencies{Store: st, Topics: topics, Now: func() int64 { return tc.now }})
			if err := mgr.HandlePermissionWaiting(ctx, gatewayplugin.TopicPermissionPending{
				RequestID: "perm-old", TopicID: "web:t:main:th-1", Summary: "Bash: rm -rf build", AskedAt: 10_000, ExpiresAt: 610_000,
			}); err != nil {
				t.Fatal(err)
			}
			if tc.done {
				if _, _, err := st.RecordAttemptReceipt(ctx, store.RecordAttemptReceiptInput{
					IterationID: "iter-1", TaskID: "T1", AttemptNo: 1, ReceiptKey: "r1", Fingerprint: "f", TopicID: "web:t:main:th-1",
					AgentID: "worker", Status: "succeeded", Summary: "done", ArtifactRefsJSON: "[]", Actor: "agent",
				}); err != nil {
					t.Fatal(err)
				}
			}
			tc.live.TopicID = "web:t:main:th-1"
			topics.topics["web:t:main:th-1"] = gatewayplugin.GetTopicResult{Topic: tc.live}
			if _, err := mgr.Reconcile(ctx); err != nil {
				t.Fatal(err)
			}
			old, err := mgr.Get(ctx, "perm-old")
			if err != nil || old.Status != store.PermissionWaitInterrupted || old.Reason != ReasonNoAnswerWhileDown {
				t.Fatalf("old request: %+v, %v", old, err)
			}
			waiting, _ := mgr.List(ctx, "iter-1", "", store.PermissionWaitWaiting)
			task, _ := st.GetTask(ctx, "iter-1", "T1")
			if tc.live.PendingPermission != nil {
				if len(waiting) != 1 || waiting[0].RequestID != "perm-new" || task.WaitReason != WaitReasonWaitingPermission {
					t.Fatalf("new request: %+v, task %s(%s)", waiting, task.Status, task.WaitReason)
				}
			} else if len(waiting) != 0 || task.Status == domain.TaskBlocked {
				t.Fatalf("waiting %+v, task %s(%s)", waiting, task.Status, task.WaitReason)
			}
		})
	}
}

// The person answers while the plugin starts: it finds nothing pending any more, and then hears the answer. That is what
// is written down. What the gateway tells later about a request that has its answer changes nothing.
func TestAnAnswerThatWasOnItsWayWhileThePluginStartedCounts(t *testing.T) {
	ctx := context.Background()
	for outcome, want := range map[gatewayplugin.TopicPermissionOutcome]store.PermissionWaitStatus{
		gatewayplugin.TopicPermissionOutcomeApproved: store.PermissionWaitApproved,
		gatewayplugin.TopicPermissionOutcomeDenied:   store.PermissionWaitDenied,
	} {
		st := openTestStore(t)
		topics := newFakeTopicsClient()
		seedRunningAttempt(t, st, "iter-1", "T1", "web:t:main:th-1")
		mgr := NewManager(Dependencies{Store: st, Topics: topics, Now: func() int64 { return 50_000 }})
		if err := mgr.HandlePermissionWaiting(ctx, gatewayplugin.TopicPermissionPending{RequestID: "p", TopicID: "web:t:main:th-1", Summary: "Bash: make", AskedAt: 10_000, ExpiresAt: 610_000}); err != nil {
			t.Fatal(err)
		}
		topics.topics["web:t:main:th-1"] = gatewayplugin.GetTopicResult{Topic: gatewayplugin.TopicSummary{TopicID: "web:t:main:th-1", Busy: true}}
		if _, err := mgr.Reconcile(ctx); err != nil {
			t.Fatal(err)
		}
		tell := func(o gatewayplugin.TopicPermissionOutcome) {
			t.Helper()
			if err := mgr.HandlePermissionResolved(ctx, gatewayplugin.TopicPermissionResolution{RequestID: "p", TopicID: "web:t:main:th-1", Outcome: o, AskedAt: 10_000, ResolvedAt: 49_000}); err != nil {
				t.Fatal(err)
			}
			if got, err := mgr.Get(ctx, "p"); err != nil || got.Status != want {
				t.Fatalf("answered %s, on record %s, %v", outcome, got.Status, err)
			}
		}
		tell(outcome)
		tell(gatewayplugin.TopicPermissionOutcomeCancelled)
		if task, err := st.GetTask(ctx, "iter-1", "T1"); err != nil || (task.Status == domain.TaskBlocked) != (want == store.PermissionWaitDenied) {
			t.Fatalf("answered %s, task %s(%s), %v", outcome, task.Status, task.WaitReason, err)
		}
	}
}
