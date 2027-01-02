package gatewayplugin

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

func TestIsGatewayRestarting(t *testing.T) {
	t.Parallel()

	restarting := NewRPCError(ErrCodeInternalError, "the gateway is restarting", json.RawMessage(`{"reason":"gateway_restarting"}`))
	if restarting.Reason() != ErrReasonGatewayRestarting {
		t.Fatalf("Reason() = %q, want %q", restarting.Reason(), ErrReasonGatewayRestarting)
	}
	if !IsGatewayRestarting(restarting) {
		t.Fatalf("expected IsGatewayRestarting(restarting) to be true")
	}
	if !IsGatewayRestarting(fmt.Errorf("wrapped: %w", restarting)) {
		t.Fatalf("expected IsGatewayRestarting(wrapped) to be true")
	}

	cases := []struct {
		name string
		err  error
	}{
		{name: "nil", err: nil},
		{name: "plain", err: errors.New("the gateway is restarting")},
		{name: "invalid_params_same_reason", err: NewRPCError(ErrCodeInvalidParams, "the gateway is restarting", json.RawMessage(`{"reason":"gateway_restarting"}`))},
		{name: "internal_other_reason", err: NewRPCError(ErrCodeInternalError, "offline", json.RawMessage(`{"reason":"host_offline"}`))},
		{name: "internal_no_data", err: NewRPCError(ErrCodeInternalError, "the gateway is restarting", nil)},
	}
	for _, tc := range cases {
		if IsGatewayRestarting(tc.err) {
			t.Fatalf("%s: expected IsGatewayRestarting to be false", tc.name)
		}
	}

	raw, err := os.ReadFile(filepath.Join("..", "..", "protocol", "gateway-plugins", "v1", "payloads", "topics-manage.json"))
	if err != nil {
		t.Fatalf("read topics-manage fixture: %v", err)
	}
	var doc struct {
		GatewayRestartingError struct {
			Code    int             `json:"code"`
			Message string          `json:"message"`
			Data    json.RawMessage `json:"data"`
		} `json:"gatewayRestartingError"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("parse topics-manage fixture: %v", err)
	}
	fromFixture := NewRPCError(doc.GatewayRestartingError.Code, doc.GatewayRestartingError.Message, doc.GatewayRestartingError.Data)
	if !IsGatewayRestarting(fromFixture) {
		t.Fatalf("expected gatewayRestartingError fixture to satisfy IsGatewayRestarting, got code=%d data=%s", fromFixture.Code, string(fromFixture.Data))
	}
}
