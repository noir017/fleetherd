package app

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/progress"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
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

// housekeeping is done on every sweep whatever the iterations are doing: it is for what outlives them.
var housekeeping = map[string]func(ctx context.Context, a *App) error{}

// registerHousekeeping adds to it from a package's own init(). The same holds as for a SweepFunc.
func registerHousekeeping(name string, fn func(ctx context.Context, a *App) error) {
	if name == "" || fn == nil {
		panic("iteration plugin: housekeeping needs a name and a function")
	}
	if _, dup := housekeeping[name]; dup {
		panic(fmt.Sprintf("iteration plugin: duplicate housekeeping %q", name))
	}
	housekeeping[name] = fn
}

func (a *App) keepHouse() {
	for name, fn := range housekeeping {
		a.background().do("house:"+name, func(ctx context.Context) { a.logSweepError(name, fn(ctx, a)) })
	}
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
		a.background().letGo(a.logLetGo) // before anything that may itself have to wait for what is stuck
		a.nudgeAll()
		a.keepHouse()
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

// nudgePatience: the loop that lets go of stuck work must not wait for the database behind that work.
const nudgePatience = 10 * time.Second

func (a *App) nudgeAll() {
	st, err := a.Store()
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(a.background().context(), nudgePatience)
	defer cancel()
	ids, err := st.ListIterationIDsByStatus(ctx, domain.IterationRunning)
	if err != nil {
		a.logSweepError("sweep", err)
		return
	}
	for _, id := range ids {
		a.nudge(id)
	}
}

// advanceIteration takes one step after the other. One that gets nowhere is let go of, and the next has its turn all the
// same; what it had begun is on record, and the next sweep takes it up there.
func (a *App) advanceIteration(ctx context.Context, iterationID string) {
	st, err := a.Store()
	if err != nil {
		return
	}
	end := progress.Clock() + advanceLimit
	for _, step := range orderedSweepSteps() {
		if ctx.Err() != nil || a.background().held(iterationID) {
			return
		}
		// Read again before each step: the one before may have paused or completed it, and so may the person.
		it, err := st.GetIteration(ctx, iterationID)
		if err != nil || it.Status != domain.IterationRunning {
			return
		}
		where := step.name + " " + iterationID
		a.logSweepError(where, a.background().guard(ctx, where, progress.Ordinary, end-progress.Clock(), func(ctx context.Context) error {
			return step.fn(ctx, a, it)
		}))
	}
}

// The most one job may take in all, and in one place that has no limit of its own (progress.At). Calls to the gateway
// have theirs, git and the person's own commands half an hour each; the rest takes seconds.
const (
	advanceLimit = 45 * time.Minute
	taskLimit    = 4 * time.Hour
	taskPlace    = time.Hour // behind the landings of other tasks in the same repository
)

func jobLimits(key string) (place, total time.Duration) {
	if strings.HasPrefix(key, "iteration:") {
		return advanceLimit, advanceLimit // its steps are watched one by one
	}
	return taskPlace, taskLimit
}

func (a *App) logLetGo(what, where string, after time.Duration, gone bool) {
	how := "stopped; the next sweep takes it up"
	if !gone {
		how = "told to stop and did not; going on without it"
	}
	_, _ = fmt.Fprintf(a.logger, "[%s] %s got nowhere for %s and was %s. It was at: %s\n", version.PluginID, what, after.Round(time.Second), how, where)
}

// hold keeps an iteration from beginning anything until release is called, so that nothing starts under a new
// permission with the agents or the directory of before. What is under way goes on; release has it looked over.
func (a *App) hold(ctx context.Context, iterationID string) (release func()) {
	bg := a.background()
	bg.mu.Lock()
	bg.holds[iterationID]++
	bg.mu.Unlock()
	for end := time.Now().Add(holdPatience); !bg.inline && bg.busy("iteration:"+iterationID) && ctx.Err() == nil && time.Now().Before(end); {
		time.Sleep(10 * time.Millisecond)
	}
	return func() {
		bg.mu.Lock()
		if bg.holds[iterationID]--; bg.holds[iterationID] <= 0 {
			delete(bg.holds, iterationID)
		}
		bg.mu.Unlock()
		a.nudge(iterationID)
	}
}

// holdPatience is how long a change waits for the step that is being taken; opening a session may take longer.
const holdPatience = 5 * time.Second

func (b *background) held(iterationID string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.holds[iterationID] > 0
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
	holds    map[string]int // iterations that are being changed
	watched  map[*watchedJob]struct{}
}

// watchedJob is a piece of work that is let go of when it gets nowhere. All fields but gaveUp are guarded by background.mu.
type watchedJob struct {
	what   string
	track  *progress.Tracker
	cancel context.CancelFunc
	began  time.Duration // by progress.Clock
	total  time.Duration
	where  string // it was cut off here; "" while it goes on
	gaveUp chan struct{}
}

// guard runs fn and waits for it, though not for ever: letGo cuts it off when it has been in one place, or at it in
// all, for too long. One that does not even stop then is left behind. Its context has ended, so it can write nothing and
// ask the gateway for nothing any more, and may be done anew beside it.
func (b *background) guard(ctx context.Context, what string, place, total time.Duration, fn func(context.Context) error) error {
	if b.inline {
		return fn(ctx)
	}
	own, cancel := context.WithCancel(ctx)
	defer cancel()
	own, track := progress.Track(own, what, place)
	job := &watchedJob{what: what, track: track, cancel: cancel, began: progress.Clock(), total: total, gaveUp: make(chan struct{})}
	b.mu.Lock()
	if b.watched == nil {
		b.watched = map[*watchedJob]struct{}{}
	}
	b.watched[job] = struct{}{}
	b.mu.Unlock()
	done := make(chan error, 1)
	b.wg.Add(1)
	go func() {
		defer b.wg.Done()
		done <- fn(own)
	}()
	select {
	case err := <-done:
		b.mu.Lock()
		defer b.mu.Unlock()
		delete(b.watched, job)
		if job.where != "" {
			return fmt.Errorf("let go of at: %s", job.where)
		}
		return err
	case <-job.gaveUp:
		return fmt.Errorf("left behind at: %s", job.where)
	}
}

// letGo cuts off the jobs that get nowhere, and leaves behind those it cut off the last time and that are still there.
// The sweep calls it.
func (b *background) letGo(log func(what, where string, after time.Duration, gone bool)) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for job := range b.watched {
		if job.where != "" {
			log(job.what, job.where, progress.Clock()-job.began, false)
			delete(b.watched, job)
			close(job.gaveUp)
			continue
		}
		where, stayed, overdue := job.track.Overdue()
		if in := progress.Clock()-job.began; in > job.total {
			stayed, overdue = in, true
		}
		if overdue {
			job.where = where
			job.cancel()
			log(job.what, where, stayed, true)
		}
	}
}

type backgroundJob struct {
	fn      func(context.Context)
	running bool
	again   bool
	since   time.Duration // progress.Clock when the run that is going began
}

// runningFor is how long the job of this key has been running, 0 when it is not.
func (b *background) runningFor(key string) time.Duration {
	b.mu.Lock()
	defer b.mu.Unlock()
	if job := b.jobs[key]; job != nil && job.running {
		return progress.Clock() - job.since
	}
	return 0
}

func (a *App) background() *background {
	if v, ok := a.service(backgroundKey); ok {
		return v.(*background)
	}
	ctx, cancel := context.WithCancel(context.Background())
	// Without a gateway (unit tests) a job runs in the caller's goroutine, so that its effects are there on return.
	b := &background{ctx: ctx, cancel: cancel, jobs: map[string]*backgroundJob{}, lastErr: map[string]string{}, holds: map[string]int{}, inline: a.Plugin() == nil}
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
		job.running, job.again, job.since = true, false, progress.Clock()
		fn, ctx := job.fn, b.ctx
		b.mu.Unlock()

		place, total := jobLimits(key)
		_ = b.guard(ctx, key, place, total, func(ctx context.Context) error { fn(ctx); return nil })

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

// nudgeWaker is the scheduler as the other packages see it: asking it to wake has the iteration looked over in the
// background, and whoever asks, often a tool call with seconds to live, does not wait for sessions to open.
type nudgeWaker struct{ app *App }

func (w nudgeWaker) Wake(_ context.Context, req scheduler.WakeRequest) (scheduler.WakeResult, error) {
	w.app.nudge(req.IterationID)
	return scheduler.WakeResult{IterationID: req.IterationID, Reason: req.Reason}, nil
}

// detached runs fn on the plugin's own context and waits for it as long as the caller does. When the gateway gives up
// on a call, what the call began is finished all the same, and asking again finds it done.
func detached[T any](ctx context.Context, a *App, fn func(context.Context) (T, error)) (T, error) {
	bg := a.background()
	if bg.inline {
		return fn(ctx)
	}
	type outcome struct {
		val T
		err error
	}
	done := make(chan outcome, 1)
	if !bg.track(func(own context.Context) {
		val, err := fn(own)
		done <- outcome{val, err}
	}) {
		return fn(ctx)
	}
	select {
	case o := <-done:
		return o.val, o.err
	case <-ctx.Done():
		var zero T
		return zero, ctx.Err()
	}
}

// track runs fn on a goroutine that stop waits for. It says false once the plugin is shutting down.
func (b *background) track(fn func(context.Context)) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return false
	}
	b.wg.Add(1)
	ctx := b.ctx
	go func() {
		defer b.wg.Done()
		_ = b.guard(ctx, "a call", taskPlace, taskLimit, func(ctx context.Context) error { fn(ctx); return nil })
	}()
	return true
}

func (a *App) detachedAction(h SessionActionHandler) SessionActionHandler {
	return func(ctx context.Context, req *gatewayplugin.SessionCallRequest) (any, error) {
		return detached(ctx, a, func(ctx context.Context) (any, error) { return h(ctx, req) })
	}
}
