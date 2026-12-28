package gatewayplugin

import (
	"context"
	"encoding/json"
	"fmt"
)

const (
	// CapabilityServicesDiscover is the capability required to call services.list.
	CapabilityServicesDiscover = "services.discover"
	// CapabilityServicesCall is the capability required to call services.call.
	CapabilityServicesCall = "services.call"
	// MethodServicesList is the JSON-RPC method for discovering declared services.
	MethodServicesList = "services.list"
	// MethodServicesCall is the JSON-RPC method for calling another plugin's service action.
	MethodServicesCall = "services.call"
	// MethodServicesInvoke is the JSON-RPC method sent by the gateway to invoke a provider's service action.
	MethodServicesInvoke = "services.invoke"
	// EventSourceGatewayServices is the A12 event source for service catalog changes.
	EventSourceGatewayServices = "gateway.services"
)

// ServiceStatus describes the discovery state of a service declared in services.uses.
type ServiceStatus string

const (
	ServiceStatusAvailable       ServiceStatus = "available"
	ServiceStatusUnavailable     ServiceStatus = "unavailable"
	ServiceStatusVersionMismatch ServiceStatus = "version_mismatch"
	ServiceStatusMissing         ServiceStatus = "missing"
)

// ServiceActionInfo describes a service action declared by both provider and consumer.
type ServiceActionInfo struct {
	ID     string `json:"id"`
	Title  string `json:"title"`
	Effect bool   `json:"effect"`
}

// ServiceEventInfo describes a service event declared by both provider and consumer.
type ServiceEventInfo struct {
	ID    string `json:"id"`
	Title string `json:"title"`
}

// DiscoveredService is one entry returned by services.list.
type DiscoveredService struct {
	ID              string              `json:"id"`
	Optional        bool                `json:"optional"`
	RequiredVersion string              `json:"requiredVersion"`
	Status          ServiceStatus       `json:"status"`
	ProviderID      string              `json:"providerId,omitempty"`
	Version         string              `json:"version,omitempty"`
	Title           string              `json:"title,omitempty"`
	Reason          string              `json:"reason,omitempty"`
	Actions         []ServiceActionInfo `json:"actions"`
	Events          []ServiceEventInfo  `json:"events"`
}

// ServicesListParams holds optional filter arguments for services.list.
type ServicesListParams struct {
	ID string `json:"id,omitempty"`
}

// ServicesListResult is the decoded response from services.list.
type ServicesListResult struct {
	Services []DiscoveredService `json:"services"`
}

// ServiceCallParams holds arguments for services.call.
type ServiceCallParams struct {
	Service     string `json:"service"`
	Action      string `json:"action"`
	Params      any    `json:"params,omitempty"`
	OperationID string `json:"operationId,omitempty"`
	TimeoutMs   int    `json:"timeoutMs,omitempty"`
	Parent      string `json:"parent,omitempty"`
}

// ServiceCallContext is the gateway-populated context delivered in services.invoke.
type ServiceCallContext struct {
	Caller      string   `json:"caller"`
	Chain       []string `json:"chain"`
	DeadlineMs  int      `json:"deadlineMs"`
	CallToken   string   `json:"callToken"`
	OperationID string   `json:"operationId,omitempty"`
}

// ServiceInvokeRequest is the decoded payload of an incoming services.invoke request.
type ServiceInvokeRequest struct {
	Service string             `json:"service"`
	Action  string             `json:"action"`
	Params  json.RawMessage    `json:"params"`
	Context ServiceCallContext `json:"context"`
}

// ServiceActionHandler handles a provider's (service, action) invocation.
type ServiceActionHandler func(ctx context.Context, params json.RawMessage, callCtx ServiceCallContext) (any, error)

type serviceCallContextKey struct{}

func withServiceCallContext(ctx context.Context, callCtx ServiceCallContext) context.Context {
	return context.WithValue(ctx, serviceCallContextKey{}, callCtx)
}

// ServiceCallContextFromContext returns the active ServiceCallContext stored in ctx, if any.
func ServiceCallContextFromContext(ctx context.Context) (ServiceCallContext, bool) {
	if ctx == nil {
		return ServiceCallContext{}, false
	}
	callCtx, ok := ctx.Value(serviceCallContextKey{}).(ServiceCallContext)
	return callCtx, ok
}

// NewPermissionDeniedError constructs a -32008 (PERMISSION_DENIED) RPCError for provider-side authorization checks.
func NewPermissionDeniedError(message string, data json.RawMessage) *RPCError {
	return NewRPCError(ErrCodePermissionDenied, message, data)
}

func isValidServiceStatus(s ServiceStatus) bool {
	switch s {
	case ServiceStatusAvailable,
		ServiceStatusUnavailable,
		ServiceStatusVersionMismatch,
		ServiceStatusMissing:
		return true
	default:
		return false
	}
}

// ParseServicesListResult decodes and validates a services.list JSON-RPC result, ignoring unknown extra fields.
func ParseServicesListResult(raw json.RawMessage) (ServicesListResult, error) {
	var parsed ServicesListResult
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return ServicesListResult{}, fmt.Errorf("%w: invalid services.list result: %v", ErrInvalidMessage, err)
	}
	if parsed.Services == nil {
		return ServicesListResult{}, fmt.Errorf("%w: services.list result missing services array", ErrInvalidMessage)
	}
	for i := range parsed.Services {
		svc := &parsed.Services[i]
		if svc.ID == "" || svc.RequiredVersion == "" || !isValidServiceStatus(svc.Status) {
			return ServicesListResult{}, fmt.Errorf("%w: invalid services.list entry at index %d", ErrInvalidMessage, i)
		}
		if svc.Actions == nil {
			svc.Actions = []ServiceActionInfo{}
		}
		if svc.Events == nil {
			svc.Events = []ServiceEventInfo{}
		}
	}
	return parsed, nil
}

// ListServices calls services.list on the gateway and decodes the response.
func (p *Plugin) ListServices(ctx context.Context, params ServicesListParams, opts ...CallOptions) (ServicesListResult, error) {
	reqParams := map[string]any{}
	if params.ID != "" {
		reqParams["id"] = params.ID
	}
	raw, err := p.Call(ctx, MethodServicesList, reqParams, opts...)
	if err != nil {
		return ServicesListResult{}, err
	}
	return ParseServicesListResult(raw)
}

// ParseServiceInvokeRequest decodes and validates a services.invoke JSON-RPC request payload, ignoring unknown extra fields.
func ParseServiceInvokeRequest(raw json.RawMessage) (ServiceInvokeRequest, error) {
	var parsed ServiceInvokeRequest
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return ServiceInvokeRequest{}, fmt.Errorf("%w: invalid services.invoke params: %v", ErrInvalidMessage, err)
	}
	if parsed.Service == "" || parsed.Action == "" {
		return ServiceInvokeRequest{}, fmt.Errorf("%w: services.invoke requires service and action", ErrInvalidMessage)
	}
	if parsed.Context.Caller == "" || parsed.Context.CallToken == "" || parsed.Context.DeadlineMs <= 0 || len(parsed.Context.Chain) == 0 {
		return ServiceInvokeRequest{}, fmt.Errorf("%w: invalid services.invoke context", ErrInvalidMessage)
	}
	for _, hop := range parsed.Context.Chain {
		if hop == "" {
			return ServiceInvokeRequest{}, fmt.Errorf("%w: empty entry in services.invoke context.chain", ErrInvalidMessage)
		}
	}
	if len(parsed.Params) == 0 {
		parsed.Params = json.RawMessage(`{}`)
	}
	return parsed, nil
}

// CallService invokes another plugin's service action via services.call.
// When called with a context from a ServiceActionHandler and params.Parent is empty,
// the active callToken is automatically attached as parent for cycle and deadline propagation.
func (p *Plugin) CallService(ctx context.Context, params ServiceCallParams, opts ...CallOptions) (json.RawMessage, error) {
	if params.Service == "" || params.Action == "" {
		return nil, NewRPCError(ErrCodeInvalidParams, "service and action are required", nil)
	}
	reqParams := map[string]any{
		"service": params.Service,
		"action":  params.Action,
	}
	if params.Params != nil {
		reqParams["params"] = params.Params
	}
	if params.OperationID != "" {
		reqParams["operationId"] = params.OperationID
	}
	if params.TimeoutMs > 0 {
		reqParams["timeoutMs"] = params.TimeoutMs
	}
	parent := params.Parent
	if parent == "" {
		if callCtx, ok := ServiceCallContextFromContext(ctx); ok && callCtx.CallToken != "" {
			parent = callCtx.CallToken
		}
	}
	if parent != "" {
		reqParams["parent"] = parent
	}
	return p.Call(ctx, MethodServicesCall, reqParams, opts...)
}

// HandleServiceAction registers a provider handler for (service, action) on services.invoke before Run starts.
func (p *Plugin) HandleServiceAction(service, action string, h ServiceActionHandler) error {
	if service == "" || action == "" || h == nil {
		return fmt.Errorf("%w: service, action, and handler are required", ErrInvalidHandler)
	}
	key := service + "\x00" + action
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.started {
		return ErrAlreadyStarted
	}
	if _, exists := p.serviceActions[key]; exists {
		return fmt.Errorf("%w: %s.%s", ErrDuplicateHandler, service, action)
	}
	p.serviceActions[key] = h
	if _, registered := p.handlers[MethodServicesInvoke]; !registered {
		p.handlers[MethodServicesInvoke] = p.dispatchServiceInvoke
	}
	return nil
}

func (p *Plugin) dispatchServiceInvoke(ctx context.Context, raw json.RawMessage) (any, error) {
	req, err := ParseServiceInvokeRequest(raw)
	if err != nil {
		return nil, NewRPCError(ErrCodeInvalidParams, err.Error(), nil)
	}
	key := req.Service + "\x00" + req.Action
	p.mu.Lock()
	h := p.serviceActions[key]
	p.mu.Unlock()
	if h == nil {
		return nil, NewRPCError(ErrCodeMethodNotFound, fmt.Sprintf("service action not found: %s.%s", req.Service, req.Action), nil)
	}
	invokeCtx := withServiceCallContext(ctx, req.Context)
	return h(invokeCtx, req.Params, req.Context)
}
