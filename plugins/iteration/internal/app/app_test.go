package app_test

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/app"
	"github.com/noir017/fleetherd/plugins/iteration/internal/version"
)

func readFrame(t *testing.T, r *bufio.Reader) map[string]any {
	t.Helper()
	line, err := r.ReadBytes('\n')
	if err != nil {
		t.Fatalf("read frame: %v", err)
	}
	var msg map[string]any
	if err := json.Unmarshal(line, &msg); err != nil {
		t.Fatalf("unmarshal frame %q: %v", string(line), err)
	}
	return msg
}

func writeFrame(t *testing.T, w io.Writer, msg map[string]any) {
	t.Helper()
	b, err := json.Marshal(msg)
	if err != nil {
		t.Fatal(err)
	}
	b = append(b, '\n')
	if _, err := w.Write(b); err != nil {
		t.Fatalf("write frame: %v", err)
	}
}

// I01: end-to-end stdio wire protocol handshake, isolated storage init, info query, clean shutdown & exit 0.
func TestWireLifecycleWithIsolatedStorage(t *testing.T) {
	t.Run("at once", func(t *testing.T) { wireLifecycle(t, false) })
	t.Run("the database cannot be opened at first", func(t *testing.T) { wireLifecycle(t, true) })
}

func wireLifecycle(t *testing.T, inTheWay bool) {
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	var logs bytes.Buffer

	dataDir := filepath.Join(t.TempDir(), "plugin-data", "iteration", "files")
	if inTheWay {
		if err := os.MkdirAll(filepath.Dir(dataDir), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(dataDir, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		time.AfterFunc(300*time.Millisecond, func() { _ = os.Remove(dataDir) })
	}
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

	// 1. protocol.initialize with isolated dataDir.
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
	initResp := readFrame(t, reader)
	resObj, ok := initResp["result"].(map[string]any)
	if !ok || resObj["pluginId"] != version.PluginID || resObj["pluginVersion"] != version.PluginVersion {
		t.Fatalf("unexpected initialize result: %+v", initResp)
	}

	// 2. protocol.initialized notification.
	writeFrame(t, inW, map[string]any{
		"jsonrpc": "2.0",
		"method":  "protocol.initialized",
		"params":  map[string]any{"grantedCapabilities": []string{}},
	})

	// Poll iteration.info briefly until OnInitialized goroutine finishes opening SQLite.
	var infoResult map[string]any
	deadline := time.Now().Add(3 * time.Second)
	for reqID := 2; time.Now().Before(deadline); reqID++ {
		writeFrame(t, inW, map[string]any{
			"jsonrpc": "2.0",
			"id":      reqID,
			"method":  "iteration.info",
			"params":  map[string]any{},
		})
		resp := readFrame(t, reader)
		m, _ := resp["result"].(map[string]any)
		if ready, _ := m["storageReady"].(bool); ready {
			infoResult = m
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if infoResult == nil {
		t.Fatalf("storage did not become ready; logs=%s", logs.String())
	}
	if schemaVer, ok := infoResult["schemaVersion"].(float64); !ok || schemaVer < 2 {
		t.Fatalf("schemaVersion = %v, want >= 2", infoResult["schemaVersion"])
	}

	// 3. protocol.shutdown + protocol.exit -> exit code 0.
	writeFrame(t, inW, map[string]any{
		"jsonrpc": "2.0",
		"id":      99,
		"method":  "protocol.shutdown",
		"params":  map[string]any{},
	})
	shutResp := readFrame(t, reader)
	if _, hasErr := shutResp["error"]; hasErr {
		t.Fatalf("shutdown returned error: %+v", shutResp)
	}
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

// I01 rejection: duplicate handler registration fails fast.
func TestRegistryRejectsDuplicateHandler(t *testing.T) {
	defer func() {
		if r := recover(); r == nil {
			t.Fatal("expected panic on duplicate handler registration")
		}
	}()
	reg := app.NewRegistry()
	reg.Register("iteration.test", nil)
	reg.Register("iteration.test", nil)
}
