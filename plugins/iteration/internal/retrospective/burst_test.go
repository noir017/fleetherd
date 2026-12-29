package retrospective

import (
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
