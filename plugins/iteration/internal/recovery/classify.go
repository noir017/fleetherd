package recovery

import (
	"strings"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
)

var (
	quotaPatterns = []string{
		"quota exceeded",
		"quota_exhausted",
		"insufficient_quota",
		"out of credits",
		"usage limit",
		"credit balance",
		"billing limit",
		"rate limit",
		"too many requests",
		"status 429",
		"http 429",
		"429 ",
	}
	unavailablePatterns = []string{
		"agent unavailable",
		"host offline",
		"host unreachable",
		"not logged in",
		"authentication failed",
		"invalid api key",
		"unauthorized",
		"binary not found",
		"executable file not found",
		"failed to start agent",
		"enoent",
	}
	transientPatterns = []string{
		"timeout",
		"timed out",
		"deadline exceeded",
		"connection reset",
		"connection refused",
		"econnrefused",
		"econnreset",
		"temporary failure",
		"temporarily unavailable",
		"service unavailable",
		"bad gateway",
		"gateway timeout",
		"502",
		"503",
		"504",
		"eof",
		"network is unreachable",
		"dns",
		"process exited",
		"exited with code",
		"exited unexpectedly",
		"exit code",
		"harness exited",
		"connection closed",
		"broken pipe",
		"epipe",
		"sigkill",
		"sigterm",
		"sigsegv",
		"crashed",
		"terminated unexpectedly",
	}
	irreversibleActionHints = []string{
		"email",
		"send_mail",
		"payment",
		"pay",
		"charge",
		"publish",
		"deploy",
		"release",
		"git_push",
		"push",
		"webhook",
		"notify",
	}
)

// Classify deterministically categorizes a failure signal.
// Unknown-outcome and external-side-effect uncertainty always take precedence over blind retry.
func Classify(sig FailureSignal) Classification {
	reason := strings.ToLower(strings.TrimSpace(sig.TurnFailureReason))
	errLower := strings.ToLower(strings.TrimSpace(sig.ErrorMessage))
	actionLower := strings.ToLower(strings.TrimSpace(sig.ActionKind))

	if reason == "stopped" || sig.RPCCode == gatewayplugin.ErrCodeRequestCancelled {
		return Classification{
			Class:       ClassCancelled,
			Reason:      "cancelled",
			SafeToRetry: false,
		}
	}

	// Permission denials/timeouts are human decisions, never transient errors or agent failures.
	if reason == "permission_denied" || reason == "permission_timeout" ||
		reason == "permission_unavailable" || reason == "permission_interrupted" ||
		reason == "waiting_permission" ||
		strings.Contains(errLower, "permission_denied") ||
		strings.Contains(errLower, "permission_timeout") ||
		strings.Contains(errLower, "declined automatically") {
		r := reason
		if r == "" {
			r = "permission_declined"
		}
		return Classification{
			Class:       ClassPermanent,
			Reason:      r,
			SafeToRetry: false,
		}
	}

	effectiveRisk := sig.ExternalEffectRisk
	if effectiveRisk < EffectExternalIrreversible && containsAny(actionLower, irreversibleActionHints) {
		effectiveRisk = EffectExternalIrreversible
	}

	// 1. Unknown outcome takes highest safety priority: never blindly retry.
	if sig.RPCCode == gatewayplugin.ErrCodeOutcomeUnknown ||
		sig.RPCCode == gatewayplugin.ErrCodeConnectionClosed ||
		sig.DisconnectedAfterSubmit {
		return Classification{
			Class:         ClassUnknownOutcome,
			Reason:        unknownOutcomeReason(sig),
			SafeToRetry:   false,
			MustReconcile: true,
		}
	}
	if effectiveRisk == EffectExternalIrreversible && isUncertainDeliveryFailure(reason, sig.RPCCode, errLower) {
		return Classification{
			Class:         ClassUnknownOutcome,
			Reason:        "external_effect_outcome_unknown",
			SafeToRetry:   false,
			MustReconcile: true,
		}
	}

	// 2. Agent quota / rate limit exhaustion -> preserve site and fail over to next candidate.
	if reason == "limit" || containsAny(errLower, quotaPatterns) {
		return Classification{
			Class:        ClassAgentQuota,
			Reason:       "quota_exhausted",
			SafeToRetry:  false,
			ResetsAtMs:   sig.ResetsAtMs,
			RetryAfterMs: sig.RetryAfterMs,
		}
	}

	// 3. Agent unavailable (startup/preLaunch/access/offline) -> fail over to next candidate.
	if reason == "startup" || reason == "prelaunch" || reason == "access" || containsAny(errLower, unavailablePatterns) {
		r := reason
		if r == "" {
			r = "agent_unavailable"
		}
		return Classification{
			Class:       ClassAgentUnavailable,
			Reason:      r,
			SafeToRetry: false,
		}
	}

	// 4. Transient network / service timeout -> bounded exponential backoff retry.
	if reason == "connection" || reason == "service" || reason == "hung" || reason == "provider" || reason == "restart" ||
		sig.RPCCode == gatewayplugin.ErrCodeRequestTimeout ||
		sig.RPCCode == gatewayplugin.ErrCodeRateLimited ||
		sig.RPCCode == gatewayplugin.ErrCodeInternalError ||
		sig.RPCCode == gatewayplugin.ErrCodeNotInitialized ||
		containsAny(errLower, transientPatterns) {
		r := reason
		if r == "" {
			r = "transient_network_or_timeout"
		}
		return Classification{
			Class:        ClassTransient,
			Reason:       r,
			SafeToRetry:  true,
			RetryAfterMs: sig.RetryAfterMs,
		}
	}

	// 5. Non-transient / logic failure (handled by I30 rework/escalation in a later package).
	r := reason
	if r == "" {
		r = "permanent_failure"
	}
	return Classification{
		Class:       ClassPermanent,
		Reason:      r,
		SafeToRetry: false,
	}
}

// ComputeBackoff returns bounded exponential backoff for the 1-indexed retryAttempt.
func ComputeBackoff(p Policy, retryAttempt int, retryAfterMs int64) time.Duration {
	p = p.normalized()
	if retryAttempt < 1 {
		retryAttempt = 1
	}
	delay := p.InitialBackoff
	for i := 1; i < retryAttempt; i++ {
		if delay >= p.MaxBackoff/2 {
			delay = p.MaxBackoff
			break
		}
		delay *= 2
	}
	if retryAfterMs > 0 {
		hint := time.Duration(retryAfterMs) * time.Millisecond
		if hint > delay {
			delay = hint
		}
	}
	if delay > p.MaxBackoff {
		delay = p.MaxBackoff
	}
	return delay
}

// NextCheckInterval returns the bounded low-frequency recovery check interval for checkCount (0-indexed).
func NextCheckInterval(p Policy, checkCount int) time.Duration {
	p = p.normalized()
	if checkCount < 0 {
		checkCount = 0
	}
	if checkCount >= len(p.RecoveryCheckIntervals) {
		return p.RecoveryCheckIntervals[len(p.RecoveryCheckIntervals)-1]
	}
	return p.RecoveryCheckIntervals[checkCount]
}

func unknownOutcomeReason(sig FailureSignal) string {
	switch {
	case sig.DisconnectedAfterSubmit:
		return "disconnected_after_submit"
	case sig.RPCCode == gatewayplugin.ErrCodeOutcomeUnknown:
		return "rpc_outcome_unknown"
	case sig.RPCCode == gatewayplugin.ErrCodeConnectionClosed:
		return "rpc_connection_closed"
	default:
		return "outcome_unknown"
	}
}

func isUncertainDeliveryFailure(reason string, rpcCode int, errLower string) bool {
	if reason == "connection" || reason == "hung" || reason == "service" || reason == "restart" || reason == "other" {
		return true
	}
	if rpcCode == gatewayplugin.ErrCodeRequestTimeout || rpcCode == gatewayplugin.ErrCodeInternalError {
		return true
	}
	return containsAny(errLower, transientPatterns)
}

func isIrreversibleEffect(sig FailureSignal) bool {
	if sig.ExternalEffectRisk == EffectExternalIrreversible {
		return true
	}
	return containsAny(strings.ToLower(strings.TrimSpace(sig.ActionKind)), irreversibleActionHints)
}

func containsAny(s string, patterns []string) bool {
	if s == "" {
		return false
	}
	for _, p := range patterns {
		if strings.Contains(s, p) {
			return true
		}
	}
	return false
}
