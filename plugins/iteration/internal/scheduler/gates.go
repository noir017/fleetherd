package scheduler

import (
	"context"
	"fmt"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
)

// GateScope defines how broadly a gate's denial applies during a scheduling pass.
type GateScope string

const (
	// GateScopeIteration blocks all new dispatches in this iteration for the current pass
	// (e.g., paused_scheduling, outside time window, daily token budget or task cap reached).
	GateScopeIteration GateScope = "iteration"
	// GateScopeTask skips only the evaluated task and continues trying other ready tasks
	// (e.g., task pending plan approval, shared-directory conflict).
	GateScopeTask GateScope = "task"
	// GateScopeCandidate rejects only the evaluated agent candidate so selection falls through
	// to the next candidate in priority order (e.g., per-agent quota exhausted).
	GateScopeCandidate GateScope = "candidate"
)

// GateDecision is returned by a DispatchGate to allow or block a dispatch.
type GateDecision struct {
	Allow  bool
	Code   string
	Reason string
	Scope  GateScope
}

// AllowDecision returns an allowing GateDecision.
func AllowDecision() GateDecision {
	return GateDecision{Allow: true}
}

// DenyIteration blocks all new dispatches for the iteration in this pass.
func DenyIteration(code, reason string) GateDecision {
	return GateDecision{
		Allow:  false,
		Code:   code,
		Reason: reason,
		Scope:  GateScopeIteration,
	}
}

// DenyTask skips only the current task while letting other ready tasks proceed.
func DenyTask(code, reason string) GateDecision {
	return GateDecision{
		Allow:  false,
		Code:   code,
		Reason: reason,
		Scope:  GateScopeTask,
	}
}

// DenyCandidate rejects the current agent candidate so selection can try the next candidate.
func DenyCandidate(code, reason string) GateDecision {
	return GateDecision{
		Allow:  false,
		Code:   code,
		Reason: reason,
		Scope:  GateScopeCandidate,
	}
}

// DispatchGateContext provides read-only state for gate evaluation.
type DispatchGateContext struct {
	Iteration    domain.Iteration
	ActiveClaims int
	Now          time.Time
	Task         *domain.Task
	Candidate    *domain.RoleCandidate
}

// DispatchGate intercepts task dispatch before claiming or opening a work session.
// Later packages (I31 time windows/caps, I32 token/quota budget, I34 pause/terminate,
// I17 shared-directory serialization) plug into the scheduler via Manager.RegisterGate.
type DispatchGate interface {
	Name() string
	Check(ctx context.Context, gctx DispatchGateContext) (GateDecision, error)
}

type funcGate struct {
	name string
	fn   func(ctx context.Context, gctx DispatchGateContext) (GateDecision, error)
}

func (g funcGate) Name() string { return g.name }
func (g funcGate) Check(ctx context.Context, gctx DispatchGateContext) (GateDecision, error) {
	return g.fn(ctx, gctx)
}

// NewGateFunc creates a DispatchGate from a name and check function.
func NewGateFunc(name string, fn func(ctx context.Context, gctx DispatchGateContext) (GateDecision, error)) DispatchGate {
	return funcGate{name: name, fn: fn}
}

// iterationStatusGate ensures only iterations in "running" status can dispatch new tasks.
func iterationStatusGate() DispatchGate {
	return NewGateFunc("iteration_status", func(_ context.Context, gctx DispatchGateContext) (GateDecision, error) {
		if gctx.Iteration.Status != domain.IterationRunning {
			return DenyIteration(
				"iteration_"+string(gctx.Iteration.Status),
				fmt.Sprintf("iteration status is %s", gctx.Iteration.Status),
			), nil
		}
		return AllowDecision(), nil
	})
}

// planApprovalGate enforces I09: no task can dispatch without an approved plan version,
// and tasks added only in a pending_approval version wait while previously approved tasks keep running.
func planApprovalGate(pr *planreview.Manager) DispatchGate {
	return NewGateFunc("plan_approval", func(ctx context.Context, gctx DispatchGateContext) (GateDecision, error) {
		if pr == nil {
			return AllowDecision(), nil
		}
		if gctx.Task == nil {
			dp, err := pr.DispatchablePlan(ctx, gctx.Iteration.ID)
			if err != nil {
				return GateDecision{}, err
			}
			if !dp.Approved || dp.ActiveSnapshot == nil {
				return DenyIteration("no_approved_plan", "iteration has no approved plan version"), nil
			}
			return AllowDecision(), nil
		}
		ok, reason, err := pr.CanDispatchTask(ctx, gctx.Iteration.ID, gctx.Task.ID)
		if err != nil {
			return GateDecision{}, err
		}
		if !ok {
			if reason == "no_approved_plan" {
				return DenyIteration(reason, "iteration has no approved plan version"), nil
			}
			return DenyTask(reason, fmt.Sprintf("task %s is not dispatchable: %s", gctx.Task.ID, reason)), nil
		}
		return AllowDecision(), nil
	})
}
