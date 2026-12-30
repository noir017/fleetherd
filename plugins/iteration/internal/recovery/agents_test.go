package recovery

import (
	"context"
	"testing"
	"time"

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

// rest is how long x still rests in an iteration.
func (n *night) rest(iterationID string) time.Duration {
	n.t.Helper()
	health, err := n.st.AgentHealthIn(context.Background(), iterationID, n.now.UnixMilli())
	if err != nil {
		n.t.Fatal(err)
	}
	if h, out := health["x"]; out {
		return time.UnixMilli(h.CooldownUntil).Sub(n.now).Round(time.Second)
	}
	return 0
}

func (n *night) trial(agent, task string) bool {
	n.t.Helper()
	ok, err := n.mgr.Trial(context.Background(), agent, "it", task)
	if err != nil {
		n.t.Fatal(err)
	}
	return ok
}

func TestAFailureCountsInItsOwnIterationAlone(t *testing.T) {
	ctx := context.Background()
	n := newNight(t, out, time.Second, "T1", "T2", "T3", "T4", "T5")
	for i, want := range []time.Duration{30 * time.Second, time.Minute, 2 * time.Minute, time.Hour, time.Hour} {
		n.once("T1", "x")
		if n.rest("it") != want || n.rest("other") != 0 {
			t.Fatalf("after failure %d it rests for %s, and elsewhere for %s; want %s and nothing", i+1, n.rest("it"), n.rest("other"), want)
		}
		n.now = n.now.Add(want)
	}
	// Its hour is over: one job finds out, and not first the one that failed last.
	if n.trial("x", "T1") || !n.trial("x", "T2") || n.trial("x", "T3") {
		t.Fatal("want T2 alone to be tried")
	}
	if err := n.mgr.RecordAgentSuccess(ctx, "other", "x"); err != nil || n.trial("x", "T3") {
		t.Fatalf("something handed in elsewhere says nothing here, %v", err)
	}
	if err := n.mgr.RecordAgentSuccess(ctx, "it", "x"); err != nil || !n.trial("x", "T3") || !n.trial("x", "T4") {
		t.Fatalf("something was handed in, and it still rests, %v", err)
	}
	if n.once("T5", "x"); n.rest("it") != 30*time.Second {
		t.Fatalf("the count did not begin anew: %s", n.rest("it"))
	}
}

// saying is a gateway that knows how x is.
type saying struct{ obs HealthObservation }

func (s *saying) CheckAgent(_ context.Context, id string) (HealthObservation, bool, error) {
	if id != "x" {
		return HealthObservation{AgentID: id, Available: true}, true, nil
	}
	return s.obs, true, nil
}

// What the gateway says holds everywhere, until the time it names, or until it takes it back.
func TestTheGatewaySaysWhoIsOut(t *testing.T) {
	ctx := context.Background()
	n := newNight(t, FailureSignal{ErrorMessage: "You've hit your session limit"}, time.Second, "T1")
	gw := &saying{HealthObservation{AgentID: "x", Status: string(roles.AgentQuotaExhausted), CooldownUntil: n.now.Add(3 * time.Hour).UnixMilli()}}
	n.mgr.health = gw
	n.once("T1", "x")
	if n.going["T1"].agent != "y" {
		t.Fatalf("T1 is with %s", n.going["T1"].agent)
	}
	for _, it := range []string{"it", "other"} {
		if got := n.rest(it); got < 2*time.Hour+59*time.Minute || got > 3*time.Hour {
			t.Fatalf("in %s it is out for %s, want until the time the gateway named", it, got)
		}
	}
	gw.obs = HealthObservation{AgentID: "x", Available: true}
	if _, err := n.mgr.HearFromGateway(ctx, gw.obs); err != nil || n.rest("it") != 0 || n.rest("other") != 0 {
		t.Fatalf("it is back, and still out for %s, %v", n.rest("it"), err)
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
					if err := n.mgr.RecordAgentSuccess(ctx, "it", "x"); err != nil {
						t.Fatal(err)
					}
				}
				n.end(ctx, "T1")
				if n.running() == 0 && n.going["T1"].agent == "y" && n.opened["y"] == 1+PlanFor("", Classify(tc.sig).Class).Retries {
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
	if err := n.mgr.RecordAgentSuccess(ctx, "it", "x"); err != nil {
		t.Fatal(err)
	}
	for range 4 { // y has had its tries
		if _, err := n.mgr.NoteAgentFailed(ctx, AgentFailure{AgentID: "y", Job: "it/T2", Signal: out}); err != nil {
			t.Fatal(err)
		}
	}
	n.now = n.now.Add(time.Minute)
	if _, err := n.mgr.TickRecovery(ctx, "it", nil); err != nil || n.running() != 1 || n.going["T1"].agent != "x" {
		t.Fatalf("%v, %d at work, %v", n.asked, n.running(), err)
	}
}
