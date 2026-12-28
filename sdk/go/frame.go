package gatewayplugin

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sync"
	"unicode/utf8"
)

// CloseReason describes why a FrameReader stopped reading frames.
type CloseReason int

const (
	// CloseNone indicates the reader has not stopped.
	CloseNone CloseReason = iota
	// CloseEOF indicates the input stream ended cleanly on a frame boundary.
	CloseEOF
	// CloseIncompleteFrame indicates the input stream ended mid-frame without a trailing newline.
	CloseIncompleteFrame
	// CloseFrameTooLarge indicates a frame exceeded MaxFrameBytes.
	CloseFrameTooLarge
	// CloseParseError indicates a frame contained invalid UTF-8, a UTF-8 BOM, malformed JSON, or trailing data.
	CloseParseError
	// CloseReadError indicates the underlying io.Reader returned a non-EOF error.
	CloseReadError
)

// String returns a human-readable name for the close reason.
func (r CloseReason) String() string {
	switch r {
	case CloseNone:
		return "open"
	case CloseEOF:
		return "eof"
	case CloseIncompleteFrame:
		return "incomplete_frame"
	case CloseFrameTooLarge:
		return "frame_too_large"
	case CloseParseError:
		return "parse_error"
	case CloseReadError:
		return "read_error"
	default:
		return fmt.Sprintf("unknown(%d)", int(r))
	}
}

// Sentinel errors returned by FrameReader and FrameWriter.
var (
	// ErrIncompleteFrame indicates the input stream closed mid-frame without a trailing newline.
	ErrIncompleteFrame = errors.New("gatewayplugin: incomplete frame at EOF")
	// ErrFrameTooLarge indicates an incoming or outgoing frame exceeded MaxFrameBytes.
	ErrFrameTooLarge = errors.New("gatewayplugin: frame exceeds maxFrameBytes")
	// ErrParseError indicates an incoming frame contained malformed JSON, a UTF-8 BOM, or trailing data.
	ErrParseError = errors.New("gatewayplugin: malformed JSON frame")
	// ErrInvalidUTF8 indicates an incoming or outgoing frame contained invalid UTF-8 bytes.
	ErrInvalidUTF8 = errors.New("gatewayplugin: invalid UTF-8")
	// ErrInvalidMessage indicates an outgoing Message failed validation or could not be encoded as JSON.
	ErrInvalidMessage = errors.New("gatewayplugin: invalid message")
	// ErrWriterBroken indicates the underlying io.Writer failed on a previous write and can no longer be used.
	ErrWriterBroken = errors.New("gatewayplugin: frame writer is broken")
)

// StreamError reports why a FrameReader stopped reading frames.
type StreamError struct {
	Reason CloseReason
	Err    error
}

// Error returns a formatted description of the stream termination reason.
func (e *StreamError) Error() string {
	if e.Err != nil {
		return fmt.Sprintf("gatewayplugin: stream closed (%s): %v", e.Reason, e.Err)
	}
	return fmt.Sprintf("gatewayplugin: stream closed (%s)", e.Reason)
}

// Unwrap returns the underlying sentinel or I/O error.
func (e *StreamError) Unwrap() error {
	return e.Err
}

// Is reports whether target matches the underlying error or ErrParseError for invalid UTF-8 frames.
func (e *StreamError) Is(target error) bool {
	if e.Reason == CloseParseError && target == ErrParseError {
		return true
	}
	return false
}

// FrameWriter encodes and writes single-line NDJSON frames safely from multiple goroutines.
type FrameWriter struct {
	mu        sync.Mutex
	out       io.Writer
	brokenErr error
}

// NewFrameWriter creates a FrameWriter that writes NDJSON frames to w.
func NewFrameWriter(w io.Writer) *FrameWriter {
	return &FrameWriter{out: w}
}

// WriteMessage validates, encodes, and writes msg as a single UTF-8 JSON line terminated by '\n'.
// Frames that fail validation, cannot be encoded, or exceed MaxFrameBytes return an error without writing any bytes or breaking the stream.
func (w *FrameWriter) WriteMessage(msg Message) error {
	encoded, err := encodeMessage(msg)
	if err != nil {
		return err
	}

	w.mu.Lock()
	defer w.mu.Unlock()

	if w.brokenErr != nil {
		return w.brokenErr
	}

	written := 0
	for written < len(encoded) {
		n, writeErr := w.out.Write(encoded[written:])
		written += n
		if writeErr != nil {
			w.brokenErr = fmt.Errorf("%w: %w", ErrWriterBroken, writeErr)
			return w.brokenErr
		}
		if n == 0 {
			w.brokenErr = fmt.Errorf("%w: %w", ErrWriterBroken, io.ErrShortWrite)
			return w.brokenErr
		}
	}
	return nil
}

// Err returns the fatal write error if the writer is broken, or nil while healthy.
func (w *FrameWriter) Err() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.brokenErr
}

type wireRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type wireNotification struct {
	JSONRPC string          `json:"jsonrpc"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type wireSuccess struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  json.RawMessage `json:"result"`
}

type wireError struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Error   *ErrorObject    `json:"error"`
}

func encodeMessage(msg Message) ([]byte, error) {
	var wire any
	switch msg.Kind {
	case KindRequest:
		id, err := normalizeRequestID(msg.ID)
		if err != nil {
			return nil, fmt.Errorf("%w: %w", ErrInvalidMessage, err)
		}
		if !utf8.ValidString(msg.Method) || !MethodRegexp.MatchString(msg.Method) {
			return nil, fmt.Errorf("%w: invalid method name", ErrInvalidMessage)
		}
		params, err := validateOptionalParams(msg.Params)
		if err != nil {
			return nil, err
		}
		wire = wireRequest{
			JSONRPC: "2.0",
			ID:      id,
			Method:  msg.Method,
			Params:  params,
		}
	case KindNotification:
		if len(bytes.TrimSpace(msg.ID)) != 0 {
			return nil, fmt.Errorf("%w: notification must not have id", ErrInvalidMessage)
		}
		if !utf8.ValidString(msg.Method) || !MethodRegexp.MatchString(msg.Method) {
			return nil, fmt.Errorf("%w: invalid method name", ErrInvalidMessage)
		}
		params, err := validateOptionalParams(msg.Params)
		if err != nil {
			return nil, err
		}
		wire = wireNotification{
			JSONRPC: "2.0",
			Method:  msg.Method,
			Params:  params,
		}
	case KindSuccess:
		id, err := normalizeRequestID(msg.ID)
		if err != nil {
			return nil, fmt.Errorf("%w: %w", ErrInvalidMessage, err)
		}
		result, err := validateRawJSON(msg.Result, "result")
		if err != nil {
			return nil, err
		}
		wire = wireSuccess{
			JSONRPC: "2.0",
			ID:      id,
			Result:  result,
		}
	case KindError:
		trimmedID := bytes.TrimSpace(msg.ID)
		wireID := trimmedID
		if !isJSONNull(trimmedID) {
			id, err := normalizeRequestID(trimmedID)
			if err != nil {
				return nil, fmt.Errorf("%w: %w", ErrInvalidMessage, err)
			}
			wireID = id
		}
		if msg.Error == nil {
			return nil, fmt.Errorf("%w: error response requires error object", ErrInvalidMessage)
		}
		if !utf8.ValidString(msg.Error.Message) {
			return nil, fmt.Errorf("%w: %w", ErrInvalidMessage, ErrInvalidUTF8)
		}
		var data json.RawMessage
		if len(bytes.TrimSpace(msg.Error.Data)) > 0 {
			var err error
			data, err = validateRawJSON(msg.Error.Data, "error.data")
			if err != nil {
				return nil, err
			}
		}
		wire = wireError{
			JSONRPC: "2.0",
			ID:      wireID,
			Error: &ErrorObject{
				Code:    msg.Error.Code,
				Message: msg.Error.Message,
				Data:    data,
			},
		}
	default:
		return nil, fmt.Errorf("%w: unknown message kind %d", ErrInvalidMessage, msg.Kind)
	}

	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(wire); err != nil {
		return nil, fmt.Errorf("%w: %w", ErrInvalidMessage, err)
	}
	encoded := buf.Bytes()
	if len(encoded) == 0 || encoded[len(encoded)-1] != '\n' {
		return nil, fmt.Errorf("%w: missing trailing newline", ErrInvalidMessage)
	}
	payload := encoded[:len(encoded)-1]
	if !utf8.Valid(payload) {
		return nil, fmt.Errorf("%w: %w", ErrInvalidMessage, ErrInvalidUTF8)
	}
	if bytes.IndexByte(payload, '\n') >= 0 {
		return nil, fmt.Errorf("%w: encoded frame contains newline", ErrInvalidMessage)
	}
	if len(payload) > MaxFrameBytes {
		return nil, ErrFrameTooLarge
	}
	return encoded, nil
}

func validateOptionalParams(raw json.RawMessage) (json.RawMessage, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, nil
	}
	if !utf8.Valid(trimmed) {
		return nil, fmt.Errorf("%w: %w", ErrInvalidMessage, ErrInvalidUTF8)
	}
	if !json.Valid(trimmed) || trimmed[0] != '{' {
		return nil, fmt.Errorf("%w: params must be a JSON object", ErrInvalidMessage)
	}
	return trimmed, nil
}

func validateRawJSON(raw json.RawMessage, field string) (json.RawMessage, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, fmt.Errorf("%w: %s is required", ErrInvalidMessage, field)
	}
	if !utf8.Valid(trimmed) {
		return nil, fmt.Errorf("%w: %w", ErrInvalidMessage, ErrInvalidUTF8)
	}
	if !json.Valid(trimmed) {
		return nil, fmt.Errorf("%w: %s is not valid JSON", ErrInvalidMessage, field)
	}
	return trimmed, nil
}

var utf8BOM = []byte{0xEF, 0xBB, 0xBF}

const readChunkSize = 32 * 1024

// FrameReader reads and classifies NDJSON frames from an io.Reader.
// When a non-nil FrameWriter is supplied, FrameReader automatically replies with -32700 (PARSE_ERROR) before closing on malformed JSON or invalid UTF-8, and replies with -32600 (INVALID_REQUEST) while keeping the stream open on invalid JSON-RPC 2.0 envelopes; callers must not send duplicate replies for those cases.
type FrameReader struct {
	in         io.Reader
	reply      *FrameWriter
	readBuf    []byte
	pending    []byte
	pendingEOF bool
	pendingErr error

	closed      bool
	closeReason CloseReason
	closeErr    error
}

// NewFrameReader creates a FrameReader that reads frames from r and sends automatic -32700 and -32600 replies to reply when non-nil.
func NewFrameReader(r io.Reader, reply *FrameWriter) *FrameReader {
	return &FrameReader{
		in:      r,
		reply:   reply,
		readBuf: make([]byte, readChunkSize),
	}
}

// ReadMessage returns the next valid classified Message, or a *StreamError once the stream terminates.
// Empty and whitespace-only lines are skipped; invalid JSON-RPC envelopes receive an automatic -32600 reply and reading continues; malformed JSON or invalid UTF-8 receives a best-effort -32700 reply before closing; oversized frames and half-frame EOF close without replying.
func (r *FrameReader) ReadMessage() (Message, error) {
	if r.closed {
		return Message{}, r.closeErr
	}

	for {
		line, err := r.readLine()
		if err != nil {
			return Message{}, err
		}
		if isBlankLine(line) {
			continue
		}
		if !utf8.Valid(line) {
			r.sendErrorReply(NullID(), ErrCodeParseError, "Invalid UTF-8")
			return Message{}, r.fail(CloseParseError, ErrInvalidUTF8)
		}
		if bytes.HasPrefix(line, utf8BOM) || !json.Valid(line) {
			r.sendErrorReply(NullID(), ErrCodeParseError, "Parse error")
			return Message{}, r.fail(CloseParseError, ErrParseError)
		}

		msg, invalid := parseEnvelope(line)
		if invalid != nil {
			r.sendErrorReply(invalid.echoID, ErrCodeInvalidRequest, invalid.reason)
			continue
		}
		return msg, nil
	}
}

// CloseReason returns the terminal reason once the reader has stopped, or CloseNone while open.
func (r *FrameReader) CloseReason() CloseReason {
	return r.closeReason
}

// Err returns the terminal *StreamError once the reader has stopped, or nil while open.
func (r *FrameReader) Err() error {
	return r.closeErr
}

func (r *FrameReader) fail(reason CloseReason, err error) error {
	r.closed = true
	r.closeReason = reason
	r.closeErr = &StreamError{Reason: reason, Err: err}
	r.pending = nil
	return r.closeErr
}

func (r *FrameReader) sendErrorReply(id json.RawMessage, code int, message string) {
	if r.reply == nil {
		return
	}
	_ = r.reply.WriteMessage(NewErrorResponse(id, code, message, nil))
}

func (r *FrameReader) readLine() ([]byte, error) {
	var line []byte
	for {
		if len(r.pending) == 0 {
			if r.pendingErr != nil {
				err := r.pendingErr
				r.pendingErr = nil
				return nil, r.fail(CloseReadError, err)
			}
			if r.pendingEOF {
				if len(line) > 0 {
					return nil, r.fail(CloseIncompleteFrame, ErrIncompleteFrame)
				}
				return nil, r.fail(CloseEOF, io.EOF)
			}

			n, err := r.in.Read(r.readBuf)
			if n > 0 {
				r.pending = r.readBuf[:n]
			}
			if err != nil {
				if errors.Is(err, io.EOF) {
					r.pendingEOF = true
				} else {
					r.pendingErr = err
				}
			}
			if n == 0 {
				continue
			}
		}

		chunk := r.pending
		if idx := bytes.IndexByte(chunk, '\n'); idx >= 0 {
			total := len(line) + idx
			if total > MaxFrameBytes {
				hasTrailingCR := total == MaxFrameBytes+1 && ((idx > 0 && chunk[idx-1] == '\r') || (idx == 0 && len(line) > 0 && line[len(line)-1] == '\r'))
				if !hasTrailingCR {
					return nil, r.fail(CloseFrameTooLarge, ErrFrameTooLarge)
				}
			}
			line = append(line, chunk[:idx]...)
			r.pending = chunk[idx+1:]
			if len(line) > 0 && line[len(line)-1] == '\r' {
				line = line[:len(line)-1]
			}
			return line, nil
		}

		total := len(line) + len(chunk)
		if total > MaxFrameBytes {
			if total == MaxFrameBytes+1 && chunk[len(chunk)-1] == '\r' {
				line = append(line, chunk...)
				r.pending = nil
				continue
			}
			return nil, r.fail(CloseFrameTooLarge, ErrFrameTooLarge)
		}
		line = append(line, chunk...)
		r.pending = nil
	}
}

func isBlankLine(line []byte) bool {
	for _, b := range line {
		if b != ' ' && b != '\t' && b != '\r' {
			return false
		}
	}
	return true
}
