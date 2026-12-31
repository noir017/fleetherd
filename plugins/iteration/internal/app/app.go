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
	"github.com/noir017/fleetherd/sdk/go/memory"

	"github.com/noir017/fleetherd/plugins/iteration/internal/engine"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

const (
	ViewPage = "iterations"
	ViewSide = "iterations-side"
)

// Capabilities are what the plugin asks the gateway for when it starts; the manifest lists the same.
var Capabilities = []string{
	"agents.health", "events.subscribe", "grants.scope", "operations.query", "services.provide", "sessions.actions",
	"topics.manage", "triggers.manage", "ui.entries", "ui.views", "workspace.exec", "workspace.files",
}

type App struct {
	log io.Writer

	ready chan struct{}
	once  sync.Once
	p     *sdk.Plugin
	eng   *engine.Engine
	st    *store.Store
	mem   *memory.Store
	err   error

	previews *previews
	publish  func(ctx context.Context, params sdk.ServicePublishParams) error
	listAgents func(ctx context.Context) ([]agentOption, error)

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
		sdk.MethodServicesAuthorize: a.serviceAuthorize,
		sdk.MethodServicesSnapshot:  a.serviceSnapshot,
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
	mem, err := memory.Open(ctx, dir)
	if err != nil {
		_ = st.Close()
		return err
	}
	a.st = st
	a.mem = mem
	a.eng = engine.New(engine.Options{Store: st, Memory: mem, Gateway: p, Logf: a.logf, Changed: a.push})
	if _, err := p.Call(ctx, sdk.MethodEventsSubscribe, map[string]any{"source": sdk.EventSourceGatewayTopics}); err != nil {
		a.logf("subscribe to topic events: %v; sessions are checked on a timer instead", err)
	}
	if _, err := p.Call(ctx, sdk.MethodEventsSubscribe, map[string]any{"source": sdk.TriggersEventSource}); err != nil {
		a.logf("subscribe to trigger events: %v; schedules add nothing", err)
	}
	if _, err := p.Call(ctx, sdk.MethodEventsSubscribe, map[string]any{"source": sdk.EventSourceGatewayAgents}); err != nil {
		a.logf("subscribe to agent health events: %v; recovery relies on alarms", err)
	}
	return a.eng.Start()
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
	if a.mem != nil {
		_ = a.mem.Close()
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
		a.logf("topic events skipped some (%s); looking at every session", req.Gap.Reason)
		eng.Recheck()
		eng.AgentHealthChanged(ctx, "")
	}
	for _, ev := range req.Events {
		if ev.Source == sdk.TriggersEventSource && ev.Type == sdk.TriggerEventFired {
			if err := a.triggerFired(ctx, eng, ev.ID, ev.Data); err != nil {
				return nil, err
			}
			continue
		}
		if ev.Source == sdk.EventSourceGatewayAgents {
			switch ev.Type {
			case sdk.EventAgentAvailabilityChanged:
				var data sdk.AgentAvailabilityChangedEventData
				if err := json.Unmarshal(ev.Data, &data); err == nil && data.AgentID != "" {
					eng.AgentHealthChanged(ctx, data.AgentID)
				} else {
					eng.AgentHealthChanged(ctx, ev.Object)
				}
			case sdk.EventAgentQuotaChanged:
				var data sdk.AgentQuotaChangedEventData
				if err := json.Unmarshal(ev.Data, &data); err == nil && data.AgentID != "" {
					eng.AgentHealthChanged(ctx, data.AgentID)
				} else {
					eng.AgentHealthChanged(ctx, ev.Object)
				}
			}
			continue
		}
		if ev.Source != sdk.EventSourceGatewayTopics {
			continue
		}
		switch ev.Type {
		case sdk.EventTopicInbound:
			var inb sdk.TopicInboundMessage
			if err := json.Unmarshal(ev.Data, &inb); err != nil || inb.TopicID == "" || inb.InboundID == "" {
				a.logf("event %s: unreadable inbound: %v", ev.ID, err)
				continue
			}
			if err := eng.TopicInbound(ctx, ev.ID, inb); err != nil {
				return nil, err
			}
		case sdk.EventTopicTurnEnded:
			var turn sdk.TopicTurnRecord
			if err := json.Unmarshal(ev.Data, &turn); err != nil || turn.TopicID == "" {
				a.logf("event %s: unreadable turn: %v", ev.ID, err)
				continue
			}
			if err := eng.TurnEnded(ctx, ev.ID, turn); err != nil {
				return nil, err
			}
		case sdk.EventTopicControlChanged:
			var cev engine.ControlEvent
			if err := json.Unmarshal(ev.Data, &cev); err != nil || cev.TopicID == "" {
				a.logf("event %s: unreadable control event: %v", ev.ID, err)
				continue
			}
			if err := eng.ControlChanged(ctx, cev); err != nil {
				return nil, err
			}
		}
	}
	return map[string]any{}, nil
}

func (a *App) triggerFired(ctx context.Context, eng *engine.Engine, id string, raw json.RawMessage) error {
	var fired sdk.TriggerFiredEventData
	if err := json.Unmarshal(raw, &fired); err != nil {
		a.logf("event %s: unreadable trigger: %v", id, err)
		return nil
	}
	iid, n, ok := engine.ParseTriggerKey(fired.Key)
	if !ok {
		a.logf("event %s: trigger %q is not an iteration's schedule", id, fired.Key)
		return nil
	}
	err := eng.ScheduleFired(ctx, iid, n, fired.PlannedAt)
	if errors.Is(err, store.ErrNotFound) {
		a.logf("event %s: trigger %q names no iteration", id, fired.Key)
		return nil
	}
	return err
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
		payload := map[string]any{"iterations": ids}
		if a.st != nil {
			if seq, err := a.st.LatestSeq(ctx); err == nil {
				payload["seq"] = seq
			}
		}
		for _, view := range []string{ViewPage, ViewSide} {
			if _, err := a.p.EmitUI(ctx, sdk.UIEmitParams{View: view, Event: "changed", Data: payload}); err != nil {
				a.logf("tell the page: %v", err)
			}
		}
	})
}

func (a *App) publishEvent(ctx context.Context, params sdk.ServicePublishParams) {
	var err error
	switch {
	case a.publish != nil:
		err = a.publish(ctx, params)
	case a.p != nil:
		_, err = a.p.PublishServiceEvent(ctx, params)
	default:
		return
	}
	if err != nil {
		a.logf("publish %s/%s: %v", params.Service, params.Event, err)
	}
}

// rpcError turns an engine refusal into what the caller is told; anything else is logged and kept vague.
func (a *App) rpcError(err error) error {
	if err == nil {
		return nil
	}
	var r *engine.Refusal
	if errors.As(err, &r) {
		d := map[string]any{"reason": r.Kind}
		if r.Said != nil {
			d["code"] = r.Said.Code
			if len(r.Said.Params) > 0 {
				d["params"] = r.Said.Params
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
