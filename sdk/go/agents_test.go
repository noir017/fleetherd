package gatewayplugin

import (
	"context"
	"encoding/json"
	"io"
	"testing"
	"time"
)

func TestAgentsHealthRPCAndJSONShape(t *testing.T) {
	inR, inW := io.Pipe()
	defer inW.Close()
	out := &syncFrameBuffer{}
	doneInit := make(chan struct{})

	var gotAll GetAgentsHealthResult
	var gotFiltered GetAgentsHealthResult
	var gotErr error

	p, err := NewPlugin(Options{
		Reader:        inR,
		Writer:        out,
		PluginID:      "health-probe",
		PluginVersion: "1.0.0",
		Capabilities:  Capabilities{Required: []string{CapabilityAgentsHealth}},
		OnInitialized: func(ctx context.Context, plug *Plugin) {
			defer close(doneInit)
			gotAll, gotErr = plug.GetAgentsHealth(ctx, GetAgentsHealthParams{})
			if gotErr != nil {
				return
			}
			gotFiltered, gotErr = plug.GetAgentsHealth(ctx, GetAgentsHealthParams{
				AgentIDs: []string{"worker-a"},
			})
		},
	})
	if err != nil {
		t.Fatalf("NewPlugin: %v", err)
	}
	runDone := make(chan RunResult, 1)
	go func() { runDone <- p.Run() }()

	writeLine := func(v any) {
		b, _ := json.Marshal(v)
		_, _ = inW.Write(append(b, '\n'))
	}
	seen := 0
	nextFrame := func() []byte {
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			frames := out.snapshot()
			if len(frames) > seen {
				f := []byte(frames[seen])
				seen++
				return f
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatalf("timed out waiting for frame %d", seen)
		return nil
	}

	writeLine(map[string]any{
		"jsonrpc": "2.0",
		"id":      "init-1",
		"method":  MethodInitialize,
		"params": map[string]any{
			"apiVersion":     APIVersion,
			"gatewayVersion": "4.2.0",
			"pluginId":       "health-probe",
			"capabilities":   map[string]any{"available": []string{CapabilityAgentsHealth}},
		},
	})
	_ = nextFrame()
	writeLine(map[string]any{
		"jsonrpc": "2.0",
		"method":  MethodInitialized,
		"params":  map[string]any{},
	})

	// 1. First request: agents.health {}
	req1Frame := nextFrame()
	var req1 struct {
		ID     any            `json:"id"`
		Method string         `json:"method"`
		Params map[string]any `json:"params"`
	}
	if err := json.Unmarshal(req1Frame, &req1); err != nil {
		t.Fatalf("unmarshal req1: %v", err)
	}
	if req1.Method != MethodAgentsHealth {
		t.Fatalf("req1.Method = %q, want %q", req1.Method, MethodAgentsHealth)
	}
	writeLine(map[string]any{
		"jsonrpc": "2.0",
		"id":      req1.ID,
		"result": map[string]any{
			"agents": []map[string]any{
				{
					"agentId":            "worker-a",
					"hostStatus":         "online",
					"hostOnline":         true,
					"availability":       "unavailable",
					"available":          false,
					"unavailableReasons": []string{"quota_exhausted"},
					"coolingDown":        false,
					"quotaStatus":        "known",
					"quota": []map[string]any{
						{"id": "claude-5h", "remaining": 0, "resetsAt": 1700003600000},
					},
				},
				{
					"agentId":     "worker-b",
					"hostStatus":  "unknown",
					"availability": "unknown",
					"coolingDown": false,
					"quotaStatus": "unknown",
				},
			},
		},
	})

	// 2. Second request: agents.health { agentIds: ["worker-a"] }
	req2Frame := nextFrame()
	var req2 struct {
		ID     any                 `json:"id"`
		Method string              `json:"method"`
		Params map[string][]string `json:"params"`
	}
	if err := json.Unmarshal(req2Frame, &req2); err != nil {
		t.Fatalf("unmarshal req2: %v", err)
	}
	if len(req2.Params["agentIds"]) != 1 || req2.Params["agentIds"][0] != "worker-a" {
		t.Fatalf("req2.Params = %#v", req2.Params)
	}
	writeLine(map[string]any{
		"jsonrpc": "2.0",
		"id":      req2.ID,
		"result": map[string]any{
			"agents": []map[string]any{
				{
					"agentId":      "worker-a",
					"hostStatus":   "online",
					"hostOnline":   true,
					"availability": "available",
					"available":    true,
					"coolingDown":  false,
					"quotaStatus":  "unknown",
				},
			},
		},
	})

	<-doneInit
	_ = inW.Close()
	<-runDone

	if gotErr != nil {
		t.Fatalf("GetAgentsHealth err: %v", gotErr)
	}
	if len(gotAll.Agents) != 2 {
		t.Fatalf("len(gotAll.Agents) = %d, want 2", len(gotAll.Agents))
	}
	a := gotAll.Agents[0]
	if a.Available == nil || *a.Available {
		t.Fatalf("worker-a Available = %v, want false", a.Available)
	}
	if len(a.Quota) != 1 || a.Quota[0].Remaining != 0 || a.Quota[0].ResetsAt == nil {
		t.Fatalf("worker-a Quota = %#v", a.Quota)
	}
	b := gotAll.Agents[1]
	if b.HostOnline != nil || b.Available != nil || b.QuotaStatus != AgentQuotaStatusUnknown || len(b.Quota) != 0 {
		t.Fatalf("worker-b unknown fields leaked: %#v", b)
	}
	if len(gotFiltered.Agents) != 1 || gotFiltered.Agents[0].AgentID != "worker-a" {
		t.Fatalf("gotFiltered = %#v", gotFiltered)
	}
}

func TestTopicTurnRecordUsageDecode(t *testing.T) {
	raw := `{"turnId":"t-1","topicId":"web:main/1","agentId":"cc","source":"plugin","status":"done","startedAt":100,"endedAt":200,"usage":{"tokens":{"total":150,"input":80,"cacheRead":20,"cacheWrite":10,"output":40},"tokensShort":true,"sessionCost":{"amount":0.01,"currency":"USD"},"subagents":1}}`
	var rec TopicTurnRecord
	if err := json.Unmarshal([]byte(raw), &rec); err != nil {
		t.Fatalf("unmarshal TopicTurnRecord: %v", err)
	}
	if rec.Usage == nil || rec.Usage.Tokens == nil || rec.Usage.Tokens.Total != 150 || !rec.Usage.TokensShort {
		t.Fatalf("unexpected usage: %#v", rec.Usage)
	}
	if rec.Usage.SessionCost == nil || rec.Usage.SessionCost.Currency != "USD" || rec.Usage.Subagents != 1 {
		t.Fatalf("unexpected cost/subagents: %#v", rec.Usage)
	}
}
