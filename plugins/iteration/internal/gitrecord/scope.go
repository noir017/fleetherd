package gitrecord

import (
	"fmt"
	"path"
	"sort"
	"strings"
)

// NormalizeRepoPath converts a repository-relative path to canonical slash-separated form
// and rejects absolute paths or parent traversals.
func NormalizeRepoPath(raw string) (string, error) {
	trimmed := strings.TrimSpace(strings.ReplaceAll(raw, "\\", "/"))
	trimmed = strings.TrimPrefix(trimmed, "./")
	if trimmed == "" || trimmed == "." {
		return "", fmt.Errorf("%w: empty repository path", ErrInvalidInput)
	}
	if strings.HasPrefix(trimmed, "/") {
		return "", fmt.Errorf("%w: absolute path %q not allowed in repo scope", ErrInvalidInput, raw)
	}
	clean := path.Clean(trimmed)
	if clean == "." || clean == ".." || strings.HasPrefix(clean, "../") || strings.Contains(clean, "/../") {
		return "", fmt.Errorf("%w: path escapes repository root: %q", ErrInvalidInput, raw)
	}
	return clean, nil
}

// NormalizeScopePatterns validates and deduplicates path patterns used for scope checking.
func NormalizeScopePatterns(patterns []string) ([]string, error) {
	if len(patterns) == 0 {
		return []string{}, nil
	}
	seen := make(map[string]struct{}, len(patterns))
	out := make([]string, 0, len(patterns))
	for _, raw := range patterns {
		p := strings.TrimSpace(strings.ReplaceAll(raw, "\\", "/"))
		if p == "" {
			continue
		}
		p = strings.TrimPrefix(p, "./")
		if strings.HasPrefix(p, "/") {
			return nil, fmt.Errorf("%w: scope pattern %q must be relative", ErrInvalidInput, raw)
		}
		trailingSlash := strings.HasSuffix(p, "/")
		trimmed := strings.TrimSuffix(p, "/")
		if trimmed == "" || trimmed == "." {
			p = "**"
		} else {
			clean := path.Clean(trimmed)
			if clean == ".." || strings.HasPrefix(clean, "../") || strings.Contains(clean, "/../") {
				return nil, fmt.Errorf("%w: scope pattern %q escapes repository root", ErrInvalidInput, raw)
			}
			p = clean
			if trailingSlash {
				p += "/**"
			}
		}
		if _, dup := seen[p]; dup {
			continue
		}
		seen[p] = struct{}{}
		out = append(out, p)
	}
	sort.Strings(out)
	return out, nil
}

// MatchScopePattern matches a repo-relative file path against a normalized glob/prefix pattern.
// Supports exact paths, directory prefixes (trailing "/" normalized to "/**"), "*", "?", and "**".
func MatchScopePattern(pattern, filePath string) bool {
	p := strings.TrimPrefix(strings.ReplaceAll(strings.TrimSpace(pattern), "\\", "/"), "./")
	f := strings.TrimPrefix(strings.ReplaceAll(strings.TrimSpace(filePath), "\\", "/"), "./")
	if p == "" || f == "" {
		return false
	}
	if p == "**" || p == "*" && !strings.Contains(f, "/") {
		return true
	}
	if strings.HasSuffix(p, "/") {
		p += "**"
	}
	patSegs := strings.Split(p, "/")
	fileSegs := strings.Split(f, "/")
	return matchSegments(patSegs, fileSegs)
}

func matchSegments(pat, segs []string) bool {
	if len(pat) == 0 {
		return len(segs) == 0
	}
	if pat[0] == "**" {
		// "**" matches zero or more path segments.
		if matchSegments(pat[1:], segs) {
			return true
		}
		if len(segs) > 0 {
			return matchSegments(pat, segs[1:])
		}
		return false
	}
	if len(segs) == 0 {
		return false
	}
	ok, err := path.Match(pat[0], segs[0])
	if err != nil || !ok {
		return false
	}
	return matchSegments(pat[1:], segs[1:])
}

// EvaluateScope returns sorted unique paths from changedPaths that violate allowed/denied rules.
// If allowed is non-empty, every path must match at least one allowed pattern.
// Any path matching a denied pattern is always out of scope, even if it also matches allowed.
func EvaluateScope(changedPaths, allowed, denied []string) []string {
	if len(changedPaths) == 0 || (len(allowed) == 0 && len(denied) == 0) {
		return []string{}
	}
	seen := make(map[string]struct{})
	out := make([]string, 0)
	for _, raw := range changedPaths {
		norm, err := NormalizeRepoPath(raw)
		if err != nil {
			// Invalid/escaping path is unconditionally out of scope.
			if _, dup := seen[raw]; !dup {
				seen[raw] = struct{}{}
				out = append(out, raw)
			}
			continue
		}
		inAllowed := len(allowed) == 0
		for _, pat := range allowed {
			if MatchScopePattern(pat, norm) {
				inAllowed = true
				break
			}
		}
		inDenied := false
		for _, pat := range denied {
			if MatchScopePattern(pat, norm) {
				inDenied = true
				break
			}
		}
		if !inAllowed || inDenied {
			if _, dup := seen[norm]; !dup {
				seen[norm] = struct{}{}
				out = append(out, norm)
			}
		}
	}
	sort.Strings(out)
	return out
}
