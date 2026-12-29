package app

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"sync"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
	"github.com/noir017/fleetherd/sdk/go/memory"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/topicsclient"
	"github.com/noir017/fleetherd/plugins/iteration/internal/version"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspaceclient"
)

var ErrStoreNotReady = errors.New("iteration storage is not initialized")

// Options configures the iteration plugin runtime.
type Options struct {
	Stdin           io.Reader
	Stdout          io.Writer
	Logger          io.Writer
	DataDirOverride string
	Now             func() time.Time
}

// App coordinates the gateway plugin lifecycle and isolated SQLite store.
type App struct {
	opts   Options
	logger io.Writer

	mu       sync.RWMutex
	store    *store.Store
	mem      *memory.Store
	ws       workspaceclient.Client
	topics   topicsclient.Client
	plug     *gatewayplugin.Plugin
	reg      *Registry
	services map[string]any
	bgCancel context.CancelFunc
	initE    error
	uiLocale string
}

func New(opts Options) *App {
	logger := opts.Logger
	if logger == nil {
		logger = os.Stderr
	}
	return &App{
		opts:   opts,
		logger: logger,
	}
}

// Store returns the initialized SQLite store or ErrStoreNotReady.
func (a *App) Store() (*store.Store, error) {
	a.mu.RLock()
	defer a.mu.RUnlock()
	if a.store == nil {
		if a.initE != nil {
			return nil, a.initE
		}
		return nil, ErrStoreNotReady
	}
	return a.store, nil
}

// MemoryStore returns the initialized shared memory store or ErrStoreNotReady.
func (a *App) MemoryStore() (*memory.Store, error) {
	a.mu.RLock()
	defer a.mu.RUnlock()
	if a.mem == nil {
		if a.initE != nil {
			return nil, a.initE
		}
		return nil, ErrStoreNotReady
	}
	return a.mem, nil
}

// WorkspaceClient returns the gateway workspace client once initialized.
func (a *App) WorkspaceClient() (workspaceclient.Client, error) {
	a.mu.RLock()
	defer a.mu.RUnlock()
	if a.ws == nil {
		return nil, ErrStoreNotReady
	}
	return a.ws, nil
}

// TopicsClient returns the gateway managed-topics client once initialized.
func (a *App) TopicsClient() (topicsclient.Client, error) {
	a.mu.RLock()
	defer a.mu.RUnlock()
	if a.topics == nil {
		return nil, ErrStoreNotReady
	}
	return a.topics, nil
}

// Plugin returns the underlying gateway plugin handle once initialized.
func (a *App) Plugin() *gatewayplugin.Plugin {
	a.mu.RLock()
	defer a.mu.RUnlock()
	return a.plug
}

// NormalizeUILocale maps browser locale tags to "zh-CN" or "en".
func NormalizeUILocale(raw string) string {
	low := strings.ToLower(strings.TrimSpace(raw))
	if low == "" {
		return ""
	}
	if low == "zh" || strings.HasPrefix(low, "zh-") || strings.HasPrefix(low, "zh_") {
		return "zh-CN"
	}
	return "en"
}

const uiLocaleSetting = "ui.locale"

// UILocale returns the language of the page the person last had open ("zh-CN" or "en"), or "" when there was none.
func (a *App) UILocale() string {
	a.mu.RLock()
	defer a.mu.RUnlock()
	if a.uiLocale == "" && a.store != nil {
		saved, _ := a.store.PluginSetting(context.Background(), uiLocaleSetting)
		return NormalizeUILocale(saved)
	}
	return a.uiLocale
}

// SetUILocale updates the remembered UI locale and refreshes dynamic sidebar entry titles.
func (a *App) SetUILocale(raw string) {
	norm := NormalizeUILocale(raw)
	if norm == "" || norm == a.UILocale() {
		return
	}
	a.mu.Lock()
	a.uiLocale = norm
	st := a.store
	a.mu.Unlock()
	if st != nil {
		// Kept, because most cards are written while no page is open, and after a restart nothing else says it.
		a.logSweepError("save ui locale", st.SetPluginSetting(context.Background(), uiLocaleSetting, norm))
	}
	a.badgeHub().scheduleSync()
}

func (a *App) formatPrimaryTopicTitle(title string) string {
	trimmed := strings.TrimSpace(title)
	if a.UILocale() == "zh-CN" {
		return fmt.Sprintf("迭代：%s", trimmed)
	}
	return fmt.Sprintf("Iteration: %s", trimmed)
}

func (a *App) activeRegistry() *Registry {
	a.mu.RLock()
	reg := a.reg
	a.mu.RUnlock()
	if reg != nil {
		return reg
	}
	reg = NewRegistry()
	registerModules(reg, a)
	return reg
}

func (a *App) service(key string) (any, bool) {
	a.mu.RLock()
	defer a.mu.RUnlock()
	if a.services == nil {
		return nil, false
	}
	v, ok := a.services[key]
	return v, ok
}

func (a *App) setService(key string, val any) any {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.services == nil {
		a.services = make(map[string]any)
	}
	if existing, ok := a.services[key]; ok {
		return existing
	}
	a.services[key] = val
	return val
}

func (a *App) stopBackground(_ context.Context) error {
	a.mu.Lock()
	cancel := a.bgCancel
	a.bgCancel = nil
	a.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	return nil
}

func (a *App) initStorage(ctx context.Context, dataDir string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.store != nil {
		return nil
	}
	var stOpts []store.Options
	if a.opts.Now != nil {
		stOpts = append(stOpts, store.Options{Now: a.opts.Now})
	}
	st, err := store.Open(ctx, dataDir, stOpts...)
	if err != nil {
		a.initE = err
		return err
	}
	var memOpts []memory.Options
	if a.opts.Now != nil {
		memOpts = append(memOpts, memory.Options{Now: a.opts.Now})
	}
	mem, err := memory.Open(ctx, dataDir, memOpts...)
	if err != nil {
		_ = st.Close()
		a.initE = err
		return err
	}
	a.store = st
	a.mem = mem
	a.initE = nil
	return nil
}

func (a *App) closeStorage() error {
	a.mu.Lock()
	st := a.store
	mem := a.mem
	cancel := a.bgCancel
	a.store = nil
	a.mem = nil
	a.services = nil
	a.bgCancel = nil
	a.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	var firstErr error
	if mem != nil {
		if err := mem.Close(); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	if st != nil {
		if err := st.Close(); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

// SDKOptions builds gatewayplugin.Options wired to this App.
func (a *App) SDKOptions() gatewayplugin.Options {
	reg := NewRegistry()
	registerModules(reg, a)

	return gatewayplugin.Options{
		PluginID:      version.PluginID,
		PluginVersion: version.PluginVersion,
		Capabilities: gatewayplugin.Capabilities{
			Optional: reg.OptionalCapabilities(),
		},
		Reader:   a.opts.Stdin,
		Writer:   a.opts.Stdout,
		Logger:   a.logger,
		Handlers: reg.Handlers(),
		OnInitialized: func(ctx context.Context, p *gatewayplugin.Plugin) {
			a.mu.Lock()
			a.ws = workspaceclient.NewPluginClient(p)
			a.topics = topicsclient.Granted(topicsclient.Resending(topicsclient.Counting(topicsclient.NewPluginClient(p), a.countTurn), a.sessionTools), a.agentRemoved)
			a.plug = p
			a.mu.Unlock()
			dataDir := a.opts.DataDirOverride
			if dataDir == "" {
				var ok bool
				dataDir, ok = p.DataDir()
				if !ok || dataDir == "" {
					_, _ = fmt.Fprintf(a.logger, "[%s] gateway did not supply dataDir; storage remains closed\n", version.PluginID)
					return
				}
			}
			// ctx ends with the connection to the gateway, and so must everything started here.
			bgCtx, cancel := context.WithCancel(ctx)
			a.mu.Lock()
			a.bgCancel = cancel
			a.mu.Unlock()
			a.begin(bgCtx, p, reg, dataDir)
		},
		OnShutdown: func(ctx context.Context) error {
			return a.runShutdownHooks(ctx, reg)
		},
	}
}

// begin opens the database and starts working. Without one the plugin would be there and do nothing until somebody
// started it anew, so it goes on trying.
func (a *App) begin(ctx context.Context, p *gatewayplugin.Plugin, reg *Registry, dataDir string) {
	said := ""
	open := func() bool {
		err := a.initStorage(ctx, dataDir)
		if err == nil {
			go a.runStartupHooks(ctx, p, reg)
			return true
		}
		if err.Error() != said {
			said = err.Error()
			_, _ = fmt.Fprintf(a.logger, "[%s] failed to open isolated store, trying again: %v\n", version.PluginID, err)
		}
		return false
	}
	if open() {
		return
	}
	go func() {
		for wait := time.Second; ; wait = min(2*wait, time.Minute) {
			select {
			case <-ctx.Done():
				return
			case <-time.After(wait):
			}
			if open() {
				return
			}
		}
	}()
}

func (a *App) runStartupHooks(ctx context.Context, p *gatewayplugin.Plugin, reg *Registry) {
	for _, hook := range reg.StartupHooks() {
		if ctx.Err() != nil {
			return
		}
		if err := hook.Fn(ctx, p); err != nil && ctx.Err() == nil {
			_, _ = fmt.Fprintf(a.logger, "[%s] startup hook %s failed: %v\n", version.PluginID, hook.Name, err)
		}
	}
}

func (a *App) runShutdownHooks(ctx context.Context, reg *Registry) error {
	var firstErr error
	for _, hook := range reg.ShutdownHooks() {
		if err := hook.Fn(ctx); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

// RunStdio runs the iteration plugin over stdin/stdout and returns the process exit code.
func RunStdio(opts Options) int {
	a := New(opts)
	return gatewayplugin.RunStdio(a.SDKOptions())
}
