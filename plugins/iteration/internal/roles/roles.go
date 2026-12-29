package roles

import (
	"errors"
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

var (
	ErrMissingRequiredRole  = errors.New("missing required role")
	ErrInvalidCandidate     = errors.New("invalid role candidate")
	ErrUnapprovedAgent      = errors.New("candidate agent is outside approved scope")
	ErrNoAvailableCandidate = errors.New("no available candidate for role")
)

// Requirements describes which roles and approval constraints apply to an iteration.
type Requirements struct {
	VerificationMode domain.VerificationMode
	NeedsManager     bool
	// ApprovedAgents, when non-nil, restricts every candidate to this allowlist.
	ApprovedAgents map[string]struct{}
}

// Config holds ordered candidate lists per role.
type Config struct {
	Manager  []domain.RoleCandidate
	Worker   []domain.RoleCandidate
	Reviewer []domain.RoleCandidate
}

// ValidateConfig validates role presence, candidate fields, duplicates, and approved scope.
func ValidateConfig(cfg Config, req Requirements) error {
	if req.VerificationMode == "" {
		req.VerificationMode = domain.VerifyAll
	}
	if !req.VerificationMode.Valid() {
		return fmt.Errorf("%w: invalid verification mode %q", domain.ErrInvalidInput, req.VerificationMode)
	}

	if len(cfg.Worker) == 0 {
		return fmt.Errorf("%w: worker role requires at least one candidate", ErrMissingRequiredRole)
	}
	if req.NeedsManager && len(cfg.Manager) == 0 {
		return fmt.Errorf("%w: manager role is required when manager-dependent features are enabled", ErrMissingRequiredRole)
	}
	if req.VerificationMode != domain.VerifyNone && len(cfg.Reviewer) == 0 {
		return fmt.Errorf("%w: reviewer role is required when verificationMode is %q", ErrMissingRequiredRole, req.VerificationMode)
	}

	if err := validateRoleList(domain.RoleManager, cfg.Manager, req.ApprovedAgents); err != nil {
		return err
	}
	if err := validateRoleList(domain.RoleWorker, cfg.Worker, req.ApprovedAgents); err != nil {
		return err
	}
	if err := validateRoleList(domain.RoleReviewer, cfg.Reviewer, req.ApprovedAgents); err != nil {
		return err
	}
	return nil
}

func validateRoleList(role domain.RoleName, list []domain.RoleCandidate, approved map[string]struct{}) error {
	type candKey struct {
		agentID  string
		model    string
		thinking string
	}
	seen := make(map[candKey]struct{}, len(list))
	for i, c := range list {
		if c.Role != "" && c.Role != role {
			return fmt.Errorf("%w: candidate %d under %s has mismatched role %q", ErrInvalidCandidate, i, role, c.Role)
		}
		agentID := strings.TrimSpace(c.AgentID)
		if agentID == "" {
			return fmt.Errorf("%w: %s candidate %d has empty agentId", ErrInvalidCandidate, role, i)
		}
		if approved != nil {
			if _, ok := approved[agentID]; !ok {
				return fmt.Errorf("%w: %s candidate %q", ErrUnapprovedAgent, role, agentID)
			}
		}
		k := candKey{agentID: agentID, model: c.Model, thinking: c.Thinking}
		if _, dup := seen[k]; dup {
			return fmt.Errorf("%w: duplicate %s candidate %q (model=%q thinking=%q)", ErrInvalidCandidate, role, agentID, c.Model, c.Thinking)
		}
		seen[k] = struct{}{}
	}
	return nil
}

// Flatten normalizes a validated Config into ordered domain.RoleCandidate rows for persistence.
func Flatten(cfg Config) []domain.RoleCandidate {
	var out []domain.RoleCandidate
	appendRole := func(role domain.RoleName, list []domain.RoleCandidate) {
		for i, c := range list {
			c.Role = role
			c.Ordinal = i
			out = append(out, c)
		}
	}
	appendRole(domain.RoleManager, cfg.Manager)
	appendRole(domain.RoleWorker, cfg.Worker)
	appendRole(domain.RoleReviewer, cfg.Reviewer)
	return out
}

// AgentStatus describes the runtime availability of a candidate agent.
type AgentStatus string

const (
	AgentAvailable      AgentStatus = "available"
	AgentBusy           AgentStatus = "busy"
	AgentQuotaExhausted AgentStatus = "quota_exhausted"
	AgentUnavailable    AgentStatus = "unavailable"
)

// AgentAvailability reports an agent's current runtime status.
type AgentAvailability struct {
	Status         AgentStatus
	ActiveSessions int
	Reason         string
	// Trial: its last failure is not followed by anything handed in yet. One job at a time finds out whether it is back.
	Trial bool
	// Holder is that job, "iteration/task", while it is at it. For any other the agent is out.
	Holder string
}

// SkippedCandidate records why a higher-priority candidate was passed over.
type SkippedCandidate struct {
	AgentID string `json:"agentId"`
	Reason  string `json:"reason"`
}

// SelectionResult contains the chosen candidate and any higher-priority skips.
type SelectionResult struct {
	Candidate domain.RoleCandidate `json:"candidate"`
	Skipped   []SkippedCandidate   `json:"skipped,omitempty"`
}

// For returns states as the job self, "iteration/task", finds them: an agent whose trial another job has is out for it.
func For(self string, states map[string]AgentAvailability) map[string]AgentAvailability {
	out := make(map[string]AgentAvailability, len(states))
	for id, st := range states {
		if st.Trial && st.Holder != "" && st.Holder != self {
			st = AgentAvailability{Status: AgentUnavailable, Reason: "on_trial"}
		}
		out[id] = st
	}
	return out
}

// SelectCandidate chooses the highest-priority selectable candidate.
// Pure priority rule: a busy primary candidate is STILL selected (same agent may run
// concurrent sessions up to the iteration's max_concurrency). Selection falls through to
// the next candidate ONLY when the candidate is quota_exhausted, unavailable, or unapproved.
func SelectCandidate(
	candidates []domain.RoleCandidate,
	states map[string]AgentAvailability,
	approvedAgents map[string]struct{},
) (SelectionResult, error) {
	if len(candidates) == 0 {
		return SelectionResult{}, ErrNoAvailableCandidate
	}
	var skipped []SkippedCandidate
	for _, c := range candidates {
		if approvedAgents != nil {
			if _, ok := approvedAgents[c.AgentID]; !ok {
				skipped = append(skipped, SkippedCandidate{
					AgentID: c.AgentID,
					Reason:  "unapproved",
				})
				continue
			}
		}
		st, hasState := states[c.AgentID]
		if !hasState || st.Status == "" {
			st.Status = AgentAvailable
		}
		switch st.Status {
		case AgentAvailable, AgentBusy:
			return SelectionResult{
				Candidate: c,
				Skipped:   skipped,
			}, nil
		case AgentQuotaExhausted:
			reason := st.Reason
			if reason == "" {
				reason = string(AgentQuotaExhausted)
			}
			skipped = append(skipped, SkippedCandidate{AgentID: c.AgentID, Reason: reason})
		case AgentUnavailable:
			reason := st.Reason
			if reason == "" {
				reason = string(AgentUnavailable)
			}
			skipped = append(skipped, SkippedCandidate{AgentID: c.AgentID, Reason: reason})
		default:
			skipped = append(skipped, SkippedCandidate{AgentID: c.AgentID, Reason: "unknown_status"})
		}
	}
	return SelectionResult{Skipped: skipped}, ErrNoAvailableCandidate
}
