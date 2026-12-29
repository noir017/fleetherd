package gatewayplugin

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"sync"
)

const (
	// MethodViewsStream is the gateway-to-plugin request method negotiating a bounded view data stream.
	MethodViewsStream = "views.stream"
	// MaxViewStreamFrameBytes is the hard ceiling for a single length-prefixed frame (16 MiB).
	MaxViewStreamFrameBytes = 16 * 1024 * 1024
)

// ErrViewStreamFrameTooLarge is returned when a frame exceeds the allowed byte ceiling.
var ErrViewStreamFrameTooLarge = errors.New("gatewayplugin: view stream frame exceeds maximum size")

// ViewStreamRequest is the payload sent by the gateway for views.stream.
type ViewStreamRequest struct {
	Instance string          `json:"instance"`
	View     string          `json:"view"`
	StreamID string          `json:"streamId"`
	Purpose  string          `json:"purpose"`
	Mode     string          `json:"mode"`
	Channel  string          `json:"channel"`
	Params   json.RawMessage `json:"params,omitempty"`
	Context  ViewContext     `json:"context"`
}

// ViewStreamResponse is the payload returned by a plugin for views.stream.
type ViewStreamResponse struct {
	OK            bool   `json:"ok"`
	Filename      string `json:"filename,omitempty"`
	ContentType   string `json:"contentType,omitempty"`
	MaxBytes      int64  `json:"maxBytes,omitempty"`
	MaxFrameBytes int    `json:"maxFrameBytes,omitempty"`
	DropPolicy    string `json:"dropPolicy,omitempty"`
}

// ViewStreamHandler handles a views.stream negotiation request from an open view instance.
type ViewStreamHandler func(ctx context.Context, req ViewStreamRequest) (ViewStreamResponse, error)

// ViewStreamConn wraps a dataSocket net.Conn with 4-byte big-endian length-prefixed binary framing.
type ViewStreamConn struct {
	conn          net.Conn
	maxFrameBytes int
	rmu           sync.Mutex
	wmu           sync.Mutex
}

// NewViewStreamConn wraps an already-connected data channel net.Conn with length-prefixed framing.
func NewViewStreamConn(conn net.Conn, maxFrameBytes int) *ViewStreamConn {
	if maxFrameBytes <= 0 || maxFrameBytes > MaxViewStreamFrameBytes {
		maxFrameBytes = MaxViewStreamFrameBytes
	}
	return &ViewStreamConn{
		conn:          conn,
		maxFrameBytes: maxFrameBytes,
	}
}

// HandleViewStream registers a views.stream handler receiving parsed ViewStreamRequest.
func (p *Plugin) HandleViewStream(handler ViewStreamHandler) error {
	if handler == nil {
		return errors.New("gatewayplugin: view stream handler must not be nil")
	}
	return p.Handle(MethodViewsStream, func(ctx context.Context, raw json.RawMessage) (any, error) {
		var req ViewStreamRequest
		if err := json.Unmarshal(raw, &req); err != nil {
			return nil, NewRPCError(ErrCodeInvalidParams, "invalid views.stream params", nil)
		}
		if req.Instance == "" || req.View == "" || req.StreamID == "" || req.Purpose == "" || req.Channel == "" {
			return nil, NewRPCError(ErrCodeInvalidParams, "views.stream requires instance, view, streamId, purpose, and channel", nil)
		}
		return handler(ctx, req)
	})
}

// DialViewStream connects to the gateway's dataSocket for channel and returns a framed ViewStreamConn.
func (p *Plugin) DialViewStream(ctx context.Context, channel string, maxFrameBytes int) (*ViewStreamConn, error) {
	conn, err := p.DialDataChannel(ctx, channel)
	if err != nil {
		return nil, err
	}
	return NewViewStreamConn(conn, maxFrameBytes), nil
}

// ReadFrame reads one 4-byte big-endian length-prefixed binary frame.
func (c *ViewStreamConn) ReadFrame() ([]byte, error) {
	c.rmu.Lock()
	defer c.rmu.Unlock()

	var hdr [4]byte
	if _, err := io.ReadFull(c.conn, hdr[:]); err != nil {
		return nil, err
	}
	length := binary.BigEndian.Uint32(hdr[:])
	if uint64(length) > uint64(c.maxFrameBytes) {
		return nil, fmt.Errorf("%w (%d > %d)", ErrViewStreamFrameTooLarge, length, c.maxFrameBytes)
	}
	buf := make([]byte, length)
	if length > 0 {
		if _, err := io.ReadFull(c.conn, buf); err != nil {
			return nil, err
		}
	}
	return buf, nil
}

// WriteFrame writes one 4-byte big-endian length-prefixed binary frame.
func (c *ViewStreamConn) WriteFrame(payload []byte) error {
	if len(payload) > c.maxFrameBytes {
		return fmt.Errorf("%w (%d > %d)", ErrViewStreamFrameTooLarge, len(payload), c.maxFrameBytes)
	}
	c.wmu.Lock()
	defer c.wmu.Unlock()

	var hdr [4]byte
	binary.BigEndian.PutUint32(hdr[:], uint32(len(payload)))
	if err := writeAll(c.conn, hdr[:]); err != nil {
		return err
	}
	if len(payload) > 0 {
		if err := writeAll(c.conn, payload); err != nil {
			return err
		}
	}
	return nil
}

// CloseWrite half-closes the write side when supported by the underlying connection.
func (c *ViewStreamConn) CloseWrite() error {
	if cw, ok := c.conn.(interface{ CloseWrite() error }); ok {
		return cw.CloseWrite()
	}
	return nil
}

// Abort signals an abnormal stream termination (e.g., mid-stream integrity failure) by writing a
// deliberately truncated frame header before closing, so the gateway destroys the downstream response.
func (c *ViewStreamConn) Abort() error {
	c.wmu.Lock()
	defer c.wmu.Unlock()
	var partial [4]byte
	binary.BigEndian.PutUint32(partial[:], 1)
	_ = writeAll(c.conn, partial[:])
	return c.conn.Close()
}

// Close closes the underlying data channel connection.
func (c *ViewStreamConn) Close() error {
	return c.conn.Close()
}

func writeAll(w io.Writer, data []byte) error {
	for len(data) > 0 {
		n, err := w.Write(data)
		if err != nil {
			return err
		}
		if n == 0 {
			return io.ErrShortWrite
		}
		data = data[n:]
	}
	return nil
}
