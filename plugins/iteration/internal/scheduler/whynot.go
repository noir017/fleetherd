package scheduler

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
)

const (
	// CodeSlotsFull and CodeNoWorker are what WhyNot answers besides the codes of the gates.
	CodeSlotsFull = "slots_full"
	CodeNoWorker  = "no_available_worker"
	// CodeNoCandidate: nobody the iteration names may do it, so waiting does not help.
	CodeNoCandidate = "no_candidate"
)

// WhyNot says what keeps a task that is ready from being handed out right now, asking what Wake asks in the same order,
// and nil when nothing does. It takes no slot and starts nothing.
func (m *Manager) WhyNot(ctx context.Context, iterationID, taskID string) (*BlockedItem, error) {
	it, err := m.store.GetIteration(ctx, iterationID)
	if err != nil {
		return nil, err
	}
	task, err := m.store.GetTask(ctx, iterationID, taskID)
	if err != nil {
		return nil, err
	}
	active, err := m.store.ListActiveDispatchClaims(ctx, iterationID)
	if err != nil {
		return nil, err
	}
	now := time.UnixMilli(m.store.NowMs()).UTC()
	gates := m.snapshotGates()
	if len(active) >= it.MaxConcurrency {
		return &BlockedItem{TaskID: taskID, Gate: "slots", Code: CodeSlotsFull, Scope: GateScopeIteration, Reason: fmt.Sprintf("%d of %d at work", len(active), it.MaxConcurrency)}, nil
	}
	for _, t := range []*domain.Task{nil, &task} {
		if b, err := evalGates(ctx, gates, DispatchGateContext{Iteration: it, ActiveClaims: len(active), Now: now, Task: t}); err != nil || b != nil {
			return b, err
		}
	}
	cfg, _, err := m.store.GetDispatchConfig(ctx, iterationID)
	if err != nil {
		return nil, err
	}
	var approved map[string]struct{}
	if cfg.HasApprovedAgents {
		approved = make(map[string]struct{}, len(cfg.ApprovedAgents))
		for _, a := range cfg.ApprovedAgents {
			approved[a] = struct{}{}
		}
	}
	all, err := m.store.ListRoleCandidates(ctx, iterationID)
	if err != nil {
		return nil, err
	}
	states, err := m.loadAgentStates(ctx, iterationID, active)
	if err != nil {
		return nil, err
	}
	states = roles.For(iterationID+"/"+taskID, states)
	var workers []domain.RoleCandidate
	for _, c := range all {
		if c.Role != domain.RoleWorker {
			continue
		}
		workers = append(workers, c)
		b, err := evalGates(ctx, gates, DispatchGateContext{Iteration: it, ActiveClaims: len(active), Now: now, Task: &task, Candidate: &c})
		if err != nil {
			return nil, err
		}
		if b != nil && b.Scope != GateScopeCandidate {
			return b, nil
		}
		if b != nil {
			states[c.AgentID] = roles.AgentAvailability{Status: roles.AgentUnavailable, Reason: b.Code}
		}
	}
	sel, err := roles.SelectCandidate(workers, states, approved)
	if err == nil {
		return nil, nil
	}
	if !errors.Is(err, roles.ErrNoAvailableCandidate) {
		return nil, err
	}
	out := &BlockedItem{TaskID: taskID, Gate: "role_selection", Code: CodeNoCandidate, Scope: GateScopeIteration, Reason: "no agent that may do it"}
	for _, s := range sel.Skipped {
		if s.Reason != "unapproved" && s.Reason != "unknown_status" {
			out.Code, out.Reason = CodeNoWorker, s.AgentID+": "+s.Reason
		}
	}
	return out, nil
}
