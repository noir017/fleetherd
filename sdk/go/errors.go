package gatewayplugin

import (
	"encoding/json"
	"errors"
	"fmt"
)

// Sentinel errors returned during plugin construction, handler registration, and lifecycle checks.
var (
	// ErrInvalidConfig indicates Options passed to NewPlugin failed validation.
	ErrInvalidConfig = errors.New("gatewayplugin: invalid plugin configuration")
	// ErrInvalidHandler indicates a handler registration used a nil handler or invalid method name.
	ErrInvalidHandler = errors.New("gatewayplugin: invalid handler registration")
	// ErrDuplicateHandler indicates a handler was already registered for the given method name.
	ErrDuplicateHandler = errors.New("gatewayplugin: duplicate handler registration")
	// ErrReservedMethod indicates a handler attempted to register a reserved protocol.* method name.
	ErrReservedMethod = errors.New("gatewayplugin: method name uses reserved protocol. prefix")
	// ErrAlreadyStarted indicates an operation was attempted after Plugin.Run had already started.
	ErrAlreadyStarted = errors.New("gatewayplugin: plugin already started")
)

// RPCError represents a JSON-RPC 2.0 error with a numeric code, human-readable message, and optional raw JSON data.
// Immutable *RPCError values are safe for concurrent reads.
type RPCError struct {
	Code    int
	Message string
	Data    json.RawMessage
}

// NewRPCError creates an *RPCError with a defensive copy of data; it is safe for concurrent calls.
func NewRPCError(code int, message string, data json.RawMessage) *RPCError {
	return &RPCError{
		Code:    code,
		Message: message,
		Data:    cloneBytes(data),
	}
}

// Error formats the JSON-RPC error code and message; it is safe for concurrent calls on an immutable *RPCError.
func (e *RPCError) Error() string {
	if e == nil {
		return "<nil>"
	}
	return fmt.Sprintf("gatewayplugin: rpc error %d: %s", e.Code, e.Message)
}

// ErrReasonGatewayRestarting is the structured error.data.reason returned with ErrCodeInternalError
// when the gateway refuses a call because it is draining for a restart.
const ErrReasonGatewayRestarting = "gateway_restarting"

// Reason extracts the optional string "reason" field from an RPCError's structured data payload.
func (e *RPCError) Reason() string {
	if e == nil || len(e.Data) == 0 {
		return ""
	}
	var payload struct {
		Reason string `json:"reason"`
	}
	if err := json.Unmarshal(e.Data, &payload); err != nil {
		return ""
	}
	return payload.Reason
}

// IsGatewayRestarting reports whether err is a retryable gateway-restarting RPC error
// (ErrCodeInternalError with data.reason == ErrReasonGatewayRestarting).
func IsGatewayRestarting(err error) bool {
	var rpcErr *RPCError
	if !errors.As(err, &rpcErr) {
		return false
	}
	return rpcErr.Code == ErrCodeInternalError && rpcErr.Reason() == ErrReasonGatewayRestarting
}

// StopReason identifies why Plugin.Run terminated.
type StopReason int

const (
	// StopNone indicates the plugin has not stopped.
	StopNone StopReason = iota
	// StopExit indicates the gateway sent a protocol.exit notification after handshake.
	StopExit
	// StopEOF indicates the input stream reached EOF cleanly on a frame boundary.
	StopEOF
	// StopIncompleteFrame indicates the input stream reached EOF mid-frame without a trailing newline.
	StopIncompleteFrame
	// StopFrameTooLarge indicates an incoming frame exceeded MaxFrameBytes.
	StopFrameTooLarge
	// StopParseError indicates an incoming frame contained invalid UTF-8, a UTF-8 BOM, malformed JSON, or trailing data.
	StopParseError
	// StopReadError indicates the input stream returned a non-EOF I/O error.
	StopReadError
	// StopWriterBroken indicates writing an outgoing frame failed with an underlying I/O error.
	StopWriterBroken
	// StopUnsupportedAPIVersion indicates protocol.initialize carried an unsupported apiVersion.
	StopUnsupportedAPIVersion
)

// String returns a human-readable name for the stop reason; it is safe for concurrent calls.
func (r StopReason) String() string {
	switch r {
	case StopNone:
		return "open"
	case StopExit:
		return "exit"
	case StopEOF:
		return "eof"
	case StopIncompleteFrame:
		return "incomplete_frame"
	case StopFrameTooLarge:
		return "frame_too_large"
	case StopParseError:
		return "parse_error"
	case StopReadError:
		return "read_error"
	case StopWriterBroken:
		return "writer_broken"
	case StopUnsupportedAPIVersion:
		return "unsupported_api_version"
	default:
		return fmt.Sprintf("unknown(%d)", int(r))
	}
}

// RunResult reports why Plugin.Run stopped, whether protocol.shutdown was acknowledged beforehand, and any underlying error.
type RunResult struct {
	Reason               StopReason
	ShutdownAcknowledged bool
	Err                  error
}
