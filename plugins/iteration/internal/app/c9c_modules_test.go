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

func TestC9cRetrospectiveHandlersRegistered(t *testing.T) {
	a := app.New(app.Options{})
	handlers := a.SDKOptions().Handlers
	for _, method := range []string{
		"iteration.retrospective.config.get",
		"iteration.retrospective.config.set",
		"iteration.retrospective.evaluate",
		"iteration.retrospective.get",
		"iteration.retrospective.latest",
		"iteration.retrospective.list",
		"iteration.retrospective.plan.apply",
		"iteration.retrospective.reconcile",
		"iteration.retrospective.status",
		"iteration.retrospective.trigger",
	} {
		if _, ok := handlers[method]; !ok {
			t.Fatalf("expected handler %q to be registered", method)
		}
	}
}

func TestC9cRetrospectiveRPCWireFlow(t *testing.T) {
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
	resp := readFrame(t, reader)
	if resp["error"] != nil {
		t.Fatalf("initialize error: %v", resp["error"])
	}
	writeFrame(t, inW, map[string]any{
		"jsonrpc": "2.0",
		"method":  "protocol.initialized",
		"params":  map[string]any{"grantedCapabilities": []string{}},
	})
	deadline := time.Now().Add(3 * time.Second)
	ready := false
	for pollID := 100; time.Now().Before(deadline); pollID++ {
		writeFrame(t, inW, map[string]any{
			"jsonrpc": "2.0",
			"id":      pollID,
			"method":  "iteration.info",
			"params":  map[string]any{},
		})
		r := readFrame(t, reader)
		m, _ := r["result"].(map[string]any)
		if ok, _ := m["storageReady"].(bool); ok {
			ready = true
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !ready {
		t.Fatalf("storage not ready; logs=%s", logs.String())
	}

	st, err := a.Store()
	if err != nil {
		t.Fatalf("store: %v", err)
	}
	if _, err := st.CreateIteration(context.Background(), domain.Iteration{
		ID:               "iter-wire-retro",
		Title:            "Wire Retro",
		Direction:        "Keep shipping",
		Status:           domain.IterationRunning,
		MaxConcurrency:   1,
		VerificationMode: domain.VerifyAll,
	}, "evt-wire-retro", "human"); err != nil {
		t.Fatalf("create iteration: %v", err)
	}

	// Config set & get.
	writeFrame(t, inW, map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "iteration.retrospective.config.set",
		"params": map[string]any{
			"iterationId":        "iter-wire-retro",
			"enabled":            false,
			"completedThreshold": 5,
		},
	})
	resp = readFrame(t, reader)
	if resp["error"] != nil {
		t.Fatalf("config.set error: %v", resp["error"])
	}

	// Evaluate without manager -> skipped with no_manager_configured.
	writeFrame(t, inW, map[string]any{
		"jsonrpc": "2.0",
		"id":      3,
		"method":  "iteration.retrospective.evaluate",
		"params": map[string]any{
			"iterationId": "iter-wire-retro",
		},
	})
	resp = readFrame(t, reader)
	if resp["error"] != nil {
		t.Fatalf("evaluate error: %v", resp["error"])
	}
	resMap, _ := resp["result"].(map[string]any)
	if resMap["skipReason"] != "no_manager_configured" {
		t.Fatalf("expected no_manager_configured, got %+v", resMap)
	}

	// Status & list & latest.
	writeFrame(t, inW, map[string]any{
		"jsonrpc": "2.0",
		"id":      4,
		"method":  "iteration.retrospective.status",
		"params": map[string]any{
			"iterationId": "iter-wire-retro",
		},
	})
	resp = readFrame(t, reader)
	if resp["error"] != nil {
		t.Fatalf("status error: %v", resp["error"])
	}

	writeFrame(t, inW, map[string]any{
		"jsonrpc": "2.0",
		"id":      5,
		"method":  "protocol.shutdown",
		"params":  map[string]any{},
	})
	_ = readFrame(t, reader)
	_ = inW.Close()
	if code := <-done; code != 0 {
		t.Fatalf("expected exit 0, got %d (logs: %s)", code, logs.String())
	}
}
