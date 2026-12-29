package app

import (
	"context"
	"errors"
	"io"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

// newLiveBackground is the one a gateway gets: jobs run on their own goroutines, once it is started.
func newLiveBackground(t *testing.T) *background {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	b := &background{ctx: ctx, cancel: cancel, jobs: map[string]*backgroundJob{}, lastErr: map[string]string{}, holds: map[string]int{}}
	t.Cleanup(b.stop)
	return b
}

func within(t *testing.T, what string, ch <-chan struct{}) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(5 * time.Second):
		t.Fatalf("waited 5 s for: %s", what)
	}
}

// What is asked for while the same job runs is done afterwards, once: neither dropped nor piled up.
func TestBackgroundMergesButNeverDrops(t *testing.T) {
	b := newLiveBackground(t)
	b.start(context.Background())
	entered, release, second := make(chan struct{}, 8), make(chan struct{}), make(chan struct{})
	var mu sync.Mutex
	runs := 0
	job := func(context.Context) {
		mu.Lock()
		runs++
		n := runs
		mu.Unlock()
		entered <- struct{}{}
		if n == 1 {
			<-release
		}
		if n == 2 {
			close(second)
		}
	}
	b.do("k", job)
	within(t, "the first run", entered)
	for i := 0; i < 5; i++ {
		b.do("k", job)
	}
	// Another key does not wait for it.
	other := make(chan struct{})
	b.do("other", func(context.Context) { close(other) })
	within(t, "another key", other)
	close(release)
	within(t, "the run asked for meanwhile", second)
	for i := 0; b.busy("k"); i++ {
		if i > 500 {
			t.Fatal("the job never ended")
		}
		time.Sleep(10 * time.Millisecond)
	}
	mu.Lock()
	defer mu.Unlock()
	if runs != 2 {
		t.Fatalf("runs = %d, want 2", runs)
	}
}

// Nothing runs before the start-up reconcile is through, and nothing asked for until then is lost.
func TestBackgroundKeepsWhatWasAskedBeforeStart(t *testing.T) {
	b := newLiveBackground(t)
	done := make(chan struct{})
	b.do("k", func(context.Context) { close(done) })
	select {
	case <-done:
		t.Fatal("ran before start")
	case <-time.After(50 * time.Millisecond):
	}
	b.start(context.Background())
	within(t, "the queued job", done)
}

// The context a job gets ends with the connection, not with whoever asked for it.
func TestBackgroundContextEndsWithConnection(t *testing.T) {
	b := newLiveBackground(t)
	conn, hangUp := context.WithCancel(context.Background())
	b.start(conn)
	running, ended := make(chan struct{}), make(chan struct{})
	b.do("k", func(ctx context.Context) {
		close(running)
		<-ctx.Done()
		close(ended)
	})
	within(t, "the job", running)
	hangUp()
	within(t, "the job to see the connection close", ended)
}

func withSweepSteps(t *testing.T, steps ...sweepStep) {
	t.Helper()
	old := sweepSteps
	sweepSteps = map[string]sweepStep{}
	for _, s := range steps {
		registerSweep(s.name, s.order, s.fn)
	}
	t.Cleanup(func() { sweepSteps = old })
}

func newSweepApp(t *testing.T, logger io.Writer, statuses map[string]domain.IterationStatus) *App {
	t.Helper()
	a := New(Options{Logger: logger})
	if err := a.initStorage(context.Background(), t.TempDir()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = a.closeStorage() })
	st, err := a.Store()
	if err != nil {
		t.Fatal(err)
	}
	for id, status := range statuses {
		if _, err := st.CreateIteration(context.Background(), domain.Iteration{ID: id, Title: id, Status: status, MaxConcurrency: 1}, "ev-"+id, "human:t"); err != nil {
			t.Fatal(err)
		}
	}
	return a
}

func TestSweepRunsStepsInOrderForRunningIterationsOnly(t *testing.T) {
	var got []string
	step := func(name string) SweepFunc {
		return func(_ context.Context, _ *App, it domain.Iteration) error {
			got = append(got, it.ID+":"+name)
			return nil
		}
	}
	withSweepSteps(t,
		sweepStep{"z.first", OrderSweepDue, step("due")},
		sweepStep{"a.last", OrderSweepDispatch, step("dispatch")},
		sweepStep{"m.mid", OrderSweepPipeline, step("pipeline")},
	)
	a := newSweepApp(t, io.Discard, map[string]domain.IterationStatus{
		"run": domain.IterationRunning, "held": domain.IterationPausedScheduling, "stop": domain.IterationPausedImmediate,
		"draft": domain.IterationDraft, "gone": domain.IterationTerminated, "done": domain.IterationCompleted,
	})
	a.nudgeAll()
	a.nudge("held") // Asked for by name, a paused iteration still stays put.
	if s := strings.Join(got, " "); s != "run:due run:pipeline run:dispatch" {
		t.Fatalf("steps = %q", s)
	}
}

// A step that fails keeps neither the later steps nor the next sweep from running, and says so once.
func TestSweepSurvivesAFailingStep(t *testing.T) {
	var log strings.Builder
	runs := 0
	withSweepSteps(t,
		sweepStep{"bad", OrderSweepDue, func(context.Context, *App, domain.Iteration) error { return errors.New("no luck") }},
		sweepStep{"good", OrderSweepDispatch, func(context.Context, *App, domain.Iteration) error { runs++; return nil }},
	)
	a := newSweepApp(t, &log, map[string]domain.IterationStatus{"run": domain.IterationRunning})
	a.nudgeAll()
	a.nudgeAll()
	if runs != 2 {
		t.Fatalf("later step ran %d times, want 2", runs)
	}
	if n := strings.Count(log.String(), "no luck"); n != 1 {
		t.Fatalf("logged %d times, want 1:\n%s", n, log.String())
	}
}

func TestRegisterSweepRefusesASecondStepOfThatName(t *testing.T) {
	withSweepSteps(t, sweepStep{"once", OrderSweepDue, func(context.Context, *App, domain.Iteration) error { return nil }})
	defer func() {
		if recover() == nil {
			t.Fatal("no panic")
		}
	}()
	registerSweep("once", OrderSweepDue, func(context.Context, *App, domain.Iteration) error { return nil })
}

// While its settings are being saved nothing begins: a new permission is there before the agents it is for are.
func TestAHeldIterationBeginsNothingUntilReleased(t *testing.T) {
	a := newSweepApp(t, io.Discard, map[string]domain.IterationStatus{"held": domain.IterationRunning, "free": domain.IterationRunning})
	bg := newLiveBackground(t)
	a.setService(backgroundKey, bg)
	bg.start(context.Background())
	ran := make(chan string, 16)
	inStep, goOn := make(chan struct{}), make(chan struct{})
	first := true
	withSweepSteps(t,
		sweepStep{name: "one", order: 1, fn: func(_ context.Context, _ *App, it domain.Iteration) error {
			ran <- it.ID + ":one"
			if it.ID == "held" && first {
				first = false
				close(inStep)
				<-goOn
			}
			return nil
		}},
		sweepStep{name: "two", order: 2, fn: func(_ context.Context, _ *App, it domain.Iteration) error { ran <- it.ID + ":two"; return nil }},
	)
	next := func() string {
		t.Helper()
		select {
		case s := <-ran:
			return s
		case <-time.After(5 * time.Second):
			t.Fatal("nothing ran for 5 s")
			return ""
		}
	}

	a.nudge("held")
	within(t, "the first step", inStep)
	next()
	held := make(chan func(), 1)
	go func() { held <- a.hold(context.Background(), "held") }()
	for !bg.held("held") {
		time.Sleep(time.Millisecond)
	}
	select {
	case <-held:
		t.Fatal("the hold did not wait for the step being taken")
	case <-time.After(50 * time.Millisecond):
	}
	close(goOn)
	release := <-held
	a.nudge("held")
	a.nudge("free")
	if a, b := next(), next(); a != "free:one" || b != "free:two" {
		t.Fatalf("ran %s, %s while the other is held", a, b)
	}
	select {
	case s := <-ran:
		t.Fatalf("%s ran although it is held", s)
	case <-time.After(50 * time.Millisecond):
	}
	release()
	if a, b := next(), next(); a != "held:one" || b != "held:two" {
		t.Fatalf("after the release: %s, %s", a, b)
	}
}
