package app

import (
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/super-agent/internal/config"
	"github.com/noir017/fleetherd/plugins/super-agent/internal/store"
)

const (
	PatrolTriggerKey    = "super-agent:patrol"
	ArchiveSweepTriggerKey = "super-agent:archive-sweep"
	OfflineProxyTriggerKey = "super-agent:offline-proxy"
	ReviewTriggerPrefix = "super-agent:review:"
	patrolCursorPrefix  = "patrol:msg:"
	patrolBaselineMetaKey  = "patrol_baseline_state"
	patrolBaselineSeeded   = "seeded"
	patrolBaselineDisabled = "disabled"
	patrolListPageLimit    = 100
	patrolTimeout          = 10 * time.Minute
)

func (a *App) initDuty(ctx context.Context) {
	a.subscribeTriggerEvents(ctx)
	a.syncPausedAllFromGateway(ctx)
	a.sweepDutyTopics(ctx, 0)
	a.syncPatrolState(ctx, false)
	a.syncArchiveSweepTrigger(ctx)
}

func (a *App) syncPatrolState(ctx context.Context, forceReseed bool) {
	a.cfgSyncMu.Lock()
	defer a.cfgSyncMu.Unlock()

	cfg := a.currentConfig()
	st, _ := a.requireStore()
	if !cfg.Subscriptions.PatrolEnabled {
		if st != nil {
			_ = st.SetMeta(ctx, patrolBaselineMetaKey, patrolBaselineDisabled)
		}
		a.syncPatrolTrigger(ctx)
		return
	}
	if st != nil {
		a.patrolMu.Lock()
		if forceReseed || !a.isPatrolBaselineSeeded(ctx, st) {
			if p := a.currentPlugin(); p != nil && p.HasCapability(sdk.CapabilityTopicsManage) {
				if _, err := a.seedPatrolBaselineLocked(ctx, st, p, true); err != nil {
					a.logf("seed patrol baseline failed: %v", err)
				}
			}
		}
		a.patrolMu.Unlock()
	}
	a.syncPatrolTrigger(ctx)
}

func (a *App) isPatrolBaselineSeeded(ctx context.Context, st *store.Store) bool {
	v, ok, err := st.GetMeta(ctx, patrolBaselineMetaKey)
	return err == nil && ok && v == patrolBaselineSeeded
}

func listAllTopics(ctx context.Context, p *sdk.Plugin, base sdk.ListTopicsParams) ([]sdk.TopicSummary, error) {
	if base.Limit <= 0 {
		base.Limit = patrolListPageLimit
	}
	var all []sdk.TopicSummary
	seen := make(map[string]bool)
	cursor := base.Cursor
	for {
		req := base
		req.Cursor = cursor
		page, err := p.ListTopics(ctx, req)
		if err != nil {
			return nil, err
		}
		for _, t := range page.Topics {
			if t.TopicID != "" && seen[t.TopicID] {
				continue
			}
			if t.TopicID != "" {
				seen[t.TopicID] = true
			}
			all = append(all, t)
		}
		if page.NextCursor == "" || page.NextCursor == cursor {
			break
		}
		cursor = page.NextCursor
	}
	return all, nil
}

func (a *App) seedPatrolBaselineLocked(ctx context.Context, st *store.Store, p *sdk.Plugin, markSeeded bool) (int, error) {
	topics, err := listAllTopics(ctx, p, sdk.ListTopicsParams{IncludeOrdinary: true})
	if err != nil {
		return 0, mapSDKError(err)
	}
	primaryID := a.primaryTopicID()
	dutyID := a.currentDutyTopicID()
	scanned := 0
	for _, t := range topics {
		if err := ctx.Err(); err != nil {
			return scanned, err
		}
		if !t.Ordinary || t.TopicID == "" || store.SameTopicID(t.TopicID, primaryID) || store.SameTopicID(t.TopicID, dutyID) {
			continue
		}
		scanned++
		cursorName := patrolCursorPrefix + t.TopicID
		var existingID int64
		hasCursor := false
		if cur, ok, cerr := st.GetCursor(ctx, cursorName); cerr == nil && ok {
			hasCursor = true
			if parsed, perr := strconv.ParseInt(strings.TrimSpace(cur.Value), 10, 64); perr == nil && parsed > 0 {
				existingID = parsed
			}
		}
		readRes, rerr := p.ReadTopicMessages(ctx, sdk.ReadTopicMessagesParams{
			TopicID:      t.TopicID,
			Limit:        1,
			IncludeTools: false,
		})
		if rerr != nil {
			continue
		}
		targetID := readRes.NextMessageID
		if targetID < existingID {
			targetID = existingID
		}
		if !hasCursor || targetID > existingID {
			_, _ = st.SetCursor(ctx, cursorName, strconv.FormatInt(targetID, 10), nil)
		}
	}
	if markSeeded {
		_ = st.SetMeta(ctx, patrolBaselineMetaKey, patrolBaselineSeeded)
	}
	return scanned, nil
}

func (a *App) subscribeTriggerEvents(ctx context.Context) {
	p := a.currentPlugin()
	if p == nil || !p.HasCapability(sdk.CapabilityEventsSubscribe) {
		return
	}
	if _, err := p.Call(ctx, sdk.MethodEventsSubscribe, map[string]any{
		"source": sdk.TriggersEventSource,
	}); err != nil {
		a.logf("subscribe %s failed: %v", sdk.TriggersEventSource, err)
	}
}

func (a *App) syncPausedAllFromGateway(ctx context.Context) {
	p := a.currentPlugin()
	if p == nil || !p.HasCapability(sdk.CapabilityTopicsManage) {
		return
	}
	topics, err := listAllTopics(ctx, p, sdk.ListTopicsParams{})
	if err != nil {
		return
	}
	for _, t := range topics {
		if t.PausedAll {
			a.setPausedAll(true)
			break
		}
	}
	if ended := a.restoreDutyTopics(ctx, p, topics); ended != nil {
		a.finishDutyBatch(ctx, *ended)
	}
}

func (a *App) setPausedAll(v bool) {
	a.dutyMu.Lock()
	a.pausedAll = v
	a.dutyMu.Unlock()
}

func (a *App) isPausedAll() bool {
	a.dutyMu.Lock()
	defer a.dutyMu.Unlock()
	return a.pausedAll
}

func (a *App) currentDutyTopicID() string {
	a.dutyMu.Lock()
	defer a.dutyMu.Unlock()
	return a.dutyTopicID
}

func (a *App) currentConfig() config.Config {
	a.mu.RLock()
	defer a.mu.RUnlock()
	return a.cfg
}

func (a *App) resolvedRoles() config.ResolvedRoles {
	a.mu.RLock()
	cfg := a.cfg
	fallback := a.fallbackAgent
	a.mu.RUnlock()
	return cfg.ResolveRoles(fallback)
}

func patrolCronFromMinutes(minutes int) string {
	if minutes <= 1 {
		return "* * * * *"
	}
	if minutes < 60 {
		return fmt.Sprintf("*/%d * * * *", minutes)
	}
	if minutes%60 == 0 && minutes < 1440 {
		return fmt.Sprintf("0 */%d * * *", minutes/60)
	}
	return "0 0 * * *"
}

func (a *App) syncPatrolTrigger(ctx context.Context) {
	p := a.currentPlugin()
	if p == nil || !p.HasCapability(sdk.CapabilityTriggersManage) {
		return
	}
	cfg := a.currentConfig()
	if !cfg.Subscriptions.PatrolEnabled {
		_, _ = p.PauseTrigger(ctx, sdk.MutateTriggerParams{
			OperationID: a.nextOpID("patrol-pause"),
			Key:         PatrolTriggerKey,
		})
		return
	}
	cron := patrolCronFromMinutes(cfg.Runtime.PatrolIntervalMinutes)
	res, err := p.UpsertTrigger(ctx, sdk.UpsertTriggerParams{
		OperationID: a.nextOpID("patrol-upsert"),
		Key:         PatrolTriggerKey,
		Cron:        cron,
		Payload: map[string]any{
			"kind":            "patrol",
			"intervalMinutes": cfg.Runtime.PatrolIntervalMinutes,
		},
	})
	if err != nil {
		a.logf("sync patrol trigger failed: %v", err)
		return
	}
	a.dutyMu.Lock()
	a.patrolTriggerID = res.Trigger.TriggerID
	a.dutyMu.Unlock()
}

func (a *App) syncArchiveSweepTrigger(ctx context.Context) {
	p := a.currentPlugin()
	if p == nil || !p.HasCapability(sdk.CapabilityTriggersManage) {
		return
	}
	st, err := a.requireStore()
	if err != nil {
		return
	}
	hasPending, err := st.HasPendingArchiveWorkSessions(ctx)
	if err == nil && !hasPending {
		hasPending, err = st.HasPendingDutyTopicArchives(ctx)
	}
	if err != nil {
		a.logf("check pending archives failed: %v", err)
		return
	}
	if !hasPending {
		a.dutyMu.Lock()
		wasArmed := a.archiveTriggerArmed
		a.archiveTriggerArmed = false
		a.archiveTriggerCron = ""
		a.dutyMu.Unlock()
		if wasArmed {
			_, _ = p.DeleteTrigger(ctx, sdk.MutateTriggerParams{
				OperationID: a.nextOpID("archive-sweep-clear"),
				Key:         ArchiveSweepTriggerKey,
			})
		}
		return
	}
	cfg := a.currentConfig()
	cron := patrolCronFromMinutes(cfg.Runtime.PatrolIntervalMinutes)
	a.dutyMu.Lock()
	alreadySynced := a.archiveTriggerArmed && a.archiveTriggerCron == cron
	a.dutyMu.Unlock()
	if alreadySynced {
		return
	}
	if _, err := p.UpsertTrigger(ctx, sdk.UpsertTriggerParams{
		OperationID: a.nextOpID("archive-sweep-upsert"),
		Key:         ArchiveSweepTriggerKey,
		Cron:        cron,
		Payload: map[string]any{
			"kind":            "archive_sweep",
			"intervalMinutes": cfg.Runtime.PatrolIntervalMinutes,
		},
	}); err != nil {
		a.logf("sync archive sweep trigger failed: %v", err)
		return
	}
	a.dutyMu.Lock()
	a.archiveTriggerArmed = true
	a.archiveTriggerCron = cron
	a.dutyMu.Unlock()
}

func triggerFiredMs(data sdk.TriggerFiredEventData) int64 {
	for _, raw := range []string{data.FiredAt, data.PlannedAt} {
		if raw == "" {
			continue
		}
		if ts, err := time.Parse(time.RFC3339Nano, raw); err == nil {
			return ts.UnixMilli()
		}
	}
	return 0
}

func (a *App) handleArchiveSweepTriggerFired(ctx context.Context, data sdk.TriggerFiredEventData) {
	a.dutyMu.Lock()
	a.archiveTriggerArmed = true
	a.dutyMu.Unlock()
	a.sweepDueArchives(ctx, triggerFiredMs(data))
}

func (a *App) onDutyControlChanged(ctx context.Context, topicID, action, controlStatus string, pausedAll *bool) {
	shouldDrain, terminated := false, false
	a.dutyMu.Lock()
	if pausedAll != nil {
		a.pausedAll = *pausedAll
	}
	switch action {
	case "pause-all":
		a.pausedAll = true
	case "resume-all":
		a.pausedAll = false
		shouldDrain = true
	}
	if topicID != "" && store.SameTopicID(topicID, a.dutyTopicID) {
		if controlStatus != "" {
			a.dutyControl = controlStatus
		}
		if action == "resume" || action == "handback" {
			shouldDrain = true
		}
		// A terminated topic sends no more turn events: its batch ends here, and the next one gets its own topic.
		terminated = controlStatus == string(sdk.TopicControlStatusTerminated)
	}
	a.dutyMu.Unlock()
	if terminated {
		a.finishDutyBatch(ctx, sdk.TopicTurnRecord{TopicID: topicID, Status: sdk.TopicTurnStatusStopped})
		return
	}
	if shouldDrain {
		_, _ = a.drainDutyQueue(ctx, 0)
	}
}

func (a *App) onDutyTopicInbound(ctx context.Context, ev sdk.PluginEvent) {
	cfg := a.currentConfig()
	if !cfg.Subscriptions.FocusEvents {
		return
	}
	var data struct {
		InboundID string `json:"inboundId"`
		TopicID   string `json:"topicId"`
		Text      string `json:"text"`
		Sender    string `json:"sender"`
		MessageID string `json:"messageId"`
		Ordinary  bool   `json:"ordinary"`
	}
	if json.Unmarshal(ev.Data, &data) != nil || data.TopicID == "" {
		return
	}
	if store.SameTopicID(data.TopicID, a.primaryTopicID()) || a.isDutyTopic(ctx, data.TopicID) {
		return
	}
	st, err := a.requireStore()
	if err != nil {
		return
	}
	w, ok, err := st.GetWatch(ctx, data.TopicID)
	if err != nil || !ok || w.Status != "active" || w.Level != "focus" {
		return
	}
	summary := fmt.Sprintf("Focus topic %s new inbound from %s: %s", data.TopicID, firstNonEmpty(data.Sender, "user"), truncateSummary(data.Text, 160))
	payload, _ := json.Marshal(map[string]any{
		"topicId":   data.TopicID,
		"inboundId": data.InboundID,
		"messageId": data.MessageID,
		"sender":    data.Sender,
	})
	_, _, _ = st.EnqueueDutyEvent(ctx, store.DutyEvent{
		DedupeKey: "focus_inbound:" + data.TopicID + ":" + firstNonEmpty(data.MessageID, data.InboundID),
		Kind:      "focus_inbound",
		TopicID:   data.TopicID,
		Summary:   summary,
		Payload:   payload,
	})
	_, _ = a.drainDutyQueue(ctx, 0)
}

// onDutyTopicTurnEnded returns true if topicID was a duty topic itself (handled completely here).
func (a *App) onDutyTopicTurnEnded(ctx context.Context, turn sdk.TopicTurnRecord) bool {
	if turn.TopicID == "" {
		return false
	}
	if a.isDutyTopic(ctx, turn.TopicID) {
		// A turn in an earlier batch's topic, or after the batch is done, is a person talking there.
		a.finishDutyBatch(ctx, turn)
		return true
	}
	if store.SameTopicID(turn.TopicID, a.primaryTopicID()) {
		a.settleNoticeRelays(ctx, turn)
		return false
	}
	st, err := a.requireStore()
	if err != nil {
		return false
	}
	cfg := a.currentConfig()

	// Execution failures enter the unified duty queue; quota exhaustion is record-and-report ONLY.
	if turn.Status == sdk.TopicTurnStatusFailed && cfg.Subscriptions.ExecutionFailures {
		if isQuotaExhausted(turn.FailureReason, turn.Error) {
			a.handleQuotaExhausted(ctx, st, turn)
			return false
		}
		sig := a.recordTurnRerunSignal(ctx, st, turn)
		summary := fmt.Sprintf("Topic %s turn failed (%s): %s", turn.TopicID, firstNonEmpty(turn.FailureReason, "error"), truncateSummary(turn.Error, 200))
		payloadMap := map[string]any{
			"topicId":       turn.TopicID,
			"turnId":        turn.TurnID,
			"agentId":       turn.AgentID,
			"failureReason": turn.FailureReason,
			"error":         turn.Error,
		}
		if sig.Detected {
			summary = fmt.Sprintf("Topic %s repeated rerun (%s, count=%d): %s", turn.TopicID, sig.Cause, sig.Count, sig.Detail)
			payloadMap["repeatedRerun"] = true
			payloadMap["rerunCount"] = sig.Count
			payloadMap["rerunCause"] = sig.Cause
			payloadMap["suggestion"] = sig.Suggestion
		}
		payload, _ := json.Marshal(payloadMap)
		_, _, _ = st.EnqueueDutyEvent(ctx, store.DutyEvent{
			DedupeKey: "turn_failed:" + turn.TopicID + ":" + turn.TurnID,
			Kind:      "turn_failed",
			TopicID:   turn.TopicID,
			Summary:   summary,
			Payload:   payload,
		})
		_, _ = a.drainDutyQueue(ctx, 0)
		return false
	}

	if turn.Status == sdk.TopicTurnStatusDone {
		if sig := a.recordTurnRerunSignal(ctx, st, turn); sig.Detected {
			summary := fmt.Sprintf("Topic %s repeated rerun (%s, count=%d): %s", turn.TopicID, sig.Cause, sig.Count, sig.Detail)
			payload, _ := json.Marshal(map[string]any{
				"topicId":       turn.TopicID,
				"turnId":        turn.TurnID,
				"agentId":       turn.AgentID,
				"repeatedRerun": true,
				"rerunCount":    sig.Count,
				"rerunCause":    sig.Cause,
				"suggestion":    sig.Suggestion,
			})
			_, _, _ = st.EnqueueDutyEvent(ctx, store.DutyEvent{
				DedupeKey: fmt.Sprintf("repeated_rerun:%s:%s:%d", store.CanonicalConversationKey(turn.TopicID), sig.Cause, sig.Count),
				Kind:      "repeated_rerun",
				TopicID:   turn.TopicID,
				Summary:   summary,
				Payload:   payload,
			})
			_, _ = a.drainDutyQueue(ctx, 0)
		}
	}

	// Focus-followed topics are checked on turn end: final completion reports once and ends the watch,
	// while intermediate progress replies stay active without reporting.
	if w, ok, err := st.GetWatch(ctx, turn.TopicID); err == nil && ok && w.Status == "active" && w.Level == "focus" {
		if p := a.currentPlugin(); p != nil && p.HasCapability(sdk.CapabilityTopicsManage) {
			eval, evalErr := a.evaluateWatch(ctx, st, p, w.TopicID, watchEvalOptions{
				Report:        true,
				FallbackReply: turn.Reply,
			})
			if evalErr == nil && (eval.State == "completed" || eval.State == "in_progress" || eval.State == "running") {
				return false
			}
		}
		if cfg.Subscriptions.FocusEvents {
			summary := fmt.Sprintf("Focus topic %s turn ended (%s): %s", turn.TopicID, turn.Status, truncateSummary(firstNonEmpty(turn.Reply, turn.Error), 180))
			payload, _ := json.Marshal(map[string]any{
				"topicId": turn.TopicID,
				"turnId":  turn.TurnID,
				"agentId": turn.AgentID,
				"status":  turn.Status,
			})
			_, _, _ = st.EnqueueDutyEvent(ctx, store.DutyEvent{
				DedupeKey: "focus_turn:" + turn.TopicID + ":" + turn.TurnID,
				Kind:      "focus_turn",
				TopicID:   turn.TopicID,
				Summary:   summary,
				Payload:   payload,
			})
			_, _ = a.drainDutyQueue(ctx, 0)
		}
	}
	return false
}

func isQuotaExhausted(failureReason, errMsg string) bool {
	r := strings.ToLower(strings.TrimSpace(failureReason))
	if r == "rate_limit" || r == "quota_exhausted" {
		return true
	}
	e := strings.ToLower(strings.TrimSpace(errMsg))
	for _, needle := range []string{
		"rate_limit",
		"rate limit",
		"quota_exhausted",
		"quota exceeded",
		"insufficient_quota",
		"too many requests",
		"http 429",
		"status 429",
	} {
		if strings.Contains(e, needle) {
			return true
		}
	}
	return false
}

func (a *App) handleQuotaExhausted(ctx context.Context, st *store.Store, turn sdk.TopicTurnRecord) {
	nowMs := time.Now().UnixMilli()
	rec, _, _ := st.GetDutyIntervention(ctx, turn.TopicID)
	rec.TargetKey = turn.TopicID
	rec.QuotaExhausted = true
	rec.QuotaError = truncateSummary(firstNonEmpty(turn.Error, turn.FailureReason, "quota exhausted"), 240)
	rec.QuotaAt = nowMs
	_, _ = st.UpsertDutyIntervention(ctx, rec)

	receiptID := "quota:" + turn.TopicID + ":" + firstNonEmpty(turn.TurnID, strconv.FormatInt(nowMs, 10))
	_, _, _ = st.RecordReceipt(ctx, store.Receipt{
		ID:     receiptID,
		Kind:   "quota_exhausted",
		Target: turn.TopicID,
		Status: "reported",
		Detail: fmt.Sprintf("agent=%s reason=%s (kept original topic and agent; no nudge/retry/switch)", turn.AgentID, rec.QuotaError),
	})

	// Record and report only: post merged important alert to primary topic without waking duty or touching the target topic.
	alertKey := "quota_exhausted:" + turn.TopicID
	summary := fmt.Sprintf("Agent %s quota exhausted on topic %s: %s (original topic and agent kept; no auto-retry or switch)", firstNonEmpty(turn.AgentID, "unknown"), turn.TopicID, rec.QuotaError)
	_, _ = a.emitTieredNotification(ctx, st, dutyNotifyRequest{
		Tier:     "important",
		AlertKey: alertKey,
		Summary:  summary,
		TopicID:  turn.TopicID,
		Title:    "Quota Exhausted",
		NowMs:    nowMs,
	})
}

func (a *App) handleTriggerEvent(ctx context.Context, ev sdk.PluginEvent) {
	st, err := a.requireStore()
	if err != nil {
		return
	}
	cfg := a.currentConfig()
	switch ev.Type {
	case sdk.TriggerEventScheduleFailed:
		if !cfg.Subscriptions.ScheduleFailures {
			return
		}
		var data sdk.ScheduleFailedEventData
		if json.Unmarshal(ev.Data, &data) != nil || data.TaskID == "" {
			return
		}
		summary := fmt.Sprintf("Scheduled task %s (%s) failed: %s", firstNonEmpty(data.TaskName, data.TaskID), data.Kind, truncateSummary(data.Error, 200))
		payload, _ := json.Marshal(data)
		_, _, _ = st.EnqueueDutyEvent(ctx, store.DutyEvent{
			DedupeKey: "schedule_failed:" + data.TaskID + ":" + data.PlannedAt,
			Kind:      "schedule_failed",
			TopicID:   data.TopicID,
			Summary:   summary,
			Payload:   payload,
		})
		_, _ = a.drainDutyQueue(ctx, 0)

	case sdk.TriggerEventFired:
		var data sdk.TriggerFiredEventData
		if json.Unmarshal(ev.Data, &data) != nil || data.Key == "" {
			return
		}
		if data.Key == OfflineProxyTriggerKey {
			a.handleOfflineProxyTriggerFired(ctx, data)
			return
		}
		if data.Key == ArchiveSweepTriggerKey {
			a.handleArchiveSweepTriggerFired(ctx, data)
			return
		}
		if data.Key == PatrolTriggerKey {
			a.sweepDueArchives(ctx, triggerFiredMs(data))
			if cfg.Subscriptions.PatrolEnabled {
				a.startPatrol()
			}
			return
		}
		if strings.HasPrefix(data.Key, ReviewTriggerPrefix) {
			a.handleReviewTriggerFired(ctx, st, data)
		}
	}
}

func (a *App) handleReviewTriggerFired(ctx context.Context, st *store.Store, data sdk.TriggerFiredEventData) {
	rec, ok, err := st.GetReviewScheduleByTriggerKey(ctx, data.Key)
	if err != nil || !ok || rec.Status == "cancelled" {
		return
	}
	rec.FireCount++
	if data.OneShot {
		rec.Status = "done"
	}
	_, _ = st.UpsertReviewSchedule(ctx, rec)

	kind := "review_due"
	if rec.Kind == "briefing" {
		kind = "briefing_due"
	}
	summary := fmt.Sprintf("Scheduled %s [%s] due: %s", rec.Kind, rec.ReviewKey, firstNonEmpty(rec.Summary, rec.TopicID, rec.WorkID, "check progress"))
	payload, _ := json.Marshal(map[string]any{
		"reviewKey": rec.ReviewKey,
		"triggerId": data.TriggerID,
		"kind":      rec.Kind,
		"topicId":   rec.TopicID,
		"workId":    rec.WorkID,
		"plannedAt": data.PlannedAt,
		"oneShot":   data.OneShot,
	})
	_, _, _ = st.EnqueueDutyEvent(ctx, store.DutyEvent{
		DedupeKey: kind + ":" + rec.ReviewKey + ":" + data.PlannedAt,
		Kind:      kind,
		TopicID:   rec.TopicID,
		Summary:   summary,
		Payload:   payload,
	})
	_, _ = a.drainDutyQueue(ctx, 0)
}

// finishDutyBatch ends the batch under way in turn's topic, once; it does nothing when that topic has none.
func (a *App) finishDutyBatch(ctx context.Context, turn sdk.TopicTurnRecord) {
	a.dutyMu.Lock()
	if !a.dutyBusy || !store.SameTopicID(turn.TopicID, a.dutyTopicID) {
		a.dutyMu.Unlock()
		return
	}
	batchID := a.dutyActiveBatch
	a.dutyActiveBatch = ""
	a.dutyBusy = false
	a.dutyMu.Unlock()

	if st, err := a.requireStore(); err == nil && batchID != "" {
		_, _ = st.CompleteDutyBatch(ctx, batchID, "done")
		_, _, _ = st.RecordReceipt(ctx, store.Receipt{
			ID:     "duty-batch:" + batchID,
			Kind:   "duty_batch",
			Target: turn.TopicID,
			Status: string(turn.Status),
			Detail: truncateSummary(firstNonEmpty(turn.Reply, turn.Error), 200),
		})
	}
	if st, err := a.requireStore(); err == nil {
		a.concludeDutyTopic(ctx, st, turn)
	}
	// Drain any events that arrived while duty was busy into the next batch.
	_, _ = a.drainDutyQueue(ctx, 0)
}

type patrolResult struct {
	Scanned int      `json:"scanned"`
	Changed int      `json:"changed"`
	Queued  int      `json:"queued"`
	Woke    bool     `json:"woke"`
	Topics  []string `json:"topics,omitempty"`
}

// startPatrol checks the topics apart from the event that asked for it: with thousands of them that takes longer than
// the gateway waits for an event to be handled. One patrol at a time; the next one sees what came in meanwhile.
func (a *App) startPatrol() {
	if !a.patrolRunning.CompareAndSwap(false, true) {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), patrolTimeout)
	go func() {
		select {
		case <-a.stopCh:
			cancel()
		case <-ctx.Done():
		}
	}()
	go func() {
		defer a.patrolRunning.Store(false)
		defer cancel()
		if _, err := a.runIncrementalPatrol(ctx, 0); err != nil {
			a.logf("incremental patrol failed: %v", err)
		}
	}()
}

func (a *App) runIncrementalPatrol(ctx context.Context, nowMs int64) (patrolResult, error) {
	var res patrolResult
	st, err := a.requireStore()
	if err != nil {
		return res, err
	}
	p := a.currentPlugin()
	if p == nil || !p.HasCapability(sdk.CapabilityTopicsManage) {
		return res, nil
	}

	a.patrolMu.Lock()
	if !a.isPatrolBaselineSeeded(ctx, st) {
		scanned, serr := a.seedPatrolBaselineLocked(ctx, st, p, a.currentConfig().Subscriptions.PatrolEnabled)
		a.patrolMu.Unlock()
		res.Scanned = scanned
		return res, serr
	}
	_, _ = a.syncPresenceAndHandover(ctx, nowMs)
	topics, err := listAllTopics(ctx, p, sdk.ListTopicsParams{IncludeOrdinary: true})
	if err != nil {
		a.patrolMu.Unlock()
		return res, mapSDKError(err)
	}
	watches, _ := st.ListWatches(ctx, "active", 200)
	focusSet := make(map[string]bool, len(watches))
	for _, w := range watches {
		if w.Level == "focus" {
			for _, alias := range store.TopicIDAliases(w.TopicID) {
				focusSet[alias] = true
			}
			for _, alias := range store.TopicIDAliases(w.ConversationKey) {
				focusSet[alias] = true
			}
		}
	}
	primaryID := a.primaryTopicID()
	dutyID := a.currentDutyTopicID()

	for _, t := range topics {
		if !t.Ordinary {
			continue
		}
		if t.TopicID == "" || store.SameTopicID(t.TopicID, primaryID) || store.SameTopicID(t.TopicID, dutyID) {
			continue
		}
		if focusSet[t.TopicID] {
			continue
		}
		res.Scanned++
		cursorName := patrolCursorPrefix + t.TopicID
		var sinceID int64
		if cur, ok, cerr := st.GetCursor(ctx, cursorName); cerr == nil && ok {
			if parsed, perr := strconv.ParseInt(strings.TrimSpace(cur.Value), 10, 64); perr == nil && parsed > 0 {
				sinceID = parsed
			}
		}
		readRes, rerr := p.ReadTopicMessages(ctx, sdk.ReadTopicMessagesParams{
			TopicID:        t.TopicID,
			SinceMessageID: sinceID,
			FromStart:      sinceID == 0,
			Limit:          50,
			IncludeTools:   false,
		})
		if rerr != nil {
			continue
		}
		if readRes.NextMessageID > sinceID {
			_, _ = st.SetCursor(ctx, cursorName, strconv.FormatInt(readRes.NextMessageID, 10), nil)
		}
		rerunSig := detectPatrolRepeatedRerun(readRes.Messages, t.ReconnectStalls)
		if len(readRes.Messages) == 0 && !rerunSig.Detected {
			continue
		}
		res.Changed++
		res.Topics = append(res.Topics, t.TopicID)
		var summary string
		dedupeKey := fmt.Sprintf("patrol:%s:%d", t.TopicID, readRes.NextMessageID)
		payloadMap := map[string]any{
			"topicId":       t.TopicID,
			"messageCount":  len(readRes.Messages),
			"nextMessageId": readRes.NextMessageID,
		}
		if rerunSig.Detected {
			summary = fmt.Sprintf("Ordinary topic %s (%s) repeated rerun (%s, count=%d): %s",
				t.TopicID, firstNonEmpty(t.Title, t.AgentID), rerunSig.Cause, rerunSig.Count, rerunSig.Detail)
			payloadMap["repeatedRerun"] = true
			payloadMap["rerunCount"] = rerunSig.Count
			payloadMap["rerunCause"] = rerunSig.Cause
			payloadMap["suggestion"] = rerunSig.Suggestion
			if len(readRes.Messages) == 0 {
				dedupeKey = fmt.Sprintf("patrol:stalls:%s:%d", t.TopicID, rerunSig.Count)
			}
		} else {
			last := readRes.Messages[len(readRes.Messages)-1]
			summary = fmt.Sprintf("Ordinary topic %s (%s) has %d new message(s); latest [%s]: %s",
				t.TopicID, firstNonEmpty(t.Title, t.AgentID), len(readRes.Messages), last.Role, truncateSummary(last.Text, 160))
		}
		payload, _ := json.Marshal(payloadMap)
		_, created, eerr := st.EnqueueDutyEvent(ctx, store.DutyEvent{
			DedupeKey: dedupeKey,
			Kind:      "patrol_delta",
			TopicID:   t.TopicID,
			Summary:   summary,
			Payload:   payload,
		})
		if eerr == nil && created {
			res.Queued++
		}
	}
	a.patrolMu.Unlock()

	if err := ctx.Err(); err != nil {
		return res, err
	}
	// Zero model calls when nothing changed: an empty queue wakes nobody. Events a patrol cut short had queued go now.
	drainRes, derr := a.drainDutyQueue(ctx, nowMs)
	if derr != nil {
		return res, derr
	}
	res.Woke = drainRes.Woke
	return res, nil
}

type drainResult struct {
	Woke        bool   `json:"woke"`
	Reason      string `json:"reason,omitempty"`
	BatchID     string `json:"batchId,omitempty"`
	EventCount  int    `json:"eventCount"`
	DutyTopicID string `json:"dutyTopicId,omitempty"`
}

func (a *App) drainDutyQueue(ctx context.Context, nowMs int64) (drainResult, error) {
	var res drainResult
	st, err := a.requireStore()
	if err != nil {
		return res, err
	}
	p := a.currentPlugin()
	if p == nil || !p.HasCapability(sdk.CapabilityTopicsManage) {
		res.Reason = "topics_manage_unavailable"
		return res, nil
	}
	primaryID := a.primaryTopicID()
	if primaryID == "" {
		a.schedulePrimaryRetry()
		res.Reason = "primary_topic_unavailable"
		return res, nil
	}

	a.dutyMu.Lock()
	if a.pausedAll {
		a.dutyMu.Unlock()
		res.Reason = "paused_all"
		return res, nil
	}
	if dutyHeld(a.dutyControl) {
		a.dutyMu.Unlock()
		res.Reason = "duty_" + a.dutyControl
		return res, nil
	}
	if a.dutyBusy {
		a.dutyMu.Unlock()
		res.Reason = "duty_busy"
		return res, nil
	}
	pendingCount, _, _, cerr := st.CountDutyEvents(ctx)
	if cerr != nil || pendingCount == 0 {
		a.dutyMu.Unlock()
		res.Reason = "queue_empty"
		return res, cerr
	}
	batchID := a.nextOpID("duty-batch")
	claimed, err := st.ClaimPendingDutyEvents(ctx, batchID, 50)
	if err != nil || len(claimed) == 0 {
		a.dutyMu.Unlock()
		res.Reason = "queue_empty"
		return res, err
	}
	a.dutyBusy = true
	a.dutyActiveBatch = batchID
	a.dutyMu.Unlock()

	claimed = a.filterValidDutyEventsBeforeDispatch(ctx, st, claimed)
	if len(claimed) == 0 {
		a.dutyMu.Lock()
		a.dutyBusy = false
		a.dutyActiveBatch = ""
		a.dutyMu.Unlock()
		_, _ = st.CompleteDutyBatch(ctx, batchID, "done")
		res.Reason = "queue_empty"
		return res, nil
	}

	rollback := func(reason string, rerr error) (drainResult, error) {
		if rerr != nil {
			a.logf("duty drain rollback (%s): %v", reason, rerr)
		} else {
			a.logf("duty drain rollback (%s)", reason)
		}
		a.dutyMu.Lock()
		a.dutyBusy = false
		a.dutyActiveBatch = ""
		a.dutyMu.Unlock()
		_, _ = st.CompleteDutyBatch(ctx, batchID, "pending")
		res.Reason = reason
		return res, rerr
	}

	topic, reason, terr := a.prepareDutyTopic(ctx, st, p, primaryID, batchID)
	if topic.TopicID != "" {
		a.dutyMu.Lock()
		a.dutyTopicID = topic.TopicID
		a.dutyMu.Unlock()
	}
	if reason != "" || terr != nil {
		return rollback(firstNonEmpty(reason, "save_duty_failed"), terr)
	}
	dutyTopicID := topic.TopicID
	// Before the send: the turn may end before the send has answered.
	topic.Status = store.DutyTopicActive
	if err := st.SaveDutyTopic(ctx, topic); err != nil {
		return rollback("save_duty_failed", err)
	}

	dutyAgent := a.resolvedRoles().Duty.Agent
	dutyInstrBlock, dutyInstrFP := a.instructionsForTopic(ctx, dutyTopicID, dutyAgent)
	prompt := a.formatDutyBatchPrompt(ctx, st, batchID, claimed)
	if sendRes, serr := p.SendTopicMessage(ctx, sdk.SendTopicMessageParams{
		OperationID: a.nextOpID("duty-send"),
		TopicID:     dutyTopicID,
		Text:        prependInstructions(dutyInstrBlock, prompt),
	}); serr != nil {
		topic.Status = store.DutyTopicOpen
		if err := st.SaveDutyTopic(ctx, topic); err != nil {
			a.logf("save duty topic %s failed: %v", topic.TopicID, err)
		}
		return rollback("send_failed", mapSDKError(serr))
	} else if !sendRes.Deduplicated && dutyInstrFP != "" {
		a.markInstructionsDelivered(ctx, dutyTopicID, firstNonEmpty(sendRes.AgentID, dutyAgent), dutyInstrFP)
	}

	a.dutyMu.Lock()
	a.dutyBatchCount++
	a.dutyMu.Unlock()

	_ = nowMs
	res.Woke = true
	res.BatchID = batchID
	res.EventCount = len(claimed)
	res.DutyTopicID = dutyTopicID
	return res, nil
}

func (a *App) formatDutyBatchPrompt(ctx context.Context, st *store.Store, batchID string, events []store.DutyEvent) string {
	var b strings.Builder
	fmt.Fprintf(&b, "[Super Agent Duty Batch %s]\n", batchID)
	fmt.Fprintf(&b, "Events in this batch (%d):\n", len(events))
	for i, ev := range events {
		fmt.Fprintf(&b, "%d. [%s] %s", i+1, ev.Kind, ev.Summary)
		if ev.TopicID != "" {
			fmt.Fprintf(&b, " (topic: %s)", ev.TopicID)
		}
		if len(ev.Payload) > 0 {
			var srcMeta struct {
				Source      string `json:"source"`
				TargetRef   string `json:"targetRef"`
				ReadCmd     string `json:"readCmd"`
				ActionEntry string `json:"actionEntry"`
			}
			if json.Unmarshal(ev.Payload, &srcMeta) == nil && srcMeta.Source != "" && (srcMeta.ReadCmd != "" || srcMeta.ActionEntry != "") {
				fmt.Fprintf(&b, " [source=%s target=%s read=%q actions=%q]", srcMeta.Source, srcMeta.TargetRef, srcMeta.ReadCmd, srcMeta.ActionEntry)
			}
		}
		b.WriteByte('\n')
	}
	// Reuse existing recovery brief for handover context when a briefing is requested or unfinished work exists.
	hasBriefing := false
	hasPatrolDelta := false
	hasRepeatedRerun := false
	for _, ev := range events {
		if ev.Kind == "briefing_due" || ev.Kind == "review_due" {
			hasBriefing = true
		}
		if ev.Kind == "patrol_delta" {
			hasPatrolDelta = true
		}
		if eventHasRepeatedRerun(ev) {
			hasRepeatedRerun = true
		}
	}
	if hasBriefing {
		brief, _ := a.buildRecoveryBrief(ctx, st)
		if strings.TrimSpace(brief) != "" {
			b.WriteString("\nHandover brief:\n")
			b.WriteString(brief)
			b.WriteByte('\n')
		}
	}
	if hasPatrolDelta {
		if iterGuidance := a.formatIterationPatrolGuidance(ctx, st); iterGuidance != "" {
			b.WriteString(iterGuidance)
		}
	}
	if hasRepeatedRerun {
		b.WriteString("\nRepeated rerun / consecutive empty reply handling:\n")
		b.WriteString("- Inspect the target ordinary topic first to verify the rerun/empty-reply count and cause.\n")
		b.WriteString("- Report once to the primary topic using `duty.notify` with `tier: \"important\"`, `alertKey: \"repeated_rerun:<topicId>\"`, `topicId: \"<topicId>\"`, and `offerStop: true`. Include which topic, how many times it reran/replied empty, the diagnosed cause, and your suggested action.\n")
		b.WriteString("- Default is report-only: NEVER auto-stop an ordinary topic from duty. Only a human in the primary topic or clicking the Stop button on the alert card may authorize `topics.stop`.\n")
	}
	b.WriteString("\nHandle these events by calling super-agent actions via `fleetherd plugin-call super-agent <action> '<json>'` (or the `plugins` tool with `op: \"call\"`, `plugin: \"super-agent\"` when no shell is available; list schemas with `fleetherd plugin-actions super-agent` / `plugins` `op: \"actions\"`):\n")
	b.WriteString("- `duty.notify` (`summary` required; `tier`: `normal` = ledger only [default if omitted], `important` = the main agent tells the user, `urgent` = pushed to the user at once). `summary` and `detail` are read by people: say what happened, why, and what is needed from them in plain words, and keep `alertKey` and `stateFingerprint` in their own fields:\n")
	b.WriteString("  `fleetherd plugin-call super-agent duty.notify '{\"tier\":\"normal\",\"summary\":\"progress recorded\"}'`\n")
	b.WriteString("  `fleetherd plugin-call super-agent duty.notify '{\"tier\":\"important\",\"summary\":\"needs attention in primary topic\"}'`\n")
	b.WriteString("  `fleetherd plugin-call super-agent duty.notify '{\"tier\":\"urgent\",\"summary\":\"needs immediate push alert\"}'`\n")
	b.WriteString("- `duty.intervene` (`targetTopicId` and `text` required; `kind`: `nudge` [default] | `retry`, when guarded action is needed):\n")
	b.WriteString("  `fleetherd plugin-call super-agent duty.intervene '{\"targetTopicId\":\"web:main/topic-id\",\"kind\":\"nudge\",\"text\":\"please share current status\"}'`\n")
	b.WriteString("- `tasks.delegate` (`task` required; delegate to an ordinary topic when another agent should handle it, including the diagnosed cause in `task`):\n")
	b.WriteString("  `fleetherd plugin-call super-agent tasks.delegate '{\"task\":\"investigate and fix diagnosed cause\"}'`")
	return b.String()
}

func (a *App) iterationPatrolScope(ctx context.Context, st *store.Store) (baseDepth string, enabledTargets []string, offTargets []string) {
	globalDefault := a.globalCollabDepth()
	if st == nil {
		return globalDefault, nil, nil
	}
	baseDepth, _, err := st.ResolveCollabDepth(ctx, "iteration", store.WildcardTarget, globalDefault)
	if err != nil || !store.IsValidDepth(baseDepth) {
		baseDepth = globalDefault
	}
	policies, err := st.ListCollabPolicies(ctx, "iteration")
	if err != nil {
		return baseDepth, nil, nil
	}
	for _, pol := range policies {
		if pol.TargetRef == "" || pol.TargetRef == store.WildcardTarget {
			continue
		}
		if pol.Depth == store.DepthOff {
			offTargets = append(offTargets, pol.TargetRef)
		} else if baseDepth == store.DepthOff {
			enabledTargets = append(enabledTargets, fmt.Sprintf("%s=%s", pol.TargetRef, pol.Depth))
		}
	}
	return baseDepth, enabledTargets, offTargets
}

func (a *App) formatIterationPatrolGuidance(ctx context.Context, st *store.Store) string {
	baseDepth, enabledTargets, offTargets := a.iterationPatrolScope(ctx, st)
	if baseDepth == store.DepthOff && len(enabledTargets) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString("\nIteration check (alongside patrol, ")
	if baseDepth == store.DepthOff {
		fmt.Fprintf(&b, "default depth: off; enabled targets: %s):\n", strings.Join(enabledTargets, ", "))
	} else {
		fmt.Fprintf(&b, "effective depth: %s):\n", baseDepth)
	}
	b.WriteString("- Check active iterations using `iterations list` and `iterations view <id>` for tasks that are stuck, failed, or have made no progress for a long time (when no shell is available, call the `plugins` tool with `op: \"call\"`, `plugin: \"iteration\"`, `action: \"manage.view\"`, passing `{}` to list or `{\"iteration\":\"<id>\"}` to view).\n")
	b.WriteString("- A task needs attention only when its `waitReason` is set. `runState` is how its last run ended: `failed` without a `waitReason` means it is queued to run again, so neither report nor retry it.\n")
	b.WriteString("- Ignore tasks the iteration is already handling normally (queued, running, reworking, or waiting on an active prerequisite); do not interfere.\n")
	b.WriteString("- Act according to intervention depth: `observe` reports only; `assist` and `manage` must check `collab.check` (`{\"source\":\"iteration\",\"targetRef\":\"<id>\",\"action\":\"<action>\"}`) before taking allowed actions; skip any iteration with depth `off`")
	if len(offTargets) > 0 {
		fmt.Fprintf(&b, " (currently off: %s)", strings.Join(offTargets, ", "))
	}
	b.WriteString(".\n")
	b.WriteString("- When a task stopped for a reason outside its work, such as the gateway restarting or a lost connection, retry it yourself if `collab.check` allows `manage.retry`: `iterations retry <id> <task>` (or `manage.retry` with `{\"iteration\":\"<id>\",\"task\":\"<task>\"}`), then record the retry with a `normal` `duty.notify` that names the task. Notify the user instead when the work itself failed, or when `receipts.list` shows it was retried before for the same reason.\n")
	b.WriteString("- Avoid duplicate reports across batches: pass a stable `alertKey` (e.g. `iteration:<id>:<taskId>`) and `stateFingerprint` (e.g. `<phase>:<waitReason>`) to `duty.notify` (or check existing `records.get` / `receipts.list`); do not re-report while the state is unchanged, and report again when the state changes.\n")
	b.WriteString("- If the `iteration` plugin is disabled or unavailable, note that it could not be read and continue handling ordinary topics normally.\n")
	return b.String()
}

type dutyNotifyRequest struct {
	Tier             string `json:"tier"`
	AlertKey         string `json:"alertKey"`
	Summary          string `json:"summary"`
	Detail           string `json:"detail"`
	TopicID          string `json:"topicId"`
	Title            string `json:"title"`
	StateFingerprint string `json:"stateFingerprint"`
	OfferStop        bool   `json:"offerStop"`
	NowMs            int64  `json:"nowMs"`

	batchTopicID string // the duty topic it was called from
}

func tierRank(tier string) int {
	switch tier {
	case "urgent":
		return 3
	case "important":
		return 2
	default:
		return 1
	}
}

func (a *App) emitTieredNotification(ctx context.Context, st *store.Store, in dutyNotifyRequest) (map[string]any, error) {
	tier := strings.ToLower(strings.TrimSpace(in.Tier))
	if tier == "" {
		tier = "normal"
	}
	if tier != "normal" && tier != "important" && tier != "urgent" {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, fmt.Sprintf("invalid notification tier: %s", tier), nil)
	}
	summary := cleanNotice(in.Summary)
	in.Detail = cleanNotice(in.Detail)
	if summary == "" {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "summary is required", nil)
	}
	alertKey := strings.TrimSpace(in.AlertKey)
	if alertKey == "" {
		alertKey = tier + ":" + truncateSummary(summary, 64)
	} else if strings.HasPrefix(alertKey, "repeated_rerun:") {
		rawTopic := strings.TrimSpace(strings.TrimPrefix(alertKey, "repeated_rerun:"))
		if rawTopic != "" {
			alertKey = canonicalRepeatedRerunAlertKey(rawTopic)
		}
	} else if in.OfferStop && strings.TrimSpace(in.TopicID) != "" {
		alertKey = canonicalRepeatedRerunAlertKey(in.TopicID)
	}
	nowMs := in.NowMs
	if nowMs <= 0 {
		nowMs = time.Now().UnixMilli()
	}

	// Normal progress is ledger-only: never posts to primary topic or sends push.
	if tier == "normal" {
		receiptID := fmt.Sprintf("note:%s:%d", alertKey, nowMs)
		rcpt, _, _ := st.RecordReceipt(ctx, store.Receipt{
			ID:     receiptID,
			Kind:   "duty_note",
			Target: in.TopicID,
			Status: "recorded",
			Detail: summary,
		})
		state, _ := st.UpsertAlertState(ctx, store.AlertState{
			AlertKey:       alertKey,
			Tier:           "normal",
			Summary:        summary,
			MergedCount:    1,
			LastNotifiedAt: nowMs,
			ReceiptID:      rcpt.ID,
		})
		return map[string]any{
			"tier":       "normal",
			"alertKey":   alertKey,
			"delivered":  false,
			"merged":     false,
			"ledgerOnly": true,
			"state":      state,
			"receipt":    rcpt,
		}, nil
	}

	cfg := a.currentConfig()
	windowMs := int64(cfg.Notifications.AlertMergeWindowMinutes) * 60_000
	stateFP := strings.TrimSpace(in.StateFingerprint)
	existing, hasExisting, _ := st.GetAlertState(ctx, alertKey)
	if stateFP != "" {
		if lastState, ok, err := st.GetLatestReceiptByKindTarget(ctx, "duty_alert_state", alertKey); err == nil && ok {
			if lastState.Status == stateFP && (!hasExisting || tierRank(tier) <= tierRank(existing.Tier)) {
				if !hasExisting {
					existing = store.AlertState{
						AlertKey:       alertKey,
						Tier:           tier,
						Summary:        summary,
						MergedCount:    1,
						LastNotifiedAt: nowMs,
					}
				}
				existing.MergedCount++
				existing.Summary = summary
				updated, _ := st.UpsertAlertState(ctx, existing)
				return map[string]any{
					"tier":             tier,
					"alertKey":         alertKey,
					"delivered":        false,
					"merged":           true,
					"unchanged":        true,
					"stateFingerprint": stateFP,
					"mergeCount":       updated.MergedCount,
					"state":            updated,
				}, nil
			}
		}
	} else if hasExisting {
		if nowMs-existing.LastNotifiedAt < windowMs && tierRank(tier) <= tierRank(existing.Tier) {
			existing.MergedCount++
			existing.Summary = summary
			updated, _ := st.UpsertAlertState(ctx, existing)
			return map[string]any{
				"tier":       tier,
				"alertKey":   alertKey,
				"delivered":  false,
				"merged":     true,
				"mergeCount": updated.MergedCount,
				"state":      updated,
			}, nil
		}
	}

	primaryID := a.primaryTopicID()
	p := a.currentPlugin()
	if p == nil || !p.HasCapability(sdk.CapabilityTopicsManage) {
		receiptID := fmt.Sprintf("alert-undelivered:%s:%d", alertKey, nowMs)
		rcpt, _, _ := st.RecordReceipt(ctx, store.Receipt{
			ID:     receiptID,
			Kind:   "duty_alert_" + tier,
			Target: primaryID,
			Status: "undelivered",
			Detail: summary + " (reason: topics_manage_unavailable)",
		})
		out := map[string]any{
			"tier":      tier,
			"alertKey":  alertKey,
			"delivered": false,
			"queued":    false,
			"merged":    false,
			"reason":    "topics_manage_unavailable",
			"receipt":   rcpt,
		}
		if stateFP != "" {
			out["unchanged"] = false
			out["stateFingerprint"] = stateFP
		}
		return out, nil
	}
	if primaryID == "" {
		if t, ok, _ := st.GetDutyTopic(ctx, in.batchTopicID); ok {
			in.Detail = strings.TrimSpace(in.Detail + "\n" + topicLinkMarkdown(t.Title, t.TopicID))
		}
		_, qerr := st.UpsertPendingNotification(ctx, store.PendingNotification{
			AlertKey:         alertKey,
			Tier:             tier,
			Summary:          summary,
			Detail:           strings.TrimSpace(in.Detail),
			TopicID:          strings.TrimSpace(in.TopicID),
			Title:            strings.TrimSpace(in.Title),
			StateFingerprint: stateFP,
			OperationID:      a.nextOpID("duty-notify"),
			CreatedAt:        nowMs,
		})
		receiptStatus := "pending"
		queued := qerr == nil
		if qerr != nil {
			receiptStatus = "undelivered"
			a.logf("persist pending notification failed: %v", qerr)
		}
		receiptID := fmt.Sprintf("alert-pending:%s:%d", alertKey, nowMs)
		rcpt, _, _ := st.RecordReceipt(ctx, store.Receipt{
			ID:     receiptID,
			Kind:   "duty_alert_" + tier,
			Target: "",
			Status: receiptStatus,
			Detail: summary + " (reason: primary_topic_unavailable)",
		})
		a.schedulePrimaryRetry()
		return map[string]any{
			"tier":      tier,
			"alertKey":  alertKey,
			"delivered": false,
			"queued":    queued,
			"merged":    false,
			"reason":    "primary_topic_unavailable",
			"receipt":   rcpt,
		}, nil
	}

	return a.deliverTieredNotification(ctx, st, p, primaryID, tier, alertKey, summary, in.Detail, in.TopicID, in.Title, stateFP, in.batchTopicID, in.OfferStop, nowMs, a.nextOpID("duty-notify"))
}

func (a *App) deliverTieredNotification(
	ctx context.Context,
	st *store.Store,
	p *sdk.Plugin,
	primaryID, tier, alertKey, summary, detail, sourceTopicID, title, stateFP, batchTopicID string,
	offerStop bool,
	nowMs int64,
	opID string,
) (map[string]any, error) {
	text := strings.TrimSpace(summary + "\n" + detail)
	var batch *store.DutyTopic
	if t, ok, _ := st.GetDutyTopic(ctx, batchTopicID); ok {
		batch = &t
		text += "\n" + topicLinkMarkdown(t.Title, t.TopicID)
	}
	if strings.TrimSpace(opID) == "" {
		opID = a.nextOpID("duty-notify")
	}
	// An urgent notice goes out as it stands, without waiting for the main agent to put it into words.
	urgent := tier == "urgent"
	status, pushStatus := "relayed", ""
	var cardID string
	if (offerStop || strings.HasPrefix(alertKey, "repeated_rerun:")) && strings.TrimSpace(sourceTopicID) != "" && !urgent {
		if cardRes, ok := a.postStopOfferCard(ctx, st, p, primaryID, alertKey, sourceTopicID, title, text, opID); ok {
			cardID = cardRes.Card.CardID
			status = "posted"
		}
	}
	if cardID == "" && (urgent || !a.relayNotice(ctx, st, p, primaryID, text, title, batch, false)) {
		shown := noticeText(text, urgent)
		delRes, derr := p.DeliverTopicMessage(ctx, sdk.DeliverTopicMessageParams{
			OperationID:   opID,
			TopicID:       primaryID,
			LocalizedText: &shown,
			Source:        "super-agent:duty:" + tier,
			SourceTopicID: sourceTopicID,
			NoticeOnly:    true,
			Urgent:        urgent,
			NotifyTitle:   firstNonEmpty(strings.TrimSpace(title), "Super Agent"),
		})
		if derr != nil {
			return nil, mapSDKError(derr)
		}
		pushStatus = delRes.PushStatus
		status = firstNonEmpty(pushStatus, "posted")
		if urgent {
			a.relayNotice(ctx, st, p, primaryID, text, title, batch, true)
		}
	}
	receiptID := fmt.Sprintf("alert:%s:%d", alertKey, nowMs)
	rcpt, _, _ := st.RecordReceipt(ctx, store.Receipt{
		ID:     receiptID,
		Kind:   "duty_alert_" + tier,
		Target: primaryID,
		Status: status,
		Detail: summary,
	})
	if stateFP != "" {
		_, _, _ = st.RecordReceipt(ctx, store.Receipt{
			ID:     fmt.Sprintf("alert-state:%s:%s", alertKey, a.nextOpID("st")),
			Kind:   "duty_alert_state",
			Target: alertKey,
			Status: stateFP,
			Detail: summary,
		})
	}
	state, _ := st.UpsertAlertState(ctx, store.AlertState{
		AlertKey:       alertKey,
		Tier:           tier,
		Summary:        summary,
		MergedCount:    1,
		LastNotifiedAt: nowMs,
		PushStatus:     pushStatus,
		ReceiptID:      rcpt.ID,
	})
	out := map[string]any{
		"tier":       tier,
		"alertKey":   alertKey,
		"delivered":  true,
		"merged":     false,
		"pushStatus": pushStatus,
		"fallback":   tier == "urgent" && pushStatus == "unavailable",
		"state":      state,
		"receipt":    rcpt,
	}
	if cardID != "" {
		out["cardId"] = cardID
	}
	if stateFP != "" {
		out["unchanged"] = false
		out["stateFingerprint"] = stateFP
	}
	return out, nil
}

func (a *App) flushPendingNotifications(ctx context.Context) {
	a.notifyFlushMu.Lock()
	defer a.notifyFlushMu.Unlock()

	primaryID := a.primaryTopicID()
	if primaryID == "" {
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
	items, err := st.ListPendingNotifications(ctx, 100)
	if err != nil || len(items) == 0 {
		return
	}
	cfg := a.currentConfig()
	windowMs := int64(cfg.Notifications.AlertMergeWindowMinutes) * 60_000
	for _, pn := range items {
		nowMs := time.Now().UnixMilli()
		stateFP := strings.TrimSpace(pn.StateFingerprint)
		existing, hasExisting, _ := st.GetAlertState(ctx, pn.AlertKey)
		if stateFP != "" {
			if lastState, ok, err := st.GetLatestReceiptByKindTarget(ctx, "duty_alert_state", pn.AlertKey); err == nil && ok {
				if lastState.Status == stateFP && (!hasExisting || tierRank(pn.Tier) <= tierRank(existing.Tier)) {
					if !hasExisting {
						existing = store.AlertState{
							AlertKey:       pn.AlertKey,
							Tier:           pn.Tier,
							Summary:        pn.Summary,
							MergedCount:    1,
							LastNotifiedAt: nowMs,
						}
					}
					existing.MergedCount++
					existing.Summary = pn.Summary
					_, _ = st.UpsertAlertState(ctx, existing)
					_ = st.DeletePendingNotification(ctx, pn.AlertKey)
					continue
				}
			}
		} else if hasExisting {
			if nowMs-existing.LastNotifiedAt < windowMs && tierRank(pn.Tier) <= tierRank(existing.Tier) {
				existing.MergedCount++
				existing.Summary = pn.Summary
				_, _ = st.UpsertAlertState(ctx, existing)
				_ = st.DeletePendingNotification(ctx, pn.AlertKey)
				continue
			}
		}
			if _, derr := a.deliverTieredNotification(
				ctx, st, p, primaryID,
				pn.Tier, pn.AlertKey, pn.Summary, pn.Detail, pn.TopicID, pn.Title, stateFP, "",
				strings.HasPrefix(pn.AlertKey, "repeated_rerun:"),
				nowMs, pn.OperationID,
			); derr != nil {
			a.logf("flush pending notification %s failed: %v", pn.AlertKey, derr)
			continue
		}
		_ = st.DeletePendingNotification(ctx, pn.AlertKey)
	}
}

// ── Session actions ──

func (a *App) actionDutyStatus(ctx context.Context, _ json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	pending, processing, done, err := st.CountDutyEvents(ctx)
	if err != nil {
		return nil, err
	}
	pendingItems, _ := st.ListDutyEvents(ctx, "pending", 20)
	interventions, _ := st.ListDutyInterventions(ctx, 20)
	alerts, _ := st.ListAlertStates(ctx, 20)
	reviews, _ := st.ListReviewSchedules(ctx, "active")

	a.dutyMu.Lock()
	dutyState := map[string]any{
		"topicId":         a.dutyTopicID,
		"busy":            a.dutyBusy,
		"activeBatch":     a.dutyActiveBatch,
		"batchCount":      a.dutyBatchCount,
		"pausedAll":       a.pausedAll,
		"controlStatus":   firstNonEmpty(a.dutyControl, "active"),
		"patrolTriggerId": a.patrolTriggerID,
	}
	a.dutyMu.Unlock()

	return map[string]any{
		"duty":          dutyState,
		"queue":         map[string]any{"pending": pending, "processing": processing, "done": done, "items": pendingItems},
		"interventions": interventions,
		"alerts":        alerts,
		"reviews":       reviews,
	}, nil
}

func (a *App) actionDutyPatrol(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	var in struct {
		NowMs int64 `json:"nowMs"`
	}
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	return a.runIncrementalPatrol(ctx, in.NowMs)
}

func (a *App) actionDutyDrain(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	var in struct {
		NowMs int64 `json:"nowMs"`
	}
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	return a.drainDutyQueue(ctx, in.NowMs)
}

func (a *App) actionDutyNotify(ctx context.Context, raw json.RawMessage, sctx sdk.SessionActionContext) (any, error) {
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	var in dutyNotifyRequest
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	caller := firstNonEmpty(sctx.Conversation, sctx.Topic)
	batch, fromDuty, _ := st.GetDutyTopic(ctx, caller)
	if fromDuty {
		in.batchTopicID = batch.TopicID
	}
	out, err := a.emitTieredNotification(ctx, st, in)
	if err == nil && fromDuty && (out["delivered"] == true || out["queued"] == true) {
		if nerr := st.AddDutyTopicNotice(ctx, caller, in.Summary); nerr != nil {
			a.logf("count duty notice failed: %v", nerr)
		}
	}
	return out, err
}

func (a *App) actionDutyIntervene(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	var in struct {
		TargetTopicID string `json:"targetTopicId"`
		Kind          string `json:"kind"`
		Text          string `json:"text"`
		WorkID        string `json:"workId"`
		NowMs         int64  `json:"nowMs"`
	}
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	target := strings.TrimSpace(in.TargetTopicID)
	text := strings.TrimSpace(in.Text)
	if target == "" || text == "" {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "targetTopicId and text are required", nil)
	}
	kind := strings.ToLower(strings.TrimSpace(in.Kind))
	if kind == "" {
		kind = "nudge"
	}
	if kind != "nudge" && kind != "retry" {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, fmt.Sprintf("unsupported intervention kind: %s", kind), nil)
	}
	nowMs := in.NowMs
	if nowMs <= 0 {
		nowMs = time.Now().UnixMilli()
	}

	if a.isPausedAll() {
		return map[string]any{"allowed": false, "reason": "paused_all"}, nil
	}
	if ws, ok, werr := st.GetWorkSessionByTopicID(ctx, target); werr == nil && ok {
		if ws.ControlStatus == "paused" || ws.ControlStatus == "taken_over" || ws.ControlStatus == "terminated" || ws.Status == "terminated" {
			return map[string]any{"allowed": false, "reason": "control_blocked", "controlStatus": ws.ControlStatus}, nil
		}
	}

	cfg := a.currentConfig()
	rec, _, _ := st.GetDutyIntervention(ctx, target)
	rec.TargetKey = target
	if rec.QuotaExhausted {
		return map[string]any{
			"allowed": false,
			"reason":  "quota_exhausted",
			"detail":  "quota exhausted on this topic; automated nudge, retry, and agent switching are disabled",
		}, nil
	}
	if kind == "nudge" {
		intervalMs := int64(cfg.Runtime.NudgeIntervalMinutes) * 60_000
		if rec.LastNudgeAt > 0 && nowMs-rec.LastNudgeAt < intervalMs {
			return map[string]any{
				"allowed":     false,
				"reason":      "nudge_interval",
				"remainingMs": intervalMs - (nowMs - rec.LastNudgeAt),
			}, nil
		}
	}
	if kind == "retry" && rec.RetryCount >= cfg.Runtime.MaxAutoRetries {
		return map[string]any{
			"allowed":        false,
			"reason":         "max_auto_retries",
			"retryCount":     rec.RetryCount,
			"maxAutoRetries": cfg.Runtime.MaxAutoRetries,
		}, nil
	}
	fp := kind + ":" + strings.ToLower(text)
	if rec.LastFingerprint == fp && rec.SameFingerprintCount >= 2 {
		return map[string]any{
			"allowed": false,
			"reason":  "anti_loop",
		}, nil
	}

	p := a.currentPlugin()
	if p == nil || !p.HasCapability(sdk.CapabilityTopicsManage) {
		return nil, sdk.NewRPCError(sdk.ErrCodeInternalError, "topics.manage capability is not granted", nil)
	}
	delRes, derr := p.DeliverTopicMessage(ctx, sdk.DeliverTopicMessageParams{
		OperationID: a.nextOpID("duty-" + kind),
		TopicID:     target,
		Text:        text,
		Source:      "super-agent:duty:" + kind,
		WorkID:      strings.TrimSpace(in.WorkID),
	})
	if derr != nil {
		return nil, mapSDKError(derr)
	}

	if kind == "nudge" {
		rec.NudgeCount++
		rec.LastNudgeAt = nowMs
	} else {
		rec.RetryCount++
		rec.LastRetryAt = nowMs
	}
	if rec.LastFingerprint == fp {
		rec.SameFingerprintCount++
	} else {
		rec.LastFingerprint = fp
		rec.SameFingerprintCount = 1
	}
	updated, _ := st.UpsertDutyIntervention(ctx, rec)
	_, _, _ = st.RecordReceipt(ctx, store.Receipt{
		ID:     fmt.Sprintf("intervene:%s:%s:%d", kind, target, nowMs),
		Kind:   "duty_" + kind,
		Target: target,
		Status: delRes.Status,
		Detail: truncateSummary(text, 160),
	})
	return map[string]any{
		"allowed":      true,
		"kind":         kind,
		"delivery":     delRes,
		"intervention": updated,
	}, nil
}

func (a *App) actionDutyBriefing(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	var in struct {
		PostToPrimary bool   `json:"postToPrimary"`
		Title         string `json:"title"`
	}
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	brief, counts := a.buildRecoveryBrief(ctx, st)
	snapshots, _ := st.ListSourceSnapshots(ctx, "")
	posted := false
	if in.PostToPrimary {
		primaryID := a.primaryTopicID()
		p := a.currentPlugin()
		if p != nil && p.HasCapability(sdk.CapabilityTopicsManage) && primaryID != "" {
			if _, derr := p.DeliverTopicMessage(ctx, sdk.DeliverTopicMessageParams{
				OperationID: a.nextOpID("duty-briefing"),
				TopicID:     primaryID,
				Text:        brief,
				Source:      "super-agent:duty:briefing",
				NoticeOnly:  true,
				NotifyTitle: firstNonEmpty(strings.TrimSpace(in.Title), "Super Agent Briefing"),
			}); derr != nil {
				return nil, mapSDKError(derr)
			}
			posted = true
		}
	}
	return map[string]any{
		"brief":     brief,
		"counts":    counts,
		"snapshots": snapshots,
		"posted":    posted,
	}, nil
}

func sanitizeReviewKey(raw string) string {
	raw = strings.TrimSpace(raw)
	var b strings.Builder
	for _, r := range raw {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') ||
			r == '.' || r == '_' || r == ':' || r == '/' || r == '-' {
			b.WriteRune(r)
		} else {
			b.WriteByte('-')
		}
	}
	out := b.String()
	if len(out) > 96 {
		out = out[:96]
	}
	return out
}

func (a *App) actionReviewSchedule(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	var in struct {
		ReviewKey string         `json:"reviewKey"`
		Kind      string         `json:"kind"`
		At        string         `json:"at"`
		Cron      string         `json:"cron"`
		TZ        string         `json:"tz"`
		TopicID   string         `json:"topicId"`
		WorkID    string         `json:"workId"`
		Summary   string         `json:"summary"`
		Payload   map[string]any `json:"payload"`
	}
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	reviewKey := strings.TrimSpace(in.ReviewKey)
	if reviewKey == "" {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "reviewKey is required", nil)
	}
	at := strings.TrimSpace(in.At)
	cron := strings.TrimSpace(in.Cron)
	if (at == "" && cron == "") || (at != "" && cron != "") {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "provide exactly one of at or cron", nil)
	}
	kind := strings.ToLower(strings.TrimSpace(in.Kind))
	if kind == "" {
		kind = "recheck"
	}
	if kind != "recheck" && kind != "briefing" {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, fmt.Sprintf("invalid review kind: %s", kind), nil)
	}

	// Idempotent single creation per reviewKey: if an active review already exists, reuse it without creating a duplicate.
	if existing, ok, gerr := st.GetReviewSchedule(ctx, reviewKey); gerr == nil && ok && existing.Status == "active" {
		return map[string]any{
			"schedule": existing,
			"created":  false,
			"reused":   true,
		}, nil
	}

	p := a.currentPlugin()
	if p == nil || !p.HasCapability(sdk.CapabilityTriggersManage) {
		return nil, sdk.NewRPCError(sdk.ErrCodeInternalError, "triggers.manage capability is not granted", nil)
	}
	triggerKey := ReviewTriggerPrefix + sanitizeReviewKey(reviewKey)
	payload := map[string]any{
		"reviewKey": reviewKey,
		"kind":      kind,
		"topicId":   strings.TrimSpace(in.TopicID),
		"workId":    strings.TrimSpace(in.WorkID),
		"summary":   strings.TrimSpace(in.Summary),
	}
	for k, v := range in.Payload {
		payload[k] = v
	}
	upRes, uerr := p.UpsertTrigger(ctx, sdk.UpsertTriggerParams{
		OperationID: a.nextOpID("review-schedule"),
		Key:         triggerKey,
		At:          at,
		Cron:        cron,
		TZ:          strings.TrimSpace(in.TZ),
		Payload:     payload,
	})
	if uerr != nil {
		return nil, mapSDKError(uerr)
	}
	rec, err := st.UpsertReviewSchedule(ctx, store.ReviewSchedule{
		ReviewKey:    reviewKey,
		TriggerKey:   triggerKey,
		TriggerID:    upRes.Trigger.TriggerID,
		Kind:         kind,
		ScheduleSpec: firstNonEmpty(at, cron),
		TZ:           upRes.Trigger.TZ,
		TopicID:      strings.TrimSpace(in.TopicID),
		WorkID:       strings.TrimSpace(in.WorkID),
		Summary:      strings.TrimSpace(in.Summary),
		Status:       "active",
	})
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"schedule": rec,
		"trigger":  upRes.Trigger,
		"created":  upRes.Created,
		"reused":   false,
	}, nil
}

func (a *App) actionReviewReschedule(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	var in struct {
		ReviewKey string         `json:"reviewKey"`
		At        string         `json:"at"`
		Cron      string         `json:"cron"`
		TZ        string         `json:"tz"`
		Summary   string         `json:"summary"`
		Payload   map[string]any `json:"payload"`
	}
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	reviewKey := strings.TrimSpace(in.ReviewKey)
	if reviewKey == "" {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "reviewKey is required", nil)
	}
	at := strings.TrimSpace(in.At)
	cron := strings.TrimSpace(in.Cron)
	if (at == "" && cron == "") || (at != "" && cron != "") {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "provide exactly one of at or cron", nil)
	}
	existing, ok, err := st.GetReviewSchedule(ctx, reviewKey)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, fmt.Sprintf("review schedule not found: %s", reviewKey), nil)
	}
	p := a.currentPlugin()
	if p == nil || !p.HasCapability(sdk.CapabilityTriggersManage) {
		return nil, sdk.NewRPCError(sdk.ErrCodeInternalError, "triggers.manage capability is not granted", nil)
	}
	summary := firstNonEmpty(strings.TrimSpace(in.Summary), existing.Summary)
	payload := map[string]any{
		"reviewKey": existing.ReviewKey,
		"kind":      existing.Kind,
		"topicId":   existing.TopicID,
		"workId":    existing.WorkID,
		"summary":   summary,
	}
	for k, v := range in.Payload {
		payload[k] = v
	}
	upRes, uerr := p.UpsertTrigger(ctx, sdk.UpsertTriggerParams{
		OperationID: a.nextOpID("review-reschedule"),
		Key:         existing.TriggerKey,
		At:          at,
		Cron:        cron,
		TZ:          firstNonEmpty(strings.TrimSpace(in.TZ), existing.TZ),
		Payload:     payload,
	})
	if uerr != nil {
		return nil, mapSDKError(uerr)
	}
	existing.TriggerID = upRes.Trigger.TriggerID
	existing.ScheduleSpec = firstNonEmpty(at, cron)
	existing.TZ = upRes.Trigger.TZ
	existing.Summary = summary
	existing.Status = "active"
	updated, err := st.UpsertReviewSchedule(ctx, existing)
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"schedule":    updated,
		"trigger":     upRes.Trigger,
		"rescheduled": true,
	}, nil
}

func (a *App) actionReviewCancel(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	var in struct {
		ReviewKey string `json:"reviewKey"`
	}
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	reviewKey := strings.TrimSpace(in.ReviewKey)
	if reviewKey == "" {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "reviewKey is required", nil)
	}
	existing, ok, err := st.GetReviewSchedule(ctx, reviewKey)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, fmt.Sprintf("review schedule not found: %s", reviewKey), nil)
	}
	p := a.currentPlugin()
	if p == nil || !p.HasCapability(sdk.CapabilityTriggersManage) {
		return nil, sdk.NewRPCError(sdk.ErrCodeInternalError, "triggers.manage capability is not granted", nil)
	}
	delRes, derr := p.DeleteTrigger(ctx, sdk.MutateTriggerParams{
		OperationID: a.nextOpID("review-cancel"),
		Key:         existing.TriggerKey,
	})
	if derr != nil {
		return nil, mapSDKError(derr)
	}
	existing.Status = "cancelled"
	updated, err := st.UpsertReviewSchedule(ctx, existing)
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"schedule":  updated,
		"deleted":   delRes.Deleted,
		"cancelled": true,
	}, nil
}

func (a *App) actionReviewList(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	var in struct {
		Status string `json:"status"`
	}
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	items, err := st.ListReviewSchedules(ctx, in.Status)
	if err != nil {
		return nil, err
	}
	return map[string]any{"schedules": items}, nil
}
