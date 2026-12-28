package gatewayplugin

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand"
	"reflect"
	"strings"
	"sync"
	"testing"
	"unicode/utf8"
)

type chunkedReader struct {
	data   []byte
	sizes  []int
	pos    int
	step   int
	eofErr error
}

func (c *chunkedReader) Read(p []byte) (int, error) {
	if c.pos >= len(c.data) {
		if c.eofErr != nil {
			return 0, c.eofErr
		}
		return 0, io.EOF
	}
	want := len(p)
	if len(c.sizes) > 0 {
		s := c.sizes[c.step%len(c.sizes)]
		c.step++
		if s < want {
			want = s
		}
	}
	rem := len(c.data) - c.pos
	if want > rem {
		want = rem
	}
	copy(p[:want], c.data[c.pos:c.pos+want])
	c.pos += want
	return want, nil
}

func runStream(t *testing.T, r io.Reader) ([]Message, []string, CloseReason, error) {
	t.Helper()
	var out bytes.Buffer
	fw := NewFrameWriter(&out)
	fr := NewFrameReader(r, fw)

	var msgs []Message
	var termErr error
	for {
		msg, err := fr.ReadMessage()
		if err != nil {
			termErr = err
			break
		}
		msgs = append(msgs, msg)
	}

	var replies []string
	rawOut := out.String()
	if rawOut != "" {
		if !strings.HasSuffix(rawOut, "\n") {
			t.Fatalf("reply stream missing trailing newline: %q", rawOut)
		}
		replies = strings.Split(strings.TrimSuffix(rawOut, "\n"), "\n")
	}
	return msgs, replies, fr.CloseReason(), termErr
}

func TestChunkingEquivalenceIncludingSplitUTF8(t *testing.T) {
	stream := strings.Join([]string{
		"",
		"   \t  ",
		`{"jsonrpc":"2.0","id":1,"method":"protocol.ping","params":{"payload":"你好世界🚀"}}`,
		`[{"jsonrpc":"2.0","id":2,"method":"protocol.ping"}]`,
		`{"jsonrpc":"2.0","method":"protocol.initialized","params":{"grantedCapabilities":["storage.kv"]}}`,
		`{"jsonrpc":"2.0","id":"1","result":{"ok":true,"echo":"汉字分段"}}`,
		`{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"already handled","extra":"ignored"}}`,
		`{"jsonrpc":"2.0","id":9007199254740991,"method":"protocol.ping"}`,
		"",
	}, "\n")
	raw := []byte(stream)

	baseMsgs, baseReplies, baseReason, baseErr := runStream(t, bytes.NewReader(raw))
	if baseReason != CloseEOF || !errors.Is(baseErr, io.EOF) {
		t.Fatalf("base close = (%v, %v), want (CloseEOF, io.EOF)", baseReason, baseErr)
	}
	if len(baseMsgs) != 5 {
		t.Fatalf("got %d messages, want 5: %+v", len(baseMsgs), baseMsgs)
	}
	if len(baseReplies) != 1 {
		t.Fatalf("got %d replies, want 1: %v", len(baseReplies), baseReplies)
	}

	// Verify 1 vs "1" and 2^53-1 precision.
	kInt, err := RequestIDKey(baseMsgs[0].ID)
	if err != nil {
		t.Fatalf("RequestIDKey(1): %v", err)
	}
	kStr, err := RequestIDKey(baseMsgs[2].ID)
	if err != nil {
		t.Fatalf("RequestIDKey(\"1\"): %v", err)
	}
	if kInt == kStr {
		t.Fatalf("integer 1 and string \"1\" produced same key %q", kInt)
	}
	if string(baseMsgs[4].ID) != "9007199254740991" {
		t.Fatalf("max safe int ID = %q, want 9007199254740991", string(baseMsgs[4].ID))
	}

	// Verify 1-byte reads (splits every Chinese character and emoji across reads) and random chunk sizes.
	rng := rand.New(rand.NewSource(42))
	randomSizes := make([]int, 32)
	for i := range randomSizes {
		randomSizes[i] = 1 + rng.Intn(17)
	}
	patterns := [][]int{
		{1},
		{2},
		{3, 1, 2, 5},
		randomSizes,
	}
	for idx, sizes := range patterns {
		msgs, replies, reason, err := runStream(t, &chunkedReader{data: raw, sizes: sizes})
		if reason != baseReason || !errors.Is(err, io.EOF) {
			t.Fatalf("pattern %d: close = (%v, %v), want (CloseEOF, io.EOF)", idx, reason, err)
		}
		if !reflect.DeepEqual(msgs, baseMsgs) {
			t.Fatalf("pattern %d: messages mismatch\ngot:  %+v\nwant: %+v", idx, msgs, baseMsgs)
		}
		if !reflect.DeepEqual(replies, baseReplies) {
			t.Fatalf("pattern %d: replies mismatch\ngot:  %v\nwant: %v", idx, replies, baseReplies)
		}
	}
}

func makePingFrameExactBytes(t *testing.T, target int) []byte {
	t.Helper()
	prefix := `{"jsonrpc":"2.0","id":1,"method":"protocol.ping","params":{"payload":"`
	suffix := `"}}`
	padLen := target - len(prefix) - len(suffix)
	if padLen < 0 {
		t.Fatalf("target %d too small", target)
	}
	var b bytes.Buffer
	b.Grow(target)
	b.WriteString(prefix)
	b.Write(bytes.Repeat([]byte("a"), padLen))
	b.WriteString(suffix)
	if b.Len() != target {
		t.Fatalf("built %d bytes, want %d", b.Len(), target)
	}
	return b.Bytes()
}

func TestMaxFrameBytesBoundaries(t *testing.T) {
	exact := makePingFrameExactBytes(t, MaxFrameBytes)

	for _, tc := range []struct {
		name   string
		ending string
	}{
		{name: "LF", ending: "\n"},
		{name: "CRLF", ending: "\r\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var in bytes.Buffer
			in.Write(exact)
			in.WriteString(tc.ending)

			msgs, replies, reason, err := runStream(t, &in)
			if reason != CloseEOF || !errors.Is(err, io.EOF) {
				t.Fatalf("close = (%v, %v), want CloseEOF", reason, err)
			}
			if len(msgs) != 1 || msgs[0].Kind != KindRequest || msgs[0].Method != MethodPing {
				t.Fatalf("unexpected msgs: %+v", msgs)
			}
			if len(replies) != 0 {
				t.Fatalf("unexpected replies: %v", replies)
			}
		})
	}
}

type blockingAfterLimitReader struct {
	remaining int
	readCalls int
}

func (b *blockingAfterLimitReader) Read(p []byte) (int, error) {
	b.readCalls++
	if b.remaining <= 0 {
		// Should never be reached once MaxFrameBytes+1 bytes are delivered.
		return 0, errors.New("reader should not have waited for newline")
	}
	n := len(p)
	if n > b.remaining {
		n = b.remaining
	}
	for i := 0; i < n; i++ {
		p[i] = 'a'
	}
	b.remaining -= n
	return n, nil
}

func TestOversizedFrameDisconnectsImmediatelyWithoutWaitingForNewline(t *testing.T) {
	// Exactly MaxFrameBytes+1 bytes with no newline and no EOF.
	r := &blockingAfterLimitReader{remaining: MaxFrameBytes + 1}
	var out bytes.Buffer
	fr := NewFrameReader(r, NewFrameWriter(&out))

	_, err := fr.ReadMessage()
	if !errors.Is(err, ErrFrameTooLarge) {
		t.Fatalf("err = %v, want ErrFrameTooLarge", err)
	}
	if fr.CloseReason() != CloseFrameTooLarge {
		t.Fatalf("CloseReason = %v, want CloseFrameTooLarge", fr.CloseReason())
	}
	if out.Len() != 0 {
		t.Fatalf("expected no reply for oversized frame, got %q", out.String())
	}

	// Trailing frames in the same chunk must not be delivered.
	over := makePingFrameExactBytes(t, MaxFrameBytes+1)
	var combined bytes.Buffer
	combined.Write(over)
	combined.WriteString("\n")
	combined.WriteString(`{"jsonrpc":"2.0","id":2,"method":"protocol.ping"}` + "\n")

	var out2 bytes.Buffer
	fr2 := NewFrameReader(&combined, NewFrameWriter(&out2))
	_, err = fr2.ReadMessage()
	if !errors.Is(err, ErrFrameTooLarge) {
		t.Fatalf("combined err = %v, want ErrFrameTooLarge", err)
	}
	_, err2 := fr2.ReadMessage()
	if !errors.Is(err2, ErrFrameTooLarge) {
		t.Fatalf("subsequent ReadMessage err = %v, want ErrFrameTooLarge", err2)
	}
	if out2.Len() != 0 {
		t.Fatalf("expected no reply, got %q", out2.String())
	}
}

type infiniteNonNewlineReader struct {
	totalRead int
}

func (r *infiniteNonNewlineReader) Read(p []byte) (int, error) {
	for i := range p {
		p[i] = 'x'
	}
	r.totalRead += len(p)
	return len(p), nil
}

func TestOversizedUnboundedStreamBoundsReadAndMemory(t *testing.T) {
	src := &infiniteNonNewlineReader{}
	fr := NewFrameReader(src, nil)

	_, err := fr.ReadMessage()
	if !errors.Is(err, ErrFrameTooLarge) {
		t.Fatalf("err = %v, want ErrFrameTooLarge", err)
	}
	if src.totalRead > MaxFrameBytes+readChunkSize {
		t.Fatalf("read %d bytes from unbounded stream, expected <= %d", src.totalRead, MaxFrameBytes+readChunkSize)
	}
}

func TestFatalParseAndEncodingErrors(t *testing.T) {
	trailingValid := `{"jsonrpc":"2.0","id":99,"method":"protocol.ping"}` + "\n"
	cases := []struct {
		name    string
		frame   []byte
		wantErr error
	}{
		{
			name:    "malformed_json",
			frame:   []byte("{not valid json\n"),
			wantErr: ErrParseError,
		},
		{
			name:    "invalid_utf8",
			frame:   []byte("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"protocol.ping\",\"params\":{\"p\":\"\xff\"}}\n"),
			wantErr: ErrInvalidUTF8,
		},
		{
			name:    "utf8_bom",
			frame:   append([]byte{0xEF, 0xBB, 0xBF}, []byte(`{"jsonrpc":"2.0","id":1,"method":"protocol.ping"}`+"\n")...),
			wantErr: ErrParseError,
		},
		{
			name:    "trailing_tokens",
			frame:   []byte(`{"jsonrpc":"2.0","id":1,"method":"protocol.ping"} trailing` + "\n"),
			wantErr: ErrParseError,
		},
		{
			name:    "two_objects_one_line",
			frame:   []byte(`{"jsonrpc":"2.0","id":1,"method":"protocol.ping"}{"jsonrpc":"2.0","id":2,"method":"protocol.ping"}` + "\n"),
			wantErr: ErrParseError,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			input := append(append([]byte(nil), tc.frame...), []byte(trailingValid)...)
			var out bytes.Buffer
			fr := NewFrameReader(bytes.NewReader(input), NewFrameWriter(&out))

			_, err := fr.ReadMessage()
			if !errors.Is(err, tc.wantErr) || !errors.Is(err, ErrParseError) {
				t.Fatalf("err = %v, want %v (and ErrParseError)", err, tc.wantErr)
			}
			if fr.CloseReason() != CloseParseError {
				t.Fatalf("CloseReason = %v, want CloseParseError", fr.CloseReason())
			}
			// Subsequent reads must stay closed and never yield trailingValid.
			if _, err2 := fr.ReadMessage(); !errors.Is(err2, ErrParseError) {
				t.Fatalf("second ReadMessage err = %v, want ErrParseError", err2)
			}

			var reply struct {
				JSONRPC string          `json:"jsonrpc"`
				ID      json.RawMessage `json:"id"`
				Error   struct {
					Code int `json:"code"`
				} `json:"error"`
			}
			if err := json.Unmarshal(bytes.TrimSpace(out.Bytes()), &reply); err != nil {
				t.Fatalf("invalid reply JSON %q: %v", out.String(), err)
			}
			if reply.JSONRPC != "2.0" || string(reply.ID) != "null" || reply.Error.Code != ErrCodeParseError {
				t.Fatalf("reply = %+v, want jsonrpc=2.0 id=null code=-32700", reply)
			}
		})
	}
}

func TestInvalidEnvelopesReplyMinus32600AndKeepOpen(t *testing.T) {
	id128 := strings.Repeat("a", 126) + "é" // 128 UTF-8 bytes
	id129 := strings.Repeat("a", 127) + "é" // 129 UTF-8 bytes

	cases := []struct {
		name       string
		line       string
		wantEchoID string
	}{
		{name: "batch_array", line: `[{"jsonrpc":"2.0","id":1,"method":"protocol.ping"}]`, wantEchoID: "null"},
		{name: "json_null", line: `null`, wantEchoID: "null"},
		{name: "json_number", line: `42`, wantEchoID: "null"},
		{name: "json_string", line: `"hello"`, wantEchoID: "null"},
		{name: "json_bool", line: `true`, wantEchoID: "null"},
		{name: "unknown_top_level_field", line: `{"jsonrpc":"2.0","id":7,"method":"protocol.ping","extra":1}`, wantEchoID: "7"},
		{name: "unknown_top_level_field_notification", line: `{"jsonrpc":"2.0","method":"protocol.ping","extra":1}`, wantEchoID: "null"},
		{name: "uppercase_keys", line: `{"JSONRPC":"2.0","ID":1,"METHOD":"protocol.ping"}`, wantEchoID: "null"},
		{name: "uppercase_method_only", line: `{"jsonrpc":"2.0","id":8,"METHOD":"protocol.ping"}`, wantEchoID: "8"},
		{name: "null_request_id", line: `{"jsonrpc":"2.0","id":null,"method":"protocol.ping"}`, wantEchoID: "null"},
		{name: "negative_request_id", line: `{"jsonrpc":"2.0","id":-1,"method":"protocol.ping"}`, wantEchoID: "null"},
		{name: "empty_string_id", line: `{"jsonrpc":"2.0","id":"","method":"protocol.ping"}`, wantEchoID: "null"},
		{name: "overlong_string_id_129", line: fmt.Sprintf(`{"jsonrpc":"2.0","id":%q,"method":"protocol.ping"}`, id129), wantEchoID: "null"},
		{name: "int_above_max_safe", line: `{"jsonrpc":"2.0","id":9007199254740992,"method":"protocol.ping"}`, wantEchoID: "null"},
		{name: "single_segment_method", line: `{"jsonrpc":"2.0","id":10,"method":"ping"}`, wantEchoID: "10"},
		{name: "params_array", line: `{"jsonrpc":"2.0","id":11,"method":"protocol.ping","params":[1,2]}`, wantEchoID: "11"},
		{name: "params_null", line: `{"jsonrpc":"2.0","id":12,"method":"protocol.ping","params":null}`, wantEchoID: "12"},
		{name: "method_and_result", line: `{"jsonrpc":"2.0","id":13,"method":"protocol.ping","result":{}}`, wantEchoID: "13"},
		{name: "result_and_error", line: `{"jsonrpc":"2.0","id":14,"result":{},"error":{"code":-32000,"message":"x"}}`, wantEchoID: "14"},
		{name: "missing_body", line: `{"jsonrpc":"2.0","id":15}`, wantEchoID: "15"},
		{name: "wrong_jsonrpc_version", line: `{"jsonrpc":"1.0","id":16,"method":"protocol.ping"}`, wantEchoID: "16"},
		{name: "success_null_id", line: `{"jsonrpc":"2.0","id":null,"result":{"ok":true}}`, wantEchoID: "null"},
		{name: "error_missing_id", line: `{"jsonrpc":"2.0","error":{"code":-32600,"message":"x"}}`, wantEchoID: "null"},
		{name: "error_bad_code_type", line: `{"jsonrpc":"2.0","id":17,"error":{"code":"bad","message":"x"}}`, wantEchoID: "17"},
		{name: "error_uppercase_code", line: `{"jsonrpc":"2.0","id":18,"error":{"CODE":-32600,"message":"x"}}`, wantEchoID: "18"},
		{name: "valid_id_128_bytes_bad_method", line: fmt.Sprintf(`{"jsonrpc":"2.0","id":%q,"method":"bad"}`, id128), wantEchoID: fmt.Sprintf(`%q`, id128)},
	}

	var in bytes.Buffer
	for _, tc := range cases {
		in.WriteString(tc.line)
		in.WriteByte('\n')
	}
	// Follow with a valid frame using 128-byte UTF-8 ID to prove connection stayed open.
	in.WriteString(fmt.Sprintf(`{"jsonrpc":"2.0","id":%q,"method":"protocol.ping","params":{"unknownNested":123}}`+"\n", id128))

	msgs, replies, reason, err := runStream(t, &in)
	if reason != CloseEOF || !errors.Is(err, io.EOF) {
		t.Fatalf("close = (%v, %v), want CloseEOF", reason, err)
	}
	if len(msgs) != 1 {
		t.Fatalf("got %d valid messages, want 1: %+v", len(msgs), msgs)
	}
	if string(msgs[0].ID) != fmt.Sprintf(`%q`, id128) {
		t.Fatalf("trailing valid msg ID = %s, want %q", string(msgs[0].ID), id128)
	}
	if len(replies) != len(cases) {
		t.Fatalf("got %d replies, want %d", len(replies), len(cases))
	}

	for i, tc := range cases {
		var reply struct {
			JSONRPC string          `json:"jsonrpc"`
			ID      json.RawMessage `json:"id"`
			Error   struct {
				Code int `json:"code"`
			} `json:"error"`
		}
		if err := json.Unmarshal([]byte(replies[i]), &reply); err != nil {
			t.Fatalf("case %s: invalid reply JSON %q: %v", tc.name, replies[i], err)
		}
		if reply.JSONRPC != "2.0" || reply.Error.Code != ErrCodeInvalidRequest {
			t.Errorf("case %s: reply = %+v, want -32600", tc.name, reply)
		}
		if string(reply.ID) != tc.wantEchoID {
			t.Errorf("case %s: reply id = %s, want %s", tc.name, string(reply.ID), tc.wantEchoID)
		}
	}
}

func TestValidErrorResponsesNeverTriggerReply(t *testing.T) {
	input := strings.Join([]string{
		`{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"parse error","extraField":1}}`,
		`{"jsonrpc":"2.0","id":5,"error":{"code":-32601,"message":"not found","data":{"detail":"x"}}}`,
		"",
	}, "\n")

	msgs, replies, reason, err := runStream(t, strings.NewReader(input))
	if reason != CloseEOF || !errors.Is(err, io.EOF) {
		t.Fatalf("close = (%v, %v), want CloseEOF", reason, err)
	}
	if len(replies) != 0 {
		t.Fatalf("error responses must never trigger replies, got %v", replies)
	}
	if len(msgs) != 2 || msgs[0].Kind != KindError || msgs[1].Kind != KindError {
		t.Fatalf("unexpected messages: %+v", msgs)
	}
	if string(msgs[0].ID) != "null" || msgs[0].Error.Code != ErrCodeParseError {
		t.Fatalf("first error msg = %+v", msgs[0])
	}
	if string(msgs[1].ID) != "5" || msgs[1].Error.Code != ErrCodeMethodNotFound {
		t.Fatalf("second error msg = %+v", msgs[1])
	}
}

func TestHalfFrameEOFAndReadError(t *testing.T) {
	t.Run("half_frame_eof", func(t *testing.T) {
		var out bytes.Buffer
		fr := NewFrameReader(strings.NewReader(`{"jsonrpc":"2.0","id":1`), NewFrameWriter(&out))
		_, err := fr.ReadMessage()
		if !errors.Is(err, ErrIncompleteFrame) {
			t.Fatalf("err = %v, want ErrIncompleteFrame", err)
		}
		if fr.CloseReason() != CloseIncompleteFrame {
			t.Fatalf("CloseReason = %v, want CloseIncompleteFrame", fr.CloseReason())
		}
		if out.Len() != 0 {
			t.Fatalf("expected no reply on half-frame EOF, got %q", out.String())
		}
	})

	t.Run("read_error", func(t *testing.T) {
		boom := errors.New("pipe broken")
		fr := NewFrameReader(&chunkedReader{data: []byte(`{"half"`), eofErr: boom}, nil)
		_, err := fr.ReadMessage()
		if !errors.Is(err, boom) {
			t.Fatalf("err = %v, want %v", err, boom)
		}
		if fr.CloseReason() != CloseReadError {
			t.Fatalf("CloseReason = %v, want CloseReadError", fr.CloseReason())
		}
	})
}

func TestFrameWriterValidationEncodingAndSizeLimit(t *testing.T) {
	var out bytes.Buffer
	fw := NewFrameWriter(&out)

	// Exact MaxFrameBytes frame must succeed.
	id1, _ := IntID(1)
	prefix := `{"jsonrpc":"2.0","id":1,"method":"protocol.ping","params":{"payload":"`
	suffix := `"}}`
	exactPayload := strings.Repeat("a", MaxFrameBytes-len(prefix)-len(suffix))
	paramsJSON, _ := json.Marshal(map[string]string{"payload": exactPayload})
	if err := fw.WriteMessage(NewRequest(id1, MethodPing, paramsJSON)); err != nil {
		t.Fatalf("exact MaxFrameBytes write failed: %v", err)
	}
	written := out.Bytes()
	if len(written) != MaxFrameBytes+1 || written[len(written)-1] != '\n' {
		t.Fatalf("written len = %d, want %d with trailing LF", len(written), MaxFrameBytes+1)
	}
	if !utf8.Valid(written) {
		t.Fatalf("written frame is not valid UTF-8")
	}

	// Over-limit frame (by 1 byte) must fail without writing any bytes and keep writer healthy.
	out.Reset()
	overPayload := strings.Repeat("a", MaxFrameBytes-len(prefix)-len(suffix)+1)
	overParams, _ := json.Marshal(map[string]string{"payload": overPayload})
	if err := fw.WriteMessage(NewRequest(id1, MethodPing, overParams)); !errors.Is(err, ErrFrameTooLarge) {
		t.Fatalf("over-limit err = %v, want ErrFrameTooLarge", err)
	}
	if out.Len() != 0 {
		t.Fatalf("over-limit write emitted %d bytes, want 0", out.Len())
	}

	// U+2028 expands from 3 bytes to 6 bytes (\u2028) even with HTML escaping disabled;
	// check limit is enforced on encoded bytes.
	errPrefix := `{"jsonrpc":"2.0","id":null,"error":{"code":-32603,"message":"`
	errSuffix := `"}}`
	avail := MaxFrameBytes - len(errPrefix) - len(errSuffix)
	// Number of U+2028 runes whose raw UTF-8 length (3*n) is < avail, but encoded length (6*n) is > avail.
	nRunes := avail/6 + 1
	msgU2028 := strings.Repeat("\u2028", nRunes)
	if len(msgU2028) >= avail {
		t.Fatalf("sanity: raw len %d should be < %d", len(msgU2028), avail)
	}
	if err := fw.WriteMessage(NewErrorResponse(NullID(), ErrCodeInternalError, msgU2028, nil)); !errors.Is(err, ErrFrameTooLarge) {
		t.Fatalf("U+2028 over-limit err = %v, want ErrFrameTooLarge", err)
	}
	if out.Len() != 0 {
		t.Fatalf("U+2028 over-limit write emitted %d bytes, want 0", out.Len())
	}

	// Unencodable / invalid message must fail without writing any bytes.
	if err := fw.WriteMessage(NewRequest(id1, MethodPing, json.RawMessage("{invalid"))); !errors.Is(err, ErrInvalidMessage) {
		t.Fatalf("invalid params err = %v, want ErrInvalidMessage", err)
	}
	if err := fw.WriteMessage(NewErrorResponse(NullID(), ErrCodeInternalError, "bad\xffutf8", nil)); !errors.Is(err, ErrInvalidUTF8) {
		t.Fatalf("invalid UTF-8 err = %v, want ErrInvalidUTF8", err)
	}
	if out.Len() != 0 {
		t.Fatalf("invalid writes emitted %d bytes, want 0", out.Len())
	}

	// Writer must still work normally for subsequent valid frames, and `<` must not be HTML-escaped.
	if err := fw.WriteMessage(NewErrorResponse(id1, ErrCodeInternalError, "<tag>", nil)); err != nil {
		t.Fatalf("subsequent write failed: %v", err)
	}
	if !strings.Contains(out.String(), `"<tag>"`) {
		t.Fatalf("expected unescaped <tag>, got %q", out.String())
	}
}

func TestFrameWriterConcurrent200Goroutines(t *testing.T) {
	const workers = 200
	var out bytes.Buffer
	fw := NewFrameWriter(&out)

	largePayload := strings.Repeat("z", 16*1024)
	var wg sync.WaitGroup
	errs := make(chan error, workers)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			id, err := IntID(int64(n))
			if err != nil {
				errs <- err
				return
			}
			params, _ := json.Marshal(map[string]any{"worker": n, "blob": largePayload})
			if err := fw.WriteMessage(NewRequest(id, MethodPing, params)); err != nil {
				errs <- err
			}
		}(i)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent write error: %v", err)
	}

	fr := NewFrameReader(&out, nil)
	seen := make(map[string]bool, workers)
	for {
		msg, err := fr.ReadMessage()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatalf("corrupted frame in concurrent output: %v", err)
		}
		key, err := RequestIDKey(msg.ID)
		if err != nil {
			t.Fatalf("bad ID %s: %v", string(msg.ID), err)
		}
		if seen[key] {
			t.Fatalf("duplicate frame for %s", key)
		}
		seen[key] = true
	}
	if len(seen) != workers {
		t.Fatalf("received %d frames, want %d", len(seen), workers)
	}
}

type failHalfwayWriter struct {
	limit int
	wrote int
	calls int
	err   error
}

func (f *failHalfwayWriter) Write(p []byte) (int, error) {
	f.calls++
	if f.wrote >= f.limit {
		return 0, f.err
	}
	allow := f.limit - f.wrote
	if allow >= len(p) {
		f.wrote += len(p)
		return len(p), nil
	}
	f.wrote += allow
	return allow, f.err
}

func TestFrameWriterPoisonsAfterPartialWriteError(t *testing.T) {
	boom := errors.New("broken pipe")
	dst := &failHalfwayWriter{limit: 10, err: boom}
	fw := NewFrameWriter(dst)

	id1, _ := IntID(1)
	err := fw.WriteMessage(NewRequest(id1, MethodPing, nil))
	if !errors.Is(err, boom) || !errors.Is(err, ErrWriterBroken) {
		t.Fatalf("first write err = %v, want ErrWriterBroken wrapping %v", err, boom)
	}
	callsAfterFail := dst.calls

	// Subsequent writes must fail immediately without calling dst.Write again.
	for i := 0; i < 3; i++ {
		err2 := fw.WriteMessage(NewRequest(id1, MethodPing, nil))
		if !errors.Is(err2, ErrWriterBroken) {
			t.Fatalf("retry %d err = %v, want ErrWriterBroken", i, err2)
		}
	}
	if dst.calls != callsAfterFail {
		t.Fatalf("underlying writer was called %d times after breaking (was %d)", dst.calls, callsAfterFail)
	}
	if !errors.Is(fw.Err(), ErrWriterBroken) {
		t.Fatalf("fw.Err() = %v, want ErrWriterBroken", fw.Err())
	}
}

func TestNumericRequestIDRepresentationsFromRawFrames(t *testing.T) {
	cases := []struct {
		rawID      string
		accept     bool
		wantWireID string
	}{
		{rawID: `1`, accept: true, wantWireID: `1`},
		{rawID: `0`, accept: true, wantWireID: `0`},
		{rawID: `"1"`, accept: true, wantWireID: `"1"`},
		{rawID: `9007199254740991`, accept: true, wantWireID: `9007199254740991`},
		{rawID: `1.0`, accept: true, wantWireID: `1`},
		{rawID: `1e0`, accept: true, wantWireID: `1`},
		{rawID: `1E0`, accept: true, wantWireID: `1`},
		{rawID: `10e-1`, accept: true, wantWireID: `1`},
		{rawID: `0.0`, accept: true, wantWireID: `0`},
		{rawID: `-0`, accept: true, wantWireID: `0`},
		{rawID: `1e15`, accept: true, wantWireID: `1000000000000000`},
		{rawID: `9007199254740991.0`, accept: true, wantWireID: `9007199254740991`},
		{rawID: `9007199254740991.4`, accept: true, wantWireID: `9007199254740991`},
		{rawID: `1.5`, accept: false, wantWireID: `null`},
		{rawID: `-1`, accept: false, wantWireID: `null`},
		{rawID: `9007199254740992`, accept: false, wantWireID: `null`},
		{rawID: `9007199254740993`, accept: false, wantWireID: `null`},
		{rawID: `1e400`, accept: false, wantWireID: `null`},
	}

	for _, tc := range cases {
		t.Run(tc.rawID, func(t *testing.T) {
			if tc.accept {
				validLine := fmt.Sprintf(`{"jsonrpc":"2.0","id":%s,"method":"protocol.ping"}`+"\n", tc.rawID)
				badMethodLine := fmt.Sprintf(`{"jsonrpc":"2.0","id":%s,"method":"bad"}`+"\n", tc.rawID)
				msgs, replies, reason, err := runStream(t, strings.NewReader(validLine+badMethodLine))
				if reason != CloseEOF || !errors.Is(err, io.EOF) {
					t.Fatalf("close = (%v, %v), want CloseEOF", reason, err)
				}
				if len(msgs) != 1 || msgs[0].Kind != KindRequest {
					t.Fatalf("got %d msgs (%+v), want 1 request", len(msgs), msgs)
				}
				if string(msgs[0].ID) != tc.wantWireID {
					t.Fatalf("parsed msg.ID = %s, want %s", string(msgs[0].ID), tc.wantWireID)
				}
				if len(replies) != 1 {
					t.Fatalf("got %d replies (%v), want 1 -32600 echo", len(replies), replies)
				}
				wantSub := `"id":` + tc.wantWireID + `,`
				if !strings.Contains(replies[0], wantSub) {
					t.Fatalf("-32600 echo reply = %s, want raw substring %s", replies[0], wantSub)
				}
				var out bytes.Buffer
				if err := NewFrameWriter(&out).WriteMessage(NewSuccessResponse(msgs[0].ID, json.RawMessage(`{"ok":true}`))); err != nil {
					t.Fatalf("WriteMessage: %v", err)
				}
				if !strings.Contains(out.String(), wantSub) {
					t.Fatalf("encoded success reply = %s, want raw substring %s", out.String(), wantSub)
				}
				return
			}

			rejectedLine := fmt.Sprintf(`{"jsonrpc":"2.0","id":%s,"method":"protocol.ping"}`+"\n", tc.rawID)
			trailingLine := `{"jsonrpc":"2.0","id":42,"method":"protocol.ping"}` + "\n"
			msgs, replies, reason, err := runStream(t, strings.NewReader(rejectedLine+trailingLine))
			if reason != CloseEOF || !errors.Is(err, io.EOF) {
				t.Fatalf("close = (%v, %v), want CloseEOF", reason, err)
			}
			if len(msgs) != 1 || string(msgs[0].ID) != "42" {
				t.Fatalf("got msgs %+v, want only trailing id=42 (connection stayed open)", msgs)
			}
			if len(replies) != 1 {
				t.Fatalf("got %d replies (%v), want 1 -32600", len(replies), replies)
			}
			if !strings.Contains(replies[0], `"id":null,`) || !strings.Contains(replies[0], `"code":-32600`) {
				t.Fatalf("reply = %s, want -32600 with id:null", replies[0])
			}
		})
	}
}

func TestInvalidJSONNumberRequestIDsReplyParseErrorAndClose(t *testing.T) {
	for _, rawID := range []string{"01", "+1", "1.", ".5"} {
		t.Run(rawID, func(t *testing.T) {
			badLine := fmt.Sprintf(`{"jsonrpc":"2.0","id":%s,"method":"protocol.ping"}`+"\n", rawID)
			trailing := `{"jsonrpc":"2.0","id":99,"method":"protocol.ping"}` + "\n"
			msgs, replies, reason, err := runStream(t, strings.NewReader(badLine+trailing))
			if reason != CloseParseError || !errors.Is(err, ErrParseError) {
				t.Fatalf("close = (%v, %v), want CloseParseError", reason, err)
			}
			if len(msgs) != 0 {
				t.Fatalf("expected 0 messages after parse error, got %+v", msgs)
			}
			if len(replies) != 1 || !strings.Contains(replies[0], `"id":null,`) || !strings.Contains(replies[0], `"code":-32700`) {
				t.Fatalf("replies = %v, want single -32700 with id:null", replies)
			}
		})
	}
}
