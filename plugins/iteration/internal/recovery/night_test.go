package recovery

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// night is an iteration whose agents x and y are out until `back`. The gateway, as with most agents, can only say that it
// knows nothing against them.
type night struct {
	t         *testing.T
	st        *store.Store
	mgr       *Manager
	now       time.Time
	sig       FailureSignal
	back      time.Time
	lasts     time.Duration // a try before it fails
	lanes     int
	escalates bool   // a job may go to the main agent or the person
	well      string // an agent that does its jobs all the while, each in job
	job       time.Duration
	opened    map[string]int
	asked     []string // "task agent", in order
	going     map[string]nightTry
	done      map[string]time.Time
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
	if n.running() >= n.lanes {
		return DispatchResult{}, ErrNotNow
	}
	return DispatchResult{AttemptNo: n.begin(req.TaskID, req.Candidate.AgentID)}, nil
}

func (n *night) Escalate(_ context.Context, e Escalation) (EscalationResult, error) {
	if n.escalates {
		return EscalationResult{}, nil
	}
	n.t.Errorf("%s was handed to the %s at %s: %s", e.TaskID, e.To, n.now.Format("15:04"), e.Reason)
	return EscalationResult{}, nil
}

func (n *night) begin(task, agent string) int {
	n.opened[agent]++
	no := n.going[task].no + 1
	lasts := n.lasts
	if agent == n.well {
		lasts = n.job
	}
	n.going[task] = nightTry{agent: agent, no: no, ends: n.now.Add(lasts)}
	n.asked = append(n.asked, task+" "+agent)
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
		t: t, sig: sig, lasts: lasts, lanes: 2, now: time.Date(2026, 12, 30, 0, 0, 0, 0, time.UTC),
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

// step is half a minute of the plugin: what the scheduler hands out, what has come to its end, and what is due.
func (n *night) step(ctx context.Context, tasks []string) {
	n.t.Helper()
	for _, task := range tasks {
		_, begun := n.going[task]
		if begun || n.running() >= n.lanes {
			continue
		}
		states, err := n.mgr.AgentStates(ctx, "it")
		if err != nil {
			n.t.Fatal(err)
		}
		sel, err := roles.SelectCandidate([]domain.RoleCandidate{{AgentID: "x"}, {AgentID: "y"}}, roles.For("it/"+task, states), nil)
		if err != nil {
			continue
		}
		if ok, err := n.mgr.Trial(ctx, sel.Candidate.AgentID, "it", task); err != nil {
			n.t.Fatal(err)
		} else if ok {
			n.begin(task, sel.Candidate.AgentID)
		}
	}
	for _, task := range tasks {
		n.end(ctx, task)
	}
	if _, err := n.mgr.TickRecovery(ctx, "it", nil); err != nil {
		n.t.Fatal(err)
	}
	n.now = n.now.Add(30 * time.Second)
}

func (n *night) queue(ctx context.Context, tasks []string) {
	n.t.Helper()
	for _, task := range tasks {
		cur, _ := n.st.GetTask(ctx, "it", task)
		if _, err := n.st.UpdateTaskStatus(ctx, "it", task, cur.Version, domain.TaskQueued, "", "", "test"); err != nil {
			n.t.Fatal(err)
		}
	}
}

// Four jobs lose the network at the same moment. Whatever they come to, they do not use up the agent's tries: it is back
// at work within minutes, one job first and, once that has handed something in, all of them.
func TestOneOutageSeenByManyJobsIsSoonOver(t *testing.T) {
	ctx := context.Background()
	tasks := []string{"T1", "T2", "T3", "T4"}
	n := newNight(t, FailureSignal{ErrorMessage: "fetch failed"}, time.Second, tasks...)
	seedWorkerCandidates(t, n.st, "it", "x")
	n.lanes = 4
	for _, task := range tasks {
		n.begin(task, "x")
	}
	n.now = n.now.Add(2 * time.Second)
	for _, task := range tasks {
		n.end(ctx, task)
		n.now = n.now.Add(time.Second)
	}
	n.back = n.now
	for range 12 {
		n.step(ctx, tasks)
	}
	if len(n.done) != len(tasks) || n.opened["x"] != 2*len(tasks) {
		t.Fatalf("six minutes later %d are done, after %v", len(n.done), n.asked)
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
		"no quota":                  {FailureSignal{ErrorMessage: "You have hit your usage limit (429 quota_exhausted). Please try again later."}, time.Second, 12},
		"no network":                {FailureSignal{ErrorMessage: "fetch failed"}, time.Second, 12},
		"silent":                    {FailureSignal{TurnFailureReason: "hung", ErrorMessage: "no output"}, 10 * time.Minute, 12},
		"crashing":                  {FailureSignal{ErrorMessage: "process exited with code 1"}, time.Second, 12},
		"crashing, three at a time": {FailureSignal{ErrorMessage: "process exited with code 1"}, time.Second, 12},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			tasks := []string{"T1", "T2", "T3", "T4", "T5", "T6"}
			n := newNight(t, tc.sig, tc.lasts, tasks...)
			if strings.HasSuffix(name, "three at a time") {
				n.lanes = 3
			}
			n.queue(ctx, tasks)
			night := map[string]int{}
			for n.now.Before(n.back.Add(3 * time.Hour)) {
				if n.step(ctx, tasks); !n.now.Before(n.back) && len(night) == 0 {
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

// The first agent never says a word all night, the one behind it is well. Every job used to be given to the first anew, and
// each waited for it four times: 6 jobs in eight hours, and 2 when what it hung on was a command.
func TestASilentAgentHoldsUpOneJobAnHourAndNotAll(t *testing.T) {
	ctx := context.Background()
	for name, tc := range map[string]struct {
		silence time.Duration // until the gateway gives up on it
		least   int
	}{
		"says nothing": {10 * time.Minute, 19},
		"in a command": {30 * time.Minute, 14},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			var tasks []string
			for i := range 24 {
				tasks = append(tasks, fmt.Sprintf("T%02d", i+1))
			}
			n := newNight(t, FailureSignal{TurnFailureReason: "hung", ErrorMessage: "no output"}, tc.silence, tasks...)
			n.lanes, n.well, n.job = 1, "y", 20*time.Minute
			n.queue(ctx, tasks)
			for n.now.Before(n.back) {
				n.step(ctx, tasks)
			}
			first := map[string]bool{}
			for _, a := range n.asked {
				if task, who, _ := strings.Cut(a, " "); who == "x" {
					first[task] = true
				}
			}
			t.Logf("%d done, %d were given to x: %s", len(n.done), len(first), strings.Join(n.asked, ", "))
			// Its tries, and then one an hour.
			if len(n.done) < tc.least || len(first) > 8 {
				t.Errorf("%d done, want %d; %d jobs were given to x first", len(n.done), tc.least, len(first))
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
	if !n.now.Before(n.back) || g.agent == n.well {
		n.done[task] = n.now
		cur, _ := n.st.GetTask(ctx, "it", task)
		_, _ = n.st.UpdateTaskStatus(ctx, "it", task, cur.Version, domain.TaskAccepted, "", "", "test")
		if err := n.mgr.RecordAgentSuccess(ctx, "it", g.agent); err != nil {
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
