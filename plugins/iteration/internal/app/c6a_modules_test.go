package app_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/app"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/version"
)

// C6a wire test: verifies events.deliver (gateway.triggers), services.invoke (iteration.tasks.submit),
// and sessions.call (tasks.submit) end-to-end over the NDJSON stdio protocol.
func TestC6aWireScheduleAndExternalDelivery(t *testing.T) {
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	var logs bytes.Buffer

	dataDir := filepath.Join(t.TempDir(), "plugin-data", "iteration", "files")
	a := app.New(app.Options{
		Stdin:  inR,
		Stdout: outW,
		Logger: &logs,
		Now:    func() time.Time { return time.UnixMilli(1_767_000_000_000) },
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

	// Initialize without triggers.manage so plugin doesn't emit unsolicited gateway requests during unit test.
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

	// Wait until storage is ready.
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
		if m, ok := resp["result"].(map[string]any); ok {
			if okReady, _ := m["storageReady"].(bool); okReady {
				ready = true
				break
			}
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !ready {
		t.Fatalf("storage not ready: %s", logs.String())
	}

	// Seed an approved iteration directly in store.
	st, err := a.Store()
	if err != nil {
		t.Fatalf("get store: %v", err)
	}
	ctx := context.Background()
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:        "it-wire",
		Title:     "Wire Test",
		Direction: "Maintain repo health",
		Status:    domain.IterationRunning,
	}, "ev-wire-init", "human:alice"); err != nil {
		t.Fatalf("create iteration: %v", err)
	}
	pm := planreview.NewManager(st)
	if _, err := pm.SetPolicy(ctx, "it-wire", store.PlanReviewAuto, "human:alice", "ev-wire-pol"); err != nil {
		t.Fatalf("set policy: %v", err)
	}
	if _, err := pm.ProposeVersion(ctx, planreview.ProposeInput{
		IterationID: "it-wire",
		CreatedBy:   "human:alice",
		EventID:     "ev-wire-plan-1",
	}); err != nil {
		t.Fatalf("propose initial plan: %v", err)
	}

	// 1. Register schedule rule via RPC, then deliver trigger.fired via events.deliver.
	writeFrame(t, inW, map[string]any{
		"jsonrpc": "2.0",
		"id":      100,
		"method":  "iteration.schedule.upsert",
		"params": map[string]any{
			"iterationId": "it-wire",
			"id":          "wire-nightly",
			"cron":        "0 3 * * *",
			"taskTitle":   "Nightly wire task",
		},
	})
	upResp := readFrame(t, reader)
	if _, hasErr := upResp["error"]; hasErr {
		t.Fatalf("schedule.upsert error: %+v", upResp)
	}

	writeFrame(t, inW, map[string]any{
		"jsonrpc": "2.0",
		"id":      101,
		"method":  "events.deliver",
		"params": map[string]any{
			"subscriptionId": "sub-1",
			"events": []map[string]any{
				{
					"id":        "ev-trg-1",
					"source":    "gateway.triggers",
					"object":    "trg-1",
					"type":      "trigger.fired",
					"timestamp": "2026-12-29T03:00:00Z",
					"cursor":    "g1:1",
					"data": map[string]any{
						"triggerId": "trg-1",
						"key":       "iter:it-wire:sched:wire-nightly",
						"pluginId":  "iteration",
						"plannedAt": "2026-12-29T03:00:00Z",
						"firedAt":   "2026-12-29T03:00:01Z",
						"lateMs":    1000,
						"oneShot":   false,
					},
				},
			},
		},
	})
	delResp := readFrame(t, reader)
	if m, _ := delResp["result"].(map[string]any); m["processed"] != float64(1) {
		t.Fatalf("expected processed=1 from events.deliver, got %+v", delResp)
	}

	// 2. Grant external plugin + agent submitters, then test services.invoke & sessions.call.
	writeFrame(t, inW, map[string]any{
		"jsonrpc": "2.0",
		"id":      102,
		"method":  "iteration.external.grant",
		"params": map[string]any{
			"iterationId": "it-wire",
			"callerKind":  "plugin",
			"callerId":    "super-agent",
			"scopeLabel":  "super-intake",
			"humanActor":  "human:alice",
		},
	})
	if resp := readFrame(t, reader); resp["error"] != nil {
		t.Fatalf("grant plugin error: %+v", resp)
	}

	// Authorized services.invoke
	writeFrame(t, inW, map[string]any{
		"jsonrpc": "2.0",
		"id":      103,
		"method":  "services.invoke",
		"params": map[string]any{
			"service": "iteration.tasks",
			"action":  "submit",
			"params": map[string]any{
				"iterationId": "it-wire",
				"title":       "External task from super-agent",
				"dedupKey":    "sa-1",
			},
			"context": map[string]any{
				"caller":      "super-agent",
				"chain":       []string{"super-agent"},
				"deadlineMs":  10000,
				"callToken":   "tok-1",
				"operationId": "op-sa-1",
			},
		},
	})
	svcResp := readFrame(t, reader)
	if svcResp["error"] != nil {
		t.Fatalf("services.invoke failed: %+v", svcResp)
	}

	// Unauthorized sessions.call rejected with PERMISSION_DENIED (-32008).
	writeFrame(t, inW, map[string]any{
		"jsonrpc": "2.0",
		"id":      104,
		"method":  "sessions.call",
		"params": map[string]any{
			"action": "tasks.submit",
			"params": map[string]any{
				"iterationId": "it-wire",
				"title":       "Unauthorized agent task",
			},
			"context": map[string]any{
				"conversation": "conv-1",
				"platform":     "webui",
				"agent":        "untrusted-agent",
			},
		},
	})
	unauthResp := readFrame(t, reader)
	errObj, ok := unauthResp["error"].(map[string]any)
	if !ok || errObj["code"] != float64(gatewayplugin.ErrCodePermissionDenied) {
		t.Fatalf("expected PERMISSION_DENIED (-32008), got %+v", unauthResp)
	}

	// Clean shutdown.
	writeFrame(t, inW, map[string]any{"jsonrpc": "2.0", "id": 199, "method": "protocol.shutdown", "params": map[string]any{}})
	_ = readFrame(t, reader)
	writeFrame(t, inW, map[string]any{"jsonrpc": "2.0", "method": "protocol.exit", "params": map[string]any{}})
	_ = inW.Close()
	if code := <-done; code != 0 {
		t.Fatalf("exit code = %d, want 0", code)
	}
}

func TestManifestDeclaresC6aServiceAndSessionAction(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "fleetherd-gateway-plugin.json"))
	if err != nil {
		t.Fatalf("read manifest: %v", err)
	}
	var m struct {
		Contributes struct {
			SessionActions []struct {
				ID string `json:"id"`
			} `json:"sessionActions"`
		} `json:"contributes"`
		Services struct {
			Provides []struct {
				ID      string `json:"id"`
				Actions []struct {
					ID string `json:"id"`
				} `json:"actions"`
				Events []struct {
					ID string `json:"id"`
				} `json:"events"`
			} `json:"provides"`
		} `json:"services"`
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("unmarshal manifest: %v", err)
	}
	if len(m.Contributes.SessionActions) == 0 || m.Contributes.SessionActions[0].ID != "tasks.submit" {
		t.Fatalf("expected tasks.submit session action in manifest, got %+v", m.Contributes.SessionActions)
	}
	foundTasks := false
	for _, svc := range m.Services.Provides {
		if svc.ID == "iteration.tasks" {
			foundTasks = true
			break
		}
	}
	if !foundTasks {
		t.Fatalf("expected iteration.tasks service in manifest, got %+v", m.Services.Provides)
	}
}
