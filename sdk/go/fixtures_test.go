package gatewayplugin

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

type fixtureCase struct {
	ID          string        `json:"id"`
	Description string        `json:"description"`
	Role        string        `json:"role"`
	Steps       []fixtureStep `json:"steps"`
	Expect      struct {
		Connection string            `json:"connection"`
		SentFrames []json.RawMessage `json:"sentFrames"`
	} `json:"expect"`
}

type fixtureStep struct {
	Action    string `json:"action"`
	Direction string `json:"direction"`
	Raw       string `json:"raw"`
	Generator *struct {
		Type        string          `json:"type"`
		ID          json.RawMessage `json:"id"`
		Method      string          `json:"method"`
		TargetBytes int             `json:"targetBytes"`
	} `json:"generator"`
}

func generateRepeatPayloadFrame(t *testing.T, id json.RawMessage, method string, targetBytes int) string {
	t.Helper()
	base := fmt.Sprintf(`{"jsonrpc":"2.0","id":%s,"method":%q,"params":{"payload":""}}`, string(bytes.TrimSpace(id)), method)
	pad := targetBytes - len(base)
	if pad < 0 {
		pad = 0
	}
	return fmt.Sprintf(`{"jsonrpc":"2.0","id":%s,"method":%q,"params":{"payload":"%s"}}`, string(bytes.TrimSpace(id)), method, strings.Repeat("a", pad))
}

func assertJSONSubset(t *testing.T, actual, expected any, path string) {
	t.Helper()
	switch exp := expected.(type) {
	case map[string]any:
		act, ok := actual.(map[string]any)
		if !ok {
			t.Fatalf("%s: got %T (%v), want object", path, actual, actual)
		}
		for k, v := range exp {
			av, exists := act[k]
			if !exists {
				t.Fatalf("%s.%s: missing in actual %v", path, k, act)
			}
			assertJSONSubset(t, av, v, path+"."+k)
		}
	default:
		if actual != expected {
			t.Fatalf("%s: got %#v, want %#v", path, actual, expected)
		}
	}
}

func TestSharedProtocolFixtures(t *testing.T) {
	casesDir := filepath.Join("..", "..", "protocol", "gateway-plugins", "v1", "cases")
	entries, err := os.ReadDir(casesDir)
	if err != nil {
		t.Fatalf("failed to read fixtures directory %s: %v", casesDir, err)
	}

	var files []string
	for _, entry := range entries {
		if !entry.IsDir() && strings.HasSuffix(entry.Name(), ".json") {
			files = append(files, entry.Name())
		}
	}
	if len(files) == 0 {
		t.Fatalf("no fixture JSON files found in %s", casesDir)
	}
	sort.Strings(files)

	// Framing-layer fixtures exercised in A07-1.
	active := map[string]bool{
		"05-oversized-frame":        true,
		"06-malformed-json":         true,
		"14-empty-lines-and-crlf":   true,
		"15-batch-request-rejected": true,
		"17-half-frame-eof":         true,
	}

	seenActive := make(map[string]bool, len(active))
	for _, name := range files {
		fullPath := filepath.Join(casesDir, name)
		data, err := os.ReadFile(fullPath)
		if err != nil {
			t.Fatalf("failed to read %s: %v", fullPath, err)
		}
		var fc fixtureCase
		if err := json.Unmarshal(data, &fc); err != nil {
			t.Fatalf("failed to decode %s: %v", fullPath, err)
		}

		if !active[fc.ID] {
			t.Logf("deferred to A07-2: %s (%s)", fc.ID, fc.Description)
			continue
		}
		seenActive[fc.ID] = true

		t.Run(fc.ID, func(t *testing.T) {
			runFramingFixture(t, fc)
		})
	}

	for id := range active {
		if !seenActive[id] {
			t.Fatalf("required A07-1 fixture %q was not found in %s", id, casesDir)
		}
	}
}

func runFramingFixture(t *testing.T, fc fixtureCase) {
	t.Helper()

	// Build incoming byte stream from receive_* steps (direction-agnostic for framing).
	var in bytes.Buffer
	for _, step := range fc.Steps {
		switch step.Action {
		case "receive_line":
			in.WriteString(step.Raw)
			in.WriteByte('\n')
		case "receive_chunk":
			in.WriteString(step.Raw)
		case "receive_generated_frame":
			if step.Generator == nil || step.Generator.Type != "repeat_payload" {
				t.Fatalf("unsupported generator in %s: %+v", fc.ID, step.Generator)
			}
			line := generateRepeatPayloadFrame(t, step.Generator.ID, step.Generator.Method, step.Generator.TargetBytes)
			in.WriteString(line)
			in.WriteByte('\n')
		case "send_request", "eof":
			// Handled at transport/session layer; for case 17 we verify half-frame discard and close.
		default:
			t.Fatalf("unexpected step action %q in %s", step.Action, fc.ID)
		}
	}

	var out bytes.Buffer
	fw := NewFrameWriter(&out)
	fr := NewFrameReader(&in, fw)

	var msgs []Message
	var termErr error
	for {
		msg, err := fr.ReadMessage()
		if err != nil {
			termErr = err
			break
		}
		msgs = append(msgs, msg)
		// Case 14 requires echoing protocol.ping via the writer half.
		if fc.ID == "14-empty-lines-and-crlf" && msg.Kind == KindRequest && msg.Method == MethodPing {
			var params struct {
				Payload *string `json:"payload"`
			}
			if len(msg.Params) > 0 {
				if err := json.Unmarshal(msg.Params, &params); err != nil {
					t.Fatalf("decode ping params: %v", err)
				}
			}
			res := map[string]any{"ok": true}
			if params.Payload != nil {
				res["echo"] = *params.Payload
			}
			resBytes, err := json.Marshal(res)
			if err != nil {
				t.Fatalf("marshal ping result: %v", err)
			}
			if err := fw.WriteMessage(NewSuccessResponse(msg.ID, resBytes)); err != nil {
				t.Fatalf("write ping reply: %v", err)
			}
		}
	}

	switch fc.ID {
	case "05-oversized-frame":
		if fr.CloseReason() != CloseFrameTooLarge || !errors.Is(termErr, ErrFrameTooLarge) {
			t.Fatalf("close = (%v, %v), want CloseFrameTooLarge", fr.CloseReason(), termErr)
		}
		assertSentFrames(t, out.String(), fc.Expect.SentFrames)
	case "06-malformed-json":
		if fr.CloseReason() != CloseParseError || !errors.Is(termErr, ErrParseError) {
			t.Fatalf("close = (%v, %v), want CloseParseError", fr.CloseReason(), termErr)
		}
		assertSentFrames(t, out.String(), fc.Expect.SentFrames)
	case "14-empty-lines-and-crlf":
		if fr.CloseReason() != CloseEOF || !errors.Is(termErr, io.EOF) {
			t.Fatalf("close = (%v, %v), want CloseEOF (connection stayed open until input ended)", fr.CloseReason(), termErr)
		}
		if len(msgs) != 1 {
			t.Fatalf("got %d messages, want 1", len(msgs))
		}
		assertSentFrames(t, out.String(), fc.Expect.SentFrames)
	case "15-batch-request-rejected":
		if fr.CloseReason() != CloseEOF || !errors.Is(termErr, io.EOF) {
			t.Fatalf("close = (%v, %v), want CloseEOF (connection stayed open until input ended)", fr.CloseReason(), termErr)
		}
		if len(msgs) != 0 {
			t.Fatalf("got %d messages, want 0", len(msgs))
		}
		assertSentFrames(t, out.String(), fc.Expect.SentFrames)
	case "17-half-frame-eof":
		if fr.CloseReason() != CloseIncompleteFrame || !errors.Is(termErr, ErrIncompleteFrame) {
			t.Fatalf("close = (%v, %v), want CloseIncompleteFrame", fr.CloseReason(), termErr)
		}
		if len(msgs) != 0 {
			t.Fatalf("partial frame must be discarded, got %+v", msgs)
		}
		if out.Len() != 0 {
			t.Fatalf("partial frame EOF must not emit replies, got %q", out.String())
		}
	}
}

func assertSentFrames(t *testing.T, rawOut string, expected []json.RawMessage) {
	t.Helper()
	var lines []string
	if rawOut != "" {
		if !strings.HasSuffix(rawOut, "\n") {
			t.Fatalf("output missing trailing LF: %q", rawOut)
		}
		lines = strings.Split(strings.TrimSuffix(rawOut, "\n"), "\n")
	}
	if len(lines) != len(expected) {
		t.Fatalf("sent %d frames (%v), want %d", len(lines), lines, len(expected))
	}
	for i := range expected {
		var actObj, expObj any
		if err := json.Unmarshal([]byte(lines[i]), &actObj); err != nil {
			t.Fatalf("frame %d invalid JSON %q: %v", i, lines[i], err)
		}
		if err := json.Unmarshal(expected[i], &expObj); err != nil {
			t.Fatalf("expected frame %d invalid JSON: %v", i, err)
		}
		assertJSONSubset(t, actObj, expObj, fmt.Sprintf("sentFrames[%d]", i))
	}
}
