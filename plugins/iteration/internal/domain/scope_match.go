package domain

import (
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
)

// NormalizeScopePath converts a repo-relative path to canonical slash-separated form
// without leading "./" or "/". Returns ("", false) for empty paths, ".", or paths that
// escape the repository root via "..".
func NormalizeScopePath(raw string) (string, bool) {
	s := strings.TrimSpace(strings.ReplaceAll(raw, "\\", "/"))
	if s == "" {
		return "", false
	}
	for strings.HasPrefix(s, "./") {
		s = strings.TrimPrefix(s, "./")
	}
	s = strings.TrimLeft(s, "/")
	if s == "" || s == "." {
		return "", false
	}
	cleaned := path.Clean(s)
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") || strings.Contains(cleaned, "/../") {
		return "", false
	}
	return cleaned, true
}

func normalizeScopePattern(raw string) (string, bool) {
	p := strings.TrimSpace(strings.ReplaceAll(raw, "\\", "/"))
	if p == "" {
		return "", false
	}
	trailingSlash := strings.HasSuffix(p, "/")
	for strings.HasPrefix(p, "./") {
		p = strings.TrimPrefix(p, "./")
	}
	p = strings.TrimLeft(p, "/")
	trimmed := strings.TrimRight(p, "/")
	if trimmed == "" || trimmed == "." {
		if trailingSlash {
			return "**", true
		}
		return "", false
	}
	cleaned := path.Clean(trimmed)
	if cleaned == ".." || strings.HasPrefix(cleaned, "../") || strings.Contains(cleaned, "/../") {
		return "", false
	}
	if trailingSlash {
		return cleaned + "/**", true
	}
	return cleaned, true
}

func hasGlobMeta(p string) bool {
	return strings.ContainsAny(p, "*?[")
}

// MatchScopePath is the single canonical matcher for scope and path glob rules across
// planner exploration scopes, acceptance policies, and git record scope checks.
//
// Supported forms:
//   - Plain path/directory prefix (no glob meta, e.g. "secrets", "src/core"): matches exact path or any descendant.
//   - Trailing slash (e.g. "auth/"): normalized to "auth/**".
//   - Glob patterns with "*", "?", "[...]", and "**" (matches zero or more path segments).
//   - Single-segment globs without "/" (e.g. "*.md"): match a filename at any depth.
//   - Case-insensitive Unicode matching; "./" is stripped and ".." escaping repo root never matches.
func MatchScopePath(pattern, target string) bool {
	p, ok := normalizeScopePattern(pattern)
	if !ok {
		return false
	}
	t, ok := NormalizeScopePath(target)
	if !ok {
		return false
	}
	p = strings.ToLower(p)
	t = strings.ToLower(t)

	if p == "**" {
		return true
	}
	if !hasGlobMeta(p) {
		return t == p || strings.HasPrefix(t, p+"/")
	}

	tSegs := strings.Split(t, "/")
	if !strings.Contains(p, "/") {
		// Single-segment glob like "*.md" matches at any depth.
		return matchScopeSegments([]string{"**", p}, tSegs)
	}
	pSegs := strings.Split(p, "/")
	return matchScopeSegments(pSegs, tSegs)
}

func matchScopeSegments(pSegs, tSegs []string) bool {
	if len(pSegs) == 0 {
		return len(tSegs) == 0
	}
	if pSegs[0] == "**" {
		if matchScopeSegments(pSegs[1:], tSegs) {
			return true
		}
		if len(tSegs) > 0 {
			return matchScopeSegments(pSegs, tSegs[1:])
		}
		return false
	}
	if len(tSegs) == 0 {
		return false
	}
	matched, err := path.Match(pSegs[0], tSegs[0])
	if err != nil || !matched {
		return false
	}
	return matchScopeSegments(pSegs[1:], tSegs[1:])
}

const maxScopeScanEntries = 5000

// FindUnmatchedScopePatterns scans a local repository directory and returns any pattern
// from patterns that matches zero files or directories in the repository.
// Returns nil if repoDir is empty or does not exist locally.
func FindUnmatchedScopePatterns(repoDir string, patterns []string) []string {
	dir := strings.TrimSpace(repoDir)
	if dir == "" || len(patterns) == 0 {
		return nil
	}
	info, err := os.Stat(dir)
	if err != nil || !info.IsDir() {
		return nil
	}

	paths := make([]string, 0, 128)
	_ = filepath.WalkDir(dir, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if p == dir {
			return nil
		}
		name := d.Name()
		if d.IsDir() && (name == ".git" || name == "node_modules" || name == ".worktrees") {
			return filepath.SkipDir
		}
		rel, rErr := filepath.Rel(dir, p)
		if rErr != nil {
			return nil
		}
		if norm, ok := NormalizeScopePath(rel); ok {
			paths = append(paths, norm)
			if len(paths) >= maxScopeScanEntries {
				return fs.SkipAll
			}
		}
		return nil
	})

	unmatched := make([]string, 0)
	for _, raw := range patterns {
		pat := strings.TrimSpace(raw)
		if pat == "" {
			continue
		}
		hit := false
		for _, candidate := range paths {
			if MatchScopePath(pat, candidate) {
				hit = true
				break
			}
		}
		if !hit {
			unmatched = append(unmatched, pat)
		}
	}
	return unmatched
}
