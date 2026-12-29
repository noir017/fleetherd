package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"sync"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/version"
)

const (
	// Startup hook order (ascending): subscribe -> reconcile -> recover/dispatch.
	OrderStartupSubscribe = 100
	OrderStartupReconcile = 200
	OrderStartupRecover   = 300

	// Shutdown hook order (ascending): stop background -> module cleanup -> close storage.
	OrderShutdownStopBG       = 100
	OrderShutdownModule       = 200
	OrderShutdownCloseStorage = 300

	// Event handler order (ascending) within one event source.
	OrderEventPrimary  = 100
	OrderEventFallback = 200
)

// ModuleRegisterFunc wires one feature package into Registry and App.
type ModuleRegisterFunc func(r *Registry, a *App)

// SessionActionHandler handles one sessions.call action.
type SessionActionHandler func(ctx context.Context, req *gatewayplugin.SessionCallRequest) (any, error)

// ViewMethodHandler handles one views.call method for an authenticated human operator.
type ViewMethodHandler func(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error)

// EventHandler handles one events.deliver event for a registered source.
// Returning handled=true marks the event as processed.
type EventHandler func(ctx context.Context, ev gatewayplugin.PluginEvent) (handled bool, err error)

// GapHandler reconciles state when events.deliver reports an event gap.
type GapHandler func(ctx context.Context) error

// StartupHook runs after storage initialization (and after restart) in ascending order.
type StartupHook func(ctx context.Context, p *gatewayplugin.Plugin) error

// ShutdownHook runs during protocol.shutdown in ascending order.
type ShutdownHook func(ctx context.Context) error

// OrderedStartupHook exposes a registered startup hook with its explicit order.
type OrderedStartupHook struct {
	Name  string
	Order int
	Fn    StartupHook
}

// OrderedShutdownHook exposes a registered shutdown hook with its explicit order.
type OrderedShutdownHook struct {
	Name  string
	Order int
	Fn    ShutdownHook
}

// OrderedGapHandler exposes a registered gap reconcile handler with its explicit order.
type OrderedGapHandler struct {
	Name  string
	Order int
	Fn    GapHandler
}

type eventHandlerEntry struct {
	name   string
	source string
	order  int
	fn     EventHandler
}

type eventSourceEntry struct {
	source       string
	requiredCaps []string
}

var (
	modulesMu sync.Mutex
	modules   = make(map[string]ModuleRegisterFunc)
)

// registerModule registers a feature module from its own <pkg>_modules.go init().
// Registering the same module name twice panics immediately.
func registerModule(name string, fn ModuleRegisterFunc) {
	modulesMu.Lock()
	defer modulesMu.Unlock()
	if name == "" {
		panic("iteration plugin: empty module name")
	}
	if _, dup := modules[name]; dup {
		panic(fmt.Sprintf("iteration plugin: duplicate module registration for %q", name))
	}
	modules[name] = fn
}

// Registry collects RPC handlers, session actions, event handlers/sources, lifecycle hooks,
// and optional capabilities registered by each feature module.
type Registry struct {
	handlers       map[string]gatewayplugin.Handler
	sessionActions map[string]SessionActionHandler
	viewMethods    map[string]ViewMethodHandler
	eventHandlers  map[string]eventHandlerEntry
	eventSources   map[string]eventSourceEntry
	gapHandlers    map[string]OrderedGapHandler
	startupHooks   map[string]OrderedStartupHook
	shutdownHooks  map[string]OrderedShutdownHook
	capabilities   map[string]struct{}
}

func NewRegistry() *Registry {
	return &Registry{
		handlers:       make(map[string]gatewayplugin.Handler),
		sessionActions: make(map[string]SessionActionHandler),
		viewMethods:    make(map[string]ViewMethodHandler),
		eventHandlers:  make(map[string]eventHandlerEntry),
		eventSources:   make(map[string]eventSourceEntry),
		gapHandlers:    make(map[string]OrderedGapHandler),
		startupHooks:   make(map[string]OrderedStartupHook),
		shutdownHooks:  make(map[string]OrderedShutdownHook),
		capabilities:   make(map[string]struct{}),
	}
}

func (r *Registry) Register(method string, h gatewayplugin.Handler) {
	if _, dup := r.handlers[method]; dup {
		panic(fmt.Sprintf("iteration plugin: duplicate handler registration for %q", method))
	}
	r.handlers[method] = h
}

func (r *Registry) RegisterSessionAction(action string, h SessionActionHandler) {
	if _, dup := r.sessionActions[action]; dup {
		panic(fmt.Sprintf("iteration plugin: duplicate session action registration for %q", action))
	}
	r.sessionActions[action] = h
}

func (r *Registry) RegisterViewMethod(method string, h ViewMethodHandler) {
	if method == "" {
		panic("iteration plugin: empty view method")
	}
	if _, dup := r.viewMethods[method]; dup {
		panic(fmt.Sprintf("iteration plugin: duplicate view method registration for %q", method))
	}
	r.viewMethods[method] = h
}

func (r *Registry) RegisterEventSource(source string, requiredCaps ...string) {
	if source == "" {
		panic("iteration plugin: empty event source")
	}
	if existing, ok := r.eventSources[source]; ok {
		seen := make(map[string]struct{}, len(existing.requiredCaps))
		for _, c := range existing.requiredCaps {
			seen[c] = struct{}{}
		}
		for _, c := range requiredCaps {
			if _, exists := seen[c]; !exists {
				existing.requiredCaps = append(existing.requiredCaps, c)
				seen[c] = struct{}{}
			}
		}
		r.eventSources[source] = existing
		return
	}
	caps := append([]string(nil), requiredCaps...)
	r.eventSources[source] = eventSourceEntry{source: source, requiredCaps: caps}
}

func (r *Registry) RegisterEventHandler(name, source string, order int, h EventHandler) {
	if _, dup := r.eventHandlers[name]; dup {
		panic(fmt.Sprintf("iteration plugin: duplicate event handler registration for %q", name))
	}
	r.eventHandlers[name] = eventHandlerEntry{
		name:   name,
		source: source,
		order:  order,
		fn:     h,
	}
}

func (r *Registry) RegisterGapHandler(name string, order int, h GapHandler) {
	if _, dup := r.gapHandlers[name]; dup {
		panic(fmt.Sprintf("iteration plugin: duplicate gap handler registration for %q", name))
	}
	r.gapHandlers[name] = OrderedGapHandler{Name: name, Order: order, Fn: h}
}

func (r *Registry) RegisterStartup(name string, order int, h StartupHook) {
	if _, dup := r.startupHooks[name]; dup {
		panic(fmt.Sprintf("iteration plugin: duplicate startup hook registration for %q", name))
	}
	r.startupHooks[name] = OrderedStartupHook{Name: name, Order: order, Fn: h}
}

func (r *Registry) RegisterShutdown(name string, order int, h ShutdownHook) {
	if _, dup := r.shutdownHooks[name]; dup {
		panic(fmt.Sprintf("iteration plugin: duplicate shutdown hook registration for %q", name))
	}
	r.shutdownHooks[name] = OrderedShutdownHook{Name: name, Order: order, Fn: h}
}

func (r *Registry) UseCapabilities(caps ...string) {
	for _, c := range caps {
		if c != "" {
			r.capabilities[c] = struct{}{}
		}
	}
}

func (r *Registry) Handlers() map[string]gatewayplugin.Handler {
	out := make(map[string]gatewayplugin.Handler, len(r.handlers))
	for k, v := range r.handlers {
		out[k] = v
	}
	return out
}

func (r *Registry) Methods() []string {
	out := make([]string, 0, len(r.handlers))
	for k := range r.handlers {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func (r *Registry) SessionActions() []string {
	out := make([]string, 0, len(r.sessionActions))
	for k := range r.sessionActions {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func (r *Registry) ViewMethods() []string {
	out := make([]string, 0, len(r.viewMethods))
	for k := range r.viewMethods {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func (r *Registry) EventSources() []string {
	seen := make(map[string]struct{}, len(r.eventSources)+len(r.eventHandlers))
	for s := range r.eventSources {
		seen[s] = struct{}{}
	}
	for _, h := range r.eventHandlers {
		if h.source != "" {
			seen[h.source] = struct{}{}
		}
	}
	out := make([]string, 0, len(seen))
	for s := range seen {
		out = append(out, s)
	}
	sort.Strings(out)
	return out
}

func (r *Registry) OptionalCapabilities() []string {
	out := make([]string, 0, len(r.capabilities))
	for c := range r.capabilities {
		out = append(out, c)
	}
	sort.Strings(out)
	return out
}

func (r *Registry) StartupHooks() []OrderedStartupHook {
	out := make([]OrderedStartupHook, 0, len(r.startupHooks))
	for _, h := range r.startupHooks {
		out = append(out, h)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Order != out[j].Order {
			return out[i].Order < out[j].Order
		}
		return out[i].Name < out[j].Name
	})
	return out
}

func (r *Registry) ShutdownHooks() []OrderedShutdownHook {
	out := make([]OrderedShutdownHook, 0, len(r.shutdownHooks))
	for _, h := range r.shutdownHooks {
		out = append(out, h)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Order != out[j].Order {
			return out[i].Order < out[j].Order
		}
		return out[i].Name < out[j].Name
	})
	return out
}

func (r *Registry) GapHandlers() []OrderedGapHandler {
	out := make([]OrderedGapHandler, 0, len(r.gapHandlers))
	for _, h := range r.gapHandlers {
		out = append(out, h)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Order != out[j].Order {
			return out[i].Order < out[j].Order
		}
		return out[i].Name < out[j].Name
	})
	return out
}

func (r *Registry) eventHandlersForSource(source string) []eventHandlerEntry {
	var out []eventHandlerEntry
	for _, h := range r.eventHandlers {
		if h.source == source {
			out = append(out, h)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].order != out[j].order {
			return out[i].order < out[j].order
		}
		return out[i].name < out[j].name
	})
	return out
}

// registerModules wires core endpoints and invokes every self-registered feature module.
func registerModules(r *Registry, a *App) {
	a.mu.Lock()
	a.reg = r
	a.mu.Unlock()
	r.Register("iteration.info", a.handleInfo)
	r.Register(gatewayplugin.MethodSessionsCall, a.handleSessionsCall)
	r.Register(gatewayplugin.MethodViewsCall, a.handleViewsCall)
	r.Register(gatewayplugin.MethodEventsDeliver, a.handleEventsDeliver)
	r.RegisterStartup("core.subscribe-events", OrderStartupSubscribe, func(ctx context.Context, p *gatewayplugin.Plugin) error {
		return a.subscribeRegisteredEvents(ctx, p, r)
	})
	r.RegisterShutdown("core.stop-bg", OrderShutdownStopBG, a.stopBackground)
	r.RegisterShutdown("core.close-storage", OrderShutdownCloseStorage, func(_ context.Context) error {
		return a.closeStorage()
	})

	modulesMu.Lock()
	names := make([]string, 0, len(modules))
	for name := range modules {
		names = append(names, name)
	}
	sort.Strings(names)
	fns := make([]ModuleRegisterFunc, 0, len(names))
	for _, name := range names {
		fns = append(fns, modules[name])
	}
	modulesMu.Unlock()

	for _, fn := range fns {
		fn(r, a)
	}
}

func (a *App) subscribeRegisteredEvents(ctx context.Context, p *gatewayplugin.Plugin, r *Registry) error {
	sources := make([]string, 0, len(r.eventSources))
	for s := range r.eventSources {
		sources = append(sources, s)
	}
	sort.Strings(sources)
	for _, s := range sources {
		entry := r.eventSources[s]
		allowed := true
		for _, capName := range entry.requiredCaps {
			if !p.HasCapability(capName) {
				allowed = false
				break
			}
		}
		if !allowed {
			continue
		}
		if _, err := p.Call(ctx, gatewayplugin.MethodEventsSubscribe, map[string]any{
			"source": entry.source,
		}); err != nil && ctx.Err() == nil {
			_, _ = fmt.Fprintf(a.logger, "[%s] failed to subscribe to %s: %v\n", version.PluginID, entry.source, err)
		}
	}
	return nil
}

func (a *App) handleSessionsCall(ctx context.Context, raw json.RawMessage) (any, error) {
	r := a.activeRegistry()
	req, err := gatewayplugin.ParseSessionCallRequest(raw)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	}
	h, ok := r.sessionActions[req.Action]
	if !ok {
		return nil, gatewayplugin.NewRPCError(
			gatewayplugin.ErrCodeMethodNotFound,
			fmt.Sprintf("session action not found: %s", req.Action),
			nil,
		)
	}
	return h(ctx, req)
}

func (a *App) handleViewsCall(ctx context.Context, raw json.RawMessage) (any, error) {
	r := a.activeRegistry()
	var req gatewayplugin.ViewCallRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid views.call params", nil)
	}
	if req.Instance == "" || req.View == "" || req.Method == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "views.call requires instance, view, and method", nil)
	}
	if _, err := RequireHumanViewActor(&req); err != nil {
		return nil, err
	}
	h, ok := r.viewMethods[req.Method]
	if !ok {
		return nil, gatewayplugin.NewRPCError(
			gatewayplugin.ErrCodeMethodNotFound,
			fmt.Sprintf("view method not found: %s", req.Method),
			nil,
		)
	}
	if err := a.refuseWhenOver(ctx, &req); err != nil {
		return nil, err
	}
	return h(ctx, &req)
}

func (a *App) handleEventsDeliver(ctx context.Context, raw json.RawMessage) (any, error) {
	r := a.activeRegistry()
	req, err := gatewayplugin.ParseEventsDeliverRequest(raw)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	}
	processed := 0
	for _, ev := range req.Events {
		evProcessed := false
		for _, h := range r.eventHandlersForSource(ev.Source) {
			handled, hErr := h.fn(ctx, ev)
			if hErr != nil {
				if errors.Is(hErr, ErrStoreNotReady) {
					return nil, hErr
				}
				var rpcErr *gatewayplugin.RPCError
				if errors.As(hErr, &rpcErr) {
					return nil, hErr
				}
				_, _ = fmt.Fprintf(a.logger, "[iteration] handle event %s (%s/%s) via %s failed: %v\n", ev.ID, ev.Source, ev.Type, h.name, hErr)
				continue
			}
			if handled {
				evProcessed = true
			}
		}
		if evProcessed {
			processed++
		}
	}
	if req.Gap != nil {
		for _, gh := range r.GapHandlers() {
			if gErr := gh.Fn(ctx); gErr != nil {
				if errors.Is(gErr, ErrStoreNotReady) {
					return nil, gErr
				}
				var rpcErr *gatewayplugin.RPCError
				if errors.As(gErr, &rpcErr) {
					return nil, gErr
				}
				_, _ = fmt.Fprintf(a.logger, "[iteration] gap reconcile %s failed: %v\n", gh.Name, gErr)
			}
		}
	}
	return map[string]any{"ok": true, "processed": processed}, nil
}

func (a *App) handleInfo(ctx context.Context, _ json.RawMessage) (any, error) {
	st, err := a.Store()
	if err != nil {
		return map[string]any{
			"pluginId":     version.PluginID,
			"version":      version.PluginVersion,
			"storageReady": false,
		}, nil
	}
	schemaVer, err := st.SchemaVersion(ctx)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to read schema version", nil)
	}
	return map[string]any{
		"pluginId":      version.PluginID,
		"version":       version.PluginVersion,
		"storageReady":  true,
		"schemaVersion": schemaVer,
	}, nil
}
