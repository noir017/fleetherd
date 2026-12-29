package recovery

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// night is an iteration whose agents x and y are out until `back`. The gateway, as with most agents, can only say that it
// knows nothing against them.
type night struct {
	t      *testing.T
	st     *store.Store
	mgr    *Manager
	now    time.Time
	sig    FailureSignal
	back   time.Time
	lasts  time.Duration // a try before it fails
	opened map[string]int
	going  map[string]nightTry
	done   map[string]time.Time
}

type nightTry struct {
	agent string
	no    int
	ends  time.Time
}

func (n *night) CheckAgent(_ context.Context, id string) (HealthObservation, bool, error) {
	return HealthObservation{AgentID: id, Available: true, Status: string(roles.AgentAvailable), Reason: "available"}, true, nil
}

func (n *night) Dispatch(_ context.Context, req DispatchRequest) (DispatchResult, error) {
	if n.running() >= 2 {
		return DispatchResult{}, ErrNotNow
	}
	return DispatchResult{AttemptNo: n.begin(req.TaskID, req.Candidate.AgentID)}, nil
}

func (n *night) Escalate(_ context.Context, e Escalation) (EscalationResult, error) {
	n.t.Errorf("%s was handed to the %s at %s: %s", e.TaskID, e.To, n.now.Format("15:04"), e.Reason)
	return EscalationResult{}, nil
}

func (n *night) begin(task, agent string) int {
	n.opened[agent]++
	no := n.going[task].no + 1
	n.going[task] = nightTry{agent: agent, no: no, ends: n.now.Add(n.lasts)}
	_, ok, err := n.st.TakeDispatchSlot(context.Background(), store.SlotRequest{
		IterationID: "it", TaskID: task, AgentID: agent, OperationID: fmt.Sprintf("%s-%d", task, no), Limit: 9,
	})
	if err != nil || !ok {
		n.t.Fatalf("slot of %s: %v, %v", task, ok, err)
	}
	cur, err := n.st.GetTask(context.Background(), "it", task)
	if err == nil {
		_, err = n.st.UpdateTaskStatus(context.Background(), "it", task, cur.Version, domain.TaskRunning, "", "", "test")
	}
	if err == nil {
		_, _, err = n.st.CreateAttempt(context.Background(), domain.TaskAttempt{
			IterationID: "it", TaskID: task, AttemptNo: no, AgentID: agent, Role: domain.RoleWorker, Status: domain.AttemptStarting,
		}, fmt.Sprintf("ev-%s-%d", task, no), "test")
	}
	if err == nil {
		_, _, err = n.st.CreateAttemptSession(context.Background(), store.AttemptSession{
			IterationID: "it", TaskID: task, AttemptNo: no, AgentID: agent, TopicKey: fmt.Sprintf("%s-%d", task, no), OpenOperationID: fmt.Sprintf("%s-%d", task, no),
		})
	}
	if err != nil {
		n.t.Fatal(err)
	}
	return no
}

func newNight(t *testing.T, sig FailureSignal, lasts time.Duration, tasks ...string) *night {
	t.Helper()
	n := &night{
		t: t, sig: sig, lasts: lasts, now: time.Date(2026, 12, 30, 0, 0, 0, 0, time.UTC),
		opened: map[string]int{}, going: map[string]nightTry{}, done: map[string]time.Time{},
	}
	st, err := store.Open(context.Background(), t.TempDir(), store.Options{Now: func() time.Time { return n.now }})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	n.st, n.back = st, n.now.Add(8*time.Hour)
	seedIterationAndTasks(t, st, "it", tasks...)
	seedWorkerCandidates(t, st, "it", "x", "y")
	n.mgr = NewManager(Dependencies{Store: st, Dispatcher: n, Escalator: n, Health: n, Now: func() time.Time { return n.now }})
	return n
}

// Four jobs lose the network at the same moment. That is one failure of the agent, not four: each is done again at once,
// and the agent does not go to rest over it.
func TestOneOutageSeenByManyJobsCountsOnce(t *testing.T) {
	ctx := context.Background()
	tasks := []string{"T1", "T2", "T3", "T4"}
	n := newNight(t, FailureSignal{ErrorMessage: "fetch failed"}, time.Second, tasks...)
	for round, rests := range []bool{false, true} { // when it goes on, it is no moment's trouble any more
		for _, task := range tasks {
			n.begin(task, "x")
		}
		n.now = n.now.Add(2 * time.Second)
		for _, task := range tasks {
			n.end(ctx, task)
			n.now = n.now.Add(time.Second)
		}
		states, err := n.mgr.AgentStates(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if _, out := states["x"]; out != rests {
			t.Fatalf("after %d outages: resting is %v, want %v", round+1, out, rests)
		}
	}
}

// With everybody out for eight hours, only a try now and then looks whether they are back, and the work goes on by itself
// within the hour. "Available", said by a gateway that cannot read the quota, used to begin the rests anew each time: 108
// sessions a night without quota, 375 without a network.
func TestANightWithEverybodyOutCostsLittle(t *testing.T) {
	ctx := context.Background()
	for name, tc := range map[string]struct {
		sig   FailureSignal
		lasts time.Duration
		most  int // sessions per agent in eight hours
	}{
		"no quota":   {FailureSignal{ErrorMessage: "You have hit your usage limit (429 quota_exhausted). Please try again later."}, time.Second, 12},
		"no network": {FailureSignal{ErrorMessage: "fetch failed"}, time.Second, 18},
		"silent":     {FailureSignal{TurnFailureReason: "hung", ErrorMessage: "no output"}, 10 * time.Minute, 13},
		"crashing":   {FailureSignal{ErrorMessage: "process exited with code 1"}, time.Second, 18},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			tasks := []string{"T1", "T2", "T3", "T4", "T5", "T6"}
			n := newNight(t, tc.sig, tc.lasts, tasks...)
			st := n.st
			for _, task := range tasks {
				cur, _ := st.GetTask(ctx, "it", task)
				if _, err := st.UpdateTaskStatus(ctx, "it", task, cur.Version, domain.TaskQueued, "", "", "test"); err != nil {
					t.Fatal(err)
				}
			}

			night := map[string]int{}
			for n.now.Before(n.back.Add(3 * time.Hour)) {
				for _, task := range tasks { // what the scheduler does: two at a time, by priority
					cur, _ := st.GetTask(ctx, "it", task)
					_, waits := n.going[task]
					if len(n.done) == len(tasks) || waits || cur.Status != domain.TaskQueued || n.running() >= 2 {
						continue
					}
					states, err := n.mgr.AgentStates(ctx)
					if err != nil {
						t.Fatal(err)
					}
					self := "it/" + task
					if sel, err := roles.SelectCandidate([]domain.RoleCandidate{{AgentID: "x"}, {AgentID: "y"}}, roles.For(self, states), nil); err == nil {
						if ok, err := n.mgr.Trial(ctx, sel.Candidate.AgentID, "it", task); err != nil {
							t.Fatal(err)
						} else if ok {
							n.begin(task, sel.Candidate.AgentID)
						}
					}
				}
				for _, task := range tasks {
					n.end(ctx, task)
				}
				if _, err := n.mgr.TickRecovery(ctx, "it", nil); err != nil {
					t.Fatal(err)
				}
				if n.now = n.now.Add(30 * time.Second); !n.now.Before(n.back) && len(night) == 0 {
					for a, c := range n.opened {
						night[a] = c
					}
				}
			}
			t.Logf("sessions in eight hours: %v", night)
			for _, a := range []string{"x", "y"} {
				if night[a] > tc.most {
					t.Errorf("%s was asked %d times, want at most %d", a, night[a], tc.most)
				}
			}
			first := time.Duration(1 << 62)
			for _, at := range n.done {
				first = min(first, at.Sub(n.back))
			}
			if len(n.done) != len(tasks) || first > time.Hour+tc.lasts {
				t.Errorf("%d of %d done, the first %s after they were back", len(n.done), len(tasks), first)
			}
		})
	}
}

func (n *night) running() int {
	c := 0
	for _, g := range n.going {
		if !g.ends.IsZero() {
			c++
		}
	}
	return c
}

func (n *night) end(ctx context.Context, task string) {
	g, ok := n.going[task]
	if !ok || g.ends.IsZero() || g.ends.After(n.now) {
		return
	}
	g.ends = time.Time{}
	n.going[task] = g
	if claim, err := n.st.GetActiveDispatchClaimByTask(ctx, "it", task); err != nil {
		n.t.Fatal(err)
	} else if _, _, err := n.st.ReleaseDispatchClaim(ctx, claim.ID, store.ClaimStateReleased, "", "", "", "", "", "test"); err != nil {
		n.t.Fatal(err)
	}
	if !n.now.Before(n.back) {
		n.done[task] = n.now
		cur, _ := n.st.GetTask(ctx, "it", task)
		_, _ = n.st.UpdateTaskStatus(ctx, "it", task, cur.Version, domain.TaskAccepted, "", "", "test")
		if err := n.mgr.RecordAgentSuccess(ctx, g.agent); err != nil {
			n.t.Fatal(err)
		}
		return
	}
	if _, err := n.mgr.HandleFailure(ctx, HandleFailureRequest{
		IterationID: "it", TaskID: task, AttemptNo: g.no, AgentID: g.agent, Signal: n.sig,
	}); err != nil {
		n.t.Fatal(fmt.Errorf("%s: %w", task, err))
	}
}
