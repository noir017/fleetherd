package gatewayplugin

import (
	"context"
	"encoding/json"
	"fmt"
)

const (
	// CapabilityServicesDiscover is the capability required to call services.list.
	CapabilityServicesDiscover = "services.discover"
	// MethodServicesList is the JSON-RPC method for discovering declared services.
	MethodServicesList = "services.list"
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
