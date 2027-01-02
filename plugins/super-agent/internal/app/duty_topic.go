package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/super-agent/internal/store"
)

const (
	// DutyTopicKey is the one topic that all batches shared up to 4.22; the gateway still titles it like the rest.
	DutyTopicKey = "duty"
	// DutyTopicKeyPrefix starts the key of every duty topic, one per batch.
	DutyTopicKeyPrefix = "duty:"
	DutyTopicTitle     = "值班"

	dutyTopicPurpose    = "super-agent automated duty batch"
	dutyNoticeRunes  = 60
)

func isDutyTopicKey(key string) bool {
	return key == DutyTopicKey || strings.HasPrefix(key, DutyTopicKeyPrefix)
}

func dutyBatchTitle(at time.Time) string {
	return DutyTopicTitle + " " + at.Format("15:04")
}

// dutyConclusion says how a finished batch ended.
func dutyConclusion(t store.DutyTopic, status sdk.TopicTurnStatus) string {
	switch {
	case t.Notices > 1:
		return fmt.Sprintf("%d 条通知", t.Notices)
	case t.Notices == 1:
		return sanitizeHandoverInline(t.NoticeSummary, dutyNoticeRunes)
	case status == sdk.TopicTurnStatusFailed:
		return "出错，没做完"
	case status == sdk.TopicTurnStatusStopped:
		return "已停止"
	default:
		return "无新通知"
	}
}

// isDutyTopic says whether topicID is, or was, a duty batch's topic.
func (a *App) isDutyTopic(ctx context.Context, topicID string) bool {
	if strings.TrimSpace(topicID) == "" {
		return false
	}
	if store.SameTopicID(topicID, a.currentDutyTopicID()) {
		return true
	}
	st, err := a.requireStore()
	if err != nil {
		return false
	}
	_, ok, err := st.GetDutyTopic(ctx, topicID)
	return err == nil && ok
}

// prepareDutyTopic gives a batch a topic of its own. A topic whose batch failed, or never got its message, is used again
// with a fresh session, so that an agent that is down leaves one failed topic behind and not one per patrol.
func (a *App) prepareDutyTopic(ctx context.Context, st *store.Store, p *sdk.Plugin, primaryID, batchID string) (store.DutyTopic, string, error) {
	duty := a.resolvedRoles().Duty
	if duty.Agent == "" {
		return store.DutyTopic{}, "no_duty_agent", nil
	}
	title := dutyBatchTitle(time.Now())
	if prev, ok, err := st.LatestDutyTopic(ctx); err == nil && ok && (prev.Status == store.DutyTopicFailed || prev.Status == store.DutyTopicOpen) {
		_, rerr := p.ResetTopicSession(ctx, sdk.ResetTopicSessionParams{
			OperationID: a.nextOpID("duty-reset"),
			TopicID:     prev.TopicID,
			AgentID:     duty.Agent,
			Model:       duty.Model,
			Effort:      duty.Effort,
			Reason:      "duty_batch_retry",
		})
		if rerr == nil {
			a.clearInstructionsDelivered(ctx, prev.TopicID)
			a.retitleDutyTopic(ctx, p, prev, title)
			a.setDutyLine(ctx, p, prev.TopicID, "")
			prev.BatchID, prev.Title, prev.Status = batchID, title, store.DutyTopicOpen
			prev.Notices, prev.NoticeSummary = 0, ""
			return prev, "", st.SaveDutyTopic(ctx, prev)
		}
		a.logf("reuse duty topic %s failed, opening a new one: %v", prev.TopicID, rerr)
	}

	key := DutyTopicKeyPrefix + batchID
	opened, err := p.OpenWorkSession(ctx, sdk.OpenWorkSessionParams{
		OperationID:   a.nextOpID("duty-open"),
		Key:           key,
		AgentID:       duty.Agent,
		ParentTopicID: primaryID,
		Title:         title,
		Model:         duty.Model,
		Effort:        duty.Effort,
		Purpose:       dutyTopicPurpose,
	})
	if err != nil {
		return store.DutyTopic{}, "open_duty_failed", mapSDKError(err)
	}
	t := store.DutyTopic{TopicID: opened.Topic.TopicID, TopicKey: key, BatchID: batchID, Title: title, Status: store.DutyTopicOpen}
	a.dutyMu.Lock()
	a.dutyControl = string(opened.Topic.ControlStatus)
	if opened.Topic.PausedAll {
		a.pausedAll = true
	}
	blocked := a.pausedAll || dutyHeld(a.dutyControl)
	a.dutyMu.Unlock()
	if err := st.SaveDutyTopic(ctx, t); err != nil {
		return t, "save_duty_failed", err
	}
	if blocked {
		return t, "control_blocked", nil
	}
	return t, "", nil
}

// dutyHeld: a person who pauses or takes over the current duty topic holds the batches after it as well.
func dutyHeld(control string) bool {
	return control == string(sdk.TopicControlStatusPaused) || control == string(sdk.TopicControlStatusTakenOver)
}

// retitleDutyTopic renames a duty topic; the gateway leaves a name given by a person alone.
func (a *App) retitleDutyTopic(ctx context.Context, p *sdk.Plugin, t store.DutyTopic, title string) {
	duty := a.resolvedRoles().Duty
	if t.TopicKey == "" || duty.Agent == "" {
		return
	}
	// Opening a key whose topic was deleted would make a new, empty one.
	if _, err := p.GetTopic(ctx, sdk.GetTopicParams{TopicID: t.TopicID}); err != nil {
		return
	}
	if _, err := p.OpenWorkSession(ctx, sdk.OpenWorkSessionParams{
		OperationID: a.nextOpID("duty-title"),
		Key:         t.TopicKey,
		AgentID:     duty.Agent,
		Title:       title,
		Purpose:     dutyTopicPurpose,
	}); err != nil {
		a.logf("retitle duty topic %s failed: %v", t.TopicID, err)
	}
}

// setDutyLine sets the line under a duty topic's title in the list; an empty one takes it away.
func (a *App) setDutyLine(ctx context.Context, p *sdk.Plugin, topicID, line string) {
	params := sdk.SetTopicStatusParams{TopicID: topicID}
	if line != "" {
		lt := sdk.PlainText(line)
		params.Text = &lt
	}
	if _, err := p.SetTopicStatus(ctx, params); err != nil {
		a.logf("set line of duty topic %s failed: %v", topicID, err)
	}
}

// concludeDutyTopic says under the batch's title how it ended; the title takes it over when the topic is put away, where
// a list shows titles only. One that told the user nothing is put away at once, the others after the archive delay; a
// failed one stays, and the next batch takes it over.
func (a *App) concludeDutyTopic(ctx context.Context, st *store.Store, turn sdk.TopicTurnRecord) {
	t, ok, err := st.GetDutyTopic(ctx, turn.TopicID)
	if err != nil || !ok || t.Status != store.DutyTopicActive {
		return
	}
	nowMs := time.Now().UnixMilli()
	conclusion := dutyConclusion(t, turn.Status)
	t.Title += " · " + conclusion
	t.Status, t.ArchiveAfter = store.DutyTopicDone, nowMs
	if t.Notices > 0 {
		t.ArchiveAfter += int64(a.currentConfig().Runtime.ArchiveDelayHours) * int64(time.Hour/time.Millisecond)
	}
	if turn.Status == sdk.TopicTurnStatusFailed {
		t.Status, t.ArchiveAfter = store.DutyTopicFailed, 0
	}
	if err := st.SaveDutyTopic(ctx, t); err != nil {
		a.logf("save duty topic %s failed: %v", t.TopicID, err)
	}
	if p := a.currentPlugin(); p != nil && p.HasCapability(sdk.CapabilityTopicsManage) {
		a.setDutyLine(ctx, p, t.TopicID, conclusion)
	}
	a.sweepDutyTopics(ctx, nowMs)
	a.syncArchiveSweepTrigger(ctx)
}

// sweepDutyTopics puts finished duty topics away. What the gateway refuses now, such as one a person has just opened,
// is tried again at the next sweep.
func (a *App) sweepDutyTopics(ctx context.Context, nowMs int64) {
	st, err := a.requireStore()
	p := a.currentPlugin()
	if err != nil || p == nil || !p.HasCapability(sdk.CapabilityTopicsManage) {
		return
	}
	due, err := st.ListDueDutyTopicArchives(ctx, nowMs)
	if err != nil {
		a.logf("list due duty topics failed: %v", err)
		return
	}
	for _, t := range due {
		_, err := p.SetTopicVisibility(ctx, sdk.SetTopicVisibilityParams{
			OperationID: a.nextOpID("duty-vis"),
			TopicID:     t.TopicID,
			Visibility:  sdk.TopicVisibilityCollapsed,
		})
		if err != nil && !topicGone(err) {
			a.logf("duty topic %s is not put away yet: %v", t.TopicID, err)
			continue
		}
		if err == nil {
			a.retitleDutyTopic(ctx, p, t, t.Title)
			a.setDutyLine(ctx, p, t.TopicID, "")
			_, _ = p.CloseTopic(ctx, sdk.CloseTopicParams{OperationID: a.nextOpID("duty-close"), TopicID: t.TopicID})
		}
		t.ArchivedAt = time.Now().UnixMilli()
		if err := st.SaveDutyTopic(ctx, t); err != nil {
			a.logf("save duty topic %s failed: %v", t.TopicID, err)
		}
	}
}

func topicGone(err error) bool {
	var rpc *sdk.RPCError
	var data struct {
		Reason string `json:"reason"`
	}
	return errors.As(err, &rpc) && json.Unmarshal(rpc.Data, &data) == nil && data.Reason == "not_topic_owner"
}

// restoreDutyTopics learns, after a start, which topics are duty's and whether the last batch is still under way.
// It returns the turn of a batch that ended while the plugin was away.
func (a *App) restoreDutyTopics(ctx context.Context, p *sdk.Plugin, topics []sdk.TopicSummary) *sdk.TopicTurnRecord {
	st, err := a.requireStore()
	if err != nil {
		return nil
	}
	listed := make(map[string]sdk.TopicSummary)
	for _, t := range topics {
		if t.Role != sdk.ManagedTopicRoleWork || !isDutyTopicKey(t.Key) {
			continue
		}
		listed[store.CanonicalConversationKey(t.TopicID)] = t
		if _, known, err := st.GetDutyTopic(ctx, t.TopicID); err != nil || known {
			continue
		}
		rec := store.DutyTopic{
			TopicID: t.TopicID, TopicKey: t.Key, Title: firstNonEmpty(t.Title, DutyTopicTitle), CreatedAt: t.CreatedAt,
			Status: store.DutyTopicDone, ArchiveAfter: time.Now().UnixMilli(),
		}
		if t.Busy {
			rec.Status, rec.ArchiveAfter = store.DutyTopicActive, 0
		}
		if err := st.SaveDutyTopic(ctx, rec); err != nil {
			a.logf("save duty topic %s failed: %v", t.TopicID, err)
		}
	}
	last, ok, err := st.LatestDutyTopic(ctx)
	if err != nil || !ok {
		return nil
	}
	now, exists := listed[last.TopicID]
	active := last.Status == store.DutyTopicActive
	a.dutyMu.Lock()
	a.dutyTopicID = last.TopicID
	a.dutyControl = string(now.ControlStatus)
	a.dutyBusy = active
	if active {
		a.dutyActiveBatch = last.BatchID
	}
	a.dutyMu.Unlock()
	if !active || now.Busy {
		return nil
	}
	ended := sdk.TopicTurnRecord{TopicID: last.TopicID, Status: sdk.TopicTurnStatusStopped}
	if exists {
		got, err := p.GetTopic(ctx, sdk.GetTopicParams{TopicID: last.TopicID})
		if err != nil {
			a.logf("read duty topic %s failed: %v", last.TopicID, err)
		} else if got.LatestTurn != nil {
			if got.LatestTurn.Status == sdk.TopicTurnStatusRunning {
				return nil
			}
			ended = *got.LatestTurn
			ended.TopicID = last.TopicID
		}
	}
	return &ended
}
