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

const watchToggleEntryID = "watch-toggle"

// handleUIAction handles WebUI topic-menu entry clicks, sharing the exact same follow-up logic as chat actions.
func (a *App) handleUIAction(ctx context.Context, raw json.RawMessage) (any, error) {
	var req sdk.UIActionRequest
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &req); err != nil {
			return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, fmt.Sprintf("invalid ui.action params: %v", err), nil)
		}
	}
	if strings.TrimSpace(req.Entry) == "" {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "entry is required", nil)
	}
	action := strings.TrimSpace(req.Action)
	if action == "" && req.Entry == watchToggleEntryID {
		action = "watch.toggle"
	}
	switch action {
	case "watch.toggle":
		target := firstNonEmpty(req.Context.Conversation, req.Context.Topic)
		if target == "" {
			return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "topic context is required for watch.toggle", nil)
		}
		res, err := a.toggleWatch(ctx, target, req.Context.Conversation, a.primaryTopicID())
		if err != nil {
			return nil, err
		}
		msg := "Removed focus follow-up"
		if res.Watching {
			msg = "Added focus follow-up"
		}
		return sdk.UIActionResponse{Message: msg}, nil
	default:
		return nil, sdk.NewRPCError(sdk.ErrCodeMethodNotFound, fmt.Sprintf("unknown ui action: %s", action), nil)
	}
}

type delegateTaskParams struct {
	RequestID     string `json:"requestId"`
	WorkID        string `json:"workId"`
	Task          string `json:"task"`
	Title         string `json:"title"`
	Agent         string `json:"agent"`
	AgentID       string `json:"agentId"`
	Host          string `json:"host"`
	Cwd           string `json:"cwd"`
	Project       string `json:"project"`
	Platform      string `json:"platform"`
	Channel       string `json:"channel"`
	Under         string `json:"under"`
	Source        string `json:"source"`
	SourceTopicID string `json:"sourceTopicId"`
	Model         string `json:"model"`
	Effort        string `json:"effort"`
	Level         string `json:"level"`
}

func (a *App) isInternalManagedTopic(ctx context.Context, topicID string) bool {
	topicID = strings.TrimSpace(topicID)
	if topicID == "" {
		return false
	}
	if a.isDutyTopic(ctx, topicID) {
		return true
	}
	if st, err := a.requireStore(); err == nil {
		if _, found, err := st.GetWorkSessionByTopicID(ctx, topicID); err == nil && found {
			return true
		}
	}
	return false
}

func (a *App) actionTasksDelegate(ctx context.Context, raw json.RawMessage, callCtx sdk.SessionActionContext) (any, error) {
	var in delegateTaskParams
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	if strings.TrimSpace(in.Task) == "" {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "task is required", nil)
	}
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	p := a.currentPlugin()
	if p == nil || !p.HasCapability(sdk.CapabilityTopicsManage) {
		return nil, sdk.NewRPCError(sdk.ErrCodeInternalError, "topics.manage capability is not granted", nil)
	}

	reqKey := strings.TrimSpace(in.RequestID)
	workID := strings.TrimSpace(in.WorkID)
	if workID == "" && reqKey != "" {
		workID = reqKey
	}
	if workID == "" {
		seq := a.ensureSeq.Add(1)
		workID = fmt.Sprintf("work-%d-%d", time.Now().UnixMilli(), seq)
	}
	dedupKey := firstNonEmpty(reqKey, workID)
	receiptKey := "delegate:" + dedupKey

	if existingReceipt, found, err := st.GetReceipt(ctx, receiptKey); err == nil && found {
		existingWork, _, _ := st.GetWorkRecord(ctx, existingReceipt.Detail)
		existingWatch, _, _ := st.GetWatch(ctx, existingReceipt.Target)
		return map[string]any{
			"deduplicated": true,
			"work":         existingWork,
			"watch":        existingWatch,
			"topicId":      existingReceipt.Target,
		}, nil
	}
	if existingWork, found, err := st.GetWorkRecord(ctx, workID); err == nil && found && existingWork.TopicID != "" {
		existingWatch, _, _ := st.GetWatch(ctx, existingWork.TopicID)
		return map[string]any{
			"deduplicated": true,
			"work":         existingWork,
			"watch":        existingWatch,
			"topicId":      existingWork.TopicID,
		}, nil
	}

	agentID := firstNonEmpty(in.AgentID, in.Agent)
	callerTopic := firstNonEmpty(callCtx.Conversation, callCtx.Topic)
	fromDuty := a.isDutyTopic(ctx, callerTopic)
	reportSource := callerTopic
	if a.isInternalManagedTopic(ctx, reportSource) {
		reportSource = a.primaryTopicID()
	}
	sourceTopicID := firstNonEmpty(in.SourceTopicID, reportSource, a.primaryTopicID())
	source := strings.TrimSpace(in.Source)
	if source == "" {
		if fromDuty {
			source = "super-agent:duty"
		} else {
			source = "super-agent:main"
		}
	}
	level := firstNonEmpty(in.Level, "focus")

	created, err := p.CreateOrdinaryTopic(ctx, sdk.CreateOrdinaryTopicParams{
		OperationID: receiptKey,
		AgentID:     agentID,
		Host:        strings.TrimSpace(in.Host),
		Cwd:         strings.TrimSpace(in.Cwd),
		Project:     strings.TrimSpace(in.Project),
		Platform:    strings.TrimSpace(in.Platform),
		Channel:     strings.TrimSpace(in.Channel),
		Under:       strings.TrimSpace(in.Under),
		Title:       strings.TrimSpace(in.Title),
		Task:        in.Task,
		Source:      source,
		WorkID:      workID,
		Model:       strings.TrimSpace(in.Model),
		Effort:      strings.TrimSpace(in.Effort),
	})
	if err != nil {
		return nil, mapSDKError(err)
	}

	metaBytes, _ := json.Marshal(map[string]any{
		"link":            created.Link,
		"conversationKey": created.ConversationKey,
		"agentId":         created.AgentID,
		"host":            created.Host,
		"cwd":             created.Cwd,
		"sourceTopicId":   sourceTopicID,
		"requestId":       dedupKey,
	})
	workRec, err := st.UpsertWorkRecord(ctx, store.WorkRecord{
		ID:      workID,
		Title:   created.Title,
		Status:  "active",
		Summary: created.Link,
		TopicID: created.TopicID,
		Role:    "ordinary",
		Meta:    metaBytes,
	})
	if err != nil {
		return nil, sdk.NewRPCError(sdk.ErrCodeInternalError, err.Error(), nil)
	}

	watchRec, _, err := st.UpsertWatch(ctx, store.WatchRecord{
		TopicID:         created.TopicID,
		ConversationKey: created.ConversationKey,
		WorkID:          workID,
		Level:           level,
		SourceTopicID:   sourceTopicID,
		TopicLink:       created.Link,
		AgentID:         created.AgentID,
		Cwd:             created.Cwd,
		Title:           created.Title,
		Status:          "active",
	})
	if err != nil {
		return nil, sdk.NewRPCError(sdk.ErrCodeInternalError, err.Error(), nil)
	}

	_, _, _ = st.RecordReceipt(ctx, store.Receipt{
		ID:     receiptKey,
		Kind:   "delegate",
		Target: created.TopicID,
		Status: "ok",
		Detail: workID,
	})
	a.syncWatchEntry(ctx, created.ConversationKey, true)

	return map[string]any{
		"deduplicated": created.Deduplicated,
		"work":         workRec,
		"watch":        watchRec,
		"topic":        created,
		"topicId":      created.TopicID,
		"link":         created.Link,
	}, nil
}

type watchAddParams struct {
	TopicID       string `json:"topicId"`
	Level         string `json:"level"`
	WorkID        string `json:"workId"`
	SourceTopicID string `json:"sourceTopicId"`
	Title         string `json:"title"`
}

func (a *App) actionWatchAdd(ctx context.Context, raw json.RawMessage, callCtx sdk.SessionActionContext) (any, error) {
	var in watchAddParams
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	topicID := firstNonEmpty(in.TopicID, callCtx.Conversation, callCtx.Topic)
	if topicID == "" {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "topicId is required", nil)
	}
	sourceTopicID := strings.TrimSpace(in.SourceTopicID)
	if sourceTopicID == "" {
		sourceTopicID = firstNonEmpty(callCtx.Conversation, callCtx.Topic, a.primaryTopicID())
		if store.SameTopicID(sourceTopicID, topicID) {
			sourceTopicID = a.primaryTopicID()
		}
	}
	watchRec, created, err := a.addWatch(ctx, store.WatchRecord{
		TopicID:       topicID,
		WorkID:        strings.TrimSpace(in.WorkID),
		Level:         firstNonEmpty(in.Level, "focus"),
		SourceTopicID: sourceTopicID,
		Title:         strings.TrimSpace(in.Title),
		Status:        "active",
	})
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"watching": true,
		"created":  created,
		"watch":    watchRec,
	}, nil
}

type watchRemoveParams struct {
	TopicID string `json:"topicId"`
}

func (a *App) actionWatchRemove(ctx context.Context, raw json.RawMessage, callCtx sdk.SessionActionContext) (any, error) {
	var in watchRemoveParams
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	topicID := firstNonEmpty(in.TopicID, callCtx.Conversation, callCtx.Topic)
	if topicID == "" {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "topicId is required", nil)
	}
	watchRec, removed, err := a.removeWatch(ctx, topicID)
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"watching": false,
		"removed":  removed,
		"watch":    watchRec,
	}, nil
}

type watchToggleParams struct {
	TopicID       string `json:"topicId"`
	SourceTopicID string `json:"sourceTopicId"`
}

type watchToggleResult struct {
	Watching bool              `json:"watching"`
	Watch    store.WatchRecord `json:"watch"`
}

func (a *App) actionWatchToggle(ctx context.Context, raw json.RawMessage, callCtx sdk.SessionActionContext) (any, error) {
	var in watchToggleParams
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	topicID := firstNonEmpty(in.TopicID, callCtx.Conversation, callCtx.Topic)
	if topicID == "" {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "topicId is required", nil)
	}
	sourceTopicID := strings.TrimSpace(in.SourceTopicID)
	if sourceTopicID == "" {
		sourceTopicID = firstNonEmpty(callCtx.Conversation, callCtx.Topic, a.primaryTopicID())
		if store.SameTopicID(sourceTopicID, topicID) {
			sourceTopicID = a.primaryTopicID()
		}
	}
	return a.toggleWatch(ctx, topicID, callCtx.Conversation, sourceTopicID)
}

func (a *App) addWatch(ctx context.Context, req store.WatchRecord) (store.WatchRecord, bool, error) {
	st, err := a.requireStore()
	if err != nil {
		return store.WatchRecord{}, false, err
	}
	if p := a.currentPlugin(); p != nil && p.HasCapability(sdk.CapabilityTopicsManage) {
		if snap, err := p.ReadTopicMessages(ctx, sdk.ReadTopicMessagesParams{
			TopicID:      req.TopicID,
			Limit:        1,
			IncludeTools: false,
		}); err == nil {
			req.TopicID = firstNonEmpty(snap.TopicID, req.TopicID)
			req.ConversationKey = firstNonEmpty(snap.ConversationKey, req.ConversationKey)
			req.TopicLink = firstNonEmpty(snap.Link, req.TopicLink)
			req.AgentID = firstNonEmpty(snap.AgentID, req.AgentID)
			req.Cwd = firstNonEmpty(snap.Cwd, req.Cwd)
			req.Title = firstNonEmpty(req.Title, snap.Title)
		}
	}
	w, created, err := st.UpsertWatch(ctx, req)
	if err != nil {
		return store.WatchRecord{}, false, sdk.NewRPCError(sdk.ErrCodeInternalError, err.Error(), nil)
	}
	a.syncWatchEntry(ctx, firstNonEmpty(w.ConversationKey, w.TopicID), true)
	return w, created, nil
}

func (a *App) removeWatch(ctx context.Context, topicID string) (store.WatchRecord, bool, error) {
	st, err := a.requireStore()
	if err != nil {
		return store.WatchRecord{}, false, err
	}
	resolvedID := a.resolveWatchTopicID(ctx, st, topicID)
	w, removed, err := st.RemoveWatch(ctx, resolvedID)
	if err != nil {
		return store.WatchRecord{}, false, sdk.NewRPCError(sdk.ErrCodeInternalError, err.Error(), nil)
	}
	a.syncWatchEntry(ctx, firstNonEmpty(w.ConversationKey, resolvedID), false)
	return w, removed, nil
}

func (a *App) toggleWatch(ctx context.Context, topicID, conversationKey, sourceTopicID string) (watchToggleResult, error) {
	st, err := a.requireStore()
	if err != nil {
		return watchToggleResult{}, err
	}
	resolvedID := a.resolveWatchTopicID(ctx, st, topicID)
	existing, found, err := st.GetWatch(ctx, resolvedID)
	if err != nil {
		return watchToggleResult{}, sdk.NewRPCError(sdk.ErrCodeInternalError, err.Error(), nil)
	}
	if found && existing.Status == "active" {
		w, _, err := a.removeWatch(ctx, resolvedID)
		if err != nil {
			return watchToggleResult{}, err
		}
		return watchToggleResult{Watching: false, Watch: w}, nil
	}
	w, _, err := a.addWatch(ctx, store.WatchRecord{
		TopicID:         resolvedID,
		ConversationKey: conversationKey,
		Level:           "focus",
		SourceTopicID:   sourceTopicID,
		Status:          "active",
	})
	if err != nil {
		return watchToggleResult{}, err
	}
	return watchToggleResult{Watching: true, Watch: w}, nil
}

func (a *App) resolveWatchTopicID(ctx context.Context, st *store.Store, rawID string) string {
	id := strings.TrimSpace(rawID)
	if existing, found, err := st.GetWatch(ctx, id); err == nil && found {
		return existing.TopicID
	}
	if p := a.currentPlugin(); p != nil && p.HasCapability(sdk.CapabilityTopicsManage) {
		if snap, err := p.ReadTopicMessages(ctx, sdk.ReadTopicMessagesParams{
			TopicID:      id,
			Limit:        1,
			IncludeTools: false,
		}); err == nil && snap.TopicID != "" {
			return snap.TopicID
		}
	}
	return id
}

func (a *App) actionWatchList(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	var in struct {
		Status string `json:"status"`
		Limit  int    `json:"limit"`
	}
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	watches, err := st.ListWatches(ctx, in.Status, in.Limit)
	if err != nil {
		return nil, sdk.NewRPCError(sdk.ErrCodeInternalError, err.Error(), nil)
	}
	return map[string]any{"watches": watches}, nil
}

func (a *App) actionWatchGet(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	var in struct {
		TopicID string `json:"topicId"`
	}
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	if strings.TrimSpace(in.TopicID) == "" {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "topicId is required", nil)
	}
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	resolvedID := a.resolveWatchTopicID(ctx, st, in.TopicID)
	w, found, err := st.GetWatch(ctx, resolvedID)
	if err != nil {
		return nil, sdk.NewRPCError(sdk.ErrCodeInternalError, err.Error(), nil)
	}
	return map[string]any{"found": found, "watch": w}, nil
}

type watchCheckParams struct {
	TopicID    string `json:"topicId"`
	DeepVerify bool   `json:"deepVerify"`
	Limit      int    `json:"limit"`
	Report     *bool  `json:"report"`
}

func (a *App) actionWatchCheck(ctx context.Context, raw json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	var in watchCheckParams
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	if strings.TrimSpace(in.TopicID) == "" {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "topicId is required", nil)
	}
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	p := a.currentPlugin()
	if p == nil || !p.HasCapability(sdk.CapabilityTopicsManage) {
		return nil, sdk.NewRPCError(sdk.ErrCodeInternalError, "topics.manage capability is not granted", nil)
	}

	resolvedID := a.resolveWatchTopicID(ctx, st, in.TopicID)
	watchRec, found, err := st.GetWatch(ctx, resolvedID)
	if err != nil {
		return nil, sdk.NewRPCError(sdk.ErrCodeInternalError, err.Error(), nil)
	}
	if !found {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, fmt.Sprintf("topic %q is not watched", in.TopicID), nil)
	}

	shouldReport := in.Report == nil || *in.Report
	eval, err := a.evaluateWatch(ctx, st, p, watchRec.TopicID, watchEvalOptions{
		DeepVerify: in.DeepVerify,
		Limit:      in.Limit,
		Report:     shouldReport,
	})
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"topicId":           eval.Watch.TopicID,
		"state":             eval.State,
		"watch":             eval.Watch,
		"previousMessageId": eval.PrevCursor,
		"nextMessageId":     eval.Watch.LastMessageID,
		"newMessages":       eval.ReadRes.Messages,
		"hasMore":           eval.ReadRes.HasMore,
		"busy":              eval.ReadRes.Busy,
		"waitingForHuman":   eval.ReadRes.WaitingForHuman,
		"includedTools":     in.DeepVerify,
		"reported":          eval.Reported,
		"alreadyReported":   eval.AlreadyReported,
		"reportTarget":      eval.ReportTarget,
		"unwatched":         eval.Unwatched,
	}, nil
}

type watchEvalOptions struct {
	DeepVerify    bool
	Limit         int
	Report        bool
	FallbackReply string
}

type watchEvalResult struct {
	State           string
	Watch           store.WatchRecord
	PrevCursor      int64
	ReadRes         sdk.ReadTopicMessagesResult
	Reported        bool
	AlreadyReported bool
	ReportTarget    string
	Unwatched       bool
}

func (a *App) evaluateWatch(ctx context.Context, st *store.Store, p *sdk.Plugin, topicID string, opts watchEvalOptions) (watchEvalResult, error) {
	a.watchMu.Lock()
	defer a.watchMu.Unlock()

	watchRec, found, err := st.GetWatch(ctx, topicID)
	if err != nil {
		return watchEvalResult{}, sdk.NewRPCError(sdk.ErrCodeInternalError, err.Error(), nil)
	}
	if !found {
		return watchEvalResult{}, sdk.NewRPCError(sdk.ErrCodeInvalidParams, fmt.Sprintf("topic %q is not watched", topicID), nil)
	}

	prevCursor := watchRec.LastMessageID
	readRes, err := p.ReadTopicMessages(ctx, sdk.ReadTopicMessagesParams{
		TopicID:        watchRec.TopicID,
		SinceMessageID: prevCursor,
		Limit:          opts.Limit,
		IncludeTools:   opts.DeepVerify,
	})
	if err != nil {
		return watchEvalResult{}, mapSDKError(err)
	}

	state, finalMsg := classifyWatchState(readRes)
	if state == "idle" && strings.TrimSpace(opts.FallbackReply) != "" {
		if isIntermediateReply(opts.FallbackReply) {
			state = "in_progress"
		} else {
			state = "completed"
		}
		finalMsg = opts.FallbackReply
	}

	reported := false
	alreadyReported := watchRec.Status == "completed" && watchRec.ReportedAt > 0
	unwatched := false
	reportTarget := strings.TrimSpace(watchRec.SourceTopicID)
	if reportTarget == "" || store.SameTopicID(reportTarget, watchRec.TopicID) || a.isInternalManagedTopic(ctx, reportTarget) {
		reportTarget = a.primaryTopicID()
	} else if !strings.ContainsAny(reportTarget, "#/:") {
		if primary := a.primaryTopicID(); primary != "" && (strings.HasSuffix(primary, "#"+reportTarget) || strings.HasSuffix(primary, "/"+reportTarget)) {
			reportTarget = primary
		}
	}

	switch {
	case state == "running":
		// Do not advance the message cursor past unsettled messages while busy,
		// waiting for human input, or running background tasks.
	case state == "completed" && watchRec.Status == "active":
		receiptKey := "report:" + firstNonEmpty(watchRec.WorkID, store.CanonicalConversationKey(watchRec.TopicID))
		if opts.Report && reportTarget != "" && !store.SameTopicID(reportTarget, watchRec.TopicID) {
			if _, exists, _ := st.GetReceipt(ctx, receiptKey); !exists {
				reportText := formatCompletionReport(watchRec, readRes, finalMsg)
				deliveryOpID := fmt.Sprintf("%s:%d", receiptKey, time.Now().UnixNano())
				if _, err := p.DeliverTopicMessage(ctx, sdk.DeliverTopicMessageParams{
					OperationID:   deliveryOpID,
					TopicID:       reportTarget,
					Text:          reportText + "\n\n" + tellRule,
					Display:       doneLine(firstNonEmpty(watchRec.Title, readRes.Title, watchRec.TopicID), firstNonEmpty(watchRec.TopicLink, readRes.Link, watchRec.TopicID), true),
					Source:        "super-agent:follow",
					SourceTopicID: watchRec.TopicID,
					WorkID:        watchRec.WorkID,
				}); err != nil {
					return watchEvalResult{}, mapSDKError(err)
				}
				_, _, _ = st.RecordReceipt(ctx, store.Receipt{
					ID:     receiptKey,
					Kind:   "completion_report",
					Target: reportTarget,
					Status: "ok",
					Detail: watchRec.TopicID,
				})
				reported = true
			} else {
				alreadyReported = true
			}
		}
		updated, changed, err := st.MarkWatchCompleted(ctx, watchRec.TopicID, readRes.NextMessageID, receiptKey)
		if err != nil {
			return watchEvalResult{}, sdk.NewRPCError(sdk.ErrCodeInternalError, err.Error(), nil)
		}
		watchRec = updated
		if changed {
			unwatched = true
			a.syncWatchEntry(ctx, firstNonEmpty(watchRec.ConversationKey, watchRec.TopicID), false)
			if watchRec.WorkID != "" {
				var existingMeta json.RawMessage
				role := "ordinary"
				if prev, ok, _ := st.GetWorkRecord(ctx, watchRec.WorkID); ok {
					existingMeta = prev.Meta
					if prev.Role != "" {
						role = prev.Role
					}
				}
				_, _ = st.UpsertWorkRecord(ctx, store.WorkRecord{
					ID:      watchRec.WorkID,
					Title:   firstNonEmpty(watchRec.Title, watchRec.TopicID),
					Status:  "completed",
					Summary: truncateSummary(finalMsg, 240),
					TopicID: watchRec.TopicID,
					Role:    role,
					Meta:    existingMeta,
				})
			}
		} else if !reported {
			alreadyReported = true
		}
	default:
		watchRec, err = st.UpdateWatchCursor(ctx, watchRec.TopicID, readRes.NextMessageID)
		if err != nil {
			return watchEvalResult{}, sdk.NewRPCError(sdk.ErrCodeInternalError, err.Error(), nil)
		}
	}

	return watchEvalResult{
		State:           state,
		Watch:           watchRec,
		PrevCursor:      prevCursor,
		ReadRes:         readRes,
		Reported:        reported,
		AlreadyReported: alreadyReported,
		ReportTarget:    reportTarget,
		Unwatched:       unwatched,
	}, nil
}

type deliverMessageParams struct {
	OperationID   string `json:"operationId"`
	TopicID       string `json:"topicId"`
	Text          string `json:"text"`
	Source        string `json:"source"`
	SourceTopicID string `json:"sourceTopicId"`
	WorkID        string `json:"workId"`
}

func (a *App) actionMessagesDeliver(ctx context.Context, raw json.RawMessage, callCtx sdk.SessionActionContext) (any, error) {
	var in deliverMessageParams
	if err := decodeParams(raw, &in); err != nil {
		return nil, err
	}
	if strings.TrimSpace(in.TopicID) == "" || strings.TrimSpace(in.Text) == "" {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "topicId and text are required", nil)
	}
	p := a.currentPlugin()
	if p == nil || !p.HasCapability(sdk.CapabilityTopicsManage) {
		return nil, sdk.NewRPCError(sdk.ErrCodeInternalError, "topics.manage capability is not granted", nil)
	}
	source := strings.TrimSpace(in.Source)
	if source == "" {
		if callCtx.Topic != "" {
			source = "super-agent:" + callCtx.Topic
		} else {
			source = "super-agent:main"
		}
	}
	sourceTopicID := firstNonEmpty(in.SourceTopicID, callCtx.Conversation, callCtx.Topic)
	opID := strings.TrimSpace(in.OperationID)
	if opID == "" {
		opID = a.nextOpID("deliver")
	}
	if st, err := a.requireStore(); err == nil {
		_, _ = st.RecordInflightOp(ctx, store.InflightOp{
			OperationID:    opID,
			Kind:           "deliver",
			TargetTopicID:  strings.TrimSpace(in.TopicID),
			WorkID:         strings.TrimSpace(in.WorkID),
			PayloadSummary: truncateSummary(in.Text, 160),
			Status:         "inflight",
		})
	}
	res, err := p.DeliverTopicMessage(ctx, sdk.DeliverTopicMessageParams{
		OperationID:   opID,
		TopicID:       strings.TrimSpace(in.TopicID),
		Text:          in.Text,
		Source:        source,
		SourceTopicID: sourceTopicID,
		WorkID:        strings.TrimSpace(in.WorkID),
	})
	if err != nil {
		if st, sErr := a.requireStore(); sErr == nil {
			_ = st.UpdateInflightOpStatus(ctx, opID, "failed", err.Error())
		}
		return nil, mapSDKError(err)
	}
	if st, err := a.requireStore(); err == nil {
		_ = st.UpdateInflightOpStatus(ctx, opID, "succeeded", res.Status)
		_, _, _ = st.RecordReceipt(ctx, store.Receipt{
			ID:     "deliver:" + opID,
			Kind:   "deliver",
			Target: res.TopicID,
			Status: res.Status,
			Detail: res.WorkID,
		})
	}
	return res, nil
}

func (a *App) syncWatchEntry(ctx context.Context, conversationKey string, watching bool) {
	p := a.currentPlugin()
	if p == nil || !p.HasCapability(sdk.CapabilityUIEntries) || strings.TrimSpace(conversationKey) == "" {
		return
	}
	item := sdk.EntryItem{
		ID:      watchToggleEntryID,
		Visible: true,
		Title:   "Focus follow-up",
	}
	if watching {
		item.Title = "Stop focus follow-up"
		item.Badge = "dot"
	}
	_, _ = p.SetEntries(ctx, sdk.SetEntriesParams{
		Conversation: conversationKey,
		Items:        []sdk.EntryItem{item},
	})
}

func (a *App) primaryTopicID() string {
	a.mu.RLock()
	defer a.mu.RUnlock()
	if a.primaryTopic == nil {
		return ""
	}
	return a.primaryTopic.TopicID
}

func classifyWatchState(res sdk.ReadTopicMessagesResult) (string, string) {
	if res.Busy || res.WaitingForHuman || (res.BackgroundTasks != nil && *res.BackgroundTasks > 0) {
		return "running", ""
	}
	if res.LatestTurn != nil {
		switch res.LatestTurn.Outcome {
		case "failed", "refused", "stopped", "restart":
			return "failed", res.LatestTurn.Detail
		case "running":
			return "running", ""
		}
	}
	var latestAssistant *sdk.TopicMessageItem
	for i := len(res.Messages) - 1; i >= 0; i-- {
		m := res.Messages[i]
		if (m.Role == "agent" || m.Role == "assistant") && strings.TrimSpace(m.Text) != "" {
			latestAssistant = &res.Messages[i]
			break
		}
	}
	if latestAssistant == nil {
		return "idle", ""
	}
	if latestAssistant.Outcome == "running" {
		return "in_progress", latestAssistant.Text
	}
	if isIntermediateReply(latestAssistant.Text) {
		return "in_progress", latestAssistant.Text
	}
	return "completed", latestAssistant.Text
}

var progressMarkers = []string{
	"正在",
	"进行中",
	"处理中",
	"稍等",
	"先排查",
	"先检查",
	"working on",
	"in progress",
	"investigating",
	"still running",
	"let me check",
	"checking now",
	"will report back",
	"will update",
}

var completionMarkers = []string{
	"已完成",
	"完成",
	"已修复",
	"已解决",
	"结论",
	"最终结果",
	"completed",
	"finished",
	"done",
	"resolved",
	"fixed",
	"summary:",
}

func isIntermediateReply(text string) bool {
	lower := strings.ToLower(strings.TrimSpace(text))
	if lower == "" {
		return true
	}
	for _, marker := range completionMarkers {
		if strings.Contains(lower, marker) {
			return false
		}
	}
	for _, marker := range progressMarkers {
		if strings.Contains(lower, marker) {
			return true
		}
	}
	return false
}

func formatCompletionReport(w store.WatchRecord, res sdk.ReadTopicMessagesResult, finalReply string) string {
	var b strings.Builder
	title := firstNonEmpty(w.Title, res.Title, w.TopicID)
	link := firstNonEmpty(w.TopicLink, res.Link, w.TopicID)
	fmt.Fprintf(&b, "Task completed: %s (%s)", title, link)
	if w.WorkID != "" {
		fmt.Fprintf(&b, " [work:%s]", w.WorkID)
	}
	if strings.TrimSpace(finalReply) != "" {
		b.WriteString("\n\n")
		b.WriteString(strings.TrimSpace(finalReply))
	}
	return b.String()
}

func truncateSummary(s string, max int) string {
	trimmed := strings.TrimSpace(s)
	if max <= 0 {
		return ""
	}
	runes := []rune(trimmed)
	if len(runes) <= max {
		return trimmed
	}
	return string(runes[:max]) + "..."
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}

func mapSDKError(err error) error {
	var rpcErr *sdk.RPCError
	if errors.As(err, &rpcErr) {
		return rpcErr
	}
	return sdk.NewRPCError(sdk.ErrCodeInternalError, err.Error(), nil)
}

func (a *App) currentPlugin() *sdk.Plugin {
	a.mu.RLock()
	defer a.mu.RUnlock()
	return a.plugin
}

func decodeParams(raw json.RawMessage, dst any) error {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return nil
	}
	if err := json.Unmarshal(raw, dst); err != nil {
		return sdk.NewRPCError(sdk.ErrCodeInvalidParams, fmt.Sprintf("invalid params: %v", err), nil)
	}
	return nil
}
