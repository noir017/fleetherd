package gatewayplugin

import (
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"sync"
)

const (
	// CapabilityServicesProvide is the capability required to publish service events and revoke subscriptions.
	CapabilityServicesProvide = "services.provide"
	// CapabilityEventsSubscribe is the capability required to subscribe to events and fetch snapshots.
	CapabilityEventsSubscribe = "events.subscribe"
	// MethodServicesPublish is the JSON-RPC method for publishing a service event.
	MethodServicesPublish = "services.publish"
	// MethodServicesAuthorize is the JSON-RPC method sent by the gateway to authorize a subscription.
	MethodServicesAuthorize = "services.authorize"
	// MethodServicesSnapshot is the JSON-RPC method sent by the gateway to fetch a resource snapshot.
	MethodServicesSnapshot = "services.snapshot"
	// MethodServicesRevoke is the JSON-RPC method for revoking matching service subscriptions.
	MethodServicesRevoke = "services.revoke"
	// MethodEventsSubscribe is the A12 method for subscribing to an event source.
	MethodEventsSubscribe = "events.subscribe"
	// MethodEventsUnsubscribe is the A12 method for cancelling an event subscription.
	MethodEventsUnsubscribe = "events.unsubscribe"
	// MethodEventsSnapshot is the A12 method for fetching a snapshot for an event source object.
	MethodEventsSnapshot = "events.snapshot"
	// MethodEventsDeliver is the A12 method sent by the gateway to deliver event batches, gaps, and end notices.
	MethodEventsDeliver = "events.deliver"
	// ServiceEventSourcePrefix is the event source prefix for inter-plugin service events.
	ServiceEventSourcePrefix = "service:"
	// UniformAccessDeniedMessage is the non-leaking message used for denied or missing resources.
	UniformAccessDeniedMessage = "access denied or resource unavailable"
)

const defaultSeenEventIDLimit = 1000

// ServiceEventSource formats the A12 event source name for a service ID.
func ServiceEventSource(service string) string {
	return ServiceEventSourcePrefix + service
}

// ServicePublishParams holds arguments for services.publish.
type ServicePublishParams struct {
	Service string `json:"service"`
	Event   string `json:"event"`
	Object  string `json:"object"`
	ID      string `json:"id"`
	Data    any    `json:"data"`
}

// ServicePublishResult is the decoded response from services.publish.
type ServicePublishResult struct {
	ID           string `json:"id"`
	Cursor       string `json:"cursor"`
	Deduplicated bool   `json:"deduplicated"`
}

// ServiceRevokeParams holds arguments for services.revoke.
type ServiceRevokeParams struct {
	Service string `json:"service"`
	Object  string `json:"object,omitempty"`
	Caller  string `json:"caller,omitempty"`
}

// ServiceRevokeResult is the decoded response from services.revoke.
type ServiceRevokeResult struct {
	Revoked int `json:"revoked"`
}

// ServiceAuthorizeRequest is the decoded payload of an incoming services.authorize request.
type ServiceAuthorizeRequest struct {
	Service string             `json:"service"`
	Event   string             `json:"event"`
	Object  string             `json:"object"`
	Context ServiceCallContext `json:"context"`
}

// ServiceSnapshotRequest is the decoded payload of an incoming services.snapshot request.
type ServiceSnapshotRequest struct {
	Service string             `json:"service"`
	Object  string             `json:"object"`
	Context ServiceCallContext `json:"context"`
}

// ServiceAuthorizeHandler decides whether context.Caller may subscribe to (service, event, object).
type ServiceAuthorizeHandler func(ctx context.Context, req ServiceAuthorizeRequest) (bool, error)

// ServiceSnapshotHandler returns the current snapshot payload for (service, object), or a permission denied error.
type ServiceSnapshotHandler func(ctx context.Context, req ServiceSnapshotRequest) (any, error)

// EventGap describes a detected event delivery gap.
type EventGap struct {
	After  string `json:"after"`
	Reason string `json:"reason"`
}

// EventSubscriptionEnded describes why a subscription was terminated by the gateway.
type EventSubscriptionEnded struct {
	Reason string `json:"reason"`
}

// PluginEvent is one event delivered in events.deliver.
type PluginEvent struct {
	ID     string          `json:"id"`
	Source string          `json:"source"`
	Object string          `json:"object"`
	Type   string          `json:"type"`
	At     string          `json:"at"`
	Cursor string          `json:"cursor"`
	Data   json.RawMessage `json:"data"`
}

// EventsDeliverRequest is the decoded payload of an incoming events.deliver request.
type EventsDeliverRequest struct {
	SubscriptionID string                  `json:"subscriptionId"`
	Events         []PluginEvent           `json:"events"`
	Gap            *EventGap               `json:"gap,omitempty"`
	Ended          *EventSubscriptionEnded `json:"ended,omitempty"`
}

// ServiceEventSubscribeParams configures a subscription to a service event source.
type ServiceEventSubscribeParams struct {
	Service string
	Object  string
	Event   string
	After   string
}

// ServiceEventSnapshot is passed to OnSnapshot when recovering from a gap.
type ServiceEventSnapshot struct {
	Service string
	Object  string
	Data    json.RawMessage
	Cursor  string
}

// ServiceEventSubscriber defines callbacks for SubscribeServiceEvents.
type ServiceEventSubscriber struct {
	OnEvent    func(ctx context.Context, event PluginEvent) error
	OnSnapshot func(ctx context.Context, snapshot ServiceEventSnapshot) error
	OnEnded    func(reason string)
	OnError    func(err error)
}

// ServiceEventSubscription represents an active service event subscription with automatic gap recovery.
type ServiceEventSubscription struct {
	plugin         *Plugin
	subscriptionID string
	service        string
	source         string
	object         string
	callbacks      ServiceEventSubscriber

	mu         sync.Mutex
	cursor     string
	closed     bool
	recovering bool
	buffered   []PluginEvent
	seenOrder  []string
	seenSet    map[string]struct{}
}

// SubscriptionID returns the gateway-assigned subscription ID.
func (s *ServiceEventSubscription) SubscriptionID() string {
	return s.subscriptionID
}

// Cursor returns the latest processed cursor for this subscription.
func (s *ServiceEventSubscription) Cursor() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.cursor
}

// Unsubscribe cancels this subscription on the gateway and stops local callbacks.
func (s *ServiceEventSubscription) Unsubscribe(ctx context.Context, opts ...CallOptions) error {
	s.mu.Lock()
	s.closed = true
	s.buffered = nil
	s.mu.Unlock()

	s.plugin.removeEventSub(s.subscriptionID)
	_, err := s.plugin.Call(ctx, MethodEventsUnsubscribe, map[string]any{
		"subscriptionId": s.subscriptionID,
	}, opts...)
	return err
}

func (s *ServiceEventSubscription) markSeen(id string) bool {
	if _, exists := s.seenSet[id]; exists {
		return false
	}
	if len(s.seenOrder) >= defaultSeenEventIDLimit {
		evict := s.seenOrder[0]
		s.seenOrder = s.seenOrder[1:]
		delete(s.seenSet, evict)
	}
	s.seenOrder = append(s.seenOrder, id)
	s.seenSet[id] = struct{}{}
	return true
}

func parseCursorParts(cursor string) (string, int64, bool) {
	idx := strings.LastIndexByte(cursor, ':')
	if idx <= 0 || idx == len(cursor)-1 {
		return "", 0, false
	}
	seq, err := strconv.ParseInt(cursor[idx+1:], 10, 64)
	if err != nil || seq < 0 {
		return "", 0, false
	}
	return cursor[:idx], seq, true
}

func isCursorNewer(eventCursor, snapshotCursor string) bool {
	evGen, evSeq, evOK := parseCursorParts(eventCursor)
	snapGen, snapSeq, snapOK := parseCursorParts(snapshotCursor)
	if evOK && snapOK && evGen == snapGen {
		return evSeq > snapSeq
	}
	return true
}

func (s *ServiceEventSubscription) handleDeliver(ctx context.Context, req EventsDeliverRequest) error {
	if req.Ended != nil {
		s.mu.Lock()
		alreadyClosed := s.closed
		s.closed = true
		s.buffered = nil
		s.mu.Unlock()
		s.plugin.removeEventSub(s.subscriptionID)
		if !alreadyClosed && s.callbacks.OnEnded != nil {
			s.callbacks.OnEnded(req.Ended.Reason)
		}
		return nil
	}

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	if req.Gap != nil {
		if len(req.Events) > 0 {
			s.buffered = append(s.buffered, req.Events...)
		}
		startRecovery := !s.recovering
		s.recovering = true
		s.mu.Unlock()
		if startRecovery {
			go s.runGapRecovery()
		}
		return nil
	}
	if s.recovering {
		if len(req.Events) > 0 {
			s.buffered = append(s.buffered, req.Events...)
		}
		s.mu.Unlock()
		return nil
	}
	s.mu.Unlock()

	return s.deliverEvents(ctx, req.Events)
}

func (s *ServiceEventSubscription) deliverEvents(ctx context.Context, events []PluginEvent) error {
	for _, ev := range events {
		s.mu.Lock()
		if s.closed {
			s.mu.Unlock()
			return nil
		}
		isNew := s.markSeen(ev.ID)
		s.mu.Unlock()
		if !isNew {
			continue
		}
		if s.callbacks.OnEvent != nil {
			if err := s.callbacks.OnEvent(ctx, ev); err != nil {
				return err
			}
		}
		s.mu.Lock()
		s.cursor = ev.Cursor
		s.mu.Unlock()
	}
	return nil
}

func (s *ServiceEventSubscription) runGapRecovery() {
	snapRaw, err := s.plugin.Call(context.Background(), MethodEventsSnapshot, map[string]any{
		"source": s.source,
		"object": s.object,
	})
	if err != nil {
		s.mu.Lock()
		s.recovering = false
		s.buffered = nil
		closed := s.closed
		s.mu.Unlock()
		if !closed && s.callbacks.OnError != nil {
			s.callbacks.OnError(err)
		}
		return
	}

	var snap struct {
		Data   json.RawMessage `json:"data"`
		Cursor string          `json:"cursor"`
	}
	if err := json.Unmarshal(snapRaw, &snap); err != nil {
		s.mu.Lock()
		s.recovering = false
		s.buffered = nil
		closed := s.closed
		s.mu.Unlock()
		if !closed && s.callbacks.OnError != nil {
			s.callbacks.OnError(err)
		}
		return
	}

	s.mu.Lock()
	if s.closed {
		s.recovering = false
		s.buffered = nil
		s.mu.Unlock()
		return
	}
	s.cursor = snap.Cursor
	s.mu.Unlock()

	if s.callbacks.OnSnapshot != nil {
		if err := s.callbacks.OnSnapshot(context.Background(), ServiceEventSnapshot{
			Service: s.service,
			Object:  s.object,
			Data:    snap.Data,
			Cursor:  snap.Cursor,
		}); err != nil {
			if s.callbacks.OnError != nil {
				s.callbacks.OnError(err)
			}
		}
	}

	for {
		s.mu.Lock()
		if s.closed || len(s.buffered) == 0 {
			s.recovering = false
			s.buffered = nil
			s.mu.Unlock()
			return
		}
		batch := s.buffered
		s.buffered = nil
		s.mu.Unlock()

		filtered := make([]PluginEvent, 0, len(batch))
		for _, ev := range batch {
			if isCursorNewer(ev.Cursor, snap.Cursor) {
				filtered = append(filtered, ev)
			}
		}
		if err := s.deliverEvents(context.Background(), filtered); err != nil {
			if s.callbacks.OnError != nil {
				s.callbacks.OnError(err)
			}
		}
	}
}

func validateServiceCallContext(ctx ServiceCallContext, method string) error {
	if ctx.Caller == "" || ctx.CallToken == "" || ctx.DeadlineMs <= 0 || len(ctx.Chain) == 0 {
		return fmt.Errorf("%w: invalid %s context", ErrInvalidMessage, method)
	}
	for _, hop := range ctx.Chain {
		if hop == "" {
			return fmt.Errorf("%w: empty entry in %s context.chain", ErrInvalidMessage, method)
		}
	}
	return nil
}

// ParseServiceAuthorizeRequest decodes and validates a services.authorize JSON-RPC request.
func ParseServiceAuthorizeRequest(raw json.RawMessage) (ServiceAuthorizeRequest, error) {
	var parsed ServiceAuthorizeRequest
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return ServiceAuthorizeRequest{}, fmt.Errorf("%w: invalid services.authorize params: %v", ErrInvalidMessage, err)
	}
	if parsed.Service == "" || parsed.Event == "" || parsed.Object == "" {
		return ServiceAuthorizeRequest{}, fmt.Errorf("%w: services.authorize requires service, event, and object", ErrInvalidMessage)
	}
	if err := validateServiceCallContext(parsed.Context, MethodServicesAuthorize); err != nil {
		return ServiceAuthorizeRequest{}, err
	}
	return parsed, nil
}

// ParseServiceSnapshotRequest decodes and validates a services.snapshot JSON-RPC request.
func ParseServiceSnapshotRequest(raw json.RawMessage) (ServiceSnapshotRequest, error) {
	var parsed ServiceSnapshotRequest
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return ServiceSnapshotRequest{}, fmt.Errorf("%w: invalid services.snapshot params: %v", ErrInvalidMessage, err)
	}
	if parsed.Service == "" || parsed.Object == "" {
		return ServiceSnapshotRequest{}, fmt.Errorf("%w: services.snapshot requires service and object", ErrInvalidMessage)
	}
	if err := validateServiceCallContext(parsed.Context, MethodServicesSnapshot); err != nil {
		return ServiceSnapshotRequest{}, err
	}
	return parsed, nil
}

// ParseEventsDeliverRequest decodes and validates an events.deliver JSON-RPC request.
func ParseEventsDeliverRequest(raw json.RawMessage) (EventsDeliverRequest, error) {
	var parsed EventsDeliverRequest
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return EventsDeliverRequest{}, fmt.Errorf("%w: invalid events.deliver params: %v", ErrInvalidMessage, err)
	}
	if parsed.SubscriptionID == "" {
		return EventsDeliverRequest{}, fmt.Errorf("%w: events.deliver requires subscriptionId", ErrInvalidMessage)
	}
	if parsed.Events == nil {
		parsed.Events = []PluginEvent{}
	}
	return parsed, nil
}

// PublishServiceEvent publishes a service event via services.publish.
func (p *Plugin) PublishServiceEvent(ctx context.Context, params ServicePublishParams, opts ...CallOptions) (ServicePublishResult, error) {
	if params.Service == "" || params.Event == "" || params.Object == "" || params.ID == "" {
		return ServicePublishResult{}, NewRPCError(ErrCodeInvalidParams, "service, event, object, and id are required", nil)
	}
	raw, err := p.Call(ctx, MethodServicesPublish, map[string]any{
		"service": params.Service,
		"event":   params.Event,
		"object":  params.Object,
		"id":      params.ID,
		"data":    params.Data,
	}, opts...)
	if err != nil {
		return ServicePublishResult{}, err
	}
	var res ServicePublishResult
	if err := json.Unmarshal(raw, &res); err != nil {
		return ServicePublishResult{}, fmt.Errorf("%w: invalid services.publish result: %v", ErrInvalidMessage, err)
	}
	return res, nil
}

// RevokeServiceSubscriptions revokes matching subscriptions via services.revoke.
func (p *Plugin) RevokeServiceSubscriptions(ctx context.Context, params ServiceRevokeParams, opts ...CallOptions) (ServiceRevokeResult, error) {
	if params.Service == "" {
		return ServiceRevokeResult{}, NewRPCError(ErrCodeInvalidParams, "service is required", nil)
	}
	reqParams := map[string]any{"service": params.Service}
	if params.Object != "" {
		reqParams["object"] = params.Object
	}
	if params.Caller != "" {
		reqParams["caller"] = params.Caller
	}
	raw, err := p.Call(ctx, MethodServicesRevoke, reqParams, opts...)
	if err != nil {
		return ServiceRevokeResult{}, err
	}
	var res ServiceRevokeResult
	if err := json.Unmarshal(raw, &res); err != nil {
		return ServiceRevokeResult{}, fmt.Errorf("%w: invalid services.revoke result: %v", ErrInvalidMessage, err)
	}
	return res, nil
}

// HandleServiceAuthorize registers a provider authorization handler for a service before Run starts.
func (p *Plugin) HandleServiceAuthorize(service string, h ServiceAuthorizeHandler) error {
	if service == "" || h == nil {
		return fmt.Errorf("%w: service and handler are required", ErrInvalidHandler)
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.started {
		return ErrAlreadyStarted
	}
	if _, exists := p.serviceAuthorizers[service]; exists {
		return fmt.Errorf("%w: authorize %s", ErrDuplicateHandler, service)
	}
	p.serviceAuthorizers[service] = h
	if _, registered := p.handlers[MethodServicesAuthorize]; !registered {
		p.handlers[MethodServicesAuthorize] = p.dispatchServiceAuthorize
	}
	return nil
}

// HandleServiceSnapshot registers a provider snapshot handler for a service before Run starts.
func (p *Plugin) HandleServiceSnapshot(service string, h ServiceSnapshotHandler) error {
	if service == "" || h == nil {
		return fmt.Errorf("%w: service and handler are required", ErrInvalidHandler)
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.started {
		return ErrAlreadyStarted
	}
	if _, exists := p.serviceSnapshots[service]; exists {
		return fmt.Errorf("%w: snapshot %s", ErrDuplicateHandler, service)
	}
	p.serviceSnapshots[service] = h
	if _, registered := p.handlers[MethodServicesSnapshot]; !registered {
		p.handlers[MethodServicesSnapshot] = p.dispatchServiceSnapshot
	}
	return nil
}

// SubscribeServiceEvents subscribes to a service's resource events and automatically recovers gaps via events.snapshot.
func (p *Plugin) SubscribeServiceEvents(
	ctx context.Context,
	params ServiceEventSubscribeParams,
	callbacks ServiceEventSubscriber,
	opts ...CallOptions,
) (*ServiceEventSubscription, error) {
	if params.Service == "" || params.Object == "" {
		return nil, NewRPCError(ErrCodeInvalidParams, "service and object are required", nil)
	}
	source := ServiceEventSource(params.Service)
	p.mu.Lock()
	if _, registered := p.handlers[MethodEventsDeliver]; !registered {
		p.handlers[MethodEventsDeliver] = p.dispatchEventsDeliver
	}
	p.pendingSubCount++
	p.mu.Unlock()

	reqParams := map[string]any{
		"source": source,
		"object": params.Object,
	}
	if params.Event != "" {
		reqParams["event"] = params.Event
	}
	if params.After != "" {
		reqParams["after"] = params.After
	}

	raw, err := p.Call(ctx, MethodEventsSubscribe, reqParams, opts...)
	if err != nil {
		p.finishPendingSub("")
		return nil, err
	}
	var res struct {
		SubscriptionID string `json:"subscriptionId"`
		Cursor         string `json:"cursor"`
	}
	if err := json.Unmarshal(raw, &res); err != nil || res.SubscriptionID == "" {
		p.finishPendingSub("")
		return nil, fmt.Errorf("%w: invalid events.subscribe result", ErrInvalidMessage)
	}

	sub := &ServiceEventSubscription{
		plugin:         p,
		subscriptionID: res.SubscriptionID,
		service:        params.Service,
		source:         source,
		object:         params.Object,
		callbacks:      callbacks,
		cursor:         res.Cursor,
		seenSet:        make(map[string]struct{}),
	}
	p.mu.Lock()
	p.eventSubs[res.SubscriptionID] = sub
	early := p.earlyDelivers[res.SubscriptionID]
	delete(p.earlyDelivers, res.SubscriptionID)
	p.pendingSubCount--
	if p.pendingSubCount == 0 && len(p.earlyDelivers) > 0 {
		clear(p.earlyDelivers)
	}
	p.mu.Unlock()
	for _, req := range early {
		_ = sub.handleDeliver(ctx, req)
	}
	return sub, nil
}

func (p *Plugin) finishPendingSub(subscriptionID string) {
	p.mu.Lock()
	p.pendingSubCount--
	if subscriptionID != "" {
		delete(p.earlyDelivers, subscriptionID)
	}
	if p.pendingSubCount == 0 && len(p.earlyDelivers) > 0 {
		clear(p.earlyDelivers)
	}
	p.mu.Unlock()
}

func (p *Plugin) removeEventSub(subscriptionID string) {
	p.mu.Lock()
	delete(p.eventSubs, subscriptionID)
	p.mu.Unlock()
}

func (p *Plugin) dispatchServiceAuthorize(ctx context.Context, raw json.RawMessage) (any, error) {
	req, err := ParseServiceAuthorizeRequest(raw)
	if err != nil {
		return nil, NewRPCError(ErrCodeInvalidParams, err.Error(), nil)
	}
	p.mu.Lock()
	h := p.serviceAuthorizers[req.Service]
	p.mu.Unlock()
	if h == nil {
		return map[string]any{"allow": false}, nil
	}
	allow, err := h(withServiceCallContext(ctx, req.Context), req)
	if err != nil {
		return nil, err
	}
	return map[string]any{"allow": allow}, nil
}

func (p *Plugin) dispatchServiceSnapshot(ctx context.Context, raw json.RawMessage) (any, error) {
	req, err := ParseServiceSnapshotRequest(raw)
	if err != nil {
		return nil, NewRPCError(ErrCodeInvalidParams, err.Error(), nil)
	}
	p.mu.Lock()
	h := p.serviceSnapshots[req.Service]
	p.mu.Unlock()
	if h == nil {
		return nil, NewPermissionDeniedError(UniformAccessDeniedMessage, nil)
	}
	data, err := h(withServiceCallContext(ctx, req.Context), req)
	if err != nil {
		return nil, err
	}
	return map[string]any{"data": data}, nil
}

func (p *Plugin) dispatchEventsDeliver(ctx context.Context, raw json.RawMessage) (any, error) {
	req, err := ParseEventsDeliverRequest(raw)
	if err != nil {
		return nil, NewRPCError(ErrCodeInvalidParams, err.Error(), nil)
	}
	p.mu.Lock()
	sub := p.eventSubs[req.SubscriptionID]
	if sub == nil && p.pendingSubCount > 0 {
		p.earlyDelivers[req.SubscriptionID] = append(p.earlyDelivers[req.SubscriptionID], req)
		p.mu.Unlock()
		return map[string]any{}, nil
	}
	p.mu.Unlock()
	if sub == nil {
		return map[string]any{}, nil
	}
	if err := sub.handleDeliver(ctx, req); err != nil {
		return nil, err
	}
	return map[string]any{}, nil
}
