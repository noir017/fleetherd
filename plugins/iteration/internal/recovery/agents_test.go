package recovery

import (
	"context"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
)

var out = FailureSignal{ErrorMessage: "fetch failed"}

// once gives a job to an agent and has it fail. Within half a minute that would be the same trouble as the one before.
func (n *night) once(task, agent string) {
	n.t.Helper()
	n.now = n.now.Add(time.Second)
	n.begin(task, agent)
	n.now = n.now.Add(2 * time.Second)
	n.end(context.Background(), task)
}

func (n *night) state(agent string) roles.AgentAvailability {
	n.t.Helper()
	states, err := n.mgr.AgentStates(context.Background())
	if err != nil {
		n.t.Fatal(err)
	}
	return states[agent]
}

// rest is how long x still rests.
func (n *night) rest() time.Duration {
	h, err := n.st.GetAgentHealth(context.Background(), "x")
	if err != nil || h.Status == string(roles.AgentAvailable) {
		return 0
	}
	return time.UnixMilli(h.CooldownUntil).Sub(n.now).Round(time.Minute)
}

func TestAnAgentRestsAfterTwoJobsInARow(t *testing.T) {
	ctx := context.Background()
	n := newNight(t, out, time.Second, "T1", "T2", "T3", "T4", "T5", "T6")
	for range 4 {
		n.once("T1", "x")
		n.now = n.now.Add(time.Minute)
	}
	if n.rest() != 0 {
		t.Fatal("it rests over one job, which may be the job's own doing")
	}
	n.once("T2", "x")
	if n.rest() != time.Hour {
		t.Fatalf("after a second job it rests for %s, want an hour", n.rest())
	}
	for i, want := range []time.Duration{2 * time.Hour, 4 * time.Hour, 4 * time.Hour} {
		n.now = n.now.Add(n.rest())
		// The gateway knows nothing against it. That is not a job done.
		if _, err := n.mgr.HearFromGateway(ctx, HealthObservation{AgentID: "x", Available: true}); err != nil {
			t.Fatal(err)
		}
		if ok, err := n.mgr.Trial(ctx, "x", "it", "T3"); err != nil || !ok {
			t.Fatalf("one job finds out: %v, %v", ok, err)
		}
		if ok, err := n.mgr.Trial(ctx, "x", "it", "T4"); err != nil || ok {
			t.Fatalf("and only one: %v, %v", ok, err)
		}
		n.once("T3", "x")
		if n.rest() != want {
			t.Fatalf("rest %d is %s, want %s", i+2, n.rest(), want)
		}
	}
	if err := n.mgr.RecordAgentSuccess(ctx, "x"); err != nil {
		t.Fatal(err)
	}
	n.once("T5", "x")
	if n.rest() != 0 {
		t.Fatal("something was handed in, and the count did not begin anew")
	}
	n.now = n.now.Add(time.Minute)
	n.once("T6", "x")
	if n.rest() != time.Hour {
		t.Fatalf("the rests did not begin anew: %s", n.rest())
	}
}

// With somebody else there an agent rests for as long as it is to; with nobody, the one whose hour is over first is tried.
func TestWithEverybodyRestingTheFirstToBeDueIsTried(t *testing.T) {
	n := newNight(t, out, time.Second, "T1", "T2", "T3", "T4")
	both := []domain.RoleCandidate{{AgentID: "x"}, {AgentID: "y"}}
	n.once("T1", "x")
	n.now = n.now.Add(time.Minute)
	n.once("T2", "x")
	n.now = n.now.Add(61 * time.Minute)
	n.once("T3", "x") // its trial: two hours from here
	n.once("T3", "y")
	n.now = n.now.Add(65 * time.Minute)
	pick := func() string {
		states, err := n.mgr.AgentStates(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		sel, err := roles.SelectOrTry(both, roles.For("it/T4", states), nil)
		if err != nil {
			return "nobody"
		}
		return sel.Candidate.AgentID
	}
	if n.rest() < 50*time.Minute || n.state("x").Early == 0 {
		t.Fatalf("x rests for %s: %+v", n.rest(), n.state("x"))
	}
	if got := pick(); got != "y" {
		t.Fatalf("y is well, and %s is asked", got)
	}
	n.once("T4", "y") // the second in a row
	if got := pick(); got != "x" {
		t.Fatalf("nobody is well, x may be tried, and %s is asked", got)
	}
}

// "I could not do it" is an answer, but no job done: it does not count against an agent, and clears nothing either.
func TestOnlyAJobDoneClearsWhatWasCounted(t *testing.T) {
	n := newNight(t, out, time.Second, "T1", "T2", "T3")
	n.once("T1", "x")
	n.sig = FailureSignal{ReportedByAgent: true, ErrorMessage: "I could not do it"}
	n.escalates = true
	n.once("T2", "x")
	if n.rest() != 0 {
		t.Fatalf("it rests for %s over an answer", n.rest())
	}
	n.sig = out
	n.now = n.now.Add(time.Minute)
	n.once("T3", "x")
	if n.rest() != time.Hour {
		t.Fatalf("it rests for %s, want an hour", n.rest())
	}
}

// Out of quota with one job, and done with another since: the job that both had to turn down goes to it at once. One that
// every agent dies of, while they do well with others, waits by itself, and holds up nobody.
func TestAJobNobodyGotDoneWaitsByItself(t *testing.T) {
	for name, tc := range map[string]struct {
		sig  FailureSignal
		want string
	}{
		"out of quota": {FailureSignal{ErrorMessage: "You have hit your usage limit"}, "x"},
		"silent":       {FailureSignal{TurnFailureReason: "hung"}, ""},
	} {
		t.Run(name, func(t *testing.T) {
			ctx := context.Background()
			n := newNight(t, tc.sig, time.Second, "T1", "T2")
			n.begin("T1", "x")
			for range 12 { // T1 goes from x to y, and T2 is done by x meanwhile
				n.now = n.now.Add(time.Minute)
				if n.going["T1"].agent == "y" {
					if err := n.mgr.RecordAgentSuccess(ctx, "x"); err != nil {
						t.Fatal(err)
					}
				}
				n.end(ctx, "T1")
				if n.running() == 0 && n.going["T1"].agent == "y" && n.opened["y"] == 1+PlanFor("", classifyAt(tc.sig, n.now).Class).Retries {
					break
				}
				if _, err := n.mgr.TickRecovery(ctx, "it", nil); err != nil {
					t.Fatal(err)
				}
			}
			had := len(n.asked)
			if _, err := n.mgr.TickRecovery(ctx, "it", nil); err != nil {
				t.Fatal(err)
			}
			got := ""
			if len(n.asked) > had {
				got = n.going["T1"].agent
			}
			if got != tc.want {
				t.Fatalf("after %v it is given to %q, want %q", n.asked, got, tc.want)
			}
			if tc.want != "" {
				return
			}
			n.now = n.now.Add(61 * time.Minute)
			if _, err := n.mgr.TickRecovery(ctx, "it", nil); err != nil || n.going["T1"].agent != "x" {
				t.Fatalf("an hour later: %v %v", n.asked, err)
			}
		})
	}
}

// T1 went from x to y, and is to be tried by y again when y goes to rest over another job. By then x is well: T1 goes back
// to x at its time, and does not wait hours for y.
func TestAJobDoesNotWaitForARestingAgentWhileAnotherIsWell(t *testing.T) {
	ctx := context.Background()
	n := newNight(t, FailureSignal{TurnFailureReason: "hung"}, time.Second, "T1", "T2")
	n.begin("T1", "x")
	for n.going["T1"].agent == "x" || n.running() > 0 {
		n.now = n.now.Add(31 * time.Second)
		n.end(ctx, "T1")
		if n.going["T1"].agent == "y" && n.running() == 0 {
			break // y has failed once with it, and is to try it again in half a minute
		}
		if _, err := n.mgr.TickRecovery(ctx, "it", nil); err != nil {
			t.Fatal(err)
		}
	}
	if err := n.mgr.RecordAgentSuccess(ctx, "x"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := n.mgr.NoteAgentFailed(ctx, AgentFailure{AgentID: "y", Job: "it/T2", Signal: out, Out: true}); err != nil {
		t.Fatal(err)
	}
	n.now = n.now.Add(time.Minute)
	if _, err := n.mgr.TickRecovery(ctx, "it", nil); err != nil || n.running() != 1 || n.going["T1"].agent != "x" {
		t.Fatalf("%v, %d at work, %v", n.asked, n.running(), err)
	}
}
