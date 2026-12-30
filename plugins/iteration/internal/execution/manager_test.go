package execution_test

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
	"github.com/noir017/fleetherd/sdk/go/memory"

	"github.com/noir017/fleetherd/plugins/iteration/internal/artifacts"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/handoff"
	"github.com/noir017/fleetherd/plugins/iteration/internal/itermemory"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// What the gateway answers for a topic it does not have, or that is not this plugin's.
var errNotOwner = gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, "topic is not owned by this plugin", json.RawMessage(`{"reason":"not_topic_owner"}`))

type fakeTopicsClient struct {
	closed       []string
	mu           sync.Mutex
	nextTopicNum int
	nextTurnNum  int
	byID         map[string]gatewayplugin.GetTopicResult
	byKey        map[string]string
	openCalls    []gatewayplugin.OpenWorkSessionParams
	sendCalls    []gatewayplugin.SendTopicMessageParams
	setToolCalls []gatewayplugin.SetTopicToolsParams
	openErr      error
	sendErr      error
}

// ended has the gateway know that this turn was the last one in its topic, as it does before it tells anybody.
func (f *fakeTopicsClient) ended(data []byte) {
	var turn gatewayplugin.TopicTurnRecord
	_ = json.Unmarshal(data, &turn)
	f.mu.Lock()
	defer f.mu.Unlock()
	if cur, ok := f.byID[turn.TopicID]; ok {
		cur.Topic.Busy, cur.LatestTurn = false, &turn
		f.byID[turn.TopicID] = cur
	}
}

var fakeOf sync.Map // *execution.Manager -> *fakeTopicsClient

func newFakeTopicsClient() *fakeTopicsClient {
	return &fakeTopicsClient{
		byID:  make(map[string]gatewayplugin.GetTopicResult),
		byKey: make(map[string]string),
	}
}

func (f *fakeTopicsClient) OpenWorkSession(_ context.Context, params gatewayplugin.OpenWorkSessionParams) (gatewayplugin.OpenWorkSessionResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.openCalls = append(f.openCalls, params)
	if f.openErr != nil {
		return gatewayplugin.OpenWorkSessionResult{}, f.openErr
	}
	if existingID, ok := f.byKey[params.Key]; ok {
		res := f.byID[existingID]
		var turnRaw json.RawMessage
		if res.LatestTurn != nil {
			turnRaw, _ = json.Marshal(res.LatestTurn)
		}
		return gatewayplugin.OpenWorkSessionResult{
			Topic:   res.Topic,
			Created: false,
			Turn:    turnRaw,
		}, nil
	}
	f.nextTopicNum++
	topicID := fmt.Sprintf("web:work/%d", f.nextTopicNum)
	f.nextTurnNum++
	turnID := fmt.Sprintf("turn-%d", f.nextTurnNum)
	summary := gatewayplugin.TopicSummary{
		TopicID:       topicID,
		Key:           params.Key,
		Role:          gatewayplugin.ManagedTopicRoleWork,
		PluginID:      "iteration",
		AgentID:       params.AgentID,
		Cwd:           params.Cwd,
		Tools:         append([]string(nil), params.Tools...),
		ControlStatus: gatewayplugin.TopicControlStatusActive,
	}
	turn := &gatewayplugin.TopicTurnRecord{
		TurnID:  turnID,
		TopicID: topicID,
		AgentID: params.AgentID,
		Status:  gatewayplugin.TopicTurnStatusRunning,
	}
	f.byID[topicID] = gatewayplugin.GetTopicResult{Topic: summary, LatestTurn: turn}
	f.byKey[params.Key] = topicID
	turnRaw, _ := json.Marshal(map[string]any{"turnId": turnID, "status": "running"})
	return gatewayplugin.OpenWorkSessionResult{
		Topic:   summary,
		Created: true,
		Turn:    turnRaw,
	}, nil
}

func (f *fakeTopicsClient) SendTopicMessage(_ context.Context, params gatewayplugin.SendTopicMessageParams) (gatewayplugin.SendTopicMessageResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sendCalls = append(f.sendCalls, params)
	if f.sendErr != nil {
		return gatewayplugin.SendTopicMessageResult{}, f.sendErr
	}
	f.nextTurnNum++
	turnID := fmt.Sprintf("turn-%d", f.nextTurnNum)
	if cur, ok := f.byID[params.TopicID]; ok {
		cur.LatestTurn = &gatewayplugin.TopicTurnRecord{
			TurnID:  turnID,
			TopicID: params.TopicID,
			AgentID: cur.Topic.AgentID,
			Status:  gatewayplugin.TopicTurnStatusRunning,
		}
		f.byID[params.TopicID] = cur
	}
	return gatewayplugin.SendTopicMessageResult{
		TopicID: params.TopicID,
		TurnID:  turnID,
		Status:  "running",
	}, nil
}

func (f *fakeTopicsClient) GetTopic(_ context.Context, params gatewayplugin.GetTopicParams) (gatewayplugin.GetTopicResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := params.TopicID
	if id == "" && params.Key != "" {
		id = f.byKey[params.Key]
	}
	if id == "" {
		return gatewayplugin.GetTopicResult{}, errNotOwner
	}
	res, ok := f.byID[id]
	if !ok {
		return gatewayplugin.GetTopicResult{}, errNotOwner
	}
	return res, nil
}

func (f *fakeTopicsClient) GetTopicTurn(_ context.Context, params gatewayplugin.GetTopicTurnParams) (gatewayplugin.GetTopicTurnResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	res, ok := f.byID[params.TopicID]
	if !ok {
		return gatewayplugin.GetTopicTurnResult{}, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "not found", nil)
	}
	return gatewayplugin.GetTopicTurnResult{Turn: res.LatestTurn}, nil
}

func (f *fakeTopicsClient) ListTopics(_ context.Context, _ gatewayplugin.ListTopicsParams) (gatewayplugin.ListTopicsResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]gatewayplugin.TopicSummary, 0, len(f.byID))
	for _, v := range f.byID {
		out = append(out, v.Topic)
	}
	return gatewayplugin.ListTopicsResult{Topics: out}, nil
}

func (f *fakeTopicsClient) SetTopicTools(_ context.Context, params gatewayplugin.SetTopicToolsParams) (gatewayplugin.SetTopicToolsResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.setToolCalls = append(f.setToolCalls, params)
	if cur, ok := f.byID[params.TopicID]; ok {
		cur.Topic.Tools = append([]string(nil), params.Tools...)
		f.byID[params.TopicID] = cur
	}
	return gatewayplugin.SetTopicToolsResult{TopicID: params.TopicID, Tools: params.Tools}, nil
}

func (f *fakeTopicsClient) CloseTopic(_ context.Context, params gatewayplugin.CloseTopicParams) (gatewayplugin.CloseTopicResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.closed = append(f.closed, params.TopicID)
	return gatewayplugin.CloseTopicResult{TopicID: params.TopicID, Closed: true}, nil
}

func (f *fakeTopicsClient) ControlTopic(_ context.Context, params gatewayplugin.ControlTopicParams) (gatewayplugin.ControlTopicResult, error) {
	return gatewayplugin.ControlTopicResult{}, nil
}

func (f *fakeTopicsClient) ResetTopicSession(_ context.Context, params gatewayplugin.ResetTopicSessionParams) (gatewayplugin.ResetTopicSessionResult, error) {
	return gatewayplugin.ResetTopicSessionResult{}, nil
}

func (f *fakeTopicsClient) setLiveState(topicID string, ctrl gatewayplugin.TopicControlStatus, turn *gatewayplugin.TopicTurnRecord) {
	f.mu.Lock()
	defer f.mu.Unlock()
	cur := f.byID[topicID]
	if ctrl != "" {
		cur.Topic.ControlStatus = ctrl
	}
	if turn != nil {
		cur.LatestTurn = turn
	}
	f.byID[topicID] = cur
}

// laterMs moves the clock of every environment on; whoever sets it puts it back.
var laterMs atomic.Int64

func openTestEnv(t *testing.T) (*store.Store, *memory.Store, *fakeTopicsClient, *execution.Manager, *[]execution.AttemptFinishedEvent) {
	t.Helper()
	ctx := context.Background()
	dir := t.TempDir()
	now := func() time.Time { return time.UnixMilli(1_700_000_000_000 + laterMs.Load()) }
	st, err := store.Open(ctx, dir, store.Options{Now: now})
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	mem, err := memory.Open(ctx, dir, memory.Options{Now: now})
	if err != nil {
		t.Fatalf("open memory: %v", err)
	}
	t.Cleanup(func() { _ = mem.Close() })

	topics := newFakeTopicsClient()
	var finished []execution.AttemptFinishedEvent
	mgr := execution.NewManager(execution.Dependencies{
		Store:     st,
		Topics:    topics,
		Handoff:   handoff.NewManager(st, nil),
		Memory:    itermemory.NewManager(st, mem),
		Artifacts: artifacts.NewManager(st, nil),
		OnFinished: func(_ context.Context, ev execution.AttemptFinishedEvent) {
			finished = append(finished, ev)
		},
	})
	fakeOf.Store(mgr, topics)
	return st, mem, topics, mgr, &finished
}

func seedIterationAndTasks(t *testing.T, st *store.Store, iterID string, tasks ...domain.Task) {
	t.Helper()
	ctx := context.Background()
	_, err := st.CreateIteration(ctx, domain.Iteration{
		ID:        iterID,
		Title:     "Test Iteration",
		Direction: "Build feature cleanly without regressions",
		Status:    domain.IterationRunning,
	}, "evt-iter-"+iterID, "human")
	if err != nil {
		t.Fatalf("create iteration: %v", err)
	}
	for _, tk := range tasks {
		tk.IterationID = iterID
		if tk.Source == "" {
			tk.Source = domain.SourceManual
		}
		if _, _, err := st.CreateTask(ctx, tk, "evt-task-"+tk.ID, "human"); err != nil {
			t.Fatalf("create task %s: %v", tk.ID, err)
		}
	}
}

func TestTwoTasksSameAgentIsolatedSessionsAndPromptAssembly(t *testing.T) {
	ctx := context.Background()
	st, mem, topics, mgr, _ := openTestEnv(t)

	seedIterationAndTasks(t, st, "iter-1",
		domain.Task{ID: "t-pre", Title: "Prereq Task", Description: "Produce spec", Status: domain.TaskAccepted},
		domain.Task{ID: "t-1", Title: "Task One", Description: "Implement part 1", AcceptanceCriteria: "Unit tests pass"},
		domain.Task{ID: "t-2", Title: "Task Two", Description: "Implement part 2", AcceptanceCriteria: "Lint clean"},
	)

	// Record accepted attempt + link artifact on t-pre, and dependency t-1 -> t-pre.
	attPre, _, err := st.CreateAttempt(ctx, domain.TaskAttempt{
		IterationID: "iter-1", TaskID: "t-pre", Role: domain.RoleWorker, AgentID: "worker-a", Status: domain.AttemptSucceeded, Summary: "Spec ready at link",
	}, "evt-pre-att", "plugin:iteration")
	if err != nil {
		t.Fatalf("create pre attempt: %v", err)
	}
	if _, err := st.UpdateAttemptStatus(ctx, "iter-1", "t-pre", attPre.AttemptNo, attPre.Version, domain.AttemptSucceeded, "Spec ready at link", "", "evt-pre-done", "plugin:iteration"); err != nil {
		t.Fatalf("update pre attempt: %v", err)
	}
	artMgr := artifacts.NewManager(st, nil)
	preArt, err := artMgr.Register(ctx, artifacts.RegisterInput{
		IterationID: "iter-1", TaskID: "t-pre", AttemptNo: attPre.AttemptNo,
		Kind: "link", Title: "Design Doc", LinkURL: "https://example.com/spec",
	})
	if err != nil {
		t.Fatalf("register pre artifact: %v", err)
	}
	if err := st.WithTx(ctx, func(tx *sql.Tx) error {
		return st.ReplaceEdgesTx(ctx, tx, "iter-1", []domain.TaskEdge{{
			IterationID: "iter-1", TaskID: "t-1", DependsOnTaskID: "t-pre",
		}})
	}); err != nil {
		t.Fatalf("add edge: %v", err)
	}

	// Add iteration memory for worker.
	memMgr := itermemory.NewManager(st, mem)
	if _, err := memMgr.Put(ctx, itermemory.PutRequest{
		IterationID: "iter-1", Key: "style-rule", Category: itermemory.CategoryConstraint,
		Content: "Always keep public APIs minimal", Actor: itermemory.ActorHuman, Source: memory.Source{Kind: itermemory.SourceHuman, Ref: "user"},
	}); err != nil {
		t.Fatalf("put memory: %v", err)
	}

	// Dispatch two tasks to the SAME agent.
	r1, err := mgr.StartAttempt(ctx, execution.StartAttemptRequest{
		IterationID: "iter-1", TaskID: "t-1", AgentID: "worker-a",
		GrantID: "grant-1", ScopeID: "iter-1", Purpose: "work", Cwd: "/tmp/repo", OperationID: "op-t1-a1",
	})
	if err != nil {
		t.Fatalf("start t-1: %v", err)
	}
	r2, err := mgr.StartAttempt(ctx, execution.StartAttemptRequest{
		IterationID: "iter-1", TaskID: "t-2", AgentID: "worker-a",
		GrantID: "grant-1", ScopeID: "iter-1", Purpose: "work", Cwd: "/tmp/repo", OperationID: "op-t2-a1",
	})
	if err != nil {
		t.Fatalf("start t-2: %v", err)
	}

	if r1.Session.TopicID == r2.Session.TopicID {
		t.Fatalf("expected isolated sessions for same agent, both got %s", r1.Session.TopicID)
	}
	if r1.Session.TopicKey == r2.Session.TopicKey {
		t.Fatalf("expected distinct topic keys, both got %s", r1.Session.TopicKey)
	}
	if len(topics.openCalls) != 2 {
		t.Fatalf("expected 2 topics.open calls, got %d", len(topics.openCalls))
	}

	c1 := topics.openCalls[0]
	if c1.GrantID != "grant-1" || c1.ScopeID != "iter-1" || c1.Purpose != "work" {
		t.Fatalf("expected grant metadata propagated, got %+v", c1)
	}
	if len(c1.Tools) != 1 || c1.Tools[0] != execution.SubmitResultToolName {
		t.Fatalf("expected bound submit_result tool, got %v", c1.Tools)
	}
	for _, want := range []string{"Implement part 1", "Unit tests pass", preArt.RefID, "Always keep public APIs minimal", execution.ExposedSubmitResultToolName} {
		if !strings.Contains(c1.Prompt, want) {
			t.Errorf("task 1 prompt missing %q:\n%s", want, c1.Prompt)
		}
	}
	if strings.Contains(topics.openCalls[1].Prompt, "Implement part 1") {
		t.Errorf("task 2 prompt leaked task 1 content")
	}

	// Idempotent replay with same OperationID must not open a third session.
	r1Replay, err := mgr.StartAttempt(ctx, execution.StartAttemptRequest{
		IterationID: "iter-1", TaskID: "t-1", AgentID: "worker-a", OperationID: "op-t1-a1",
	})
	if err != nil {
		t.Fatalf("replay start t-1: %v", err)
	}
	if !r1Replay.Replayed || r1Replay.Session.TopicID != r1.Session.TopicID {
		t.Fatalf("expected idempotent replay, got %+v", r1Replay)
	}
	if len(topics.openCalls) != 2 {
		t.Fatalf("replay must not call topics.open again, got %d calls", len(topics.openCalls))
	}
}

func TestBuildTaskBriefTruncationMarksExplicitlyAndKeepsSubmissionFooter(t *testing.T) {
	brief := execution.BuildTaskBrief(execution.BriefInput{
		IterationID:        "iter-1",
		IterationTitle:     "Long Brief Test",
		IterationDirection: strings.Repeat("direction-", 80),
		TaskID:             "t-1",
		TaskTitle:          "Do work",
		TaskDescription:    strings.Repeat("requirement-", 100),
		AcceptanceCriteria: "Must pass",
		AttemptNo:          1,
		PrereqBlock:        strings.Repeat("prereq-", 120),
		MemoryBlock:        strings.Repeat("memory-", 120),
		MaxRunes:           800,
	})
	if !brief.Truncated {
		t.Fatalf("expected Truncated=true")
	}
	if utf8.RuneCountInString(brief.Text) > 800 {
		t.Fatalf("expected prompt <= 800 runes, got %d", utf8.RuneCountInString(brief.Text))
	}
	if !strings.Contains(brief.Text, "[truncated:") {
		t.Fatalf("expected explicit truncation marker in prompt:\n%s", brief.Text)
	}
	if !strings.Contains(brief.Text, execution.ExposedSubmitResultToolName) {
		t.Fatalf("expected submission tool instructions preserved:\n%s", brief.Text)
	}
}

func TestSubmitResultIdempotentAndIdentityVerified(t *testing.T) {
	ctx := context.Background()
	st, _, topics, mgr, finished := openTestEnv(t)
	seedIterationAndTasks(t, st, "iter-2", domain.Task{ID: "t-1", Title: "Deliverable"})

	started, err := mgr.StartAttempt(ctx, execution.StartAttemptRequest{
		IterationID: "iter-2", TaskID: "t-1", AgentID: "worker-a", OperationID: "op-sub-1",
	})
	if err != nil {
		t.Fatalf("start: %v", err)
	}

	// Reject unbound topic.
	if _, err := mgr.HandleSubmitResult(ctx, json.RawMessage(`{"summary":"hi"}`), gatewayplugin.SessionActionContext{
		Conversation: "web:unknown", Platform: "web", Agent: "worker-a", Turn: 1,
	}); !errors.Is(err, execution.ErrSessionNotBound) {
		t.Fatalf("expected ErrSessionNotBound, got %v", err)
	}

	// Reject mismatched agent.
	if _, err := mgr.HandleSubmitResult(ctx, json.RawMessage(`{"summary":"hi"}`), gatewayplugin.SessionActionContext{
		Conversation: started.Session.TopicID, Platform: "web", Agent: "worker-b", Turn: 1,
	}); !errors.Is(err, execution.ErrAgentMismatch) {
		t.Fatalf("expected ErrAgentMismatch, got %v", err)
	}

	// Valid submission with link artifact.
	params := json.RawMessage(`{"summary":"Implemented feature","receiptId":"r-001","artifactsJson":"[{\"kind\":\"link\",\"title\":\"PR\",\"linkUrl\":\"https://example.com/pr/1\"}]"}`)
	sCtx := gatewayplugin.SessionActionContext{
		Conversation: started.Session.TopicID, Platform: "web", Agent: "worker-a", Session: "acp-sess-1", Turn: 1,
	}
	res1, err := mgr.HandleSubmitResult(ctx, params, sCtx)
	if err != nil {
		t.Fatalf("submit 1: %v", err)
	}
	if !res1.Accepted || res1.Deduplicated || len(res1.ArtifactRefs) != 1 {
		t.Fatalf("unexpected first receipt response: %+v", res1)
	}

	// Duplicate submission must be deduplicated with zero duplicate receipts, artifacts, or finish events.
	res2, err := mgr.HandleSubmitResult(ctx, params, sCtx)
	if err != nil {
		t.Fatalf("submit 2: %v", err)
	}
	if !res2.Accepted || !res2.Deduplicated || res2.ReceiptID != res1.ReceiptID {
		t.Fatalf("expected deduplicated second receipt, got %+v", res2)
	}

	receiptCount, err := st.CountAttemptReceipts(ctx, "iter-2", "t-1", 1)
	if err != nil || receiptCount != 1 {
		t.Fatalf("expected 1 receipt row, got %d (err=%v)", receiptCount, err)
	}
	arts, err := st.ListArtifacts(ctx, "iter-2", "t-1")
	if err != nil || len(arts) != 1 {
		t.Fatalf("expected 1 artifact row, got %d (err=%v)", len(arts), err)
	}
	if len(*finished) != 1 {
		t.Fatalf("expected 1 finish callback, got %d", len(*finished))
	}
	if len(topics.setToolCalls) != 1 || len(topics.setToolCalls[0].Tools) != 0 {
		t.Fatalf("expected bound tools revoked once, got %+v", topics.setToolCalls)
	}
}

// A turn that ends with nothing handed in is a failed try, and the agent is not asked for it. One the plugin was restarted
// under is not: the agent may have had nobody to hand it to, and hears its brief again.
func TestATurnThatEndsWithNothingHandedInFailsTheAttempt(t *testing.T) {
	ctx := context.Background()
	for _, restarted := range []bool{false, true} {
		t.Run(fmt.Sprintf("restarted %v", restarted), func(t *testing.T) {
			st, _, topics, mgr, finished := openTestEnv(t)
			seedIterationAndTasks(t, st, "iter-3", domain.Task{ID: "t-1", Title: "Forgetful Worker"})
			started, err := mgr.StartAttempt(ctx, execution.StartAttemptRequest{
				IterationID: "iter-3", TaskID: "t-1", AgentID: "worker-a", GrantID: "g-1", ScopeID: "iter-3", Purpose: "work", OperationID: "op-rem-1",
			})
			if err != nil {
				t.Fatalf("start: %v", err)
			}
			emitDone := func(turnID string, startedAt int64) {
				data, _ := json.Marshal(gatewayplugin.TopicTurnRecord{
					TurnID: turnID, TopicID: started.Session.TopicID, AgentID: "worker-a", Status: gatewayplugin.TopicTurnStatusDone, Reply: "done in text", StartedAt: startedAt,
				})
				topics.ended(data)
				if err := mgr.HandleTopicEvent(ctx, gatewayplugin.PluginEvent{
					Source: gatewayplugin.EventSourceGatewayTopics, Object: started.Session.TopicID,
					Type: gatewayplugin.EventTopicTurnEnded, Data: data,
				}); err != nil {
					t.Fatalf("handle turn ended %s: %v", turnID, err)
				}
			}
			sent := 0
			if restarted {
				emitDone("turn-1", st.NowMs()-1000)
				if sess, _ := mgr.GetAttemptSession(ctx, "iter-3", "t-1", 1); len(topics.sendCalls) != 1 || !strings.Contains(topics.sendCalls[0].Text, "Forgetful Worker") || sess.State.IsTerminal() {
					t.Fatalf("want its brief sent again, got %+v, session %s", topics.sendCalls, sess.State)
				}
				sent = 1
			}
			// With a command of its own still running it is not done: it comes back by itself when that ends.
			left := func(n *int) {
				topics.mu.Lock()
				defer topics.mu.Unlock()
				cur := topics.byID[started.Session.TopicID]
				cur.Topic.BackgroundTasks = n
				topics.byID[started.Session.TopicID] = cur
			}
			one, none := 1, 0
			left(&one)
			emitDone("turn-2", st.NowMs()+1000)
			if _, err := mgr.Reconcile(ctx); err != nil {
				t.Fatalf("reconcile: %v", err)
			}
			if sess, _ := mgr.GetAttemptSession(ctx, "iter-3", "t-1", 1); sess.State.IsTerminal() || len(topics.closed) != 0 || len(topics.sendCalls) != sent {
				t.Fatalf("with a command running: session %s, closed %v, %d sent", sess.State, topics.closed, len(topics.sendCalls))
			}
			left(&none)
			if restarted {
				left(nil) // an agent that does not say
			}
			emitDone("turn-2", st.NowMs()+1000)
			emitDone("turn-2", st.NowMs()+1000)
			if len(topics.sendCalls) != sent {
				t.Fatalf("it was asked for: %+v", topics.sendCalls)
			}
			sess, err := mgr.GetAttemptSession(ctx, "iter-3", "t-1", 1)
			if err != nil || sess.State != store.SessionStateFailed || sess.OutcomeReason != "missing_receipt_exhausted" {
				t.Fatalf("expected failed/missing_receipt_exhausted, got %s/%s, %v", sess.State, sess.OutcomeReason, err)
			}
			if len(*finished) != 1 || (*finished)[0].OutcomeReason != "missing_receipt_exhausted" {
				t.Fatalf("expected 1 finish event, got %+v", *finished)
			}
		})
	}
}

func TestHumanTakeoverStopAndHandbackCorrelation(t *testing.T) {
	ctx := context.Background()
	st, _, topics, mgr, finished := openTestEnv(t)
	seedIterationAndTasks(t, st, "iter-4",
		domain.Task{ID: "t-takeover", Title: "Taken Over Task"},
		domain.Task{ID: "t-stop", Title: "Stopped Task"},
	)

	s1, err := mgr.StartAttempt(ctx, execution.StartAttemptRequest{
		IterationID: "iter-4", TaskID: "t-takeover", AgentID: "worker-a", OperationID: "op-tk-1",
	})
	if err != nil {
		t.Fatalf("start t-takeover: %v", err)
	}

	// Human takes over topic.
	takeoverData, _ := json.Marshal(map[string]any{
		"topicId": s1.Session.TopicID, "action": "takeover", "actor": "human", "controlStatus": "taken_over",
	})
	if err := mgr.HandleTopicEvent(ctx, gatewayplugin.PluginEvent{
		Source: gatewayplugin.EventSourceGatewayTopics, Object: s1.Session.TopicID,
		Type: gatewayplugin.EventTopicControlChanged, Data: takeoverData,
	}); err != nil {
		t.Fatalf("takeover event: %v", err)
	}

	// While taken over, a turn ending does NOT send reminders, and submit_result is refused.
	doneData, _ := json.Marshal(gatewayplugin.TopicTurnRecord{
		TurnID: "turn-human", TopicID: s1.Session.TopicID, AgentID: "worker-a", Status: gatewayplugin.TopicTurnStatusDone,
	})
	_ = mgr.HandleTopicEvent(ctx, gatewayplugin.PluginEvent{
		Source: gatewayplugin.EventSourceGatewayTopics, Object: s1.Session.TopicID,
		Type: gatewayplugin.EventTopicTurnEnded, Data: doneData,
	})
	if len(topics.sendCalls) != 0 {
		t.Fatalf("must not send reminder while taken_over, got %d", len(topics.sendCalls))
	}
	if _, err := mgr.HandleSubmitResult(ctx, json.RawMessage(`{"summary":"nope"}`), gatewayplugin.SessionActionContext{
		Conversation: s1.Session.TopicID, Platform: "web", Agent: "worker-a", Turn: 2,
	}); !errors.Is(err, execution.ErrSessionClosed) {
		t.Fatalf("expected ErrSessionClosed while taken_over, got %v", err)
	}

	// Human hands back -> resumes running and accepts receipt.
	handbackData, _ := json.Marshal(map[string]any{
		"topicId": s1.Session.TopicID, "action": "handback", "actor": "human", "controlStatus": "active",
	})
	if err := mgr.HandleTopicEvent(ctx, gatewayplugin.PluginEvent{
		Source: gatewayplugin.EventSourceGatewayTopics, Object: s1.Session.TopicID,
		Type: gatewayplugin.EventTopicControlChanged, Data: handbackData,
	}); err != nil {
		t.Fatalf("handback event: %v", err)
	}
	if _, err := mgr.HandleSubmitResult(ctx, json.RawMessage(`{"summary":"done after handback"}`), gatewayplugin.SessionActionContext{
		Conversation: s1.Session.TopicID, Platform: "web", Agent: "worker-a", Turn: 3,
	}); err != nil {
		t.Fatalf("submit after handback: %v", err)
	}

	// Second task stopped by human turn stop.
	s2, err := mgr.StartAttempt(ctx, execution.StartAttemptRequest{
		IterationID: "iter-4", TaskID: "t-stop", AgentID: "worker-a", OperationID: "op-st-1",
	})
	if err != nil {
		t.Fatalf("start t-stop: %v", err)
	}
	stopData, _ := json.Marshal(gatewayplugin.TopicTurnRecord{
		TurnID: "turn-stop", TopicID: s2.Session.TopicID, AgentID: "worker-a", Status: gatewayplugin.TopicTurnStatusStopped,
	})
	topics.ended(stopData)
	if err := mgr.HandleTopicEvent(ctx, gatewayplugin.PluginEvent{
		Source: gatewayplugin.EventSourceGatewayTopics, Object: s2.Session.TopicID,
		Type: gatewayplugin.EventTopicTurnEnded, Data: stopData,
	}); err != nil {
		t.Fatalf("stop event: %v", err)
	}
	sess2, _ := mgr.GetAttemptSession(ctx, "iter-4", "t-stop", 1)
	if sess2.State != store.SessionStateStopped || sess2.OutcomeReason != "turn_stopped" {
		t.Fatalf("expected stopped/turn_stopped, got %s/%s", sess2.State, sess2.OutcomeReason)
	}
	if len(*finished) != 2 {
		t.Fatalf("expected 2 finished events, got %d", len(*finished))
	}
}

func TestRestartReconcileDoesNotReopenOrDuplicateDispatch(t *testing.T) {
	ctx := context.Background()
	st, _, topics, mgr, _ := openTestEnv(t)
	seedIterationAndTasks(t, st, "iter-5",
		domain.Task{ID: "t-running", Title: "Still Running"},
		domain.Task{ID: "t-crash-open", Title: "Crashed During Open"},
		domain.Task{ID: "t-missed-done", Title: "Finished While Plugin Down"},
	)

	// 1. Running session before restart.
	sRun, err := mgr.StartAttempt(ctx, execution.StartAttemptRequest{
		IterationID: "iter-5", TaskID: "t-running", AgentID: "worker-a", OperationID: "op-r1",
	})
	if err != nil {
		t.Fatalf("start t-running: %v", err)
	}

	// 2. Simulate crash after gateway created topic for t-crash-open but before plugin persisted topic_id.
	attCrash, _, err := st.CreateAttempt(ctx, domain.TaskAttempt{
		IterationID: "iter-5", TaskID: "t-crash-open", Role: domain.RoleWorker, AgentID: "worker-a", OperationID: "op-r2",
	}, "evt-c2", "plugin:iteration")
	if err != nil {
		t.Fatalf("create crash attempt: %v", err)
	}
	crashKey := execution.TopicKeyForAttempt("iter-5", "t-crash-open", attCrash.AttemptNo)
	if _, _, err := st.CreateAttemptSession(ctx, store.AttemptSession{
		IterationID: "iter-5", TaskID: "t-crash-open", AttemptNo: attCrash.AttemptNo,
		TopicKey: crashKey, AgentID: "worker-a", OpenOperationID: "iter-open:iter-5:t-crash-open:a1",
		State: store.SessionStateOpening,
	}); err != nil {
		t.Fatalf("create opening session: %v", err)
	}
	// Gateway already has this topic running.
	openedOnGw, _ := topics.OpenWorkSession(ctx, gatewayplugin.OpenWorkSessionParams{
		OperationID: "iter-open:iter-5:t-crash-open:a1", Key: crashKey, AgentID: "worker-a", Prompt: "work",
	})

	// 3. Session whose turn finished while plugin was down (without receipt).
	sMissed, err := mgr.StartAttempt(ctx, execution.StartAttemptRequest{
		IterationID: "iter-5", TaskID: "t-missed-done", AgentID: "worker-a", OperationID: "op-r3",
	})
	if err != nil {
		t.Fatalf("start t-missed-done: %v", err)
	}
	topics.setLiveState(sMissed.Session.TopicID, gatewayplugin.TopicControlStatusActive, &gatewayplugin.TopicTurnRecord{
		TurnID: "turn-missed", TopicID: sMissed.Session.TopicID, AgentID: "worker-a", Status: gatewayplugin.TopicTurnStatusDone, StartedAt: st.NowMs() - 1000,
	})

	openCallsBefore := len(topics.openCalls)

	// Simulate plugin restart by creating a brand new Manager on the same SQLite store.
	mgrAfterRestart := execution.NewManager(execution.Dependencies{
		Store: st, Topics: topics,
	})
	rep, err := mgrAfterRestart.Reconcile(ctx)
	if err != nil {
		t.Fatalf("reconcile: %v", err)
	}
	if rep.Checked != 3 || rep.Reattached != 1 || rep.StillRunning != 2 || rep.Reminded != 1 {
		t.Fatalf("unexpected reconcile report: %+v", rep)
	}
	if len(topics.openCalls) != openCallsBefore {
		t.Fatalf("reconcile must NEVER call topics.open, calls grew from %d to %d", openCallsBefore, len(topics.openCalls))
	}
	reattached, err := mgrAfterRestart.GetAttemptSession(ctx, "iter-5", "t-crash-open", 1)
	if err != nil || reattached.TopicID != openedOnGw.Topic.TopicID || reattached.State != store.SessionStateRunning {
		t.Fatalf("expected reattached running session, got %+v (err=%v)", reattached, err)
	}
	// Running session remains running with zero extra sends.
	stillRun, _ := mgrAfterRestart.GetAttemptSession(ctx, "iter-5", "t-running", 1)
	if stillRun.TopicID != sRun.Session.TopicID || stillRun.State != store.SessionStateRunning {
		t.Fatalf("expected t-running intact, got %+v", stillRun)
	}
	// The missed-done session got its brief again, once.
	if len(topics.sendCalls) != 1 {
		t.Fatalf("expected its brief sent once for missed-done, got %d", len(topics.sendCalls))
	}
	_, _ = mgrAfterRestart.Reconcile(ctx)
	if len(topics.sendCalls) != 1 {
		t.Fatalf("the second reconcile sent it once more, got %d", len(topics.sendCalls))
	}
}

func TestReconcileRemindsWhenGatewayRestartClearsTurn(t *testing.T) {
	ctx := context.Background()
	st, _, topics, mgr, _ := openTestEnv(t)
	seedIterationAndTasks(t, st, "iter-gw-kill",
		domain.Task{ID: "t-run", Title: "Running Task"},
	)

	started, err := mgr.StartAttempt(ctx, execution.StartAttemptRequest{
		IterationID: "iter-gw-kill", TaskID: "t-run", AgentID: "worker-a", OperationID: "op-gw1",
	})
	if err != nil {
		t.Fatalf("StartAttempt: %v", err)
	}

	// Simulate gateway SIGKILL + restart: topic exists and is idle (Busy=false), LatestTurn is nil.
	topics.mu.Lock()
	cur := topics.byID[started.Session.TopicID]
	cur.Topic.Busy = false
	cur.Topic.ControlStatus = gatewayplugin.TopicControlStatusActive
	cur.LatestTurn = nil
	topics.byID[started.Session.TopicID] = cur
	topics.mu.Unlock()

	rep, err := mgr.Reconcile(ctx)
	if err != nil {
		t.Fatalf("Reconcile: %v", err)
	}
	if rep.Reminded != 1 || rep.StillRunning != 0 {
		t.Fatalf("expected 1 reminder after gateway restart cleared turn, got %+v", rep)
	}
	if len(topics.sendCalls) != 1 {
		t.Fatalf("expected 1 reminder send, got %d", len(topics.sendCalls))
	}

	// When iteration is paused, lost turn must NOT send a reminder.
	it, err := st.GetIteration(ctx, "iter-gw-kill")
	if err != nil {
		t.Fatalf("GetIteration: %v", err)
	}
	if _, err := st.UpdateIterationStatus(ctx, "iter-gw-kill", it.Version, domain.IterationPausedImmediate, "evt-pause", "human"); err != nil {
		t.Fatalf("pause iteration: %v", err)
	}
	topics.mu.Lock()
	cur = topics.byID[started.Session.TopicID]
	cur.Topic.Busy = false
	cur.LatestTurn = nil
	topics.byID[started.Session.TopicID] = cur
	topics.mu.Unlock()

	repPaused, err := mgr.Reconcile(ctx)
	if err != nil {
		t.Fatalf("Reconcile paused: %v", err)
	}
	if repPaused.PausedOrTakenOver != 1 || repPaused.Reminded != 0 || len(topics.sendCalls) != 1 {
		t.Fatalf("expected paused iteration skipped with no extra send, got rep=%+v sends=%d", repPaused, len(topics.sendCalls))
	}
}
