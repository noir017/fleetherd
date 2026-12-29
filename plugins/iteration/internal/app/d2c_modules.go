package app

import (
	"context"
	"errors"
	"sync"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

const (
	d2cSidebarEntryID      = "iterations-nav"
	d2cBadgeHubServiceKey  = "d2c.badge_hub"
	d2cBadgeDebouncePeriod = 80 * time.Millisecond
)

func init() {
	registerModule("d2c", registerD2cModules)
}

func registerD2cModules(r *Registry, a *App) {
	r.UseCapabilities(gatewayplugin.CapabilityUIEntries)

	r.RegisterViewMethod("ui.decisions.list", a.handleUIDecisionsList)
	r.RegisterViewMethod("ui.decisions.suggestion.decide", a.handleUIDecisionsSuggestionDecide)
	r.RegisterViewMethod("ui.decisions.stray.seen", a.handleUIStraySeen)
	r.RegisterViewMethod("ui.decisions.task.decide", a.handleUIDecisionsTaskDecide)
	r.RegisterViewMethod("ui.iteration.grants.get", a.handleUIIterationGrantsGet)
	r.RegisterViewMethod("ui.iteration.grants.revoke-scope", a.handleUIIterationGrantsRevokeScope)
	r.RegisterViewMethod("ui.iteration.history.list", a.handleUIIterationHistoryList)
	r.RegisterViewMethod("ui.iteration.memory.archive", a.handleUIIterationMemoryArchive)
	r.RegisterViewMethod("ui.iteration.memory.delete", a.handleUIIterationMemoryDelete)
	r.RegisterViewMethod("ui.iteration.memory.get", a.handleUIIterationMemoryGet)
	r.RegisterViewMethod("ui.iteration.memory.list", a.handleUIIterationMemoryList)
	r.RegisterViewMethod("ui.iteration.memory.put", a.handleUIIterationMemoryPut)
	r.RegisterViewMethod("ui.iteration.memory.restore", a.handleUIIterationMemoryRestore)
	r.RegisterViewMethod("ui.iteration.retrospective.trigger", a.handleUIIterationRetrospectiveTrigger)

	r.RegisterStartup("d2c.badge.sync", OrderStartupReconcile+60, a.startD2cBadgeSync)
	r.RegisterShutdown("d2c.badge.stop", OrderShutdownModule+10, a.stopD2cBadgeSync)
}

type setEntriesFunc func(ctx context.Context, params gatewayplugin.SetEntriesParams) (gatewayplugin.SetEntriesResult, error)

// BadgeSyncHub keeps the gateway sidebar entry badge synchronized with pending human decisions.
type BadgeSyncHub struct {
	app      *App
	debounce time.Duration

	mu         sync.Mutex
	setEntries setEntriesFunc
	unsubStore func()
	timer      *time.Timer
	stopped    bool
	lastCount  int
	lastLocale string
	hasSynced  bool
	retryCount int
}

func newBadgeSyncHub(a *App) *BadgeSyncHub {
	return &BadgeSyncHub{
		app:       a,
		debounce:  d2cBadgeDebouncePeriod,
		lastCount: -1,
	}
}

func (a *App) badgeHub() *BadgeSyncHub {
	if existing, ok := a.service(d2cBadgeHubServiceKey); ok {
		if h, ok := existing.(*BadgeSyncHub); ok {
			return h
		}
	}
	h := newBadgeSyncHub(a)
	return a.setService(d2cBadgeHubServiceKey, h).(*BadgeSyncHub)
}

func (h *BadgeSyncHub) setEntriesFn(fn setEntriesFunc) {
	h.mu.Lock()
	h.setEntries = fn
	h.mu.Unlock()
}

func (h *BadgeSyncHub) entriesCaller() setEntriesFunc {
	h.mu.Lock()
	fn := h.setEntries
	h.mu.Unlock()
	if fn != nil {
		return fn
	}
	if p := h.app.Plugin(); p != nil && p.HasCapability(gatewayplugin.CapabilityUIEntries) {
		return p.SetEntries
	}
	return nil
}

// SyncNow computes the total pending human decisions across all iterations and pushes the sidebar badge.
// When count == 0, Badge is nil so the sidebar hides the badge.
func (h *BadgeSyncHub) SyncNow(ctx context.Context) (int, error) {
	st, err := h.app.Store()
	if err != nil {
		return 0, err
	}
	items, err := h.app.listPendingDecisions(ctx, st, "")
	if err != nil {
		return 0, err
	}
	count := len(items)
	caller := h.entriesCaller()
	if caller == nil {
		return count, nil
	}
	locale := h.app.UILocale()
	title := ""
	if locale == "zh-CN" {
		title = "迭代"
	} else if locale == "en" {
		title = "Iterations"
	}

	h.mu.Lock()
	if h.hasSynced && h.lastCount == count && h.lastLocale == locale {
		h.mu.Unlock()
		return count, nil
	}
	h.mu.Unlock()

	var badge any
	if count > 0 {
		badge = count
	}
	_, err = caller(ctx, gatewayplugin.SetEntriesParams{
		Items: []gatewayplugin.EntryItem{
			{
				ID:      d2cSidebarEntryID,
				Visible: true,
				Title:   title,
				Badge:   badge,
			},
		},
	})
	if err != nil {
		return count, err
	}
	h.mu.Lock()
	h.lastCount = count
	h.lastLocale = locale
	h.hasSynced = true
	h.retryCount = 0
	h.mu.Unlock()
	return count, nil
}

func (h *BadgeSyncHub) scheduleSync() {
	h.scheduleSyncAfter(0)
}

func (h *BadgeSyncHub) scheduleSyncAfter(overrideDelay time.Duration) {
	h.mu.Lock()
	if h.stopped {
		h.mu.Unlock()
		return
	}
	if h.timer != nil {
		h.mu.Unlock()
		return
	}
	delay := overrideDelay
	if delay <= 0 {
		delay = h.debounce
		if delay <= 0 {
			delay = d2cBadgeDebouncePeriod
		}
	}
	h.timer = time.AfterFunc(delay, func() {
		h.mu.Lock()
		h.timer = nil
		stopped := h.stopped
		h.mu.Unlock()
		if stopped {
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if _, err := h.SyncNow(ctx); err != nil {
			h.mu.Lock()
			retries := h.retryCount
			shouldRetry := !h.stopped && retries < 6
			if shouldRetry {
				h.retryCount = retries + 1
			}
			h.mu.Unlock()
			if shouldRetry {
				h.scheduleSyncAfter(250 * time.Millisecond)
			}
		}
	})
	h.mu.Unlock()
}

func (a *App) startD2cBadgeSync(_ context.Context, _ *gatewayplugin.Plugin) error {
	st, err := a.Store()
	if err != nil {
		return err
	}
	hub := a.badgeHub()
	hub.mu.Lock()
	hub.stopped = false
	if hub.unsubStore == nil {
		hub.unsubStore = st.OnChange(func() {
			hub.scheduleSync()
		})
	}
	hub.mu.Unlock()
	// Best-effort initial sync after startup so sidebar badge survives gateway restarts
	// without blocking the plugin startup handshake.
	hub.scheduleSync()
	return nil
}

func (a *App) stopD2cBadgeSync(_ context.Context) error {
	hub := a.badgeHub()
	hub.mu.Lock()
	hub.stopped = true
	if hub.timer != nil {
		hub.timer.Stop()
		hub.timer = nil
	}
	unsub := hub.unsubStore
	hub.unsubStore = nil
	hub.mu.Unlock()
	if unsub != nil {
		unsub()
	}
	return nil
}

func (a *App) d2cLatestEventSeq(ctx context.Context) int64 {
	st, err := a.Store()
	if err != nil {
		return 0
	}
	seq, err := st.LatestEventSeq(ctx)
	if err != nil {
		return 0
	}
	return seq
}

func d2cMapStoreErr(err error) error {
	if errors.Is(err, domain.ErrNotFound) {
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "not found", nil)
	}
	return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
}
