// Package app is the plugin's front door: the page's view calls, the agents' session actions and tools, the
// supervision service and the gateway's events all come in here and go to the engine.
package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sync"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/engine"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

const (
	ViewPage = "iterations"
	ViewSide = "iterations-side"
)

type App struct {
	log io.Writer

	ready chan struct{}
	once  sync.Once
	p     *sdk.Plugin
	eng   *engine.Engine
	st    *store.Store
	err   error

	previews *previews

	pushMu  sync.Mutex
	pending map[string]bool
	timer   *time.Timer
}

func New(log io.Writer) *App {
	return &App{log: log, ready: make(chan struct{}), previews: newPreviews(), pending: map[string]bool{}}
}

func (a *App) logf(format string, args ...any) {
	_, _ = fmt.Fprintf(a.log, "[iteration] "+format+"\n", args...)
}

// Handlers are every method the plugin answers, for the SDK's Options.
func (a *App) Handlers() (map[string]sdk.Handler, error) {
	assets, err := viewAssets()
	if err != nil {
		return nil, err
	}
	return map[string]sdk.Handler{
		sdk.MethodViewsOpen:      func(context.Context, json.RawMessage) (any, error) { return map[string]any{"ok": true}, nil },
		sdk.MethodViewsCall:      a.viewCallRaw,
		sdk.MethodViewsAsset:     assets,
		sdk.MethodEventsDeliver:  a.eventsDeliver,
		sdk.MethodSessionsCall:   a.sessionCall,
		sdk.MethodServicesInvoke: a.serviceInvoke,
	}, nil
}

// Start opens the database, subscribes to topic events and starts the engine. Calls that come in before it is
// done wait for it.
func (a *App) Start(ctx context.Context, p *sdk.Plugin) {
	a.once.Do(func() {
		a.p = p
		defer close(a.ready)
		a.err = a.start(ctx, p)
		if a.err != nil {
			a.logf("not started: %v", a.err)
		}
	})
}

func (a *App) start(ctx context.Context, p *sdk.Plugin) error {
	dir, ok := p.DataDir()
	if !ok {
		return errors.New("the gateway gave no data directory")
	}
	st, err := store.Open(dir, func() int64 { return time.Now().UnixMilli() })
	if err != nil {
		return err
	}
	a.st = st
	a.eng = engine.New(engine.Options{Store: st, Gateway: p, Logf: a.logf, Changed: a.push})
	if _, err := p.Call(ctx, sdk.MethodEventsSubscribe, map[string]any{"source": sdk.EventSourceGatewayTopics}); err != nil {
		a.logf("subscribe to topic events: %v; sessions are checked on a timer instead", err)
	}
	for _, src := range []string{sdk.EventSourceGatewayGrants, sdk.EventSourceGatewayAgents} {
		if _, err := p.Call(ctx, sdk.MethodEventsSubscribe, map[string]any{"source": src}); err != nil {
			a.logf("subscribe to %s: %v; it is checked on a timer instead", src, err)
		}
	}
	if err := a.eng.Start(); err != nil {
		return err
	}
	go a.eng.CheckGrants(context.WithoutCancel(ctx))
	return nil
}

func (a *App) Stop() {
	select {
	case <-a.ready:
	default:
		return
	}
	if a.eng != nil {
		a.eng.Stop()
	}
	if a.st != nil {
		_ = a.st.Close()
	}
}

func (a *App) engine(ctx context.Context) (*engine.Engine, error) {
	select {
	case <-a.ready:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	if a.err != nil {
		return nil, sdk.NewRPCError(sdk.ErrCodeInternalError, "the iteration plugin did not start: "+a.err.Error(), nil)
	}
	return a.eng, nil
}

func (a *App) eventsDeliver(ctx context.Context, raw json.RawMessage) (any, error) {
	req, err := sdk.ParseEventsDeliverRequest(raw)
	if err != nil {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, err.Error(), nil)
	}
	eng, err := a.engine(ctx)
	if err != nil {
		return nil, err
	}
	if req.Gap != nil {
		a.logf("events skipped some (%s); looking at every session and grant", req.Gap.Reason)
		eng.Recheck()
		go eng.CheckGrants(context.WithoutCancel(ctx))
	}
	for _, ev := range req.Events {
		if err := a.event(ctx, eng, ev); err != nil {
			return nil, err
		}
	}
	return map[string]any{}, nil
}

type controlEvent struct {
	TopicID       string `json:"topicId"`
	Actor         string `json:"actor"`
	ControlStatus string `json:"controlStatus"`
}

func (a *App) event(ctx context.Context, eng *engine.Engine, ev sdk.PluginEvent) error {
	switch {
	case ev.Source == sdk.EventSourceGatewayTopics && ev.Type == sdk.EventTopicTurnEnded:
		var turn sdk.TopicTurnRecord
		if err := json.Unmarshal(ev.Data, &turn); err != nil || turn.TopicID == "" {
			a.logf("event %s: unreadable turn: %v", ev.ID, err)
			return nil
		}
		return eng.TurnEnded(ctx, ev.ID, turn)
	case ev.Source == sdk.EventSourceGatewayTopics && ev.Type == sdk.EventTopicControlChanged:
		var c controlEvent
		if err := json.Unmarshal(ev.Data, &c); err != nil || c.TopicID == "" {
			a.logf("event %s: unreadable control change: %v", ev.ID, err)
			return nil
		}
		return eng.TopicControl(ctx, ev.ID, c.TopicID, c.ControlStatus, c.Actor)
	case ev.Source == sdk.EventSourceGatewayGrants && ev.Type == sdk.EventGrantRevoked:
		var g struct {
			Grant sdk.ScopeGrant `json:"grant"`
		}
		if err := json.Unmarshal(ev.Data, &g); err != nil || g.Grant.GrantID == "" {
			return eng.GrantRevoked(ctx, ev.Object)
		}
		return eng.GrantRevoked(ctx, g.Grant.GrantID)
	case ev.Source == sdk.EventSourceGatewayAgents:
		eng.WakeAll()
	}
	return nil
}

// push tells open pages that an iteration changed, at most a few times a second.
func (a *App) push(iid string) {
	a.pushMu.Lock()
	defer a.pushMu.Unlock()
	a.pending[iid] = true
	if a.timer != nil {
		return
	}
	a.timer = time.AfterFunc(250*time.Millisecond, func() {
		a.pushMu.Lock()
		ids := make([]string, 0, len(a.pending))
		for id := range a.pending {
			ids = append(ids, id)
		}
		clear(a.pending)
		a.timer = nil
		a.pushMu.Unlock()
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		data := map[string]any{"iterations": ids}
		if seq, err := a.st.LatestSeq(ctx); err == nil {
			data["seq"] = seq
		}
		for _, view := range []string{ViewPage, ViewSide} {
			if _, err := a.p.EmitUI(ctx, sdk.UIEmitParams{View: view, Event: "changed", Data: data}); err != nil {
				a.logf("tell the page: %v", err)
			}
		}
	})
}

// rpcError turns an engine refusal into what the caller is told; anything else is logged and kept vague.
func (a *App) rpcError(err error) error {
	if err == nil {
		return nil
	}
	var r *engine.Refusal
	if errors.As(err, &r) {
		d := map[string]any{"reason": r.Kind}
		if r.Code != "" {
			d["code"] = r.Code
			if len(r.Args) > 0 {
				d["args"] = r.Args
			}
		}
		data, _ := json.Marshal(d)
		if r.Kind == engine.RefusedDenied {
			return sdk.NewRPCError(sdk.ErrCodePermissionDenied, r.Msg, data)
		}
		return sdk.NewRPCError(sdk.ErrCodeInvalidParams, r.Msg, data)
	}
	var rpc *sdk.RPCError
	if errors.As(err, &rpc) {
		return err
	}
	a.logf("%v", err)
	return sdk.NewRPCError(sdk.ErrCodeInternalError, "the iteration plugin failed: "+err.Error(), nil)
}
