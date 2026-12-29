package recovery

import (
	"context"
	"slices"
	"strings"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

type fakeOps struct {
	records map[string]OperationRecord
	calls   int
}

func (f *fakeOps) GetOperation(_ context.Context, opID string) (OperationRecord, error) {
	f.calls++
	if rec, ok := f.records[opID]; ok {
		return rec, nil
	}
	return OperationRecord{Status: OperationNotFound}, nil
}

type fakeTopics struct {
	topics map[string]gatewayplugin.GetTopicResult
}

func (f *fakeTopics) OpenWorkSession(context.Context, gatewayplugin.OpenWorkSessionParams) (gatewayplugin.OpenWorkSessionResult, error) {
	return gatewayplugin.OpenWorkSessionResult{}, nil
}
func (f *fakeTopics) SendTopicMessage(context.Context, gatewayplugin.SendTopicMessageParams) (gatewayplugin.SendTopicMessageResult, error) {
	return gatewayplugin.SendTopicMessageResult{}, nil
}
func (f *fakeTopics) GetTopic(_ context.Context, params gatewayplugin.GetTopicParams) (gatewayplugin.GetTopicResult, error) {
	if r, ok := f.topics[params.TopicID]; ok {
		return r, nil
	}
	return gatewayplugin.GetTopicResult{}, domain.ErrNotFound
}
func (f *fakeTopics) GetTopicTurn(context.Context, gatewayplugin.GetTopicTurnParams) (gatewayplugin.GetTopicTurnResult, error) {
	return gatewayplugin.GetTopicTurnResult{}, nil
}
func (f *fakeTopics) ListTopics(context.Context, gatewayplugin.ListTopicsParams) (gatewayplugin.ListTopicsResult, error) {
	return gatewayplugin.ListTopicsResult{}, nil
}
func (f *fakeTopics) SetTopicTools(context.Context, gatewayplugin.SetTopicToolsParams) (gatewayplugin.SetTopicToolsResult, error) {
	return gatewayplugin.SetTopicToolsResult{}, nil
}
func (f *fakeTopics) CloseTopic(context.Context, gatewayplugin.CloseTopicParams) (gatewayplugin.CloseTopicResult, error) {
	return gatewayplugin.CloseTopicResult{}, nil
}
func (f *fakeTopics) ControlTopic(context.Context, gatewayplugin.ControlTopicParams) (gatewayplugin.ControlTopicResult, error) {
	return gatewayplugin.ControlTopicResult{}, nil
}
func (f *fakeTopics) ResetTopicSession(context.Context, gatewayplugin.ResetTopicSessionParams) (gatewayplugin.ResetTopicSessionResult, error) {
	return gatewayplugin.ResetTopicSessionResult{}, nil
}

type fakeWorkspace struct {
	head   string
	status string
	log    string
}

func (f *fakeWorkspace) Open(_ context.Context, p gatewayplugin.WorkspaceOpenParams) (gatewayplugin.WorkspaceOpenResult, error) {
	return gatewayplugin.WorkspaceOpenResult{WorkspaceRef: "ws-1", Host: p.Host, Root: p.Root}, nil
}
func (f *fakeWorkspace) Close(context.Context, gatewayplugin.WorkspaceCloseParams) (gatewayplugin.WorkspaceCloseResult, error) {
	return gatewayplugin.WorkspaceCloseResult{Closed: true}, nil
}
func (f *fakeWorkspace) Stat(context.Context, gatewayplugin.WorkspaceStatParams) (gatewayplugin.WorkspaceStatResult, error) {
	return gatewayplugin.WorkspaceStatResult{}, nil
}
func (f *fakeWorkspace) ListDir(context.Context, gatewayplugin.WorkspaceListDirParams) (gatewayplugin.WorkspaceListDirResult, error) {
	return gatewayplugin.WorkspaceListDirResult{}, nil
}
func (f *fakeWorkspace) ReadFile(context.Context, gatewayplugin.WorkspaceReadFileParams) (gatewayplugin.WorkspaceReadFileResult, error) {
	return gatewayplugin.WorkspaceReadFileResult{}, nil
}
func (f *fakeWorkspace) Git(_ context.Context, p gatewayplugin.WorkspaceGitParams) (gatewayplugin.WorkspaceGitResult, error) {
	zero := 0
	if len(p.Args) == 0 {
		return gatewayplugin.WorkspaceGitResult{ExitCode: &zero}, nil
	}
	switch p.Args[0] {
	case "rev-parse":
		return gatewayplugin.WorkspaceGitResult{ExitCode: &zero, Stdout: f.head + "\n"}, nil
	case "status":
		return gatewayplugin.WorkspaceGitResult{ExitCode: &zero, Stdout: f.status}, nil
	case "log":
		return gatewayplugin.WorkspaceGitResult{ExitCode: &zero, Stdout: f.log}, nil
	default:
		return gatewayplugin.WorkspaceGitResult{ExitCode: &zero}, nil
	}
}

type fakeHealthProbe struct {
	obs   map[string]HealthObservation
	calls int
}

func (f *fakeHealthProbe) CheckAgent(_ context.Context, agentID string) (HealthObservation, bool, error) {
	f.calls++
	if o, ok := f.obs[agentID]; ok {
		return o, true, nil
	}
	return HealthObservation{AgentID: agentID, Available: false}, true, nil
}

type scheduledTrigger struct {
	key     string
	at      time.Time
	payload map[string]any
}

type fakeTriggers struct {
	items []scheduledTrigger
}

func (f *fakeTriggers) ScheduleAt(_ context.Context, key string, at time.Time, payload map[string]any) error {
	f.items = append(f.items, scheduledTrigger{key: key, at: at, payload: payload})
	return nil
}

type fakeDispatcher struct {
	requests []DispatchRequest
	failFor  map[string]error
}

func (f *fakeDispatcher) Dispatch(_ context.Context, req DispatchRequest) (DispatchResult, error) {
	if err := f.failFor[req.TaskID]; err != nil {
		return DispatchResult{}, err
	}
	f.requests = append(f.requests, req)
	return DispatchResult{AttemptNo: len(f.requests) + 1, TopicID: "topic-next"}, nil
}

func openTestStore(t *testing.T) (*store.Store, string) {
	t.Helper()
	dir := t.TempDir()
	st, err := store.Open(context.Background(), dir, store.Options{})
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st, dir
}

func seedIterationAndTasks(t *testing.T, st *store.Store, iterID string, taskIDs ...string) {
	t.Helper()
	ctx := context.Background()
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:      iterID,
		Title:   "test iteration",
		Status:  domain.IterationRunning,
		Version: 1,
	}, "evt-create-"+iterID, "tester"); err != nil {
		t.Fatalf("create iteration: %v", err)
	}
	for _, tid := range taskIDs {
		if _, _, err := st.CreateTask(ctx, domain.Task{
			ID:          tid,
			IterationID: iterID,
			Title:       "task " + tid,
			Source:      domain.SourceManual,
			Status:      domain.TaskRunning,
			Version:     1,
		}, "evt-create-"+tid, "tester"); err != nil {
			t.Fatalf("create task %s: %v", tid, err)
		}
	}
}

func seedWorkerCandidates(t *testing.T, st *store.Store, iterID string, agents ...string) {
	t.Helper()
	ctx := context.Background()
	cands := make([]domain.RoleCandidate, 0, len(agents))
	for i, a := range agents {
		cands = append(cands, domain.RoleCandidate{
			Role:    domain.RoleWorker,
			Ordinal: i,
			AgentID: a,
		})
	}
	if err := st.SaveRoleCandidates(ctx, iterID, cands); err != nil {
		t.Fatalf("replace role candidates: %v", err)
	}
}

func TestClassifyAndBoundedBackoff(t *testing.T) {
	cases := []struct {
		name string
		sig  FailureSignal
		want FailureClass
	}{
		{"cancelled", FailureSignal{TurnFailureReason: "stopped"}, ClassCancelled},
		{"disconnect_after_submit", FailureSignal{DisconnectedAfterSubmit: true, TurnFailureReason: "connection"}, ClassUnknownOutcome},
		{"rpc_outcome_unknown", FailureSignal{RPCCode: gatewayplugin.ErrCodeOutcomeUnknown}, ClassUnknownOutcome},
		{"irreversible_email_timeout", FailureSignal{TurnFailureReason: "connection", ActionKind: "send_mail"}, ClassUnknownOutcome},
		{"quota_limit", FailureSignal{TurnFailureReason: "limit", ErrorMessage: "429 Too Many Requests"}, ClassAgentQuota},
		{"agent_unavailable", FailureSignal{TurnFailureReason: "startup", ErrorMessage: "host offline"}, ClassAgentUnavailable},
		{"transient_timeout", FailureSignal{TurnFailureReason: "service", ErrorMessage: "503 Service Unavailable"}, ClassTransient},
		{"request_refused", FailureSignal{TurnFailureReason: "request", ErrorMessage: "syntax error"}, ClassSessionBroken},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := Classify(tc.sig)
			if got.Class != tc.want {
				t.Fatalf("Classify(%s) = %s, want %s", tc.name, got.Class, tc.want)
			}
		})
	}

	p := Policy{InitialBackoff: 10 * time.Second, MaxBackoff: 25 * time.Second}
	if d := ComputeBackoff(p, 1, 0); d != 10*time.Second {
		t.Fatalf("attempt 1 backoff = %v, want 10s", d)
	}
	if d := ComputeBackoff(p, 2, 0); d != 20*time.Second {
		t.Fatalf("attempt 2 backoff = %v, want 20s", d)
	}
	if d := ComputeBackoff(p, 3, 0); d != 25*time.Second {
		t.Fatalf("attempt 3 backoff = %v, want cap 25s", d)
	}
	if d := ComputeBackoff(p, 1, 60000); d != 25*time.Second {
		t.Fatalf("retry-after above cap should cap at 25s, got %v", d)
	}
}

func TestTransientBackoffCapAndIsolation(t *testing.T) {
	ctx := context.Background()
	st, _ := openTestStore(t)
	seedIterationAndTasks(t, st, "iter-1", "task-a", "task-b")
	seedWorkerCandidates(t, st, "iter-1", "agent-1")

	now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	tr := &fakeTriggers{}
	disp := &fakeDispatcher{}
	mgr := NewManager(Dependencies{
		Store:      st,
		Triggers:   tr,
		Dispatcher: disp,
		Policy:     Policy{InitialBackoff: 30 * time.Second, MaxBackoff: 45 * time.Second},
		Now:        func() time.Time { return now },
	})

	// Retry 1 -> 30s backoff
	r1, err := mgr.HandleFailure(ctx, HandleFailureRequest{
		IterationID: "iter-1", TaskID: "task-a", AttemptNo: 1, AgentID: "agent-1",
		Signal: FailureSignal{TurnFailureReason: "service", ErrorMessage: "503 temporary"},
	})
	if err != nil {
		t.Fatalf("retry 1: %v", err)
	}
	if r1.Action != "scheduled_backoff_retry" || r1.NextRetryAt != now.Add(30*time.Second).UnixMilli() {
		t.Fatalf("unexpected retry 1: %+v", r1)
	}

	// Retry 2 -> capped at 45s (2*30s = 60s -> cap 45s)
	r2, err := mgr.HandleFailure(ctx, HandleFailureRequest{
		IterationID: "iter-1", TaskID: "task-a", AttemptNo: 2, AgentID: "agent-1",
		Signal: FailureSignal{TurnFailureReason: "connection", ErrorMessage: "connection reset"},
	})
	if err != nil {
		t.Fatalf("retry 2: %v", err)
	}
	if r2.Action != "scheduled_backoff_retry" || r2.NextRetryAt != now.Add(45*time.Second).UnixMilli() {
		t.Fatalf("unexpected retry 2: %+v", r2)
	}

	// The retries used up and nobody to hand it to: it waits for the agent, however long the network stays away.
	for no := 3; no <= 4; no++ {
		r3, err := mgr.HandleFailure(ctx, HandleFailureRequest{
			IterationID: "iter-1", TaskID: "task-a", AttemptNo: no, AgentID: "agent-1",
			Signal: FailureSignal{TurnFailureReason: "service", ErrorMessage: "504 gateway timeout"},
		})
		if err != nil {
			t.Fatalf("failure %d: %v", no, err)
		}
		if want := map[int]string{3: "scheduled_backoff_retry", 4: "waiting_all_candidates_unavailable"}[no]; r3.Action != want || r3.TaskStatus != domain.TaskQueued {
			t.Fatalf("failure %d: want %s + queued, got %+v", no, want, r3)
		}
	}

	now = now.Add(time.Minute) // sooner than half a minute it would be the same trouble
	// task-b loses nothing by it, and does not begin counting anew with an agent that has just had its tries: it waits for it too.
	rb, err := mgr.HandleFailure(ctx, HandleFailureRequest{
		IterationID: "iter-1", TaskID: "task-b", AttemptNo: 1, AgentID: "agent-1",
		Signal: FailureSignal{TurnFailureReason: "service", ErrorMessage: "timeout"},
	})
	if err != nil || rb.Action != "waiting_all_candidates_unavailable" || rb.TaskStatus != domain.TaskQueued {
		t.Fatalf("task-b should be isolated from task-a exhaustion: err=%v res=%+v", err, rb)
	}
	// Two jobs in a row have failed with agent-1, so it rests for an hour, and both wait for that.
	now = now.Add(35 * time.Second)
	if early, err := mgr.TickRecovery(ctx, "iter-1", nil); err != nil || len(early.RetriedTasks) != 0 {
		t.Fatalf("tick while the agent rests: %+v %v", early, err)
	}
	now = now.Add(time.Hour)
	tick, err := mgr.TickRecovery(ctx, "iter-1", nil)
	if err != nil {
		t.Fatalf("tick recovery: %v", err)
	}
	if len(tick.ResumedTasks)+len(tick.RetriedTasks) != 1 || len(tick.StillWaiting) != 1 {
		t.Fatalf("one of them finds out whether the agent is back, the other waits for that; got %+v", tick)
	}
	if err := mgr.RecordAgentSuccess(ctx, "agent-1"); err != nil {
		t.Fatal(err)
	}
	if after, err := mgr.TickRecovery(ctx, "iter-1", nil); err != nil || !slices.Equal(append(after.ResumedTasks, after.RetriedTasks...), tick.StillWaiting) {
		t.Fatalf("it is back, and %s goes on at once; got %+v, %v", tick.StillWaiting[0], after, err)
	}
}

func TestUnknownOutcomeReconciliationAndNoDuplicateExternalEffect(t *testing.T) {
	ctx := context.Background()
	st, _ := openTestStore(t)
	seedIterationAndTasks(t, st, "iter-2", "task-op-ok", "task-ext-email")
	seedWorkerCandidates(t, st, "iter-2", "agent-1")

	ops := &fakeOps{records: map[string]OperationRecord{
		"op-123": {Status: OperationSucceeded, Method: "topics.sendMessage"},
		"op-999": {Status: OperationUnknown, Method: "external.send_email"},
	}}
	disp := &fakeDispatcher{}
	mgr := NewManager(Dependencies{
		Store:      st,
		Operations: ops,
		Dispatcher: disp,
	})

	// 1. Disconnect after submit, but gateway operations.get confirms succeeded -> ZERO retries
	r1, err := mgr.HandleFailure(ctx, HandleFailureRequest{
		IterationID: "iter-2", TaskID: "task-op-ok", AttemptNo: 1, AgentID: "agent-1",
		Signal: FailureSignal{
			DisconnectedAfterSubmit: true,
			OperationID:             "op-123",
			ErrorMessage:            "connection closed after submit",
		},
	})
	if err != nil {
		t.Fatalf("reconcile op-123: %v", err)
	}
	if r1.Action != "reconciled_succeeded" || r1.Reconcile == nil || r1.Reconcile.Verdict != VerdictSucceeded {
		t.Fatalf("expected reconciled_succeeded, got %+v", r1)
	}
	if len(disp.requests) != 0 {
		t.Fatalf("must not dispatch retry when reconciled succeeded, got %d", len(disp.requests))
	}

	// 2. Irreversible external action (email/payment/publish) with unknown outcome -> escalate to human, ZERO blind retries
	r2, err := mgr.HandleFailure(ctx, HandleFailureRequest{
		IterationID: "iter-2", TaskID: "task-ext-email", AttemptNo: 1, AgentID: "agent-1",
		Signal: FailureSignal{
			DisconnectedAfterSubmit: true,
			OperationID:             "op-999",
			ExternalEffectRisk:      EffectExternalIrreversible,
			ActionKind:              "email",
			ErrorMessage:            "socket dropped while sending email",
		},
	})
	if err != nil {
		t.Fatalf("reconcile external email: %v", err)
	}
	if r2.Action != "escalated_human_reconcile" || r2.TaskStatus != domain.TaskBlocked {
		t.Fatalf("expected escalated_human_reconcile + blocked, got %+v", r2)
	}
	if r2.Recovery.State != store.RecoveryStateWaitingHumanReconcile {
		t.Fatalf("expected waiting_human_reconcile, got %s", r2.Recovery.State)
	}
	if len(disp.requests) != 0 {
		t.Fatalf("must NEVER blindly retry irreversible external effect, got %d dispatches", len(disp.requests))
	}
}

func TestQuotaFailoverPreservesSiteAndHandsOffToNextCandidate(t *testing.T) {
	ctx := context.Background()
	st, _ := openTestStore(t)
	seedIterationAndTasks(t, st, "iter-3", "task-1")
	seedWorkerCandidates(t, st, "iter-3", "agent-primary", "agent-backup")

	// Seed prior attempt, session, and artifact to verify full site preservation
	if _, _, err := st.CreateAttempt(ctx, domain.TaskAttempt{
		IterationID: "iter-3",
		TaskID:      "task-1",
		Role:        domain.RoleWorker,
		AgentID:     "agent-primary",
		Status:      domain.AttemptRunning,
		Summary:     "implemented parser and unit tests; formatter remaining",
	}, "evt-att-1", "tester"); err != nil {
		t.Fatalf("seed attempt: %v", err)
	}
	_, _, err := st.CreateAttemptSession(ctx, store.AttemptSession{
		IterationID:     "iter-3",
		TaskID:          "task-1",
		AttemptNo:       1,
		AgentID:         "agent-primary",
		TopicID:         "web:main/topic-prev-1",
		TopicKey:        "iter-3:task-1:1",
		OpenOperationID: "op-open-1",
		Host:            "local",
		Cwd:             "/tmp/worktree-task-1",
		WorktreeRelPath: ".worktrees/task-1",
		State:           store.SessionStateRunning,
		ReceiptSummary:  "implemented parser and unit tests; formatter remaining",
	})
	if err != nil {
		t.Fatalf("seed attempt session: %v", err)
	}
	if _, err := st.InsertArtifact(ctx, store.TaskArtifact{
		RefID:       "A1",
		IterationID: "iter-3",
		TaskID:      "task-1",
		AttemptNo:   1,
		Kind:        store.ArtifactKindFile,
		RelPath:     "pkg/parser.go",
		Status:      store.ArtifactStatusVerified,
	}); err != nil {
		t.Fatalf("seed artifact: %v", err)
	}

	ws := &fakeWorkspace{
		head:   "a1b2c3d",
		status: " M pkg/parser.go\n?? pkg/formatter.go\n",
		log:    "a1b2c3d feat: add parser\n9988776 chore: init\n",
	}
	disp := &fakeDispatcher{}
	mgr := NewManager(Dependencies{
		Store:      st,
		Workspace:  ws,
		Dispatcher: disp,
	})

	res, err := mgr.HandleFailure(ctx, HandleFailureRequest{
		IterationID: "iter-3",
		TaskID:      "task-1",
		AttemptNo:   1,
		AgentID:     "agent-primary",
		Signal:      FailureSignal{TurnFailureReason: "limit", ErrorMessage: "quota exceeded"},
	})
	if err != nil {
		t.Fatalf("quota failover: %v", err)
	}
	if res.Action != "handoff" || res.NextCandidate == nil || res.NextCandidate.AgentID != "agent-backup" {
		t.Fatalf("expected handoff to agent-backup, got %+v", res)
	}
	if len(disp.requests) != 1 {
		t.Fatalf("expected 1 handoff dispatch, got %d", len(disp.requests))
	}
	d := disp.requests[0]
	if d.PreservedCwd != "/tmp/worktree-task-1" || d.WorktreeRelPath != ".worktrees/task-1" {
		t.Fatalf("site not preserved: %+v", d)
	}
	for _, wantSubstr := range []string{
		"agent-primary",
		"agent-backup",
		"/tmp/worktree-task-1",
		"web:main/topic-prev-1",
		"implemented parser and unit tests",
		"a1b2c3d",
		"pkg/parser.go",
		"do NOT redo completed steps",
	} {
		if !strings.Contains(d.HandoffBrief, wantSubstr) {
			t.Fatalf("handoff brief missing %q:\n%s", wantSubstr, d.HandoffBrief)
		}
	}

	// Verify agent-primary was persisted as quota_exhausted
	h, err := st.GetAgentHealth(ctx, "agent-primary")
	if err != nil || h.Status != string(roles.AgentQuotaExhausted) {
		t.Fatalf("expected agent-primary quota_exhausted, got err=%v h=%+v", err, h)
	}
}

func TestAllCandidatesUnavailableWaitLowFrequencyAndResumeOnceAfterRestart(t *testing.T) {
	ctx := context.Background()
	st, dbPath := openTestStore(t)
	seedIterationAndTasks(t, st, "iter-4", "task-1", "task-2")
	seedWorkerCandidates(t, st, "iter-4", "agent-a", "agent-b")

	// Mark agent-b already unavailable so agent-a hitting quota leaves zero candidates
	now := time.Date(2026, 12, 28, 14, 0, 0, 0, time.UTC)
	_, err := st.UpsertAgentHealth(ctx, store.AgentHealthRecord{
		AgentID:       "agent-b",
		Status:        string(roles.AgentUnavailable),
		Reason:        "host_offline",
		CooldownUntil: now.Add(10 * time.Minute).UnixMilli(),
		NextCheckAt:   now.Add(10 * time.Minute).UnixMilli(),
	})
	if err != nil {
		t.Fatalf("seed agent-b health: %v", err)
	}

	probe := &fakeHealthProbe{obs: map[string]HealthObservation{
		"agent-a": {AgentID: "agent-a", Available: false, Reason: "still_quota_exhausted"},
		"agent-b": {AgentID: "agent-b", Available: false, Reason: "still_offline"},
	}}
	tr := &fakeTriggers{}
	disp := &fakeDispatcher{}
	policy := Policy{
		RecoveryCheckIntervals: []time.Duration{
			5 * time.Minute,
			15 * time.Minute,
			30 * time.Minute,
		},
	}
	mgr := NewManager(Dependencies{
		Store:      st,
		Health:     probe,
		Triggers:   tr,
		Dispatcher: disp,
		Policy:     policy,
		Now:        func() time.Time { return now },
	})

	r1, err := mgr.HandleFailure(ctx, HandleFailureRequest{
		IterationID: "iter-4", TaskID: "task-1", AttemptNo: 1, AgentID: "agent-a",
		Cwd: "/tmp/wt-1", Signal: FailureSignal{TurnFailureReason: "limit", ErrorMessage: "quota exceeded"},
	})
	if err != nil {
		t.Fatalf("handle failure task-1: %v", err)
	}
	if r1.Action != "waiting_all_candidates_unavailable" || r1.TaskStatus != domain.TaskQueued {
		t.Fatalf("expected waiting_all_candidates_unavailable + queued, got %+v", r1)
	}
	if r1.NextCheckAt != now.Add(5*time.Minute).UnixMilli() {
		t.Fatalf("expected first check at +5m, got %v", time.UnixMilli(r1.NextCheckAt))
	}

	// Too early tick (+1m): must NOT run tight polling probes
	now = now.Add(1 * time.Minute)
	tickEarly, err := mgr.TickRecovery(ctx, "iter-4", nil)
	if err != nil {
		t.Fatalf("early tick: %v", err)
	}
	if tickEarly.ProbeChecksRun != 0 || len(disp.requests) != 0 {
		t.Fatalf("early tick must not tight-poll or dispatch: %+v", tickEarly)
	}

	// Due tick (+5m): probes agent-a, the gateway says it is still out -> asked again in 5m, which costs nothing
	now = now.Add(4 * time.Minute)
	tickStillDown, err := mgr.TickRecovery(ctx, "iter-4", nil)
	if err != nil {
		t.Fatalf("still-down tick: %v", err)
	}
	if tickStillDown.ProbeChecksRun != 1 || len(tickStillDown.ResumedTasks) != 0 {
		t.Fatalf("expected 1 probe and 0 resumes, got %+v", tickStillDown)
	}
	ha, _ := st.GetAgentHealth(ctx, "agent-a")
	if ha.NextCheckAt != now.Add(5*time.Minute).UnixMilli() {
		t.Fatalf("expected the next question in 5m, got %v", time.UnixMilli(ha.NextCheckAt))
	}

	// Simulate plugin restart by reopening SQLite store, then agent-a recovers at +15m
	_ = st.Close()
	st2, err := store.Open(ctx, dbPath, store.Options{})
	if err != nil {
		t.Fatalf("reopen store: %v", err)
	}
	t.Cleanup(func() { _ = st2.Close() })

	probe.obs["agent-a"] = HealthObservation{AgentID: "agent-a", Available: true}
	now = now.Add(15 * time.Minute)
	mgr2 := NewManager(Dependencies{
		Store:      st2,
		Health:     probe,
		Triggers:   tr,
		Dispatcher: disp,
		Policy:     policy,
		Now:        func() time.Time { return now },
	})

	tickRecover, err := mgr2.TickRecovery(ctx, "iter-4", nil)
	if err != nil {
		t.Fatalf("recovery tick: %v", err)
	}
	if len(tickRecover.ResumedTasks) != 1 || tickRecover.ResumedTasks[0] != "task-1" {
		t.Fatalf("expected task-1 resumed automatically, got %+v", tickRecover)
	}
	if len(disp.requests) != 1 {
		t.Fatalf("expected exactly 1 dispatch, got %d", len(disp.requests))
	}

	// Duplicate tick right after must NOT resume task-1 a second time (AT MOST ONCE)
	tickDup, err := mgr2.TickRecovery(ctx, "iter-4", nil)
	if err != nil {
		t.Fatalf("dup tick: %v", err)
	}
	if len(tickDup.ResumedTasks) != 0 || len(disp.requests) != 1 {
		t.Fatalf("duplicate tick must not double-resume: tick=%+v dispatches=%d", tickDup, len(disp.requests))
	}
}

func TestCanaryRecoveryWithoutHealthProbePreventsStampede(t *testing.T) {
	ctx := context.Background()
	st, _ := openTestStore(t)
	seedIterationAndTasks(t, st, "iter-5", "task-1", "task-2")
	seedWorkerCandidates(t, st, "iter-5", "agent-only")

	now := time.Date(2026, 12, 28, 16, 0, 0, 0, time.UTC)
	disp := &fakeDispatcher{}
	mgr := NewManager(Dependencies{
		Store:      st,
		Health:     nil, // no read-only gateway probe -> single-task canary mode
		Dispatcher: disp,
		Policy:     Policy{RecoveryCheckIntervals: []time.Duration{5 * time.Minute, 15 * time.Minute}},
		Now:        func() time.Time { return now },
	})

	// Both tasks hit quota on the only candidate
	for _, tid := range []string{"task-1", "task-2"} {
		r, err := mgr.HandleFailure(ctx, HandleFailureRequest{
			IterationID: "iter-5", TaskID: tid, AttemptNo: 1, AgentID: "agent-only",
			Signal: FailureSignal{TurnFailureReason: "limit", ErrorMessage: "quota exceeded"},
		})
		if err != nil || r.Action != "waiting_all_candidates_unavailable" {
			t.Fatalf("expected waiting for %s: err=%v r=%+v", tid, err, r)
		}
	}

	// After cooldown expires, only ONE canary task is dispatched to avoid stampede
	now = now.Add(6 * time.Minute)
	tick1, err := mgr.TickRecovery(ctx, "iter-5", nil)
	if err != nil {
		t.Fatalf("canary tick 1: %v", err)
	}
	if len(tick1.ResumedTasks) != 1 || len(tick1.StillWaiting) != 1 {
		t.Fatalf("expected 1 canary resumed and 1 still waiting, got %+v", tick1)
	}

	// Once canary succeeds, RecordAgentSuccess unlocks agent-only and the second task resumes on next tick
	if err := mgr.RecordAgentSuccess(ctx, "agent-only"); err != nil {
		t.Fatalf("record success: %v", err)
	}
	tick2, err := mgr.TickRecovery(ctx, "iter-5", nil)
	if err != nil {
		t.Fatalf("tick 2 after canary success: %v", err)
	}
	if len(tick2.ResumedTasks) != 1 || len(disp.requests) != 2 {
		t.Fatalf("expected remaining task resumed after canary success, got tick=%+v dispatches=%d", tick2, len(disp.requests))
	}
}

func TestFailoverProactivelySkipsOfflineAndLowQuotaCandidatesViaProbe(t *testing.T) {
	ctx := context.Background()
	st, _ := openTestStore(t)
	seedIterationAndTasks(t, st, "iter-probe", "task-1")
	seedWorkerCandidates(t, st, "iter-probe", "agent-1", "agent-2", "agent-3", "agent-4")

	now := time.Date(2026, 12, 28, 17, 0, 0, 0, time.UTC)
	disp := &fakeDispatcher{}
	probe := probeFunc(func(_ context.Context, agentID string) (HealthObservation, bool, error) {
		switch agentID {
		case "agent-2":
			return HealthObservation{AgentID: "agent-2", Available: false, Status: string(roles.AgentUnavailable), Reason: "host offline"}, true, nil
		case "agent-3":
			return HealthObservation{AgentID: "agent-3", Available: false, Status: string(roles.AgentQuotaExhausted), Reason: "quota below threshold"}, true, nil
		default:
			// agent-4 has unknown health (ok=false) -> must be treated as available.
			return HealthObservation{}, false, nil
		}
	})
	mgr := NewManager(Dependencies{
		Store:      st,
		Health:     probe,
		Dispatcher: disp,
		Policy:     Policy{RecoveryCheckIntervals: []time.Duration{5 * time.Minute, 15 * time.Minute}},
		Now:        func() time.Time { return now },
	})

	res, err := mgr.HandleFailure(ctx, HandleFailureRequest{
		IterationID: "iter-probe",
		TaskID:      "task-1",
		AttemptNo:   1,
		AgentID:     "agent-1",
		Signal:      FailureSignal{TurnFailureReason: "limit", ErrorMessage: "quota exceeded"},
	})
	if err != nil {
		t.Fatalf("HandleFailure: %v", err)
	}
	if res.Action != "handoff" || res.NextCandidate == nil || res.NextCandidate.AgentID != "agent-4" {
		t.Fatalf("expected proactive failover skipping offline/low-quota to agent-4, got %+v", res)
	}
	if len(disp.requests) != 1 || disp.requests[0].Candidate.AgentID != "agent-4" {
		t.Fatalf("expected dispatch to agent-4, got %+v", disp.requests)
	}
}

type probeFunc func(ctx context.Context, agentID string) (HealthObservation, bool, error)

func (f probeFunc) CheckAgent(ctx context.Context, agentID string) (HealthObservation, bool, error) {
	return f(ctx, agentID)
}
