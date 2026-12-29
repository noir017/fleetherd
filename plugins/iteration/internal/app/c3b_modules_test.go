package app_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"path/filepath"
	"sync"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/app"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/version"
)

// TestC3bWireExecutionLifecycle exercises iteration.execution.* + sessions.call (worker.submit_result) +
// events.deliver (gateway.topics) end-to-end over the stdio JSON-RPC wire protocol.
func TestC3bWireExecutionLifecycle(t *testing.T) {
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

	var writeMu sync.Mutex
	sendMsg := func(msg map[string]any) {
		writeMu.Lock()
		defer writeMu.Unlock()
		writeFrame(t, inW, msg)
	}

	// Track gateway-bound RPC calls made by the plugin.
	var (
		gwMu          sync.Mutex
		subscribedSrc string
		openCalls     []map[string]any
		sendCalls     []map[string]any
		updateCalls   []map[string]any
		subscribedCh  = make(chan struct{}, 1)
		reminderCh    = make(chan struct{}, 4)
		updateCh      = make(chan struct{}, 4)
	)

	// Dispatch incoming plugin stdout frames: plugin responses go to pending map,
	// plugin-initiated requests (events.subscribe, topics.*) are answered by the mock gateway.
	var pendingMu sync.Mutex
	pending := make(map[int]chan map[string]any)

	go func() {
		reader := bufio.NewReader(outR)
		for {
			line, err := reader.ReadBytes('\n')
			if err != nil {
				return
			}
			var msg map[string]any
			if err := json.Unmarshal(line, &msg); err != nil {
				continue
			}
			if method, hasMethod := msg["method"].(string); hasMethod {
				id := msg["id"]
				params, _ := msg["params"].(map[string]any)
				var result any
				switch method {
				case gatewayplugin.MethodEventsSubscribe:
					src, _ := params["source"].(string)
					gwMu.Lock()
					if src == gatewayplugin.EventSourceGatewayTopics {
						subscribedSrc = src
					}
					gwMu.Unlock()
					if src == gatewayplugin.EventSourceGatewayTopics {
						select {
						case subscribedCh <- struct{}{}:
						default:
						}
					}
					result = map[string]any{"subscriptionId": "sub-1", "cursor": "1"}
				case gatewayplugin.MethodTopicsOpen:
					gwMu.Lock()
					openCalls = append(openCalls, params)
					gwMu.Unlock()
					result = map[string]any{
						"topic": map[string]any{
							"topicId":       "web:main/topic-1",
							"key":           params["key"],
							"platform":      "web",
							"channel":       "main",
							"thread":        "web:main/topic-1",
							"agentId":       params["agentId"],
							"host":          params["host"],
							"cwd":           params["cwd"],
							"controlStatus": "active",
							"tools":         []string{"submit_result"},
						},
						"turn": map[string]any{
							"turnId":  "turn-1",
							"topicId": "web:main/topic-1",
							"status":  "running",
						},
						"created": true,
					}
				case gatewayplugin.MethodTopicsGet:
					gwMu.Lock()
					status := map[bool]string{false: "done", true: "running"}[len(sendCalls) > 0]
					gwMu.Unlock()
					result = map[string]any{
						"topic":      map[string]any{"topicId": "web:main/topic-1", "controlStatus": "active"},
						"latestTurn": map[string]any{"turnId": "turn-1", "topicId": "web:main/topic-1", "status": status},
					}
				case gatewayplugin.MethodTopicsSend:
					gwMu.Lock()
					sendCalls = append(sendCalls, params)
					n := len(sendCalls)
					gwMu.Unlock()
					select {
					case reminderCh <- struct{}{}:
					default:
					}
					result = map[string]any{
						"topicId": "web:main/topic-1",
						"turnId":  "turn-rem-" + string(rune('0'+n)),
						"status":  "running",
						"deduplicated": false,
					}
				case gatewayplugin.MethodTopicsSetTools:
					gwMu.Lock()
					updateCalls = append(updateCalls, params)
					gwMu.Unlock()
					select {
					case updateCh <- struct{}{}:
					default:
					}
					result = map[string]any{
						"topic": map[string]any{
							"topicId":       "web:main/topic-1",
							"conversation":  "web:main/topic-1",
							"controlStatus": "plugin",
							"lifecycle":     "open",
							"tools":         []string{},
						},
					}
				case gatewayplugin.MethodTopicsList:
					result = map[string]any{"topics": []any{}}
				default:
					result = map[string]any{}
				}
				if id != nil {
					sendMsg(map[string]any{
						"jsonrpc": "2.0",
						"id":      id,
						"result":  result,
					})
				}
				continue
			}

			if idFloat, ok := msg["id"].(float64); ok {
				pendingMu.Lock()
				ch := pending[int(idFloat)]
				delete(pending, int(idFloat))
				pendingMu.Unlock()
				if ch != nil {
					ch <- msg
				}
			}
		}
	}()

	nextID := 0
	callPlugin := func(method string, params any) map[string]any {
		t.Helper()
		nextID++
		id := nextID
		ch := make(chan map[string]any, 1)
		pendingMu.Lock()
		pending[id] = ch
		pendingMu.Unlock()
		sendMsg(map[string]any{
			"jsonrpc": "2.0",
			"id":      id,
			"method":  method,
			"params":  params,
		})
		select {
		case resp := <-ch:
			return resp
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for %s response (logs=%s)", method, logs.String())
			return nil
		}
	}

	granted := []string{
		gatewayplugin.CapabilityTopicsManage,
		gatewayplugin.CapabilityGrantsScope,
		gatewayplugin.CapabilitySessionsActions,
		gatewayplugin.CapabilityEventsSubscribe,
	}

	// 1. Handshake
	initResp := callPlugin("protocol.initialize", map[string]any{
		"apiVersion":     1,
		"pluginId":       version.PluginID,
		"gatewayVersion": "4.2.0",
		"capabilities":   map[string]any{"available": granted},
		"dataDir":        dataDir,
	})
	if initResp["error"] != nil {
		t.Fatalf("initialize error: %+v", initResp["error"])
	}
	sendMsg(map[string]any{
		"jsonrpc": "2.0",
		"method":  "protocol.initialized",
		"params":  map[string]any{"grantedCapabilities": granted},
	})

	// Wait for plugin to subscribe to gateway.topics
	select {
	case <-subscribedCh:
	case <-time.After(3 * time.Second):
		t.Fatalf("plugin did not subscribe to gateway.topics (logs=%s)", logs.String())
	}
	gwMu.Lock()
	if subscribedSrc != gatewayplugin.EventSourceGatewayTopics {
		t.Fatalf("subscribed source = %q, want %q", subscribedSrc, gatewayplugin.EventSourceGatewayTopics)
	}
	gwMu.Unlock()

	// 2. Seed iteration + task directly in store
	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store not ready: %v", err)
	}
	ctx := context.Background()
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:        "iter-wire-1",
		Title:     "Wire Test",
		Direction: "Wire test goal",
		Status:    domain.IterationRunning,
	}, "ev-it-1", "human"); err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}
	if _, err := st.SaveDispatchConfig(ctx, store.DispatchConfig{IterationID: "iter-wire-1", GrantID: "grant-1", ScopeID: "scope-1"}); err != nil {
		t.Fatalf("SaveDispatchConfig: %v", err)
	}
	if _, _, err := st.CreateTask(ctx, domain.Task{
		ID:                 "T1",
		IterationID:        "iter-wire-1",
		Title:              "Implement widget",
		Description:        "Build widget cleanly",
		AcceptanceCriteria: "Tests pass",
		Source:             domain.SourceManual,
	}, "ev-t1", "human"); err != nil {
		t.Fatalf("CreateTask: %v", err)
	}

	// 3. Start attempt over JSON-RPC
	startResp := callPlugin("iteration.execution.start", map[string]any{
		"iterationId": "iter-wire-1",
		"taskId":      "T1",
		"agentId":     "worker-a",
		"host":        "local",
		"cwd":         "/repo",
		"grantId":     "grant-1",
		"scopeId":     "scope-1",
		"purpose":     "work",
	})
	if startResp["error"] != nil {
		t.Fatalf("iteration.execution.start error: %+v", startResp["error"])
	}
	gwMu.Lock()
	if len(openCalls) != 1 || len(sendCalls) != 0 {
		t.Fatalf("expected 1 open (with prompt) and 0 send calls, got open=%d send=%d", len(openCalls), len(sendCalls))
	}
	if prompt, _ := openCalls[0]["prompt"].(string); prompt == "" {
		t.Fatalf("expected non-empty prompt in topics.open")
	}
	gwMu.Unlock()

	// 4. Deliver topic.turn.ended without receipt → triggers reminder send
	deliverResp := callPlugin(gatewayplugin.MethodEventsDeliver, map[string]any{
		"subscriptionId": "sub-1",
		"events": []map[string]any{
			{
				"id":     "ev-turn-1",
				"source": gatewayplugin.EventSourceGatewayTopics,
				"object": "web:main/topic-1",
				"type":   "topic.turn.ended",
				"at":     "2026-12-28T00:00:00Z",
				"cursor": "2",
				"data": map[string]any{
					"topicId": "web:main/topic-1",
					"turnId":  "turn-1",
					"status":  "done",
				},
			},
		},
	})
	if deliverResp["error"] != nil {
		t.Fatalf("events.deliver error: %+v", deliverResp["error"])
	}
	select {
	case <-reminderCh:
	case <-time.After(3 * time.Second):
		t.Fatalf("expected missing-receipt reminder to be sent")
	}

	// 5. Submit result via sessions.call (twice to verify idempotent dedup)
	submitReq := map[string]any{
		"action": execution.SubmitResultActionID,
		"params": map[string]any{
			"status":  "succeeded",
			"summary": "Widget built and tested",
		},
		"context": map[string]any{
			"conversation": "web:main/topic-1",
			"platform":     "web",
			"topic":        "web:main/topic-1",
			"agent":        "worker-a",
			"session":      "sess-1",
			"turn":         2,
		},
	}
	sub1 := callPlugin(gatewayplugin.MethodSessionsCall, submitReq)
	if sub1["error"] != nil {
		t.Fatalf("first submit_result error: %+v", sub1["error"])
	}
	sub1Res := sub1["result"].(map[string]any)
	if sub1Res["accepted"] != true || sub1Res["deduplicated"] != false {
		t.Fatalf("unexpected first submit result: %+v", sub1Res)
	}

	sub2 := callPlugin(gatewayplugin.MethodSessionsCall, submitReq)
	if sub2["error"] != nil {
		t.Fatalf("second submit_result error: %+v", sub2["error"])
	}
	sub2Res := sub2["result"].(map[string]any)
	if sub2Res["accepted"] != true || sub2Res["deduplicated"] != true {
		t.Fatalf("expected deduplicated=true on second submit, got: %+v", sub2Res)
	}

	// Verify tool revocation via topics.update
	select {
	case <-updateCh:
	case <-time.After(2 * time.Second):
		t.Fatalf("expected topics.update to revoke bound tools after receipt")
	}

	// 6. Query execution.get and execution.list
	getResp := callPlugin("iteration.execution.get", map[string]any{"topicId": "web:main/topic-1"})
	if getResp["error"] != nil {
		t.Fatalf("execution.get error: %+v", getResp["error"])
	}
	sessObj := getResp["result"].(map[string]any)
	if sessObj["state"] != "succeeded" {
		t.Fatalf("session state = %v, want succeeded", sessObj["state"])
	}
	if rc, _ := sessObj["reminderCount"].(float64); int(rc) != 1 {
		t.Fatalf("reminderCount = %v, want 1", sessObj["reminderCount"])
	}

	listResp := callPlugin("iteration.execution.list", map[string]any{"iterationId": "iter-wire-1"})
	if listResp["error"] != nil {
		t.Fatalf("execution.list error: %+v", listResp["error"])
	}
	sessions := listResp["result"].(map[string]any)["sessions"].([]any)
	if len(sessions) != 1 {
		t.Fatalf("list sessions len = %d, want 1", len(sessions))
	}

	// 7. Reconcile should find 0 active sessions
	recResp := callPlugin("iteration.execution.reconcile", map[string]any{})
	if recResp["error"] != nil {
		t.Fatalf("execution.reconcile error: %+v", recResp["error"])
	}
	if checked, _ := recResp["result"].(map[string]any)["checked"].(float64); int(checked) != 0 {
		t.Fatalf("reconcile checked = %v, want 0", checked)
	}

	// 8. Clean shutdown
	shutResp := callPlugin("protocol.shutdown", map[string]any{"reason": "test_done"})
	if shutResp["error"] != nil {
		t.Fatalf("shutdown error: %+v", shutResp["error"])
	}
	_ = inW.Close()
	select {
	case code := <-done:
		if code != 0 {
			t.Fatalf("exit code = %d, want 0 (logs=%s)", code, logs.String())
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("plugin did not exit cleanly")
	}
}
