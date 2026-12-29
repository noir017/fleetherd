package acceptance

import (
	"fmt"
	"sort"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
)

// VerificationSnapshot summarizes the fresh verification state feeding into policy evaluation.
type VerificationSnapshot struct {
	Outcome            store.VerificationOutcome
	RequestHumanAccept bool
	HumanAcceptReason  string
	AgentID            string
}

// EvaluatePolicy deterministically evaluates whether a task requires human confirmation.
// Conflict rule: any trigger requiring human confirmation wins; uncertain natural-language
// rules fail closed to human confirmation; human-set restrictions cannot be bypassed by agents.
func EvaluatePolicy(
	policy store.AcceptancePolicy,
	override store.TaskAcceptanceOverride,
	ver VerificationSnapshot,
	artifacts []verification.ArtifactSnapshotEntry,
	changedFiles []string,
	manifestHash string,
	nlEval *NaturalLanguageEvalResult,
) PolicyEvaluation {
	mode := policy.Mode
	if !mode.Valid() {
		mode = store.AcceptanceOnDemand
	}

	files := collectChangedFiles(artifacts, changedFiles)
	eval := PolicyEvaluation{
		IterationID:          policy.IterationID,
		TaskID:               override.TaskID,
		PolicyMode:           mode,
		VerificationOutcome:  ver.Outcome,
		ArtifactManifestHash: manifestHash,
		Artifacts:            artifacts,
		ChangedFiles:         files,
	}

	// 1. all_confirm: every task waits for human confirmation.
	if mode == store.AcceptanceAllConfirm {
		eval.Triggers = append(eval.Triggers, ConfirmationTrigger{
			Code:   "policy_all_confirm",
			Source: "policy",
			Detail: "iteration acceptance mode requires human confirmation for every task",
		})
		eval.Triggers = append(eval.Triggers, collectOnDemandTriggers(policy, override, ver, artifacts, files, manifestHash, nlEval)...)
		eval.RequiresHuman = true
		eval.AutoAcceptAllowed = false
		return eval
	}

	// 2. auto: auto-accept immediately after verification passes/waives,
	// unless the human explicitly marked this specific task require_human.
	if mode == store.AcceptanceAuto {
		if override.HumanDecision == store.TaskAcceptHumanRequire {
			detail := "human explicitly marked this task as requiring confirmation"
			if override.HumanReason != "" {
				detail = override.HumanReason
			}
			eval.Triggers = append(eval.Triggers, ConfirmationTrigger{
				Code:   "human_marked",
				Source: "human",
				Detail: detail,
			})
			eval.RequiresHuman = true
			eval.AutoAcceptAllowed = false
			return eval
		}
		eval.RequiresHuman = false
		eval.AutoAcceptAllowed = true
		return eval
	}

	// 3. on_demand (default): union of all confirmation triggers.
	eval.Triggers = collectOnDemandTriggers(policy, override, ver, artifacts, files, manifestHash, nlEval)
	eval.RequiresHuman = len(eval.Triggers) > 0
	eval.AutoAcceptAllowed = !eval.RequiresHuman
	return eval
}

func collectOnDemandTriggers(
	policy store.AcceptancePolicy,
	override store.TaskAcceptanceOverride,
	ver VerificationSnapshot,
	artifacts []verification.ArtifactSnapshotEntry,
	files []string,
	manifestHash string,
	nlEval *NaturalLanguageEvalResult,
) []ConfirmationTrigger {
	var triggers []ConfirmationTrigger

	// A. Human per-task restriction (cannot be cancelled by agents).
	if override.HumanDecision == store.TaskAcceptHumanRequire {
		detail := "human marked this task as requiring confirmation"
		if override.HumanReason != "" {
			detail = override.HumanReason
		}
		triggers = append(triggers, ConfirmationTrigger{
			Code:   "human_marked",
			Source: "human",
			Detail: detail,
		})
	}

	// B. File path rules: requireHumanPaths (denylist) and autoAcceptPaths (allowlist).
	if len(policy.RequireHumanPaths) > 0 && len(files) > 0 {
		var matched []string
		for _, f := range files {
			for _, pat := range policy.RequireHumanPaths {
				if MatchGlob(pat, f) {
					matched = append(matched, fmt.Sprintf("%s (%s)", f, pat))
					break
				}
			}
		}
		if len(matched) > 0 {
			triggers = append(triggers, ConfirmationTrigger{
				Code:   "path_requires_human",
				Source: "path",
				Detail: fmt.Sprintf("touched restricted paths: %s", strings.Join(matched, ", ")),
			})
		}
	}

	if len(policy.AutoAcceptPaths) > 0 {
		if len(files) == 0 && hasPathBasedArtifact(artifacts) {
			triggers = append(triggers, ConfirmationTrigger{
				Code:   "path_outside_auto_accept",
				Source: "path",
				Detail: "autoAcceptPaths is configured but no file paths are available to verify",
			})
		} else if len(files) > 0 {
			var outside []string
			for _, f := range files {
				ok := false
				for _, pat := range policy.AutoAcceptPaths {
					if MatchGlob(pat, f) {
						ok = true
						break
					}
				}
				if !ok {
					outside = append(outside, f)
				}
			}
			if len(outside) > 0 {
				triggers = append(triggers, ConfirmationTrigger{
					Code:   "path_outside_auto_accept",
					Source: "path",
					Detail: fmt.Sprintf("files outside autoAcceptPaths: %s", strings.Join(outside, ", ")),
				})
			}
		}
	}

	// C. Artifact kind rules.
	if len(policy.RequireHumanKinds) > 0 && len(artifacts) > 0 {
		restricted := make(map[string]struct{}, len(policy.RequireHumanKinds))
		for _, k := range policy.RequireHumanKinds {
			restricted[k] = struct{}{}
		}
		var matchedKinds []string
		seen := make(map[string]struct{})
		for _, a := range artifacts {
			if _, hit := restricted[a.Kind]; hit {
				if _, dup := seen[a.Kind]; !dup {
					seen[a.Kind] = struct{}{}
					matchedKinds = append(matchedKinds, a.Kind)
				}
			}
		}
		sort.Strings(matchedKinds)
		if len(matchedKinds) > 0 {
			triggers = append(triggers, ConfirmationTrigger{
				Code:   "kind_requires_human",
				Source: "kind",
				Detail: fmt.Sprintf("artifact kind requires human confirmation: %s", strings.Join(matchedKinds, ", ")),
			})
		}
	}

	// D. Human one-sentence natural language rule (fails closed when uncertain or unjudged).
	if strings.TrimSpace(policy.NaturalLanguageRule) != "" {
		var judgment store.NLRuleJudgment
		var reason string
		if nlEval != nil && nlEval.Judgment != "" {
			judgment = nlEval.Judgment
			reason = strings.TrimSpace(nlEval.Reason)
		} else if override.NLRuleJudgment != "" &&
			(override.NLRuleManifestHash == "" || override.NLRuleManifestHash == manifestHash) {
			judgment = override.NLRuleJudgment
			reason = strings.TrimSpace(override.NLRuleReason)
		}
		switch judgment {
		case store.NLRuleMatched:
			detail := fmt.Sprintf("matched natural language rule %q", policy.NaturalLanguageRule)
			if reason != "" {
				detail = fmt.Sprintf("%s: %s", detail, reason)
			}
			triggers = append(triggers, ConfirmationTrigger{
				Code:   "nl_rule_matched",
				Source: "natural_language",
				Detail: detail,
			})
		case store.NLRuleNotMatched:
			// Explicitly judged not matched for this version; deterministic triggers above still apply independently.
		default:
			detail := fmt.Sprintf("natural language rule %q could not be confirmed as not matched; waiting for human", policy.NaturalLanguageRule)
			if reason != "" {
				detail = fmt.Sprintf("%s (%s)", detail, reason)
			}
			triggers = append(triggers, ConfirmationTrigger{
				Code:   "nl_rule_uncertain",
				Source: "natural_language",
				Detail: detail,
			})
		}
	}

	// E. Reviewer or manager proactive escalation.
	if ver.RequestHumanAccept {
		detail := "reviewer requested human confirmation"
		if strings.TrimSpace(ver.HumanAcceptReason) != "" {
			detail = strings.TrimSpace(ver.HumanAcceptReason)
		}
		triggers = append(triggers, ConfirmationTrigger{
			Code:   "reviewer_escalated",
			Source: "reviewer",
			Detail: detail,
		})
	}
	if override.AgentEscalated &&
		(override.AgentEscalationManifestHash == "" || override.AgentEscalationManifestHash == manifestHash) {
		code := "manager_escalated"
		source := "manager"
		if override.AgentEscalationRole == "reviewer" {
			code = "reviewer_escalated"
			source = "reviewer"
		}
		// Avoid duplicating identical reviewer escalation when already captured from verification run.
		if !(code == "reviewer_escalated" && ver.RequestHumanAccept) {
			detail := fmt.Sprintf("%s requested human confirmation", source)
			if strings.TrimSpace(override.AgentEscalationReason) != "" {
				detail = strings.TrimSpace(override.AgentEscalationReason)
			}
			triggers = append(triggers, ConfirmationTrigger{
				Code:   code,
				Source: source,
				Detail: detail,
			})
		}
	}

	return triggers
}

func hasPathBasedArtifact(artifacts []verification.ArtifactSnapshotEntry) bool {
	for _, a := range artifacts {
		if a.Kind == store.ArtifactKindFile || a.Kind == store.ArtifactKindDirectory || a.Kind == store.ArtifactKindGitCommit {
			return true
		}
	}
	return false
}

func collectChangedFiles(artifacts []verification.ArtifactSnapshotEntry, extra []string) []string {
	seen := make(map[string]struct{})
	var out []string
	add := func(raw string) {
		norm := NormalizePath(raw)
		if norm == "" {
			return
		}
		if _, dup := seen[norm]; dup {
			return
		}
		seen[norm] = struct{}{}
		out = append(out, norm)
	}
	for _, a := range artifacts {
		if a.RelPath != "" {
			add(a.RelPath)
		}
	}
	for _, f := range extra {
		add(f)
	}
	sort.Strings(out)
	return out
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
