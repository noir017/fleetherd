package topicsclient

import (
	"errors"
	"fmt"
	"strings"
	"testing"
	"unicode/utf8"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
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

func TestIsAuthorizationOrCardError(t *testing.T) {
	if IsAuthorizationOrCardError(nil) {
		t.Fatalf("nil should be false")
	}
	if IsAuthorizationOrCardError(errors.New("connection reset by peer")) {
		t.Fatalf("network error should be false")
	}
	if !IsAuthorizationOrCardError(fmt.Errorf("open work session: %w", gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, "denied", nil))) {
		t.Fatalf("wrapped PERMISSION_DENIED should be true")
	}
	if !IsAuthorizationOrCardError(errors.New("open work session: failed to post confirmation card")) {
		t.Fatalf("card delivery failure should be true")
	}
}
