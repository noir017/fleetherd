package app

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/super-agent/internal/store"
)

const (
	repeatedRerunThreshold   = 3
	repeatedRerunStallPatrol = 2
	cardActionStopTopic      = "stop-topic"
	cardStopTargetMetaPrefix = "card_stop_target:"
	rerunStreakMetaPrefix    = "rerun_streak:"
)

var (
	reconnectStalledENCountRe = regexp.MustCompile(`(?i)after\s+(\d+)\s+restarts?`)
	reconnectStalledZHCountRe = regexp.MustCompile(`连续\s*(\d+)\s*次重启续接`)
	cardKeySanitizeRe         = regexp.MustCompile(`[^a-zA-Z0-9._:/-]+`)
)

type topicRerunStreak struct {
	FailureStreak    int   `json:"failureStreak"`
	EmptyReplyStreak int   `json:"emptyReplyStreak"`
	UpdatedAt        int64 `json:"updatedAt"`
}

type repeatedRerunSignal struct {
	Detected   bool
	Count      int
	Cause      string
	Detail     string
	Suggestion string
}

type cardStopTarget struct {
	TopicID  string `json:"topicId"`
	AlertKey string `json:"alertKey"`
}

func canonicalRepeatedRerunAlertKey(topicID string) string {
	canon := strings.TrimSpace(store.CanonicalConversationKey(topicID))
	if canon == "" {
		canon = strings.TrimSpace(topicID)
	}
	return "repeated_rerun:" + canon
}

func sanitizeCardKey(raw string) string {
	clean := cardKeySanitizeRe.ReplaceAllString(strings.TrimSpace(raw), "_")
	if len(clean) > 128 {
		clean = clean[:128]
	}
	return clean
}

// isReconnectStalledError detects t93's stalled-reconnect failure message (EN and ZH) and extracts the restart count.
func isReconnectStalledError(errMsg string) (bool, int) {
	trimmed := strings.TrimSpace(errMsg)
	if trimmed == "" {
		return false, 0
	}
	lower := strings.ToLower(trimmed)
	if strings.Contains(lower, "stopped reconnecting") && strings.Contains(lower, "no new progress") {
		if m := reconnectStalledENCountRe.FindStringSubmatch(trimmed); len(m) == 2 {
			if n, err := strconv.Atoi(m[1]); err == nil && n > 0 {
				return true, n
			}
		}
		return true, repeatedRerunThreshold
	}
	if strings.Contains(trimmed, "重启续接") && (strings.Contains(trimmed, "已停止续接") || strings.Contains(trimmed, "无新进展")) {
		if m := reconnectStalledZHCountRe.FindStringSubmatch(trimmed); len(m) == 2 {
			if n, err := strconv.Atoi(m[1]); err == nil && n > 0 {
				return true, n
			}
		}
		return true, repeatedRerunThreshold
	}
	return false, 0
}

func loadRerunStreak(ctx context.Context, st *store.Store, topicID string) topicRerunStreak {
	if st == nil || strings.TrimSpace(topicID) == "" {
		return topicRerunStreak{}
	}
	key := rerunStreakMetaPrefix + store.CanonicalConversationKey(topicID)
	raw, ok, err := st.GetMeta(ctx, key)
	if err != nil || !ok || strings.TrimSpace(raw) == "" {
		return topicRerunStreak{}
	}
	var s topicRerunStreak
	if json.Unmarshal([]byte(raw), &s) != nil {
		return topicRerunStreak{}
	}
	return s
}

func saveRerunStreak(ctx context.Context, st *store.Store, topicID string, s topicRerunStreak) {
	if st == nil || strings.TrimSpace(topicID) == "" {
		return
	}
	s.UpdatedAt = time.Now().UnixMilli()
	b, err := json.Marshal(s)
	if err != nil {
		return
	}
	key := rerunStreakMetaPrefix + store.CanonicalConversationKey(topicID)
	_ = st.SetMeta(ctx, key, string(b))
}

func (a *App) recordTurnRerunSignal(ctx context.Context, st *store.Store, turn sdk.TopicTurnRecord) repeatedRerunSignal {
	streak := loadRerunStreak(ctx, st, turn.TopicID)
	switch turn.Status {
	case sdk.TopicTurnStatusFailed:
		streak.FailureStreak++
		streak.EmptyReplyStreak = 0
		saveRerunStreak(ctx, st, turn.TopicID, streak)
		if stalled, count := isReconnectStalledError(turn.Error); stalled {
			if streak.FailureStreak > count {
				count = streak.FailureStreak
			}
			return repeatedRerunSignal{
				Detected:   true,
				Count:      count,
				Cause:      "reconnect_stalled",
				Detail:     truncateSummary(turn.Error, 200),
				Suggestion: "建议先确认原话题是否仍在循环重启，确认后可点击卡片按钮或在主话题回复停止当前回合（保留会话与上下文）。",
			}
		}
		if streak.FailureStreak >= repeatedRerunThreshold {
			return repeatedRerunSignal{
				Detected:   true,
				Count:      streak.FailureStreak,
				Cause:      "repeated_failure",
				Detail:     truncateSummary(firstNonEmpty(turn.Error, turn.FailureReason, "repeated turn failures"), 200),
				Suggestion: "建议检查原话题失败原因；如需中断当前回合，可点击卡片按钮或在主话题回复停止。",
			}
		}
	case sdk.TopicTurnStatusDone:
		if strings.TrimSpace(turn.Reply) == "" {
			streak.EmptyReplyStreak++
			saveRerunStreak(ctx, st, turn.TopicID, streak)
			if streak.EmptyReplyStreak >= repeatedRerunThreshold {
				return repeatedRerunSignal{
					Detected:   true,
					Count:      streak.EmptyReplyStreak,
					Cause:      "consecutive_empty_replies",
					Detail:     fmt.Sprintf("consecutive %d empty agent replies", streak.EmptyReplyStreak),
					Suggestion: "建议查看原话题会话状态与日志；如仍在空转，可点击卡片按钮或在主话题回复停止当前回合。",
				}
			}
			return repeatedRerunSignal{}
		}
		if streak.FailureStreak > 0 || streak.EmptyReplyStreak > 0 {
			streak.FailureStreak = 0
			streak.EmptyReplyStreak = 0
			saveRerunStreak(ctx, st, turn.TopicID, streak)
		}
	}
	return repeatedRerunSignal{}
}

func detectPatrolRepeatedRerun(msgs []sdk.TopicMessageItem, reconnectStalls int) repeatedRerunSignal {
	if reconnectStalls >= repeatedRerunStallPatrol {
		return repeatedRerunSignal{
			Detected:   true,
			Count:      reconnectStalls,
			Cause:      "reconnect_stalled",
			Detail:     fmt.Sprintf("gateway recorded %d stalled reconnect(s) with no new progress", reconnectStalls),
			Suggestion: "建议查看原话题是否卡在重启续接循环；确认后可点击卡片按钮或在主话题回复停止当前回合。",
		}
	}
	emptyStreak := 0
	maxEmptyStreak := 0
	failStreak := 0
	maxFailStreak := 0
	reconnectHits := 0
	var lastErr string
	for _, m := range msgs {
		if stalled, count := isReconnectStalledError(m.Text); stalled {
			return repeatedRerunSignal{
				Detected:   true,
				Count:      count,
				Cause:      "reconnect_stalled",
				Detail:     truncateSummary(m.Text, 200),
				Suggestion: "建议查看原话题是否卡在重启续接循环；确认后可点击卡片按钮或在主话题回复停止当前回合。",
			}
		}
		lower := strings.ToLower(m.Text)
		if strings.Contains(m.Text, "重启续接") || strings.Contains(lower, "reconnecting to this turn") {
			reconnectHits++
		}
		if m.Role == "assistant" {
			if strings.TrimSpace(m.Text) == "" {
				emptyStreak++
				if emptyStreak > maxEmptyStreak {
					maxEmptyStreak = emptyStreak
				}
			} else {
				emptyStreak = 0
			}
		}
		if strings.EqualFold(m.Outcome, "failed") {
			failStreak++
			lastErr = truncateSummary(m.Text, 160)
			if failStreak > maxFailStreak {
				maxFailStreak = failStreak
			}
		} else if m.Role == "assistant" && strings.TrimSpace(m.Text) != "" {
			failStreak = 0
		}
	}
	if reconnectHits >= repeatedRerunThreshold {
		return repeatedRerunSignal{
			Detected:   true,
			Count:      reconnectHits,
			Cause:      "reconnect_stalled",
			Detail:     fmt.Sprintf("observed %d reconnect/restart messages in recent history", reconnectHits),
			Suggestion: "建议查看原话题是否反复重跑；确认后可点击卡片按钮或在主话题回复停止当前回合。",
		}
	}
	if maxEmptyStreak >= repeatedRerunThreshold {
		return repeatedRerunSignal{
			Detected:   true,
			Count:      maxEmptyStreak,
			Cause:      "consecutive_empty_replies",
			Detail:     fmt.Sprintf("observed %d consecutive empty assistant replies", maxEmptyStreak),
			Suggestion: "建议查看原话题状态；如仍在空转，可点击卡片按钮或在主话题回复停止当前回合。",
		}
	}
	if maxFailStreak >= repeatedRerunThreshold {
		return repeatedRerunSignal{
			Detected:   true,
			Count:      maxFailStreak,
			Cause:      "repeated_failure",
			Detail:     firstNonEmpty(lastErr, fmt.Sprintf("observed %d consecutive failed turns", maxFailStreak)),
			Suggestion: "建议排查原话题连续失败原因；如需中断当前回合，可点击卡片按钮或在主话题回复停止。",
		}
	}
	return repeatedRerunSignal{}
}

func eventHasRepeatedRerun(ev store.DutyEvent) bool {
	if ev.Kind == "repeated_rerun" {
		return true
	}
	if len(ev.Payload) == 0 {
		return false
	}
	var meta struct {
		RepeatedRerun bool `json:"repeatedRerun"`
	}
	return json.Unmarshal(ev.Payload, &meta) == nil && meta.RepeatedRerun
}

func (a *App) postStopOfferCard(
	ctx context.Context,
	st *store.Store,
	p *sdk.Plugin,
	primaryID, alertKey, sourceTopicID, title, body, opID string,
) (sdk.PostCardResult, bool) {
	if p == nil || !p.HasCapability(sdk.CapabilityUiCards) || strings.TrimSpace(sourceTopicID) == "" {
		return sdk.PostCardResult{}, false
	}
	closeOnAction := true
	actions := []sdk.CardAction(nil)
	if p.HasCapability(sdk.CapabilityTopicsStop) {
		actions = []sdk.CardAction{
			{
				ID:    cardActionStopTopic,
				Label: "停止当前回合",
				Style: sdk.CardActionDanger,
			},
		}
	}
	res, err := p.PostCard(ctx, sdk.PostCardParams{
		OperationID: opID,
		TopicID:     primaryID,
		CardKey:     sanitizeCardKey(alertKey),
		Title:       firstNonEmpty(strings.TrimSpace(title), "反复重跑提醒"),
		Tone:        sdk.CardToneWarning,
		Badge:       "Important",
		Body:        body,
		Rows: []sdk.CardRow{
			{Label: "话题", Value: sourceTopicID},
			{Label: "说明", Value: "默认仅汇报不自动停止；确认需要中断时可点击按钮或在主话题回复停止当前回合（保留会话与上下文）。"},
		},
		Actions:       actions,
		CloseOnAction: &closeOnAction,
	})
	if err != nil {
		a.logf("post stop-offer card failed (falling back to notice): %v", err)
		return sdk.PostCardResult{}, false
	}
	if st != nil && res.Card.CardID != "" {
		if b, merr := json.Marshal(cardStopTarget{TopicID: sourceTopicID, AlertKey: alertKey}); merr == nil {
			_ = st.SetMeta(ctx, cardStopTargetMetaPrefix+res.Card.CardID, string(b))
		}
	}
	return res, true
}

func (a *App) handleCardEvent(ctx context.Context, ev sdk.PluginEvent) {
	if ev.Type != sdk.CardEventAction {
		return
	}
	var data sdk.CardActionEventData
	if err := json.Unmarshal(ev.Data, &data); err != nil {
		return
	}
	if data.ActionID != cardActionStopTopic {
		return
	}
	st, err := a.requireStore()
	if err != nil {
		return
	}
	p := a.currentPlugin()
	if p == nil {
		return
	}
	rawTarget, ok, err := st.GetMeta(ctx, cardStopTargetMetaPrefix+data.CardID)
	if err != nil || !ok || strings.TrimSpace(rawTarget) == "" {
		return
	}
	var target cardStopTarget
	if err := json.Unmarshal([]byte(rawTarget), &target); err != nil || strings.TrimSpace(target.TopicID) == "" {
		return
	}
	requestedBy := fmt.Sprintf("card:%s:%s", firstNonEmpty(data.Actor.Platform, "unknown"), firstNonEmpty(data.Actor.UserID, "unknown"))
	res, stopErr := a.executeStopOrdinaryTopic(ctx, st, p, stopOrdinaryTopicInput{
		TopicID:         target.TopicID,
		Reason:          "human clicked stop button on alert card",
		CardActionToken: data.ActionToken,
		RequestedBy:     requestedBy,
	})
	if !p.HasCapability(sdk.CapabilityUiCards) {
		return
	}
	statusText := "已停止当前回合，会话与上下文已保留。"
	if stopErr != nil {
		statusText = "停止失败：" + stopErr.Error()
	} else if !res.Stopped {
		statusText = "当前没有运行中的回合，无需停止。"
	}
	_, _ = p.UpdateCard(ctx, sdk.UpdateCardParams{
		OperationID: a.nextOpID("card-stop-status"),
		CardID:      data.CardID,
		StatusText:  statusText,
	})
}

type stopOrdinaryTopicInput struct {
	TopicID          string
	Reason           string
	SessionCallToken string
	CardActionToken  string
	RequestedBy      string
}

type stopOrdinaryTopicOutcome struct {
	Result  sdk.StopTopicResult
	Stopped bool
	Receipt store.Receipt
}

func (a *App) executeStopOrdinaryTopic(
	ctx context.Context,
	st *store.Store,
	p *sdk.Plugin,
	in stopOrdinaryTopicInput,
) (stopOrdinaryTopicOutcome, error) {
	if p == nil || !p.HasCapability(sdk.CapabilityTopicsStop) {
		return stopOrdinaryTopicOutcome{}, sdk.NewRPCError(sdk.ErrCodeCapabilityUnavailable, "topics.stop capability is not granted", nil)
	}
	topicID := strings.TrimSpace(in.TopicID)
	if topicID == "" {
		return stopOrdinaryTopicOutcome{}, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "topicId is required", nil)
	}
	reason := strings.TrimSpace(in.Reason)
	if reason == "" {
		reason = "requested by human"
	}
	requestedBy := firstNonEmpty(strings.TrimSpace(in.RequestedBy), "human")
	res, err := p.StopTopic(ctx, sdk.StopTopicParams{
		OperationID:      a.nextOpID("topic-stop"),
		TopicID:          topicID,
		Reason:           reason,
		SessionCallToken: strings.TrimSpace(in.SessionCallToken),
		CardActionToken:  strings.TrimSpace(in.CardActionToken),
	})
	if err != nil {
		return stopOrdinaryTopicOutcome{}, mapSDKError(err)
	}
	var rcpt store.Receipt
	if st != nil {
		rcpt, _, _ = st.RecordReceipt(ctx, store.Receipt{
			ID:     fmt.Sprintf("topic-stop:%s:%s", store.CanonicalConversationKey(res.TopicID), a.nextOpID("stop")),
			Kind:   "topic_stop",
			Target: res.TopicID,
			Status: res.Status,
			Detail: fmt.Sprintf("requestedBy=%s actor=%s outcome=%s reason=%s", requestedBy, res.Actor, res.Outcome, truncateSummary(reason, 200)),
		})
	}
	return stopOrdinaryTopicOutcome{
		Result:  res,
		Stopped: res.Stopped,
		Receipt: rcpt,
	}, nil
}

func (a *App) actionTopicsStop(ctx context.Context, raw json.RawMessage, callCtx sdk.SessionActionContext) (any, error) {
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	p := a.currentPlugin()
	if p == nil {
		return nil, sdk.NewRPCError(sdk.ErrCodeInternalError, "plugin not initialized", nil)
	}
	var in struct {
		TopicID string `json:"topicId"`
		Reason  string `json:"reason"`
	}
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	requestedBy := "session:" + firstNonEmpty(strings.TrimSpace(callCtx.Conversation), "unknown")
	out, err := a.executeStopOrdinaryTopic(ctx, st, p, stopOrdinaryTopicInput{
		TopicID:          in.TopicID,
		Reason:           in.Reason,
		SessionCallToken: callCtx.CallToken,
		RequestedBy:      requestedBy,
	})
	if err != nil {
		return nil, err
	}
	msg := "当前没有运行中的回合，无需停止。"
	if out.Stopped {
		msg = "已停止该话题当前回合，会话与上下文已保留。"
	}
	return map[string]any{
		"ok":                   true,
		"topicId":              out.Result.TopicID,
		"conversationKey":      out.Result.ConversationKey,
		"status":               out.Result.Status,
		"stopped":              out.Stopped,
		"outcome":              out.Result.Outcome,
		"actor":                out.Result.Actor,
		"stoppedAt":            out.Result.StoppedAt,
		"subAgentsStopped":     out.Result.SubAgentsStopped,
		"sideQuestionsStopped": out.Result.SideQuestionsStopped,
		"message":              msg,
		"receipt":              out.Receipt,
	}, nil
}
