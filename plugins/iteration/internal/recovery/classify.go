package recovery

import (
	"errors"
	"regexp"
	"strconv"
	"strings"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/session"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/topicsclient"
)

// Words an agent, its harness or the gateway uses, lower case. The gateway's own category comes first (Classify): only
// a harness that reports plain text gets here.
var (
	// The machine's own trouble. Also believed when the agent tells it: it could do nothing about it either.
	machinePatterns = []string{
		"please tell me who you are",
		"identity unknown", // git: "Committer identity unknown", "Author identity unknown"
		"empty ident name",
		"no space left on device",
		"disk quota exceeded",
		"read-only file system",
	}
	environmentPatterns = []string{
		"outside authorized roots",
		"workspace root does not exist",
		"not a git repository",
		"needed a single revision",
		"unknown revision",
		"not a valid object name",
		"target branch does not exist",
	}
	notAuthorizedPatterns = []string{
		"no permission to work at the moment", // session.ErrNotAuthorized
		"has been revoked",
		"scope grant is revoked",
		"failed to post confirmation card",
		"human confirmation is required",
		"work session launch denied",
		"work session cancelled by user",
		"work session confirmation timed out",
	}
	quotaPatterns = []string{
		"quota exceeded",
		"quota_exhausted",
		"insufficient_quota",
		"out of credits",
		"usage limit",
		"session limit",
		"weekly limit",
		"hit your limit",
		"limit reached",
		"credit balance",
		"billing limit",
		"rate limit",
		"rate_limit",
		"too many requests",
		"status 429",
		"http 429",
		"error: 429",
		"429 ",
	}
	signedOutPatterns = []string{
		"authentication_error",
		"authentication failed",
		"invalid api key",
		"invalid x-api-key",
		"unauthorized",
		"error: 401",
		"status 401",
		"http 401",
		"not logged in",
		"please run /login",
		"token has expired",
		"token expired",
	}
	sessionPatterns = []string{
		"prompt is too long",
		"context length",
		"context window",
		"maximum context",
		"session not found",
		"no such session",
		"no conversation found",
		"must contain at least one",
		"invalid_request_error",
		"error: 400",
	}
	unavailablePatterns = []string{
		"agent unavailable",
		"host offline",
		"host unreachable",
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
		"etimedout",
		"enotfound",
		"eai_again",
		"socket hang up",
		"fetch failed",
		"overloaded",
		"temporary failure",
		"temporarily unavailable",
		"service unavailable",
		"internal server error",
		"bad gateway",
		"gateway timeout",
		"error: 500",
		"error: 502",
		"error: 503",
		"error: 504",
		"error: 529",
		"529 ",
		"502 ",
		"503 ",
		"504 ",
		"network is unreachable",
		"dns",
		"stream closed",
	}
	// Also an error nobody listed here, ClassAgentError being what is left; these are written down to have a name.
	crashPatterns = []string{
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

// lockedPattern is git's word for a lock that another git holds, or left behind, in the repository.
const (
	lockedPattern = ".lock': file exists"
	reasonLocked  = "git_locked"
)

// rpcCodeInText finds the code in what gatewayplugin.RPCError prints: all that is left of an error once it is on record.
var rpcCodeInText = regexp.MustCompile(`rpc error (-?\d+):`)

// Classify names a failure. Nothing it does not know is final: an unknown error is ClassAgentError, which is tried again
// and handed on before anybody is bothered.
func Classify(sig FailureSignal) Classification { return classifyAt(sig, time.Now()) }

func classifyAt(sig FailureSignal, now time.Time) Classification {
	category := strings.ToLower(strings.TrimSpace(sig.TurnFailureReason))
	text := strings.ToLower(strings.TrimSpace(sig.ErrorMessage))
	if m := rpcCodeInText.FindStringSubmatch(text); m != nil && sig.RPCCode == 0 {
		sig.RPCCode, _ = strconv.Atoi(m[1])
	}
	named := func(class FailureClass, reason string) Classification {
		return Classification{Class: class, Reason: reason, ResetsAtMs: sig.ResetsAtMs, RetryAfterMs: sig.RetryAfterMs}
	}

	if category == "stopped" || sig.RPCCode == gatewayplugin.ErrCodeRequestCancelled {
		return named(ClassCancelled, "cancelled")
	}
	if strings.Contains(text, topicsclient.ErrAgentRemoved.Error()) {
		return named(ClassAgentRemoved, "agent_removed")
	}
	// Permission denials/timeouts are human decisions, never transient errors or agent failures.
	if r := permissionReason(category, text); r != "" {
		return named(ClassPermission, r)
	}
	if containsAny(text, machinePatterns) {
		return named(ClassEnvironment, "machine")
	}
	if sig.ReportedByAgent {
		return named(ClassTaskFailed, "reported_by_agent")
	}

	// What may have had an effect outside is looked into before anything is done again.
	if sig.RPCCode == gatewayplugin.ErrCodeOutcomeUnknown || sig.RPCCode == gatewayplugin.ErrCodeConnectionClosed || sig.DisconnectedAfterSubmit {
		c := named(ClassUnknownOutcome, unknownOutcomeReason(sig))
		c.MustReconcile = true
		return c
	}
	if isIrreversibleEffect(sig) && isUncertainDeliveryFailure(category, sig.RPCCode, text) {
		c := named(ClassUnknownOutcome, "external_effect_outcome_unknown")
		c.MustReconcile = true
		return c
	}

	switch {
	case sig.NotAuthorized || containsAny(text, notAuthorizedPatterns):
		return named(ClassNotAuthorized, "not_authorized")
	case sig.NoResult:
		return named(ClassNoResult, "nothing_handed_in")
	case containsAny(text, environmentPatterns):
		return named(ClassEnvironment, "environment")
	}
	class, reason := classifyCategory(category)
	if class == "" {
		class, reason = classifyText(sig, text)
	}
	c := named(class, reason)
	c.SafeToRetry = PlanFor(store.RecoveryStageWork, class).Retries > 0
	if class == ClassAgentQuota && c.ResetsAtMs == 0 {
		if at, ok := parseReset(sig.ErrorMessage, now); ok {
			c.ResetsAtMs = at.UnixMilli()
		}
	}
	return c
}

// classifyCategory maps the gateway's TurnFailureReason (src/types.ts). "" and "other" say nothing.
func classifyCategory(category string) (FailureClass, string) {
	switch category {
	case "limit":
		return ClassAgentQuota, "quota_exhausted"
	case "access":
		return ClassAgentSignedOut, "signed_out"
	case "startup", "prelaunch":
		return ClassAgentUnavailable, category
	case "hung":
		return ClassSilent, category
	case "connection", "service", "provider", "restart":
		return ClassTransient, category
	case "request":
		return ClassSessionBroken, "request_refused"
	}
	return "", ""
}

func classifyText(sig FailureSignal, text string) (FailureClass, string) {
	switch {
	case containsAny(text, quotaPatterns):
		return ClassAgentQuota, "quota_exhausted"
	case containsAny(text, signedOutPatterns):
		return ClassAgentSignedOut, "signed_out"
	case containsAny(text, sessionPatterns):
		return ClassSessionBroken, "session_broken"
	case containsAny(text, unavailablePatterns):
		return ClassAgentUnavailable, "agent_unavailable"
	case strings.Contains(text, lockedPattern):
		return ClassTransient, reasonLocked
	case sig.Retryable, containsAny(text, transientPatterns),
		sig.RPCCode == gatewayplugin.ErrCodeRequestTimeout,
		sig.RPCCode == gatewayplugin.ErrCodeRateLimited,
		sig.RPCCode == gatewayplugin.ErrCodeNotInitialized:
		return ClassTransient, "transient_network_or_timeout"
	case containsAny(text, crashPatterns):
		return ClassAgentError, "crashed"
	}
	return ClassAgentError, "unrecognized_error"
}

func permissionReason(category, text string) string {
	switch category {
	case "permission_denied", "permission_timeout", "permission_unavailable", "waiting_permission":
		return category
	}
	if containsAny(text, []string{"permission_denied", "permission_timeout", "declined automatically"}) {
		return "permission_declined"
	}
	return ""
}

// SignalFromError turns an error of a call to the gateway, or of getting ready for one, into a signal.
func SignalFromError(err error) FailureSignal {
	sig := FailureSignal{ErrorMessage: err.Error(), NotAuthorized: errors.Is(err, session.ErrNotAuthorized)}
	var rpc *gatewayplugin.RPCError
	if errors.As(err, &rpc) && rpc != nil {
		sig.RPCCode = rpc.Code
	}
	return sig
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
