// Package gatewayplugin implements the Fleetherd Gateway Plugin v1 wire protocol.
package gatewayplugin

import (
	"regexp"
	"time"
)

// APIVersion is the major version of the Gateway Plugin v1 wire protocol.
const APIVersion = 1

// Framing constants define the NDJSON wire format and frame size limit.
const (
	// FramingFormat is the wire framing format name.
	FramingFormat = "ndjson"
	// FramingEncoding is the required character encoding for wire frames.
	FramingEncoding = "utf-8"
	// FrameDelimiter is the single-byte line delimiter terminating each frame.
	FrameDelimiter = "\n"
	// MaxFrameBytes is the maximum UTF-8 byte length of a single frame excluding the trailing newline and optional carriage return.
	MaxFrameBytes = 1 << 20
)

// Request ID bounds constrain valid JSON-RPC request identifiers.
const (
	// MaxRequestIDStringBytes is the maximum UTF-8 byte length of a string request ID.
	MaxRequestIDStringBytes = 128
	// MinRequestIDInt is the minimum allowed integer request ID.
	MinRequestIDInt int64 = 0
	// MaxRequestIDInt is the maximum allowed integer request ID (2^53 - 1).
	MaxRequestIDInt int64 = 9007199254740991
)

// Protocol timeout durations match the v1 specification defaults.
const (
	// HandshakeTimeout is the default timeout for the initial protocol.initialize handshake.
	HandshakeTimeout = 10_000 * time.Millisecond
	// DefaultRequestTimeout is the default timeout for ordinary JSON-RPC requests.
	DefaultRequestTimeout = 30_000 * time.Millisecond
	// ShutdownTimeout is the default timeout for protocol.shutdown.
	ShutdownTimeout = 5_000 * time.Millisecond
	// ExitGraceTimeout is the grace period after protocol.exit before forced termination.
	ExitGraceTimeout = 2_000 * time.Millisecond
)

// Regular expression patterns define valid identifiers in the v1 wire protocol.
const (
	// PluginIDPattern matches a valid gateway plugin identifier.
	PluginIDPattern = `^[a-z][a-z0-9-]{1,40}$`
	// CapabilityPattern matches a valid lowercase dot-separated capability name.
	CapabilityPattern = `^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$`
	// MethodPattern matches a valid lowercase dot-separated RPC method or notification name with at least two segments.
	MethodPattern = `^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$`
)

// Compiled regular expressions for validating protocol identifiers.
var (
	// PluginIDRegexp is the compiled form of PluginIDPattern.
	PluginIDRegexp = regexp.MustCompile(PluginIDPattern)
	// CapabilityRegexp is the compiled form of CapabilityPattern.
	CapabilityRegexp = regexp.MustCompile(CapabilityPattern)
	// MethodRegexp is the compiled form of MethodPattern.
	MethodRegexp = regexp.MustCompile(MethodPattern)
)

// Built-in v1 wire-control method and notification names.
const (
	// MethodInitialize is the gateway-to-plugin handshake request method.
	MethodInitialize = "protocol.initialize"
	// MethodInitialized is the gateway-to-plugin handshake completion notification.
	MethodInitialized = "protocol.initialized"
	// MethodPing is the bidirectional health-check and echo method.
	MethodPing = "protocol.ping"
	// MethodCancel is the bidirectional in-flight request cancellation notification.
	MethodCancel = "protocol.cancel"
	// MethodShutdown is the graceful shutdown request method.
	MethodShutdown = "protocol.shutdown"
	// MethodExit is the process exit notification.
	MethodExit = "protocol.exit"
)

// Retryability describes whether a failed RPC call may be retried.
type Retryability string

// Retryability values defined by the Gateway Plugin v1 specification.
const (
	// RetryNo indicates the request must not be retried without changing the call.
	RetryNo Retryability = "no"
	// RetryYes indicates the request may be retried after appropriate backoff or readiness.
	RetryYes Retryability = "yes"
	// RetryIdempotentOnly indicates only idempotent requests may be retried safely.
	RetryIdempotentOnly Retryability = "idempotent_only"
	// RetryReconcileFirst indicates callers must query operation state before retrying.
	RetryReconcileFirst Retryability = "reconcile_first"
)

// Standard JSON-RPC 2.0 and Gateway Plugin v1 error codes.
const (
	// ErrCodeParseError indicates invalid UTF-8 or malformed JSON syntax.
	ErrCodeParseError = -32700
	// ErrCodeInvalidRequest indicates an invalid JSON-RPC 2.0 envelope, batch array, bad ID, or unknown top-level field.
	ErrCodeInvalidRequest = -32600
	// ErrCodeMethodNotFound indicates the requested method is unknown or unimplemented.
	ErrCodeMethodNotFound = -32601
	// ErrCodeInvalidParams indicates request params failed validation.
	ErrCodeInvalidParams = -32602
	// ErrCodeInternalError indicates an unexpected internal failure on the receiver.
	ErrCodeInternalError = -32603
	// ErrCodeRequestCancelled indicates the request was cancelled before producing a result.
	ErrCodeRequestCancelled = -32800
	// ErrCodeNotInitialized indicates a request arrived before the handshake completed.
	ErrCodeNotInitialized = -32001
	// ErrCodeRequestTimeout indicates the caller timed out waiting for a response.
	ErrCodeRequestTimeout = -32002
	// ErrCodeOutcomeUnknown indicates a side-effecting request may or may not have committed.
	ErrCodeOutcomeUnknown = -32003
	// ErrCodeConnectionClosed indicates the transport closed while a request was in flight.
	ErrCodeConnectionClosed = -32004
	// ErrCodeCapabilityUnavailable indicates a required capability is missing or ungranted.
	ErrCodeCapabilityUnavailable = -32005
	// ErrCodeUnsupportedAPIVersion indicates the peer's apiVersion is not supported.
	ErrCodeUnsupportedAPIVersion = -32006
	// ErrCodeIdentityMismatch indicates the plugin reported an unexpected pluginId during handshake.
	ErrCodeIdentityMismatch = -32007
	// ErrCodePermissionDenied indicates the caller lacks permission for the requested resource or action.
	ErrCodePermissionDenied = -32008
	// ErrCodeRateLimited indicates the caller exceeded a rate or concurrency limit.
	ErrCodeRateLimited = -32009
)

// ErrorSpec pairs a protocol error name with its numeric code and retryability rule.
type ErrorSpec struct {
	Name      string
	Code      int
	Retryable Retryability
}

var errorSpecs = []ErrorSpec{
	{Name: "PARSE_ERROR", Code: ErrCodeParseError, Retryable: RetryNo},
	{Name: "INVALID_REQUEST", Code: ErrCodeInvalidRequest, Retryable: RetryNo},
	{Name: "METHOD_NOT_FOUND", Code: ErrCodeMethodNotFound, Retryable: RetryNo},
	{Name: "INVALID_PARAMS", Code: ErrCodeInvalidParams, Retryable: RetryNo},
	{Name: "INTERNAL_ERROR", Code: ErrCodeInternalError, Retryable: RetryIdempotentOnly},
	{Name: "REQUEST_CANCELLED", Code: ErrCodeRequestCancelled, Retryable: RetryNo},
	{Name: "NOT_INITIALIZED", Code: ErrCodeNotInitialized, Retryable: RetryYes},
	{Name: "REQUEST_TIMEOUT", Code: ErrCodeRequestTimeout, Retryable: RetryIdempotentOnly},
	{Name: "OUTCOME_UNKNOWN", Code: ErrCodeOutcomeUnknown, Retryable: RetryReconcileFirst},
	{Name: "CONNECTION_CLOSED", Code: ErrCodeConnectionClosed, Retryable: RetryReconcileFirst},
	{Name: "CAPABILITY_UNAVAILABLE", Code: ErrCodeCapabilityUnavailable, Retryable: RetryNo},
	{Name: "UNSUPPORTED_API_VERSION", Code: ErrCodeUnsupportedAPIVersion, Retryable: RetryNo},
	{Name: "IDENTITY_MISMATCH", Code: ErrCodeIdentityMismatch, Retryable: RetryNo},
	{Name: "PERMISSION_DENIED", Code: ErrCodePermissionDenied, Retryable: RetryNo},
	{Name: "RATE_LIMITED", Code: ErrCodeRateLimited, Retryable: RetryYes},
}

// ErrorSpecs returns a copy of all v1 protocol error specifications.
func ErrorSpecs() []ErrorSpec {
	out := make([]ErrorSpec, len(errorSpecs))
	copy(out, errorSpecs)
	return out
}

// ErrorSpecByName looks up a protocol error specification by its canonical name.
func ErrorSpecByName(name string) (ErrorSpec, bool) {
	for _, spec := range errorSpecs {
		if spec.Name == name {
			return spec, true
		}
	}
	return ErrorSpec{}, false
}

// ErrorSpecByCode looks up a protocol error specification by its numeric error code.
func ErrorSpecByCode(code int) (ErrorSpec, bool) {
	for _, spec := range errorSpecs {
		if spec.Code == code {
			return spec, true
		}
	}
	return ErrorSpec{}, false
}
