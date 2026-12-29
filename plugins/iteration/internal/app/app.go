package app

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"sync"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
	"github.com/noir017/fleetherd/sdk/go/memory"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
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

	mu    sync.RWMutex
	store *store.Store
	mem   *memory.Store
	ws    workspaceclient.Client
	plug  *gatewayplugin.Plugin
	initE error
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

// Plugin returns the underlying gateway plugin handle once initialized.
func (a *App) Plugin() *gatewayplugin.Plugin {
	a.mu.RLock()
	defer a.mu.RUnlock()
	return a.plug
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
	a.store = nil
	a.mem = nil
	a.mu.Unlock()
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
		Reader:        a.opts.Stdin,
		Writer:        a.opts.Stdout,
		Logger:        a.logger,
		Handlers:      reg.Handlers(),
		OnInitialized: func(ctx context.Context, p *gatewayplugin.Plugin) {
			a.mu.Lock()
			a.ws = workspaceclient.NewPluginClient(p)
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
			if err := a.initStorage(ctx, dataDir); err != nil {
				_, _ = fmt.Fprintf(a.logger, "[%s] failed to open isolated store: %v\n", version.PluginID, err)
				return
			}
			if p.HasCapability(gatewayplugin.CapabilityEventsSubscribe) && p.HasCapability(gatewayplugin.CapabilityTriggersManage) {
				if _, err := p.Call(ctx, gatewayplugin.MethodEventsSubscribe, map[string]any{
					"source": gatewayplugin.TriggersEventSource,
				}); err != nil {
					_, _ = fmt.Fprintf(a.logger, "[%s] failed to subscribe to %s: %v\n", version.PluginID, gatewayplugin.TriggersEventSource, err)
				}
			}
		},
		OnShutdown: func(_ context.Context) error {
			return a.closeStorage()
		},
	}
}

// RunStdio runs the iteration plugin over stdin/stdout and returns the process exit code.
func RunStdio(opts Options) int {
	a := New(opts)
	return gatewayplugin.RunStdio(a.SDKOptions())
}
