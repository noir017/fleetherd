package execution_test

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

var errClosed = gatewayplugin.NewRPCError(gatewayplugin.ErrCodeConnectionClosed, "Connection closed", nil)

const theWork = "Write the parser and nothing else"

func startOne(t *testing.T, mgr *execution.Manager, iter string, change ...func(*execution.StartAttemptRequest)) *execution.StartAttemptResult {
	t.Helper()
	req := execution.StartAttemptRequest{IterationID: iter, TaskID: "t", AgentID: "worker-a", OperationID: "op-1", GrantID: "g", ScopeID: "s"}
	for _, f := range change {
		f(&req)
	}
	res, err := mgr.StartAttempt(context.Background(), req)
	if err != nil {
		t.Fatalf("StartAttempt: %v", err)
	}
	return res
}

func turnEnded(t *testing.T, mgr *execution.Manager, topicID, turnID string, status gatewayplugin.TopicTurnStatus, reason, errText string) {
	t.Helper()
	data, _ := json.Marshal(gatewayplugin.TopicTurnRecord{TopicID: topicID, TurnID: turnID, Status: status, FailureReason: reason, Error: errText})
	topics, _ := fakeOf.Load(mgr)
	topics.(*fakeTopicsClient).ended(data)
	if err := mgr.HandleTopicEvent(context.Background(), gatewayplugin.PluginEvent{
		Source: gatewayplugin.EventSourceGatewayTopics, Type: gatewayplugin.EventTopicTurnEnded, Object: topicID, Data: data,
	}); err != nil {
		t.Fatalf("turn ended: %v", err)
	}
}

// restarted is the topic as a gateway that was killed and started again knows it: idle, its turns forgotten.
func (f *fakeTopicsClient) restarted(topicID string, last *gatewayplugin.TopicTurnRecord) {
	f.mu.Lock()
	defer f.mu.Unlock()
	cur := f.byID[topicID]
	cur.Topic.Busy, cur.LatestTurn = false, last
	f.byID[topicID] = cur
}

func TestASessionTheGatewayDiedOpeningIsOpenedAgain(t *testing.T) {
	ctx := context.Background()
	st, _, topics, mgr, finished := openTestEnv(t)
	seedIterationAndTasks(t, st, "it", domain.Task{ID: "t", Title: "T", Description: theWork})

	topics.openErr = errClosed
	res := startOne(t, mgr, "it")
	if res.Session.State != store.SessionStateOpening || res.Session.TopicID != "" {
		t.Fatalf("cut off while opening: want it still opening, got %+v", res.Session)
	}
	if _, err := mgr.Reconcile(ctx); err != nil {
		t.Fatal(err)
	}
	if got, _ := mgr.GetAttemptSession(ctx, "it", "t", 1); got.State != store.SessionStateOpening || len(*finished) != 0 {
		t.Fatalf("the gateway is still away: want nothing recorded, got %s, finished %+v", got.State, *finished)
	}

	topics.openErr = nil
	if _, err := mgr.Reconcile(ctx); err != nil {
		t.Fatal(err)
	}
	got, _ := mgr.GetAttemptSession(ctx, "it", "t", 1)
	if got.State != store.SessionStateRunning || got.TopicID == "" || len(topics.byID) != 1 {
		t.Fatalf("want one running session, got %+v of %d", got, len(topics.byID))
	}
	if last := topics.openCalls[len(topics.openCalls)-1]; !strings.Contains(last.Prompt, theWork) {
		t.Fatalf("opened again without its brief: %q", last.Prompt)
	}
	if n, _ := st.GetLatestAttemptNo(ctx, "it", "t"); n != 1 {
		t.Fatalf("opening again must not use up an attempt, got %d", n)
	}
}

func TestAWorkerCutOffByARestartGetsItsWholeBriefAndNoReminderCounted(t *testing.T) {
	history := &gatewayplugin.TopicTurnRecord{TurnID: "history-3", Status: gatewayplugin.TopicTurnStatusDone}
	for name, cut := range map[string]func(*testing.T, *fakeTopicsClient, *execution.Manager, store.AttemptSession){
		"turns forgotten": func(t *testing.T, topics *fakeTopicsClient, mgr *execution.Manager, s store.AttemptSession) {
			topics.restarted(s.TopicID, nil)
			_, _ = mgr.Reconcile(context.Background())
		},
		"only an old reply is known": func(t *testing.T, topics *fakeTopicsClient, mgr *execution.Manager, s store.AttemptSession) {
			topics.restarted(s.TopicID, history)
			_, _ = mgr.Reconcile(context.Background())
		},
		"the turn failed because of a restart": func(t *testing.T, topics *fakeTopicsClient, mgr *execution.Manager, s store.AttemptSession) {
			topics.restarted(s.TopicID, nil)
			turnEnded(t, mgr, s.TopicID, s.LastTurnID, gatewayplugin.TopicTurnStatusFailed, "restart", "gateway restarting")
		},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			st, _, topics, mgr, finished := openTestEnv(t)
			seedIterationAndTasks(t, st, "it", domain.Task{ID: "t", Title: "T", Description: theWork})
			sess := startOne(t, mgr, "it").Session
			for range 3 { // more often than there are reminders
				cut(t, topics, mgr, sess)
			}
			if len(topics.sendCalls) != 3 {
				t.Fatalf("want its brief sent each time, got %d", len(topics.sendCalls))
			}
			for _, c := range topics.sendCalls {
				if !strings.Contains(c.Text, theWork) || c.GrantID != "g" {
					t.Fatalf("want the whole brief under the iteration's permission, got %+v", c)
				}
			}
			got, _ := mgr.GetAttemptSession(context.Background(), "it", "t", 1)
			if got.State != store.SessionStateRunning || got.ReminderCount != 0 || len(*finished) != 0 {
				t.Fatalf("want it running with no reminder counted, got %+v, finished %+v", got, *finished)
			}
		})
	}
}

func TestATopicThatIsGoneIsAFailure(t *testing.T) {
	ctx := context.Background()
	st, _, topics, mgr, finished := openTestEnv(t)
	seedIterationAndTasks(t, st, "it", domain.Task{ID: "t", Title: "T"})
	sess := startOne(t, mgr, "it").Session
	delete(topics.byID, sess.TopicID)
	if _, err := mgr.Reconcile(ctx); err != nil {
		t.Fatal(err)
	}
	if len(*finished) != 1 || (*finished)[0].OutcomeReason != "session_lost" {
		t.Fatalf("want session_lost, got %+v", *finished)
	}
}

func TestStoppedByThePauseOfTheIterationIsNotStoppedByAPerson(t *testing.T) {
	ctx := context.Background()
	st, _, _, mgr, finished := openTestEnv(t)
	seedIterationAndTasks(t, st, "it", domain.Task{ID: "t", Title: "T"})
	sess := startOne(t, mgr, "it").Session
	it, _ := st.GetIteration(ctx, "it")
	if _, err := st.UpdateIterationStatus(ctx, "it", it.Version, domain.IterationPausedImmediate, "evt-pause", "human"); err != nil {
		t.Fatal(err)
	}
	turnEnded(t, mgr, sess.TopicID, sess.LastTurnID, gatewayplugin.TopicTurnStatusStopped, "", "")
	if got, _ := mgr.GetAttemptSession(ctx, "it", "t", 1); got.State.IsTerminal() || len(*finished) != 0 {
		t.Fatalf("want the session kept for the resume, got %s, finished %+v", got.State, *finished)
	}
}

func TestAReworkGoesOnInItsSessionOnlyInTheSameDirectory(t *testing.T) {
	ctx := context.Background()
	for name, tc := range map[string]struct {
		cwd    string
		reused bool
	}{"same": {"/w/a1", true}, "another": {"/w/a2", false}} {
		t.Run(name, func(t *testing.T) {
			st, _, topics, mgr, _ := openTestEnv(t)
			seedIterationAndTasks(t, st, "it", domain.Task{ID: "t", Title: "T", Description: theWork})
			first := startOne(t, mgr, "it", func(r *execution.StartAttemptRequest) { r.Cwd = "/w/a1" }).Session
			turnEnded(t, mgr, first.TopicID, first.LastTurnID, gatewayplugin.TopicTurnStatusFailed, "", "boom")

			topics.sendErr = errClosed // the gateway goes away as the rework is sent
			res := startOne(t, mgr, "it", func(r *execution.StartAttemptRequest) {
				r.Cwd, r.OperationID, r.ReuseTopicID, r.ExtraBrief = tc.cwd, "op-2", first.TopicID, "do it over"
			})
			if res.ReusedSession != tc.reused {
				t.Fatalf("reused = %v, want %v", res.ReusedSession, tc.reused)
			}
			if !tc.reused {
				return
			}
			topics.sendErr = nil
			topics.restarted(first.TopicID, nil)
			if _, err := mgr.Reconcile(ctx); err != nil {
				t.Fatal(err)
			}
			last := topics.sendCalls[len(topics.sendCalls)-1]
			if len(topics.byID) != 1 || last.TopicID != first.TopicID || !strings.Contains(last.Text, theWork) || !strings.Contains(last.Text, "do it over") {
				t.Fatalf("want the rework's whole brief sent into the one session, got %+v", last)
			}
		})
	}
}

// A gateway that never went away, and did not answer in time: no restart comes to finish the opening, the sweep does. One
// that is only just being opened is not its business.
func TestTheSweepFinishesAnOpeningTheGatewayNeverAnswered(t *testing.T) {
	ctx := context.Background()
	st, _, topics, mgr, _ := openTestEnv(t)
	seedIterationAndTasks(t, st, "it", domain.Task{ID: "t", Title: "T", Description: theWork})
	topics.openErr = context.DeadlineExceeded
	t.Cleanup(func() { laterMs.Store(0) })
	startOne(t, mgr, "it")
	topics.openErr = nil
	for _, c := range []struct {
		after time.Duration
		state store.AttemptSessionState
	}{{20 * time.Second, store.SessionStateOpening}, {40 * time.Second, store.SessionStateRunning}} {
		laterMs.Add(c.after.Milliseconds())
		if err := mgr.ReconcileIteration(ctx, "it"); err != nil {
			t.Fatal(err)
		}
		if got, _ := mgr.GetAttemptSession(ctx, "it", "t", 1); got.State != c.state {
			t.Fatalf("%s later it is %s, want %s", c.after, got.State, c.state)
		}
	}
	if len(topics.byID) != 1 {
		t.Fatalf("%d sessions", len(topics.byID))
	}
}
