package gatewayplugin

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

type testWireMsg struct {
	ID     json.RawMessage `json:"id"`
	Method string          `json:"method"`
	Result json.RawMessage `json:"result"`
}

func writeTestMsg(t *testing.T, w io.Writer, msg any) {
	t.Helper()
	b, err := json.Marshal(msg)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if _, err := io.WriteString(w, string(b)+"\n"); err != nil {
		t.Fatalf("write: %v", err)
	}
}

func readTestMsg(t *testing.T, out *frameCaptureWriter) testWireMsg {
	t.Helper()
	select {
	case line := <-out.lineCh:
		var msg testWireMsg
		if err := json.Unmarshal([]byte(line), &msg); err != nil {
			t.Fatalf("unmarshal %q: %v", line, err)
		}
		return msg
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for plugin frame")
		return testWireMsg{}
	}
}

func TestServiceEventsSharedFixture(t *testing.T) {
	fixturePath := filepath.Join("..", "..", "protocol", "gateway-plugins", "v1", "payloads", "services-events.json")
	raw, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	var fixture struct {
		AuthorizeRequest json.RawMessage `json:"authorizeRequest"`
		SnapshotRequest  json.RawMessage `json:"snapshotRequest"`
		DeliverEvent     json.RawMessage `json:"deliverEvent"`
		DeliverGap       json.RawMessage `json:"deliverGap"`
		DeliverEnded     json.RawMessage `json:"deliverEnded"`
	}
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatalf("unmarshal fixture: %v", err)
	}

	authReq, err := ParseServiceAuthorizeRequest(fixture.AuthorizeRequest)
	if err != nil {
		t.Fatalf("ParseServiceAuthorizeRequest: %v", err)
	}
	if authReq.Service != "notes.store" || authReq.Object != "note-42" || authReq.Context.Caller != "summary-plugin" {
		t.Fatalf("unexpected authorizeRequest: %+v", authReq)
	}

	snapReq, err := ParseServiceSnapshotRequest(fixture.SnapshotRequest)
	if err != nil {
		t.Fatalf("ParseServiceSnapshotRequest: %v", err)
	}
	if snapReq.Service != "notes.store" || snapReq.Object != "note-42" {
		t.Fatalf("unexpected snapshotRequest: %+v", snapReq)
	}

	delEv, err := ParseEventsDeliverRequest(fixture.DeliverEvent)
	if err != nil || len(delEv.Events) != 1 || delEv.Events[0].ID != "evt-note-42-001" {
		t.Fatalf("ParseEventsDeliverRequest(event): %+v err=%v", delEv, err)
	}
	delGap, err := ParseEventsDeliverRequest(fixture.DeliverGap)
	if err != nil || delGap.Gap == nil || delGap.Gap.Reason != "provider_restarted" {
		t.Fatalf("ParseEventsDeliverRequest(gap): %+v err=%v", delGap, err)
	}
	delEnded, err := ParseEventsDeliverRequest(fixture.DeliverEnded)
	if err != nil || delEnded.Ended == nil || delEnded.Ended.Reason != "revoked" {
		t.Fatalf("ParseEventsDeliverRequest(ended): %+v err=%v", delEnded, err)
	}
}

func TestServiceEventsProviderAndSubscriberGapRecovery(t *testing.T) {
	inR, gwIn := io.Pipe()
	gwOut := newFrameCaptureWriter()
	caps := []string{CapabilityServicesProvide, CapabilityEventsSubscribe}
	p, err := NewPlugin(Options{
		Reader:        inR,
		Writer:        gwOut,
		PluginID:      "svc-events-go",
		PluginVersion: "1.0.0",
		Capabilities:  Capabilities{Required: caps},
	})
	if err != nil {
		t.Fatalf("NewPlugin: %v", err)
	}
	if err := p.HandleServiceAuthorize("notes.store", func(_ context.Context, req ServiceAuthorizeRequest) (bool, error) {
		return req.Context.Caller == "allowed-sub" && req.Object == "note-1", nil
	}); err != nil {
		t.Fatalf("HandleServiceAuthorize: %v", err)
	}
	if err := p.HandleServiceSnapshot("notes.store", func(_ context.Context, req ServiceSnapshotRequest) (any, error) {
		if req.Context.Caller != "allowed-sub" {
			return nil, NewPermissionDeniedError(UniformAccessDeniedMessage, nil)
		}
		return map[string]any{"title": "Snap v2"}, nil
	}); err != nil {
		t.Fatalf("HandleServiceSnapshot: %v", err)
	}
	done := make(chan RunResult, 1)
	go func() { done <- p.Run() }()
	defer func() {
		_ = gwIn.Close()
		<-done
	}()

	writeTestMsg(t, gwIn, map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  MethodInitialize,
		"params": map[string]any{
			"apiVersion":     1,
			"pluginId":       "svc-events-go",
			"gatewayVersion": "4.2.0",
			"capabilities":   map[string]any{"available": caps},
		},
	})
	_ = readTestMsg(t, gwOut)
	writeTestMsg(t, gwIn, map[string]any{
		"jsonrpc": "2.0",
		"method":  MethodInitialized,
		"params":  map[string]any{"grantedCapabilities": caps},
	})

	// 1. Gateway invokes services.authorize -> allow=true for allowed-sub, false for other.
	writeTestMsg(t, gwIn, map[string]any{
		"jsonrpc": "2.0",
		"id":      "auth-1",
		"method":  MethodServicesAuthorize,
		"params": map[string]any{
			"service": "notes.store",
			"event":   "note.updated",
			"object":  "note-1",
			"context": map[string]any{
				"caller":     "allowed-sub",
				"chain":      []string{"allowed-sub"},
				"deadlineMs": 30000,
				"callToken":  "tok-1",
			},
		},
	})
	resp := readTestMsg(t, gwOut)
	var authRes struct {
		Allow bool `json:"allow"`
	}
	if err := json.Unmarshal(resp.Result, &authRes); err != nil || !authRes.Allow {
		t.Fatalf("expected allow=true, got %s err=%v", string(resp.Result), err)
	}

	// 2. Subscribe with automatic gap recovery: buffer events during snapshot, emit only newer.
	var mu sync.Mutex
	var gotEvents []string
	var gotSnapshots []string
	var gotEnded string
	snapDone := make(chan struct{}, 1)
	endedDone := make(chan struct{}, 1)

	subErrCh := make(chan error, 1)
	var sub *ServiceEventSubscription
	go func() {
		var err error
		sub, err = p.SubscribeServiceEvents(context.Background(), ServiceEventSubscribeParams{
			Service: "notes.store",
			Object:  "note-1",
			Event:   "note.updated",
		}, ServiceEventSubscriber{
			OnEvent: func(_ context.Context, ev PluginEvent) error {
				mu.Lock()
				gotEvents = append(gotEvents, ev.ID)
				mu.Unlock()
				return nil
			},
			OnSnapshot: func(_ context.Context, snap ServiceEventSnapshot) error {
				mu.Lock()
				gotSnapshots = append(gotSnapshots, snap.Cursor)
				mu.Unlock()
				snapDone <- struct{}{}
				return nil
			},
			OnEnded: func(reason string) {
				mu.Lock()
				gotEnded = reason
				mu.Unlock()
				endedDone <- struct{}{}
			},
		})
		subErrCh <- err
	}()

	subReq := readTestMsg(t, gwOut)
	if subReq.Method != MethodEventsSubscribe {
		t.Fatalf("expected events.subscribe, got %s", subReq.Method)
	}
	writeTestMsg(t, gwIn, map[string]any{
		"jsonrpc": "2.0",
		"id":      subReq.ID,
		"result":  map[string]any{"subscriptionId": "sub_42", "cursor": "g1:0"},
	})
	if err := <-subErrCh; err != nil {
		t.Fatalf("SubscribeServiceEvents: %v", err)
	}

	// Send gap notice -> SDK triggers events.snapshot.
	writeTestMsg(t, gwIn, map[string]any{
		"jsonrpc": "2.0",
		"id":      "del-gap",
		"method":  MethodEventsDeliver,
		"params": map[string]any{
			"subscriptionId": "sub_42",
			"events":         []any{},
			"gap":            map[string]any{"after": "g1:0", "reason": "provider_restarted"},
		},
	})
	// Read deliver ack and snapshot request (order may interleave).
	var snapReqID json.RawMessage
	for snapReqID == nil {
		msg := readTestMsg(t, gwOut)
		if msg.Method == MethodEventsSnapshot {
			snapReqID = msg.ID
		}
	}

	// While snapshot is in flight, deliver an older event (g1:2) and a newer event (g1:3).
	writeTestMsg(t, gwIn, map[string]any{
		"jsonrpc": "2.0",
		"id":      "del-during-snap",
		"method":  MethodEventsDeliver,
		"params": map[string]any{
			"subscriptionId": "sub_42",
			"events": []map[string]any{
				{"id": "ev-old", "source": "service:notes.store", "object": "note-1", "type": "note.updated", "at": "2026-12-28T00:00:00Z", "cursor": "g1:2", "data": map[string]any{"v": 2}},
				{"id": "ev-new", "source": "service:notes.store", "object": "note-1", "type": "note.updated", "at": "2026-12-28T00:00:01Z", "cursor": "g1:3", "data": map[string]any{"v": 3}},
			},
		},
	})
	_ = readTestMsg(t, gwOut) // ack del-during-snap

	// Now resolve snapshot at cursor g1:2 -> only ev-new (g1:3) should be delivered after snapshot!
	writeTestMsg(t, gwIn, map[string]any{
		"jsonrpc": "2.0",
		"id":      snapReqID,
		"result":  map[string]any{"data": map[string]any{"v": 2}, "cursor": "g1:2"},
	})
	select {
	case <-snapDone:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for OnSnapshot")
	}
	// Give buffer drain a moment.
	time.Sleep(50 * time.Millisecond)

	mu.Lock()
	if len(gotSnapshots) != 1 || gotSnapshots[0] != "g1:2" {
		t.Fatalf("unexpected snapshots: %v", gotSnapshots)
	}
	if len(gotEvents) != 1 || gotEvents[0] != "ev-new" {
		t.Fatalf("expected only [ev-new] after snapshot, got %v", gotEvents)
	}
	mu.Unlock()

	if sub.Cursor() != "g1:3" {
		t.Fatalf("expected cursor g1:3, got %s", sub.Cursor())
	}

	// Send ended notice.
	writeTestMsg(t, gwIn, map[string]any{
		"jsonrpc": "2.0",
		"id":      "del-end",
		"method":  MethodEventsDeliver,
		"params": map[string]any{
			"subscriptionId": "sub_42",
			"events":         []any{},
			"ended":          map[string]any{"reason": "revoked"},
		},
	})
	_ = readTestMsg(t, gwOut)
	select {
	case <-endedDone:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for OnEnded")
	}
	mu.Lock()
	if gotEnded != "revoked" {
		t.Fatalf("expected ended reason revoked, got %q", gotEnded)
	}
	mu.Unlock()
}
