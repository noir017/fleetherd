// Webview Demo (Go + TypeScript) — a complete plugin view example, run inside the web UI.
//
// Build & run:
//  1. Build the frontend bundle into web/dist/board/:
//     cd web && npm install && npm run build
//  2. Compile the single-binary Go plugin with embedded assets:
//     CGO_ENABLED=0 go build -o bin/webview-demo-go .
//  3. Enable this directory in config.yaml under gatewayPlugins.plugins and open
//     "Live Task Board" from the Gateway Plugins page.
//
// See docs/gateway-plugins.md (or docs/zh-CN/gateway-plugins.md) for copying
// this example outside the repository.
package main

import (
	"context"
	"embed"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"strings"
	"sync"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
)

const (
	pluginID      = "webview-demo-go"
	pluginVersion = "0.1.0"
	boardViewID   = "board"
)

//go:embed web/dist
var embeddedViews embed.FS

type boardItem struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	Done  bool   `json:"done"`
}

type boardState struct {
	Items []boardItem `json:"items"`
	Tick  int         `json:"tick"`
}

type boardStore struct {
	mu            sync.Mutex
	nextID        int
	tick          int
	openInstances map[string]struct{}
	items         []boardItem
}

func newBoardStore() *boardStore {
	return &boardStore{
		nextID:        4,
		openInstances: make(map[string]struct{}),
		items: []boardItem{
			{ID: "item-1", Title: "Inspect the plugin view", Done: true},
			{ID: "item-2", Title: "Switch light / dark theme", Done: false},
			{ID: "item-3", Title: "Test live backend push", Done: false},
		},
	}
}

func (s *boardStore) snapshot() boardState {
	s.mu.Lock()
	defer s.mu.Unlock()
	copied := make([]boardItem, len(s.items))
	copy(copied, s.items)
	return boardState{Items: copied, Tick: s.tick}
}

func (s *boardStore) addItem(rawTitle string) (boardItem, []boardItem, error) {
	title := strings.TrimSpace(rawTitle)
	if title == "" {
		return boardItem{}, nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "title is required", nil)
	}
	if len(title) > 120 {
		return boardItem{}, nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "title must be at most 120 characters", nil)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	item := boardItem{
		ID:    fmt.Sprintf("item-%d", s.nextID),
		Title: title,
		Done:  false,
	}
	s.nextID++
	s.items = append(s.items, item)
	copied := make([]boardItem, len(s.items))
	copy(copied, s.items)
	return item, copied, nil
}

func (s *boardStore) toggleItem(id string) (boardItem, []boardItem, error) {
	if strings.TrimSpace(id) == "" {
		return boardItem{}, nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "id is required", nil)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.items {
		if s.items[i].ID == id {
			s.items[i].Done = !s.items[i].Done
			item := s.items[i]
			copied := make([]boardItem, len(s.items))
			copy(copied, s.items)
			return item, copied, nil
		}
	}
	return boardItem{}, nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "item not found", nil)
}

func (s *boardStore) registerOpen(instance string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.openInstances[instance] = struct{}{}
}

func (s *boardStore) registerClose(instance string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.openInstances, instance)
}

func (s *boardStore) hasOpenInstances() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.openInstances) > 0
}

func (s *boardStore) nextTick() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.tick++
	return s.tick
}

func handleBoardCall(ctx context.Context, p *gatewayplugin.Plugin, store *boardStore, req gatewayplugin.ViewCallRequest) (any, error) {
	switch req.Method {
	case "board.state":
		return store.snapshot(), nil
	case "items.add":
		var in struct {
			Title string `json:"title"`
		}
		if err := json.Unmarshal(req.Params, &in); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid items.add params", nil)
		}
		item, items, err := store.addItem(in.Title)
		if err != nil {
			return nil, err
		}
		if p != nil {
			_, _ = p.EmitUI(ctx, gatewayplugin.UIEmitParams{
				View:  boardViewID,
				Event: "items.changed",
				Data:  map[string]any{"items": items},
			})
		}
		return map[string]any{"item": item, "items": items}, nil
	case "items.toggle":
		var in struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(req.Params, &in); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid items.toggle params", nil)
		}
		item, items, err := store.toggleItem(in.ID)
		if err != nil {
			return nil, err
		}
		if p != nil {
			_, _ = p.EmitUI(ctx, gatewayplugin.UIEmitParams{
				View:  boardViewID,
				Event: "items.changed",
				Data:  map[string]any{"items": items},
			})
		}
		return map[string]any{"item": item, "items": items}, nil
	default:
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeMethodNotFound, fmt.Sprintf("unknown board method %q", req.Method), nil)
	}
}

func main() {
	viewsFS, err := fs.Sub(embeddedViews, "web/dist")
	if err != nil {
		_, _ = fmt.Fprintf(os.Stderr, "[webview-demo-go] embed fs error: %v\n", err)
		os.Exit(1)
	}

	store := newBoardStore()
	tickCtx, stopTicker := context.WithCancel(context.Background())

	p, err := gatewayplugin.NewPlugin(gatewayplugin.Options{
		PluginID:      pluginID,
		PluginVersion: pluginVersion,
		Capabilities: gatewayplugin.Capabilities{
			Required: []string{gatewayplugin.CapabilityUIViews},
		},
		Reader: os.Stdin,
		Writer: os.Stdout,
		Logger: os.Stderr,
		OnInitialized: func(ctx context.Context, p *gatewayplugin.Plugin) {
			go func() {
				ticker := time.NewTicker(2 * time.Second)
				defer ticker.Stop()
				for {
					select {
					case <-tickCtx.Done():
						return
					case now := <-ticker.C:
						if !store.hasOpenInstances() {
							continue
						}
						tick := store.nextTick()
						emitCtx, cancel := context.WithTimeout(tickCtx, 3*time.Second)
						_, _ = p.EmitUI(emitCtx, gatewayplugin.UIEmitParams{
							View:  boardViewID,
							Event: "ticks.updated",
							Data: map[string]any{
								"tick": tick,
								"at":   now.UTC().Format(time.RFC3339),
							},
						})
						cancel()
					}
				}
			}()
		},
		OnShutdown: func(ctx context.Context) error {
			stopTicker()
			return nil
		},
	})
	if err != nil {
		_, _ = fmt.Fprintf(os.Stderr, "[webview-demo-go] init error: %v\n", err)
		os.Exit(1)
	}

	if err := p.ServeViewsFS(viewsFS); err != nil {
		_, _ = fmt.Fprintf(os.Stderr, "[webview-demo-go] views fs error: %v\n", err)
		os.Exit(1)
	}
	if err := p.Handle(gatewayplugin.MethodViewsOpen, func(ctx context.Context, raw json.RawMessage) (any, error) {
		var req gatewayplugin.ViewOpenRequest
		if err := json.Unmarshal(raw, &req); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid views.open params", nil)
		}
		store.registerOpen(req.Instance)
		return map[string]any{"ok": true}, nil
	}); err != nil {
		_, _ = fmt.Fprintf(os.Stderr, "[webview-demo-go] register views.open error: %v\n", err)
		os.Exit(1)
	}
	if err := p.Handle(gatewayplugin.MethodViewsClose, func(ctx context.Context, raw json.RawMessage) (any, error) {
		var req gatewayplugin.ViewCloseRequest
		if json.Unmarshal(raw, &req) == nil && req.Instance != "" {
			store.registerClose(req.Instance)
		}
		return nil, nil
	}); err != nil {
		_, _ = fmt.Fprintf(os.Stderr, "[webview-demo-go] register views.close error: %v\n", err)
		os.Exit(1)
	}
	if err := p.HandleViewCall(func(ctx context.Context, req gatewayplugin.ViewCallRequest) (any, error) {
		return handleBoardCall(ctx, p, store, req)
	}); err != nil {
		_, _ = fmt.Fprintf(os.Stderr, "[webview-demo-go] register views.call error: %v\n", err)
		os.Exit(1)
	}

	os.Exit(gatewayplugin.ExitCode(p.Run()))
}
