package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"path"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	webassets "github.com/noir017/fleetherd/plugins/iteration/web"
)

const (
	IterationsViewID    = "iterations"
	viewHubServiceKey   = "d1a.view_hub"
	defaultPushDebounce = 25 * time.Millisecond
	maxSyncEventsLimit  = 200
)

var d1aViewIDRegexp = regexp.MustCompile(`^[a-z][a-z0-9-]{0,40}$`)

func init() {
	registerModule("d1a_views", registerD1aViewsModules)
}

func registerD1aViewsModules(r *Registry, a *App) {
	r.UseCapabilities(gatewayplugin.CapabilityUIViews)
	r.Register(gatewayplugin.MethodViewsAsset, a.handleViewsAsset)
	r.Register(gatewayplugin.MethodViewsOpen, a.handleViewsOpen)
	r.Register(gatewayplugin.MethodViewsClose, a.handleViewsClose)
	r.RegisterViewMethod("ui.sync", a.handleViewSync)
	r.RegisterStartup("d1a.views.watch", OrderStartupReconcile+50, a.startViewHub)
	r.RegisterShutdown("d1a.views.stop", OrderShutdownModule, a.stopViewHub)
}

// RequireHumanViewActor verifies the gateway-minted human operator identity on a views.call request.
// Any actor/operator field inside req.Params is ignored so plugins or agents cannot spoof human clicks.
func RequireHumanViewActor(req *gatewayplugin.ViewCallRequest) (string, error) {
	if req == nil {
		return "", gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, "verified human operator context is required", nil)
	}
	op := strings.TrimSpace(req.Context.Operator)
	if op == "" || req.Context.Actor != "operator" {
		return "", gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, "verified human operator context is required", nil)
	}
	return "human:" + op, nil
}

type uiEmitFunc func(ctx context.Context, params gatewayplugin.UIEmitParams) (gatewayplugin.UIEmitResult, error)

// ViewHub tracks open webview instances, monotonic state revisions, and debounced UI push delivery.
type ViewHub struct {
	app      *App
	debounce time.Duration

	mu            sync.Mutex
	openInstances map[string]struct{}
	revision      atomic.Int64
	emitFn        uiEmitFunc
	unsubStore    func()
	timer         *time.Timer
	stopped       bool
}

func newViewHub(a *App) *ViewHub {
	h := &ViewHub{
		app:           a,
		debounce:      defaultPushDebounce,
		openInstances: make(map[string]struct{}),
	}
	h.revision.Store(1)
	return h
}

func (a *App) viewHub() *ViewHub {
	if existing, ok := a.service(viewHubServiceKey); ok {
		if hub, ok := existing.(*ViewHub); ok {
			return hub
		}
	}
	hub := newViewHub(a)
	return a.setService(viewHubServiceKey, hub).(*ViewHub)
}

func (h *ViewHub) Revision() int64 {
	return h.revision.Load()
}

func (h *ViewHub) OpenInstance(instance string) {
	if strings.TrimSpace(instance) == "" {
		return
	}
	h.mu.Lock()
	h.openInstances[instance] = struct{}{}
	h.mu.Unlock()
}

func (h *ViewHub) CloseInstance(instance string) {
	if strings.TrimSpace(instance) == "" {
		return
	}
	h.mu.Lock()
	delete(h.openInstances, instance)
	h.mu.Unlock()
}

func (h *ViewHub) HasOpenInstances() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.openInstances) > 0
}

func (h *ViewHub) setEmitter(fn uiEmitFunc) {
	h.mu.Lock()
	h.emitFn = fn
	h.mu.Unlock()
}

func (h *ViewHub) emitter() uiEmitFunc {
	h.mu.Lock()
	fn := h.emitFn
	h.mu.Unlock()
	if fn != nil {
		return fn
	}
	if p := h.app.Plugin(); p != nil {
		return p.EmitUI
	}
	return nil
}

// NotifyStoreChange increments the revision and schedules a coalesced state.changed push to open views.
func (h *ViewHub) NotifyStoreChange() {
	h.revision.Add(1)
	h.mu.Lock()
	if h.stopped || len(h.openInstances) == 0 {
		h.mu.Unlock()
		return
	}
	if h.timer != nil {
		h.mu.Unlock()
		return
	}
	delay := h.debounce
	h.timer = time.AfterFunc(delay, func() {
		h.flushStateChanged()
	})
	h.mu.Unlock()
}

func (h *ViewHub) flushStateChanged() {
	h.mu.Lock()
	h.timer = nil
	if h.stopped || len(h.openInstances) == 0 {
		h.mu.Unlock()
		return
	}
	h.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	var latestSeq int64
	if st, err := h.app.Store(); err == nil {
		if seq, seqErr := st.LatestEventSeq(ctx); seqErr == nil {
			latestSeq = seq
		}
	}
	_, _ = h.emit(ctx, "state.changed", map[string]any{
		"revision":  h.revision.Load(),
		"latestSeq": latestSeq,
	})
}

func (h *ViewHub) emit(ctx context.Context, event string, data any) (int, error) {
	if !h.HasOpenInstances() {
		return 0, nil
	}
	fn := h.emitter()
	if fn == nil {
		return 0, nil
	}
	res, err := fn(ctx, gatewayplugin.UIEmitParams{
		View:  IterationsViewID,
		Event: event,
		Data:  data,
	})
	if err != nil {
		return 0, err
	}
	return res.Delivered, nil
}

// Publish emits a named UI push event immediately to all open view instances.
func (h *ViewHub) Publish(ctx context.Context, event string, data any) (int, error) {
	if strings.TrimSpace(event) == "" {
		return 0, fmt.Errorf("ui push event name is required")
	}
	h.revision.Add(1)
	return h.emit(ctx, event, data)
}

func (h *ViewHub) attachStore() {
	st, err := h.app.Store()
	if err != nil {
		return
	}
	h.mu.Lock()
	if h.stopped {
		h.mu.Unlock()
		return
	}
	if h.unsubStore != nil {
		h.mu.Unlock()
		return
	}
	h.unsubStore = st.OnChange(h.NotifyStoreChange)
	h.mu.Unlock()
}

func (h *ViewHub) Stop() {
	h.mu.Lock()
	h.stopped = true
	unsub := h.unsubStore
	h.unsubStore = nil
	timer := h.timer
	h.timer = nil
	clear(h.openInstances)
	h.mu.Unlock()
	if timer != nil {
		timer.Stop()
	}
	if unsub != nil {
		unsub()
	}
}

// PublishUIEvent pushes a custom event to all open iteration webview instances.
func (a *App) PublishUIEvent(ctx context.Context, event string, data any) (int, error) {
	return a.viewHub().Publish(ctx, event, data)
}

func (a *App) startViewHub(_ context.Context, _ *gatewayplugin.Plugin) error {
	a.viewHub().attachStore()
	return nil
}

func (a *App) stopViewHub(_ context.Context) error {
	a.viewHub().Stop()
	return nil
}

func (a *App) handleViewsOpen(_ context.Context, raw json.RawMessage) (any, error) {
	var req gatewayplugin.ViewOpenRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid views.open params", nil)
	}
	if req.View != IterationsViewID {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, fmt.Sprintf("unknown view %q", req.View), nil)
	}
	if strings.TrimSpace(req.Context.Operator) == "" || req.Context.Actor != "operator" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, "verified human operator context is required", nil)
	}
	a.viewHub().OpenInstance(req.Instance)
	return map[string]any{"ok": true}, nil
}

func (a *App) handleViewsClose(_ context.Context, raw json.RawMessage) (any, error) {
	var req gatewayplugin.ViewCloseRequest
	if json.Unmarshal(raw, &req) == nil && req.Instance != "" {
		a.viewHub().CloseInstance(req.Instance)
	}
	return nil, nil
}

func (a *App) handleViewSync(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	st, err := a.Store()
	if err != nil {
		return nil, err
	}
	var in struct {
		SinceSeq      int64  `json:"sinceSeq"`
		SinceRevision int64  `json:"sinceRevision"`
		Limit         int    `json:"limit"`
		Locale        string `json:"locale,omitempty"`
	}
	if len(req.Params) > 0 {
		if err := json.Unmarshal(req.Params, &in); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid ui.sync params", nil)
		}
	}
	if strings.TrimSpace(in.Locale) != "" {
		a.SetUILocale(in.Locale)
	}
	if in.SinceSeq < 0 || in.SinceRevision < 0 {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "sinceSeq and sinceRevision must be non-negative", nil)
	}
	limit := in.Limit
	if limit <= 0 || limit > maxSyncEventsLimit {
		limit = maxSyncEventsLimit
	}

	latestSeq, err := st.LatestEventSeq(ctx)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to read event cursor", nil)
	}
	events, err := st.ListEventsSince(ctx, in.SinceSeq, limit)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to read missed events", nil)
	}
	if events == nil {
		events = make([]domain.Event, 0)
	}
	curRev := a.viewHub().Revision()
	resyncRequired := in.SinceRevision != curRev ||
		in.SinceSeq > latestSeq ||
		len(events) >= limit ||
		(latestSeq > in.SinceSeq && len(events) > 0)

	return map[string]any{
		"revision":       curRev,
		"latestSeq":      latestSeq,
		"events":         events,
		"resyncRequired": resyncRequired,
	}, nil
}

func (a *App) handleViewsAsset(_ context.Context, raw json.RawMessage) (any, error) {
	var req gatewayplugin.ViewAssetRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid views.asset params", nil)
	}
	fsys, err := webassets.FS()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "embedded web assets unavailable", nil)
	}
	return readEmbeddedViewAsset(fsys, req, gatewayplugin.ViewAssetChunkBytes)
}

func readEmbeddedViewAsset(fsys fs.FS, req gatewayplugin.ViewAssetRequest, chunkSize int) (gatewayplugin.ViewAssetResponse, error) {
	if !d1aViewIDRegexp.MatchString(req.View) {
		return gatewayplugin.ViewAssetResponse{}, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, fmt.Sprintf("invalid view id %q", req.View), nil)
	}
	if req.Offset < 0 {
		return gatewayplugin.ViewAssetResponse{}, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "offset must be >= 0", nil)
	}
	var fileName string
	switch req.Part {
	case gatewayplugin.ViewPartHTML:
		fileName = "index.html"
	case gatewayplugin.ViewPartJS:
		fileName = "index.js"
	case gatewayplugin.ViewPartCSS:
		fileName = "index.css"
	default:
		return gatewayplugin.ViewAssetResponse{}, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, fmt.Sprintf("invalid view part %q", req.Part), nil)
	}

	assetPath := path.Join(req.View, fileName)
	data, err := fs.ReadFile(fsys, assetPath)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) && req.Part != gatewayplugin.ViewPartHTML {
			return gatewayplugin.ViewAssetResponse{Text: ""}, nil
		}
		if errors.Is(err, fs.ErrNotExist) {
			return gatewayplugin.ViewAssetResponse{}, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, fmt.Sprintf("view %q asset %s not found", req.View, fileName), nil)
		}
		return gatewayplugin.ViewAssetResponse{}, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("failed to read %s: %v", assetPath, err), nil)
	}
	if req.Offset >= len(data) {
		return gatewayplugin.ViewAssetResponse{Text: ""}, nil
	}
	end := req.Offset + chunkSize
	if end >= len(data) {
		return gatewayplugin.ViewAssetResponse{Text: string(data[req.Offset:])}, nil
	}
	for end > req.Offset && !utf8.RuneStart(data[end]) {
		end--
	}
	if end == req.Offset {
		_, size := utf8.DecodeRune(data[req.Offset:])
		if size <= 0 {
			size = 1
		}
		end = req.Offset + size
	}
	next := end
	return gatewayplugin.ViewAssetResponse{
		Text: string(data[req.Offset:end]),
		Next: &next,
	}, nil
}
