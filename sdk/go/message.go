package gatewayplugin

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strconv"
	"unicode/utf8"
)

// MessageKind identifies the four valid JSON-RPC 2.0 wire message categories.
type MessageKind int

const (
	// KindRequest is a JSON-RPC request carrying an ID and a method.
	KindRequest MessageKind = iota + 1
	// KindNotification is a JSON-RPC notification carrying a method without an ID.
	KindNotification
	// KindSuccess is a JSON-RPC success response carrying an ID and a result.
	KindSuccess
	// KindError is a JSON-RPC error response carrying an ID (or null) and an error object.
	KindError
)

// String returns a human-readable name for the message kind.
func (k MessageKind) String() string {
	switch k {
	case KindRequest:
		return "request"
	case KindNotification:
		return "notification"
	case KindSuccess:
		return "success"
	case KindError:
		return "error"
	default:
		return fmt.Sprintf("unknown(%d)", int(k))
	}
}

// ErrorObject represents the JSON-RPC 2.0 error payload of an error response.
type ErrorObject struct {
	Code    int             `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data,omitempty"`
}

// Message is a classified JSON-RPC 2.0 wire frame with raw JSON preserved for ID, Params, and Result.
type Message struct {
	Kind   MessageKind
	ID     json.RawMessage
	Method string
	Params json.RawMessage
	Result json.RawMessage
	Error  *ErrorObject
}

// ErrInvalidRequestID indicates a JSON-RPC request ID violates the v1 type or range rules.
var ErrInvalidRequestID = errors.New("gatewayplugin: invalid request id")

// IntID encodes a non-negative safe integer as a raw JSON request ID.
func IntID(n int64) (json.RawMessage, error) {
	if n < MinRequestIDInt || n > MaxRequestIDInt {
		return nil, ErrInvalidRequestID
	}
	return json.RawMessage(strconv.FormatInt(n, 10)), nil
}

// StringID encodes a non-empty UTF-8 string within MaxRequestIDStringBytes as a raw JSON request ID.
func StringID(s string) (json.RawMessage, error) {
	if len(s) == 0 || len(s) > MaxRequestIDStringBytes || !utf8.ValidString(s) {
		return nil, ErrInvalidRequestID
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(s); err != nil {
		return nil, err
	}
	b := buf.Bytes()
	if len(b) > 0 && b[len(b)-1] == '\n' {
		b = b[:len(b)-1]
	}
	return json.RawMessage(b), nil
}

// NullID returns the raw JSON null literal used for error responses without a valid request ID.
func NullID() json.RawMessage {
	return json.RawMessage("null")
}

func normalizeRequestID(raw json.RawMessage) (json.RawMessage, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, ErrInvalidRequestID
	}
	switch trimmed[0] {
	case '"':
		if !utf8.Valid(trimmed) || !json.Valid(trimmed) {
			return nil, ErrInvalidRequestID
		}
		var s string
		if err := json.Unmarshal(trimmed, &s); err != nil {
			return nil, ErrInvalidRequestID
		}
		if len(s) == 0 || len(s) > MaxRequestIDStringBytes {
			return nil, ErrInvalidRequestID
		}
		return cloneBytes(trimmed), nil
	case '-', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9':
		if !json.Valid(trimmed) {
			return nil, ErrInvalidRequestID
		}
		f, err := strconv.ParseFloat(string(trimmed), 64)
		if err != nil || math.IsNaN(f) || math.IsInf(f, 0) || math.Trunc(f) != f {
			return nil, ErrInvalidRequestID
		}
		if f < float64(MinRequestIDInt) || f > float64(MaxRequestIDInt) {
			return nil, ErrInvalidRequestID
		}
		return json.RawMessage(strconv.FormatInt(int64(f), 10)), nil
	default:
		return nil, ErrInvalidRequestID
	}
}

// ValidateRequestID checks whether raw is a valid non-null v1 JSON-RPC request ID.
func ValidateRequestID(raw json.RawMessage) error {
	_, err := normalizeRequestID(raw)
	return err
}

// RequestIDKey returns a canonical map key that distinguishes integer and string IDs such as 1 and "1".
func RequestIDKey(raw json.RawMessage) (string, error) {
	norm, err := normalizeRequestID(raw)
	if err != nil {
		return "", err
	}
	if norm[0] == '"' {
		var s string
		if err := json.Unmarshal(norm, &s); err != nil {
			return "", ErrInvalidRequestID
		}
		return "s:" + s, nil
	}
	return "i:" + string(norm), nil
}

// NewRequest constructs a JSON-RPC request message.
func NewRequest(id json.RawMessage, method string, params json.RawMessage) Message {
	return Message{
		Kind:   KindRequest,
		ID:     cloneBytes(id),
		Method: method,
		Params: cloneBytes(params),
	}
}

// NewNotification constructs a JSON-RPC notification message.
func NewNotification(method string, params json.RawMessage) Message {
	return Message{
		Kind:   KindNotification,
		Method: method,
		Params: cloneBytes(params),
	}
}

// NewSuccessResponse constructs a JSON-RPC success response message.
func NewSuccessResponse(id json.RawMessage, result json.RawMessage) Message {
	return Message{
		Kind:   KindSuccess,
		ID:     cloneBytes(id),
		Result: cloneBytes(result),
	}
}

// NewErrorResponse constructs a JSON-RPC error response message, defaulting an empty ID to null.
func NewErrorResponse(id json.RawMessage, code int, message string, data json.RawMessage) Message {
	if len(bytes.TrimSpace(id)) == 0 {
		id = NullID()
	} else {
		id = cloneBytes(id)
	}
	return Message{
		Kind: KindError,
		ID:   id,
		Error: &ErrorObject{
			Code:    code,
			Message: message,
			Data:    cloneBytes(data),
		},
	}
}

type invalidEnvelope struct {
	echoID json.RawMessage
	reason string
}

func parseEnvelope(line []byte) (Message, *invalidEnvelope) {
	trimmed := bytes.TrimSpace(line)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		if len(trimmed) > 0 && trimmed[0] == '[' {
			return Message{}, &invalidEnvelope{echoID: NullID(), reason: "batch requests are not supported"}
		}
		return Message{}, &invalidEnvelope{echoID: NullID(), reason: "message must be a JSON object"}
	}

	var fields map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &fields); err != nil {
		return Message{}, &invalidEnvelope{echoID: NullID(), reason: "message must be a JSON object"}
	}

	echoID := NullID()
	rawID, hasID := fields["id"]
	var normID json.RawMessage
	if hasID {
		if id, err := normalizeRequestID(rawID); err == nil {
			normID = id
			echoID = id
		}
	}

	rawVer, hasVer := fields["jsonrpc"]
	if !hasVer || !isJSONStringEqual(rawVer, "2.0") {
		return Message{}, &invalidEnvelope{echoID: echoID, reason: `jsonrpc must be "2.0"`}
	}

	if _, hasMethod := fields["method"]; hasMethod {
		return parseMethodEnvelope(fields, hasID, normID, echoID)
	}
	return parseResponseEnvelope(fields, hasID, rawID, normID, echoID)
}

func parseMethodEnvelope(fields map[string]json.RawMessage, hasID bool, normID, echoID json.RawMessage) (Message, *invalidEnvelope) {
	if _, hasResult := fields["result"]; hasResult {
		return Message{}, &invalidEnvelope{echoID: echoID, reason: "message cannot have both method and result/error"}
	}
	if _, hasError := fields["error"]; hasError {
		return Message{}, &invalidEnvelope{echoID: echoID, reason: "message cannot have both method and result/error"}
	}

	replyID := NullID()
	if hasID {
		replyID = echoID
	}

	for k := range fields {
		switch k {
		case "jsonrpc", "id", "method", "params":
		default:
			return Message{}, &invalidEnvelope{echoID: replyID, reason: "unknown top-level field: " + k}
		}
	}

	method, ok := decodeJSONString(fields["method"])
	if !ok || !MethodRegexp.MatchString(method) {
		return Message{}, &invalidEnvelope{echoID: replyID, reason: "invalid method name"}
	}

	var params json.RawMessage
	if rawParams, hasParams := fields["params"]; hasParams {
		trimmedParams := bytes.TrimSpace(rawParams)
		if len(trimmedParams) == 0 || trimmedParams[0] != '{' {
			return Message{}, &invalidEnvelope{echoID: replyID, reason: "params must be a JSON object"}
		}
		params = cloneBytes(trimmedParams)
	}

	if hasID {
		if normID == nil {
			return Message{}, &invalidEnvelope{echoID: echoID, reason: "invalid request id"}
		}
		return Message{
			Kind:   KindRequest,
			ID:     cloneBytes(normID),
			Method: method,
			Params: params,
		}, nil
	}

	return Message{
		Kind:   KindNotification,
		Method: method,
		Params: params,
	}, nil
}

func parseResponseEnvelope(fields map[string]json.RawMessage, hasID bool, rawID, normID, echoID json.RawMessage) (Message, *invalidEnvelope) {
	rawResult, hasResult := fields["result"]
	rawError, hasError := fields["error"]
	if hasResult && hasError {
		return Message{}, &invalidEnvelope{echoID: echoID, reason: "response cannot have both result and error"}
	}
	if !hasResult && !hasError {
		return Message{}, &invalidEnvelope{echoID: echoID, reason: "message must contain method, result, or error"}
	}

	if hasResult {
		for k := range fields {
			if k != "jsonrpc" && k != "id" && k != "result" {
				return Message{}, &invalidEnvelope{echoID: echoID, reason: "unknown top-level field: " + k}
			}
		}
		if !hasID || normID == nil {
			return Message{}, &invalidEnvelope{echoID: echoID, reason: "invalid success response id"}
		}
		return Message{
			Kind:   KindSuccess,
			ID:     cloneBytes(normID),
			Result: cloneBytes(bytes.TrimSpace(rawResult)),
		}, nil
	}

	for k := range fields {
		if k != "jsonrpc" && k != "id" && k != "error" {
			return Message{}, &invalidEnvelope{echoID: echoID, reason: "unknown top-level field: " + k}
		}
	}
	if !hasID {
		return Message{}, &invalidEnvelope{echoID: echoID, reason: "error response requires id"}
	}
	trimmedID := bytes.TrimSpace(rawID)
	var errID json.RawMessage
	if isJSONNull(trimmedID) {
		errID = NullID()
	} else if normID != nil {
		errID = cloneBytes(normID)
	} else {
		return Message{}, &invalidEnvelope{echoID: echoID, reason: "invalid error response id"}
	}

	errObj, ok := parseErrorObject(rawError)
	if !ok {
		return Message{}, &invalidEnvelope{echoID: echoID, reason: "invalid error object"}
	}
	return Message{
		Kind:  KindError,
		ID:    errID,
		Error: errObj,
	}, nil
}

func parseErrorObject(raw json.RawMessage) (*ErrorObject, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return nil, false
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &fields); err != nil {
		return nil, false
	}
	rawCode, hasCode := fields["code"]
	if !hasCode {
		return nil, false
	}
	code, ok := decodeJSONInt(rawCode)
	if !ok {
		return nil, false
	}
	rawMsg, hasMsg := fields["message"]
	if !hasMsg {
		return nil, false
	}
	msg, ok := decodeJSONString(rawMsg)
	if !ok {
		return nil, false
	}
	var data json.RawMessage
	if rawData, hasData := fields["data"]; hasData {
		data = cloneBytes(bytes.TrimSpace(rawData))
	}
	return &ErrorObject{
		Code:    code,
		Message: msg,
		Data:    data,
	}, true
}

func decodeJSONString(raw json.RawMessage) (string, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '"' {
		return "", false
	}
	var s string
	if err := json.Unmarshal(trimmed, &s); err != nil {
		return "", false
	}
	return s, true
}

func isJSONStringEqual(raw json.RawMessage, want string) bool {
	s, ok := decodeJSONString(raw)
	return ok && s == want
}

func isJSONNull(raw json.RawMessage) bool {
	return bytes.Equal(bytes.TrimSpace(raw), []byte("null"))
}

func decodeJSONInt(raw json.RawMessage) (int, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return 0, false
	}
	start := 0
	if trimmed[0] == '-' {
		if len(trimmed) == 1 {
			return 0, false
		}
		start = 1
	}
	for _, b := range trimmed[start:] {
		if b < '0' || b > '9' {
			return 0, false
		}
	}
	n, err := strconv.ParseInt(string(trimmed), 10, 64)
	if err != nil || n < math.MinInt || n > math.MaxInt {
		return 0, false
	}
	return int(n), true
}

func cloneBytes(b []byte) []byte {
	if len(b) == 0 {
		return nil
	}
	out := make([]byte, len(b))
	copy(out, b)
	return out
}
