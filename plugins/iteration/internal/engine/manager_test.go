package engine

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

type wakes struct {
	mu   sync.Mutex
	seen []string
}

func (w *wakes) add(s string) {
	w.mu.Lock()
	w.seen = append(w.seen, s)
	w.mu.Unlock()
}

func (w *wakes) list() []string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return append([]string(nil), w.seen...)
}

func wakeOf(prompt string) string {
	switch {
	case strings.Contains(prompt, "It has just started."):
		return WakeStart
	case strings.Contains(prompt, "Every task on its list is done."):
		return WakeDone
	case strings.Contains(prompt, "this is one of those times"):
		return WakeInterval
	}
	return "?"
}

// manage has the main agent's sessions answered by onWake, and every other session by the committer.
func (r *rig) manage(onWake func(topic, wake, prompt string)) {
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		if strings.HasSuffix(r.gw.topic(topic).key, ":manager") {
			onWake(topic, wakeOf(prompt), prompt)
			return "ok", nil
		}
		return committer(topic, cwd, prompt)
	}
}

func (r *rig) withManager(p Plan, every int) Plan {
	p.Config.Manager = &store.Manager{Candidate: store.Candidate{Agent: "boss", Host: "local"}, Instructions: "Keep the list short.", WakeEveryMinutes: every}
	return p
}

func TestTheMainAgentAddsAtStartAndTheListFinishes(t *testing.T) {
	r := newRig(t)
	var w wakes
	r.manage(func(topic, wake, prompt string) {
		w.add(wake)
		if !strings.HasPrefix(prompt, "Keep the list short.") {
			t.Errorf("the person's instructions do not open the message:\n%s", prompt)
		}
		if wake == WakeStart {
			if _, err := r.engine().AddTasks(context.Background(), Actor{Kind: ActorAgent, ID: topic, Agent: "boss"},
				AddInput{Text: "first task\nsecond task", RequestID: "start"}); err != nil {
				t.Errorf("add: %v", err)
			}
		}
	})
	p := r.withManager(r.plan("k"), 0)
	p.Tasks = nil
	it, err := r.eng.Begin(context.Background(), p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	done := r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	if got := w.list(); strings.Join(got, ",") != "start,done" {
		t.Fatalf("woken %v, want start then done", got)
	}
	tasks, _ := r.st.Tasks(context.Background(), it.ID)
	if len(tasks) != 2 || tasks[0].Spec.Source.Kind != string(ActorAgent) {
		t.Fatalf("tasks %s", mustJSONText(tasks))
	}
	board, _ := r.eng.Board(context.Background(), done)
	if board.Iteration.MainTopicID == "" || board.Iteration.MainTopicID != tasks[0].Spec.Source.ID {
		t.Fatalf("main topic %q, task source %s", board.Iteration.MainTopicID, mustJSONText(tasks[0].Spec.Source))
	}
	if !slicesContains(GrantRequest(it.ID, it.Config, p.Baseline).Purposes, store.RoleManager) {
		t.Fatal("the grant does not cover the main agent")
	}
	r.restart()
	time.Sleep(200 * time.Millisecond)
	if got := w.list(); len(got) != 2 {
		t.Fatalf("woken again after a restart: %v", got)
	}
}

func TestTheMainAgentIsWokenEveryInterval(t *testing.T) {
	r := newRig(t)
	r.minute = 20 * time.Millisecond
	r.restart()
	var w wakes
	r.manage(func(_, wake, _ string) { w.add(wake) })
	hold := make(chan struct{})
	work := r.gw.agent
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		if !strings.HasSuffix(r.gw.topic(topic).key, ":manager") {
			<-hold
		}
		return work(topic, cwd, prompt)
	}
	it, err := r.eng.Begin(context.Background(), r.withManager(r.plan("k", "slow task"), 5), Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		n := 0
		for _, s := range w.list() {
			if s == WakeInterval {
				n++
			}
		}
		return n >= 3
	})
	if _, err := r.eng.Pause(context.Background(), person, PauseInput{IterationInput: IterationInput{Iteration: it.ID}}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(150 * time.Millisecond)
	paused := len(w.list())
	time.Sleep(300 * time.Millisecond)
	if n := len(w.list()); n != paused {
		t.Fatalf("woken %d more times while paused", n-paused)
	}
	if _, err := r.eng.Resume(context.Background(), person, IterationInput{Iteration: it.ID}); err != nil {
		t.Fatal(err)
	}
	close(hold)
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	if got := w.list(); got[0] != WakeStart || got[len(got)-1] != WakeDone {
		t.Fatalf("woken %v", got)
	}
}

func TestSwitchingManagerAgentOpensNewTopic(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	hold := make(chan struct{})
	var mu sync.Mutex
	var managerTopics []struct{ agent, key string }
	startSeen := make(chan struct{}, 1)
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		tp := r.gw.topic(topic)
		if strings.Contains(tp.key, ":manager") {
			mu.Lock()
			managerTopics = append(managerTopics, struct{ agent, key string }{tp.agent, tp.key})
			mu.Unlock()
			if wakeOf(prompt) == WakeStart {
				select {
				case startSeen <- struct{}{}:
				default:
				}
			}
			return "ok", nil
		}
		<-hold
		return committer(topic, cwd, prompt)
	}
	p := r.withManager(r.plan("k", "only task"), 0)
	it, err := r.eng.Begin(ctx, p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	<-startSeen
	// Wait for the initial manager run to finish.
	waitFor(t, func() bool {
		runs, _ := r.st.IterationRuns(ctx, it.ID)
		for _, run := range runs {
			if run.Role == store.RoleManager && run.EndedAt > 0 {
				return true
			}
		}
		return false
	})
	// Switch manager agent to boss2 before the task finishes.
	if _, err := r.eng.Reconfigure(ctx, person, it.ID, Approval{ViewToken: "approval-token-0123456789"}, set(func(c *store.Config) {
		m := *c.Manager
		m.Agent = "boss2"
		c.Manager = &m
	})); err != nil {
		t.Fatalf("reconfigure manager: %v", err)
	}
	close(hold)
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	mu.Lock()
	defer mu.Unlock()
	if len(managerTopics) != 2 {
		t.Fatalf("expected 2 manager wakes, got %+v", managerTopics)
	}
	if managerTopics[0].agent != "boss" || managerTopics[1].agent != "boss2" {
		t.Fatalf("manager agents = %+v, want boss then boss2", managerTopics)
	}
	if managerTopics[0].key == managerTopics[1].key || !strings.HasSuffix(managerTopics[1].key, ":manager:boss2") {
		t.Fatalf("expected distinct topic key for boss2, got %+v", managerTopics)
	}
}
