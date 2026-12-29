package domain

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func TestMatchScopePath(t *testing.T) {
	cases := []struct {
		pattern string
		target  string
		want    bool
	}{
		// Directory glob and plain directory prefix
		{"secrets/**", "secrets", true},
		{"secrets/**", "secrets/keys", true},
		{"secrets/**", "secrets/a/b/c.env", true},
		{"secrets/**", "other/secrets/keys", false},
		{"**/secrets/**", "secrets", true},
		{"**/secrets/**", "secrets/keys", true},
		{"**/secrets/**", "a/b/secrets/keys", true},
		{"**/secrets/**", "a/b/secrets2/keys", false},
		{"src/core/**", "src/core/engine.go", true},
		{"src/core/**", "src/core/sub/engine.go", true},
		{"src/core/**", "src/core2/engine.go", false},
		{"secrets", "secrets", true},
		{"secrets", "secrets/keys", true},
		{"secrets", "secrets2/keys", false},

		// Single-segment glob matches at any depth
		{"*.md", "README.md", true},
		{"*.md", "docs/guide.md", true},
		{"*.md", "docs/sub/notes.MD", true},
		{"*.md", "docs/guide.txt", false},

		// Case-insensitive handling
		{"Secrets/**", "secrets/Keys.txt", true},
		{"SRC/CORE/**", "src/core/Main.go", true},

		// ./ and .. handling
		{"./secrets/**", "./secrets/keys", true},
		{"secrets/**", "src/../secrets/keys", true},
		{"secrets/**", "../secrets/keys", false},
		{"../secrets/**", "secrets/keys", false},
		{"secrets/**", "../../etc/passwd", false},

		// Chinese paths
		{"文档/**", "文档/设计.md", true},
		{"**/机密/**", "项目/机密/凭证.json", true},
		{"机密", "机密/密钥", true},
		{"*.md", "文档/说明.md", true},

		// Trailing slash & single-level *
		{"auth/", "auth/login.go", true},
		{"auth/", "auth/sub/jwt.go", true},
		{"src/*/config.go", "src/app/config.go", true},
		{"src/*/config.go", "src/a/b/config.go", false},
		{"go.mod", "./go.mod", true},
	}
	for _, tc := range cases {
		if got := MatchScopePath(tc.pattern, tc.target); got != tc.want {
			t.Errorf("MatchScopePath(%q, %q) = %v, want %v", tc.pattern, tc.target, got, tc.want)
		}
	}
}

func TestFindUnmatchedScopePatterns(t *testing.T) {
	dir := t.TempDir()
	for _, rel := range []string{
		"README.md",
		"src/core/app.go",
		"secrets/keys.txt",
		"文档/说明.md",
	} {
		full := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	got := FindUnmatchedScopePatterns(dir, []string{
		"secrets/**",
		"src/core/**",
		"*.md",
		"文档/**",
		"nonexistent/**",
		"*.rs",
	})
	want := []string{"nonexistent/**", "*.rs"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("FindUnmatchedScopePatterns = %v, want %v", got, want)
	}
}
