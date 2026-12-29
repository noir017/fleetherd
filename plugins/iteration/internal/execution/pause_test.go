package execution_test

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func controlChanged(t *testing.T, mgr *execution.Manager, topicID string, status gatewayplugin.TopicControlStatus, pausedAll bool) {
	t.Helper()
	data, _ := json.Marshal(map[string]any{"topicId": topicID, "actor": "human", "controlStatus": status, "pausedAll": pausedAll})
	if err := mgr.HandleTopicEvent(context.Background(), gatewayplugin.PluginEvent{
		Source: gatewayplugin.EventSourceGatewayTopics, Type: gatewayplugin.EventTopicControlChanged, Object: topicID, Data: data,
	}); err != nil {
		t.Fatalf("control changed: %v", err)
	}
}

// hold is what the gateway does with a topic that a person pauses, takes over, or gives back.
func (f *fakeTopicsClient) hold(topicID string, status gatewayplugin.TopicControlStatus, pausedAll bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	cur := f.byID[topicID]
	cur.Topic.ControlStatus, cur.Topic.PausedAll = status, pausedAll
	f.byID[topicID] = cur
}

func (f *fakeTopicsClient) wound(topicID, turnID string, status gatewayplugin.TopicTurnStatus) {
	f.mu.Lock()
	defer f.mu.Unlock()
	cur := f.byID[topicID]
	cur.Topic.Busy, cur.LatestTurn = false, &gatewayplugin.TopicTurnRecord{TurnID: turnID, TopicID: topicID, Status: status}
	f.byID[topicID] = cur
}

// A person pauses a session, or takes it over, or pauses everything, and gives it back: it goes on, whichever is heard
// first, the end of the stopped turn or that it was given back, and also when neither is heard and only the sweep looks.
func TestASessionGivenBackGoesOn(t *testing.T) {
	const active, paused, taken = gatewayplugin.TopicControlStatusActive, gatewayplugin.TopicControlStatusPaused, gatewayplugin.TopicControlStatusTakenOver
	for how, held := range map[string]struct {
		status gatewayplugin.TopicControlStatus
		all    bool
	}{"paused": {paused, false}, "taken over": {taken, false}, "all paused": {active, true}} {
		for order, run := range map[string]func(t *testing.T, topics *fakeTopicsClient, mgr *execution.Manager, s store.AttemptSession){
			"stopped, then given back": func(t *testing.T, topics *fakeTopicsClient, mgr *execution.Manager, s store.AttemptSession) {
				controlChanged(t, mgr, s.TopicID, held.status, held.all)
				topics.wound(s.TopicID, s.LastTurnID, gatewayplugin.TopicTurnStatusStopped)
				turnEnded(t, mgr, s.TopicID, s.LastTurnID, gatewayplugin.TopicTurnStatusStopped, "", "")
				topics.hold(s.TopicID, active, false)
				controlChanged(t, mgr, s.TopicID, active, false)
			},
			"given back while it winds down": func(t *testing.T, topics *fakeTopicsClient, mgr *execution.Manager, s store.AttemptSession) {
				controlChanged(t, mgr, s.TopicID, held.status, held.all)
				topics.hold(s.TopicID, active, false)
				controlChanged(t, mgr, s.TopicID, active, false)
				if len(topics.sendCalls) != 0 {
					t.Fatal("sent into the turn that is being stopped: the gateway would take that turn's end for this one's")
				}
				topics.wound(s.TopicID, s.LastTurnID, gatewayplugin.TopicTurnStatusStopped)
				turnEnded(t, mgr, s.TopicID, s.LastTurnID, gatewayplugin.TopicTurnStatusStopped, "", "")
			},
			"only the sweep sees it": func(t *testing.T, topics *fakeTopicsClient, mgr *execution.Manager, s store.AttemptSession) {
				topics.wound(s.TopicID, s.LastTurnID, gatewayplugin.TopicTurnStatusStopped)
				sweep(t, mgr)
				topics.hold(s.TopicID, active, false)
				sweep(t, mgr)
			},
		} {
			t.Run(how+"/"+order, func(t *testing.T) {
				st, _, topics, mgr, finished := openTestEnv(t)
				seedIterationAndTasks(t, st, "it", domain.Task{ID: "t", Title: "T", Description: theWork})
				sess := startOne(t, mgr, "it").Session
				topics.hold(sess.TopicID, held.status, held.all)
				run(t, topics, mgr, sess)
				sweep(t, mgr)
				got, _ := mgr.GetAttemptSession(context.Background(), "it", "t", 1)
				if got.State != store.SessionStateRunning || len(*finished) != 0 {
					t.Fatalf("want it going on, got %s (%s), finished %+v", got.State, got.OutcomeReason, *finished)
				}
				if len(topics.sendCalls) != 1 || !strings.Contains(topics.sendCalls[0].Text, theWork) || got.LastTurnID == sess.LastTurnID {
					t.Fatalf("want its brief sent once, and the new turn on record, got %d, turn %s", len(topics.sendCalls), got.LastTurnID)
				}
			})
		}
	}
}

func sweep(t *testing.T, mgr *execution.Manager) {
	t.Helper()
	if err := mgr.ReconcileIteration(context.Background(), "it"); err != nil {
		t.Fatal(err)
	}
}

// Stopping the turn itself is another matter: that is the person's word about the job. And no number of pauses is "cut
// off too many times".
func TestPausesAreNotCountedAndAStopIsStillAStop(t *testing.T) {
	st, _, topics, mgr, finished := openTestEnv(t)
	seedIterationAndTasks(t, st, "it", domain.Task{ID: "t", Title: "T"})
	sess := startOne(t, mgr, "it").Session
	for i := range 12 {
		topics.hold(sess.TopicID, gatewayplugin.TopicControlStatusPaused, false)
		controlChanged(t, mgr, sess.TopicID, gatewayplugin.TopicControlStatusPaused, false)
		topics.wound(sess.TopicID, sess.LastTurnID, gatewayplugin.TopicTurnStatusStopped)
		topics.hold(sess.TopicID, gatewayplugin.TopicControlStatusActive, false)
		controlChanged(t, mgr, sess.TopicID, gatewayplugin.TopicControlStatusActive, false)
		if sess, _ = mgr.GetAttemptSession(context.Background(), "it", "t", 1); len(topics.sendCalls) != i+1 || sess.State.IsTerminal() {
			t.Fatalf("pause %d: %d sent, %s (%s)", i+1, len(topics.sendCalls), sess.State, sess.OutcomeReason)
		}
	}
	topics.wound(sess.TopicID, sess.LastTurnID, gatewayplugin.TopicTurnStatusStopped)
	turnEnded(t, mgr, sess.TopicID, sess.LastTurnID, gatewayplugin.TopicTurnStatusStopped, "", "")
	if len(*finished) != 1 || (*finished)[0].OutcomeReason != "turn_stopped" {
		t.Fatalf("stopped by the person: %+v", *finished)
	}
}

// "Pause all" pressed while a session is being opened: the gateway refuses it, and nothing has failed.
func TestASessionRefusedByPauseAllOpensAfterwards(t *testing.T) {
	st, _, topics, mgr, finished := openTestEnv(t)
	seedIterationAndTasks(t, st, "it", domain.Task{ID: "t", Title: "T", Description: theWork})
	topics.openErr = gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, "plugin automation is paused", json.RawMessage(`{"reason":"control_blocked","pausedAll":true}`))
	if s := startOne(t, mgr, "it").Session; s.State != store.SessionStateOpening || len(*finished) != 0 {
		t.Fatalf("want it still opening, got %s (%s)", s.State, s.OutcomeReason)
	}
	topics.openErr = nil
	if _, err := mgr.Reconcile(context.Background()); err != nil {
		t.Fatal(err)
	}
	got, _ := mgr.GetAttemptSession(context.Background(), "it", "t", 1)
	if got.State != store.SessionStateRunning || got.AttemptNo != 1 {
		t.Fatalf("want it running, got %s", got.State)
	}
}
