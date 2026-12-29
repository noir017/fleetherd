package acceptance

import (
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

// NormalizePath cleans a relative file path to forward-slash form without leading ./ or /.
func NormalizePath(raw string) string {
	cleaned, ok := domain.NormalizeScopePath(raw)
	if !ok {
		return ""
	}
	return cleaned
}

// MatchGlob matches a normalized relative file path against a glob pattern supporting **, *, ?, and trailing /.
func MatchGlob(pattern, target string) bool {
	return domain.MatchScopePath(pattern, target)
}
