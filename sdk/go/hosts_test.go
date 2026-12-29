package gatewayplugin

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func startFakeDataSocket(t *testing.T, handler func(conn net.Conn, channel string)) string {
	t.Helper()
	// Use /tmp short path to stay under sun_path limit.
	dir, err := os.MkdirTemp("", "fd-go-ds-")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	sockPath := filepath.Join(dir, "d.sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("Listen unix: %v", err)
	}
	t.Cleanup(func() { _ = ln.Close() })

	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				br := bufio.NewReader(c)
				line, err := br.ReadBytes('\n')
				if err != nil {
					return
				}
				var req struct {
					Channel string `json:"channel"`
				}
				if err := json.Unmarshal(bytes.TrimSpace(line), &req); err != nil {
					_, _ = c.Write([]byte(`{"ok":false,"error":"invalid_handshake"}` + "\n"))
					return
				}
				handler(&bufferedConn{Conn: c, br: br}, req.Channel)
			}(conn)
		}
	}()
	return sockPath
}

func TestDialDataChannelBidirectionalAndPipelinedBytes(t *testing.T) {
	const expectedToken = "tok-abc-123"
	sockPath := startFakeDataSocket(t, func(conn net.Conn, channel string) {
		if channel != expectedToken {
			_, _ = conn.Write([]byte(`{"ok":false,"error":"invalid_channel"}` + "\n"))
			return
		}
		// Send ack and immediate raw bytes in the same write to test bufferedConn remainder handling.
		_, _ = conn.Write([]byte(`{"ok":true}` + "\nhello-from-host:"))
		_, _ = io.Copy(conn, conn)
	})

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	conn, err := DialDataChannel(ctx, sockPath, expectedToken)
	if err != nil {
		t.Fatalf("DialDataChannel: %v", err)
	}
	defer conn.Close()

	if _, err := conn.Write([]byte("ping-payload")); err != nil {
		t.Fatalf("Write: %v", err)
	}
	if cw, ok := conn.(interface{ CloseWrite() error }); ok {
		if err := cw.CloseWrite(); err != nil {
			t.Fatalf("CloseWrite: %v", err)
		}
	}

	got, err := io.ReadAll(conn)
	if err != nil {
		t.Fatalf("ReadAll: %v", err)
	}
	want := "hello-from-host:ping-payload"
	if string(got) != want {
		t.Fatalf("got %q, want %q", string(got), want)
	}
}

func TestDialDataChannelRejected(t *testing.T) {
	sockPath := startFakeDataSocket(t, func(conn net.Conn, _ string) {
		_, _ = conn.Write([]byte(`{"ok":false,"error":"invalid_channel"}` + "\n"))
	})

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	_, err := DialDataChannel(ctx, sockPath, "bad-token")
	var dcErr *DataChannelError
	if !errors.As(err, &dcErr) {
		t.Fatalf("expected *DataChannelError, got %T (%v)", err, err)
	}
	if dcErr.Code != "invalid_channel" {
		t.Fatalf("expected error code invalid_channel, got %q", dcErr.Code)
	}
}

func TestDialDataChannelContextCancelled(t *testing.T) {
	unblock := make(chan struct{})
	t.Cleanup(func() { close(unblock) })
	sockPath := startFakeDataSocket(t, func(_ net.Conn, _ string) {
		<-unblock
	})

	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()

	_, err := DialDataChannel(ctx, sockPath, "tok-slow")
	if err == nil {
		t.Fatal("expected error on cancelled context, got nil")
	}
}

func TestPluginOpenHostForwardEndToEnd(t *testing.T) {
	const issuedChannel = "ch-live-999"
	sockPath := startFakeDataSocket(t, func(conn net.Conn, channel string) {
		if channel != issuedChannel {
			_, _ = conn.Write([]byte(`{"ok":false,"error":"invalid_channel"}` + "\n"))
			return
		}
		_, _ = conn.Write([]byte(`{"ok":true}` + "\n"))
		_, _ = io.Copy(conn, conn)
	})

	gwToPluginR, gwToPluginW := io.Pipe()
	pluginToGwR, pluginToGwW := io.Pipe()

	doneCh := make(chan error, 1)
	p, err := NewPlugin(Options{
		Reader:        gwToPluginR,
		Writer:        pluginToGwW,
		PluginID:      "sample-plugin",
		PluginVersion: "1.0.0",
		Capabilities: Capabilities{
			Required: []string{CapabilityHostsForward},
		},
		OnInitialized: func(ctx context.Context, plugin *Plugin) {
			ds, ok := plugin.DataSocket()
			if !ok || ds != sockPath {
				doneCh <- errors.New("unexpected DataSocket: " + ds)
				return
			}
			conn, err := plugin.OpenHostForward(ctx, "connections", "browser-1")
			if err != nil {
				doneCh <- err
				return
			}
			defer conn.Close()
			if _, err := conn.Write([]byte("raw-bytes-123")); err != nil {
				doneCh <- err
				return
			}
			buf := make([]byte, len("raw-bytes-123"))
			if _, err := io.ReadFull(conn, buf); err != nil {
				doneCh <- err
				return
			}
			if string(buf) != "raw-bytes-123" {
				doneCh <- errors.New("echo mismatch: " + string(buf))
				return
			}
			doneCh <- nil
		},
	})
	if err != nil {
		t.Fatalf("NewPlugin: %v", err)
	}

	runResCh := make(chan RunResult, 1)
	go func() {
		runResCh <- p.Run()
	}()

	gwReader := bufio.NewReader(pluginToGwR)
	sendGW := func(v any) {
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		if _, err := gwToPluginW.Write(append(b, '\n')); err != nil {
			t.Fatalf("write: %v", err)
		}
	}
	readPlugin := func() map[string]json.RawMessage {
		line, err := gwReader.ReadBytes('\n')
		if err != nil {
			t.Fatalf("read plugin frame: %v", err)
		}
		var m map[string]json.RawMessage
		if err := json.Unmarshal(line, &m); err != nil {
			t.Fatalf("unmarshal plugin frame: %v", err)
		}
		return m
	}

	// Handshake with dataSocket.
	sendGW(map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "protocol.initialize",
		"params": map[string]any{
			"apiVersion":     1,
			"pluginId":       "sample-plugin",
			"gatewayVersion": "4.2.0",
			"capabilities":   map[string]any{"available": []string{CapabilityHostsForward}},
			"dataSocket":     sockPath,
		},
	})
	_ = readPlugin()

	sendGW(map[string]any{
		"jsonrpc": "2.0",
		"method":  "protocol.initialized",
		"params":  map[string]any{"grantedCapabilities": []string{CapabilityHostsForward}},
	})

	// Expect hosts.open request from plugin.
	req := readPlugin()
	var method string
	_ = json.Unmarshal(req["method"], &method)
	if method != MethodHostsOpen {
		t.Fatalf("expected method %q, got %q", MethodHostsOpen, method)
	}
	var params HostsOpenParams
	if err := json.Unmarshal(req["params"], &params); err != nil {
		t.Fatalf("unmarshal hosts.open params: %v", err)
	}
	if params.Setting != "connections" || params.Item != "browser-1" {
		t.Fatalf("unexpected hosts.open params: %+v", params)
	}

	// Reply with channel token.
	sendGW(map[string]any{
		"jsonrpc": "2.0",
		"id":      json.RawMessage(req["id"]),
		"result":  HostsOpenResult{Channel: issuedChannel},
	})

	select {
	case err := <-doneCh:
		if err != nil {
			t.Fatalf("OnInitialized failed: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for OpenHostForward")
	}

	_ = gwToPluginW.Close()
	_ = pluginToGwR.Close()
	<-runResCh
}

func TestHostsForwardFixtureCompatibility(t *testing.T) {
	fixturePath := filepath.Join("..", "..", "protocol", "gateway-plugins", "v1", "payloads", "hosts-forward.json")
	raw, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Fatalf("ReadFile fixture: %v", err)
	}
	var fixture struct {
		InitializeParams            json.RawMessage             `json:"initializeParams"`
		OpenRequest                 HostsOpenParams             `json:"openRequest"`
		OpenResult                  HostsOpenResult             `json:"openResult"`
		DataChannelHandshakeRequest dataChannelHandshakeRequest `json:"dataChannelHandshakeRequest"`
		DataChannelHandshakeOk      dataChannelHandshakeAck     `json:"dataChannelHandshakeOk"`
		DataChannelHandshakeError   dataChannelHandshakeAck     `json:"dataChannelHandshakeError"`
	}
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatalf("Unmarshal fixture: %v", err)
	}
	parsed, code, msg := parseInitializeParams(fixture.InitializeParams)
	if code != 0 {
		t.Fatalf("parseInitializeParams failed (%d): %s", code, msg)
	}
	if !parsed.hasDataSocket || parsed.dataSocket == "" {
		t.Fatalf("expected dataSocket from fixture, got %+v", parsed)
	}
	if fixture.OpenRequest.Setting == "" || fixture.OpenRequest.Item == "" || fixture.OpenResult.Channel == "" {
		t.Fatalf("incomplete fixture fields: %+v", fixture)
	}
	if fixture.DataChannelHandshakeRequest.Channel != fixture.OpenResult.Channel {
		t.Fatalf("handshake channel mismatch: %+v", fixture)
	}
	if !fixture.DataChannelHandshakeOk.OK || fixture.DataChannelHandshakeError.OK || fixture.DataChannelHandshakeError.Error == "" {
		t.Fatalf("unexpected handshake ack fixtures: %+v", fixture)
	}
}
