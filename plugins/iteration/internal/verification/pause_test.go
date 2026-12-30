package verification

import (
	"context"
	"encoding/json"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/session"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// A reviewer's session that a person pauses, takes over, or stops with everything else goes on when it is given back.
func TestAReviewGivenBackGoesOn(t *testing.T) {
	ctx := context.Background()
	const active, paused, taken = gatewayplugin.TopicControlStatusActive, gatewayplugin.TopicControlStatusPaused, gatewayplugin.TopicControlStatusTakenOver
	for how, held := range map[string]struct {
		status gatewayplugin.TopicControlStatus
		all    bool
	}{"paused": {paused, false}, "taken over": {taken, false}, "all paused": {active, true}} {
		for _, heard := range []string{"stop first", "resume first", "neither"} {
			t.Run(how+"/"+heard, func(t *testing.T) {
				_, topics, _, _, mgr, completed := setupTestEnv(t)
				res, err := mgr.StartVerification(ctx, StartVerificationRequest{IterationID: "iter-1", TaskID: "T1", AttemptNo: 1, GrantID: "g", OperationID: "op"})
				if err != nil {
					t.Fatal(err)
				}
				run := *res.Run
				hold := func(status gatewayplugin.TopicControlStatus, all, tell bool) {
					sum := topics.topicsByID[run.TopicID]
					sum.ControlStatus, sum.PausedAll = status, all
					topics.topicsByID[run.TopicID] = sum
					if !tell {
						return
					}
					data, _ := json.Marshal(map[string]any{"topicId": run.TopicID, "actor": "human", "controlStatus": status, "pausedAll": all})
					if err := mgr.HandleTopicEvent(ctx, gatewayplugin.PluginEvent{Source: gatewayplugin.EventSourceGatewayTopics, Type: gatewayplugin.EventTopicControlChanged, Object: run.TopicID, Data: data}); err != nil {
						t.Fatal(err)
					}
				}
				stopped := func(tell bool) {
					turn := &gatewayplugin.TopicTurnRecord{TurnID: run.LastTurnID, TopicID: run.TopicID, Status: gatewayplugin.TopicTurnStatusStopped}
					topics.latestTurns[run.TopicID] = turn
					sum := topics.topicsByID[run.TopicID]
					sum.Busy = false
					topics.topicsByID[run.TopicID] = sum
					if !tell {
						return
					}
					data, _ := json.Marshal(turn)
					if err := mgr.HandleTopicEvent(ctx, gatewayplugin.PluginEvent{Source: gatewayplugin.EventSourceGatewayTopics, Type: gatewayplugin.EventTopicTurnEnded, Object: run.TopicID, Data: data}); err != nil {
						t.Fatal(err)
					}
				}
				look := func() {
					if err := mgr.ReconcileIteration(ctx, "iter-1"); err != nil {
						t.Fatal(err)
					}
				}
				sum := topics.topicsByID[run.TopicID]
				sum.Busy = true
				topics.topicsByID[run.TopicID] = sum
				switch heard {
				case "stop first":
					hold(held.status, held.all, true)
					stopped(true)
					hold(active, false, true)
				case "resume first":
					hold(held.status, held.all, true)
					hold(active, false, true)
					if len(topics.sendCalls) != 0 {
						t.Fatal("sent into the turn that is being stopped")
					}
					stopped(true)
				case "neither":
					hold(held.status, held.all, false)
					stopped(false)
					look()
					hold(active, false, false)
					look()
				}
				look()
				got, err := mgr.GetRun(ctx, "iter-1", "T1", run.VerificationNo)
				if err != nil || got.Outcome != store.VerificationRunning || len(*completed) != 0 {
					t.Fatalf("want it going on, got %s (%s), completed %+v, err %v", got.Outcome, got.OutcomeReason, *completed, err)
				}
				if len(topics.sendCalls) != 1 || got.LastTurnID == run.LastTurnID {
					t.Fatalf("want its brief sent once, got %d, turn %s", len(topics.sendCalls), got.LastTurnID)
				}
			})
		}
	}
}

// The permission is taken back between the look at it and the opening, and given again: the review goes on by itself,
// and nobody has failed.
func TestAReviewWhosePermissionWasTakenBackWhileItOpenedGoesOn(t *testing.T) {
	ctx := context.Background()
	st, topics, _, arts, _, completed := setupTestEnv(t)
	looks, back := 0, false
	mgr := NewManager(Dependencies{
		Store: st, Topics: topics, Artifacts: arts,
		Sessions:    session.NewOpener(st, topics, func(context.Context, string) bool { looks++; return looks == 1 || back }),
		OnCompleted: func(_ context.Context, ev VerificationCompletedEvent) { *completed = append(*completed, ev) },
	})
	res, err := mgr.StartVerification(ctx, StartVerificationRequest{IterationID: "iter-1", TaskID: "T1", AttemptNo: 1, GrantID: "g", OperationID: "op"})
	if err != nil {
		t.Fatal(err)
	}
	look := func() store.VerificationRun {
		t.Helper()
		if _, err := mgr.Reconcile(ctx); err != nil {
			t.Fatal(err)
		}
		run, err := mgr.GetRun(ctx, "iter-1", "T1", res.Run.VerificationNo)
		if err != nil {
			t.Fatal(err)
		}
		return run
	}
	if run := look(); run.Outcome != store.VerificationOpening || len(topics.openCalls) != 0 || len(*completed) != 0 {
		t.Fatalf("without permission: %+v, opened %d, ended %+v", run, len(topics.openCalls), *completed)
	}
	back = true
	if run := look(); run.Outcome != store.VerificationRunning || run.TopicID == "" {
		t.Fatalf("given again: %+v", run)
	}
}
