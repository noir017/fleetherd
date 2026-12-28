package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type wireFrame struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   json.RawMessage `json:"error,omitempty"`
}

func readFrameWithTimeout(r *bufio.Reader, timeout time.Duration) (string, wireFrame, error) {
	type res struct {
		line string
		err  error
	}
	ch := make(chan res, 1)
	go func() {
		line, err := r.ReadString('\n')
		ch <- res{line: line, err: err}
	}()
	select {
	case out := <-ch:
		if out.err != nil {
			return "", wireFrame{}, out.err
		}
		var f wireFrame
		if err := json.Unmarshal([]byte(out.line), &f); err != nil {
			return out.line, wireFrame{}, fmt.Errorf("non-protocol stdout line %q: %w", out.line, err)
		}
		if f.JSONRPC != "2.0" {
			return out.line, wireFrame{}, fmt.Errorf("unexpected jsonrpc=%q in %q", f.JSONRPC, out.line)
		}
		return out.line, f, nil
	case <-time.After(timeout):
		return "", wireFrame{}, errors.New("timed out waiting for stdout frame")
	}
}

func TestEchoGoExampleEndToEnd(t *testing.T) {
	// Verify manifest matches constants in main.go.
	manifestBytes, err := os.ReadFile("fleetherd-gateway-plugin.json")
	if err != nil {
		t.Fatalf("read manifest: %v", err)
	}
	var manifest struct {
		ID         string `json:"id"`
		Version    string `json:"version"`
		APIVersion int    `json:"apiVersion"`
		Entry      struct {
			Runtime string `json:"runtime"`
			Path    string `json:"path"`
		} `json:"entry"`
	}
	if err := json.Unmarshal(manifestBytes, &manifest); err != nil {
		t.Fatalf("parse manifest: %v", err)
	}
	if manifest.ID != pluginID || manifest.Version != pluginVersion || manifest.APIVersion != 1 {
		t.Fatalf("manifest mismatch: %+v", manifest)
	}
	if manifest.Entry.Runtime != "exec" || manifest.Entry.Path != "bin/echo-go" {
		t.Fatalf("unexpected entry: %+v", manifest.Entry)
	}

	// Build binary into an isolated directory outside the repository to verify standalone execution.
	standaloneDir := t.TempDir()
	binPath := filepath.Join(standaloneDir, "bin", "echo-go")
	if err := os.MkdirAll(filepath.Dir(binPath), 0o755); err != nil {
		t.Fatalf("mkdir bin: %v", err)
	}
	buildCmd := exec.Command("go", "build", "-o", binPath, ".")
	buildCmd.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, err := buildCmd.CombinedOutput(); err != nil {
		t.Fatalf("go build failed: %v\n%s", err, string(out))
	}
	if err := os.WriteFile(filepath.Join(standaloneDir, "fleetherd-gateway-plugin.json"), manifestBytes, 0o644); err != nil {
		t.Fatalf("copy manifest: %v", err)
	}

	cmd := exec.Command(binPath)
	cmd.Dir = standaloneDir
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatalf("StdinPipe: %v", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatalf("StdoutPipe: %v", err)
	}
	var stderrBuf bytes.Buffer
	cmd.Stderr = &stderrBuf

	if err := cmd.Start(); err != nil {
		t.Fatalf("start echo-go: %v", err)
	}

	br := bufio.NewReader(stdout)

	// 1. Handshake: protocol.initialize -> result -> protocol.initialized.
	_, err = io.WriteString(stdin, `{"jsonrpc":"2.0","id":1,"method":"protocol.initialize","params":{"apiVersion":1,"pluginId":"echo-go","gatewayVersion":"4.2.0","capabilities":{"available":[]},"config":{}}}`+"\n")
	if err != nil {
		t.Fatalf("write initialize: %v", err)
	}
	line, f, err := readFrameWithTimeout(br, 5*time.Second)
	if err != nil {
		t.Fatalf("read initialize reply: %v", err)
	}
	if string(f.ID) != "1" || !strings.Contains(line, `"pluginId":"echo-go"`) || !strings.Contains(line, `"pluginVersion":"0.1.0"`) {
		t.Fatalf("unexpected initialize reply: %s", line)
	}

	_, err = io.WriteString(stdin, `{"jsonrpc":"2.0","method":"protocol.initialized","params":{"grantedCapabilities":[]}}`+"\n")
	if err != nil {
		t.Fatalf("write initialized: %v", err)
	}

	// 2. Expect plugin's own outgoing protocol.ping after handshake, and reply to it.
	line, pingFromPlugin, err := readFrameWithTimeout(br, 5*time.Second)
	if err != nil {
		t.Fatalf("read plugin ping: %v", err)
	}
	if pingFromPlugin.Method != "protocol.ping" || len(pingFromPlugin.ID) == 0 {
		t.Fatalf("expected plugin protocol.ping request, got: %s", line)
	}
	_, err = fmt.Fprintf(stdin, `{"jsonrpc":"2.0","id":%s,"result":{"ok":true,"echo":"hello-from-echo-go"}}`+"\n", string(pingFromPlugin.ID))
	if err != nil {
		t.Fatalf("write plugin ping reply: %v", err)
	}

	// 3. Send gateway -> plugin protocol.ping and verify echo.
	_, err = io.WriteString(stdin, `{"jsonrpc":"2.0","id":2,"method":"protocol.ping","params":{"payload":"hello-from-gateway"}}`+"\n")
	if err != nil {
		t.Fatalf("write gateway ping: %v", err)
	}
	line, f, err = readFrameWithTimeout(br, 5*time.Second)
	if err != nil {
		t.Fatalf("read gateway ping reply: %v", err)
	}
	if string(f.ID) != "2" || !strings.Contains(line, `"echo":"hello-from-gateway"`) {
		t.Fatalf("unexpected gateway ping reply: %s", line)
	}

	// 4. Graceful shutdown + exit.
	_, err = io.WriteString(stdin, `{"jsonrpc":"2.0","id":3,"method":"protocol.shutdown","params":{"reason":"test"}}`+"\n")
	if err != nil {
		t.Fatalf("write shutdown: %v", err)
	}
	line, f, err = readFrameWithTimeout(br, 5*time.Second)
	if err != nil {
		t.Fatalf("read shutdown reply: %v", err)
	}
	if string(f.ID) != "3" || strings.TrimSpace(string(f.Result)) != "{}" {
		t.Fatalf("unexpected shutdown reply: %s", line)
	}

	_, err = io.WriteString(stdin, `{"jsonrpc":"2.0","method":"protocol.exit","params":{}}`+"\n")
	if err != nil {
		t.Fatalf("write exit: %v", err)
	}
	_ = stdin.Close()

	// Ensure no stray non-protocol lines remain on stdout.
	extra, err := io.ReadAll(br)
	if err != nil {
		t.Fatalf("ReadAll stdout: %v", err)
	}
	if len(bytes.TrimSpace(extra)) != 0 {
		t.Fatalf("unexpected trailing stdout bytes: %q", string(extra))
	}

	if err := cmd.Wait(); err != nil {
		t.Fatalf("echo-go exited with error: %v\nstderr:\n%s", err, stderrBuf.String())
	}

	stderrText := stderrBuf.String()
	if !strings.Contains(stderrText, "gateway ping result:") || !strings.Contains(stderrText, "hello-from-echo-go") {
		t.Fatalf("stderr missing plugin ping result: %q", stderrText)
	}
	if !strings.Contains(stderrText, "shutting down") {
		t.Fatalf("stderr missing shutdown log: %q", stderrText)
	}
}
