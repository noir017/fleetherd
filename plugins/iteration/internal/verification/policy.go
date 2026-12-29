package verification

import (
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// EvaluatePolicy resolves I23 verification policy for a single task.
// Precedence:
//  1. Explicit human per-task override (require or waive) ALWAYS wins over manager suggestion and iteration mode.
//  2. Iteration mode == all: require verification (manager cannot waive).
//  3. Iteration mode == none: waive verification (manager cannot require).
//  4. Iteration mode == on_demand:
//     - If AllowManagerDecide is enabled: honor manager per-task decision if set, else wait for manager.
//     - Otherwise (human-designated on_demand): unmarked tasks are waived.
func EvaluatePolicy(
	policy store.VerificationPolicy,
	override store.TaskVerificationOverride,
) PolicyEvaluation {
	mode := policy.Mode
	if mode == "" {
		mode = domain.VerifyAll
	}
	eval := PolicyEvaluation{
		IterationID: policy.IterationID,
		TaskID:      override.TaskID,
		PolicyMode:  mode,
	}

	// 1. Human per-task override always takes precedence.
	if override.HumanDecision != store.TaskVerifyUnset {
		eval.DecisionSource = "human_task_override"
		eval.DecisionReason = override.HumanReason
		if override.ManagerDecision != store.TaskVerifyUnset && override.ManagerDecision != override.HumanDecision {
			eval.HumanOverrodeManager = true
		}
		if override.HumanDecision == store.TaskVerifyRequire {
			eval.Action = ActionRequire
		} else {
			eval.Action = ActionWaive
		}
		return eval
	}

	// 2. Iteration-level mode rules.
	switch mode {
	case domain.VerifyAll:
		eval.Action = ActionRequire
		eval.DecisionSource = "iteration_mode_all"
		if override.ManagerDecision == store.TaskVerifyWaive {
			eval.HumanOverrodeManager = true
		}
		return eval

	case domain.VerifyNone:
		eval.Action = ActionWaive
		eval.DecisionSource = "iteration_mode_none"
		eval.DecisionReason = "iteration verification mode is none"
		if override.ManagerDecision == store.TaskVerifyRequire {
			eval.HumanOverrodeManager = true
		}
		return eval

	case domain.VerifyOnDemand:
		if policy.AllowManagerDecide {
			switch override.ManagerDecision {
			case store.TaskVerifyRequire:
				eval.Action = ActionRequire
				eval.DecisionSource = "manager_task_decision"
				eval.DecisionReason = override.ManagerReason
				return eval
			case store.TaskVerifyWaive:
				eval.Action = ActionWaive
				eval.DecisionSource = "manager_task_decision"
				eval.DecisionReason = override.ManagerReason
				return eval
			default:
				eval.Action = ActionPendingManager
				eval.DecisionSource = "on_demand_awaiting_manager"
				eval.DecisionReason = "awaiting manager per-task verification decision"
				return eval
			}
		}
		eval.Action = ActionWaive
		eval.DecisionSource = "on_demand_not_selected"
		eval.DecisionReason = "not marked for verification under on_demand policy"
		return eval

	default:
		eval.Action = ActionRequire
		eval.DecisionSource = "iteration_mode_all"
		return eval
	}
}

func isHumanActor(actor string) bool {
	trimmed := strings.TrimSpace(actor)
	if trimmed == "" {
		return false
	}
	lower := strings.ToLower(trimmed)
	for _, prefix := range []string{"agent:", "manager:", "worker:", "reviewer:", "plugin:", "system:", "schedule:"} {
		if strings.HasPrefix(lower, prefix) {
			return false
		}
	}
	return true
}
