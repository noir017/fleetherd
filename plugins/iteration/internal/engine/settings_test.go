package engine

import (
	"context"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

var agentActor = Actor{Kind: ActorAgent, ID: "web#main#agent", Agent: "boss"}

const callToken = "call-token-0123456789abcdef"

// set is an edit that changes the settings by fn.
func set(fn func(c *store.Config)) func(store.Iteration) (store.Config, []*store.Msg) {
	return func(it store.Iteration) (store.Config, []*store.Msg) {
		c := it.Config
		c.Workers = slices.Clone(c.Workers)
		fn(&c)
		return c, nil
	}
}

func (r *rig) asks() int {
	r.gw.mu.Lock()
	defer r.gw.mu.Unlock()
	return len(r.gw.asks)
}

// A wider setting asks for a new grant with the call's token; the session already under way keeps the grant it was
// sent under, and the sessions after it go under the new one.
func TestSettingsChangeWhileItRunsAndApplyFromTheNextSessionOn(t *testing.T) {
	r := newRig(t)
	r.gw.strictGrants = true
	r.gw.holdTurn = make(chan struct{})
	p := r.plan("k", "one", "two", "three")
	p.Config.Concurrency = 1
	it, err := r.eng.Begin(context.Background(), p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return sends(r) == 1 })
	before, _ := r.st.Iteration(context.Background(), it.ID)

	res, err := r.eng.Reconfigure(context.Background(), agentActor, it.ID, Approval{CallToken: callToken}, set(func(c *store.Config) {
		c.Concurrency = 3
		c.Workers = []store.Candidate{{Agent: "other", Host: "local"}}
	}))
	if err != nil || !res.OK || strings.Join(res.Changed, ",") != "concurrency,workers" {
		t.Fatalf("%+v %v", res, err)
	}
	if n := r.asks(); n != 2 {
		t.Fatalf("%d grant requests, want the start's and the change's", n)
	}
	ask := r.gw.asks[1]
	if ask.SessionCallToken != callToken || ask.ApprovalToken != "" || !slices.Contains(ask.Agents, "other") || ask.ScopeID != it.ID {
		t.Fatalf("the change asked for %+v", ask)
	}
	after, _ := r.st.Iteration(context.Background(), it.ID)
	if after.GrantID == before.GrantID || after.Config.Concurrency != 3 {
		t.Fatalf("grant %s -> %s, concurrency %d", before.GrantID, after.GrantID, after.Config.Concurrency)
	}
	waitFor(t, func() bool { return sends(r) == 3 })
	close(r.gw.holdTurn)
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)

	grants := map[string]string{}
	for _, pr := range r.gw.sent() {
		grants[r.gw.topic(pr.topic).agent] += pr.grant + " "
	}
	if strings.TrimSpace(grants["fake"]) != before.GrantID || strings.TrimSpace(grants["other"]) != after.GrantID+" "+after.GrantID {
		t.Fatalf("sessions went under %v; the one under way before the change should keep %s", grants, before.GrantID)
	}
	for _, task := range []string{"t1", "t2", "t3"} {
		runs, _ := r.st.TaskRuns(context.Background(), it.ID, task)
		want := after.GrantID
		if task == "t1" {
			want = before.GrantID
		}
		if len(runs) != 1 || runs[0].Input.GrantID != want || runGrant(after, runs[0]) != want {
			t.Fatalf("task %s ran under %+v, want %s", task, runs, want)
		}
	}
	hist, _ := r.st.History(context.Background(), it.ID, 0, 500)
	var said []string
	for _, h := range hist {
		if h.Kind == "settings" {
			said = append(said, h.Actor+" "+string(h.Detail))
		}
	}
	if len(said) != 1 || !strings.Contains(said[0], "agent:web#main#agent") || !strings.Contains(said[0], after.GrantID) {
		t.Fatalf("history %v", said)
	}
}

func TestSettingsTheGrantCoversAskForNothing(t *testing.T) {
	r := newRig(t)
	it := r.finished("one")
	res, err := r.eng.Reconfigure(context.Background(), agentActor, it.ID, Approval{CallToken: callToken}, set(func(c *store.Config) {
		c.Title, c.Concurrency, c.ReworkLimit = "renamed", 5, 2
	}))
	if err != nil || strings.Join(res.Changed, ",") != "concurrency,reworkLimit,title" || res.Config["title"] != "renamed" {
		t.Fatalf("%+v %v", res, err)
	}
	if n := r.asks(); n != 1 {
		t.Fatalf("%d grant requests; nothing new was needed", n)
	}
	again, err := r.eng.Reconfigure(context.Background(), agentActor, it.ID, Approval{}, set(func(*store.Config) {}))
	if err != nil || len(again.Changed) != 0 || again.Revision != res.Revision {
		t.Fatalf("nothing given changed something: %+v %v", again, err)
	}
}

func TestSettingsWithIssuesOrAnotherPlaceChangeNothing(t *testing.T) {
	r := newRig(t)
	it := r.finished("one")
	res, err := r.eng.Reconfigure(context.Background(), agentActor, it.ID, Approval{}, func(it store.Iteration) (store.Config, []*store.Msg) {
		return it.Config, []*store.Msg{Say("bad_concurrency", "min", 1, "max", 16)}
	})
	if err != nil || res.OK || len(res.Issues) != 1 || res.Issues[0].Code != "bad_concurrency" {
		t.Fatalf("%+v %v", res, err)
	}
	_, err = r.eng.Reconfigure(context.Background(), agentActor, it.ID, Approval{}, set(func(c *store.Config) { c.Root = "/elsewhere" }))
	refusedAs(t, err, RefusedInvalid, "works where it was created")
	now, _ := r.st.Iteration(context.Background(), it.ID)
	if now.Revision != it.Revision || now.Config.Root != it.Config.Root {
		t.Fatalf("revision %d -> %d, root %s", it.Revision, now.Revision, now.Config.Root)
	}
	if _, err := r.eng.Terminate(context.Background(), agentActor, IterationInput{Iteration: it.ID}); err != nil {
		t.Fatal(err)
	}
	_, err = r.eng.Reconfigure(context.Background(), agentActor, it.ID, Approval{}, set(func(c *store.Config) { c.Title = "x" }))
	refusedAs(t, err, RefusedInvalid, "was ended")
}

func TestChangedSchedulesAreRegisteredAgain(t *testing.T) {
	r := newRig(t)
	p := r.plan("k", "first")
	p.Config.Schedules = []store.Schedule{{Cron: "0 3 * * *", Text: "nightly"}, {Cron: "0 4 * * *", Text: "later"}}
	it, err := r.eng.Begin(context.Background(), p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return len(r.gw.triggerKeys()) == 2 })
	if _, err := r.eng.Reconfigure(context.Background(), agentActor, it.ID, Approval{}, set(func(c *store.Config) {
		c.Schedules = []store.Schedule{{Cron: "30 5 * * *", Text: "nightly, later"}}
	})); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		r.gw.mu.Lock()
		defer r.gw.mu.Unlock()
		return len(r.gw.triggers) == 1 && r.gw.triggers[triggerKey(it.ID, 0)].Cron == "30 5 * * *"
	})
	if _, err := r.eng.Terminate(context.Background(), agentActor, IterationInput{Iteration: it.ID}); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return len(r.gw.triggerKeys()) == 0 })
}

// An agent's start asks for the grant with its call's token; without one it still asks, and the gateway decides.
// A person's start without the page's approval asks for nothing.
func TestAnAgentStartsAnIterationInItsCall(t *testing.T) {
	r := newRig(t)
	p := r.plan("k", "one")
	p.By = agentActor
	it, err := r.eng.Begin(context.Background(), p, Approval{CallToken: callToken})
	if err != nil {
		t.Fatal(err)
	}
	if ask := r.gw.asks[0]; ask.SessionCallToken != callToken || ask.ApprovalToken != "" {
		t.Fatalf("asked with %+v", ask)
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)

	q := r.plan("k2", "two")
	q.By = agentActor
	got, err := r.eng.Begin(context.Background(), q, Approval{})
	if err == nil || r.asks() != 2 || got.StateReason.Code != "grant_failed" {
		t.Fatalf("without a token: %+v %v after %d requests", got.StateReason, err, r.asks())
	}
	if _, err := r.eng.Begin(context.Background(), r.plan("k3", "three"), Approval{}); err == nil || r.asks() != 2 {
		t.Fatalf("a person's start without approval: %v after %d requests", err, r.asks())
	}
}

// What only the person could do before, an agent does now: take in what waits for the person, and send it back.
func TestAnAgentTakesInWhatWaitsForThePerson(t *testing.T) {
	r := newRig(t)
	it := r.begin(func(c *store.Config) { c.Verification = "none"; c.Acceptance = "all" }, titled("only task")...)
	r.waitTask(it.ID, "t1", waitingFor(WaitHumanAccept))
	ctx := context.Background()
	if _, err := r.eng.Reject(ctx, agentActor, DecideInput{Iteration: it.ID, Task: "t1", OutputRev: 1, Reason: "say more"}); err != nil {
		t.Fatal(err)
	}
	task := r.waitTask(it.ID, "t1", func(t store.Task) bool { return t.OutputRev == 2 && t.WaitReason == WaitHumanAccept })
	if _, err := r.eng.Accept(ctx, agentActor, DecideInput{Iteration: it.ID, Task: "t1", OutputRev: task.OutputRev}); err != nil {
		t.Fatal(err)
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	out, _ := r.st.Output(ctx, it.ID, "t1", 2)
	if out.Acceptance == nil || out.Acceptance.By.ID != agentActor.ID {
		t.Fatalf("taken in by %+v", out.Acceptance)
	}
}

// A grant approved after the call that asked for it had given up is the one a second try goes under.
func TestSettingsTakeAGrantApprovedAfterTheCallGaveUp(t *testing.T) {
	r := newRig(t)
	it := r.finished("one")
	want := it.Config
	want.Workers = append(slices.Clone(want.Workers), store.Candidate{Agent: "other", Host: "local"})
	late, err := r.gw.RequestScopeGrant(context.Background(), GrantRequest(it.ID, want, it.BaselineOID))
	if err == nil {
		t.Fatal("the fake approved a request with no token")
	}
	req := GrantRequest(it.ID, want, it.BaselineOID)
	req.SessionCallToken = callToken
	if late, err = r.gw.RequestScopeGrant(context.Background(), req); err != nil {
		t.Fatal(err)
	}
	asked := r.asks()
	if _, err := r.eng.Reconfigure(context.Background(), agentActor, it.ID, Approval{}, set(func(c *store.Config) { c.Workers = want.Workers })); err != nil {
		t.Fatal(err)
	}
	now, _ := r.st.Iteration(context.Background(), it.ID)
	if r.asks() != asked || now.GrantID != late.Grant.GrantID {
		t.Fatalf("asked %d more times; the iteration is under %s, not %s", r.asks()-asked, now.GrantID, late.Grant.GrantID)
	}
}

func TestLoweringConcurrencyAndSwitchingWorkersKeepInFlightRunning(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	started := make(chan string, 4)
	release := make(chan struct{})
	var mu sync.Mutex
	byTask := map[string]string{}
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		tp := r.gw.topic(topic)
		// topic key is iter:<id>:<tid>:work
		parts := strings.Split(tp.key, ":")
		tid := ""
		if len(parts) >= 3 {
			tid = parts[2]
		}
		mu.Lock()
		byTask[tid] = tp.agent
		mu.Unlock()
		if tid == "t1" || tid == "t2" {
			started <- tid
			<-release
		}
		return committer(topic, cwd, prompt)
	}
	it := r.begin(func(c *store.Config) {
		c.Concurrency = 2
		c.Verification = "none"
	}, titled("one", "two", "three")...)
	<-started
	<-started
	// While t1 and t2 are running under "worker", lower concurrency to 1 and switch workers to "other".
	if _, err := r.eng.Reconfigure(ctx, person, it.ID, Approval{ViewToken: "approval-token-0123456789"}, set(func(c *store.Config) {
		c.Concurrency = 1
		c.Workers = []store.Candidate{{Agent: "other", Host: "local"}}
	})); err != nil {
		t.Fatalf("reconfigure: %v", err)
	}
	// Both in-flight runs must remain running (not cancelled).
	active, _ := r.st.ActiveRuns(ctx, it.ID)
	if len(active) != 2 {
		t.Fatalf("expected 2 in-flight runs kept alive, got %d", len(active))
	}
	close(release)
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	mu.Lock()
	defer mu.Unlock()
	if byTask["t1"] != "fake" || byTask["t2"] != "fake" {
		t.Fatalf("in-flight tasks should finish on original worker, got %v", byTask)
	}
	if byTask["t3"] != "other" {
		t.Fatalf("next dispatched task t3 should use new worker 'other', got %v", byTask)
	}
}

func TestIterationActionsIncludeSettingsExceptTerminated(t *testing.T) {
	for _, st := range []string{store.StateRunning, store.StateDraining, store.StatePaused, store.StateCompleted} {
		got := iterationActions(store.Iteration{State: st}, false)
		if !slices.Contains(got, "settings") {
			t.Fatalf("state %s actions %v should include settings", st, got)
		}
	}
	if got := iterationActions(store.Iteration{State: store.StateTerminated}, false); len(got) != 0 {
		t.Fatalf("terminated actions should be empty, got %v", got)
	}
}
