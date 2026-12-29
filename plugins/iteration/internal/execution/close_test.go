package execution_test

import (
	"context"
	"encoding/json"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// A session's process is ended when its work is handed in, and a rework goes on in that very session: neither the
// closing nor the news of it may hit the attempt that has begun there meanwhile.
func TestClosingAFinishedSessionSparesTheReworkInIt(t *testing.T) {
	ctx := context.Background()
	st, _, topics, mgr, _ := openTestEnv(t)
	seedIterationAndTasks(t, st, "it", domain.Task{ID: "T1", Title: "One"})
	start := func(op, reuse string) store.AttemptSession {
		t.Helper()
		r, err := mgr.StartAttempt(ctx, execution.StartAttemptRequest{
			IterationID: "it", TaskID: "T1", AgentID: "worker-a", Cwd: "/tmp/repo", OperationID: op, ReuseTopicID: reuse, ExtraBrief: "do it over",
		})
		if err != nil {
			t.Fatal(err)
		}
		return r.Session
	}
	tell := func(kind string, data any) {
		t.Helper()
		raw, _ := json.Marshal(data)
		if err := mgr.HandleTopicEvent(ctx, gatewayplugin.PluginEvent{Source: gatewayplugin.EventSourceGatewayTopics, Type: kind, Data: raw}); err != nil {
			t.Fatal(err)
		}
	}
	finish := func(s store.AttemptSession) {
		t.Helper()
		if _, err := mgr.HandleSubmitResult(ctx, json.RawMessage(`{"summary":"done"}`), gatewayplugin.SessionActionContext{
			Conversation: s.TopicID, Platform: "web", Agent: "worker-a", Turn: 1,
		}); err != nil {
			t.Fatal(err)
		}
	}
	ended := func(s store.AttemptSession) gatewayplugin.TopicTurnRecord {
		return gatewayplugin.TopicTurnRecord{TurnID: s.LastTurnID, TopicID: s.TopicID, Status: gatewayplugin.TopicTurnStatusDone}
	}

	one := start("op-1", "")
	finish(one)
	done := ended(one)
	topics.setLiveState(one.TopicID, "", &done)
	tell(gatewayplugin.EventTopicTurnEnded, done)
	if len(topics.closed) != 1 {
		t.Fatalf("closed %v, want the finished session once", topics.closed)
	}

	two := start("op-2", one.TopicID)
	if two.TopicID != one.TopicID || two.AttemptNo != 2 {
		t.Fatalf("rework is attempt %d in %s, want 2 in %s", two.AttemptNo, two.TopicID, one.TopicID)
	}
	tell(gatewayplugin.EventTopicClosed, map[string]string{"topicId": one.TopicID}) // of attempt 1, late
	tell(gatewayplugin.EventTopicTurnEnded, done)                                   // and once more
	got, err := st.GetAttemptSession(ctx, "it", "T1", 2)
	if err != nil || got.State.IsTerminal() {
		t.Fatalf("the rework is %s (%s), want it running; err=%v", got.State, got.OutcomeReason, err)
	}
	if len(topics.closed) != 1 {
		t.Fatalf("closed %v: the rework's process went with it", topics.closed)
	}

	// Another turn runs in a session that is done, the person asked something: not under them either.
	finish(two)
	topics.setLiveState(two.TopicID, "", &gatewayplugin.TopicTurnRecord{TurnID: "by-the-person", TopicID: two.TopicID, Status: gatewayplugin.TopicTurnStatusRunning})
	tell(gatewayplugin.EventTopicTurnEnded, ended(two))
	if len(topics.closed) != 1 {
		t.Fatalf("closed %v while the person's turn runs", topics.closed)
	}
	person := gatewayplugin.TopicTurnRecord{TurnID: "by-the-person", TopicID: two.TopicID, Status: gatewayplugin.TopicTurnStatusDone}
	topics.setLiveState(two.TopicID, "", &person)
	tell(gatewayplugin.EventTopicTurnEnded, person)
	if len(topics.closed) != 2 {
		t.Fatalf("closed %v, want it closed again after the person's turn", topics.closed)
	}
}
