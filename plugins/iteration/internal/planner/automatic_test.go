package planner

import (
	"context"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// The sweep asks every few seconds. A main agent whose turns fail is called again ever more rarely, not every time.
func TestFailedPlanningTurnsBackOff(t *testing.T) {
	ctx := context.Background()
	env := newTestEnv(t)
	env.seedIteration(t, "it", "ship it")
	calls := func(d time.Duration) int {
		before := env.topics.sendCalls
		for end := env.now.Add(d); env.now.Before(end); env.advance(15 * time.Second) {
			res, err := env.mgr.TriggerPlan(ctx, TriggerRequest{IterationID: "it"})
			if err != nil {
				t.Fatal(err)
			}
			if res.Invoked {
				emitTurnEnded(t, env.mgr, res.TopicID, res.TurnID, gatewayplugin.TopicTurnStatusFailed, 10, 10)
			}
		}
		return env.topics.sendCalls - before
	}
	if n := calls(time.Hour); n < 4 || n > 7 {
		t.Fatalf("called %d times in the first hour, want about 6", n)
	}
	if n := calls(8 * time.Hour); n > 9 {
		t.Fatalf("called %d times in the eight hours after, want one an hour", n)
	}
	// What the person writes does not wait for that.
	if res, err := env.mgr.TriggerPlan(ctx, TriggerRequest{IterationID: "it", Force: true}); err != nil || !res.Invoked {
		t.Fatalf("forced: %+v, %v", res, err)
	}
}

// Nothing in the plan has changed since it last looked, and what it found then waits for a person.
func TestExploringDoesNotRepeatItselfOverAnUnchangedPlan(t *testing.T) {
	ctx := context.Background()
	env := newTestEnv(t)
	env.seedIteration(t, "it", "look around")
	if _, err := env.mgr.SaveConfig(ctx, store.ManagerConfig{IterationID: "it", ExploreEnabled: true, ExploreMinReadyTasks: 2, ExploreBatchSize: 1, ExploreBaseIntervalMs: 300_000}); err != nil {
		t.Fatal(err)
	}
	explore := func() TriggerResult {
		res, err := env.mgr.TriggerExplore(ctx, TriggerRequest{IterationID: "it"})
		if err != nil {
			t.Fatal(err)
		}
		return res
	}
	first := explore()
	if !first.Invoked {
		t.Fatalf("first: %+v", first)
	}
	env.advance(time.Second)
	emitTurnEnded(t, env.mgr, first.TopicID, first.TurnID, gatewayplugin.TopicTurnStatusDone, 10, 10)
	env.advance(15 * time.Second)
	if res := explore(); res.Invoked || res.SkipReason != "explore_backoff_active" {
		t.Fatalf("unchanged plan: %+v", res)
	}
	if _, _, err := env.st.CreateTask(ctx, domain.Task{IterationID: "it", ID: "T1", Title: "new", Kind: domain.TaskKindComplete, Source: domain.SourceManual, Status: domain.TaskPendingApproval}, "ev", "human"); err != nil {
		t.Fatal(err)
	}
	if res := explore(); !res.Invoked {
		t.Fatalf("changed plan: %+v", res)
	}
}

type busyTopics struct{ *fakeTopics }

func (b busyTopics) GetTopic(context.Context, gatewayplugin.GetTopicParams) (gatewayplugin.GetTopicResult, error) {
	return gatewayplugin.GetTopicResult{Topic: gatewayplugin.TopicSummary{TopicID: b.topicID, Busy: true}}, nil
}

// A turn that takes longer than its lease keeps it, or a second turn would be started beside it.
func TestSweepKeepsTheLeaseOfARunningTurn(t *testing.T) {
	ctx := context.Background()
	env := newTestEnv(t)
	env.seedIteration(t, "it", "think hard")
	env.mgr.topics = busyTopics{env.topics}
	if res, err := env.mgr.TriggerPlan(ctx, TriggerRequest{IterationID: "it"}); err != nil || !res.Invoked {
		t.Fatalf("%+v, %v", res, err)
	}
	for i := 0; i < 80; i++ { // 20 minutes; the lease is for 5
		env.advance(15 * time.Second)
		if err := env.mgr.ReconcileIteration(ctx, "it"); err != nil {
			t.Fatal(err)
		}
		if res, err := env.mgr.TriggerPlan(ctx, TriggerRequest{IterationID: "it"}); err != nil || res.Invoked {
			t.Fatalf("a second turn after %d s: %+v, %v", 15*(i+1), res, err)
		}
	}
}
