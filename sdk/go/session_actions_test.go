package gatewayplugin

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestParseSessionCallRequestFixture(t *testing.T) {
	fixturePath := filepath.Join("..", "..", "protocol", "gateway-plugins", "v1", "payloads", "sessions-call.json")
	raw, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	var fixture struct {
		Capability          string `json:"capability"`
		EventSource         string `json:"eventSource"`
		SessionsCallRequest struct {
			Params json.RawMessage `json:"params"`
		} `json:"sessionsCallRequest"`
	}
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatalf("unmarshal fixture: %v", err)
	}
	if fixture.Capability != CapabilitySessionsActions {
		t.Fatalf("unexpected capability: %s", fixture.Capability)
	}
	if fixture.EventSource != EventSourceConversations {
		t.Fatalf("unexpected eventSource: %s", fixture.EventSource)
	}
	req, err := ParseSessionCallRequest(fixture.SessionsCallRequest.Params)
	if err != nil {
		t.Fatalf("ParseSessionCallRequest: %v", err)
	}
	if req.Action != "open" || req.Context.Conversation != "web:main/c962cd3f" || req.Context.Topic != "c962cd3f" || req.Context.Host != "worker-1" {
		t.Fatalf("unexpected parsed request: %+v", req)
	}
}

func waitForFrameByID(t *testing.T, out *frameCaptureWriter, wantID string, timeout time.Duration) []byte {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		for _, line := range out.snapshot() {
			var env struct {
				ID json.RawMessage `json:"id"`
			}
			if json.Unmarshal([]byte(line), &env) == nil && string(env.ID) == wantID {
				return []byte(line)
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for response id=%s (got %d frames)", wantID, len(out.snapshot()))
	return nil
}

func TestHandleSessionActionDispatchAndCancel(t *testing.T) {
	inR, inW := io.Pipe()
	out := newFrameCaptureWriter()
	cancelled := make(chan struct{}, 1)

	p, err := NewPlugin(Options{
		Reader:        inR,
		Writer:        out,
		PluginID:      "demo-plugin",
		PluginVersion: "1.0.0",
		Capabilities:  Capabilities{Required: []string{CapabilitySessionsActions}},
		Logger:        io.Discard,
	})
	if err != nil {
		t.Fatalf("NewPlugin: %v", err)
	}
	if err := p.HandleSessionAction("open", func(ctx context.Context, params json.RawMessage, session SessionActionContext) (any, error) {
		fromCtx, ok := SessionActionContextFromContext(ctx)
		if !ok || fromCtx.Conversation != session.Conversation {
			t.Errorf("missing session context in ctx")
		}
		var body map[string]any
		_ = json.Unmarshal(params, &body)
		return map[string]any{
			"url":          body["url"],
			"conversation": session.Conversation,
			"agent":        session.Agent,
		}, nil
	}); err != nil {
		t.Fatalf("HandleSessionAction(open): %v", err)
	}
	if err := p.HandleSessionAction("slow", func(ctx context.Context, _ json.RawMessage, _ SessionActionContext) (any, error) {
		<-ctx.Done()
		select {
		case cancelled <- struct{}{}:
		default:
		}
		return nil, NewRPCError(ErrCodeRequestCancelled, "cancelled", nil)
	}); err != nil {
		t.Fatalf("HandleSessionAction(slow): %v", err)
	}

	done := make(chan RunResult, 1)
	go func() {
		done <- p.Run()
	}()

	writeLine := func(v any) {
		t.Helper()
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		if _, err := inW.Write(append(b, '\n')); err != nil {
			t.Fatalf("write: %v", err)
		}
	}

	writeLine(map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  MethodInitialize,
		"params": map[string]any{
			"apiVersion":     APIVersion,
			"pluginId":       "demo-plugin",
			"gatewayVersion": "4.2.0",
			"capabilities":   map[string]any{"available": []string{CapabilitySessionsActions}},
		},
	})
	_ = waitForFrameByID(t, out, "1", 2*time.Second)
	writeLine(map[string]any{
		"jsonrpc": "2.0",
		"method":  MethodInitialized,
		"params":  map[string]any{"grantedCapabilities": []string{CapabilitySessionsActions}},
	})

	writeLine(map[string]any{
		"jsonrpc": "2.0",
		"id":      "sc-1",
		"method":  MethodSessionsCall,
		"params": map[string]any{
			"action": "open",
			"params": map[string]any{"url": "https://example.com"},
			"context": map[string]any{
				"conversation": "web:main/t1",
				"platform":     "web",
				"agent":        "agent-1",
			},
		},
	})
	resp := waitForFrameByID(t, out, `"sc-1"`, 2*time.Second)
	var envelope struct {
		Result map[string]any `json:"result"`
	}
	if err := json.Unmarshal(resp, &envelope); err != nil {
		t.Fatalf("unmarshal response: %v", err)
	}
	if envelope.Result["conversation"] != "web:main/t1" || envelope.Result["url"] != "https://example.com" {
		t.Fatalf("unexpected result: %+v", envelope.Result)
	}

	writeLine(map[string]any{
		"jsonrpc": "2.0",
		"id":      "sc-slow",
		"method":  MethodSessionsCall,
		"params": map[string]any{
			"action": "slow",
			"params": map[string]any{},
			"context": map[string]any{
				"conversation": "web:main/t1",
				"platform":     "web",
				"agent":        "agent-1",
			},
		},
	})
	time.Sleep(20 * time.Millisecond)
	writeLine(map[string]any{
		"jsonrpc": "2.0",
		"method":  MethodCancel,
		"params":  map[string]any{"id": "sc-slow"},
	})
	select {
	case <-cancelled:
	case <-time.After(2 * time.Second):
		t.Fatalf("expected cancellation to propagate to handler")
	}

	_ = inW.Close()
	<-done
}

func TestParseSessionCallBoundRequestFixture(t *testing.T) {
	fixturePath := filepath.Join("..", "..", "protocol", "gateway-plugins", "v1", "payloads", "sessions-call.json")
	raw, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	var fixture struct {
		SessionsCallBoundRequest struct {
			Params json.RawMessage `json:"params"`
		} `json:"sessionsCallBoundRequest"`
	}
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatalf("unmarshal fixture: %v", err)
	}
	req, err := ParseSessionCallRequest(fixture.SessionsCallBoundRequest.Params)
	if err != nil {
		t.Fatalf("ParseSessionCallRequest: %v", err)
	}
	if req.Action != "submit_result" || req.Context.Session != "acp-sess-101" || req.Context.Turn != 2 {
		t.Fatalf("unexpected bound request: %+v", req)
	}
	if _, err := ParseSessionCallRequest(json.RawMessage(`{"action":"x","params":{},"context":{"conversation":"c","platform":"web","agent":"a","turn":-1}}`)); err == nil {
		t.Fatalf("expected negative turn to be rejected")
	}
}

func TestSessionCallTokenRoundTrip(t *testing.T) {
	req, err := ParseSessionCallRequest(json.RawMessage(`{"action":"x","params":{},"context":{"conversation":"c","platform":"web","agent":"a","callToken":"tok-0123456789abcdef"}}`))
	if err != nil {
		t.Fatalf("ParseSessionCallRequest: %v", err)
	}
	if req.Context.CallToken != "tok-0123456789abcdef" {
		t.Fatalf("callToken not parsed: %+v", req.Context)
	}
	raw, err := json.Marshal(RequestScopeGrantParams{ScopeID: "s", SessionCallToken: req.Context.CallToken})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var wire map[string]any
	if err := json.Unmarshal(raw, &wire); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if wire["sessionCallToken"] != "tok-0123456789abcdef" {
		t.Fatalf("sessionCallToken not on the wire: %s", raw)
	}
	raw, _ = json.Marshal(RequestScopeGrantParams{ScopeID: "s"})
	if string(raw) != `{"operationId":"","scopeId":"s"}` {
		t.Fatalf("empty sessionCallToken must be omitted: %s", raw)
	}
}
