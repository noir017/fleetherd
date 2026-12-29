package topicsclient

import (
	"strings"
	"testing"
	"unicode/utf8"
)

func TestTruncateTitle(t *testing.T) {
	if got := TruncateTitle("  short title\nwith line  "); got != "short title with line" {
		t.Fatalf("short title: got %q", got)
	}

	longASCII := strings.Repeat("a", 400)
	gotASCII := TruncateTitle(longASCII)
	if n := utf8.RuneCountInString(gotASCII); n > MaxTitleRunes {
		t.Fatalf("long ASCII rune count = %d, want <= %d", n, MaxTitleRunes)
	}
	if !strings.HasSuffix(gotASCII, "…") {
		t.Fatalf("expected ellipsis suffix, got %q", gotASCII)
	}

	longZH := strings.Repeat("中文标题测试", 60)
	gotZH := TruncateTitle(longZH)
	if !utf8.ValidString(gotZH) {
		t.Fatalf("truncated Chinese title is invalid UTF-8")
	}
	if n := utf8.RuneCountInString(gotZH); n > MaxTitleRunes {
		t.Fatalf("long Chinese rune count = %d, want <= %d", n, MaxTitleRunes)
	}
	if !strings.HasSuffix(gotZH, "…") {
		t.Fatalf("expected ellipsis suffix, got %q", gotZH)
	}
}
