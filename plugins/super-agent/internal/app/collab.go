package app

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/super-agent/internal/store"
)

// RequiredDepthForAction classifies the minimum Super Agent intervention depth needed for an external action.
// Unknown actions fail closed to "manage" so observe/assist never silently allow disruptive operations.
func RequiredDepthForAction(action, explicit string, params json.RawMessage) (string, error) {
	if v := strings.ToLower(strings.TrimSpace(explicit)); v != "" {
		if v != store.DepthObserve && v != store.DepthAssist && v != store.DepthManage {
			return "", fmt.Errorf("invalid requiredDepth: %q (must be observe, assist, or manage)", explicit)
		}
		return v, nil
	}
	act := strings.ToLower(strings.TrimSpace(action))
	if act == "" {
		return "", fmt.Errorf("action is required")
	}
	switch act {
	case "manage.view", "view", "list", "status", "get", "read", "query", "search", "describe", "show":
		return store.DepthObserve, nil
	case "manage.settings":
		if isReadOnlySettingsParams(params) {
			return store.DepthObserve, nil
		}
		return store.DepthManage, nil
	case "manage.tasks.add", "manage.task.move", "manage.create", "manage.retry", "add", "suggest", "prioritize", "comment":
		return store.DepthAssist, nil
	case "manage.task.edit":
		if hasManageOnlyEditFields(params) {
			return store.DepthManage, nil
		}
		return store.DepthAssist, nil
	default:
		return store.DepthManage, nil
	}
}

func isReadOnlySettingsParams(raw json.RawMessage) bool {
	if len(raw) == 0 {
		return true
	}
	var m map[string]json.RawMessage
	if json.Unmarshal(raw, &m) != nil {
		return false
	}
	for k := range m {
		if k != "iteration" {
			return false
		}
	}
	return true
}

func hasManageOnlyEditFields(raw json.RawMessage) bool {
	if len(raw) == 0 {
		return false
	}
	var m map[string]json.RawMessage
	if json.Unmarshal(raw, &m) != nil {
		return false
	}
	for _, key := range []string{"needs", "needsJson", "agent"} {
		if _, ok := m[key]; ok {
			return true
		}
	}
	return false
}

func (a *App) globalCollabDepth() string {
	cfg := a.currentConfig()
	if store.IsValidDepth(cfg.Collaboration.DefaultDepth) {
		return cfg.Collaboration.DefaultDepth
	}
	return store.DepthAssist
}

func (a *App) invalidateOnGlobalDepthDrop(ctx context.Context, prevDepth, nextDepth string) {
	if store.DepthRank(nextDepth) >= store.DepthRank(prevDepth) {
		return
	}
	st, err := a.requireStore()
	if err != nil {
		return
	}
	reason := fmt.Sprintf("global_depth_lowered:%s->%s", prevDepth, nextDepth)
	inv, ierr := st.InvalidateOutOfScopeActions(ctx, "", "", nextDepth, reason)
	if ierr != nil {
		a.logf("invalidate collab actions on global depth drop failed: %v", ierr)
	}
	if _, derr := st.InvalidateOutOfScopeDutyEvents(ctx, "", "", nextDepth); derr != nil {
		a.logf("invalidate duty events on global depth drop failed: %v", derr)
	}
	if len(inv) > 0 {
		_, _, _ = st.RecordReceipt(ctx, store.Receipt{
			ID:     a.nextOpID("collab-invalidate"),
			Kind:   "collab_invalidated",
			Target: "global",
			Status: "invalidated",
			Detail: fmt.Sprintf("%s invalidated=%d", reason, len(inv)),
		})
	}
}

func (a *App) actionCollabPolicySet(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	var in struct {
		Source    string `json:"source"`
		TargetRef string `json:"targetRef"`
		Depth     string `json:"depth"`
		Reason    string `json:"reason"`
	}
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	source := strings.TrimSpace(in.Source)
	if source == "" {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "source is required", nil)
	}
	depth := strings.ToLower(strings.TrimSpace(in.Depth))
	if !store.IsValidDepth(depth) {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, fmt.Sprintf("invalid depth %q (must be off, observe, assist, or manage)", in.Depth), nil)
	}
	targetRef := strings.TrimSpace(in.TargetRef)
	if targetRef == "" {
		targetRef = store.WildcardTarget
	}

	globalDefault := a.globalCollabDepth()
	prevDepth, _, _ := st.ResolveCollabDepth(ctx, source, targetRef, globalDefault)

	policy, err := st.SetCollabPolicy(ctx, store.CollabPolicy{
		Source:    source,
		TargetRef: targetRef,
		Depth:     depth,
		Reason:    in.Reason,
	})
	if err != nil {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, err.Error(), nil)
	}

	reason := fmt.Sprintf("depth_lowered:%s->%s", prevDepth, depth)
	if strings.TrimSpace(in.Reason) != "" {
		reason = strings.TrimSpace(in.Reason)
	}
	invalidatedActions, ierr := st.InvalidateOutOfScopeActions(ctx, source, targetRef, globalDefault, reason)
	if ierr != nil {
		return nil, ierr
	}
	invalidatedDuty, derr := st.InvalidateOutOfScopeDutyEvents(ctx, source, targetRef, globalDefault)
	if derr != nil {
		return nil, derr
	}
	if len(invalidatedActions) > 0 || len(invalidatedDuty) > 0 {
		_, _, _ = st.RecordReceipt(ctx, store.Receipt{
			ID:     a.nextOpID("collab-invalidate"),
			Kind:   "collab_invalidated",
			Target: source + ":" + targetRef,
			Status: "invalidated",
			Detail: fmt.Sprintf("%s actions=%d duty=%d", reason, len(invalidatedActions), len(invalidatedDuty)),
		})
	}

	return map[string]any{
		"policy":                policy,
		"previousDepth":         prevDepth,
		"effectiveDepth":        policy.Depth,
		"invalidatedActions":    invalidatedActions,
		"invalidatedCount":      len(invalidatedActions),
		"invalidatedDutyEvents": invalidatedDuty,
	}, nil
}

func (a *App) actionCollabPolicyGet(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	var in struct {
		Source    string `json:"source"`
		TargetRef string `json:"targetRef"`
	}
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	source := strings.TrimSpace(in.Source)
	if source == "" {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "source is required", nil)
	}
	globalDefault := a.globalCollabDepth()
	depth, scope, err := st.ResolveCollabDepth(ctx, source, in.TargetRef, globalDefault)
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"source":         source,
		"targetRef":      strings.TrimSpace(in.TargetRef),
		"effectiveDepth": depth,
		"scope":          scope,
		"globalDefault":  globalDefault,
	}, nil
}

func (a *App) actionCollabPolicyList(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	var in struct {
		Source string `json:"source"`
	}
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	policies, err := st.ListCollabPolicies(ctx, in.Source)
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"globalDefault": a.globalCollabDepth(),
		"policies":      policies,
	}, nil
}

func (a *App) actionCollabCheck(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	var in struct {
		Source        string          `json:"source"`
		TargetRef     string          `json:"targetRef"`
		Action        string          `json:"action"`
		RequiredDepth string          `json:"requiredDepth"`
		Params        json.RawMessage `json:"params"`
	}
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	source := strings.TrimSpace(in.Source)
	if source == "" {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "source is required", nil)
	}
	required, rerr := RequiredDepthForAction(in.Action, in.RequiredDepth, in.Params)
	if rerr != nil {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, rerr.Error(), nil)
	}
	effective, scope, err := st.ResolveCollabDepth(ctx, source, in.TargetRef, a.globalCollabDepth())
	if err != nil {
		return nil, err
	}
	allowed := effective != store.DepthOff && store.DepthRank(effective) >= store.DepthRank(required)
	reason := ""
	if !allowed {
		if effective == store.DepthOff {
			reason = fmt.Sprintf("Super Agent intervention is off for %s (%s)", source, firstNonEmpty(strings.TrimSpace(in.TargetRef), "*"))
		} else {
			reason = fmt.Sprintf("action %s requires depth %s, but effective depth is %s", strings.TrimSpace(in.Action), required, effective)
		}
	}
	return map[string]any{
		"allowed":        allowed,
		"source":         source,
		"targetRef":      strings.TrimSpace(in.TargetRef),
		"action":         strings.TrimSpace(in.Action),
		"effectiveDepth": effective,
		"scope":          scope,
		"requiredDepth":  required,
		"reason":         reason,
	}, nil
}

func (a *App) actionCollabActionQueue(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	var in struct {
		Source        string          `json:"source"`
		TargetRef     string          `json:"targetRef"`
		Action        string          `json:"action"`
		RequiredDepth string          `json:"requiredDepth"`
		Params        json.RawMessage `json:"params"`
		Summary       string          `json:"summary"`
		DedupeKey     string          `json:"dedupeKey"`
	}
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	source := strings.TrimSpace(in.Source)
	targetRef := strings.TrimSpace(in.TargetRef)
	action := strings.TrimSpace(in.Action)
	if source == "" || targetRef == "" || action == "" {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "source, targetRef, and action are required", nil)
	}
	required, rerr := RequiredDepthForAction(action, in.RequiredDepth, in.Params)
	if rerr != nil {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, rerr.Error(), nil)
	}
	effective, scope, err := st.ResolveCollabDepth(ctx, source, targetRef, a.globalCollabDepth())
	if err != nil {
		return nil, err
	}
	if effective == store.DepthOff || store.DepthRank(effective) < store.DepthRank(required) {
		return map[string]any{
			"queued":         false,
			"allowed":        false,
			"effectiveDepth": effective,
			"scope":          scope,
			"requiredDepth":  required,
			"reason":         fmt.Sprintf("action %s requires depth %s, but effective depth is %s", action, required, effective),
		}, nil
	}
	queued, created, err := st.EnqueueCollabAction(ctx, store.CollabAction{
		DedupeKey:     in.DedupeKey,
		Source:        source,
		TargetRef:     targetRef,
		Action:        action,
		RequiredDepth: required,
		Params:        in.Params,
		Summary:       in.Summary,
	})
	if err != nil {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, err.Error(), nil)
	}
	return map[string]any{
		"queued":         true,
		"created":        created,
		"allowed":        true,
		"action":         queued,
		"effectiveDepth": effective,
		"requiredDepth":  required,
	}, nil
}

func (a *App) actionCollabActionList(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	var in struct {
		Source    string `json:"source"`
		TargetRef string `json:"targetRef"`
		Status    string `json:"status"`
		Limit     int    `json:"limit"`
	}
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	items, err := st.ListCollabActions(ctx, in.Source, in.TargetRef, in.Status, in.Limit)
	if err != nil {
		return nil, err
	}
	return map[string]any{"actions": items}, nil
}

func (a *App) actionCollabActionTake(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	var in struct {
		ID int64 `json:"id"`
	}
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	if in.ID <= 0 {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "id is required", nil)
	}
	item, ok, err := st.GetCollabAction(ctx, in.ID)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, fmt.Sprintf("collab action %d not found", in.ID), nil)
	}
	effective, _, err := st.ResolveCollabDepth(ctx, item.Source, item.TargetRef, a.globalCollabDepth())
	if err != nil {
		return nil, err
	}
	if item.Status != "pending" {
		return map[string]any{
			"allowed":        false,
			"status":         item.Status,
			"action":         item,
			"effectiveDepth": effective,
			"requiredDepth":  item.RequiredDepth,
			"reason":         firstNonEmpty(item.Reason, "action_not_pending"),
		}, nil
	}
	if effective == store.DepthOff || store.DepthRank(effective) < store.DepthRank(item.RequiredDepth) {
		reason := fmt.Sprintf("depth_lowered: effective=%s required=%s", effective, item.RequiredDepth)
		updated, uerr := st.UpdateCollabActionStatus(ctx, item.ID, "invalidated", reason, nil)
		if uerr != nil {
			return nil, uerr
		}
		return map[string]any{
			"allowed":        false,
			"status":         "invalidated",
			"action":         updated,
			"effectiveDepth": effective,
			"requiredDepth":  item.RequiredDepth,
			"reason":         reason,
		}, nil
	}
	return map[string]any{
		"allowed":        true,
		"status":         item.Status,
		"action":         item,
		"effectiveDepth": effective,
		"requiredDepth":  item.RequiredDepth,
	}, nil
}

func (a *App) actionCollabActionComplete(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	var in struct {
		ID     int64           `json:"id"`
		Status string          `json:"status"`
		Result json.RawMessage `json:"result"`
		Detail string          `json:"detail"`
	}
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	if in.ID <= 0 {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "id is required", nil)
	}
	status := strings.ToLower(strings.TrimSpace(in.Status))
	if status == "" {
		status = "completed"
	}
	if status != "completed" && status != "failed" && status != "rejected" {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, fmt.Sprintf("invalid completion status: %q", status), nil)
	}
	updated, err := st.UpdateCollabActionStatus(ctx, in.ID, status, in.Detail, in.Result)
	if err != nil {
		return nil, err
	}
	_, _, _ = st.RecordReceipt(ctx, store.Receipt{
		ID:     fmt.Sprintf("collab-action:%d:%s", updated.ID, status),
		Kind:   "collab_action",
		Target: updated.Source + ":" + updated.TargetRef,
		Status: status,
		Detail: fmt.Sprintf("%s %s", updated.Action, truncateSummary(in.Detail, 120)),
	})
	return map[string]any{"action": updated}, nil
}

func (a *App) actionSourceSnapshotRecord(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	var in struct {
		Source       string          `json:"source"`
		TargetRef    string          `json:"targetRef"`
		Status       string          `json:"status"`
		Summary      string          `json:"summary"`
		ReadCmd      string          `json:"readCmd"`
		ActionEntry  string          `json:"actionEntry"`
		Data         json.RawMessage `json:"data"`
		CapturedAtMs int64           `json:"capturedAtMs"`
	}
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	if strings.TrimSpace(in.Source) == "" || strings.TrimSpace(in.TargetRef) == "" {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "source and targetRef are required", nil)
	}
	snap, err := st.UpsertSourceSnapshot(ctx, store.SourceSnapshot{
		Source:      in.Source,
		TargetRef:   in.TargetRef,
		Status:      in.Status,
		Summary:     in.Summary,
		ReadCmd:     in.ReadCmd,
		ActionEntry: in.ActionEntry,
		Data:        in.Data,
		CapturedAt:  in.CapturedAtMs,
	})
	if err != nil {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, err.Error(), nil)
	}
	return map[string]any{"snapshot": snap}, nil
}

func (a *App) actionSourceSnapshotGet(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	var in struct {
		Source            string `json:"source"`
		TargetRef         string `json:"targetRef"`
		Available         *bool  `json:"available"`
		UnavailableReason string `json:"unavailableReason"`
	}
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	source := strings.TrimSpace(in.Source)
	if source == "" {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "source is required", nil)
	}
	available := true
	if in.Available != nil {
		available = *in.Available
	}
	reason := strings.TrimSpace(in.UnavailableReason)
	targetRef := strings.TrimSpace(in.TargetRef)

	if targetRef != "" {
		snap, found, gerr := st.GetSourceSnapshot(ctx, source, targetRef)
		if gerr != nil {
			return nil, gerr
		}
		msg := ""
		if !available {
			if found {
				msg = fmt.Sprintf("Source %s (%s) is unavailable (%s); showing last snapshot captured at %s. Ordinary topic follow-up continues unaffected.",
					source, targetRef, firstNonEmpty(reason, "offline or not installed"), snap.CapturedAtISO)
			} else {
				msg = fmt.Sprintf("Source %s (%s) is unavailable (%s); no prior snapshot recorded. Ordinary topic follow-up continues unaffected.",
					source, targetRef, firstNonEmpty(reason, "offline or not installed"))
			}
		}
		res := map[string]any{
			"source":                     source,
			"targetRef":                  targetRef,
			"available":                  available,
			"found":                      found,
			"ordinaryFollowUpUnaffected": true,
		}
		if found {
			res["snapshot"] = snap
			res["capturedAtIso"] = snap.CapturedAtISO
		}
		if msg != "" {
			res["message"] = msg
		}
		return res, nil
	}

	snaps, lerr := st.ListSourceSnapshots(ctx, source)
	if lerr != nil {
		return nil, lerr
	}
	msg := ""
	if !available {
		if len(snaps) > 0 {
			msg = fmt.Sprintf("Source %s is unavailable (%s); %d prior snapshot(s) available (latest captured at %s). Ordinary topic follow-up continues unaffected.",
				source, firstNonEmpty(reason, "offline or not installed"), len(snaps), snaps[0].CapturedAtISO)
		} else {
			msg = fmt.Sprintf("Source %s is unavailable (%s); no prior snapshots recorded. Ordinary topic follow-up continues unaffected.",
				source, firstNonEmpty(reason, "offline or not installed"))
		}
	}
	res := map[string]any{
		"source":                     source,
		"available":                  available,
		"snapshots":                  snaps,
		"ordinaryFollowUpUnaffected": true,
	}
	if len(snaps) > 0 {
		res["latestCapturedAtIso"] = snaps[0].CapturedAtISO
	}
	if msg != "" {
		res["message"] = msg
	}
	return res, nil
}

func (a *App) actionSourceIngest(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	var in struct {
		Source        string          `json:"source"`
		EventID       string          `json:"eventId"`
		TargetRef     string          `json:"targetRef"`
		Kind          string          `json:"kind"`
		Summary       string          `json:"summary"`
		ReadCmd       string          `json:"readCmd"`
		ActionEntry   string          `json:"actionEntry"`
		RequiredDepth string          `json:"requiredDepth"`
		Payload       json.RawMessage `json:"payload"`
		Wake          *bool           `json:"wake"`
		NowMs         int64           `json:"nowMs"`
	}
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	source := strings.TrimSpace(in.Source)
	eventID := strings.TrimSpace(in.EventID)
	targetRef := strings.TrimSpace(in.TargetRef)
	summary := strings.TrimSpace(in.Summary)
	readCmd := strings.TrimSpace(in.ReadCmd)
	actionEntry := strings.TrimSpace(in.ActionEntry)
	if source == "" || eventID == "" || targetRef == "" || summary == "" {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "source, eventId, targetRef, and summary are required", nil)
	}
	if readCmd == "" || actionEntry == "" {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "readCmd and actionEntry are required for generic source events", nil)
	}

	effective, scope, err := st.ResolveCollabDepth(ctx, source, targetRef, a.globalCollabDepth())
	if err != nil {
		return nil, err
	}
	if effective == store.DepthOff {
		return map[string]any{
			"queued":         false,
			"skipped":        true,
			"reason":         "depth_off",
			"effectiveDepth": effective,
			"scope":          scope,
		}, nil
	}
	reqDepth := strings.ToLower(strings.TrimSpace(in.RequiredDepth))
	if reqDepth != "" {
		if reqDepth != store.DepthObserve && reqDepth != store.DepthAssist && reqDepth != store.DepthManage {
			return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, fmt.Sprintf("invalid requiredDepth: %q", in.RequiredDepth), nil)
		}
		if store.DepthRank(effective) < store.DepthRank(reqDepth) {
			return map[string]any{
				"queued":         false,
				"skipped":        true,
				"reason":         "depth_exceeded",
				"effectiveDepth": effective,
				"requiredDepth":  reqDepth,
				"scope":          scope,
			}, nil
		}
	}

	kind := strings.TrimSpace(in.Kind)
	if kind == "" {
		kind = "source_event"
	}
	envelope := map[string]any{
		"source":      source,
		"eventId":     eventID,
		"targetRef":   targetRef,
		"readCmd":     readCmd,
		"actionEntry": actionEntry,
	}
	if reqDepth != "" {
		envelope["requiredDepth"] = reqDepth
	}
	if len(in.Payload) > 0 && strings.TrimSpace(string(in.Payload)) != "null" {
		envelope["data"] = in.Payload
	}
	payloadBytes, _ := json.Marshal(envelope)

	dedupeKey := fmt.Sprintf("source:%s:%s", source, eventID)
	ev, created, err := st.EnqueueDutyEvent(ctx, store.DutyEvent{
		DedupeKey: dedupeKey,
		Kind:      kind,
		TopicID:   targetRef,
		Summary:   fmt.Sprintf("[%s:%s] %s", source, targetRef, summary),
		Payload:   payloadBytes,
	})
	if err != nil {
		return nil, err
	}

	shouldWake := true
	if in.Wake != nil {
		shouldWake = *in.Wake
	}
	var drain drainResult
	if created && shouldWake {
		drain, _ = a.drainDutyQueue(ctx, in.NowMs)
	}
	return map[string]any{
		"queued":         true,
		"created":        created,
		"event":          ev,
		"effectiveDepth": effective,
		"drain":          drain,
	}, nil
}
