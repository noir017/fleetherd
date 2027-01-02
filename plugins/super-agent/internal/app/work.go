package app

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/super-agent/internal/store"
)

func (a *App) nextOpID(prefix string) string {
	seq := a.ensureSeq.Add(1)
	if a.bootID != "" {
		return fmt.Sprintf("sa-%s-%s-%d", prefix, a.bootID, seq)
	}
	return fmt.Sprintf("sa-%s-%d-%d", prefix, time.Now().UnixNano(), seq)
}

func rpcErrData(code int, msg string, data any) error {
	var raw json.RawMessage
	if data != nil {
		if b, err := json.Marshal(data); err == nil {
			raw = b
		}
	}
	return sdk.NewRPCError(code, msg, raw)
}

func (a *App) subscribeTopicEvents(ctx context.Context) {
	p := a.currentPlugin()
	if p == nil || !p.HasCapability(sdk.CapabilityEventsSubscribe) {
		return
	}
	if _, err := p.Call(ctx, sdk.MethodEventsSubscribe, map[string]any{
		"source": sdk.EventSourceGatewayTopics,
	}); err != nil {
		a.logf("subscribe %s failed: %v", sdk.EventSourceGatewayTopics, err)
	}
	if p.HasCapability(sdk.CapabilityUiCards) {
		if _, err := p.Call(ctx, sdk.MethodEventsSubscribe, map[string]any{
			"source": sdk.CardsEventSource,
		}); err != nil {
			a.logf("subscribe %s failed: %v", sdk.CardsEventSource, err)
		}
	}
}

func (a *App) handleEventsDeliver(ctx context.Context, raw json.RawMessage) (any, error) {
	var payload struct {
		Events []sdk.PluginEvent `json:"events"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return map[string]any{"ack": true}, nil
	}
	for _, ev := range payload.Events {
		switch ev.Source {
		case sdk.EventSourceGatewayTopics:
			a.handleTopicEvent(ctx, ev)
		case sdk.TriggersEventSource:
			a.handleTriggerEvent(ctx, ev)
		case sdk.CardsEventSource:
			a.handleCardEvent(ctx, ev)
		}
	}
	return map[string]any{"ack": true}, nil
}

func (a *App) handleTopicEvent(ctx context.Context, ev sdk.PluginEvent) {
	st, err := a.requireStore()
	if err != nil {
		return
	}
	switch ev.Type {
	case sdk.EventTopicControlChanged:
		var data struct {
			TopicID       string `json:"topicId"`
			Action        string `json:"action"`
			Actor         string `json:"actor"`
			ControlStatus string `json:"controlStatus"`
			PausedBy      string `json:"pausedBy"`
			PausedAll     *bool  `json:"pausedAll,omitempty"`
		}
		if json.Unmarshal(ev.Data, &data) != nil || data.TopicID == "" {
			return
		}
		a.onDutyControlChanged(ctx, data.TopicID, data.Action, data.ControlStatus, data.PausedAll)
		ws, found, err := st.GetWorkSessionByTopicID(ctx, data.TopicID)
		if err != nil || !found {
			return
		}
		prevControl := ws.ControlStatus
		if data.ControlStatus != "" {
			ws.ControlStatus = data.ControlStatus
		}
		ws.PausedBy = data.PausedBy
		if data.ControlStatus == "terminated" || data.Action == "terminate" {
			ws.Status = "terminated"
			ws.ControlStatus = "terminated"
			ws.TerminatedAt = time.Now().UnixMilli()
		}
		if _, err := st.UpsertWorkSession(ctx, ws); err == nil {
			a.syncWorkRecord(ctx, ws)
			a.refreshPrimaryStatus(ctx)
			a.syncArchiveSweepTrigger(ctx)
			if data.Action == "handback" || (prevControl == "taken_over" && ws.ControlStatus == "active") {
				a.recheckWorkProgress(ctx, st, ws)
			}
		}

	case sdk.EventTopicVisibilityChanged:
		var data struct {
			TopicID    string `json:"topicId"`
			Visibility string `json:"visibility"`
			Actor      string `json:"actor"`
		}
		if json.Unmarshal(ev.Data, &data) != nil || data.TopicID == "" {
			return
		}
		ws, found, err := st.GetWorkSessionByTopicID(ctx, data.TopicID)
		if err != nil || !found || ws.Status == "terminated" {
			return
		}
		if data.Visibility != "" {
			ws.Visibility = data.Visibility
		}
		if data.Visibility == "collapsed" && (ws.Status == "completed" || ws.Status == "failed") {
			ws.Outcome = ws.Status
			ws.Status = "archived"
			ws.ArchivedAt = time.Now().UnixMilli()
		} else if data.Visibility == "visible" && ws.Status == "archived" {
			if ws.Outcome == "failed" {
				ws.Status = "failed"
			} else {
				ws.Status = "completed"
			}
		}
		if _, err := st.UpsertWorkSession(ctx, ws); err == nil {
			a.syncWorkRecord(ctx, ws)
			a.refreshPrimaryStatus(ctx)
			a.syncArchiveSweepTrigger(ctx)
		}

	case sdk.EventTopicClosed:
		var data struct {
			TopicID string `json:"topicId"`
		}
		if json.Unmarshal(ev.Data, &data) != nil || data.TopicID == "" {
			return
		}
		ws, found, err := st.GetWorkSessionByTopicID(ctx, data.TopicID)
		if err != nil || !found {
			return
		}
		ws.ClosedAt = time.Now().UnixMilli()
		_, _ = st.UpsertWorkSession(ctx, ws)

	case sdk.EventTopicInbound:
		if a.handlePrimaryTopicInbound(ctx, ev) {
			return
		}
		a.onDutyTopicInbound(ctx, ev)

	case sdk.EventTopicSessionReset:
		var data struct {
			TopicID string `json:"topicId"`
		}
		if json.Unmarshal(ev.Data, &data) == nil && data.TopicID != "" {
			a.clearInstructionsDelivered(ctx, data.TopicID)
		}

	case sdk.EventHumanActivity:
		a.onHumanActivity(ctx, ev)

	case sdk.EventTopicPermissionWaiting:
		a.onTopicPermissionWaiting(ctx, ev)

	case sdk.EventTopicPermissionResolved:
		a.onTopicPermissionResolved(ctx, ev)

	case sdk.EventTopicTurnEnded:
		var turn sdk.TopicTurnRecord
		if json.Unmarshal(ev.Data, &turn) != nil || turn.TopicID == "" {
			return
		}
		if a.onDutyTopicTurnEnded(ctx, turn) {
			return
		}
		ws, found, err := st.GetWorkSessionByTopicID(ctx, turn.TopicID)
		if err != nil {
			return
		}
		if !found {
			a.stashEarlyTurnEnd(turn)
			return
		}
		a.applyTurnEnded(ctx, st, ws, turn)
	}
}

func (a *App) stashEarlyTurnEnd(turn sdk.TopicTurnRecord) {
a.mu.Lock()
defer a.mu.Unlock()
if a.earlyTurnEnds == nil {
	a.earlyTurnEnds = make(map[string]sdk.TopicTurnRecord)
}
if len(a.earlyTurnEnds) >= 64 {
	for k := range a.earlyTurnEnds {
		delete(a.earlyTurnEnds, k)
		break
	}
}
a.earlyTurnEnds[store.CanonicalConversationKey(turn.TopicID)] = turn
}

func (a *App) consumeEarlyTurnEnd(topicID string) (sdk.TopicTurnRecord, bool) {
a.mu.Lock()
defer a.mu.Unlock()
if a.earlyTurnEnds == nil {
	return sdk.TopicTurnRecord{}, false
}
key := store.CanonicalConversationKey(topicID)
turn, ok := a.earlyTurnEnds[key]
if ok {
	delete(a.earlyTurnEnds, key)
}
return turn, ok
}

func (a *App) applyTurnEnded(ctx context.Context, st *store.Store, ws store.WorkSession, turn sdk.TopicTurnRecord) {
if ws.Status == "terminated" || ws.ControlStatus == "terminated" || ws.ControlStatus == "taken_over" {
	return
}
if turn.TurnID != "" {
	ws.LastTurnID = turn.TurnID
}
if turn.Reply != "" {
	ws.ResultSummary = truncateSummary(turn.Reply, 300)
} else if turn.Error != "" {
	ws.ResultSummary = truncateSummary(turn.Error, 300)
}
hasBg := turn.BackgroundTasks != nil && *turn.BackgroundTasks > 0
if ws.Status == "running" && ws.ControlStatus == "active" && !hasBg {
	switch turn.Status {
	case sdk.TopicTurnStatusDone:
		_, _ = a.finishWorkSession(ctx, ws, "completed", ws.ResultSummary, true, turn.EndedAt)
		return
	case sdk.TopicTurnStatusFailed:
		ws.Status = "failed"
		ws.CompletedAt = time.Now().UnixMilli()
		if saved, err := st.UpsertWorkSession(ctx, ws); err == nil {
			a.syncWorkRecord(ctx, saved)
			a.refreshPrimaryStatus(ctx)
			a.reportWorkOutcomeToPrimary(ctx, saved, "failed")
		}
		return
	}
}
if saved, err := st.UpsertWorkSession(ctx, ws); err == nil {
	a.syncWorkRecord(ctx, saved)
	a.refreshPrimaryStatus(ctx)
}
}

func (a *App) reportWorkOutcomeToPrimary(ctx context.Context, ws store.WorkSession, status string) bool {
p := a.currentPlugin()
a.mu.RLock()
primary := a.primaryTopic
a.mu.RUnlock()
if p == nil || primary == nil || primary.TopicID == "" {
	return false
}
msg := fmt.Sprintf("Background work %q (%s) %s. Topic: %s", firstNonEmpty(ws.Title, ws.WorkKey), ws.WorkKey, status, ws.TopicID)
if ws.ResultSummary != "" {
	msg += "\n" + ws.ResultSummary
}
_, err := p.DeliverTopicMessage(ctx, sdk.DeliverTopicMessageParams{
	OperationID:   a.nextOpID("work-report"),
	TopicID:       primary.TopicID,
	Text:          msg + "\n\n" + tellRule,
	Display:       doneLine(firstNonEmpty(ws.Title, ws.WorkKey), ws.TopicID, status != "failed"),
	Source:        "super-agent:work",
	SourceTopicID: ws.TopicID,
	WorkID:        ws.WorkKey,
})
return err == nil
}

func (a *App) recheckWorkProgress(ctx context.Context, st *store.Store, ws store.WorkSession) {
p := a.currentPlugin()
if p == nil || !p.HasCapability(sdk.CapabilityTopicsManage) || ws.TopicID == "" {
	return
}
res, err := p.ReadTopicMessages(ctx, sdk.ReadTopicMessagesParams{
	TopicID: ws.TopicID,
	Limit:   5,
})
if err != nil {
	return
}
changed := false
if res.LatestTurn != nil {
	if res.LatestTurn.Detail != "" {
		summary := truncateSummary(res.LatestTurn.Detail, 300)
		if summary != ws.ResultSummary {
			ws.ResultSummary = summary
			changed = true
		}
	}
}
if len(res.Messages) > 0 {
	last := res.Messages[len(res.Messages)-1]
	if strings.TrimSpace(last.Text) != "" {
		summary := truncateSummary(last.Text, 300)
		if summary != ws.ResultSummary {
			ws.ResultSummary = summary
			changed = true
		}
	}
}
if changed {
	if saved, err := st.UpsertWorkSession(ctx, ws); err == nil {
		a.syncWorkRecord(ctx, saved)
		a.refreshPrimaryStatus(ctx)
	}
}
}

func (a *App) syncWorkRecord(ctx context.Context, ws store.WorkSession) {
	st, err := a.requireStore()
	if err != nil {
		return
	}
	metaBytes, _ := json.Marshal(map[string]any{
		"workKey":       ws.WorkKey,
		"controlStatus": ws.ControlStatus,
		"visibility":    ws.Visibility,
		"agentId":       ws.AgentID,
		"lastTurnId":    ws.LastTurnID,
	})
	_, _ = st.UpsertWorkRecord(ctx, store.WorkRecord{
		ID:      "work:" + ws.WorkKey,
		Title:   firstNonEmpty(ws.Title, ws.WorkKey),
		Status:  ws.Status,
		Summary: ws.ResultSummary,
		TopicID: ws.TopicID,
		Role:    "work",
		Meta:    metaBytes,
	})
}

func (a *App) refreshPrimaryStatus(ctx context.Context) {
	p := a.currentPlugin()
	st, err := a.requireStore()
	if p == nil || err != nil || !p.HasCapability(sdk.CapabilityTopicsManage) {
		return
	}
	a.mu.RLock()
	primary := a.primaryTopic
	a.mu.RUnlock()
	if primary == nil || primary.TopicID == "" {
		return
	}
	sessions, err := st.ListWorkSessions(ctx, "", 100)
	if err != nil {
		return
	}
	running, paused, takenOver := 0, 0, 0
	for _, ws := range sessions {
		if ws.Status == "terminated" || ws.Status == "archived" {
			continue
		}
		switch ws.ControlStatus {
		case "taken_over":
			takenOver++
		case "paused":
			paused++
		default:
			if ws.Status == "running" {
				running++
			}
		}
	}
	var statusText *sdk.LocalizedText
	var en, zh []string
	for _, c := range []struct {
		n      int
		en, zh string
	}{{running, "%d at work", "%d 件在做"}, {takenOver, "%d taken over", "%d 件由你接管"}, {paused, "%d paused", "%d 件暂停"}} {
		if c.n > 0 {
			en, zh = append(en, fmt.Sprintf(c.en, c.n)), append(zh, fmt.Sprintf(c.zh, c.n))
		}
	}
	if len(en) > 0 {
		lt := sdk.Localized(strings.Join(en, " · "), map[string]string{"zh-CN": strings.Join(zh, " · ")})
		statusText = &lt
	}
	_, _ = p.SetTopicStatus(ctx, sdk.SetTopicStatusParams{
		TopicID: primary.TopicID,
		Text:    statusText,
	})
}

func (a *App) resolveWorkSession(ctx context.Context, workKey, topicID string) (store.WorkSession, error) {
	st, err := a.requireStore()
	if err != nil {
		return store.WorkSession{}, err
	}
	if strings.TrimSpace(workKey) != "" {
		ws, found, err := st.GetWorkSession(ctx, workKey)
		if err != nil {
			return store.WorkSession{}, err
		}
		if !found {
			return store.WorkSession{}, sdk.NewRPCError(sdk.ErrCodeInvalidParams, fmt.Sprintf("work session %q not found", workKey), nil)
		}
		return ws, nil
	}
	if strings.TrimSpace(topicID) != "" {
		ws, found, err := st.GetWorkSessionByTopicID(ctx, topicID)
		if err != nil {
			return store.WorkSession{}, err
		}
		if !found {
			return store.WorkSession{}, sdk.NewRPCError(sdk.ErrCodeInvalidParams, fmt.Sprintf("work session for topic %q not found", topicID), nil)
		}
		return ws, nil
	}
	return store.WorkSession{}, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "workKey or topicId is required", nil)
}

func (a *App) resolveWorkAgent(requested string) string {
	if s := strings.TrimSpace(requested); s != "" {
		return s
	}
	a.mu.RLock()
	cfg := a.cfg
	fallback := a.fallbackAgent
	a.mu.RUnlock()
	if s := strings.TrimSpace(cfg.Work.Agent); s != "" {
		return s
	}
	if s := strings.TrimSpace(cfg.Main.Agent); s != "" {
		return s
	}
	return fallback
}

type workStartParams struct {
	WorkKey     string `json:"workKey"`
	Title       string `json:"title"`
	Agent       string `json:"agent"`
	Prompt      string `json:"prompt"`
	Cwd         string `json:"cwd"`
	Model       string `json:"model"`
	Effort      string `json:"effort"`
	OperationID string `json:"operationId"`
}

func (a *App) actionWorkStart(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	var in workStartParams
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	p := a.currentPlugin()
	if p == nil || !p.HasCapability(sdk.CapabilityTopicsManage) {
		return nil, sdk.NewRPCError(sdk.ErrCodeInternalError, "topics.manage capability is not granted", nil)
	}
	workKey := strings.TrimSpace(in.WorkKey)
	if workKey == "" {
		workKey = a.nextOpID("work")
	}
	if existing, found, err := st.GetWorkSession(ctx, workKey); err == nil && found {
		if existing.Status == "terminated" || existing.ControlStatus == "terminated" {
			return nil, rpcErrData(sdk.ErrCodePermissionDenied, store.ErrWorkTerminated.Error(), map[string]any{"reason": "terminated"})
		}
	}

	a.mu.RLock()
	maxConcurrent := a.cfg.Runtime.MaxConcurrentWork
	primary := a.primaryTopic
	a.mu.RUnlock()
	if maxConcurrent > 0 {
		running, err := st.CountRunningWorkSessions(ctx)
		if err != nil {
			return nil, err
		}
		if running >= maxConcurrent {
			return nil, rpcErrData(sdk.ErrCodeInvalidParams, fmt.Sprintf("max_concurrent_work limit (%d) reached", maxConcurrent), map[string]any{
				"reason":        "max_concurrent_work",
				"running":       running,
				"maxConcurrent": maxConcurrent,
			})
		}
	}

	agentID := a.resolveWorkAgent(in.Agent)
	if agentID == "" {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "no available agent configured for background work", nil)
	}
	parentID := ""
	if primary != nil {
		parentID = primary.TopicID
	}
	if parentID == "" {
		if a.ensurePrimaryTopic(ctx) {
			parentID = a.primaryTopicID()
		}
	}
	if parentID == "" {
		return nil, rpcErrData(sdk.ErrCodeInternalError, "primary topic is not ready yet; background work must attach under primary topic", map[string]any{
			"reason": "primary_topic_unavailable",
		})
	}
	opID := strings.TrimSpace(in.OperationID)
	if opID == "" {
		opID = a.nextOpID("open")
	}
	_, _ = st.RecordInflightOp(ctx, store.InflightOp{
		OperationID:    opID,
		Kind:           "work_open",
		WorkKey:        workKey,
		PayloadSummary: truncateSummary(in.Prompt, 160),
		Status:         "inflight",
	})

	openPrompt := in.Prompt
	openInstrFP := ""
	if strings.TrimSpace(openPrompt) != "" {
		var instrBlock string
		instrBlock, openInstrFP = a.instructionsForNewSession(ctx)
		openPrompt = prependInstructions(instrBlock, openPrompt)
	}
	openRes, err := p.OpenWorkSession(ctx, sdk.OpenWorkSessionParams{
		OperationID:   opID,
		Key:           workKey,
		AgentID:       agentID,
		Title:         firstNonEmpty(in.Title, workKey),
		ParentTopicID: parentID,
		Prompt:        openPrompt,
		Cwd:           strings.TrimSpace(in.Cwd),
		Model:         strings.TrimSpace(in.Model),
		Effort:        strings.TrimSpace(in.Effort),
	})
	if err != nil {
		_ = st.UpdateInflightOpStatus(ctx, opID, "failed", err.Error())
		return nil, mapSDKError(err)
	}
	if openInstrFP != "" {
		a.markInstructionsDelivered(ctx, openRes.Topic.TopicID, firstNonEmpty(openRes.Topic.AgentID, agentID), openInstrFP)
	}
	_ = st.UpdateInflightOpStatus(ctx, opID, "succeeded", openRes.Topic.TopicID)

	ws := store.WorkSession{
		WorkKey:       workKey,
		TopicID:       openRes.Topic.TopicID,
		ParentTopicID: parentID,
		Title:         firstNonEmpty(in.Title, openRes.Topic.Title, workKey),
		AgentID:       openRes.Topic.AgentID,
		Cwd:           openRes.Topic.Cwd,
		Model:         openRes.Topic.Model,
		Effort:        openRes.Topic.Effort,
		Status:        "running",
		ControlStatus: firstNonEmpty(string(openRes.Topic.ControlStatus), "active"),
		PausedBy:      string(openRes.Topic.PausedBy),
		Visibility:    firstNonEmpty(string(openRes.Topic.Visibility), "visible"),
	}
	if len(openRes.Turn) > 0 {
		var t struct {
			TurnID string `json:"turnId"`
		}
		if json.Unmarshal(openRes.Turn, &t) == nil && t.TurnID != "" {
			ws.LastTurnID = t.TurnID
		}
	}
	saved, err := st.UpsertWorkSession(ctx, ws)
	if err != nil {
		return nil, err
	}
	if earlyTurn, ok := a.consumeEarlyTurnEnd(saved.TopicID); ok {
		a.applyTurnEnded(ctx, st, saved, earlyTurn)
		if refreshed, found, gerr := st.GetWorkSession(ctx, workKey); gerr == nil && found {
			saved = refreshed
		}
	}
	a.syncWorkRecord(ctx, saved)
	a.refreshPrimaryStatus(ctx)

	return map[string]any{
		"work":    saved,
		"topic":   openRes.Topic,
		"created": openRes.Created,
		"turn":    openRes.Turn,
	}, nil
}

type workSendParams struct {
	WorkKey     string `json:"workKey"`
	TopicID     string `json:"topicId"`
	Text        string `json:"text"`
	Agent       string `json:"agent"`
	Model       string `json:"model"`
	Effort      string `json:"effort"`
	Queue       bool   `json:"queue"`
	OperationID string `json:"operationId"`
}

func (a *App) actionWorkSend(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	var in workSendParams
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	if strings.TrimSpace(in.Text) == "" {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "text is required", nil)
	}
	ws, err := a.resolveWorkSession(ctx, in.WorkKey, in.TopicID)
	if err != nil {
		return nil, err
	}
	if ws.Status == "terminated" || ws.ControlStatus == "terminated" {
		return nil, rpcErrData(sdk.ErrCodePermissionDenied, store.ErrWorkTerminated.Error(), map[string]any{"reason": "terminated"})
	}
	p := a.currentPlugin()
	if p == nil || !p.HasCapability(sdk.CapabilityTopicsManage) {
		return nil, sdk.NewRPCError(sdk.ErrCodeInternalError, "topics.manage capability is not granted", nil)
	}
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	opID := strings.TrimSpace(in.OperationID)
	if opID == "" {
		opID = a.nextOpID("send")
	}
	_, _ = st.RecordInflightOp(ctx, store.InflightOp{
		OperationID:    opID,
		Kind:           "work_send",
		TargetTopicID:  ws.TopicID,
		WorkKey:        ws.WorkKey,
		PayloadSummary: truncateSummary(in.Text, 160),
		Status:         "inflight",
	})
	targetAgent := firstNonEmpty(strings.TrimSpace(in.Agent), ws.AgentID)
	sendInstrBlock, sendInstrFP := a.instructionsForTopic(ctx, ws.TopicID, targetAgent)
	res, err := p.SendTopicMessage(ctx, sdk.SendTopicMessageParams{
		OperationID: opID,
		TopicID:     ws.TopicID,
		Text:        prependInstructions(sendInstrBlock, in.Text),
		AgentID:     strings.TrimSpace(in.Agent),
		Model:       strings.TrimSpace(in.Model),
		Effort:      strings.TrimSpace(in.Effort),
		Queue:       in.Queue,
	})
	if err != nil {
		_ = st.UpdateInflightOpStatus(ctx, opID, "failed", err.Error())
		return nil, mapSDKError(err)
	}
	deliveredAgent := firstNonEmpty(res.AgentID, targetAgent)
	if !res.Deduplicated && sendInstrFP != "" {
		a.markInstructionsDelivered(ctx, ws.TopicID, deliveredAgent, sendInstrFP)
	}
	if deliveredAgent != "" {
		ws.AgentID = deliveredAgent
	}
	_ = st.UpdateInflightOpStatus(ctx, opID, "succeeded", res.TurnID)
	ws.LastTurnID = res.TurnID
	ws.Status = "running"
	ws.Visibility = "visible"
	saved, _ := st.UpsertWorkSession(ctx, ws)
	a.syncWorkRecord(ctx, saved)
	a.refreshPrimaryStatus(ctx)
	return map[string]any{
		"work": saved,
		"send": res,
	}, nil
}

func (a *App) actionWorkList(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	var in struct {
		Status  string `json:"status"`
		Limit   int    `json:"limit"`
		Refresh bool   `json:"refresh"`
	}
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	if in.Refresh {
		a.syncTopicsFromGateway(ctx)
	}
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	items, err := st.ListWorkSessions(ctx, in.Status, in.Limit)
	if err != nil {
		return nil, err
	}
	return map[string]any{"items": items, "count": len(items)}, nil
}

func (a *App) actionWorkGet(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	var in struct {
		WorkKey string `json:"workKey"`
		TopicID string `json:"topicId"`
		Refresh bool   `json:"refresh"`
	}
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	if in.Refresh {
		a.syncTopicsFromGateway(ctx)
	}
	ws, err := a.resolveWorkSession(ctx, in.WorkKey, in.TopicID)
	if err != nil {
		return nil, err
	}
	return map[string]any{"work": ws}, nil
}

type workControlParams struct {
	WorkKey string `json:"workKey"`
	TopicID string `json:"topicId"`
	Reason  string `json:"reason"`
}

func (a *App) controlWork(ctx context.Context, raw json.RawMessage, action sdk.TopicControlAction) (any, error) {
	var in workControlParams
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	ws, err := a.resolveWorkSession(ctx, in.WorkKey, in.TopicID)
	if err != nil {
		return nil, err
	}
	if action != sdk.TopicControlActionTerminate && (ws.Status == "terminated" || ws.ControlStatus == "terminated") {
		return nil, rpcErrData(sdk.ErrCodePermissionDenied, store.ErrWorkTerminated.Error(), map[string]any{"reason": "terminated"})
	}
	p := a.currentPlugin()
	if p == nil || !p.HasCapability(sdk.CapabilityTopicsManage) {
		return nil, sdk.NewRPCError(sdk.ErrCodeInternalError, "topics.manage capability is not granted", nil)
	}
	res, err := p.ControlTopic(ctx, sdk.ControlTopicParams{
		OperationID: a.nextOpID("ctrl"),
		TopicID: ws.TopicID,
		Action:  action,
		Reason:  strings.TrimSpace(in.Reason),
	})
	if err != nil {
		return nil, mapSDKError(err)
	}
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	ws.ControlStatus = string(res.Topic.ControlStatus)
	ws.PausedBy = string(res.Topic.PausedBy)
	if action == sdk.TopicControlActionTerminate {
		ws.Status = "terminated"
		ws.ControlStatus = "terminated"
		ws.TerminatedAt = time.Now().UnixMilli()
	}
	saved, err := st.UpsertWorkSession(ctx, ws)
	if err != nil {
		return nil, err
	}
	a.syncWorkRecord(ctx, saved)
	a.refreshPrimaryStatus(ctx)
	a.syncArchiveSweepTrigger(ctx)
	return map[string]any{"work": saved, "control": res}, nil
}

func (a *App) actionWorkPause(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	return a.controlWork(ctx, raw, sdk.TopicControlActionPause)
}

func (a *App) actionWorkResume(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	return a.controlWork(ctx, raw, sdk.TopicControlActionResume)
}

func (a *App) actionWorkTerminate(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	return a.controlWork(ctx, raw, sdk.TopicControlActionTerminate)
}

func (a *App) actionWorkPauseAll(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	var in struct {
		Reason string `json:"reason"`
	}
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	p := a.currentPlugin()
	if p == nil || !p.HasCapability(sdk.CapabilityTopicsManage) {
		return nil, sdk.NewRPCError(sdk.ErrCodeInternalError, "topics.manage capability is not granted", nil)
	}
	res, err := p.PauseAllTopics(ctx, sdk.PauseAllTopicsParams{OperationID: a.nextOpID("pause-all"), Reason: strings.TrimSpace(in.Reason)})
	if err != nil {
		return nil, mapSDKError(err)
	}
	a.setPausedAll(true)
	a.syncTopicsFromGateway(ctx)
	a.refreshPrimaryStatus(ctx)
	return res, nil
}

func (a *App) actionWorkResumeAll(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	var in struct {
		Reason string `json:"reason"`
	}
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	p := a.currentPlugin()
	if p == nil || !p.HasCapability(sdk.CapabilityTopicsManage) {
		return nil, sdk.NewRPCError(sdk.ErrCodeInternalError, "topics.manage capability is not granted", nil)
	}
	res, err := p.ResumeAllTopics(ctx, sdk.PauseAllTopicsParams{OperationID: a.nextOpID("resume-all"), Reason: strings.TrimSpace(in.Reason)})
	if err != nil {
		return nil, mapSDKError(err)
	}
	a.setPausedAll(false)
	// Sync per-topic control states from gateway so individual paused/taken_over states stay intact.
	a.syncTopicsFromGateway(ctx)
	a.refreshPrimaryStatus(ctx)
	_, _ = a.drainDutyQueue(ctx, 0)
	return res, nil
}

func (a *App) actionWorkComplete(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	var in struct {
		WorkKey         string `json:"workKey"`
		TopicID         string `json:"topicId"`
		Status          string `json:"status"`
		Summary         string `json:"summary"`
		ReportToPrimary bool   `json:"reportToPrimary"`
		NowMs           int64  `json:"nowMs"`
	}
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	ws, err := a.resolveWorkSession(ctx, in.WorkKey, in.TopicID)
	if err != nil {
		return nil, err
	}
	if ws.Status == "terminated" || ws.ControlStatus == "terminated" {
		return nil, rpcErrData(sdk.ErrCodePermissionDenied, store.ErrWorkTerminated.Error(), map[string]any{"reason": "terminated"})
	}
	status := strings.TrimSpace(in.Status)
	if status != "failed" {
		status = "completed"
	}
	return a.finishWorkSession(ctx, ws, status, strings.TrimSpace(in.Summary), in.ReportToPrimary, in.NowMs)
}

func (a *App) finishWorkSession(ctx context.Context, ws store.WorkSession, status, summary string, reportToPrimary bool, nowMs int64) (map[string]any, error) {
	p := a.currentPlugin()
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	now := nowMs
	if now <= 0 {
		now = time.Now().UnixMilli()
	}
	ws.Status = status
	ws.Outcome = status
	if summary != "" {
		ws.ResultSummary = truncateSummary(summary, 500)
	}
	ws.CompletedAt = now

	// Release runtime resources immediately upon success/completion (unless human took over).
	closed := false
	if p != nil && p.HasCapability(sdk.CapabilityTopicsManage) && ws.TopicID != "" && ws.ControlStatus != "taken_over" {
		if _, err := p.CloseTopic(ctx, sdk.CloseTopicParams{
			OperationID: a.nextOpID("close"),
			TopicID:     ws.TopicID,
		}); err == nil {
			ws.ClosedAt = now
			closed = true
		}
	}

	a.mu.RLock()
	delayHours := a.cfg.Runtime.ArchiveDelayHours
	primary := a.primaryTopic
	a.mu.RUnlock()

	archived := false
	if delayHours <= 0 {
		// Plain collapsed (no Finished struct) so WebUI click automatically reveals/reopens the work topic.
		if p != nil && p.HasCapability(sdk.CapabilityTopicsManage) && ws.TopicID != "" && ws.ControlStatus != "taken_over" {
			if _, err := p.SetTopicVisibility(ctx, sdk.SetTopicVisibilityParams{
				OperationID: a.nextOpID("vis"),
				TopicID:     ws.TopicID,
				Visibility:  sdk.TopicVisibilityCollapsed,
			}); err == nil {
				ws.Visibility = "collapsed"
				ws.Status = "archived"
				ws.ArchivedAt = now
				archived = true
			}
		}
	} else {
		ws.ArchiveAfter = now + int64(delayHours)*int64(time.Hour/time.Millisecond)
	}

	saved, err := st.UpsertWorkSession(ctx, ws)
	if err != nil {
		return nil, err
	}
	a.syncWorkRecord(ctx, saved)
	a.refreshPrimaryStatus(ctx)
	a.syncArchiveSweepTrigger(ctx)

	reported := false
	if reportToPrimary && p != nil && primary != nil && primary.TopicID != "" {
		msg := fmt.Sprintf("Background work %q (%s) %s. Topic: %s", firstNonEmpty(saved.Title, saved.WorkKey), saved.WorkKey, status, saved.TopicID)
		if saved.ResultSummary != "" {
			msg += "\n" + saved.ResultSummary
		}
		if _, err := p.DeliverTopicMessage(ctx, sdk.DeliverTopicMessageParams{
			OperationID:   a.nextOpID("work-report"),
			TopicID:       primary.TopicID,
			Text:          msg + "\n\n" + tellRule,
			Display:       doneLine(firstNonEmpty(saved.Title, saved.WorkKey), saved.TopicID, status != "failed"),
			Source:        "super-agent:work",
			SourceTopicID: saved.TopicID,
			WorkID:        saved.WorkKey,
		}); err == nil {
			reported = true
		}
	}

	return map[string]any{
		"work":     saved,
		"closed":   closed,
		"archived": archived,
		"reported": reported,
	}, nil
}

func (a *App) actionWorkArchive(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	var in workControlParams
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	ws, err := a.resolveWorkSession(ctx, in.WorkKey, in.TopicID)
	if err != nil {
		return nil, err
	}
	p := a.currentPlugin()
	if p == nil || !p.HasCapability(sdk.CapabilityTopicsManage) {
		return nil, sdk.NewRPCError(sdk.ErrCodeInternalError, "topics.manage capability is not granted", nil)
	}
	if _, err := p.SetTopicVisibility(ctx, sdk.SetTopicVisibilityParams{
		OperationID: a.nextOpID("vis"),
		TopicID:     ws.TopicID,
		Visibility:  sdk.TopicVisibilityCollapsed,
	}); err != nil {
		return nil, mapSDKError(err)
	}
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	ws.Visibility = "collapsed"
	if ws.Status == "completed" || ws.Status == "failed" {
		ws.Outcome = ws.Status
	}
	if ws.Status != "terminated" {
		ws.Status = "archived"
	}
	ws.ArchivedAt = time.Now().UnixMilli()
	saved, err := st.UpsertWorkSession(ctx, ws)
	if err != nil {
		return nil, err
	}
	a.syncWorkRecord(ctx, saved)
	a.refreshPrimaryStatus(ctx)
	a.syncArchiveSweepTrigger(ctx)
	return map[string]any{"work": saved, "archived": true}, nil
}

func (a *App) actionWorkSweepArchive(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	var in struct {
		NowMs int64 `json:"nowMs"`
	}
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	archivedKeys := a.sweepDueArchives(ctx, in.NowMs)
	return map[string]any{"archived": archivedKeys, "count": len(archivedKeys)}, nil
}

func (a *App) sweepDueArchives(ctx context.Context, nowMs int64) []string {
	st, err := a.requireStore()
	p := a.currentPlugin()
	if err != nil || p == nil || !p.HasCapability(sdk.CapabilityTopicsManage) {
		return nil
	}
	defer a.syncArchiveSweepTrigger(ctx)
	a.sweepDutyTopics(ctx, nowMs)
	due, err := st.ListDueArchiveWorkSessions(ctx, nowMs)
	if err != nil || len(due) == 0 {
		return nil
	}
	effectiveNow := nowMs
	if effectiveNow <= 0 {
		effectiveNow = time.Now().UnixMilli()
	}
	archived := make([]string, 0, len(due))
	for _, ws := range due {
		if ws.TopicID == "" || ws.ControlStatus == "taken_over" || ws.ControlStatus == "terminated" {
			continue
		}
		if ws.ClosedAt == 0 {
			if _, err := p.CloseTopic(ctx, sdk.CloseTopicParams{OperationID: a.nextOpID("close"), TopicID: ws.TopicID}); err == nil {
				ws.ClosedAt = effectiveNow
			}
		}
		if _, err := p.SetTopicVisibility(ctx, sdk.SetTopicVisibilityParams{
			OperationID: a.nextOpID("vis"),
			TopicID:     ws.TopicID,
			Visibility:  sdk.TopicVisibilityCollapsed,
		}); err != nil {
			continue
		}
		ws.Visibility = "collapsed"
		if ws.Status == "completed" || ws.Status == "failed" {
			ws.Outcome = ws.Status
		}
		ws.Status = "archived"
		ws.ArchivedAt = effectiveNow
		if saved, err := st.UpsertWorkSession(ctx, ws); err == nil {
			a.syncWorkRecord(ctx, saved)
			archived = append(archived, saved.WorkKey)
		}
	}
	if len(archived) > 0 {
		a.refreshPrimaryStatus(ctx)
	}
	return archived
}

func (a *App) actionWorkReopen(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	var in struct {
		WorkKey string `json:"workKey"`
		TopicID string `json:"topicId"`
		Prompt  string `json:"prompt"`
	}
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	ws, err := a.resolveWorkSession(ctx, in.WorkKey, in.TopicID)
	if err != nil {
		return nil, err
	}
	if ws.Status == "terminated" || ws.ControlStatus == "terminated" {
		return nil, rpcErrData(sdk.ErrCodePermissionDenied, store.ErrWorkTerminated.Error(), map[string]any{"reason": "terminated"})
	}
	p := a.currentPlugin()
	if p == nil || !p.HasCapability(sdk.CapabilityTopicsManage) {
		return nil, sdk.NewRPCError(sdk.ErrCodeInternalError, "topics.manage capability is not granted", nil)
	}
	if _, err := p.SetTopicVisibility(ctx, sdk.SetTopicVisibilityParams{
		OperationID: a.nextOpID("vis"),
		TopicID:     ws.TopicID,
		Visibility:  sdk.TopicVisibilityVisible,
	}); err != nil {
		return nil, mapSDKError(err)
	}
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	ws.Visibility = "visible"
	ws.ArchiveAfter = 0
	var sendRes *sdk.SendTopicMessageResult
	if strings.TrimSpace(in.Prompt) != "" {
		reopenInstrBlock, reopenInstrFP := a.instructionsForTopic(ctx, ws.TopicID, ws.AgentID)
		res, err := p.SendTopicMessage(ctx, sdk.SendTopicMessageParams{
			OperationID: a.nextOpID("reopen-send"),
			TopicID:     ws.TopicID,
			Text:        prependInstructions(reopenInstrBlock, in.Prompt),
		})
		if err != nil {
			return nil, mapSDKError(err)
		}
		if !res.Deduplicated && reopenInstrFP != "" {
			a.markInstructionsDelivered(ctx, ws.TopicID, firstNonEmpty(res.AgentID, ws.AgentID), reopenInstrFP)
		}
		sendRes = &res
		ws.LastTurnID = res.TurnID
		ws.Status = "running"
		ws.Outcome = ""
	} else if ws.Status == "archived" {
		if ws.Outcome == "failed" {
			ws.Status = "failed"
		} else {
			ws.Status = "completed"
		}
	}
	saved, err := st.UpsertWorkSession(ctx, ws)
	if err != nil {
		return nil, err
	}
	a.syncWorkRecord(ctx, saved)
	a.refreshPrimaryStatus(ctx)
	a.syncArchiveSweepTrigger(ctx)
	return map[string]any{
		"work":     saved,
		"reopened": true,
		"send":     sendRes,
	}, nil
}

func (a *App) reconcileOnStart(ctx context.Context) {
	_, _ = a.runReconcile(ctx, 0)
}

func (a *App) actionWorkReconcile(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	var in struct {
		NowMs int64 `json:"nowMs"`
	}
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	return a.runReconcile(ctx, in.NowMs)
}

func (a *App) syncTopicsFromGateway(ctx context.Context) int {
	p := a.currentPlugin()
	st, err := a.requireStore()
	if p == nil || err != nil || !p.HasCapability(sdk.CapabilityTopicsManage) {
		return 0
	}
	topics, err := listAllTopics(ctx, p, sdk.ListTopicsParams{})
	if err != nil {
		return 0
	}
	synced := 0
	for _, topic := range topics {
		if topic.Role != sdk.ManagedTopicRoleWork {
			continue
		}
		if isDutyTopicKey(topic.Key) {
			// Duty is not background work. Up to 4.22 it was recorded as such, and held one of the places for good.
			if err := st.DeleteWorkSession(ctx, topic.Key); err != nil {
				a.logf("drop work session of duty topic %s failed: %v", topic.TopicID, err)
			}
			continue
		}
		ws, found, err := st.GetWorkSession(ctx, topic.Key)
		if err != nil {
			continue
		}
		if !found {
			ws = store.WorkSession{
				WorkKey:       topic.Key,
				TopicID:       topic.TopicID,
				ParentTopicID: topic.ParentTopicID,
				Title:         topic.Title,
				AgentID:       topic.AgentID,
				Cwd:           topic.Cwd,
				Model:         topic.Model,
				Effort:        topic.Effort,
				Status:        "running",
			}
		}
		ws.TopicID = topic.TopicID
		if topic.ControlStatus != "" {
			ws.ControlStatus = string(topic.ControlStatus)
		}
		ws.PausedBy = string(topic.PausedBy)
		if topic.Visibility != "" {
			ws.Visibility = string(topic.Visibility)
		}
		if string(topic.ControlStatus) == "terminated" {
			ws.Status = "terminated"
			ws.ControlStatus = "terminated"
		}
		if _, err := st.UpsertWorkSession(ctx, ws); err == nil {
			synced++
		}
	}
	return synced
}

type reconciledOpSummary struct {
	OperationID   string `json:"operationId"`
	Kind          string `json:"kind"`
	GatewayStatus string `json:"gatewayStatus"`
	Resolution    string `json:"resolution"`
	Inspected     bool   `json:"inspectedTarget"`
}

func (a *App) runReconcile(ctx context.Context, nowMs int64) (map[string]any, error) {
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	synced := a.syncTopicsFromGateway(ctx)
	ops, err := st.ListInflightOps(ctx, "inflight", 100)
	if err != nil {
		return nil, err
	}
	p := a.currentPlugin()
	reconciled := make([]reconciledOpSummary, 0, len(ops))
	for _, op := range ops {
		summary := a.reconcileOneOp(ctx, p, st, op)
		reconciled = append(reconciled, summary)
	}
	archived := a.sweepDueArchives(ctx, nowMs)
	a.refreshPrimaryStatus(ctx)
	return map[string]any{
		"syncedTopics": synced,
		"reconciled":   reconciled,
		"archived":     archived,
	}, nil
}

func (a *App) reconcileOneOp(ctx context.Context, p *sdk.Plugin, st *store.Store, op store.InflightOp) reconciledOpSummary {
	out := reconciledOpSummary{
		OperationID: op.OperationID,
		Kind:        op.Kind,
	}
	if p == nil {
		out.GatewayStatus = "unavailable"
		out.Resolution = "inflight"
		return out
	}
	gwStatus := sdk.OperationStatusUnknown
	if p.HasCapability(sdk.CapabilityOperationsQuery) {
		if q, err := p.GetOperation(ctx, op.OperationID); err == nil && q != nil {
			gwStatus = q.Status
		}
	}
	out.GatewayStatus = string(gwStatus)

	switch gwStatus {
	case sdk.OperationStatusSucceeded:
		_ = st.UpdateInflightOpStatus(ctx, op.OperationID, "succeeded", "confirmed via operations.get")
		_, _, _ = st.RecordReceipt(ctx, store.Receipt{
			ID:     op.Kind + ":" + op.OperationID,
			Kind:   op.Kind,
			Target: firstNonEmpty(op.TargetTopicID, op.WorkKey),
			Status: "succeeded",
			Detail: "reconciled via operations.get",
		})
		out.Resolution = "succeeded"
	case sdk.OperationStatusFailed, sdk.OperationStatusNotFound:
		_ = st.UpdateInflightOpStatus(ctx, op.OperationID, "needs_retry", "gateway status: "+string(gwStatus))
		out.Resolution = "needs_retry"
	case sdk.OperationStatusRunning:
		out.Resolution = "inflight"
	default:
		// Outcome is unknown (e.g. crash/restart mid-flight): ALWAYS inspect target topic first before deciding.
		out.Inspected = true
		if a.inspectTargetForOp(ctx, p, op) {
			_ = st.UpdateInflightOpStatus(ctx, op.OperationID, "reconciled_delivered", "verified on target topic")
			_, _, _ = st.RecordReceipt(ctx, store.Receipt{
				ID:     op.Kind + ":" + op.OperationID,
				Kind:   op.Kind,
				Target: firstNonEmpty(op.TargetTopicID, op.WorkKey),
				Status: "reconciled_delivered",
				Detail: "verified on target topic without resending",
			})
			out.Resolution = "reconciled_delivered"
		} else {
			_ = st.UpdateInflightOpStatus(ctx, op.OperationID, "needs_retry", "not found on target topic")
			out.Resolution = "needs_retry"
		}
	}
	return out
}

func (a *App) inspectTargetForOp(ctx context.Context, p *sdk.Plugin, op store.InflightOp) bool {
	if p == nil || !p.HasCapability(sdk.CapabilityTopicsManage) {
		return false
	}
	if op.Kind == "work_open" && op.WorkKey != "" {
		if _, err := p.GetTopic(ctx, sdk.GetTopicParams{Key: op.WorkKey}); err == nil {
			return true
		}
		return false
	}
	if op.TargetTopicID == "" {
		return false
	}
	readRes, err := p.ReadTopicMessages(ctx, sdk.ReadTopicMessagesParams{
		TopicID: op.TargetTopicID,
		Limit:   50,
	})
	if err != nil {
		return false
	}
	needle := strings.TrimSpace(op.PayloadSummary)
	workID := strings.TrimSpace(op.WorkID)
	for _, msg := range readRes.Messages {
		if needle != "" && strings.Contains(msg.Text, needle) {
			return true
		}
		if workID != "" && strings.Contains(msg.Text, workID) {
			return true
		}
	}
	return false
}

func (a *App) actionHistoryReadBatch(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	var in struct {
		TopicID   string `json:"topicId"`
		Since     int64  `json:"since"`
		MaxChars  int    `json:"maxChars"`
		PageLimit int    `json:"pageLimit"`
		MaxPages  int    `json:"maxPages"`
	}
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	if strings.TrimSpace(in.TopicID) == "" {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "topicId is required", nil)
	}
	p := a.currentPlugin()
	if p == nil || !p.HasCapability(sdk.CapabilityTopicsManage) {
		return nil, sdk.NewRPCError(sdk.ErrCodeInternalError, "topics.manage capability is not granted", nil)
	}
	maxChars := in.MaxChars
	if maxChars <= 0 {
		maxChars = 12000
	}
	pageLimit := in.PageLimit
	if pageLimit <= 0 || pageLimit > 200 {
		pageLimit = 50
	}
	maxPages := in.MaxPages
	if maxPages <= 0 || maxPages > 50 {
		maxPages = 10
	}

	since := in.Since
	collected := make([]sdk.TopicMessageItem, 0)
	totalChars := 0
	pagesRead := 0
	hasMore := false
	truncated := false
	nextCursor := since

	for pagesRead < maxPages {
		res, err := p.ReadTopicMessages(ctx, sdk.ReadTopicMessagesParams{
			TopicID:        strings.TrimSpace(in.TopicID),
			SinceMessageID: since,
			Limit:          pageLimit,
			FromStart:      since == 0,
		})
		if err != nil {
			return nil, mapSDKError(err)
		}
		pagesRead++
		hasMore = res.HasMore
		if len(res.Messages) == 0 {
			if res.NextMessageID > nextCursor {
				nextCursor = res.NextMessageID
			}
			break
		}
		for _, m := range res.Messages {
			msgLen := len([]rune(m.Text))
			if len(collected) > 0 && totalChars+msgLen > maxChars {
				truncated = true
				hasMore = true
				break
			}
			collected = append(collected, m)
			totalChars += msgLen
			if m.ID > nextCursor {
				nextCursor = m.ID
			}
		}
		if truncated || !res.HasMore {
			break
		}
		if res.NextMessageID <= since {
			break
		}
		since = res.NextMessageID
	}

	return map[string]any{
		"topicId":       strings.TrimSpace(in.TopicID),
		"messages":      collected,
		"nextMessageId": nextCursor,
		"hasMore":       hasMore,
		"pagesRead":     pagesRead,
		"totalChars":    totalChars,
		"truncated":     truncated,
	}, nil
}

func (a *App) actionSessionRotate(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	var in struct {
		TopicID     string `json:"topicId"`
		WorkKey     string `json:"workKey"`
		Agent       string `json:"agent"`
		Cwd         string `json:"cwd"`
		Model       string `json:"model"`
		Effort      string `json:"effort"`
		Reason      string `json:"reason"`
		InjectBrief bool   `json:"injectBrief"`
	}
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	p := a.currentPlugin()
	if p == nil || !p.HasCapability(sdk.CapabilityTopicsManage) {
		return nil, sdk.NewRPCError(sdk.ErrCodeInternalError, "topics.manage capability is not granted", nil)
	}
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	topicID := strings.TrimSpace(in.TopicID)
	if topicID == "" && strings.TrimSpace(in.WorkKey) != "" {
		ws, err := a.resolveWorkSession(ctx, in.WorkKey, "")
		if err != nil {
			return nil, err
		}
		if ws.Status == "terminated" || ws.ControlStatus == "terminated" {
			return nil, rpcErrData(sdk.ErrCodePermissionDenied, store.ErrWorkTerminated.Error(), map[string]any{"reason": "terminated"})
		}
		topicID = ws.TopicID
	}
	if topicID == "" {
		a.mu.RLock()
		if a.primaryTopic != nil {
			topicID = a.primaryTopic.TopicID
		}
		a.mu.RUnlock()
	}
	if topicID == "" {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "topicId, workKey, or active primary topic is required", nil)
	}

	resetRes, err := p.ResetTopicSession(ctx, sdk.ResetTopicSessionParams{
		OperationID: a.nextOpID("reset"),
		TopicID: topicID,
		AgentID: strings.TrimSpace(in.Agent),
		Cwd:     strings.TrimSpace(in.Cwd),
		Model:   strings.TrimSpace(in.Model),
		Effort:  strings.TrimSpace(in.Effort),
		Reason:  firstNonEmpty(in.Reason, "session rotation"),
	})
	if err != nil {
		return nil, mapSDKError(err)
	}
	a.clearInstructionsDelivered(ctx, topicID)

	brief, counts := a.buildRecoveryBrief(ctx, st)
	injected := false
	if in.InjectBrief && brief != "" {
		rotAgent := firstNonEmpty(resetRes.Topic.AgentID, strings.TrimSpace(in.Agent))
		rotInstrBlock, rotInstrFP := a.instructionsForTopic(ctx, topicID, rotAgent)
		if res, err := p.SendTopicMessage(ctx, sdk.SendTopicMessageParams{
			OperationID: a.nextOpID("rotate-brief"),
			TopicID:     topicID,
			Text:        prependInstructions(rotInstrBlock, brief),
		}); err == nil {
			if !res.Deduplicated && rotInstrFP != "" {
				a.markInstructionsDelivered(ctx, topicID, firstNonEmpty(res.AgentID, rotAgent), rotInstrFP)
			}
			injected = true
		}
	}

	return map[string]any{
		"topic":               resetRes.Topic,
		"generation":          resetRes.Generation,
		"sessionId":           resetRes.SessionID,
		"recoveryBrief":       brief,
		"injected":            injected,
		"unfinishedWorkCount": counts.unfinishedWork,
		"activeWatchCount":    counts.activeWatches,
		"openRecordCount":     counts.openRecords,
		"unresolvedOpCount":   counts.unresolvedOps,
	}, nil
}

type recoveryCounts struct {
	unfinishedWork int
	activeWatches  int
	openRecords    int
	unresolvedOps  int
}

func (a *App) buildRecoveryBrief(ctx context.Context, st *store.Store) (string, recoveryCounts) {
	var counts recoveryCounts
	var b strings.Builder
	b.WriteString("Session rotated. Unfinished items to resume:\n")

	if sessions, err := st.ListWorkSessions(ctx, "", 100); err == nil {
		for _, ws := range sessions {
			if ws.Status == "completed" || ws.Status == "archived" || ws.Status == "terminated" {
				continue
			}
			counts.unfinishedWork++
			fmt.Fprintf(&b, "- [work:%s] %s (status=%s, control=%s, topic=%s)\n", ws.WorkKey, firstNonEmpty(ws.Title, ws.WorkKey), ws.Status, ws.ControlStatus, ws.TopicID)
		}
	}
	if watches, err := st.ListWatches(ctx, "active", 100); err == nil {
		for _, w := range watches {
			counts.activeWatches++
			fmt.Fprintf(&b, "- [watch:%s] %s (topic=%s, cursor=%d)\n", firstNonEmpty(w.WorkID, w.TopicID), firstNonEmpty(w.Title, w.TopicID), w.TopicID, w.LastMessageID)
		}
	}
	if records, err := st.ListWorkRecords(ctx, "", 100); err == nil {
		for _, r := range records {
			if r.Status == "done" || r.Status == "completed" || r.Status == "archived" || r.Status == "terminated" {
				continue
			}
			if strings.HasPrefix(r.ID, "work:") {
				continue
			}
			counts.openRecords++
			fmt.Fprintf(&b, "- [record:%s] %s (status=%s)\n", r.ID, r.Title, r.Status)
		}
	}
	if ops, err := st.ListInflightOps(ctx, "needs_retry", 50); err == nil {
		for _, op := range ops {
			counts.unresolvedOps++
			fmt.Fprintf(&b, "- [op:%s] %s target=%s (needs_retry)\n", op.OperationID, op.Kind, firstNonEmpty(op.TargetTopicID, op.WorkKey))
		}
	}
	if counts.unfinishedWork == 0 && counts.activeWatches == 0 && counts.openRecords == 0 && counts.unresolvedOps == 0 {
		b.WriteString("- (none)\n")
	}
	return b.String(), counts
}
