package acceptance

import (
	"path"
	"strings"
)

// NormalizePath cleans a relative file path to forward-slash form without leading ./ or /.
func NormalizePath(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	normalized := strings.ReplaceAll(trimmed, "\\", "/")
	normalized = strings.TrimPrefix(normalized, "./")
	normalized = strings.TrimLeft(normalized, "/")
	cleaned := path.Clean(normalized)
	if cleaned == "." {
		return ""
	}
	return cleaned
}

// MatchGlob matches a normalized relative file path against a glob pattern supporting **, *, ?, and trailing /.
func MatchGlob(pattern, target string) bool {
	p := strings.TrimSpace(pattern)
	if p == "" {
		return false
	}
	p = strings.ReplaceAll(p, "\\", "/")
	trailingSlash := strings.HasSuffix(p, "/")
	p = strings.TrimPrefix(p, "./")
	p = strings.TrimLeft(p, "/")
	if trailingSlash {
		p = strings.TrimRight(p, "/") + "/**"
	}

	t := NormalizePath(target)
	if t == "" {
		return false
	}

	pSegs := strings.Split(p, "/")
	tSegs := strings.Split(t, "/")
	return matchSegments(pSegs, tSegs)
}

func matchSegments(pSegs, tSegs []string) bool {
	if len(pSegs) == 0 {
		return len(tSegs) == 0
	}
	if pSegs[0] == "**" {
		// ** matches zero segments
		if matchSegments(pSegs[1:], tSegs) {
			return true
		}
		// or consumes one target segment and continues matching **
		if len(tSegs) > 0 {
			return matchSegments(pSegs, tSegs[1:])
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
	return matchSegments(pSegs[1:], tSegs[1:])
}
