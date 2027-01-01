package app

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/super-agent/internal/config"
	"github.com/noir017/fleetherd/plugins/super-agent/internal/store"
)

const dutyKindPermissionProxy = "permission_proxy"

type permissionProxyPayload struct {
	RequestID string `json:"requestId"`
	TopicID   string `json:"topicId"`
	AgentID   string `json:"agentId"`
	Summary   string `json:"summary"`
	AskedAt   int64  `json:"askedAt"`
	ExpiresAt int64  `json:"expiresAt"`
}

func proxyPolicyFromConfig(cfg config.Config) sdk.PermissionProxyPolicy {
	thresholdMin := cfg.Runtime.OfflineThresholdMinutes
	if thresholdMin <= 0 {
		thresholdMin = 30
	}
	scope := sdk.PermissionProxyScope(strings.TrimSpace(cfg.Proxy.Scope))
	switch scope {
	case sdk.PermissionProxyScopeWorkSessions, sdk.PermissionProxyScopeAgents, sdk.PermissionProxyScopeAllExcept:
	default:
		scope = sdk.PermissionProxyScopeWorkSessions
	}
	allowed := append([]string(nil), cfg.Proxy.AllowedAgents...)
	excluded := append([]string(nil), cfg.Proxy.ExcludedAgents...)
	return sdk.PermissionProxyPolicy{
		Enabled:            cfg.Proxy.Enabled,
		Scope:              scope,
		AllowedAgents:      allowed,
		ExcludedAgents:     excluded,
		OfflineThresholdMs: int64(thresholdMin) * 60 * 1000,
	}
}

func proxyPolicyChanged(prev, next config.Config) bool {
	if prev.Proxy.Enabled != next.Proxy.Enabled || prev.Proxy.Scope != next.Proxy.Scope {
		return true
	}
	if prev.Runtime.OfflineThresholdMinutes != next.Runtime.OfflineThresholdMinutes {
		return true
	}
	if len(prev.Proxy.AllowedAgents) != len(next.Proxy.AllowedAgents) || len(prev.Proxy.ExcludedAgents) != len(next.Proxy.ExcludedAgents) {
		return true
	}
	for i := range prev.Proxy.AllowedAgents {
		if prev.Proxy.AllowedAgents[i] != next.Proxy.AllowedAgents[i] {
			return true
		}
	}
	for i := range prev.Proxy.ExcludedAgents {
		if prev.Proxy.ExcludedAgents[i] != next.Proxy.ExcludedAgents[i] {
			return true
		}
	}
	return false
}

// isPermissionEligibleForProxy checks offline proxy scope strictly against config.
// Focus follow-up watches intentionally never expand proxy scope.
func isPermissionEligibleForProxy(cfg config.Config, perm sdk.PendingPermissionView) bool {
	if !cfg.Proxy.Enabled {
		return false
	}
	if perm.ControlStatus == sdk.TopicControlStatusTakenOver ||
		perm.ControlStatus == sdk.TopicControlStatusPaused ||
		perm.ControlStatus == sdk.TopicControlStatusTerminated {
		return false
	}
	switch sdk.PermissionProxyScope(cfg.Proxy.Scope) {
	case sdk.PermissionProxyScopeWorkSessions, "":
		return perm.IsWorkSession && perm.OwnerPluginID == PluginID
	case sdk.PermissionProxyScopeAgents:
		for _, id := range cfg.Proxy.AllowedAgents {
			if id == perm.AgentID {
				return true
			}
		}
		return false
	case sdk.PermissionProxyScopeAllExcept:
		for _, id := range cfg.Proxy.ExcludedAgents {
			if id == perm.AgentID {
				return false
			}
		}
		return true
	default:
		return false
	}
}

func (a *App) onProxySettingsChanged(ctx context.Context, prev, next config.Config) {
	if !proxyPolicyChanged(prev, next) {
		return
	}
	st, err := a.requireStore()
	if err != nil {
		return
	}
	if !next.Proxy.Enabled || prev.Proxy.Scope != next.Proxy.Scope {
		_, _ = st.RevokePendingPermissionProxyEvents(ctx)
	}
}

func (a *App) onHumanActivity(ctx context.Context, ev sdk.PluginEvent) {
	var data sdk.HumanActivityEvent
	if err := json.Unmarshal(ev.Data, &data); err != nil {
		return
	}
	st, err := a.requireStore()
	if err != nil {
		return
	}

	a.presenceMu.Lock()
	_, _ = st.RevokePendingPermissionProxyEvents(ctx)
	ps, _ := st.GetPresenceState(ctx)
	wasOffline := ps.Offline
	enteredAt := ps.OfflineEnteredAt
	shouldSendHandover := wasOffline && enteredAt > 0 && ps.HandoverSentForOfflineAt != enteredAt

	ps.Offline = false
	if data.At > ps.LastActivityAt {
		ps.LastActivityAt = data.At
	}
	if data.Source != "" {
		ps.LastSource = data.Source
	}
	if data.Platform != "" {
		ps.LastPlatform = data.Platform
	}
	if shouldSendHandover {
		ps.HandoverSentForOfflineAt = enteredAt
	}
	_ = st.SavePresenceState(ctx, ps)
	a.presenceMu.Unlock()

	if shouldSendHandover {
		a.emitHandoverReport(ctx, st, enteredAt, data.Source, data.Platform)
	}
}

type presenceSyncResult struct {
	Presence       sdk.HumanPresenceSnapshot `json:"presence"`
	EnteredOffline bool                      `json:"enteredOffline"`
	ReturnedOnline bool                      `json:"returnedOnline"`
	HandoverSent   bool                      `json:"handoverSent"`
	QueuedProxy    int                       `json:"queuedProxy"`
}

func (a *App) syncPresenceAndHandover(ctx context.Context, nowMs int64) (presenceSyncResult, error) {
	var out presenceSyncResult
	st, err := a.requireStore()
	if err != nil {
		return out, err
	}
	p := a.currentPlugin()
	if p == nil || !p.HasCapability(sdk.CapabilityTopicsManage) {
		return out, nil
	}
	a.mu.RLock()
	cfg := a.cfg
	a.mu.RUnlock()
	policy := proxyPolicyFromConfig(cfg)

	snap, err := p.GetHumanPresence(ctx, sdk.GetHumanPresenceParams{
		OfflineThresholdMs: policy.OfflineThresholdMs,
	})
	if err != nil {
		return out, mapSDKError(err)
	}
	out.Presence = snap

	a.presenceMu.Lock()
	ps, _ := st.GetPresenceState(ctx)
	var emitHandover bool
	var enteredAt int64
	if !snap.Known {
		// Unknown presence (e.g., right after gateway restart) fails closed to human approval.
		_, _ = st.RevokePendingPermissionProxyEvents(ctx)
		if ps.Offline {
			ps.Offline = false
			_ = st.SavePresenceState(ctx, ps)
		}
		a.presenceMu.Unlock()
		return out, nil
	}

	if snap.Offline {
		if !ps.Offline {
			ps.Offline = true
			if snap.ServerNow > 0 {
				ps.OfflineEnteredAt = snap.ServerNow
			} else if nowMs > 0 {
				ps.OfflineEnteredAt = nowMs
			} else {
				ps.OfflineEnteredAt = time.Now().UnixMilli()
			}
			out.EnteredOffline = true
		}
		if snap.LastActivityAt > ps.LastActivityAt {
			ps.LastActivityAt = snap.LastActivityAt
		}
		if snap.LastSource != "" {
			ps.LastSource = snap.LastSource
		}
		if snap.LastPlatform != "" {
			ps.LastPlatform = snap.LastPlatform
		}
		_ = st.SavePresenceState(ctx, ps)
		a.presenceMu.Unlock()

		if cfg.Proxy.Enabled {
			queued := a.enqueueEligiblePendingPermissions(ctx, st, p, cfg, snap.ServerNow)
			out.QueuedProxy = queued
			if queued > 0 {
				_, _ = a.drainDutyQueue(ctx, nowMs)
			}
		}
		return out, nil
	}

	// User is online.
	_, _ = st.RevokePendingPermissionProxyEvents(ctx)
	if ps.Offline {
		out.ReturnedOnline = true
		enteredAt = ps.OfflineEnteredAt
		if enteredAt > 0 && ps.HandoverSentForOfflineAt != enteredAt {
			ps.HandoverSentForOfflineAt = enteredAt
			emitHandover = true
		}
		ps.Offline = false
	}
	if snap.LastActivityAt > ps.LastActivityAt {
		ps.LastActivityAt = snap.LastActivityAt
	}
	if snap.LastSource != "" {
		ps.LastSource = snap.LastSource
	}
	if snap.LastPlatform != "" {
		ps.LastPlatform = snap.LastPlatform
	}
	_ = st.SavePresenceState(ctx, ps)
	a.presenceMu.Unlock()

	if emitHandover {
		out.HandoverSent = a.emitHandoverReport(ctx, st, enteredAt, snap.LastSource, snap.LastPlatform)
	}
	return out, nil
}

func (a *App) enqueueEligiblePendingPermissions(ctx context.Context, st *store.Store, p *sdk.Plugin, cfg config.Config, nowMs int64) int {
	listed, err := p.ListPendingPermissions(ctx, sdk.ListPendingPermissionsParams{})
	if err != nil {
		return 0
	}
	if nowMs <= 0 {
		nowMs = time.Now().UnixMilli()
	}
	queued := 0
	for _, perm := range listed.Permissions {
		if perm.ExpiresAt > 0 && nowMs >= perm.ExpiresAt {
			continue
		}
		if !isPermissionEligibleForProxy(cfg, perm) {
			continue
		}
		if a.enqueuePermissionProxyEvent(ctx, st, perm) {
			queued++
		}
	}
	return queued
}

func (a *App) enqueuePermissionProxyEvent(ctx context.Context, st *store.Store, perm sdk.PendingPermissionView) bool {
	payload, _ := json.Marshal(permissionProxyPayload{
		RequestID: perm.RequestID,
		TopicID:   perm.TopicID,
		AgentID:   perm.AgentID,
		Summary:   perm.Summary,
		AskedAt:   perm.AskedAt,
		ExpiresAt: perm.ExpiresAt,
	})
	summary := fmt.Sprintf("Offline permission proxy request %s on topic %s (agent=%s): %s",
		perm.RequestID, perm.TopicID, perm.AgentID, truncateSummary(perm.Summary, 160))
	_, created, err := st.EnqueueDutyEvent(ctx, store.DutyEvent{
		DedupeKey: "perm_proxy:" + perm.RequestID,
		Kind:      dutyKindPermissionProxy,
		TopicID:   perm.TopicID,
		Summary:   summary,
		Payload:   payload,
	})
	return err == nil && created
}

func (a *App) onTopicPermissionWaiting(ctx context.Context, ev sdk.PluginEvent) {
	var data struct {
		RequestID string `json:"requestId"`
		TopicID   string `json:"topicId"`
	}
	if json.Unmarshal(ev.Data, &data) != nil || data.RequestID == "" {
		return
	}
	st, err := a.requireStore()
	if err != nil {
		return
	}
	p := a.currentPlugin()
	if p == nil || !p.HasCapability(sdk.CapabilityTopicsManage) {
		return
	}
	a.mu.RLock()
	cfg := a.cfg
	a.mu.RUnlock()
	if !cfg.Proxy.Enabled {
		return
	}
	policy := proxyPolicyFromConfig(cfg)
	snap, err := p.GetHumanPresence(ctx, sdk.GetHumanPresenceParams{
		OfflineThresholdMs: policy.OfflineThresholdMs,
	})
	if err != nil || !snap.Known || !snap.Offline {
		return
	}
	listed, err := p.ListPendingPermissions(ctx, sdk.ListPendingPermissionsParams{TopicID: data.TopicID})
	if err != nil {
		return
	}
	for _, perm := range listed.Permissions {
		if perm.RequestID != data.RequestID {
			continue
		}
		if perm.ExpiresAt > 0 && snap.ServerNow >= perm.ExpiresAt {
			return
		}
		if !isPermissionEligibleForProxy(cfg, perm) {
			return
		}
		if a.enqueuePermissionProxyEvent(ctx, st, perm) {
			_, _ = a.drainDutyQueue(ctx, snap.ServerNow)
		}
		return
	}
}

func (a *App) onTopicPermissionResolved(ctx context.Context, ev sdk.PluginEvent) {
	var data struct {
		RequestID string `json:"requestId"`
	}
	if json.Unmarshal(ev.Data, &data) != nil || data.RequestID == "" {
		return
	}
	st, err := a.requireStore()
	if err != nil {
		return
	}
	_, _ = st.DropPermissionProxyEventByRequest(ctx, data.RequestID)
}

// filterValidDutyEventsBeforeDispatch re-validates permission_proxy items right before duty execution.
// Must be called outside dutyMu lock because it performs gateway RPCs.
func (a *App) filterValidDutyEventsBeforeDispatch(ctx context.Context, st *store.Store, claimed []store.DutyEvent) []store.DutyEvent {
	hasProxy := false
	for _, ev := range claimed {
		if ev.Kind == dutyKindPermissionProxy {
			hasProxy = true
			break
		}
	}
	if !hasProxy {
		return claimed
	}

	p := a.currentPlugin()
	a.mu.RLock()
	cfg := a.cfg
	a.mu.RUnlock()

	var snap sdk.HumanPresenceSnapshot
	var pendingByID map[string]sdk.PendingPermissionView
	proxyStillActive := false
	if p != nil && cfg.Proxy.Enabled {
		policy := proxyPolicyFromConfig(cfg)
		if s, err := p.GetHumanPresence(ctx, sdk.GetHumanPresenceParams{OfflineThresholdMs: policy.OfflineThresholdMs}); err == nil && s.Known && s.Offline {
			snap = s
			if listed, lerr := p.ListPendingPermissions(ctx, sdk.ListPendingPermissionsParams{}); lerr == nil {
				pendingByID = make(map[string]sdk.PendingPermissionView, len(listed.Permissions))
				for _, perm := range listed.Permissions {
					pendingByID[perm.RequestID] = perm
				}
				proxyStillActive = true
			}
		}
	}

	kept := make([]store.DutyEvent, 0, len(claimed))
	for _, ev := range claimed {
		if ev.Kind != dutyKindPermissionProxy {
			kept = append(kept, ev)
			continue
		}
		if !proxyStillActive {
			_ = st.DropDutyEventByID(ctx, ev.ID)
			continue
		}
		var pl permissionProxyPayload
		if json.Unmarshal(ev.Payload, &pl) != nil || pl.RequestID == "" {
			_ = st.DropDutyEventByID(ctx, ev.ID)
			continue
		}
		perm, ok := pendingByID[pl.RequestID]
		if !ok || (perm.ExpiresAt > 0 && snap.ServerNow >= perm.ExpiresAt) || !isPermissionEligibleForProxy(cfg, perm) {
			_ = st.DropDutyEventByID(ctx, ev.ID)
			continue
		}
		kept = append(kept, ev)
	}
	return kept
}

func (a *App) emitHandoverReport(ctx context.Context, st *store.Store, offlineSince int64, source, platform string) bool {
	audits, err := st.ListProxyAuditsSince(ctx, offlineSince, 50)
	if err != nil {
		audits = nil
	}
	p := a.currentPlugin()
	var pendingCount int
	if p != nil && p.HasCapability(sdk.CapabilityTopicsManage) {
		if listed, lerr := p.ListPendingPermissions(ctx, sdk.ListPendingPermissionsParams{}); lerr == nil {
			pendingCount = len(listed.Permissions)
		}
	}
	settledCount := 0
	escalatedCount := 0
	rejectedCount := 0
	lines := make([]string, 0, len(audits)+3)
	srcLabel := firstNonEmpty(platform, source, "unknown")
	lines = append(lines, fmt.Sprintf("离线回归交接（触发来源：%s）：离线代审权限已立即回收。", srcLabel))
	for _, rec := range audits {
		if rec.Mode != string(sdk.PermissionDecisionModeDutyProxy) {
			continue
		}
		switch rec.Outcome {
		case "settled":
			settledCount++
		case "escalated":
			escalatedCount++
		default:
			rejectedCount++
		}
		lines = append(lines, fmt.Sprintf("- [%s] %s (%s): %s → %s (%s)",
			rec.Outcome, rec.RequestID, rec.AgentID, rec.Decision, firstNonEmpty(rec.OptionID, "-"), truncateSummary(rec.Reason, 100)))
	}
	lines = append(lines, fmt.Sprintf("统计：代审完成 %d 项，升级待人工 %d 项，拒绝/失效 %d 项；当前仍待确认 %d 项。",
		settledCount, escalatedCount, rejectedCount, pendingCount))
	body := strings.Join(lines, "\n")

	primaryID := a.primaryTopicID()
	if p != nil && primaryID != "" && p.HasCapability(sdk.CapabilityTopicsManage) {
		_, _ = p.DeliverTopicMessage(ctx, sdk.DeliverTopicMessageParams{
			OperationID: a.nextOpID("handover"),
			TopicID:     primaryID,
			Text:        body,
			Source:      "super-agent:handover",
		})
	}
	_, _, _ = st.RecordReceipt(ctx, store.Receipt{
		ID:     fmt.Sprintf("handover:%d", offlineSince),
		Kind:   "handover_report",
		Target: primaryID,
		Status: "sent",
		Detail: truncateSummary(body, 280),
	})
	return true
}

func (a *App) actionPermissionList(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	var params struct {
		TopicID string `json:"topicId"`
	}
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &params); err != nil {
			return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, err.Error(), nil)
		}
	}
	p := a.currentPlugin()
	if p == nil || !p.HasCapability(sdk.CapabilityTopicsManage) {
		return nil, sdk.NewRPCError(sdk.ErrCodeInternalError, "topics.manage capability unavailable", nil)
	}
	a.mu.RLock()
	cfg := a.cfg
	a.mu.RUnlock()
	policy := proxyPolicyFromConfig(cfg)

	listed, err := p.ListPendingPermissions(ctx, sdk.ListPendingPermissionsParams{TopicID: strings.TrimSpace(params.TopicID)})
	if err != nil {
		return nil, mapSDKError(err)
	}
	presence, _ := p.GetHumanPresence(ctx, sdk.GetHumanPresenceParams{OfflineThresholdMs: policy.OfflineThresholdMs})

	type itemView struct {
		sdk.PendingPermissionView
		ProxyEligible bool  `json:"proxyEligible"`
		RemainingMs   int64 `json:"remainingMs"`
	}
	nowMs := presence.ServerNow
	if nowMs <= 0 {
		nowMs = time.Now().UnixMilli()
	}
	items := make([]itemView, 0, len(listed.Permissions))
	for _, perm := range listed.Permissions {
		rem := perm.ExpiresAt - nowMs
		if rem < 0 {
			rem = 0
		}
		items = append(items, itemView{
			PendingPermissionView: perm,
			ProxyEligible:         isPermissionEligibleForProxy(cfg, perm),
			RemainingMs:           rem,
		})
	}
	return map[string]any{
		"permissions": items,
		"presence":    presence,
		"proxy":       cfg.Proxy,
	}, nil
}

func (a *App) actionPermissionDecide(ctx context.Context, raw json.RawMessage, sctx sdk.SessionActionContext) (any, error) {
	var params struct {
		RequestID       string `json:"requestId"`
		Mode            string `json:"mode"`
		Decision        string `json:"decision"`
		OptionID        string `json:"optionId"`
		Reason          string `json:"reason"`
		ExpectedTopicID string `json:"expectedTopicId"`
		ExpectedAgentID string `json:"expectedAgentId"`
	}
	if err := json.Unmarshal(raw, &params); err != nil {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, err.Error(), nil)
	}
	params.RequestID = strings.TrimSpace(params.RequestID)
	params.Decision = strings.TrimSpace(params.Decision)
	params.Reason = strings.TrimSpace(params.Reason)
	if params.RequestID == "" || params.Decision == "" || params.Reason == "" {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "requestId, decision, and reason are required", nil)
	}
	p := a.currentPlugin()
	if p == nil || !p.HasCapability(sdk.CapabilityTopicsManage) {
		return nil, sdk.NewRPCError(sdk.ErrCodeInternalError, "topics.manage capability unavailable", nil)
	}
	st, err := a.requireStore()
	if err != nil {
		return nil, sdk.NewRPCError(sdk.ErrCodeInternalError, err.Error(), nil)
	}

	mode := sdk.PermissionDecisionMode(strings.TrimSpace(params.Mode))
	if mode == "" {
		dutyID := a.currentDutyTopicID()
		if dutyID != "" && sctx.Topic == dutyID {
			mode = sdk.PermissionDecisionModeDutyProxy
		} else {
			mode = sdk.PermissionDecisionModeChatUser
		}
	}

	a.mu.RLock()
	cfg := a.cfg
	a.mu.RUnlock()
	policy := proxyPolicyFromConfig(cfg)

	res, err := p.DecidePermission(ctx, sdk.DecidePermissionParams{
		OperationID:      a.nextOpID("perm-decide"),
		RequestID:        params.RequestID,
		Mode:             mode,
		Decision:         params.Decision,
		OptionID:         strings.TrimSpace(params.OptionID),
		Reason:           params.Reason,
		SessionCallToken: sctx.CallToken,
		CallerTopicID:    sctx.Topic,
		ExpectedTopicID:  strings.TrimSpace(params.ExpectedTopicID),
		ExpectedAgentID:  strings.TrimSpace(params.ExpectedAgentID),
		Policy:           &policy,
	})
	if err != nil {
		return nil, mapSDKError(err)
	}
	if res.Audit != nil {
		_ = st.RecordProxyAudit(ctx, store.ProxyAuditRecord{
			AuditID:   res.Audit.AuditID,
			RequestID: res.Audit.RequestID,
			TopicID:   res.Audit.TopicID,
			AgentID:   res.Audit.AgentID,
			Mode:      res.Audit.Mode,
			Decision:  res.Audit.Decision,
			OptionID:  res.Audit.OptionID,
			Allows:    res.Audit.Allows,
			Decider:   res.Audit.Decider,
			Reason:    res.Audit.Reason,
			Outcome:   res.Audit.Outcome,
			At:        res.Audit.At,
		})
	}
	if res.OK && res.Outcome == "settled" {
		_, _ = st.DropPermissionProxyEventByRequest(ctx, params.RequestID)
	}
	return res, nil
}

func (a *App) actionPresenceStatus(ctx context.Context, _ json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	st, err := a.requireStore()
	if err != nil {
		return nil, sdk.NewRPCError(sdk.ErrCodeInternalError, err.Error(), nil)
	}
	p := a.currentPlugin()
	if p == nil || !p.HasCapability(sdk.CapabilityTopicsManage) {
		return nil, sdk.NewRPCError(sdk.ErrCodeInternalError, "topics.manage capability unavailable", nil)
	}
	a.mu.RLock()
	cfg := a.cfg
	a.mu.RUnlock()
	policy := proxyPolicyFromConfig(cfg)
	snap, err := p.GetHumanPresence(ctx, sdk.GetHumanPresenceParams{OfflineThresholdMs: policy.OfflineThresholdMs})
	if err != nil {
		return nil, mapSDKError(err)
	}
	ps, _ := st.GetPresenceState(ctx)
	return map[string]any{
		"presence": snap,
		"state":    ps,
		"proxy":    cfg.Proxy,
	}, nil
}

func (a *App) actionHandoverCheck(ctx context.Context, _ json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	st, err := a.requireStore()
	if err != nil {
		return nil, sdk.NewRPCError(sdk.ErrCodeInternalError, err.Error(), nil)
	}
	syncRes, err := a.syncPresenceAndHandover(ctx, time.Now().UnixMilli())
	if err != nil {
		return nil, err
	}
	ps, _ := st.GetPresenceState(ctx)
	since := ps.OfflineEnteredAt
	if since <= 0 {
		since = ps.HandoverSentForOfflineAt
	}
	audits, _ := st.ListProxyAuditsSince(ctx, since, 50)
	return map[string]any{
		"sync":   syncRes,
		"state":  ps,
		"audits": audits,
	}, nil
}
