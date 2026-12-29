package permissions

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/topicsclient"
)

// Manager tracks gateway tool-permission waits for iteration work sessions.
// It is strictly read-only with respect to permission approval: only a human clicking
// the gateway permission card approves or denies a tool call.
type Manager struct {
	mu     sync.Mutex
	store  *store.Store
	topics topicsclient.Client
	waker  SchedulerWaker
	now    func() int64
	mode   string
}

// NewManager creates a permission-wait coordinator for iteration work sessions.
func NewManager(deps Dependencies) *Manager {
	nowFn := deps.Now
	if nowFn == nil {
		nowFn = func() int64 { return time.Now().UnixMilli() }
	}
	mode := ReviewModeHumanOnly
	if deps.DutyReview != nil && strings.TrimSpace(deps.DutyReview.Mode()) != "" {
		mode = strings.TrimSpace(deps.DutyReview.Mode())
	}
	return &Manager{
		store:  deps.Store,
		topics: deps.Topics,
		waker:  deps.Waker,
		now:    nowFn,
		mode:   mode,
	}
}

// HandleTopicEvent handles read-only gateway.topics permission events.
func (m *Manager) HandleTopicEvent(ctx context.Context, ev gatewayplugin.PluginEvent) (bool, error) {
	if ev.Source != "" && ev.Source != gatewayplugin.EventSourceGatewayTopics {
		return false, nil
	}
	switch ev.Type {
	case gatewayplugin.EventTopicPermissionWaiting:
		var pending gatewayplugin.TopicPermissionPending
		if err := json.Unmarshal(ev.Data, &pending); err != nil {
			return true, fmt.Errorf("decode %s: %w", ev.Type, err)
		}
		if pending.TopicID == "" {
			pending.TopicID = ev.Object
		}
		return true, m.HandlePermissionWaiting(ctx, pending)

	case gatewayplugin.EventTopicPermissionResolved:
		var resolved gatewayplugin.TopicPermissionResolution
		if err := json.Unmarshal(ev.Data, &resolved); err != nil {
			return true, fmt.Errorf("decode %s: %w", ev.Type, err)
		}
		if resolved.TopicID == "" {
			resolved.TopicID = ev.Object
		}
		return true, m.HandlePermissionResolved(ctx, resolved)

	default:
		return false, nil
	}
}

// HandlePermissionWaiting records that a work session is waiting on a human permission card,
// marks the task blocked ("waiting for human"), yields its concurrency slot, and wakes the scheduler.
func (m *Manager) HandlePermissionWaiting(ctx context.Context, pending gatewayplugin.TopicPermissionPending) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.handleWaitingLocked(ctx, pending)
}

func (m *Manager) handleWaitingLocked(ctx context.Context, pending gatewayplugin.TopicPermissionPending) error {
	if strings.TrimSpace(pending.TopicID) == "" || strings.TrimSpace(pending.RequestID) == "" {
		return nil
	}
	sess, err := m.store.GetAttemptSessionByTopicID(ctx, pending.TopicID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return nil
		}
		return err
	}
	if sess.State.IsTerminal() {
		return nil
	}
	it, err := m.store.GetIteration(ctx, sess.IterationID)
	if err != nil {
		return err
	}
	if it.Status == domain.IterationTerminated {
		return nil
	}

	agentID := pending.AgentID
	if agentID == "" {
		agentID = sess.AgentID
	}
	_, _, err = m.store.RecordPermissionWaiting(ctx, store.PermissionWait{
		RequestID:   pending.RequestID,
		IterationID: sess.IterationID,
		TaskID:      sess.TaskID,
		AttemptNo:   sess.AttemptNo,
		TopicID:     sess.TopicID,
		TurnID:      pending.TurnID,
		AgentID:     agentID,
		Summary:     pending.Summary,
		ReviewMode:  m.mode,
		AskedAt:     pending.AskedAt,
		ExpiresAt:   pending.ExpiresAt,
	})
	if err != nil {
		return err
	}

	slotYielded, err := m.yieldSlotAndBlockTask(ctx, sess, pending.RequestID, WaitReasonWaitingPermission)
	if err != nil {
		return err
	}
	if slotYielded && m.waker != nil {
		_ = m.waker.WakeIteration(ctx, sess.IterationID, "permission_waiting_slot_yielded")
	}
	return nil
}

// HandlePermissionResolved updates the persisted permission wait and transitions the task:
//   - approved: returns task to running so the work session continues automatically.
//   - denied/timeout/unavailable/cancelled: keeps task in blocked ("waiting for human") with clear
//     explanation and retry guidance, without counting rework or failing over to another agent.
func (m *Manager) HandlePermissionResolved(ctx context.Context, resolved gatewayplugin.TopicPermissionResolution) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.handleResolvedLocked(ctx, resolved)
}

func (m *Manager) handleResolvedLocked(ctx context.Context, resolved gatewayplugin.TopicPermissionResolution) error {
	if strings.TrimSpace(resolved.RequestID) == "" {
		return nil
	}
	var iterID, taskID, topicID, agentID string
	var attemptNo int
	existing, err := m.store.GetPermissionWait(ctx, resolved.RequestID)
	if err == nil {
		iterID, taskID, attemptNo = existing.IterationID, existing.TaskID, existing.AttemptNo
		topicID, agentID = existing.TopicID, existing.AgentID
	} else if errors.Is(err, domain.ErrNotFound) {
		if strings.TrimSpace(resolved.TopicID) == "" {
			return nil
		}
		sess, sErr := m.store.GetAttemptSessionByTopicID(ctx, resolved.TopicID)
		if sErr != nil {
			if errors.Is(sErr, domain.ErrNotFound) {
				return nil
			}
			return sErr
		}
		iterID, taskID, attemptNo = sess.IterationID, sess.TaskID, sess.AttemptNo
		topicID, agentID = sess.TopicID, sess.AgentID
	} else {
		return err
	}

	if resolved.AgentID != "" {
		agentID = resolved.AgentID
	}
	summary := resolved.Summary
	if summary == "" && existing.Summary != "" {
		summary = existing.Summary
	}
	if summary == "" {
		summary = "tool permission request"
	}

	status, waitReason, guidance := mapResolvedOutcome(resolved.Outcome, summary, resolved.Reason)
	// Reconcile came by after the answer and before the news of it, and found the card gone.
	if err := m.store.UnresolvePermissionWait(ctx, resolved.RequestID, ReasonNoAnswerWhileDown); err != nil {
		return err
	}
	_, changed, err := m.store.ResolvePermissionWait(ctx, store.PermissionWait{
		RequestID:     resolved.RequestID,
		IterationID:   iterID,
		TaskID:        taskID,
		AttemptNo:     attemptNo,
		TopicID:       topicID,
		TurnID:        resolved.TurnID,
		AgentID:       agentID,
		Summary:       summary,
		Status:        status,
		Scope:         string(resolved.Scope),
		Reason:        resolved.Reason,
		RetryGuidance: guidance,
		ReviewMode:    m.mode,
		AskedAt:       resolved.AskedAt,
		ResolvedAt:    resolved.ResolvedAt,
	})
	if err != nil {
		return err
	}
	if !changed {
		return nil
	}

	it, err := m.store.GetIteration(ctx, iterID)
	if err != nil || it.Status == domain.IterationTerminated {
		return err
	}
	// Withdrawn with its turn (stopped, paused): nobody said no, so the session decides how the task goes on.
	if status == store.PermissionWaitApproved || status == store.PermissionWaitCancelled {
		actor := "human"
		if status == store.PermissionWaitCancelled {
			actor = "gateway"
		}
		return m.backToWorkLocked(ctx, iterID, taskID, fmt.Sprintf("evt-perm-%s:%s:%s:%s", status, iterID, taskID, resolved.RequestID), actor)
	}
	task, err := m.store.GetTask(ctx, iterID, taskID)
	if err != nil {
		return err
	}

	// Non-approved outcomes keep the task in blocked ("waiting for human") without counting rework or failing over.
	if claim, cErr := m.store.GetActiveDispatchClaimByTask(ctx, iterID, taskID); cErr == nil {
		_, _, err = m.store.ReleaseDispatchClaim(
			ctx, claim.ID, store.ClaimStateReleased, waitReason, guidance,
			domain.TaskBlocked, waitReason,
			fmt.Sprintf("evt-perm-resolved:%s:%s:%s", iterID, taskID, resolved.RequestID),
			"gateway",
		)
		return err
	}
	if task.Status == domain.TaskRunning || (task.Status == domain.TaskBlocked && task.WaitReason != waitReason) {
		_, err = m.store.UpdateTaskStatus(
			ctx, iterID, taskID, task.Version,
			domain.TaskBlocked, waitReason,
			fmt.Sprintf("evt-perm-blocked:%s:%s:%s", iterID, taskID, resolved.RequestID),
			"gateway",
		)
		return err
	}
	return nil
}

// RetryBlockedTask allows a human actor to explicitly requeue a task blocked on a permission outcome
// (denied, timeout, unavailable, cancelled, or interrupted). Non-human actors are strictly rejected.
func (m *Manager) RetryBlockedTask(ctx context.Context, req RetryRequest) (RetryResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	iterID := strings.TrimSpace(req.IterationID)
	taskID := strings.TrimSpace(req.TaskID)
	actor := strings.TrimSpace(req.Actor)
	if iterID == "" || taskID == "" {
		return RetryResult{}, fmt.Errorf("%w: iterationId and taskId are required", ErrInvalidInput)
	}
	if !isHumanActor(actor) {
		return RetryResult{}, fmt.Errorf("%w: actor %q is not allowed to retry permission-blocked tasks", ErrHumanActorOnly, actor)
	}
	it, err := m.store.GetIteration(ctx, iterID)
	if err != nil {
		return RetryResult{}, err
	}
	if it.Status == domain.IterationTerminated {
		return RetryResult{}, fmt.Errorf("%w: iteration %q is terminated", ErrInvalidInput, iterID)
	}
	task, err := m.store.GetTask(ctx, iterID, taskID)
	if err != nil {
		return RetryResult{}, err
	}
	if task.Status != domain.TaskBlocked || !IsRetryablePermissionWaitReason(task.WaitReason) {
		return RetryResult{}, fmt.Errorf("%w: task %s is %s (%s)", ErrNotRetryableState, taskID, task.Status, task.WaitReason)
	}

	_, err = m.store.UpdateTaskStatus(
		ctx, iterID, taskID, task.Version,
		domain.TaskQueued, "",
		fmt.Sprintf("evt-perm-retry:%s:%s:%d", iterID, taskID, m.now()),
		actor,
	)
	if err != nil {
		return RetryResult{}, err
	}

	woken := false
	if m.waker != nil && it.Status == domain.IterationRunning {
		if wErr := m.waker.WakeIteration(ctx, iterID, "permission_human_retry"); wErr == nil {
			woken = true
		}
	}
	return RetryResult{
		IterationID: iterID,
		TaskID:      taskID,
		Requeued:    true,
		Woken:       woken,
	}, nil
}

// Reconcile synchronizes persisted waiting permissions against live gateway topic state after
// a plugin or gateway restart. It recognizes still-pending cards without re-asking and settles
// orphaned waits without claiming an answer nobody gave.
func (m *Manager) Reconcile(ctx context.Context) (ReconcileReport, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	var report ReconcileReport
	if m.topics == nil {
		return report, nil
	}

	waiting, err := m.store.ListPermissionWaits(ctx, "", "", store.PermissionWaitWaiting)
	if err != nil {
		return report, err
	}
	seenTopics := make(map[string]struct{}, len(waiting))
	for _, w := range waiting {
		report.Checked++
		seenTopics[w.TopicID] = struct{}{}
		if err := m.reconcileWaitingRowLocked(ctx, w, &report); err != nil {
			report.Errors++
		}
	}

	// Also check active attempt sessions in case a topic entered permission-waiting while plugin was down.
	sessions, err := m.store.ListActiveAttemptSessions(ctx)
	if err != nil {
		return report, err
	}
	for _, sess := range sessions {
		if sess.TopicID == "" {
			continue
		}
		if _, already := seenTopics[sess.TopicID]; already {
			continue
		}
		topicRes, tErr := m.topics.GetTopic(ctx, gatewayplugin.GetTopicParams{TopicID: sess.TopicID})
		if tErr != nil {
			report.Errors++
			continue
		}
		if topicRes.Topic.PendingPermission != nil {
			if wErr := m.handleWaitingLocked(ctx, *topicRes.Topic.PendingPermission); wErr != nil {
				report.Errors++
				continue
			}
			report.RecoveredWaiting++
		}
	}
	return report, nil
}

func (m *Manager) reconcileWaitingRowLocked(ctx context.Context, w store.PermissionWait, report *ReconcileReport) error {
	topicRes, err := m.topics.GetTopic(ctx, gatewayplugin.GetTopicParams{TopicID: w.TopicID})
	if err != nil {
		return err
	}
	pending := topicRes.Topic.PendingPermission
	if pending != nil && pending.RequestID == w.RequestID {
		report.StillWaiting++
		sess, sErr := m.store.GetAttemptSession(ctx, w.IterationID, w.TaskID, w.AttemptNo)
		if sErr == nil && !sess.State.IsTerminal() {
			slotYielded, yErr := m.yieldSlotAndBlockTask(ctx, sess, w.RequestID, WaitReasonWaitingPermission)
			if yErr != nil {
				return yErr
			}
			if slotYielded && m.waker != nil {
				_ = m.waker.WakeIteration(ctx, w.IterationID, "permission_reconcile_slot_yielded")
			}
		}
		return nil
	}

	// The card is gone and nobody told how it ended: it went down with the gateway. That is what is written down, never
	// an approval, whatever the session is doing now. The agent asks again when it still needs to.
	report.ResolvedInterrupted++
	_, changed, err := m.store.ResolvePermissionWait(ctx, store.PermissionWait{
		RequestID:     w.RequestID,
		IterationID:   w.IterationID,
		TaskID:        w.TaskID,
		AttemptNo:     w.AttemptNo,
		TopicID:       w.TopicID,
		TurnID:        w.TurnID,
		AgentID:       w.AgentID,
		Summary:       w.Summary,
		Status:        store.PermissionWaitInterrupted,
		Reason:        ReasonNoAnswerWhileDown,
		RetryGuidance: fmt.Sprintf("网关停着时没有结果（%s）：没有人批准，也没有人拒绝。智能体还需要时会重新问。", w.Summary),
		ReviewMode:    m.mode,
		AskedAt:       w.AskedAt,
		ResolvedAt:    m.now(),
	})
	if err != nil || !changed {
		return err
	}
	if pending != nil {
		return m.handleWaitingLocked(ctx, *pending)
	}
	return m.backToWorkLocked(ctx, w.IterationID, w.TaskID, "evt-perm-interrupted:"+w.RequestID, "gateway")
}

// backToWorkLocked returns a task from waiting for an answer to its session, which decides how it goes on.
func (m *Manager) backToWorkLocked(ctx context.Context, iterID, taskID, eventID, actor string) error {
	task, err := m.store.GetTask(ctx, iterID, taskID)
	if err != nil {
		return err
	}
	if task.Status != domain.TaskBlocked || task.WaitReason != WaitReasonWaitingPermission {
		return nil
	}
	_, err = m.store.UpdateTaskStatus(ctx, iterID, taskID, task.Version, domain.TaskRunning, "", eventID, actor)
	return err
}

// Get retrieves a single permission wait by requestId.
func (m *Manager) Get(ctx context.Context, requestID string) (store.PermissionWait, error) {
	if strings.TrimSpace(requestID) == "" {
		return store.PermissionWait{}, fmt.Errorf("%w: requestId is required", ErrInvalidInput)
	}
	return m.store.GetPermissionWait(ctx, requestID)
}

// List returns permission waits filtered by iterationId, optional taskId, and optional status.
func (m *Manager) List(ctx context.Context, iterationID, taskID string, status store.PermissionWaitStatus) ([]store.PermissionWait, error) {
	return m.store.ListPermissionWaits(ctx, iterationID, taskID, status)
}

func (m *Manager) yieldSlotAndBlockTask(
	ctx context.Context,
	sess store.AttemptSession,
	requestID, waitReason string,
) (bool, error) {
	claim, err := m.store.GetActiveDispatchClaimByTask(ctx, sess.IterationID, sess.TaskID)
	if err == nil {
		if claim.AttemptNo == 0 || claim.AttemptNo == sess.AttemptNo {
			_, released, relErr := m.store.ReleaseDispatchClaim(
				ctx, claim.ID, store.ClaimStateReleased,
				waitReason, "",
				domain.TaskBlocked, waitReason,
				fmt.Sprintf("evt-perm-yield:%s:%s:%s", sess.IterationID, sess.TaskID, requestID),
				"plugin:iteration",
			)
			if relErr != nil {
				return false, relErr
			}
			return released, nil
		}
	} else if !errors.Is(err, domain.ErrNotFound) {
		return false, err
	}

	task, tErr := m.store.GetTask(ctx, sess.IterationID, sess.TaskID)
	if tErr != nil {
		return false, tErr
	}
	if task.Status == domain.TaskRunning || (task.Status == domain.TaskBlocked && task.WaitReason != waitReason) {
		_, err = m.store.UpdateTaskStatus(
			ctx, sess.IterationID, sess.TaskID, task.Version,
			domain.TaskBlocked, waitReason,
			fmt.Sprintf("evt-perm-wait:%s:%s:%s", sess.IterationID, sess.TaskID, requestID),
			"plugin:iteration",
		)
		return false, err
	}
	return false, nil
}

func mapResolvedOutcome(
	outcome gatewayplugin.TopicPermissionOutcome,
	summary, reason string,
) (store.PermissionWaitStatus, string, string) {
	switch outcome {
	case gatewayplugin.TopicPermissionOutcomeApproved:
		return store.PermissionWaitApproved, "", ""
	case gatewayplugin.TopicPermissionOutcomeDenied:
		return store.PermissionWaitDenied, WaitReasonPermissionDenied,
			fmt.Sprintf("权限请求已被拒绝（%s）。本次拒绝不计入返工次数，也不会重复询问同一操作；如需重试，请确认后由人工重新入队。", summary)
	case gatewayplugin.TopicPermissionOutcomeTimeout:
		return store.PermissionWaitTimeout, WaitReasonPermissionTimeout,
			fmt.Sprintf("权限审批超时，已按网关规则自动拒绝（%s）。任务保留在「等我」，未计入返工次数也未切换智能体；请确认后由人工重新入队再次执行。", summary)
	case gatewayplugin.TopicPermissionOutcomeUnavailable:
		detail := summary
		if strings.TrimSpace(reason) != "" {
			detail = fmt.Sprintf("%s；原因：%s", summary, strings.TrimSpace(reason))
		}
		return store.PermissionWaitUnavailable, WaitReasonPermissionUnavailable,
			fmt.Sprintf("当前会话无法展示权限卡片，已按网关规则自动拒绝（%s）。请在支持按钮确认的渠道处理后由人工重新入队。", detail)
	case gatewayplugin.TopicPermissionOutcomeCancelled:
		return store.PermissionWaitCancelled, WaitReasonPermissionCancelled,
			fmt.Sprintf("权限请求已随会话取消（%s）。如需继续，请由人工重新入队。", summary)
	default:
		return store.PermissionWaitInterrupted, WaitReasonPermissionInterrupted, buildInterruptedGuidance(summary)
	}
}

func buildInterruptedGuidance(summary string) string {
	return fmt.Sprintf("等待权限期间网关或会话已中断（%s）。为避免重复打扰未自动重发，请确认后由人工重新入队。", summary)
}

func isHumanActor(actor string) bool {
	a := strings.ToLower(strings.TrimSpace(actor))
	if a == "" {
		return false
	}
	if a == "human" || a == "user" || a == "operator" {
		return true
	}
	return strings.HasPrefix(a, "human:") || strings.HasPrefix(a, "user:") || strings.HasPrefix(a, "operator:")
}
