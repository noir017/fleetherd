package retrospective

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// One job that keeps failing piles anomalies up faster than anything can be learnt from them: it is looked back at once,
// and again only when they still come after the window has passed.
func TestABurstIsLookedBackAtOncePerWindow(t *testing.T) {
	m := &Manager{}
	cfg := store.DefaultRetrospectiveConfig("it")
	window := cfg.AnomalyWindowMs
	at := time.Date(2026, 12, 29, 2, 0, 0, 0, time.UTC).UnixMilli()
	it := domain.Iteration{ID: "it", CreatedAt: at}
	for _, tc := range []struct {
		name  string
		last  int64
		count int
		want  bool
	}{
		{"three in a row", 0, 3, true},
		{"three more minutes later", at - 5*60_000, 3, false},
		{"still going on an hour later", at - window, 3, true},
		{"an hour later, but quiet", at - window, 2, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			state := store.RetrospectiveState{LastAnomalyRetroAt: tc.last, LastRetroAt: tc.last}
			got := m.collectSatisfiedReasons(it, cfg, state, store.RetrospectiveActivityStats{AnomalyCount: tc.count}, at, false)
			if slices.Contains(got, ReasonAnomalyBurst) != tc.want {
				t.Fatalf("reasons %v, want a burst: %v", got, tc.want)
			}
		})
	}
}

// A main agent that cannot do it is not asked again on every sweep of the night.
func TestARetrospectiveThatFailsIsRestedFrom(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.seedIteration(t, "it", true)
	for i := 1; i <= 10; i++ {
		env.addTask(t, "it", fmt.Sprintf("T%d", i), domain.SourceGoal, domain.TaskAccepted, 0)
	}
	var at []time.Duration
	began := env.now
	for env.now.Sub(began) < 24*time.Hour {
		res, err := env.mgr.Evaluate(ctx, TriggerRequest{IterationID: "it"})
		if err != nil {
			t.Fatal(err)
		}
		if res.Action == "started" {
			at = append(at, env.now.Sub(began).Round(time.Minute))
			if _, err := env.st.FailRetrospectiveRun(ctx, "it", res.RunNo, "it never handed anything in"); err != nil {
				t.Fatal(err)
			}
			lease, err := env.st.GetPlannerLease(ctx, "it")
			if err != nil {
				t.Fatal(err)
			}
			_, _ = env.st.ReleasePlannerLease(ctx, "it", lease.SessionID, lease.Token)
		}
		env.advance(5 * time.Minute)
	}
	want := []time.Duration{0, time.Hour, 3 * time.Hour, 7 * time.Hour, 15 * time.Hour, 23 * time.Hour}
	if !slices.Equal(at, want) {
		t.Fatalf("tried at %v, want %v", at, want)
	}
	if res, err := env.mgr.Trigger(ctx, TriggerRequest{IterationID: "it", TriggerKind: ReasonHuman}); err != nil || res.Action != "started" {
		t.Fatalf("the person asks: %+v, %v; want it started at once", res, err)
	}
}

// One that was cut off, by a restart or a permission that was taken back, is asked again soon; one that keeps being cut
// off rests like any other that fails.
func TestARetrospectiveThatWasCutOffIsAskedAgainSoon(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.seedIteration(t, "it", true)
	for i := 1; i <= 10; i++ {
		env.addTask(t, "it", fmt.Sprintf("T%d", i), domain.SourceGoal, domain.TaskAccepted, 0)
	}
	var at []time.Duration
	began := env.now
	for env.now.Sub(began) < 90*time.Minute {
		res, err := env.mgr.Evaluate(ctx, TriggerRequest{IterationID: "it"})
		if err != nil {
			t.Fatal(err)
		}
		if res.Action == "started" {
			at = append(at, env.now.Sub(began))
			run, err := env.st.GetRetrospectiveRun(ctx, "it", res.RunNo)
			if err != nil {
				t.Fatal(err)
			}
			raw, _ := json.Marshal(gatewayplugin.TopicTurnRecord{
				TopicID: run.TopicID, TurnID: run.TurnID, Status: gatewayplugin.TopicTurnStatusFailed, Error: "the topic was closed before this message was answered",
			})
			if _, err := env.mgr.HandleTopicEvent(ctx, gatewayplugin.PluginEvent{Source: gatewayplugin.EventSourceGatewayTopics, Type: gatewayplugin.EventTopicTurnEnded, Object: run.TopicID, Data: raw}); err != nil {
				t.Fatal(err)
			}
		}
		env.advance(5 * time.Minute)
	}
	want := []time.Duration{0, 5 * time.Minute, 10 * time.Minute, 15 * time.Minute, 75 * time.Minute}
	if !slices.Equal(at, want) {
		t.Fatalf("asked at %v, want %v", at, want)
	}
}

// Without the person's permission the gateway would ask them with a card. It is looked back once the permission is there.
func TestNobodyLooksBackWithoutAPermission(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.seedIteration(t, "it", true)
	for i := 1; i <= 10; i++ {
		env.addTask(t, "it", fmt.Sprintf("T%d", i), domain.SourceGoal, domain.TaskAccepted, 0)
	}
	allowed := false
	env.mgr.authorized = func(context.Context, string) bool { return allowed }
	for _, kind := range []string{"", ReasonHuman} {
		if res, err := env.mgr.Trigger(ctx, TriggerRequest{IterationID: "it", TriggerKind: kind}); err != nil || res.Action == "started" || len(env.topics.openCalls) != 0 {
			t.Fatalf("%q: %+v, %v, %d opened", kind, res, err, len(env.topics.openCalls))
		}
	}
	allowed = true
	if res, err := env.mgr.Evaluate(ctx, TriggerRequest{IterationID: "it"}); err != nil || res.Action != "started" {
		t.Fatalf("allowed again: %+v, %v", res, err)
	}
}
