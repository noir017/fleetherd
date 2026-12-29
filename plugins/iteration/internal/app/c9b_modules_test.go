package app_test

import (
	"bufio"
	"bytes"
	"context"
	"io"
	"path/filepath"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/app"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/version"
)

func TestC9bMemoryHandlersRegistered(t *testing.T) {
	a := app.New(app.Options{})
	handlers := a.SDKOptions().Handlers
	for _, method := range []string{
		"iteration.memory.put",
		"iteration.memory.get",
		"iteration.memory.list",
		"iteration.memory.search",
		"iteration.memory.revisions",
		"iteration.memory.archive",
		"iteration.memory.restore",
		"iteration.memory.delete",
		"iteration.memory.context",
		"iteration.memory.purge",
	} {
		if _, ok := handlers[method]; !ok {
			t.Fatalf("expected handler %q to be registered", method)
		}
	}
}

// I38: end-to-end JSON-RPC lifecycle for memory put, stale version conflict, human-owned refusal, context, and purge.
func TestC9bMemoryRPCWireFlow(t *testing.T) {
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	var logs bytes.Buffer

	dataDir := filepath.Join(t.TempDir(), "plugin-data", "iteration", "files")
	a := app.New(app.Options{
		Stdin:  inR,
		Stdout: outW,
		Logger: &logs,
		Now:    func() time.Time { return time.UnixMilli(1_700_000_000_000) },
	})

	done := make(chan int, 1)
	go func() {
		p, err := gatewayplugin.NewPlugin(a.SDKOptions())
		if err != nil {
			_ = outW.Close()
			done <- 1
			return
		}
		res := p.Run()
		_ = outW.Close()
		done <- gatewayplugin.ExitCode(res)
	}()

	reader := bufio.NewReader(outR)

	// Initialize plugin.
	writeFrame(t, inW, map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "protocol.initialize",
		"params": map[string]any{
			"apiVersion":     1,
			"pluginId":       version.PluginID,
			"gatewayVersion": "4.2.0",
			"capabilities":   map[string]any{"available": []string{}},
			"dataDir":        dataDir,
		},
	})
	_ = readFrame(t, reader)
	writeFrame(t, inW, map[string]any{
		"jsonrpc": "2.0",
		"method":  "protocol.initialized",
		"params":  map[string]any{"grantedCapabilities": []string{}},
	})

	// Wait for storage ready.
	deadline := time.Now().Add(3 * time.Second)
	ready := false
	for reqID := 2; time.Now().Before(deadline); reqID++ {
		writeFrame(t, inW, map[string]any{
			"jsonrpc": "2.0",
			"id":      reqID,
			"method":  "iteration.info",
			"params":  map[string]any{},
		})
		resp := readFrame(t, reader)
		m, _ := resp["result"].(map[string]any)
		if ok, _ := m["storageReady"].(bool); ok {
			ready = true
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !ready {
		t.Fatalf("storage not ready; logs=%s", logs.String())
	}

	// Seed an iteration directly via Store().
	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store(): %v", err)
	}
	if _, err := st.CreateIteration(context.Background(), domain.Iteration{
		ID:        "iter-rpc",
		Title:     "RPC Test",
		Direction: "user direction stays intact",
	}, "ev-1", "human"); err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}

	// 1. Human creates a note via RPC.
	writeFrame(t, inW, map[string]any{
		"jsonrpc": "2.0",
		"id":      10,
		"method":  "iteration.memory.put",
		"params": map[string]any{
			"iterationId":     "iter-rpc",
			"key":             "keep-simple",
			"category":        "constraint",
			"content":         "No external dependencies",
			"actor":           "human",
			"expectedVersion": 0,
		},
	})
	putResp := readFrame(t, reader)
	if _, hasErr := putResp["error"]; hasErr {
		t.Fatalf("human put error: %+v", putResp)
	}

	// 2. Manager tries to overwrite human note -> PermissionDenied (human_owned).
	writeFrame(t, inW, map[string]any{
		"jsonrpc": "2.0",
		"id":      11,
		"method":  "iteration.memory.put",
		"params": map[string]any{
			"iterationId":     "iter-rpc",
			"key":             "keep-simple",
			"category":        "constraint",
			"content":         "agent overwrite",
			"actor":           "manager",
			"source":          map[string]any{"kind": "message", "ref": "m1"},
			"expectedVersion": 1,
		},
	})
	denyResp := readFrame(t, reader)
	errObj, ok := denyResp["error"].(map[string]any)
	if !ok {
		t.Fatalf("expected error on manager overwrite, got %+v", denyResp)
	}
	if int(errObj["code"].(float64)) != gatewayplugin.ErrCodePermissionDenied {
		t.Fatalf("error code = %v, want %d", errObj["code"], gatewayplugin.ErrCodePermissionDenied)
	}

	// 3. Stale version edit by human -> InvalidParams (version_conflict).
	writeFrame(t, inW, map[string]any{
		"jsonrpc": "2.0",
		"id":      12,
		"method":  "iteration.memory.put",
		"params": map[string]any{
			"iterationId":     "iter-rpc",
			"key":             "keep-simple",
			"category":        "constraint",
			"content":         "stale edit",
			"actor":           "human",
			"expectedVersion": 99,
		},
	})
	staleResp := readFrame(t, reader)
	staleErr, ok := staleResp["error"].(map[string]any)
	if !ok || int(staleErr["code"].(float64)) != gatewayplugin.ErrCodeInvalidParams {
		t.Fatalf("expected InvalidParams on stale edit, got %+v", staleResp)
	}

	// 4. Context query for worker returns the constraint.
	writeFrame(t, inW, map[string]any{
		"jsonrpc": "2.0",
		"id":      13,
		"method":  "iteration.memory.context",
		"params": map[string]any{
			"iterationId": "iter-rpc",
			"role":        "worker",
			"maxBytes":    2048,
		},
	})
	ctxResp := readFrame(t, reader)
	if _, hasErr := ctxResp["error"]; hasErr {
		t.Fatalf("context error: %+v", ctxResp)
	}

	// 5. Purge iteration memory as human.
	writeFrame(t, inW, map[string]any{
		"jsonrpc": "2.0",
		"id":      14,
		"method":  "iteration.memory.purge",
		"params": map[string]any{
			"iterationId": "iter-rpc",
			"actor":       "human",
		},
	})
	purgeResp := readFrame(t, reader)
	if _, hasErr := purgeResp["error"]; hasErr {
		t.Fatalf("purge error: %+v", purgeResp)
	}

	// Clean shutdown.
	writeFrame(t, inW, map[string]any{
		"jsonrpc": "2.0",
		"id":      99,
		"method":  "protocol.shutdown",
		"params":  map[string]any{},
	})
	_ = readFrame(t, reader)
	writeFrame(t, inW, map[string]any{
		"jsonrpc": "2.0",
		"method":  "protocol.exit",
		"params":  map[string]any{},
	})
	_ = inW.Close()

	if code := <-done; code != 0 {
		t.Fatalf("exit code = %d, want 0 (logs=%s)", code, logs.String())
	}
}
