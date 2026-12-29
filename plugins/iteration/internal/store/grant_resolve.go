package store

import (
	"context"
	"strings"
)

// IterationGrant holds the resolved startup scope grant and dispatch context for an iteration.
type IterationGrant struct {
	GrantID       string
	ScopeID       string
	Purpose       string
	Host          string
	Cwd           string
	ParentTopicID string
	Platform      string
	Channel       string
}

// ResolveIterationGrant returns the canonical startup scope grant and dispatch context
// for an iteration. Explicit overrides take precedence when non-empty; otherwise values
// are resolved from DispatchConfig, falling back to ManagerConfig and LandingConfig.
// When GrantID is non-empty and ScopeID is still empty, ScopeID defaults to iterationID.
func (s *Store) ResolveIterationGrant(
	ctx context.Context,
	iterationID string,
	overrideGrantID string,
	overrideScopeID string,
	defaultPurpose string,
) IterationGrant {
	iterID := strings.TrimSpace(iterationID)
	res := IterationGrant{
		GrantID: strings.TrimSpace(overrideGrantID),
		ScopeID: strings.TrimSpace(overrideScopeID),
		Purpose: strings.TrimSpace(defaultPurpose),
	}
	if s == nil || iterID == "" {
		if res.GrantID != "" && res.ScopeID == "" {
			res.ScopeID = iterID
		}
		if res.Host == "" {
			res.Host = "local"
		}
		return res
	}
	if cfg, ok, err := s.GetDispatchConfig(ctx, iterID); err == nil && ok {
		if res.GrantID == "" {
			res.GrantID = strings.TrimSpace(cfg.GrantID)
		}
		if res.ScopeID == "" {
			res.ScopeID = strings.TrimSpace(cfg.ScopeID)
		}
		if res.Purpose == "" {
			res.Purpose = strings.TrimSpace(cfg.Purpose)
		}
		res.Host = strings.TrimSpace(cfg.Host)
		res.Cwd = strings.TrimSpace(cfg.Cwd)
		res.ParentTopicID = strings.TrimSpace(cfg.ParentTopicID)
		res.Platform = strings.TrimSpace(cfg.Platform)
		res.Channel = strings.TrimSpace(cfg.Channel)
	}
	if res.GrantID == "" || res.ScopeID == "" || res.Cwd == "" || res.Platform == "" || res.Channel == "" {
		if mcfg, ok, err := s.GetManagerConfig(ctx, iterID); err == nil && ok {
			if res.GrantID == "" {
				res.GrantID = strings.TrimSpace(mcfg.GrantID)
			}
			if res.ScopeID == "" {
				res.ScopeID = strings.TrimSpace(mcfg.ScopeID)
			}
			if res.Cwd == "" {
				res.Cwd = strings.TrimSpace(mcfg.Cwd)
			}
			if res.Platform == "" {
				res.Platform = strings.TrimSpace(mcfg.Platform)
			}
			if res.Channel == "" {
				res.Channel = strings.TrimSpace(mcfg.Channel)
			}
		}
	}
	if res.GrantID == "" {
		if lcfg, err := s.GetLandingConfig(ctx, iterID); err == nil {
			res.GrantID = strings.TrimSpace(lcfg.GrantID)
			if res.Host == "" {
				res.Host = strings.TrimSpace(lcfg.Host)
			}
			if res.Cwd == "" {
				res.Cwd = strings.TrimSpace(lcfg.RepoRoot)
			}
		}
	}
	if res.GrantID != "" && res.ScopeID == "" {
		res.ScopeID = iterID
	}
	if res.Host == "" {
		res.Host = "local"
	}
	return res
}
