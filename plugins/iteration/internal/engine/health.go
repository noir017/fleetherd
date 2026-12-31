package engine

import (
	"context"
	"slices"
	"strings"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

const wakeGrace = 250 * time.Millisecond

func isAgentWait(reason string) bool {
	return reason == WaitQuota || reason == WaitAgents
}

func isManagerWaitCode(code string) bool {
	return code == "manager_quota" || code == "manager_agents_unavailable"
}

func managerWaitMsg(waitReason, agent string) *store.Msg {
	if waitReason == WaitQuota {
		return say("manager_quota", "agents", agent)
	}
	return say("manager_agents_unavailable", "agents", agent)
}

func int64p(n int64) *int64 { return &n }

type agentStatus struct {
	Unavailable bool
	Reasons     []sdk.AgentUnavailableReason
	Until       int64 // epoch ms, 0 if unknown
}

type healthMap map[string]agentStatus

func (h healthMap) isDown(agent string) bool {
	return h[agent].Unavailable
}

func (h healthMap) hasQuotaReason(agent string) bool {
	st := h[agent]
	return slices.Contains(st.Reasons, sdk.AgentUnavailableQuotaExhausted)
}

// waitFor summarizes why a set of unavailable candidates is waiting, who is waited on, and the earliest known
// recovery timestamp across them (0 when unknown).
func (h healthMap) waitFor(cands []store.Candidate, forceQuota bool) (reason string, detail *store.Msg, wakeAt int64) {
	names := make([]string, 0, len(cands))
	seen := make(map[string]bool, len(cands))
	quota := forceQuota
	var earliest int64
	for _, c := range cands {
		if c.Agent == "" || seen[c.Agent] {
			continue
		}
		seen[c.Agent] = true
		names = append(names, c.Agent)
		st := h[c.Agent]
		if h.hasQuotaReason(c.Agent) {
			quota = true
		}
		if st.Until > 0 && (earliest == 0 || st.Until < earliest) {
			earliest = st.Until
		}
	}
	reason = WaitAgents
	if quota {
		reason = WaitQuota
	}
	detail = say(reason, "agents", strings.Join(names, ","))
	return reason, detail, earliest
}

func statusOf(a sdk.AgentHealthRecord) agentStatus {
	if a.Availability != sdk.AgentAvailabilityUnavailable {
		return agentStatus{}
	}
	st := agentStatus{
		Unavailable: true,
		Reasons:     slices.Clone(a.UnavailableReasons),
	}
	if slices.Contains(a.UnavailableReasons, sdk.AgentUnavailableHostOffline) {
		return st
	}
	hasCooldown := a.CoolingDown || slices.Contains(a.UnavailableReasons, sdk.AgentUnavailableCooldown)
	hasQuota := slices.Contains(a.UnavailableReasons, sdk.AgentUnavailableQuotaExhausted)
	var cdUntil int64
	if hasCooldown && a.CooldownUntil != nil && *a.CooldownUntil > 0 {
		cdUntil = *a.CooldownUntil
	}
	var quotaUntil int64
	if hasQuota {
		quotaUntil = quotaResetAt(a.Quota)
	}
	switch {
	case hasCooldown && hasQuota:
		if cdUntil > 0 && quotaUntil > 0 {
			st.Until = max(cdUntil, quotaUntil)
		}
	case hasCooldown:
		st.Until = cdUntil
	case hasQuota:
		st.Until = quotaUntil
	}
	return st
}

func poolFamily(poolID string) string {
	prefix, _, _ := strings.Cut(strings.ToLower(poolID), "-")
	if prefix == "gemini" || prefix == "3p" {
		return prefix
	}
	return "default"
}

// quotaResetAt returns the earliest known reset time across exhausted quota families (0 when unknown).
// Within one family all exhausted pools must reset before the family is usable; across families any one suffices.
func quotaResetAt(pools []sdk.AgentQuotaPool) int64 {
	type fam struct {
		unknown bool
		latest  int64
	}
	byFam := map[string]*fam{}
	for _, p := range pools {
		if p.Remaining > 0 {
			continue
		}
		k := poolFamily(p.ID)
		f := byFam[k]
		if f == nil {
			f = &fam{}
			byFam[k] = f
		}
		if p.ResetsAt == nil || *p.ResetsAt <= 0 {
			f.unknown = true
			continue
		}
		if *p.ResetsAt > f.latest {
			f.latest = *p.ResetsAt
		}
	}
	var earliest int64
	for _, f := range byFam {
		if f.unknown || f.latest <= 0 {
			continue
		}
		if earliest == 0 || f.latest < earliest {
			earliest = f.latest
		}
	}
	return earliest
}

// health asks the gateway, once a pass, for the health of every agent this iteration may use.
// Agents the gateway cannot report on, or all agents on RPC error, count as available.
func (e *Engine) health(ctx context.Context, it store.Iteration) healthMap {
	hm := healthMap{}
	ids := agents(it.Config)
	if tasks, err := e.st.Tasks(ctx, it.ID); err == nil {
		for _, t := range tasks {
			if a := strings.TrimSpace(t.Spec.Agent); a != "" && !slices.Contains(ids, a) {
				ids = append(ids, a)
			}
		}
	}
	if len(ids) == 0 {
		return hm
	}
	res, err := e.gw.GetAgentsHealth(ctx, sdk.GetAgentsHealthParams{AgentIDs: ids})
	if err != nil {
		e.logf("iteration %s: agents health: %v; every candidate counts as available", it.ID, err)
		return hm
	}
	for _, a := range res.Agents {
		if st := statusOf(a); st.Unavailable {
			hm[a.AgentID] = st
		}
	}
	return hm
}

func (e *Engine) agentStatusOne(ctx context.Context, agentID string) agentStatus {
	if agentID == "" {
		return agentStatus{}
	}
	res, err := e.gw.GetAgentsHealth(ctx, sdk.GetAgentsHealthParams{AgentIDs: []string{agentID}})
	if err != nil {
		return agentStatus{}
	}
	for _, a := range res.Agents {
		if a.AgentID == agentID {
			return statusOf(a)
		}
	}
	return agentStatus{}
}

func (e *Engine) armWake(iid string, wakeAt int64) {
	if wakeAt <= 0 || wakeAt <= e.nowMs() {
		return
	}
	e.alarm(iid, time.UnixMilli(wakeAt).Add(wakeGrace))
}

func (e *Engine) iterationUsesAgent(ctx context.Context, it store.Iteration, agentID string) bool {
	if slices.Contains(agents(it.Config), agentID) {
		return true
	}
	tasks, err := e.st.Tasks(ctx, it.ID)
	if err != nil {
		return true
	}
	for _, t := range tasks {
		if strings.TrimSpace(t.Spec.Agent) == agentID {
			return true
		}
	}
	return false
}

// AgentHealthChanged wakes running or draining iterations that use agentID (or all of them when agentID is empty).
// Paused iterations are intentionally not woken so manual pauses are respected when quota recovers.
func (e *Engine) AgentHealthChanged(ctx context.Context, agentID string) {
	its, err := e.st.Iterations(ctx, store.StateRunning, store.StateDraining)
	if err != nil {
		e.logf("list iterations for agent health %q: %v", agentID, err)
		return
	}
	for _, it := range its {
		if agentID == "" || e.iterationUsesAgent(ctx, it, agentID) {
			if outs, err := e.st.Outputs(ctx, it.ID); err == nil {
				for _, o := range outs {
					if o.Delivery.Pending() && isAgentWait(o.Delivery.Fallback.Reason) {
						e.retryLanding(it.ID)
						break
					}
				}
			}
			e.Wake(it.ID)
		}
	}
}
