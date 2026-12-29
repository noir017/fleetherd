package artifacts

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestValidateRelativePathAndSymlinkContainment(t *testing.T) {
	for _, bad := range []string{"/etc/passwd", "../outside.txt", "a/../../outside.txt", "~/secret.txt", "C:\\temp\\a.txt"} {
		if _, err := validateRelativePath(bad); !errors.Is(err, ErrInvalidArtifact) {
			t.Fatalf("expected ErrInvalidArtifact for %q, got %v", bad, err)
		}
	}
	if clean, err := validateRelativePath("reports/out.md"); err != nil || clean != "reports/out.md" {
		t.Fatalf("expected valid relative path, got %q err=%v", clean, err)
	}

	base := t.TempDir()
	workDir := filepath.Join(base, "work")
	outsideFile := filepath.Join(base, "outside.txt")
	if err := os.MkdirAll(workDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(outsideFile, []byte("secret"), 0o644); err != nil {
		t.Fatal(err)
	}
	escapeLink := filepath.Join(workDir, "escape.txt")
	if err := os.Symlink(outsideFile, escapeLink); err != nil {
		t.Fatal(err)
	}
	err := ensureLocalPathContained("local", workDir, "escape.txt")
	if !errors.Is(err, ErrInvalidArtifact) || !strings.Contains(err.Error(), "outside") {
		t.Fatalf("expected symlink escape rejection, got %v", err)
	}

	insideFile := filepath.Join(workDir, "inside.txt")
	if err := os.WriteFile(insideFile, []byte("ok"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := ensureLocalPathContained("local", workDir, "inside.txt"); err != nil {
		t.Fatalf("expected inside file allowed, got %v", err)
	}
}
