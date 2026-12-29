package limits

import (
	"fmt"
	"math"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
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
		AgentID:     agentID,
		QuotaStatus: gatewayplugin.AgentQuotaStatusUnknown,
		Threshold:   threshold,
	}
	if rec == nil {
		snap.Note = "quota unknown (no gateway health reading)"
		return snap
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
