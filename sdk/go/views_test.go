package gatewayplugin

import (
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
