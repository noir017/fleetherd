package gatewayplugin

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"strings"
	"time"
)

const (
	// CapabilityHostsForward grants access to operator-configured remote host port forwarding.
	CapabilityHostsForward = "hosts.forward"
	// MethodHostsOpen requests a single-use data channel bridged to a configured remote host target.
	MethodHostsOpen = "hosts.open"

	maxDataChannelHandshakeLineBytes = 16 * 1024
)

// ErrDataSocketUnavailable is returned when the gateway did not supply a dataSocket path.
var ErrDataSocketUnavailable = errors.New("gatewayplugin: dataSocket is not available")

// DataChannelError is returned when the gateway rejects a data channel handshake.
type DataChannelError struct {
	Code string
}

func (e *DataChannelError) Error() string {
	if e.Code == "" {
		return "gatewayplugin: data channel handshake rejected"
	}
	return fmt.Sprintf("gatewayplugin: data channel handshake rejected: %s", e.Code)
}

// HostsOpenParams selects an operator-configured list setting item to forward through its host.
type HostsOpenParams struct {
	Setting string `json:"setting"`
	Item    string `json:"item"`
}

// HostsOpenResult is the response from hosts.open containing a single-use data channel token.
type HostsOpenResult struct {
	Channel string `json:"channel"`
}

type dataChannelHandshakeRequest struct {
	Channel string `json:"channel"`
}

type dataChannelHandshakeAck struct {
	OK    bool   `json:"ok"`
	Error string `json:"error,omitempty"`
}

// bufferedConn wraps a net.Conn so bytes already buffered by bufio.Reader after the NDJSON
// handshake ack are returned before reading directly from the underlying connection.
type bufferedConn struct {
	net.Conn
	br *bufio.Reader
}

func (c *bufferedConn) Read(p []byte) (int, error) {
	if c.br != nil {
		if c.br.Buffered() > 0 {
			return c.br.Read(p)
		}
		c.br = nil
	}
	return c.Conn.Read(p)
}

// CloseWrite forwards half-close to the underlying Unix connection when supported.
func (c *bufferedConn) CloseWrite() error {
	if cw, ok := c.Conn.(interface{ CloseWrite() error }); ok {
		return cw.CloseWrite()
	}
	return errors.New("gatewayplugin: underlying connection does not support CloseWrite")
}

// DialDataChannel connects to a gateway plugin dataSocket, completes the single-line JSON
// channel handshake, and returns a raw bidirectional net.Conn for bulk/binary streaming.
func DialDataChannel(ctx context.Context, socketPath, channel string) (net.Conn, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if strings.TrimSpace(socketPath) == "" {
		return nil, ErrDataSocketUnavailable
	}
	if strings.TrimSpace(channel) == "" {
		return nil, errors.New("gatewayplugin: channel token must not be empty")
	}

	var dialer net.Dialer
	conn, err := dialer.DialContext(ctx, "unix", socketPath)
	if err != nil {
		return nil, err
	}

	done := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			_ = conn.Close()
		case <-done:
		}
	}()
	cleanupCancel := func() {
		close(done)
	}

	if deadline, ok := ctx.Deadline(); ok {
		if err := conn.SetDeadline(deadline); err != nil {
			cleanupCancel()
			_ = conn.Close()
			return nil, err
		}
	}

	reqLine, err := json.Marshal(dataChannelHandshakeRequest{Channel: channel})
	if err != nil {
		cleanupCancel()
		_ = conn.Close()
		return nil, err
	}
	reqLine = append(reqLine, '\n')
	if _, err := conn.Write(reqLine); err != nil {
		cleanupCancel()
		_ = conn.Close()
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, err
	}

	br := bufio.NewReader(conn)
	line, err := readHandshakeLine(br, maxDataChannelHandshakeLineBytes)
	if err != nil {
		cleanupCancel()
		_ = conn.Close()
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, err
	}

	var ack dataChannelHandshakeAck
	if err := json.Unmarshal(line, &ack); err != nil {
		cleanupCancel()
		_ = conn.Close()
		return nil, fmt.Errorf("gatewayplugin: invalid data channel handshake ack: %w", err)
	}
	if !ack.OK {
		cleanupCancel()
		_ = conn.Close()
		return nil, &DataChannelError{Code: ack.Error}
	}

	cleanupCancel()
	if err := conn.SetDeadline(time.Time{}); err != nil {
		_ = conn.Close()
		return nil, err
	}

	if br.Buffered() > 0 {
		return &bufferedConn{Conn: conn, br: br}, nil
	}
	return &bufferedConn{Conn: conn}, nil
}

func readHandshakeLine(br *bufio.Reader, maxBytes int) ([]byte, error) {
	var line []byte
	for {
		frag, isPrefix, err := br.ReadLine()
		if err != nil {
			return nil, err
		}
		if len(line)+len(frag) > maxBytes {
			return nil, errors.New("gatewayplugin: data channel handshake ack exceeded limit")
		}
		line = append(line, frag...)
		if !isPrefix {
			return line, nil
		}
	}
}

// DialDataChannel connects to this plugin's gateway-provided dataSocket using the given channel token.
func (p *Plugin) DialDataChannel(ctx context.Context, channel string) (net.Conn, error) {
	socketPath, ok := p.DataSocket()
	if !ok {
		return nil, ErrDataSocketUnavailable
	}
	return DialDataChannel(ctx, socketPath, channel)
}

// OpenHostForward asks the gateway to open a forwarded stream to the host and target configured
// on the plugin's list setting item, then connects to the dataSocket and returns a raw net.Conn.
func (p *Plugin) OpenHostForward(ctx context.Context, setting, item string) (net.Conn, error) {
	socketPath, ok := p.DataSocket()
	if !ok {
		return nil, ErrDataSocketUnavailable
	}
	raw, err := p.Call(ctx, MethodHostsOpen, HostsOpenParams{
		Setting: setting,
		Item:    item,
	})
	if err != nil {
		return nil, err
	}
	var res HostsOpenResult
	if err := json.Unmarshal(raw, &res); err != nil {
		return nil, fmt.Errorf("gatewayplugin: decode %s result: %w", MethodHostsOpen, err)
	}
	if strings.TrimSpace(res.Channel) == "" {
		return nil, errors.New("gatewayplugin: gateway returned empty channel token")
	}
	return DialDataChannel(ctx, socketPath, res.Channel)
}

var _ net.Conn = (*bufferedConn)(nil)
var _ io.Reader = (*bufferedConn)(nil)
