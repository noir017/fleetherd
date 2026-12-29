package retrospective

import (
	"context"
	"fmt"
	"slices"
	"testing"
	"time"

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
