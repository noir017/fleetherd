// Collaborative Go gateway plugin example (collab-go).
// Build: CGO_ENABLED=0 go build -o bin/collab-go .
// Run: copy this directory anywhere outside agent/files roots, register it under
// config.yaml `plugins:` with `enabled: true` alongside collab-typescript, then reload.
// See docs/gateway-plugins.md for full instructions.
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strconv"
	"sync"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
)

const (
	pluginID      = "collab-go"
	pluginVersion = "0.1.0"
	ownService    = "collab.go"
	peerService   = "collab.typescript"
	boardObject   = "board"
	eventAdded    = "entry.added"
	kvStateKey    = "board.state"
)

type boardEntry struct {
	Seq         int    `json:"seq"`
	Note        string `json:"note"`
	Caller      string `json:"caller"`
	OperationID string `json:"operationId,omitempty"`
}

type boardState struct {
	Count   int          `json:"count"`
	Entries []boardEntry `json:"entries"`
}

type receivedEvent struct {
	ID     string          `json:"id"`
	Type   string          `json:"type"`
	Object string          `json:"object"`
	Data   json.RawMessage `json:"data"`
}

type collabApp struct {
	plugin *gatewayplugin.Plugin

	kvMu sync.Mutex

	mu                sync.Mutex
	peerAccess        string
	catalogSubID      string
	peerSubID         string
	peerStatusHistory []string
	peerEvents        []receivedEvent
	seenEventIDs      map[string]struct{}
	peerSnapshots     []json.RawMessage
}

func newCollabApp(p *gatewayplugin.Plugin) *collabApp {
	return &collabApp{
		plugin:       p,
		peerAccess:   "write",
		seenEventIDs: make(map[string]struct{}),
	}
}

func (a *collabApp) applyConfig(raw json.RawMessage) error {
	if len(raw) == 0 {
		return nil
	}
	var values map[string]any
	if err := json.Unmarshal(raw, &values); err != nil {
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid config object", nil)
	}
	if v, ok := values["peer.access"]; ok {
		s, ok := v.(string)
		if !ok || (s != "read" && s != "write") {
			return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "peer.access must be read or write", nil)
		}
		a.mu.Lock()
		a.peerAccess = s
		a.mu.Unlock()
	}
	return nil
}

func (a *collabApp) getPeerAccess() string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.peerAccess
}

func (a *collabApp) loadBoard(ctx context.Context) (boardState, error) {
	raw, err := a.plugin.Call(ctx, "storage.get", map[string]any{"key": kvStateKey})
	if err != nil {
		return boardState{}, err
	}
	var resp struct {
		Found bool            `json:"found"`
		Value json.RawMessage `json:"value"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return boardState{}, err
	}
	if !resp.Found || len(resp.Value) == 0 {
		return boardState{Count: 0, Entries: []boardEntry{}}, nil
	}
	var st boardState
	if err := json.Unmarshal(resp.Value, &st); err != nil {
		return boardState{}, err
	}
	if st.Entries == nil {
		st.Entries = []boardEntry{}
	}
	return st, nil
}

func (a *collabApp) saveBoard(ctx context.Context, st boardState) error {
	_, err := a.plugin.Call(ctx, "storage.set", map[string]any{
		"key":   kvStateKey,
		"value": st,
	})
	return err
}

func (a *collabApp) handleList(ctx context.Context, _ json.RawMessage, callCtx gatewayplugin.ServiceCallContext) (any, error) {
	a.kvMu.Lock()
	st, err := a.loadBoard(ctx)
	a.kvMu.Unlock()
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"provider":   pluginID,
		"caller":     callCtx.Caller,
		"chain":      callCtx.Chain,
		"peerAccess": a.getPeerAccess(),
		"count":      st.Count,
		"entries":    st.Entries,
	}, nil
}

func (a *collabApp) handleAppend(ctx context.Context, raw json.RawMessage, callCtx gatewayplugin.ServiceCallContext) (any, error) {
	if a.getPeerAccess() != "write" {
		data, _ := json.Marshal(map[string]any{"access": "read", "caller": callCtx.Caller})
		return nil, gatewayplugin.NewPermissionDeniedError("peer access is read-only", data)
	}
	var req struct {
		Note             string `json:"note"`
		DelayMs          int    `json:"delayMs"`
		CrashBeforeWrite bool   `json:"crashBeforeWrite"`
		CrashAfterWrite  bool   `json:"crashAfterWrite"`
	}
	_ = json.Unmarshal(raw, &req)
	if req.CrashBeforeWrite {
		_, _ = fmt.Fprintln(os.Stderr, "[collab-go] simulating crash before write")
		os.Exit(9)
	}

	a.kvMu.Lock()
	st, err := a.loadBoard(ctx)
	if err != nil {
		a.kvMu.Unlock()
		return nil, err
	}
	st.Count++
	entry := boardEntry{
		Seq:         st.Count,
		Note:        req.Note,
		Caller:      callCtx.Caller,
		OperationID: callCtx.OperationID,
	}
	st.Entries = append(st.Entries, entry)
	if err := a.saveBoard(ctx, st); err != nil {
		a.kvMu.Unlock()
		return nil, err
	}
	a.kvMu.Unlock()

	if req.CrashAfterWrite {
		_, _ = fmt.Fprintln(os.Stderr, "[collab-go] simulating crash after write")
		os.Exit(9)
	}

	eventID := fmt.Sprintf("go-entry-%d", entry.Seq)
	if _, pubErr := a.plugin.PublishServiceEvent(ctx, gatewayplugin.ServicePublishParams{
		Service: ownService,
		Event:   eventAdded,
		Object:  boardObject,
		ID:      eventID,
		Data:    entry,
	}); pubErr != nil {
		_, _ = fmt.Fprintf(os.Stderr, "[collab-go] publish event failed: %v\n", pubErr)
	}

	if req.DelayMs > 0 {
		select {
		case <-time.After(time.Duration(req.DelayMs) * time.Millisecond):
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}

	return map[string]any{
		"provider":    pluginID,
		"caller":      callCtx.Caller,
		"chain":       callCtx.Chain,
		"operationId": callCtx.OperationID,
		"count":       st.Count,
		"entry":       entry,
	}, nil
}

func (a *collabApp) ensurePeerSubscribed(ctx context.Context) (string, error) {
	a.mu.Lock()
	existing := a.peerSubID
	a.mu.Unlock()
	if existing != "" {
		return existing, nil
	}
	raw, err := a.plugin.Call(ctx, gatewayplugin.MethodEventsSubscribe, map[string]any{
		"source": gatewayplugin.ServiceEventSource(peerService),
		"object": boardObject,
		"event":  eventAdded,
	})
	if err != nil {
		return "", err
	}
	var res struct {
		SubscriptionID string `json:"subscriptionId"`
	}
	if err := json.Unmarshal(raw, &res); err != nil {
		return "", err
	}
	a.mu.Lock()
	a.peerSubID = res.SubscriptionID
	a.mu.Unlock()
	return res.SubscriptionID, nil
}

func (a *collabApp) handleEventsDeliver(ctx context.Context, raw json.RawMessage) (any, error) {
	req, err := gatewayplugin.ParseEventsDeliverRequest(raw)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	}
	a.mu.Lock()
	catID := a.catalogSubID
	peerID := a.peerSubID
	a.mu.Unlock()

	if req.SubscriptionID == catID {
		for _, ev := range req.Events {
			if ev.Object != peerService {
				continue
			}
			var data struct {
				Status string `json:"status"`
			}
			if json.Unmarshal(ev.Data, &data) == nil && data.Status != "" {
				a.mu.Lock()
				a.peerStatusHistory = append(a.peerStatusHistory, data.Status)
				a.mu.Unlock()
				_, _ = fmt.Fprintf(os.Stderr, "[collab-go] peer %s status: %s\n", peerService, data.Status)
				if data.Status == string(gatewayplugin.ServiceStatusAvailable) {
					go func() {
						_, _ = a.ensurePeerSubscribed(context.Background())
					}()
				}
			}
		}
		return map[string]any{}, nil
	}

	if req.SubscriptionID == peerID {
		if req.Ended != nil {
			a.mu.Lock()
			if a.peerSubID == req.SubscriptionID {
				a.peerSubID = ""
			}
			a.mu.Unlock()
			_, _ = fmt.Fprintf(os.Stderr, "[collab-go] peer subscription ended: %s\n", req.Ended.Reason)
			return map[string]any{}, nil
		}
		if req.Gap != nil {
			go func() {
				snapRaw, snapErr := a.plugin.Call(context.Background(), gatewayplugin.MethodEventsSnapshot, map[string]any{
					"source": gatewayplugin.ServiceEventSource(peerService),
					"object": boardObject,
				})
				if snapErr == nil {
					a.mu.Lock()
					a.peerSnapshots = append(a.peerSnapshots, snapRaw)
					a.mu.Unlock()
				}
			}()
		}
		a.mu.Lock()
		for _, ev := range req.Events {
			if _, seen := a.seenEventIDs[ev.ID]; seen {
				continue
			}
			a.seenEventIDs[ev.ID] = struct{}{}
			a.peerEvents = append(a.peerEvents, receivedEvent{
				ID:     ev.ID,
				Type:   ev.Type,
				Object: ev.Object,
				Data:   ev.Data,
			})
		}
		a.mu.Unlock()
	}
	return map[string]any{}, nil
}

func (a *collabApp) registerHandlers() error {
	p := a.plugin
	if err := p.Handle("settings.changed", func(_ context.Context, raw json.RawMessage) (any, error) {
		var payload struct {
			Revision int             `json:"revision"`
			Values   json.RawMessage `json:"values"`
		}
		if err := json.Unmarshal(raw, &payload); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid settings.changed", nil)
		}
		if err := a.applyConfig(payload.Values); err != nil {
			return nil, err
		}
		_, _ = fmt.Fprintf(os.Stderr, "[collab-go] settings.changed: peer.access=%s revision=%d\n", a.getPeerAccess(), payload.Revision)
		return map[string]any{}, nil
	}); err != nil {
		return err
	}
	if err := p.HandleServiceAction(ownService, "list", a.handleList); err != nil {
		return err
	}
	if err := p.HandleServiceAction(ownService, "append", a.handleAppend); err != nil {
		return err
	}
	if err := p.HandleServiceAuthorize(ownService, func(_ context.Context, req gatewayplugin.ServiceAuthorizeRequest) (bool, error) {
		return req.Object == boardObject, nil
	}); err != nil {
		return err
	}
	if err := p.HandleServiceSnapshot(ownService, func(ctx context.Context, req gatewayplugin.ServiceSnapshotRequest) (any, error) {
		if req.Object != boardObject {
			return nil, gatewayplugin.NewPermissionDeniedError(gatewayplugin.UniformAccessDeniedMessage, nil)
		}
		a.kvMu.Lock()
		st, err := a.loadBoard(ctx)
		a.kvMu.Unlock()
		if err != nil {
			return nil, err
		}
		return map[string]any{
			"provider": pluginID,
			"object":   boardObject,
			"count":    st.Count,
			"entries":  st.Entries,
		}, nil
	}); err != nil {
		return err
	}
	if err := p.Handle(gatewayplugin.MethodEventsDeliver, a.handleEventsDeliver); err != nil {
		return err
	}
	if err := a.registerHelperRPCs(); err != nil {
		return err
	}
	return nil
}

func (a *collabApp) registerHelperRPCs() error {
	p := a.plugin
	if err := p.Handle("collab.discover", func(ctx context.Context, _ json.RawMessage) (any, error) {
		return p.ListServices(ctx, gatewayplugin.ServicesListParams{})
	}); err != nil {
		return err
	}
	if err := p.Handle("collab.read-peer", func(ctx context.Context, _ json.RawMessage) (any, error) {
		raw, err := p.CallService(ctx, gatewayplugin.ServiceCallParams{Service: peerService, Action: "list"})
		if err != nil {
			return nil, err
		}
		var out any
		_ = json.Unmarshal(raw, &out)
		return out, nil
	}); err != nil {
		return err
	}
	if err := p.Handle("collab.write-peer", func(ctx context.Context, raw json.RawMessage) (any, error) {
		var req struct {
			Note             string `json:"note"`
			OperationID      string `json:"operationId"`
			DelayMs          int    `json:"delayMs"`
			CrashBeforeWrite bool   `json:"crashBeforeWrite"`
			CrashAfterWrite  bool   `json:"crashAfterWrite"`
			Parent           string `json:"parent"`
		}
		_ = json.Unmarshal(raw, &req)
		params := map[string]any{"note": req.Note}
		if req.DelayMs > 0 {
			params["delayMs"] = req.DelayMs
		}
		if req.CrashBeforeWrite {
			params["crashBeforeWrite"] = true
		}
		if req.CrashAfterWrite {
			params["crashAfterWrite"] = true
		}
		res, err := p.CallService(ctx, gatewayplugin.ServiceCallParams{
			Service:     peerService,
			Action:      "append",
			Params:      params,
			OperationID: req.OperationID,
			Parent:      req.Parent,
		})
		if err != nil {
			return nil, err
		}
		var out any
		_ = json.Unmarshal(res, &out)
		return out, nil
	}); err != nil {
		return err
	}
	if err := p.Handle("collab.write-if-needed", func(ctx context.Context, raw json.RawMessage) (any, error) {
		var req struct {
			OperationID string `json:"operationId"`
			Note        string `json:"note"`
			DelayMs     int    `json:"delayMs"`
		}
		_ = json.Unmarshal(raw, &req)
		opRaw, err := p.Call(ctx, "operations.get", map[string]any{"operationId": req.OperationID})
		if err != nil {
			return nil, err
		}
		var op struct {
			Status string          `json:"status"`
			Result json.RawMessage `json:"result,omitempty"`
		}
		_ = json.Unmarshal(opRaw, &op)
		if op.Status == "succeeded" || op.Status == "unknown" || op.Status == "running" {
			var decoded any
			if len(op.Result) > 0 {
				_ = json.Unmarshal(op.Result, &decoded)
			}
			return map[string]any{
				"skipped":         true,
				"operationStatus": op.Status,
				"result":          decoded,
			}, nil
		}
		params := map[string]any{"note": req.Note}
		if req.DelayMs > 0 {
			params["delayMs"] = req.DelayMs
		}
		res, err := p.CallService(ctx, gatewayplugin.ServiceCallParams{
			Service:     peerService,
			Action:      "append",
			Params:      params,
			OperationID: req.OperationID,
		})
		if err != nil {
			return nil, err
		}
		var decoded any
		_ = json.Unmarshal(res, &decoded)
		return map[string]any{
			"skipped":         false,
			"operationStatus": "succeeded",
			"result":          decoded,
		}, nil
	}); err != nil {
		return err
	}
	if err := p.Handle("collab.ensure-subscribed", func(ctx context.Context, _ json.RawMessage) (any, error) {
		id, err := a.ensurePeerSubscribed(ctx)
		if err != nil {
			return nil, err
		}
		return map[string]any{"subscriptionId": id}, nil
	}); err != nil {
		return err
	}
	if err := p.Handle("collab.query-operation", func(ctx context.Context, raw json.RawMessage) (any, error) {
		var req struct {
			OperationID string `json:"operationId"`
		}
		_ = json.Unmarshal(raw, &req)
		res, err := p.Call(ctx, "operations.get", map[string]any{"operationId": req.OperationID})
		if err != nil {
			return nil, err
		}
		var out any
		_ = json.Unmarshal(res, &out)
		return out, nil
	}); err != nil {
		return err
	}
	if err := p.Handle("collab.call-raw", func(ctx context.Context, raw json.RawMessage) (any, error) {
		var req map[string]any
		_ = json.Unmarshal(raw, &req)
		res, err := p.Call(ctx, gatewayplugin.MethodServicesCall, req)
		if err != nil {
			return nil, err
		}
		var out any
		_ = json.Unmarshal(res, &out)
		return out, nil
	}); err != nil {
		return err
	}
	if err := p.Handle("collab.state", func(ctx context.Context, _ json.RawMessage) (any, error) {
		a.kvMu.Lock()
		st, err := a.loadBoard(ctx)
		a.kvMu.Unlock()
		if err != nil {
			return nil, err
		}
		a.mu.Lock()
		hist := append([]string(nil), a.peerStatusHistory...)
		evs := append([]receivedEvent(nil), a.peerEvents...)
		snaps := append([]json.RawMessage(nil), a.peerSnapshots...)
		access := a.peerAccess
		subID := a.peerSubID
		a.mu.Unlock()
		return map[string]any{
			"pluginId":          pluginID,
			"pid":               os.Getpid(),
			"peerAccess":        access,
			"localCount":        st.Count,
			"localEntries":      st.Entries,
			"peerStatusHistory": hist,
			"peerEvents":        evs,
			"peerSnapshots":     snaps,
			"peerSubId":         subID,
		}, nil
	}); err != nil {
		return err
	}
	return nil
}

func (a *collabApp) onInitialized(ctx context.Context, p *gatewayplugin.Plugin) {
	_ = a.applyConfig(p.Config())
	if raw, err := p.Call(ctx, gatewayplugin.MethodEventsSubscribe, map[string]any{
		"source": gatewayplugin.EventSourceGatewayServices,
	}); err == nil {
		var res struct {
			SubscriptionID string `json:"subscriptionId"`
		}
		if json.Unmarshal(raw, &res) == nil {
			a.mu.Lock()
			a.catalogSubID = res.SubscriptionID
			a.mu.Unlock()
		}
	}
	if list, err := p.ListServices(ctx, gatewayplugin.ServicesListParams{ID: peerService}); err == nil {
		for _, svc := range list.Services {
			if svc.ID == peerService && svc.Status == gatewayplugin.ServiceStatusAvailable {
				_, _ = a.ensurePeerSubscribed(ctx)
			}
		}
	}
	_, _ = fmt.Fprintf(os.Stderr, "[collab-go] initialized peer.access=%s pid=%s\n", a.getPeerAccess(), strconv.Itoa(os.Getpid()))
}

func main() {
	var app *collabApp
	p, err := gatewayplugin.NewPlugin(gatewayplugin.Options{
		Reader:        os.Stdin,
		Writer:        os.Stdout,
		Logger:        os.Stderr,
		PluginID:      pluginID,
		PluginVersion: pluginVersion,
		Capabilities: gatewayplugin.Capabilities{
			Required: []string{
				gatewayplugin.CapabilityServicesDiscover,
				gatewayplugin.CapabilityServicesCall,
				gatewayplugin.CapabilityServicesProvide,
				gatewayplugin.CapabilityEventsSubscribe,
				"storage.kv",
				"operations.query",
			},
		},
		OnInitialized: func(ctx context.Context, pl *gatewayplugin.Plugin) {
			app.onInitialized(ctx, pl)
		},
		OnShutdown: func(_ context.Context) error {
			_, _ = fmt.Fprintln(os.Stderr, "[collab-go] shutting down")
			return nil
		},
	})
	if err != nil {
		_, _ = fmt.Fprintf(os.Stderr, "[collab-go] init error: %v\n", err)
		os.Exit(1)
	}
	app = newCollabApp(p)
	if err := app.registerHandlers(); err != nil {
		_, _ = fmt.Fprintf(os.Stderr, "[collab-go] handler registration error: %v\n", err)
		os.Exit(1)
	}
	res := p.Run()
	if res.Reason == gatewayplugin.StopExit || res.Reason == gatewayplugin.StopEOF {
		os.Exit(0)
	}
	os.Exit(1)
}
