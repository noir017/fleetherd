package nongitlanding

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

const (
	// MissingGatewaySidebarCollapseRPC documents the generic gateway RPC needed to hide/collapse
	// a completed managed work-session topic from the WebUI sidebar while keeping history queryable.
	MissingGatewaySidebarCollapseRPC = "topics.set-visibility"
)

func (m *Manager) SetCollapsePolicy(ctx context.Context, in SetCollapsePolicyInput) (store.SessionCollapsePolicy, error) {
	in.IterationID = strings.TrimSpace(in.IterationID)
	if in.IterationID == "" {
		return store.SessionCollapsePolicy{}, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	cur, err := m.store.GetSessionCollapsePolicy(ctx, in.IterationID)
	if err != nil {
		return store.SessionCollapsePolicy{}, err
	}
	if in.Enabled != nil {
		cur.Enabled = *in.Enabled
	}
	if in.DelaySeconds != nil {
		if *in.DelaySeconds < 0 {
			return store.SessionCollapsePolicy{}, fmt.Errorf("%w: delaySeconds must be >= 0", ErrInvalidInput)
		}
		cur.DelaySeconds = *in.DelaySeconds
	}
	cur.UpdatedBy = strings.TrimSpace(in.Actor)
	cur.UpdatedAt = m.now().UnixMilli()
	return m.store.UpsertSessionCollapsePolicy(ctx, cur)
}

func (m *Manager) GetCollapsePolicy(ctx context.Context, iterationID string) (store.SessionCollapsePolicy, error) {
	iterationID = strings.TrimSpace(iterationID)
	if iterationID == "" {
		return store.SessionCollapsePolicy{}, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	return m.store.GetSessionCollapsePolicy(ctx, iterationID)
}

func (m *Manager) ListCollapseStates(ctx context.Context, iterationID, status string) ([]store.SessionCollapseState, error) {
	iterationID = strings.TrimSpace(iterationID)
	if iterationID == "" {
		return nil, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	return m.store.ListSessionCollapseStates(ctx, iterationID, strings.TrimSpace(status))
}

func (m *Manager) markSessionExempt(ctx context.Context, iterationID, taskID string, attemptNo int, reason string) (store.SessionCollapseState, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	topicID := ""
	if sess, err := m.store.GetAttemptSession(ctx, iterationID, taskID, attemptNo); err == nil {
		topicID = sess.TopicID
	}
	now := m.now().UnixMilli()
	return m.store.UpsertSessionCollapseState(ctx, store.SessionCollapseState{
		IterationID:  iterationID,
		TaskID:       taskID,
		AttemptNo:    attemptNo,
		TopicID:      topicID,
		Status:       store.SessionCollapseStatusExempt,
		ExemptReason: reason,
		UpdatedAt:    now,
	})
}

// ScheduleOrCollapseSession evaluates a task attempt's work session upon completion/acceptance.
// Abnormal, waiting-for-human, and human-taken-over sessions remain visible (exempt).
// Eligible completed sessions collapse immediately when delaySeconds == 0, or are queued for delayed sweep.
func (m *Manager) ScheduleOrCollapseSession(
	ctx context.Context,
	iterationID, taskID string,
	attemptNo int,
	actor string,
) (store.SessionCollapseState, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	sess, err := m.store.GetAttemptSession(ctx, iterationID, taskID, attemptNo)
	if errors.Is(err, domain.ErrNotFound) {
		return store.SessionCollapseState{}, domain.ErrNotFound
	}
	if err != nil {
		return store.SessionCollapseState{}, err
	}

	task, err := m.store.GetTask(ctx, iterationID, taskID)
	if err != nil {
		return store.SessionCollapseState{}, err
	}

	policy, err := m.store.GetSessionCollapsePolicy(ctx, iterationID)
	if err != nil {
		return store.SessionCollapseState{}, err
	}

	now := m.now().UnixMilli()
	completedAt := sess.FinishedAt
	if completedAt == 0 {
		completedAt = now
	}

	if exemptReason := m.evaluateExemptionLocked(ctx, task, sess, policy); exemptReason != "" {
		return m.store.UpsertSessionCollapseState(ctx, store.SessionCollapseState{
			IterationID:  iterationID,
			TaskID:       taskID,
			AttemptNo:    attemptNo,
			TopicID:      sess.TopicID,
			Status:       store.SessionCollapseStatusExempt,
			ExemptReason: exemptReason,
			CompletedAt:  completedAt,
			UpdatedAt:    now,
		})
	}

	collapseAfter := now + int64(policy.DelaySeconds)*1000
	state := store.SessionCollapseState{
		IterationID:     iterationID,
		TaskID:          taskID,
		AttemptNo:       attemptNo,
		TopicID:         sess.TopicID,
		Status:          store.SessionCollapseStatusPending,
		CompletedAt:     completedAt,
		CollapseAfterAt: collapseAfter,
		UpdatedAt:       now,
	}
	if policy.DelaySeconds == 0 {
		return m.executeCollapseLocked(ctx, state, actor)
	}
	return m.store.UpsertSessionCollapseState(ctx, state)
}

// SweepDueCollapses collapses all pending completed work sessions whose delay has elapsed,
// re-checking exemption rules (including live human takeover) right before closing.
func (m *Manager) SweepDueCollapses(ctx context.Context, iterationID string) (CollapseSweepResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	var res CollapseSweepResult
	res.GatewaySidebar.Supported = false
	res.GatewaySidebar.MissingGatewayRPC = MissingGatewaySidebarCollapseRPC
	res.GatewaySidebar.CurrentFallbackRPC = gatewayplugin.MethodTopicsClose

	now := m.now().UnixMilli()
	due, err := m.store.ListDueSessionCollapses(ctx, now, strings.TrimSpace(iterationID))
	if err != nil {
		return res, err
	}
	res.Checked = len(due)

	for _, st := range due {
		task, terr := m.store.GetTask(ctx, st.IterationID, st.TaskID)
		if terr != nil {
			res.Errors = append(res.Errors, fmt.Sprintf("%s/%s#a%d: %v", st.IterationID, st.TaskID, st.AttemptNo, terr))
			continue
		}
		sess, serr := m.store.GetAttemptSession(ctx, st.IterationID, st.TaskID, st.AttemptNo)
		if serr != nil {
			res.Errors = append(res.Errors, fmt.Sprintf("%s/%s#a%d: %v", st.IterationID, st.TaskID, st.AttemptNo, serr))
			continue
		}
		policy, perr := m.store.GetSessionCollapsePolicy(ctx, st.IterationID)
		if perr != nil {
			res.Errors = append(res.Errors, fmt.Sprintf("%s/%s#a%d: %v", st.IterationID, st.TaskID, st.AttemptNo, perr))
			continue
		}

		if exemptReason := m.evaluateExemptionLocked(ctx, task, sess, policy); exemptReason != "" {
			st.Status = store.SessionCollapseStatusExempt
			st.ExemptReason = exemptReason
			st.UpdatedAt = now
			saved, uerr := m.store.UpsertSessionCollapseState(ctx, st)
			if uerr != nil {
				res.Errors = append(res.Errors, fmt.Sprintf("%s/%s#a%d: %v", st.IterationID, st.TaskID, st.AttemptNo, uerr))
				continue
			}
			res.Exempted = append(res.Exempted, saved)
			continue
		}

		saved, cerr := m.executeCollapseLocked(ctx, st, "system:session_collapse")
		if cerr != nil {
			res.Errors = append(res.Errors, fmt.Sprintf("%s/%s#a%d: %v", st.IterationID, st.TaskID, st.AttemptNo, cerr))
			continue
		}
		if saved.Status == store.SessionCollapseStatusExempt {
			res.Exempted = append(res.Exempted, saved)
		} else {
			res.Collapsed = append(res.Collapsed, saved)
		}
	}
	return res, nil
}

func (m *Manager) evaluateExemptionLocked(
	ctx context.Context,
	task domain.Task,
	sess store.AttemptSession,
	policy store.SessionCollapsePolicy,
) string {
	if !policy.Enabled {
		return store.SessionCollapseExemptDisabled
	}
	if sess.ControlStatus == string(gatewayplugin.TopicControlStatusTakenOver) || sess.State == store.SessionStateTakenOver {
		return store.SessionCollapseExemptHumanTakenOver
	}
	if sess.ControlStatus == string(gatewayplugin.TopicControlStatusPaused) || sess.State == store.SessionStatePaused {
		return store.SessionCollapseExemptWaitingHuman
	}
	if task.Status == domain.TaskPendingAccept || task.Status == domain.TaskPendingApproval {
		return store.SessionCollapseExemptWaitingHuman
	}
	if sess.State == store.SessionStateFailed || sess.State == store.SessionStateStopped {
		return store.SessionCollapseExemptAbnormal
	}
	if task.Status == domain.TaskFailed || task.Status == domain.TaskBlocked || task.Status == domain.TaskReopened {
		return store.SessionCollapseExemptAbnormal
	}
	if !sess.State.IsTerminal() {
		return store.SessionCollapseExemptActive
	}
	// Live check against gateway topic control status so mid-delay human takeover is never collapsed.
	if m.topics != nil && strings.TrimSpace(sess.TopicID) != "" {
		if got, err := m.topics.GetTopic(ctx, gatewayplugin.GetTopicParams{TopicID: sess.TopicID}); err == nil {
			switch got.Topic.ControlStatus {
			case gatewayplugin.TopicControlStatusTakenOver:
				return store.SessionCollapseExemptHumanTakenOver
			case gatewayplugin.TopicControlStatusPaused:
				return store.SessionCollapseExemptWaitingHuman
			}
		}
	}
	return ""
}

func (m *Manager) executeCollapseLocked(
	ctx context.Context,
	st store.SessionCollapseState,
	actor string,
) (store.SessionCollapseState, error) {
	now := m.now().UnixMilli()
	gwClosed := false
	if m.topics != nil && strings.TrimSpace(st.TopicID) != "" {
		res, err := m.topics.CloseTopic(ctx, gatewayplugin.CloseTopicParams{
			OperationID: fmt.Sprintf("c8c-collapse-%s-%s-a%d", st.IterationID, st.TaskID, st.AttemptNo),
			TopicID:     st.TopicID,
		})
		if err != nil {
			// If the gateway denied close because a human took over, exempt and keep visible.
			if strings.Contains(strings.ToLower(err.Error()), "taken over") ||
				strings.Contains(strings.ToLower(err.Error()), "control_blocked") {
				st.Status = store.SessionCollapseStatusExempt
				st.ExemptReason = store.SessionCollapseExemptHumanTakenOver
				st.UpdatedAt = now
				return m.store.UpsertSessionCollapseState(ctx, st)
			}
			return store.SessionCollapseState{}, err
		}
		gwClosed = res.Closed
	}

	st.Status = store.SessionCollapseStatusCollapsed
	st.ExemptReason = ""
	st.CollapsedAt = now
	st.GatewayClosed = gwClosed
	// Gateway currently exposes topics.close (releases live agent, preserves history) but does not yet
	// expose a generic topics.set-visibility / sidebar-collapse RPC for plugin work sessions.
	st.SidebarCollapsePendingGatewayAPI = true
	st.UpdatedAt = now

	saved, err := m.store.UpsertSessionCollapseState(ctx, st)
	if err != nil {
		return store.SessionCollapseState{}, err
	}

	payloadBytes, _ := json.Marshal(map[string]any{
		"topicId":                          saved.TopicID,
		"gatewayClosed":                    saved.GatewayClosed,
		"sidebarCollapsePendingGatewayApi": saved.SidebarCollapsePendingGatewayAPI,
		"missingGatewayRpc":                MissingGatewaySidebarCollapseRPC,
	})
	_, _ = m.store.AppendEvent(ctx, domain.Event{
		EventID:     fmt.Sprintf("ev-collapse-%s-%s-a%d-%d", saved.IterationID, saved.TaskID, saved.AttemptNo, now),
		IterationID: saved.IterationID,
		TaskID:      saved.TaskID,
		AttemptNo:   saved.AttemptNo,
		Kind:        "session.collapsed",
		Actor:       actor,
		PayloadJSON: string(payloadBytes),
		CreatedAt:   now,
	})
	return saved, nil
}
