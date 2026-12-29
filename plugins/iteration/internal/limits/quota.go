package limits

import (
	"fmt"
	"math"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/recovery"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
)

// ThresholdForAgent resolves the minimum remaining quota fraction for an agent.
func (c Config) ThresholdForAgent(agentID string) float64 {
	if c.AgentMinQuotaRemaining != nil {
		if v, ok := c.AgentMinQuotaRemaining[agentID]; ok {
			return v
		}
	}
	return c.MinQuotaRemaining
}

// EvaluateAgentQuota evaluates a gateway AgentHealthRecord against a minimum remaining threshold.
// If rec is nil or rec.QuotaStatus != "known" or rec.Quota is empty, quota is explicitly reported
// as "unknown" (never coerced to 0) unless gateway already marked quota_exhausted.
func EvaluateAgentQuota(agentID string, rec *gatewayplugin.AgentHealthRecord, threshold float64, nowMs int64) AgentQuotaSnapshot {
	snap := AgentQuotaSnapshot{
		AgentID:      agentID,
		HostStatus:   gatewayplugin.AgentHostStatusUnknown,
		Availability: gatewayplugin.AgentAvailabilityUnknown,
		QuotaStatus:  gatewayplugin.AgentQuotaStatusUnknown,
		Threshold:    threshold,
	}
	if rec == nil {
		snap.Note = "quota unknown (no gateway health reading)"
		return snap
	}
	if rec.HostStatus != "" {
		snap.HostStatus = rec.HostStatus
	}
	if rec.Availability != "" {
		snap.Availability = rec.Availability
	}

	gatewayExhausted := false
	for _, r := range rec.UnavailableReasons {
		if r == gatewayplugin.AgentUnavailableQuotaExhausted {
			gatewayExhausted = true
			break
		}
	}

	if rec.QuotaStatus != gatewayplugin.AgentQuotaStatusKnown || len(rec.Quota) == 0 {
		if gatewayExhausted {
			snap.Exhausted = true
			snap.Protected = true
			snap.Note = "quota exhausted (reported by gateway; numeric pool reading unknown)"
			return snap
		}
		snap.Note = "quota unknown"
		return snap
	}

	snap.QuotaStatus = gatewayplugin.AgentQuotaStatusKnown
	snap.Pools = make([]gatewayplugin.AgentQuotaPool, len(rec.Quota))
	copy(snap.Pools, rec.Quota)

	minRem := math.Inf(1)
	var earliestReset *int64
	allRefilled := true

	for _, pool := range rec.Quota {
		eff := pool.Remaining
		if pool.ResetsAt != nil && *pool.ResetsAt <= nowMs {
			eff = 1.0
		} else if pool.Remaining <= 0 {
			allRefilled = false
		}
		if eff < minRem {
			minRem = eff
		}
		if (eff <= 0 || (threshold > 0 && eff < threshold)) && pool.ResetsAt != nil && *pool.ResetsAt > nowMs {
			if earliestReset == nil || *pool.ResetsAt < *earliestReset {
				v := *pool.ResetsAt
				earliestReset = &v
			}
		}
	}

	if !math.IsInf(minRem, 1) {
		v := minRem
		snap.MinRemaining = &v
	}
	snap.ResetsAt = earliestReset

	if (gatewayExhausted && !allRefilled) || (snap.MinRemaining != nil && *snap.MinRemaining <= 0) {
		snap.Exhausted = true
		snap.Protected = true
		snap.Note = "quota exhausted"
		return snap
	}
	if threshold > 0 && snap.MinRemaining != nil && *snap.MinRemaining < threshold {
		snap.Protected = true
		snap.Note = fmt.Sprintf("remaining quota %.0f%% is below protection threshold %.0f%%", *snap.MinRemaining*100, threshold*100)
		return snap
	}
	return snap
}

// quotaSeenAt is of when every pool of the agent is known to have something left: when it was read, or refilled since.
// 0 when the gateway cannot read them.
func quotaSeenAt(rec *gatewayplugin.AgentHealthRecord, nowMs int64) int64 {
	if rec == nil || rec.QuotaStatus != gatewayplugin.AgentQuotaStatusKnown || len(rec.Quota) == 0 {
		return 0
	}
	seen := int64(math.MaxInt64)
	for _, p := range rec.Quota {
		at := int64(0)
		if p.ReadAt != nil {
			at = *p.ReadAt
		}
		if p.ResetsAt != nil && *p.ResetsAt <= nowMs {
			at = max(at, *p.ResetsAt)
		}
		seen = min(seen, at)
	}
	return seen
}

// EvaluateAgentHealth evaluates host reachability, cooldown, gateway availability, and quota threshold
// into a recovery.HealthObservation and a DispatchGate denial code (empty when allowed).
// Unknown host, availability, or quota readings are treated as available.
func EvaluateAgentHealth(
	agentID string,
	rec *gatewayplugin.AgentHealthRecord,
	threshold float64,
	nowMs int64,
) (obs recovery.HealthObservation, denyCode string, quotaSnap AgentQuotaSnapshot) {
	quotaSnap = EvaluateAgentQuota(agentID, rec, threshold, nowMs)
	obs = recovery.HealthObservation{
		AgentID:   agentID,
		Available: true,
		Status:    string(roles.AgentAvailable),
	}
	obs.QuotaSeenAt = quotaSeenAt(rec, nowMs)
	if rec == nil {
		obs.Reason = "unknown_treated_as_available"
		return obs, "", quotaSnap
	}

	if rec.HostStatus == gatewayplugin.AgentHostStatusOffline || (rec.HostOnline != nil && !*rec.HostOnline) {
		obs.Available = false
		obs.Status = string(roles.AgentUnavailable)
		obs.Reason = CodeHostOffline
		if rec.CooldownUntil != nil && *rec.CooldownUntil > nowMs {
			obs.CooldownUntil = *rec.CooldownUntil
		}
		return obs, CodeHostOffline, quotaSnap
	}

	if rec.CoolingDown && (rec.CooldownUntil == nil || *rec.CooldownUntil > nowMs) {
		obs.Available = false
		obs.Status = string(roles.AgentUnavailable)
		obs.Reason = CodeAgentCooldown
		if rec.CooldownUntil != nil {
			obs.CooldownUntil = *rec.CooldownUntil
		}
		return obs, CodeAgentCooldown, quotaSnap
	}

	if quotaSnap.Exhausted || quotaSnap.Protected {
		obs.Available = false
		obs.Status = string(roles.AgentQuotaExhausted)
		obs.Reason = quotaSnap.Note
		if quotaSnap.ResetsAt != nil && *quotaSnap.ResetsAt > nowMs {
			obs.CooldownUntil = *quotaSnap.ResetsAt
		}
		if quotaSnap.Exhausted {
			return obs, CodeQuotaExhausted, quotaSnap
		}
		return obs, CodeQuotaBelowThreshold, quotaSnap
	}

	if rec.Availability == gatewayplugin.AgentAvailabilityUnavailable {
		obs.Available = false
		obs.Status = string(roles.AgentUnavailable)
		reason := CodeAgentUnavailable
		if len(rec.UnavailableReasons) > 0 && strings.TrimSpace(string(rec.UnavailableReasons[0])) != "" {
			reason = string(rec.UnavailableReasons[0])
		}
		obs.Reason = reason
		if rec.CooldownUntil != nil && *rec.CooldownUntil > nowMs {
			obs.CooldownUntil = *rec.CooldownUntil
		}
		return obs, CodeAgentUnavailable, quotaSnap
	}

	if rec.Availability == gatewayplugin.AgentAvailabilityUnknown || rec.HostStatus == gatewayplugin.AgentHostStatusUnknown {
		obs.Reason = "unknown_treated_as_available"
	} else {
		obs.Reason = "available"
	}
	return obs, "", quotaSnap
}
