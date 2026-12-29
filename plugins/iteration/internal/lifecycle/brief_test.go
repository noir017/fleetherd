package lifecycle

import (
	"context"
	"strings"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// A session that was still opening when the iteration was paused at once is paused as soon as it is there, and hears its
// whole brief on resume: the pause may have come before the first line reached it.
func TestASessionThatOpensDuringAPauseIsPausedAndGetsItsBriefOnResume(t *testing.T) {
	ctx := context.Background()
	st, _, topics, _, _, _, _, _, mgr, _ := openTestEnv(t)
	mgr.brief = func(_ context.Context, key string) string { return "the whole brief of " + key }
	seedRunningIteration(t, st, "it")

	if err := mgr.PauseLate(ctx, "it"); err != nil || len(topics.controlCalls) != 0 {
		t.Fatalf("not paused: want nothing done, got %d calls, err %v", len(topics.controlCalls), err)
	}
	if _, err := mgr.PauseImmediate(ctx, PauseRequest{IterationID: "it", Actor: "alice"}); err != nil {
		t.Fatal(err)
	}
	seedActiveSession(t, st, "it", "T1", 1, "topic-1", domain.TaskRunning)
	topics.set(gatewayplugin.TopicSummary{TopicID: "topic-1", ControlStatus: gatewayplugin.TopicControlStatusActive, Busy: true})
	for range 2 {
		if err := mgr.PauseLate(ctx, "it"); err != nil {
			t.Fatal(err)
		}
	}
	if len(topics.controlCalls) != 1 || topics.controlCalls[0].Action != gatewayplugin.TopicControlActionPause {
		t.Fatalf("want it paused once, got %+v", topics.controlCalls)
	}
	if _, err := mgr.Resume(ctx, ResumeRequest{IterationID: "it", Actor: "alice"}); err != nil {
		t.Fatal(err)
	}
	if len(topics.sendCalls) != 1 || !strings.Contains(topics.sendCalls[0].Text, "the whole brief of key:it:T1") {
		t.Fatalf("want the brief sent once, got %+v", topics.sendCalls)
	}
}

func TestResumeWithoutPermissionSendsNothingAndTheBriefIsOwed(t *testing.T) {
	ctx := context.Background()
	st, _, topics, _, _, _, _, _, mgr, _ := openTestEnv(t)
	mgr.allowed = func(context.Context, string) bool { return false }
	seedRunningIteration(t, st, "it")
	seedActiveSession(t, st, "it", "T1", 1, "topic-1", domain.TaskRunning)
	if _, err := st.BindAttemptSessionTopic(ctx, "it", "T1", 1, "topic-1", "turn-1", "", "plugin:iteration"); err != nil {
		t.Fatal(err)
	}
	opening(t, st, "it", "key:it:T1")
	topics.set(gatewayplugin.TopicSummary{TopicID: "topic-1", ControlStatus: gatewayplugin.TopicControlStatusActive, Busy: true})
	if _, err := mgr.PauseImmediate(ctx, PauseRequest{IterationID: "it", Actor: "alice"}); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.Resume(ctx, ResumeRequest{IterationID: "it", Actor: "alice"}); err != nil {
		t.Fatal(err)
	}
	if len(topics.sendCalls) != 0 {
		t.Fatalf("a message without permission puts a card up: %+v", topics.sendCalls)
	}
	sess, err := st.GetAttemptSession(ctx, "it", "T1", 1)
	if err != nil || !owed(t, st, "key:it:T1") || sess.State != store.SessionStateRunning {
		t.Fatalf("want it running and owed its brief, got %+v, err %v", sess, err)
	}
}

func opening(t *testing.T, st *store.Store, iter, key string) {
	t.Helper()
	if _, err := st.SaveSessionOpening(context.Background(), store.SessionOpening{TopicKey: key, IterationID: iter, ParamsJSON: "{}"}); err != nil {
		t.Fatal(err)
	}
}

func owed(t *testing.T, st *store.Store, key string) bool {
	t.Helper()
	o, err := st.GetSessionOpening(context.Background(), key)
	if err != nil {
		t.Fatal(err)
	}
	return o.Owed
}

// The message that has a session go on is the turn it is in from then on, and pays what the pause owed it. While the
// stopped turn is still winding down, or the main topic has everything paused, nothing is sent, and the debt stays.
func TestAResumeKnowsWhichTurnItBegan(t *testing.T) {
	ctx := context.Background()
	for name, c := range map[string]struct {
		topic gatewayplugin.TopicSummary
		sent  int
	}{
		"stopped":              {gatewayplugin.TopicSummary{ControlStatus: gatewayplugin.TopicControlStatusPaused}, 1},
		"still winding down":   {gatewayplugin.TopicSummary{ControlStatus: gatewayplugin.TopicControlStatusPaused, Busy: true}, 0},
		"everything is paused": {gatewayplugin.TopicSummary{ControlStatus: gatewayplugin.TopicControlStatusPaused, PausedAll: true}, 0},
	} {
		t.Run(name, func(t *testing.T) {
			st, _, topics, _, _, _, _, _, mgr, _ := openTestEnv(t)
			seedRunningIteration(t, st, "it")
			seedActiveSession(t, st, "it", "T1", 1, "topic-1", domain.TaskRunning)
			opening(t, st, "it", "key:it:T1")
			topics.set(gatewayplugin.TopicSummary{TopicID: "topic-1", ControlStatus: gatewayplugin.TopicControlStatusActive, Busy: true})
			if _, err := mgr.PauseImmediate(ctx, PauseRequest{IterationID: "it", Actor: "alice"}); err != nil {
				t.Fatal(err)
			}
			if !owed(t, st, "key:it:T1") {
				t.Fatal("paused, and nobody would know that it was the pause that ended its turn")
			}
			c.topic.TopicID = "topic-1"
			topics.set(c.topic)
			if _, err := mgr.Resume(ctx, ResumeRequest{IterationID: "it", Actor: "alice"}); err != nil {
				t.Fatal(err)
			}
			sess, err := st.GetAttemptSession(ctx, "it", "T1", 1)
			if err != nil || len(topics.sendCalls) != c.sent || owed(t, st, "key:it:T1") != (c.sent == 0) || (sess.LastTurnID != "") != (c.sent == 1) {
				t.Fatalf("sent %d, owed %v, turn %q, err %v", len(topics.sendCalls), owed(t, st, "key:it:T1"), sess.LastTurnID, err)
			}
		})
	}
}

// Killed in the middle of pausing: what it had not come to is paused when the plugin is back, and goes on with the rest.
func TestAPauseCutOffIsFinishedAndResumed(t *testing.T) {
	ctx := context.Background()
	st, _, topics, _, _, _, _, _, mgr, _ := openTestEnv(t)
	seedRunningIteration(t, st, "it")
	if _, err := mgr.PauseImmediate(ctx, PauseRequest{IterationID: "it", Actor: "alice"}); err != nil {
		t.Fatal(err)
	}
	seedActiveSession(t, st, "it", "T1", 1, "topic-1", domain.TaskRunning)
	topics.set(gatewayplugin.TopicSummary{TopicID: "topic-1", ControlStatus: gatewayplugin.TopicControlStatusActive})
	if _, err := mgr.ReconcileStartup(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.Resume(ctx, ResumeRequest{IterationID: "it", Actor: "alice"}); err != nil {
		t.Fatal(err)
	}
	if n := len(topics.controlCalls); n != 2 || topics.controlCalls[1].Action != gatewayplugin.TopicControlActionResume || len(topics.sendCalls) != 1 {
		t.Fatalf("want it paused, resumed and told, got %+v and %d messages", topics.controlCalls, len(topics.sendCalls))
	}
}
