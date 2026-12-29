package gatewayplugin

import (
	"bytes"
	"context"
	"encoding/json"
	"strings"
	"testing"
	"testing/fstest"
)

func TestReadViewAssetChunkingAndUTF8(t *testing.T) {
	// Multi-byte UTF-8 runes across chunk boundary.
	content := strings.Repeat("你好世界", 20) // 240 bytes
	fsys := fstest.MapFS{
		"demo/index.html": {Data: []byte(content)},
		"demo/index.js":   {Data: []byte("console.log('hi')")},
	}

	var assembled strings.Builder
	offset := 0
	chunks := 0
	for {
		res, err := readViewAssetChunk(fsys, ViewAssetRequest{
			View:   "demo",
			Part:   ViewPartHTML,
			Offset: offset,
		}, 50)
		if err != nil {
			t.Fatalf("readViewAssetChunk offset=%d: %v", offset, err)
		}
		if len(res.Text) > 50 {
			t.Fatalf("chunk byte length %d exceeded 50", len(res.Text))
		}
		assembled.WriteString(res.Text)
		chunks++
		if res.Next == nil {
			break
		}
		if *res.Next <= offset {
			t.Fatalf("next offset %d did not advance past %d", *res.Next, offset)
		}
		offset = *res.Next
	}
	if assembled.String() != content {
		t.Fatalf("assembled mismatch: got %d bytes, want %d", assembled.Len(), len(content))
	}
	if chunks < 4 {
		t.Fatalf("expected multiple chunks, got %d", chunks)
	}

	// Optional CSS missing returns empty string without error.
	cssRes, err := readViewAssetChunk(fsys, ViewAssetRequest{View: "demo", Part: ViewPartCSS, Offset: 0}, 256)
	if err != nil {
		t.Fatalf("missing css should not fail: %v", err)
	}
	if cssRes.Text != "" || cssRes.Next != nil {
		t.Fatalf("expected empty css response, got %+v", cssRes)
	}

	// Missing HTML fails with INVALID_PARAMS.
	_, err = readViewAssetChunk(fsys, ViewAssetRequest{View: "missing", Part: ViewPartHTML, Offset: 0}, 256)
	if err == nil {
		t.Fatalf("expected error for missing view html")
	}

	// Path traversal rejected.
	_, err = readViewAssetChunk(fsys, ViewAssetRequest{View: "../etc", Part: ViewPartHTML, Offset: 0}, 256)
	if err == nil {
		t.Fatalf("expected error for path traversal view id")
	}
}

func TestViewCallAndEmitTypes(t *testing.T) {
	raw := `{"instance":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","view":"dashboard","method":"items.list","params":{"limit":20},"context":{"operator":"owner","actor":"operator","pluginId":"demo-plugin","topic":"web:main/demo","view":"dashboard"}}`
	var req ViewCallRequest
	if err := json.Unmarshal([]byte(raw), &req); err != nil {
		t.Fatalf("unmarshal ViewCallRequest: %v", err)
	}
	if req.Method != "items.list" || req.Context.Operator != "owner" || req.Context.View != "dashboard" {
		t.Fatalf("unexpected ViewCallRequest: %+v", req)
	}

	p, err := NewPlugin(Options{
		PluginID:      "demo",
		PluginVersion: "1.0.0",
		Reader:        bytes.NewBuffer(nil),
		Writer:        bytes.NewBuffer(nil),
	})
	if err != nil {
		t.Fatalf("NewPlugin: %v", err)
	}
	if err := p.HandleViewCall(nil); err == nil {
		t.Fatalf("expected error for nil handler")
	}
	if err := p.HandleViewCall(func(_ context.Context, r ViewCallRequest) (any, error) {
		return map[string]string{"m": r.Method}, nil
	}); err != nil {
		t.Fatalf("HandleViewCall failed: %v", err)
	}
	if _, err := p.EmitUI(context.Background(), UIEmitParams{Event: "tick"}); err == nil {
		t.Fatalf("expected error when neither instance nor view is set")
	}
	if _, err := p.EmitUI(context.Background(), UIEmitParams{View: "dashboard"}); err == nil {
		t.Fatalf("expected error when event is empty")
	}
}
