package gatewayplugin

import (
	"context"
	"encoding/json"
	"fmt"
)

const (
	// CapabilityOperationsQuery is the capability required to inspect idempotent operation outcomes.
	CapabilityOperationsQuery = "operations.query"
	// MethodOperationsGet queries the recorded outcome of an idempotent gateway operation.
	MethodOperationsGet = "operations.get"
)

// OperationStatus describes the gateway-side execution status of an idempotent operation.
type OperationStatus string

const (
	OperationStatusRunning   OperationStatus = "running"
	OperationStatusSucceeded OperationStatus = "succeeded"
	OperationStatusFailed    OperationStatus = "failed"
	OperationStatusUnknown   OperationStatus = "unknown"
	OperationStatusNotFound  OperationStatus = "not_found"
)

// OperationError describes a persisted failure on an idempotent operation.
type OperationError struct {
	Code    int             `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data,omitempty"`
}

// OperationQueryResult is returned by operations.get.
type OperationQueryResult struct {
	OperationID string          `json:"operationId"`
	Status      OperationStatus `json:"status"`
	Method      string          `json:"method,omitempty"`
	StartedAt   int64           `json:"startedAt,omitempty"`
	FinishedAt  int64           `json:"finishedAt,omitempty"`
	Result      json.RawMessage `json:"result,omitempty"`
	Error       *OperationError `json:"error,omitempty"`
}

// GetOperation calls operations.get for the given operation ID.
// GetOperation calls operations.get for the given operation ID.
func (p *Plugin) GetOperation(ctx context.Context, operationID string, opts ...CallOptions) (*OperationQueryResult, error) {
	if p == nil {
		return nil, fmt.Errorf("plugin is nil")
	}
	if operationID == "" {
		return nil, fmt.Errorf("operationID is required")
	}
	raw, err := p.Call(ctx, MethodOperationsGet, map[string]string{
		"operationId": operationID,
	}, opts...)
	if err != nil {
		return nil, err
	}
	var out OperationQueryResult
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, fmt.Errorf("decode %s result: %w", MethodOperationsGet, err)
	}
	return &out, nil
}
