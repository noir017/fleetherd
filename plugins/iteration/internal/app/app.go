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

	"github.com/noir017/fleetherd/plugins/iteration/internal/acceptance"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/gitrecord"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/topicsclient"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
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
	exec     *execution.Manager
	sched    *scheduler.Manager
	verify   *verification.Manager
	gitRec   *gitrecord.Manager
	accept   *acceptance.Manager
	bgCancel context.CancelFunc
	initE    error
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
	a.exec = nil
	a.sched = nil
	a.verify = nil
	a.gitRec = nil
	a.accept = nil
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
			Optional: []string{
				gatewayplugin.CapabilityWorkspaceFiles,
				gatewayplugin.CapabilityWorkspaceExec,
				gatewayplugin.CapabilityTopicsManage,
				gatewayplugin.CapabilityGrantsScope,
				gatewayplugin.CapabilityTriggersManage,
				gatewayplugin.CapabilityServicesProvide,
				gatewayplugin.CapabilitySessionsActions,
				gatewayplugin.CapabilityEventsSubscribe,
			},
		},
		Reader:   a.opts.Stdin,
		Writer:   a.opts.Stdout,
		Logger:   a.logger,
		Handlers: reg.Handlers(),
		OnInitialized: func(ctx context.Context, p *gatewayplugin.Plugin) {
			a.mu.Lock()
			a.ws = workspaceclient.NewPluginClient(p)
			a.topics = topicsclient.NewPluginClient(p)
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
			if p.HasCapability(gatewayplugin.CapabilityEventsSubscribe) && p.HasCapability(gatewayplugin.CapabilityTopicsManage) {
				bgCtx, cancel := context.WithCancel(context.Background())
				a.mu.Lock()
				a.bgCancel = cancel
				a.mu.Unlock()
				go a.startTopicLifecycleLoop(bgCtx, p)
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

func (a *App) startTopicLifecycleLoop(ctx context.Context, p *gatewayplugin.Plugin) {
	if _, err := p.Call(ctx, gatewayplugin.MethodEventsSubscribe, map[string]any{
		"source": gatewayplugin.EventSourceGatewayTopics,
	}); err != nil {
		if ctx.Err() == nil {
			_, _ = fmt.Fprintf(a.logger, "[%s] failed to subscribe to %s: %v\n", version.PluginID, gatewayplugin.EventSourceGatewayTopics, err)
		}
	}
	mgr, err := a.ExecutionManager()
	if err != nil {
		return
	}
	if _, err := mgr.Reconcile(ctx); err != nil && ctx.Err() == nil {
		_, _ = fmt.Fprintf(a.logger, "[%s] startup reconcile failed: %v\n", version.PluginID, err)
	}
	if vMgr, err := a.VerificationManager(); err == nil {
		if _, err := vMgr.Reconcile(ctx); err != nil && ctx.Err() == nil {
			_, _ = fmt.Fprintf(a.logger, "[%s] startup verification reconcile failed: %v\n", version.PluginID, err)
		}
	}
	if schedMgr, err := a.SchedulerManager(); err == nil {
		if _, err := schedMgr.Recover(ctx); err != nil && ctx.Err() == nil {
			_, _ = fmt.Fprintf(a.logger, "[%s] startup scheduler recover failed: %v\n", version.PluginID, err)
		}
	}
}

// RunStdio runs the iteration plugin over stdin/stdout and returns the process exit code.
func RunStdio(opts Options) int {
	a := New(opts)
	return gatewayplugin.RunStdio(a.SDKOptions())
}
