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
	if err != nil || sess.LastTurnID != "" || sess.State != store.SessionStateRunning {
		t.Fatalf("want it running and owed its brief, got %+v, err %v", sess, err)
	}
}
