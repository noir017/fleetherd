package roles_test

import (
	"errors"
	"testing"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
)

// I06: role config validation rejects missing required roles and unapproved candidates.
func TestValidateRoleConfig(t *testing.T) {
	approved := map[string]struct{}{"codex": {}, "claude": {}, "gemini": {}}

	// Missing worker is always rejected.
	err := roles.ValidateConfig(roles.Config{
		Reviewer: []domain.RoleCandidate{{AgentID: "codex"}},
	}, roles.Requirements{VerificationMode: domain.VerifyAll, ApprovedAgents: approved})
	if !errors.Is(err, roles.ErrMissingRequiredRole) {
		t.Fatalf("missing worker err = %v, want ErrMissingRequiredRole", err)
	}

	// Missing reviewer rejected when verification != none.
	err = roles.ValidateConfig(roles.Config{
		Worker: []domain.RoleCandidate{{AgentID: "claude"}},
	}, roles.Requirements{VerificationMode: domain.VerifyOnDemand, ApprovedAgents: approved})
	if !errors.Is(err, roles.ErrMissingRequiredRole) {
		t.Fatalf("missing reviewer err = %v, want ErrMissingRequiredRole", err)
	}

	// Missing reviewer allowed when verification == none.
	err = roles.ValidateConfig(roles.Config{
		Worker: []domain.RoleCandidate{{AgentID: "claude"}},
	}, roles.Requirements{VerificationMode: domain.VerifyNone, ApprovedAgents: approved})
	if err != nil {
		t.Fatalf("VerifyNone without reviewer unexpected err = %v", err)
	}

	// Missing manager rejected when NeedsManager is true.
	err = roles.ValidateConfig(roles.Config{
		Worker: []domain.RoleCandidate{{AgentID: "claude"}},
	}, roles.Requirements{VerificationMode: domain.VerifyNone, NeedsManager: true, ApprovedAgents: approved})
	if !errors.Is(err, roles.ErrMissingRequiredRole) {
		t.Fatalf("missing manager err = %v, want ErrMissingRequiredRole", err)
	}

	// Unapproved agent rejected.
	err = roles.ValidateConfig(roles.Config{
		Worker: []domain.RoleCandidate{{AgentID: "rogue-agent"}},
	}, roles.Requirements{VerificationMode: domain.VerifyNone, ApprovedAgents: approved})
	if !errors.Is(err, roles.ErrUnapprovedAgent) {
		t.Fatalf("unapproved agent err = %v, want ErrUnapprovedAgent", err)
	}

	// Duplicate candidate rejected.
	err = roles.ValidateConfig(roles.Config{
		Worker: []domain.RoleCandidate{
			{AgentID: "codex", Model: "gpt-5", Thinking: "high"},
			{AgentID: "codex", Model: "gpt-5", Thinking: "high"},
		},
	}, roles.Requirements{VerificationMode: domain.VerifyNone, ApprovedAgents: approved})
	if !errors.Is(err, roles.ErrInvalidCandidate) {
		t.Fatalf("duplicate candidate err = %v, want ErrInvalidCandidate", err)
	}
}

// I06: primary stays selected when busy (concurrent sessions allowed); falls through only on quota exhaustion / unavailability.
func TestPrioritySelection(t *testing.T) {
	candidates := []domain.RoleCandidate{
		{Role: domain.RoleWorker, Ordinal: 0, AgentID: "codex"},
		{Role: domain.RoleWorker, Ordinal: 1, AgentID: "claude"},
		{Role: domain.RoleWorker, Ordinal: 2, AgentID: "gemini"},
	}
	approved := map[string]struct{}{"codex": {}, "claude": {}, "gemini": {}}

	// 1. Primary is busy with multiple active sessions -> STILL selects primary!
	res, err := roles.SelectCandidate(candidates, map[string]roles.AgentAvailability{
		"codex":  {Status: roles.AgentBusy, ActiveSessions: 3},
		"claude": {Status: roles.AgentAvailable},
	}, approved)
	if err != nil || res.Candidate.AgentID != "codex" || len(res.Skipped) != 0 {
		t.Fatalf("busy primary should still be selected, got (%+v, %v)", res, err)
	}

	// 2. Primary quota exhausted -> falls through to #2 (even if #2 is busy!).
	res, err = roles.SelectCandidate(candidates, map[string]roles.AgentAvailability{
		"codex":  {Status: roles.AgentQuotaExhausted, Reason: "daily quota reached"},
		"claude": {Status: roles.AgentBusy, ActiveSessions: 2},
	}, approved)
	if err != nil || res.Candidate.AgentID != "claude" || len(res.Skipped) != 1 || res.Skipped[0].AgentID != "codex" {
		t.Fatalf("expected fallback to claude, got (%+v, %v)", res, err)
	}

	// 3. All candidates exhausted/unavailable -> ErrNoAvailableCandidate with skip reasons.
	res, err = roles.SelectCandidate(candidates, map[string]roles.AgentAvailability{
		"codex":  {Status: roles.AgentQuotaExhausted},
		"claude": {Status: roles.AgentUnavailable, Reason: "host offline"},
		"gemini": {Status: roles.AgentQuotaExhausted},
	}, approved)
	if !errors.Is(err, roles.ErrNoAvailableCandidate) || len(res.Skipped) != 3 {
		t.Fatalf("expected ErrNoAvailableCandidate with 3 skips, got (%+v, %v)", res, err)
	}

	// 4. Primary revoked from approved set -> skipped in favor of approved #2.
	restricted := map[string]struct{}{"claude": {}}
	res, err = roles.SelectCandidate(candidates, map[string]roles.AgentAvailability{
		"codex":  {Status: roles.AgentAvailable},
		"claude": {Status: roles.AgentAvailable},
	}, restricted)
	if err != nil || res.Candidate.AgentID != "claude" || len(res.Skipped) != 1 || res.Skipped[0].Reason != "unapproved" {
		t.Fatalf("expected unapproved codex to be skipped, got (%+v, %v)", res, err)
	}
}
