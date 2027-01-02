// Package engine is the one place that decides what an iteration does next. Requests and facts come in through
// Handle-style methods that commit them; Wake then reads what is recorded, settles what has ended and fills free
// slots. Calls to the gateway happen outside transactions, and every one of them can be repeated after a restart
// without doing the work twice.
package engine

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/gitops"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// Gateway is what the engine asks of the gateway; *sdk.Plugin has all of it.
type Gateway interface {
	gitops.Workspace
	EnsureTopic(ctx context.Context, params sdk.EnsureTopicParams, opts ...sdk.CallOptions) (sdk.EnsureTopicResult, error)
	OpenWorkSession(ctx context.Context, params sdk.OpenWorkSessionParams, opts ...sdk.CallOptions) (sdk.OpenWorkSessionResult, error)
	SendTopicMessage(ctx context.Context, params sdk.SendTopicMessageParams, opts ...sdk.CallOptions) (sdk.SendTopicMessageResult, error)
	ResetTopicSession(ctx context.Context, params sdk.ResetTopicSessionParams, opts ...sdk.CallOptions) (sdk.ResetTopicSessionResult, error)
	ControlTopic(ctx context.Context, params sdk.ControlTopicParams, opts ...sdk.CallOptions) (sdk.ControlTopicResult, error)
	SetTopicVisibility(ctx context.Context, params sdk.SetTopicVisibilityParams, opts ...sdk.CallOptions) (sdk.SetTopicVisibilityResult, error)
	SetTopicStatus(ctx context.Context, params sdk.SetTopicStatusParams, opts ...sdk.CallOptions) (sdk.SetTopicStatusResult, error)
	GetTopic(ctx context.Context, params sdk.GetTopicParams, opts ...sdk.CallOptions) (sdk.GetTopicResult, error)
	GetTopicTurn(ctx context.Context, params sdk.GetTopicTurnParams, opts ...sdk.CallOptions) (sdk.GetTopicTurnResult, error)
	PostCard(ctx context.Context, params sdk.PostCardParams) (sdk.PostCardResult, error)
	Notify(ctx context.Context, params sdk.NotifyParams) (sdk.NotifyResult, error)
	RequestScopeGrant(ctx context.Context, params sdk.RequestScopeGrantParams) (sdk.RequestScopeGrantResult, error)
	GetScopeGrant(ctx context.Context, params sdk.GetScopeGrantParams) (sdk.GetScopeGrantResult, error)
	GetAgentsHealth(ctx context.Context, params sdk.GetAgentsHealthParams) (sdk.GetAgentsHealthResult, error)
	UpsertTrigger(ctx context.Context, params sdk.UpsertTriggerParams) (sdk.UpsertTriggerResult, error)
	DeleteTrigger(ctx context.Context, params sdk.MutateTriggerParams) (sdk.DeleteTriggerResult, error)
}

type Options struct {
	Store   *store.Store
	Gateway Gateway
	Now     func() time.Time
	Logf    func(format string, args ...any)
	// Changed is told after something of an iteration changed, for open pages.
	Changed func(iid string)
	// CheckEvery is how often a working session is looked at when no event said it ended.
	CheckEvery time.Duration
	// Minute is how long a minute of the main agent's wake interval is; tests make it short.
	Minute time.Duration
	// RestartRetry is how long to wait before retrying after a gateway-restarting error; defaults to 2s.
	RestartRetry time.Duration
}

type Engine struct {
	st      *store.Store
	gw      Gateway
	now     func() time.Time
	logf    func(format string, args ...any)
	changed func(iid string)
	every   time.Duration
	restartRetry time.Duration

	mu        sync.Mutex
	ctx       context.Context
	cancel    context.CancelFunc
	wakes     map[string]*wakeState
	busy      map[string]bool
	failures  map[string]int
	checked   map[string]time.Time
	repoLocks map[string]*sync.Mutex
	begins    map[string]*sync.Mutex
	landing   map[string]landMemo
	alarms    map[string]time.Time
	mainSync  map[string]string
	visSync   map[string]string
	statusSync  map[string]string
	statusTopic map[string]string
	minute    time.Duration
	wg        sync.WaitGroup
}

type wakeState struct{ running, dirty bool }

func New(o Options) *Engine {
	if o.Now == nil {
		o.Now = time.Now
	}
	if o.Logf == nil {
		o.Logf = func(string, ...any) {}
	}
	if o.Changed == nil {
		o.Changed = func(string) {}
	}
	if o.CheckEvery <= 0 {
		o.CheckEvery = time.Minute
	}
	if o.Minute <= 0 {
		o.Minute = time.Minute
	}
	if o.RestartRetry <= 0 {
		o.RestartRetry = 2 * time.Second
	}
	ctx, cancel := context.WithCancel(context.Background())
	return &Engine{
		st: o.Store, gw: o.Gateway, now: o.Now, logf: o.Logf, changed: o.Changed, every: o.CheckEvery,
		restartRetry: o.RestartRetry,
		ctx: ctx, cancel: cancel, wakes: map[string]*wakeState{}, busy: map[string]bool{}, failures: map[string]int{},
		checked: map[string]time.Time{}, repoLocks: map[string]*sync.Mutex{}, begins: map[string]*sync.Mutex{},
		landing: map[string]landMemo{}, alarms: map[string]time.Time{}, mainSync: map[string]string{},
		visSync: map[string]string{}, statusSync: map[string]string{}, statusTopic: map[string]string{}, minute: o.Minute,
	}
}

func (e *Engine) Store() *store.Store { return e.st }

// Start puts back actions that were under way and wakes every iteration that is not finished. Call it once the
// gateway can be asked, after subscribing to its events.
func (e *Engine) Start() error {
	if err := e.st.RunningToReady(e.ctx); err != nil {
		return err
	}
	e.WakeAll()
	e.wg.Add(1)
	go func() {
		defer e.wg.Done()
		t := time.NewTicker(e.every / 2)
		defer t.Stop()
		for {
			select {
			case <-e.ctx.Done():
				return
			case <-t.C:
				e.WakeAll()
			}
		}
	}()
	return nil
}

// Recheck forgets when sessions were last looked at, so the next wake asks the gateway about each of them.
func (e *Engine) Recheck() {
	e.mu.Lock()
	clear(e.checked)
	clear(e.mainSync)
	clear(e.visSync)
	clear(e.statusSync)
	clear(e.statusTopic)
	e.mu.Unlock()
	e.WakeAll()
}

func (e *Engine) Stop() {
	e.cancel()
	e.wg.Wait()
}

func (e *Engine) WakeAll() {
	its, err := e.st.Iterations(e.ctx)
	if err != nil {
		e.logf("list iterations: %v", err)
		return
	}
	for _, it := range its {
		e.Wake(it.ID)
	}
}

// Wake asks for one pass over an iteration. A wake during a pass is not lost: the pass runs again.
func (e *Engine) Wake(iid string) {
	e.mu.Lock()
	if e.ctx.Err() != nil {
		e.mu.Unlock()
		return
	}
	w := e.wakes[iid]
	if w == nil {
		w = &wakeState{}
		e.wakes[iid] = w
	}
	if w.running {
		w.dirty = true
		e.mu.Unlock()
		return
	}
	w.running = true
	e.wg.Add(1)
	e.mu.Unlock()
	go func() {
		defer e.wg.Done()
		for {
			if err := e.advance(e.ctx, iid); err != nil && e.ctx.Err() == nil {
				e.logf("iteration %s: %v", iid, err)
			}
			e.mu.Lock()
			if w.dirty && e.ctx.Err() == nil {
				w.dirty = false
				e.mu.Unlock()
				continue
			}
			w.running = false
			e.mu.Unlock()
			return
		}
	}()
}

// spawn runs one step for an iteration unless that step is already under way, and wakes the iteration after.
func (e *Engine) spawn(iid, key string, step func(ctx context.Context) error) {
	e.mu.Lock()
	if e.busy[key] || e.ctx.Err() != nil {
		e.mu.Unlock()
		return
	}
	e.busy[key] = true
	e.wg.Add(1)
	e.mu.Unlock()
	go func() {
		defer e.wg.Done()
		err := step(e.ctx)
		e.mu.Lock()
		delete(e.busy, key)
		retry := time.Duration(0)
		if err != nil && e.ctx.Err() == nil {
			if sdk.IsGatewayRestarting(err) {
				retry = e.restartRetry
			} else {
				e.failures[key]++
				retry = backoff(e.failures[key])
			}
		} else {
			delete(e.failures, key)
		}
		e.mu.Unlock()
		if err != nil && e.ctx.Err() == nil {
			e.logf("iteration %s: %s: %v (again in %s)", iid, key, err, retry)
			e.later(iid, retry)
			return
		}
		e.changed(iid)
		e.Wake(iid)
	}()
}

func backoff(n int) time.Duration {
	d := time.Second << min(n, 9)
	return min(d, 5*time.Minute)
}

func (e *Engine) later(iid string, d time.Duration) {
	e.wg.Add(1)
	go func() {
		defer e.wg.Done()
		t := time.NewTimer(d)
		defer t.Stop()
		select {
		case <-e.ctx.Done():
		case <-t.C:
			e.Wake(iid)
		}
	}()
}

func (e *Engine) repoLock(host, root string) *sync.Mutex {
	return e.keyLock(e.repoLocks, host+"\x00"+root)
}

func (e *Engine) keyLock(locks map[string]*sync.Mutex, key string) *sync.Mutex {
	e.mu.Lock()
	defer e.mu.Unlock()
	m := locks[key]
	if m == nil {
		m = &sync.Mutex{}
		locks[key] = m
	}
	return m
}

func (e *Engine) nowMs() int64 { return e.now().UnixMilli() }

// advance is one pass: settle what can be settled from records, then start the steps that need the gateway.
func (e *Engine) advance(ctx context.Context, iid string) error {
	it, err := e.st.Iteration(ctx, iid)
	if err != nil {
		return err
	}
	switch it.State {
	case store.StateCreating:
		if it.GrantID != "" {
			e.spawn(iid, "baseline:"+iid, func(ctx context.Context) error { return e.baseline(ctx, iid) })
		}
		return nil
	case store.StateRunning, store.StateDraining, store.StatePaused:
	case store.StateTerminated:
		return e.afterEnd(ctx, it)
	case store.StateCompleted:
		if it.MainTopicID != "" {
			e.stepMainTopic(ctx, it)
		}
		if err := e.stepRuns(ctx, it); err != nil {
			return err
		}
		if err := e.stepManagerReports(ctx, it); err != nil {
			return err
		}
		if err := e.stepCompletionNotifies(ctx, it); err != nil {
			return err
		}
		if err := e.stepTopicVisibilities(ctx, it); err != nil {
			return err
		}
		if err := e.stepTopicStatus(ctx, it); err != nil {
			return err
		}
		return e.stepSchedules(ctx, it)
	default:
		return nil
	}
	e.stepMainTopic(ctx, it)
	if err := e.stepRuns(ctx, it); err != nil {
		return err
	}
	if err := e.stepManagerReports(ctx, it); err != nil {
		return err
	}
	if err := e.stepSchedules(ctx, it); err != nil {
		return err
	}
	if err := e.stepDeliveries(ctx, it); err != nil {
		return err
	}
	if err := e.stepLanding(ctx, it); err != nil {
		return err
	}
	lim, err := e.stepLimits(ctx, &it)
	if err != nil {
		return err
	}
	if it.State == store.StateRunning {
		if !lim.TempWait && !lim.HardStop {
			if err := e.dispatch(ctx, it, false); err != nil {
				return err
			}
			if err := e.stepManager(ctx, it); err != nil {
				return err
			}
		} else {
			// Limit hit: only finish in-flight task reviews; do not dispatch new work or wake manager.
			if err := e.dispatch(ctx, it, true); err != nil {
				return err
			}
		}
	} else if it.State == store.StateDraining {
		// Draining: allow in-flight tasks that finished work to be reviewed and landed.
		if err := e.dispatch(ctx, it, true); err != nil {
			return err
		}
	}
	if err := e.stepTopicVisibilities(ctx, it); err != nil {
		return err
	}
	if err := e.stepTopicStatus(ctx, it); err != nil {
		return err
	}
	return e.finishIfDone(ctx, it)
}

// afterEnd follows what an ended iteration still has under way: sessions sent their task before it ended, and its
// schedules until they are taken away. Nothing new is started, taken in or landed.
func (e *Engine) afterEnd(ctx context.Context, it store.Iteration) error {
	if err := e.stepRuns(ctx, it); err != nil {
		return err
	}
	if err := e.stepTopicVisibilities(ctx, it); err != nil {
		return err
	}
	if err := e.stepTopicStatus(ctx, it); err != nil {
		return err
	}
	return e.stepSchedules(ctx, it)
}

// permanent says whether asking again cannot help: the gateway refused, or the request itself is wrong.
func permanent(err error) bool {
	var rpc *sdk.RPCError
	if errors.As(err, &rpc) {
		return rpc.Code == sdk.ErrCodePermissionDenied || rpc.Code == sdk.ErrCodeInvalidParams || rpc.Code == sdk.ErrCodeMethodNotFound ||
			rpc.Code == sdk.ErrCodeCapabilityUnavailable
	}
	var f *gitops.Failed
	var b *blocked
	return errors.As(err, &f) || errors.As(err, &b)
}

func rpcReason(err error) string {
	var rpc *sdk.RPCError
	if !errors.As(err, &rpc) {
		return ""
	}
	var data struct {
		Reason string `json:"reason"`
	}
	if len(rpc.Data) > 0 {
		_ = jsonUnmarshal(rpc.Data, &data)
	}
	return data.Reason
}

func isOutcomeUnknown(err error) bool {
	var rpc *sdk.RPCError
	return errors.As(err, &rpc) && rpc.Code == sdk.ErrCodeOutcomeUnknown
}

func errText(err error) string {
	s := err.Error()
	if len(s) > 2000 {
		s = s[:2000]
	}
	return s
}

func str(s string) *string { return &s }

func intp(n int) *int { return &n }

func eventKey(parts ...any) string { return fmt.Sprint(parts...) }
