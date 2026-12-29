package collab

import (
	"context"
	"fmt"
	"strings"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// AuthorizeEvent handles gateway services.authorize for iteration.supervision subscriptions.
// A caller must hold at least observe level on the target iteration (req.Object).
func (m *Manager) AuthorizeEvent(ctx context.Context, req gatewayplugin.ServiceAuthorizeRequest) (bool, error) {
	if req.Service != ServiceID {
		return false, nil
	}
	callerID := strings.TrimSpace(req.Context.Caller)
	iterID := strings.TrimSpace(req.Object)
	if callerID == "" || iterID == "" {
		return false, nil
	}
	if _, err := m.store.GetIteration(ctx, iterID); err != nil {
		return false, nil
	}
	grant, err := m.GetEffectiveGrant(ctx, iterID, callerID)
	if err != nil {
		return false, nil
	}
	return grant.Level.AtLeast(LevelObserve), nil
}

// Snapshot handles gateway services.snapshot for gap recovery on iteration.supervision.
func (m *Manager) Snapshot(ctx context.Context, req gatewayplugin.ServiceSnapshotRequest) (*SnapshotPayload, error) {
	if req.Service != ServiceID {
		return nil, ErrPermissionDenied
	}
	it, _, err := m.requireLevel(ctx, req.Object, req.Context.Caller, LevelObserve)
	if err != nil {
		return nil, err
	}
	summary, err := m.store.GetIterationSummary(ctx, it.ID, "")
	if err != nil {
		return nil, err
	}
	tasks, err := m.store.ListTasks(ctx, it.ID)
	if err != nil {
		return nil, err
	}
	decisions, err := m.collectPendingDecisions(ctx, it, tasks)
	if err != nil {
		return nil, err
	}
	var pausePtr *store.IterationPauseRecord
	if rec, ok, err := m.store.GetActivePauseRecord(ctx, it.ID); err == nil && ok {
		pausePtr = &rec
	}
	lastProg, latestSeq := m.computeProgressWatermarks(ctx, it)
	stalled, stalledForMs := m.checkStallInfo(ctx, it, tasks)
	return &SnapshotPayload{
		IterationID:      it.ID,
		Status:           it.Status,
		Summary:          summary,
		ActivePause:      pausePtr,
		PendingDecisions: decisions,
		Stalled:          stalled,
		StalledForMs:     stalledForMs,
		LastProgressAt:   lastProg,
		EventSeq:         latestSeq,
		SnapshotAt:       m.nowMs(),
	}, nil
}

// EvaluateEvents inspects an iteration's current state, applies anti-spam deduplication and
// cooldown rules, and best-effort publishes any due supervision events.
func (m *Manager) EvaluateEvents(ctx context.Context, iterationID string) (*EventEvalReport, error) {
	iterID := strings.TrimSpace(iterationID)
	if iterID == "" {
		return nil, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	unlock := m.lockIteration(iterID)
	defer unlock()

	report := &EventEvalReport{
		IterationID:   iterID,
		EmittedEvents: make([]string, 0),
	}
	it, err := m.store.GetIteration(ctx, iterID)
	if err != nil {
		return report, err
	}
	summary, err := m.store.GetIterationSummary(ctx, iterID, "")
	if err != nil {
		return report, err
	}
	tasks, err := m.store.ListTasks(ctx, iterID)
	if err != nil {
		return report, err
	}
	decisions, err := m.collectPendingDecisions(ctx, it, tasks)
	if err != nil {
		return report, err
	}
	state, hasState, err := m.store.GetCollabEventState(ctx, iterID)
	if err != nil {
		return report, err
	}
	if !hasState {
		state = store.CollabEventState{IterationID: iterID}
	}

	nowMs := m.nowMs()
	lastProg, latestSeq := m.computeProgressWatermarks(ctx, it)
	if lastProg > state.LastProgressAt {
		state.LastProgressAt = lastProg
	}
	if latestSeq > state.LastProgressSeq {
		state.LastProgressSeq = latestSeq
	}

	dirty := !hasState

	// 1. status.changed: immediate on real status change; throttled on summary count change.
	statusFP := hashStrings(
		string(it.Status),
		fmt.Sprintf("%d:%d:%d:%d:%d:%d",
			summary.ActiveCount, summary.WaitingHumanCount, summary.QueuedCount,
			summary.DoneCount, summary.FailedCount, summary.TotalCount),
	)
	statusTransition := state.LastStatus != "" && state.LastStatus != string(it.Status)
	summaryChanged := state.LastStatusFingerprint != "" && state.LastStatusFingerprint != statusFP
	if !hasState {
		// Initialize baseline; emit initial status.changed only if already beyond draft.
		state.LastStatus = string(it.Status)
		state.LastStatusFingerprint = statusFP
		if it.Status != domain.IterationDraft {
			evID := fmt.Sprintf("collab:status:%s:%s:%d", iterID, statusFP, nowMs)
			m.publishBestEffort(ctx, EventStatusChanged, iterID, evID, map[string]any{
				"iterationId": iterID,
				"previous":    "",
				"status":      it.Status,
				"summary":     summary,
				"eventSeq":    latestSeq,
				"snapshotAt":  nowMs,
			}, report)
			state.LastStatusEmittedAt = nowMs
		}
		dirty = true
	} else if statusTransition || (summaryChanged && nowMs-state.LastStatusEmittedAt >= m.statusMinInterval.Milliseconds()) {
		prevStatus := state.LastStatus
		evID := fmt.Sprintf("collab:status:%s:%s:%d", iterID, statusFP, nowMs)
		m.publishBestEffort(ctx, EventStatusChanged, iterID, evID, map[string]any{
			"iterationId": iterID,
			"previous":    prevStatus,
			"status":      it.Status,
			"summary":     summary,
			"eventSeq":    latestSeq,
			"snapshotAt":  nowMs,
		}, report)
		state.LastStatus = string(it.Status)
		state.LastStatusFingerprint = statusFP
		state.LastStatusEmittedAt = nowMs
		dirty = true
	}

	// 2. decision.needed: deduplicated by sorted pending decision fingerprint + cooldown.
	if len(decisions) > 0 {
		parts := make([]string, 0, len(decisions))
		for _, d := range decisions {
			parts = append(parts, d.Kind+":"+d.RefID)
		}
		decFP := hashStrings(parts...)
		if decFP != state.LastDecisionFingerprint || nowMs-state.LastDecisionEmittedAt >= m.decisionCooldown.Milliseconds() {
			evID := fmt.Sprintf("collab:decision:%s:%s:%d", iterID, decFP, nowMs)
			m.publishBestEffort(ctx, EventDecisionNeeded, iterID, evID, map[string]any{
				"iterationId":      iterID,
				"status":           it.Status,
				"pendingDecisions": decisions,
				"count":            len(decisions),
				"eventSeq":         latestSeq,
				"snapshotAt":       nowMs,
			}, report)
			state.LastDecisionFingerprint = decFP
			state.LastDecisionEmittedAt = nowMs
			dirty = true
		}
	} else if state.LastDecisionFingerprint != "" {
		state.LastDecisionFingerprint = ""
		dirty = true
	}

	// 3. completed: emitted at most once when iteration reaches completed or terminated.
	if (it.Status == domain.IterationCompleted || it.Status == domain.IterationTerminated) && state.CompletedEmittedAt == 0 {
		evID := fmt.Sprintf("collab:completed:%s:%s", iterID, it.Status)
		m.publishBestEffort(ctx, EventCompleted, iterID, evID, map[string]any{
			"iterationId": iterID,
			"status":      it.Status,
			"summary":     summary,
			"eventSeq":    latestSeq,
			"snapshotAt":  nowMs,
		}, report)
		state.CompletedEmittedAt = nowMs
		dirty = true
	}

	// 4. stalled: emitted when running with unfinished work and no progress past threshold,
	// with anti-spam cooldown per progress watermark.
	stalled, stalledForMs := m.checkStallInfo(ctx, it, tasks)
	if stalled {
		newStallPeriod := state.LastStalledForProgress != state.LastProgressAt
		cooldownElapsed := nowMs-state.LastStalledEmittedAt >= m.stallCooldown.Milliseconds()
		if newStallPeriod || cooldownElapsed {
			evID := fmt.Sprintf("collab:stalled:%s:%d:%d", iterID, state.LastProgressAt, nowMs)
			m.publishBestEffort(ctx, EventStalled, iterID, evID, map[string]any{
				"iterationId":    iterID,
				"status":         it.Status,
				"lastProgressAt": state.LastProgressAt,
				"stalledForMs":   stalledForMs,
				"summary":        summary,
				"eventSeq":       latestSeq,
				"snapshotAt":     nowMs,
			}, report)
			state.LastStalledEmittedAt = nowMs
			state.LastStalledForProgress = state.LastProgressAt
			dirty = true
		}
	}

	if dirty {
		_ = m.store.UpsertCollabEventState(ctx, state)
	}
	return report, nil
}

// EvaluateAll runs EvaluateEvents across all existing iterations.
func (m *Manager) EvaluateAll(ctx context.Context) ([]EventEvalReport, error) {
	summaries, err := m.store.ListIterationSummaries(ctx, "")
	if err != nil {
		return nil, err
	}
	reports := make([]EventEvalReport, 0, len(summaries))
	for _, s := range summaries {
		rep, err := m.EvaluateEvents(ctx, s.ID)
		if err != nil {
			continue
		}
		reports = append(reports, *rep)
	}
	return reports, nil
}

func (m *Manager) publishBestEffort(
	ctx context.Context,
	eventName, iterationID, eventID string,
	data any,
	report *EventEvalReport,
) {
	report.EmittedEvents = append(report.EmittedEvents, eventName)
	if m.events == nil {
		return
	}
	pctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	if _, err := m.events.PublishServiceEvent(pctx, gatewayplugin.ServicePublishParams{
		Service: ServiceID,
		Event:   eventName,
		Object:  iterationID,
		ID:      eventID,
		Data:    data,
	}); err != nil {
		report.PublishErrors++
	}
}
