package app

import (
	"context"
	"fmt"
	"sort"
	"sync"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/version"
)

// sweepEvery is how often every running iteration is looked over for work that is due and that nobody asked for:
// a wake-up lost to a crash, a retry whose time has come. It runs on the real clock.
const sweepEvery = 15 * time.Second

// Order of the sweep's steps within one iteration, ascending.
const (
	OrderSweepLease    = 100 // sessions and planner turns that ended without anyone hearing of it
	OrderSweepDue      = 200 // what was put off until a time: retries, quota resets, schedules
	OrderSweepPipeline = 300 // finished attempts, verification, acceptance, landing, rework
	OrderSweepDispatch = 400 // free slots, natural completion, sleep
)

// SweepFunc moves one running iteration on. It reads what is due from the database, so that running it twice, late or
// after a crash gives the same result, and it returns quickly without calling an agent when nothing is.
type SweepFunc func(ctx context.Context, a *App, it domain.Iteration) error

type sweepStep struct {
	name  string
	order int
	fn    SweepFunc
}

var sweepSteps = map[string]sweepStep{}

// registerSweep adds a step from a package's own init(). A step runs on every sweep and whenever App.nudge is called.
func registerSweep(name string, order int, fn SweepFunc) {
	if name == "" || fn == nil {
		panic("iteration plugin: a sweep step needs a name and a function")
	}
	if _, dup := sweepSteps[name]; dup {
		panic(fmt.Sprintf("iteration plugin: duplicate sweep step %q", name))
	}
	sweepSteps[name] = sweepStep{name: name, order: order, fn: fn}
}

func orderedSweepSteps() []sweepStep {
	out := make([]sweepStep, 0, len(sweepSteps))
	for _, s := range sweepSteps {
		out = append(out, s)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].order != out[j].order {
			return out[i].order < out[j].order
		}
		return out[i].name < out[j].name
	})
	return out
}

func init() {
	registerModule("r1", registerR1Modules)
}

func registerR1Modules(r *Registry, a *App) {
	// After every reconcile step: jobs asked for before that wait in the queue.
	r.RegisterStartup("r1.sweep.start", OrderStartupRecover+100, func(ctx context.Context, _ *gatewayplugin.Plugin) error {
		bg := a.background()
		bg.start(ctx)
		bg.wg.Add(1)
		go func() {
			defer bg.wg.Done()
			a.sweepLoop(bg.context())
		}()
		return nil
	})
	r.RegisterShutdown("r1.sweep.stop", OrderShutdownStopBG, func(context.Context) error {
		if v, ok := a.service(backgroundKey); ok {
			v.(*background).stop()
		}
		return nil
	})
}

func (a *App) sweepLoop(ctx context.Context) {
	t := time.NewTicker(sweepEvery)
	defer t.Stop()
	for {
		a.nudgeAll()
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// nudge has the iteration looked over now instead of at the next sweep. It returns at once and only saves time: what it
// asks for is in the database, and the sweep finds it by itself.
func (a *App) nudge(iterationID string) {
	if iterationID == "" {
		return
	}
	a.background().do("iteration:"+iterationID, func(ctx context.Context) { a.advanceIteration(ctx, iterationID) })
}

func (a *App) nudgeAll() {
	st, err := a.Store()
	if err != nil {
		return
	}
	ids, err := st.ListIterationIDsByStatus(a.background().context(), domain.IterationRunning)
	if err != nil {
		a.logSweepError("sweep", err)
		return
	}
	for _, id := range ids {
		a.nudge(id)
	}
}

func (a *App) advanceIteration(ctx context.Context, iterationID string) {
	st, err := a.Store()
	if err != nil {
		return
	}
	for _, step := range orderedSweepSteps() {
		if ctx.Err() != nil {
			return
		}
		// Read again before each step: the one before may have paused or completed it, and so may the person.
		it, err := st.GetIteration(ctx, iterationID)
		if err != nil || it.Status != domain.IterationRunning {
			return
		}
		a.logSweepError(step.name+" "+iterationID, step.fn(ctx, a, it))
	}
}

// logSweepError logs an error the first time it is seen in a row, so that one stuck step does not fill the log.
func (a *App) logSweepError(where string, err error) {
	bg := a.background()
	msg := ""
	if err != nil {
		if bg.context().Err() != nil {
			return
		}
		msg = err.Error()
	}
	bg.mu.Lock()
	seen := bg.lastErr[where]
	if msg == "" {
		delete(bg.lastErr, where)
	} else {
		bg.lastErr[where] = msg
	}
	bg.mu.Unlock()
	if msg != "" && msg != seen {
		_, _ = fmt.Fprintf(a.logger, "[%s] %s: %s\n", version.PluginID, where, msg)
	}
}

const backgroundKey = "r1.background"

// background does the work that follows a tool call, an event or a click, on the plugin's own context instead of the
// caller's, which the gateway cancels after a few seconds. One job per key runs at a time; asking for one that is
// running makes it run once more afterwards, so nothing asked for is dropped and nothing piles up.
type background struct {
	ctx    context.Context
	cancel context.CancelFunc
	wg     sync.WaitGroup

	mu       sync.Mutex
	jobs     map[string]*backgroundJob
	order    []string // keys waiting for start(), or for the inline drain
	started  bool
	inline   bool
	draining bool
	closed   bool
	lastErr  map[string]string
}

type backgroundJob struct {
	fn      func(context.Context)
	running bool
	again   bool
}

func (a *App) background() *background {
	if v, ok := a.service(backgroundKey); ok {
		return v.(*background)
	}
	ctx, cancel := context.WithCancel(context.Background())
	// Without a gateway (unit tests) a job runs in the caller's goroutine, so that its effects are there on return.
	b := &background{ctx: ctx, cancel: cancel, jobs: map[string]*backgroundJob{}, lastErr: map[string]string{}, inline: a.Plugin() == nil}
	return a.setService(backgroundKey, b).(*background)
}

// start lets queued jobs run. ctx ends with the connection to the gateway: a step cut off by that must not be recorded
// as failed, and with its context gone it cannot be.
func (b *background) start(ctx context.Context) {
	b.mu.Lock()
	if b.started || b.closed {
		b.mu.Unlock()
		return
	}
	b.started = true
	b.ctx, b.cancel = context.WithCancel(ctx)
	waiting := b.order
	b.order = nil
	for _, key := range waiting {
		b.launchLocked(key)
	}
	b.mu.Unlock()
}

func (b *background) context() context.Context {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.ctx
}

// do runs fn under key, now or right after the one that is running.
func (b *background) do(key string, fn func(context.Context)) {
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return
	}
	if job, ok := b.jobs[key]; ok {
		job.fn = fn
		job.again = job.running
		b.mu.Unlock()
		return
	}
	b.jobs[key] = &backgroundJob{fn: fn}
	switch {
	case b.inline:
		b.order = append(b.order, key)
		if b.draining {
			b.mu.Unlock()
			return
		}
		b.draining = true
		for len(b.order) > 0 {
			next := b.order[0]
			b.order = b.order[1:]
			b.mu.Unlock()
			b.run(next)
			b.mu.Lock()
		}
		b.draining = false
	case b.started:
		b.launchLocked(key)
	default:
		b.order = append(b.order, key)
	}
	b.mu.Unlock()
}

func (b *background) launchLocked(key string) {
	b.wg.Add(1)
	go func() {
		defer b.wg.Done()
		b.run(key)
	}()
}

func (b *background) run(key string) {
	for {
		b.mu.Lock()
		job := b.jobs[key]
		if job == nil || b.closed {
			delete(b.jobs, key)
			b.mu.Unlock()
			return
		}
		job.running, job.again = true, false
		fn, ctx := job.fn, b.ctx
		b.mu.Unlock()

		fn(ctx)

		b.mu.Lock()
		if !job.again {
			delete(b.jobs, key)
			b.mu.Unlock()
			return
		}
		b.mu.Unlock()
	}
}

// busy reports whether a job of this key is running or waiting.
func (b *background) busy(key string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	_, ok := b.jobs[key]
	return ok
}

func (b *background) stop() {
	b.mu.Lock()
	b.closed = true
	cancel := b.cancel
	b.mu.Unlock()
	cancel()
	b.wg.Wait()
}
