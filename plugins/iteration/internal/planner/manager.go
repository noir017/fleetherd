package planner

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/dag"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/itermemory"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/topicsclient"
)

type Manager struct {
	st     *store.Store
	pr     *planreview.Manager
	mem    *itermemory.Manager
	topics TopicsClient
	sched  SchedulerWaker
	avail  scheduler.AgentAvailabilityProvider
	locale func() string

	mu      sync.Mutex
	iterMus map[string]*sync.Mutex
}

func NewManager(deps Dependencies) *Manager {
	pr := deps.PlanReview
	if pr == nil && deps.Store != nil {
		pr = planreview.NewManager(deps.Store)
	}
	return &Manager{
		st:      deps.Store,
		pr:      pr,
		mem:     deps.Memory,
		topics:  deps.Topics,
		sched:   deps.Scheduler,
		avail:   deps.Availability,
		locale:  deps.Locale,
		iterMus: make(map[string]*sync.Mutex),
	}
}

func (m *Manager) lockIteration(iterationID string) func() {
	m.mu.Lock()
	im, ok := m.iterMus[iterationID]
	if !ok {
		im = &sync.Mutex{}
		m.iterMus[iterationID] = im
	}
	m.mu.Unlock()
	im.Lock()
	return im.Unlock
}

func (m *Manager) SaveConfig(ctx context.Context, cfg store.ManagerConfig) (store.ManagerConfig, error) {
	return m.st.UpsertManagerConfig(ctx, cfg)
}

func (m *Manager) GetConfig(ctx context.Context, iterationID string) (store.ManagerConfig, bool, error) {
	return m.st.GetManagerConfig(ctx, iterationID)
}

func (m *Manager) SetManagerDailyTokenLimit(ctx context.Context, iterationID string, limit int64, actor string) (domain.Iteration, error) {
	return m.st.SetManagerDailyTokenLimit(ctx, iterationID, limit, actor)
}

func (m *Manager) dayKey(tzName string) string {
	now := time.UnixMilli(m.st.NowMs()).UTC()
	if strings.TrimSpace(tzName) != "" && tzName != "UTC" {
		if loc, err := time.LoadLocation(tzName); err == nil {
			now = now.In(loc)
		}
	}
	return now.Format("2006-01-02")
}

func (m *Manager) managerCandidates(ctx context.Context, iterationID string) ([]domain.RoleCandidate, error) {
	all, err := m.st.ListRoleCandidates(ctx, iterationID)
	if err != nil {
		return nil, err
	}
	var candidates []domain.RoleCandidate
	for _, c := range all {
		if c.Role == domain.RoleManager {
			candidates = append(candidates, c)
		}
	}
	return candidates, nil
}

func (m *Manager) selectManagerCandidate(ctx context.Context, iterationID string) (roles.SelectionResult, error) {
	candidates, err := m.managerCandidates(ctx, iterationID)
	if err != nil {
		return roles.SelectionResult{}, err
	}
	if len(candidates) == 0 {
		return roles.SelectionResult{}, fmt.Errorf("%w: no manager role configured for iteration %q", ErrNoManagerCandidate, iterationID)
	}
	var states map[string]roles.AgentAvailability
	if m.avail != nil {
		states, err = m.avail.AgentStates(ctx, iterationID)
		if err != nil {
			return roles.SelectionResult{}, err
		}
	}
	sel, err := roles.SelectCandidate(candidates, states, nil)
	if err != nil {
		return roles.SelectionResult{}, fmt.Errorf("%w: %w", ErrNoManagerCandidate, err)
	}
	return sel, nil
}

// EnsurePrimaryTopic idempotently creates or fetches the iteration's primary topic bound to manager tools.
func (m *Manager) EnsurePrimaryTopic(ctx context.Context, req EnsureTopicRequest) (EnsureTopicResult, error) {
	if strings.TrimSpace(req.IterationID) == "" {
		return EnsureTopicResult{}, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	if m.topics == nil {
		return EnsureTopicResult{}, ErrTopicsUnavailable
	}
	unlock := m.lockIteration(req.IterationID)
	defer unlock()
	return m.ensurePrimaryTopicLocked(ctx, req)
}

func (m *Manager) ensurePrimaryTopicLocked(ctx context.Context, req EnsureTopicRequest) (EnsureTopicResult, error) {
	it, err := m.st.GetIteration(ctx, req.IterationID)
	if err != nil {
		return EnsureTopicResult{}, err
	}
	cfg, _, err := m.st.GetManagerConfig(ctx, req.IterationID)
	if err != nil {
		return EnsureTopicResult{}, err
	}

	if existing, err := m.st.GetManagerSession(ctx, req.IterationID); err == nil {
		return EnsureTopicResult{Session: existing, Created: false}, nil
	} else if !errors.Is(err, domain.ErrNotFound) {
		return EnsureTopicResult{}, err
	}

	sel, err := m.selectManagerCandidate(ctx, req.IterationID)
	if err != nil {
		return EnsureTopicResult{}, err
	}

	platform := strings.TrimSpace(req.Platform)
	if platform == "" {
		platform = cfg.Platform
	}
	channel := strings.TrimSpace(req.Channel)
	if channel == "" {
		channel = cfg.Channel
	}
	cwd := strings.TrimSpace(req.Cwd)
	if cwd == "" {
		cwd = cfg.Cwd
	}

	topicTitle := fmt.Sprintf("Iteration: %s", it.Title)
	if m.locale != nil && m.locale() == "zh-CN" {
		topicTitle = fmt.Sprintf("迭代：%s", it.Title)
	}
	topicKey := PrimaryTopicKey(req.IterationID)
	ensured, err := m.topics.EnsureTopic(ctx, gatewayplugin.EnsureTopicParams{
		OperationID: "manager-ensure:" + req.IterationID,
		Key:         topicKey,
		Role:        gatewayplugin.ManagedTopicRolePrimary,
		AgentID:     sel.Candidate.AgentID,
		Platform:    platform,
		Channel:     channel,
		Title:       topicsclient.TruncateTitle(topicTitle),
		Cwd:         cwd,
		Model:       sel.Candidate.Model,
		Effort:      sel.Candidate.Thinking,
		Tools:       append([]string(nil), BoundManagerTools...),
	})
	if err != nil {
		return EnsureTopicResult{}, fmt.Errorf("ensure primary topic: %w", err)
	}

	controlStatus := string(ensured.Topic.ControlStatus)
	if controlStatus == "" {
		controlStatus = "active"
	}
	gen := ensured.Topic.Generation
	if gen <= 0 {
		gen = 1
	}

	sess, err := m.st.UpsertManagerSession(ctx, store.ManagerSession{
		IterationID:   req.IterationID,
		TopicID:       ensured.Topic.TopicID,
		TopicKey:      topicKey,
		AgentID:       sel.Candidate.AgentID,
		Model:         sel.Candidate.Model,
		Thinking:      sel.Candidate.Thinking,
		ControlStatus: controlStatus,
		Generation:    gen,
	})
	if err != nil {
		return EnsureTopicResult{}, err
	}
	if tid := strings.TrimSpace(ensured.Topic.TopicID); tid != "" {
		if dcfg, ok, dErr := m.st.GetDispatchConfig(ctx, req.IterationID); dErr == nil && ok && strings.TrimSpace(dcfg.ParentTopicID) == "" {
			dcfg.ParentTopicID = tid
			_, _ = m.st.SaveDispatchConfig(ctx, dcfg)
		}
	}
	return EnsureTopicResult{Session: sess, Created: ensured.Created}, nil
}

// bindSelectedManager has the primary topic go to whom the iteration's settings choose now, before anything is sent
// there: the person may have changed the main agent or its model since the session was made, and from then on only
// that agent's calls are taken as the main agent's.
func (m *Manager) bindSelectedManager(ctx context.Context, sess store.ManagerSession) (store.ManagerSession, error) {
	sel, err := m.selectManagerCandidate(ctx, sess.IterationID)
	c := sel.Candidate
	if errors.Is(err, roles.ErrNoAvailableCandidate) {
		// Nobody it may ask is free: it is asked all the same, as before, and a turn that comes to nothing is tried again
		// with the backoff of retry_backoff, instead of the planning stopping until somebody looks.
		c, err = m.boundOrFirstManager(ctx, sess)
	}
	if err != nil {
		return sess, err
	}
	if c.AgentID == sess.AgentID && c.Model == sess.Model && c.Thinking == sess.Thinking {
		return sess, nil
	}
	sess.AgentID, sess.Model, sess.Thinking = c.AgentID, c.Model, c.Thinking
	return m.st.SaveManagerSession(ctx, sess)
}

// boundOrFirstManager is the candidate the primary topic is bound to, as the person has it now, or else their first.
func (m *Manager) boundOrFirstManager(ctx context.Context, sess store.ManagerSession) (domain.RoleCandidate, error) {
	candidates, err := m.managerCandidates(ctx, sess.IterationID)
	if err != nil {
		return domain.RoleCandidate{}, err
	}
	if len(candidates) == 0 {
		return domain.RoleCandidate{}, fmt.Errorf("%w: no manager role configured for iteration %q", ErrNoManagerCandidate, sess.IterationID)
	}
	for _, c := range candidates {
		if c.AgentID == sess.AgentID {
			return c, nil
		}
	}
	return candidates[0], nil
}

// TriggerPlan wakes the manager to decompose a goal or re-plan when tasks/edges/direction changed.
func (m *Manager) TriggerPlan(ctx context.Context, req TriggerRequest) (TriggerResult, error) {
	return m.trigger(ctx, RunKindDecompose, req)
}

// TriggerGoalCheck wakes the manager to verify whether the goal is achieved with evidence.
func (m *Manager) TriggerGoalCheck(ctx context.Context, req TriggerRequest) (TriggerResult, error) {
	return m.trigger(ctx, RunKindGoalCheck, req)
}

// TriggerExplore wakes the manager to find additional tasks strictly within direction and scope
// only when ready tasks fall below the configured threshold and backoff has elapsed.
func (m *Manager) TriggerExplore(ctx context.Context, req TriggerRequest) (TriggerResult, error) {
	return m.trigger(ctx, RunKindExplore, req)
}

func (m *Manager) trigger(ctx context.Context, runKind string, req TriggerRequest) (TriggerResult, error) {
	if strings.TrimSpace(req.IterationID) == "" {
		return TriggerResult{}, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	if m.topics == nil {
		return TriggerResult{}, ErrTopicsUnavailable
	}
	unlock := m.lockIteration(req.IterationID)
	defer unlock()
	return m.invokeManagerLocked(ctx, runKind, req, nil)
}

func (m *Manager) invokeManagerLocked(
	ctx context.Context,
	runKind string,
	req TriggerRequest,
	inbound *store.ManagerInboundMessage,
) (TriggerResult, error) {
	res := TriggerResult{
		IterationID: req.IterationID,
		RunKind:     runKind,
	}

	it, err := m.st.GetIteration(ctx, req.IterationID)
	if err != nil {
		return res, err
	}
	res.PlanFingerprint = it.PlanFingerprint

	if it.Status == domain.IterationCompleted || it.Status == domain.IterationTerminated ||
		it.Status == domain.IterationPausedImmediate {
		res.Skipped = true
		res.SkipReason = "iteration_" + string(it.Status)
		return res, nil
	}

	cfg, _, err := m.st.GetManagerConfig(ctx, req.IterationID)
	if err != nil {
		return res, err
	}

	ensured, err := m.ensurePrimaryTopicLocked(ctx, EnsureTopicRequest{IterationID: req.IterationID})
	if err != nil {
		return res, err
	}
	sess := ensured.Session
	res.TopicID = sess.TopicID
	res.AgentID = sess.AgentID
	res.Generation = sess.Generation

	// Respect B3 topic control state: paused, taken_over, terminated.
	if sess.ControlStatus == "paused" || sess.ControlStatus == "taken_over" || sess.ControlStatus == "terminated" {
		res.Skipped = true
		res.SkipReason = "topic_" + sess.ControlStatus
		return res, nil
	}

	// Goal already achieved: stop supplementing (both decompose and explore).
	if sess.GoalAchieved && (runKind == RunKindDecompose || runKind == RunKindExplore || runKind == RunKindGoalCheck) {
		res.Skipped = true
		res.SkipReason = "goal_already_achieved"
		return res, nil
	}

	tasks, err := m.st.ListTasks(ctx, req.IterationID)
	if err != nil {
		return res, err
	}
	edges, err := m.st.ListEdges(ctx, req.IterationID)
	if err != nil {
		return res, err
	}
	ready := dag.ComputeReady(tasks, edges).Ready
	res.ReadyTaskCount = len(ready)

	// I12 exploration pre-checks: enabled, ready-task threshold, exponential backoff.
	if runKind == RunKindExplore {
		if !cfg.ExploreEnabled {
			res.Skipped = true
			res.SkipReason = "explore_disabled"
			return res, nil
		}
		if len(ready) >= cfg.ExploreMinReadyTasks {
			res.Skipped = true
			res.SkipReason = "ready_tasks_sufficient"
			return res, nil
		}
		now := m.st.NowMs()
		if !req.Force && sess.ExploreNextAllowedAt > now {
			res.Skipped = true
			res.SkipReason = "explore_backoff_active"
			res.NextAllowedAt = sess.ExploreNextAllowedAt
			return res, nil
		}
		// It has looked at exactly this plan already, and what it found waits for a person.
		if next := sess.ExploreLastRunAt + cfg.ExploreBaseIntervalMs; !req.Force && inbound == nil && next > now &&
			it.LastPlannedFingerprint != "" && it.LastPlannedFingerprint == it.PlanFingerprint {
			res.Skipped = true
			res.SkipReason = "explore_backoff_active"
			res.NextAllowedAt = next
			return res, nil
		}
	}

	var again *askAgain
	if runKind == RunKindDecompose || runKind == RunKindGoalCheck && !req.Force {
		if again, err = m.whatToAskAgain(ctx, it); err != nil {
			return res, err
		}
		if again != nil {
			runKind = RunKindDecompose
			res.RunKind = runKind
		}
	}

	// Invariant 2: Skip calling manager when direction, tasks, and dependencies are unchanged
	// (unless a human inbound message arrived, Force is set, or there is something to ask again).
	pendingInbounds, err := m.st.ListPendingInboundMessages(ctx, req.IterationID)
	if err != nil {
		return res, err
	}
	if (runKind == RunKindDecompose || runKind == RunKindGoalCheck) && again == nil && !req.Force && inbound == nil && len(pendingInbounds) == 0 {
		if it.LastPlannedFingerprint != "" && it.LastPlannedFingerprint == it.PlanFingerprint {
			res.Skipped = true
			res.SkipReason = "plan_unchanged"
			return res, nil
		}
	}

	// Turns that came to nothing are tried again ever more rarely: nobody else keeps a failing agent from being
	// called all night.
	if !req.Force && inbound == nil && len(pendingInbounds) == 0 && sess.ActiveTurnID == "" {
		n, last, err := m.st.CountManagerInvocationsSince(ctx, req.IterationID, runKind, it.LastPlannedAt)
		if err != nil {
			return res, err
		}
		if n > 0 {
			wait := min(time.Minute<<min(n-1, 6), time.Hour)
			if next := last + wait.Milliseconds(); next > m.st.NowMs() {
				res.Skipped = true
				res.SkipReason = "retry_backoff"
				res.NextAllowedAt = next
				return res, nil
			}
		}
	}

	// Invariant 3: Separate manager daily token limit (blocks only manager, never workers).
	dayKey := m.dayKey(cfg.Timezone)
	usedTokens, err := m.st.SumDailyUsage(ctx, req.IterationID, domain.UsageScopeManager, dayKey)
	if err != nil {
		return res, err
	}
	res.DailyUsageTokens = usedTokens
	res.DailyLimitTokens = it.ManagerDailyTokenLimit
	if it.ManagerDailyTokenLimit > 0 && usedTokens >= it.ManagerDailyTokenLimit {
		res.Skipped = true
		res.SkipReason = "manager_daily_token_limit_reached"
		return res, nil
	}

	// Invariant 1: Single-active-planner lease via C3c lease table.
	leaseSessionID := strings.TrimSpace(req.PlannerSessionID)
	if leaseSessionID == "" {
		leaseSessionID = fmt.Sprintf("manager:%s:gen%d", sess.TopicID, sess.Generation)
	}
	if sess.ActiveTurnID != "" {
		leaseStatus, _ := m.st.GetPlannerLease(ctx, req.IterationID)
		if leaseStatus.Active {
			res.Skipped = true
			res.SkipReason = "planner_lease_held"
			res.LeaseHeldBy = leaseStatus.SessionID
			return res, nil
		}
		// Previous lease expired (stale turn crashed); allow takeover below.
		sess.ActiveTurnID = ""
		sess.ActiveRunKind = ""
		sess.ActiveLeaseToken = ""
	}

	leaseTTL := time.Duration(cfg.LeaseTTLMs) * time.Millisecond
	lease, err := m.st.AcquirePlannerLease(ctx, req.IterationID, leaseSessionID, leaseTTL)
	if err != nil {
		if errors.Is(err, store.ErrPlannerLeaseHeld) {
			status, _ := m.st.GetPlannerLease(ctx, req.IterationID)
			res.Skipped = true
			res.SkipReason = "planner_lease_held"
			res.LeaseHeldBy = status.SessionID
			return res, nil
		}
		return res, err
	}
	res.LeaseToken = lease.Token

	if sess, err = m.bindSelectedManager(ctx, sess); err != nil {
		_, _ = m.st.ReleasePlannerLease(ctx, req.IterationID, leaseSessionID, lease.Token)
		return res, err
	}
	res.AgentID = sess.AgentID

	// Ensure bound manager tools are attached on the primary topic.
	if _, toolErr := m.topics.SetTopicTools(ctx, gatewayplugin.SetTopicToolsParams{
		OperationID: fmt.Sprintf("manager-tools:%s:g%d:%d", req.IterationID, sess.Generation, m.st.NowMs()),
		TopicID:     sess.TopicID,
		Tools:       append([]string(nil), BoundManagerTools...),
	}); toolErr != nil {
		_, _ = m.st.ReleasePlannerLease(ctx, req.IterationID, leaseSessionID, lease.Token)
		return res, fmt.Errorf("set manager topic tools: %w", toolErr)
	}

	// Gather context (artifacts, memory from C9b, exploration history).
	artifacts, _ := m.st.ListArtifacts(ctx, req.IterationID, "")
	var memContext string
	if m.mem != nil {
		if mRes, mErr := m.mem.SelectForManager(ctx, itermemory.ManagerContextRequest{
			IterationID: req.IterationID,
		}); mErr == nil {
			memContext = mRes.Formatted
		}
	}
	var expHistory []store.ExplorationHistoryRecord
	if runKind == RunKindExplore {
		expHistory, _ = m.st.ListExplorationHistory(ctx, req.IterationID, 50)
	}

	inboundsForPrompt := pendingInbounds
	if inbound != nil {
		found := false
		for _, p := range inboundsForPrompt {
			if p.InboundID == inbound.InboundID {
				found = true
				break
			}
		}
		if !found {
			inboundsForPrompt = append(inboundsForPrompt, *inbound)
		}
	}

	wsMode := store.WorkspaceMode("")
	if wp, wErr := m.st.GetWorkspacePolicy(ctx, it.ID); wErr == nil && wp.Mode != "" {
		wsMode = wp.Mode
	}
	promptText := buildManagerPrompt(promptBuildInput{
		RunKind:            runKind,
		Iteration:          it,
		Config:             cfg,
		Session:            sess,
		WorkspaceMode:      wsMode,
		Tasks:              tasks,
		Edges:              edges,
		Artifacts:          artifacts,
		InboundMessages:    inboundsForPrompt,
		MemoryContext:      memContext,
		ExplorationHistory: expHistory,
		ReadyCount:         len(ready),
		Again:              again,
	})

	grant := m.st.ResolveIterationGrant(ctx, req.IterationID, cfg.GrantID, cfg.ScopeID, cfg.Purpose)
	sendParams := gatewayplugin.SendTopicMessageParams{
		OperationID: fmt.Sprintf("manager-turn:%s:%s:%d", req.IterationID, runKind, m.st.NowMs()),
		TopicID:     sess.TopicID,
		Text:        promptText,
		AgentID:     sess.AgentID,
		Model:       sess.Model,
		Effort:      sess.Thinking,
		GrantID:     grant.GrantID,
		ScopeID:     grant.ScopeID,
		Purpose:     grant.Purpose,
	}
	if inbound != nil {
		sendParams.InboundID = inbound.InboundID
	}

	sent, err := m.topics.SendTopicMessage(ctx, sendParams)
	if err != nil {
		_, _ = m.st.ReleasePlannerLease(ctx, req.IterationID, leaseSessionID, lease.Token)
		return res, fmt.Errorf("send manager turn: %w", err)
	}

	sess.ActiveTurnID = sent.TurnID
	sess.ActiveRunKind = runKind
	sess.ActiveLeaseToken = lease.Token
	sess.ActiveFingerprint = it.PlanFingerprint
	if runKind == RunKindExplore {
		sess.ExploreLastRunAt = m.st.NowMs()
	}
	if _, err := m.st.SaveManagerSession(ctx, sess); err != nil {
		return res, err
	}

	_, _ = m.st.RecordManagerInvocation(ctx, store.ManagerInvocationRecord{
		IterationID:  req.IterationID,
		DayKey:       dayKey,
		RunKind:      runKind,
		ReasonCode:   runKind,
		ReasonDetail: strings.TrimSpace(req.Reason),
		TurnID:       sent.TurnID,
		TopicID:      sess.TopicID,
		InvokedAt:    m.st.NowMs(),
	})

	for _, inMsg := range inboundsForPrompt {
		_ = m.st.UpdateInboundMessageStatus(ctx, inMsg.InboundID, "dispatched", sent.TurnID)
	}

	res.Invoked = true
	res.TurnID = sent.TurnID
	return res, nil
}

// ResetSession explicitly resets the manager's underlying session at a turn boundary using B3 topics.reset.
func (m *Manager) ResetSession(ctx context.Context, iterationID, reason string) (store.ManagerSession, error) {
	if strings.TrimSpace(iterationID) == "" {
		return store.ManagerSession{}, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	if m.topics == nil {
		return store.ManagerSession{}, ErrTopicsUnavailable
	}
	unlock := m.lockIteration(iterationID)
	defer unlock()

	sess, err := m.st.GetManagerSession(ctx, iterationID)
	if err != nil {
		return store.ManagerSession{}, err
	}
	if sess.ActiveTurnID != "" {
		return store.ManagerSession{}, fmt.Errorf("%w: cannot reset while a manager turn is active", ErrInvalidInput)
	}
	if sess.ControlStatus == "paused" || sess.ControlStatus == "taken_over" || sess.ControlStatus == "terminated" {
		return store.ManagerSession{}, fmt.Errorf("%w: topic is %s", ErrSessionClosed, sess.ControlStatus)
	}
	cfg, _, err := m.st.GetManagerConfig(ctx, iterationID)
	if err != nil {
		return store.ManagerSession{}, err
	}
	if strings.TrimSpace(reason) == "" {
		reason = "manual_session_reset"
	}
	resetRes, err := m.topics.ResetTopicSession(ctx, gatewayplugin.ResetTopicSessionParams{
		OperationID: fmt.Sprintf("manager-reset:%s:g%d:%d", iterationID, sess.Generation, m.st.NowMs()),
		TopicID:     sess.TopicID,
		AgentID:     sess.AgentID,
		Cwd:         cfg.Cwd,
		Model:       sess.Model,
		Effort:      sess.Thinking,
		Reason:      reason,
	})
	if err != nil {
		return store.ManagerSession{}, fmt.Errorf("reset manager session: %w", err)
	}
	sess.Generation = resetRes.Generation
	if sess.Generation <= 0 {
		sess.Generation++
	}
	sess.TurnCount = 0
	sess.SessionTokens = 0
	sess.ResetCount++
	sess.LastResetAt = m.st.NowMs()
	return m.st.SaveManagerSession(ctx, sess)
}

// HandleTopicEvent processes gateway.topics events for iteration primary topics.
func (m *Manager) HandleTopicEvent(ctx context.Context, ev gatewayplugin.PluginEvent) (bool, error) {
	switch ev.Type {
	case gatewayplugin.EventTopicInbound:
		return m.handleTopicInbound(ctx, ev.Data)
	case gatewayplugin.EventTopicTurnEnded:
		turn, ok := topicsclient.EndedTurn(ev)
		if !ok {
			return false, nil
		}
		return m.handleTopicTurnEnded(ctx, turn)
	case gatewayplugin.EventTopicControlChanged:
		return m.handleTopicControlChanged(ctx, ev.Data)
	case gatewayplugin.EventTopicSessionReset:
		return m.handleTopicSessionReset(ctx, ev.Data)
	default:
		return false, nil
	}
}

func (m *Manager) handleTopicInbound(ctx context.Context, payload json.RawMessage) (bool, error) {
	var msg gatewayplugin.TopicInboundMessage
	if err := json.Unmarshal(payload, &msg); err != nil {
		return false, nil
	}
	if msg.TopicID == "" {
		return false, nil
	}
	sess, err := m.st.GetManagerSessionByTopicID(ctx, msg.TopicID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return false, nil
		}
		return false, err
	}
	unlock := m.lockIteration(sess.IterationID)
	defer unlock()

	// Reload under lock.
	sess, err = m.st.GetManagerSession(ctx, sess.IterationID)
	if err != nil {
		return false, err
	}
	recorded, deduped, err := m.st.RecordInboundMessage(ctx, store.ManagerInboundMessage{
		IterationID: sess.IterationID,
		InboundID:   msg.InboundID,
		TopicID:     msg.TopicID,
		Sender:      msg.Sender,
		Text:        msg.Text,
		ReceivedAt:  msg.At,
		Status:      "pending",
	})
	if err != nil {
		return true, err
	}
	if deduped {
		return true, nil
	}
	if sess.ControlStatus == "taken_over" || sess.ControlStatus == "paused" || sess.ControlStatus == "terminated" {
		_ = m.st.UpdateInboundMessageStatus(ctx, recorded.InboundID, "skipped", "")
		return true, nil
	}
	if m.topics == nil {
		return true, nil
	}
	_, err = m.invokeManagerLocked(ctx, RunKindInbound, TriggerRequest{
		IterationID: sess.IterationID,
		Reason:      "human_inbound",
	}, &recorded)
	return true, err
}

func (m *Manager) handleTopicTurnEnded(ctx context.Context, turn gatewayplugin.TopicTurnRecord) (bool, error) {
	sess, err := m.st.GetManagerSessionByTopicID(ctx, turn.TopicID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return false, nil
		}
		return false, err
	}
	unlock := m.lockIteration(sess.IterationID)
	defer unlock()

	sess, err = m.st.GetManagerSession(ctx, sess.IterationID)
	if err != nil {
		return false, err
	}
	if _, _, sess.SessionTokens, err = m.st.SumTopicUsage(ctx, sess.IterationID, sess.TopicID, sess.LastResetAt); err != nil {
		return true, err
	}

	// Update turn counter & release planner lease if this is the active turn.
	// Require exact ActiveTurnID match so replayed topic.turn.ended events never double-count TurnCount.
	if sess.ActiveTurnID != "" && sess.ActiveTurnID == turn.TurnID {
		sess.TurnCount++
		if turn.Status == gatewayplugin.TopicTurnStatusDone && sess.ActiveFingerprint != "" {
			if it, itErr := m.st.GetIteration(ctx, sess.IterationID); itErr == nil {
				_ = m.st.MarkIterationPlanned(ctx, sess.IterationID, it.PlanFingerprint)
			}
		}
		if sess.ActiveLeaseToken != "" {
			leaseStatus, _ := m.st.GetPlannerLease(ctx, sess.IterationID)
			if leaseStatus.SessionID != "" && leaseStatus.Token == sess.ActiveLeaseToken {
				_, _ = m.st.ReleasePlannerLease(ctx, sess.IterationID, leaseStatus.SessionID, sess.ActiveLeaseToken)
			}
		}
		sess.ActiveTurnID = ""
		sess.ActiveRunKind = ""
		sess.ActiveLeaseToken = ""
		sess.ActiveFingerprint = ""
	}
	_, err = m.st.SaveManagerSession(ctx, sess)
	return true, err
}

func (m *Manager) handleTopicControlChanged(ctx context.Context, payload json.RawMessage) (bool, error) {
	var ev struct {
		TopicID       string `json:"topicId"`
		ControlStatus string `json:"controlStatus"`
	}
	if err := json.Unmarshal(payload, &ev); err != nil || ev.TopicID == "" {
		return false, nil
	}
	sess, err := m.st.GetManagerSessionByTopicID(ctx, ev.TopicID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return false, nil
		}
		return false, err
	}
	unlock := m.lockIteration(sess.IterationID)
	defer unlock()
	sess, err = m.st.GetManagerSession(ctx, sess.IterationID)
	if err != nil {
		return false, err
	}
	if ev.ControlStatus != "" {
		sess.ControlStatus = ev.ControlStatus
		_, err = m.st.SaveManagerSession(ctx, sess)
		return true, err
	}
	return true, nil
}

func (m *Manager) handleTopicSessionReset(ctx context.Context, payload json.RawMessage) (bool, error) {
	var ev struct {
		TopicID    string `json:"topicId"`
		Generation int    `json:"generation"`
	}
	if err := json.Unmarshal(payload, &ev); err != nil || ev.TopicID == "" {
		return false, nil
	}
	sess, err := m.st.GetManagerSessionByTopicID(ctx, ev.TopicID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return false, nil
		}
		return false, err
	}
	unlock := m.lockIteration(sess.IterationID)
	defer unlock()
	sess, err = m.st.GetManagerSession(ctx, sess.IterationID)
	if err != nil {
		return false, err
	}
	if ev.Generation > sess.Generation {
		sess.Generation = ev.Generation
		sess.TurnCount = 0
		sess.SessionTokens = 0
		sess.LastResetAt = m.st.NowMs()
		_, err = m.st.SaveManagerSession(ctx, sess)
		return true, err
	}
	return true, nil
}

func (m *Manager) authenticateManagerCall(ctx context.Context, sessCtx gatewayplugin.SessionActionContext) (store.ManagerSession, error) {
	if strings.TrimSpace(sessCtx.Conversation) == "" {
		return store.ManagerSession{}, ErrSessionNotBound
	}
	sess, err := m.st.GetManagerSessionByTopicID(ctx, sessCtx.Conversation)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return store.ManagerSession{}, ErrSessionNotBound
		}
		return store.ManagerSession{}, err
	}
	if strings.TrimSpace(sessCtx.Agent) != "" && sessCtx.Agent != sess.AgentID {
		return store.ManagerSession{}, fmt.Errorf("%w: got %q, want %q", ErrAgentMismatch, sessCtx.Agent, sess.AgentID)
	}
	if sess.ControlStatus == "terminated" {
		return store.ManagerSession{}, ErrSessionClosed
	}
	return sess, nil
}

// HandleProposePlan handles the bound manager.propose_plan tool (I11).
// Decomposes goals or applies human primary-topic changes in one atomic batch through C3a plan review.
func (m *Manager) HandleProposePlan(ctx context.Context, rawParams json.RawMessage, sessCtx gatewayplugin.SessionActionContext) (ProposePlanResult, error) {
	sess, err := m.authenticateManagerCall(ctx, sessCtx)
	if err != nil {
		return ProposePlanResult{}, err
	}
	unlock := m.lockIteration(sess.IterationID)
	defer unlock()

	var in ProposePlanInput
	if err := json.Unmarshal(rawParams, &in); err != nil {
		return ProposePlanResult{}, fmt.Errorf("%w: invalid propose_plan params: %v", ErrInvalidInput, err)
	}
	if err := parseProposePlanJSONFields(&in); err != nil {
		return ProposePlanResult{}, err
	}
	if len(in.Tasks) == 0 && len(in.Edges) == 0 && len(in.CancelTaskIDs) == 0 && strings.TrimSpace(in.Direction) == "" && in.Scope == nil {
		return ProposePlanResult{}, fmt.Errorf("%w: propose_plan requires at least one task, edge, cancellation, direction, or scope change", ErrInvalidInput)
	}

	it, err := m.st.GetIteration(ctx, sess.IterationID)
	if err != nil {
		return ProposePlanResult{}, err
	}
	existingTasks, err := m.st.ListTasks(ctx, sess.IterationID)
	if err != nil {
		return ProposePlanResult{}, err
	}
	existingEdges, err := m.st.ListEdges(ctx, sess.IterationID)
	if err != nil {
		return ProposePlanResult{}, err
	}

	// Build merged PlanSnapshot for C3a review.
	nextDir := it.Direction
	if strings.TrimSpace(in.Direction) != "" {
		nextDir = strings.TrimSpace(in.Direction)
	}

	taskMap := make(map[string]planreview.TaskSnapshot, len(existingTasks)+len(in.Tasks))
	existingIDs := make(map[string]domain.Task, len(existingTasks))
	for _, t := range existingTasks {
		existingIDs[t.ID] = t
		taskMap[t.ID] = planreview.TaskSnapshot{
			ID:                 t.ID,
			Title:              t.Title,
			Description:        t.Description,
			AcceptanceCriteria: t.AcceptanceCriteria,
			Kind:               t.Kind,
			Source:             t.Source,
			Priority:           t.Priority,
			Status:             t.Status,
			UserAssigned:       t.Source == domain.SourceManual,
		}
	}

	var createdIDs, updatedIDs []string
	for _, pt := range in.Tasks {
		id := strings.TrimSpace(pt.ID)
		if !domain.StableIDRegexp.MatchString(id) {
			return ProposePlanResult{}, fmt.Errorf("%w: invalid task id %q", ErrInvalidInput, pt.ID)
		}
		if strings.TrimSpace(pt.Title) == "" {
			return ProposePlanResult{}, fmt.Errorf("%w: task %q title is required", ErrInvalidInput, id)
		}
		if strings.TrimSpace(pt.AcceptanceCriteria) == "" {
			return ProposePlanResult{}, fmt.Errorf("%w: task %q acceptanceCriteria is required", ErrInvalidInput, id)
		}
		kind := pt.Kind
		if kind == "" {
			kind = domain.TaskKindComplete
		}
		src := pt.Source
		if src == "" {
			src = domain.SourceGoal
		}
		if prev, existed := taskMap[id]; existed {
			prev.Title = strings.TrimSpace(pt.Title)
			prev.Description = pt.Description
			prev.AcceptanceCriteria = strings.TrimSpace(pt.AcceptanceCriteria)
			prev.Priority = pt.Priority
			taskMap[id] = prev
			updatedIDs = append(updatedIDs, id)
		} else {
			taskMap[id] = planreview.TaskSnapshot{
				ID:                 id,
				Title:              strings.TrimSpace(pt.Title),
				Description:        pt.Description,
				AcceptanceCriteria: strings.TrimSpace(pt.AcceptanceCriteria),
				Kind:               kind,
				Source:             src,
				Priority:           pt.Priority,
				Status:             domain.TaskQueued,
				UserAssigned:       src == domain.SourceManual,
			}
			createdIDs = append(createdIDs, id)
		}
	}

	cancelSet := make(map[string]struct{}, len(in.CancelTaskIDs))
	for _, cid := range in.CancelTaskIDs {
		cid = strings.TrimSpace(cid)
		if cid == "" {
			continue
		}
		tSnap, ok := taskMap[cid]
		if !ok {
			return ProposePlanResult{}, fmt.Errorf("%w: cancelTaskId %q not found", ErrInvalidInput, cid)
		}
		tSnap.Status = domain.TaskCancelled
		taskMap[cid] = tSnap
		cancelSet[cid] = struct{}{}
	}

	// Merge edges (existing + proposed, deduplicated) and validate DAG atomically.
	edgeSet := make(map[planreview.EdgeSnapshot]struct{}, len(existingEdges)+len(in.Edges))
	for _, e := range existingEdges {
		edgeSet[planreview.EdgeSnapshot{TaskID: e.TaskID, DependsOnTaskID: e.DependsOnTaskID}] = struct{}{}
	}
	for _, e := range in.Edges {
		edgeSet[e] = struct{}{}
	}
	mergedEdges := make([]planreview.EdgeSnapshot, 0, len(edgeSet))
	dagEdges := make([]dag.EdgeInput, 0, len(edgeSet))
	for e := range edgeSet {
		mergedEdges = append(mergedEdges, e)
		dagEdges = append(dagEdges, dag.EdgeInput{TaskID: e.TaskID, DependsOnTaskID: e.DependsOnTaskID})
	}
	idSet := make(map[string]struct{}, len(taskMap))
	snapTasks := make([]planreview.TaskSnapshot, 0, len(taskMap))
	for id, ts := range taskMap {
		idSet[id] = struct{}{}
		snapTasks = append(snapTasks, ts)
	}
	if err := dag.ValidateEdges(idSet, dagEdges); err != nil {
		return ProposePlanResult{}, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}

	snap := planreview.PlanSnapshot{
		Direction: nextDir,
		Tasks:     snapTasks,
		Edges:     mergedEdges,
	}
	if in.Scope != nil {
		snap.Scope = *in.Scope
	}

	actor := "agent:" + sess.AgentID
	propRes, err := m.pr.ProposeVersion(ctx, planreview.ProposeInput{
		IterationID: sess.IterationID,
		Snapshot:    &snap,
		CreatedBy:   actor,
	})
	if err != nil {
		return ProposePlanResult{}, err
	}

	// Sync DB state:
	// - If RequiresHuman: insert new tasks as pending_approval ONLY (zero dispatch before approval);
	//   do NOT overwrite direction or cancel existing user tasks until human approves.
	// - If auto-approved: apply tasks as queued, edges, cancellations, and direction, then wake scheduler.
	err = m.st.WithTx(ctx, func(tx *sql.Tx) error {
		if propRes.RequiresHuman {
			for _, pt := range in.Tasks {
				id := strings.TrimSpace(pt.ID)
				if _, existed := existingIDs[id]; existed {
					continue
				}
				src := pt.Source
				if src == "" {
					src = domain.SourceGoal
				}
				kind := pt.Kind
				if kind == "" {
					kind = domain.TaskKindComplete
				}
				_, _, txErr := m.st.CreateTaskTx(ctx, tx, domain.Task{
					IterationID:        sess.IterationID,
					ID:                 id,
					Title:              strings.TrimSpace(pt.Title),
					Description:        pt.Description,
					AcceptanceCriteria: strings.TrimSpace(pt.AcceptanceCriteria),
					Kind:               kind,
					Source:             src,
					RawRequest:         pt.RawRequest,
					Originator:         actor,
					DedupKey:           pt.DedupKey,
					Priority:           pt.Priority,
					Status:             domain.TaskPendingApproval,
				}, "", actor)
				if txErr != nil {
					return txErr
				}
			}
			// Persist edges only between existing/newly-added tasks so DAG is visible for review.
			if len(in.Edges) > 0 {
				dbEdges := make([]domain.TaskEdge, len(mergedEdges))
				for i, e := range mergedEdges {
					dbEdges[i] = domain.TaskEdge{IterationID: sess.IterationID, TaskID: e.TaskID, DependsOnTaskID: e.DependsOnTaskID}
				}
				if txErr := m.st.ReplaceEdgesTx(ctx, tx, sess.IterationID, dbEdges); txErr != nil {
					return txErr
				}
			}
			return nil
		}

		// Auto-approved: apply all task additions/updates, cancellations, edges, and direction.
		for _, pt := range in.Tasks {
			id := strings.TrimSpace(pt.ID)
			src := pt.Source
			if src == "" {
				src = domain.SourceGoal
			}
			kind := pt.Kind
			if kind == "" {
				kind = domain.TaskKindComplete
			}
			_, _, txErr := m.st.UpsertTaskForPlanTx(ctx, tx, domain.Task{
				IterationID:        sess.IterationID,
				ID:                 id,
				Title:              strings.TrimSpace(pt.Title),
				Description:        pt.Description,
				AcceptanceCriteria: strings.TrimSpace(pt.AcceptanceCriteria),
				Kind:               kind,
				Source:             src,
				RawRequest:         pt.RawRequest,
				Originator:         actor,
				DedupKey:           pt.DedupKey,
				Priority:           pt.Priority,
				Status:             domain.TaskQueued,
			}, actor)
			if txErr != nil {
				return txErr
			}
		}
		for cid := range cancelSet {
			if cur, getErr := m.st.GetTaskTx(ctx, tx, sess.IterationID, cid); getErr == nil {
				if _, txErr := m.st.UpdateTaskStatusTx(ctx, tx, sess.IterationID, cid, cur.Version, domain.TaskCancelled, "plan_cancelled", "", actor); txErr != nil {
					return txErr
				}
			}
		}
		if len(in.Edges) > 0 {
			dbEdges := make([]domain.TaskEdge, len(mergedEdges))
			for i, e := range mergedEdges {
				dbEdges[i] = domain.TaskEdge{IterationID: sess.IterationID, TaskID: e.TaskID, DependsOnTaskID: e.DependsOnTaskID}
			}
			if txErr := m.st.ReplaceEdgesTx(ctx, tx, sess.IterationID, dbEdges); txErr != nil {
				return txErr
			}
		}
		if _, txErr := m.st.RefreshPlanFingerprintTx(ctx, tx, sess.IterationID); txErr != nil {
			return txErr
		}
		return nil
	})
	if err != nil {
		return ProposePlanResult{}, err
	}

	// Mark latest fingerprint as planned so unchanged state won't re-wake the manager.
	if updatedIt, err := m.st.GetIteration(ctx, sess.IterationID); err == nil {
		_ = m.st.MarkIterationPlanned(ctx, sess.IterationID, updatedIt.PlanFingerprint)
	}

	dispatched := false
	if !propRes.RequiresHuman && m.sched != nil {
		if wakeRes, wErr := m.sched.Wake(ctx, scheduler.WakeRequest{
			IterationID: sess.IterationID,
			Reason:      "manager_plan_approved",
		}); wErr == nil && len(wakeRes.Dispatched) > 0 {
			dispatched = true
		}
	}

	sort.Strings(createdIDs)
	sort.Strings(updatedIDs)
	return ProposePlanResult{
		IterationID:     sess.IterationID,
		PlanVersionNo:   propRes.Version.VersionNo,
		ActiveVersionNo: propRes.ActiveVersionNo,
		RequiresHuman:   propRes.RequiresHuman,
		HumanReasons:    propRes.HumanReasons,
		CreatedTasks:    createdIDs,
		UpdatedTasks:    updatedIDs,
		Dispatched:      dispatched,
		Diff:            propRes.Diff,
		Version:         propRes.Version,
	}, nil
}

// ApplyApprovedPlan materializes an already-approved C3a plan version into the tasks/edges/direction
// tables (promoting pending_approval tasks to queued) and wakes the scheduler.
func (m *Manager) ApplyApprovedPlan(ctx context.Context, iterationID string, actor string) (bool, error) {
	if strings.TrimSpace(iterationID) == "" {
		return false, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	unlock := m.lockIteration(iterationID)
	defer unlock()

	dp, err := m.pr.DispatchablePlan(ctx, iterationID)
	if err != nil {
		return false, err
	}
	if !dp.Approved || dp.ActiveSnapshot == nil {
		return false, planreview.ErrPlanNotApproved
	}
	snap := dp.ActiveSnapshot

	if strings.TrimSpace(snap.Direction) != "" {
		if it, err := m.st.GetIteration(ctx, iterationID); err == nil && it.Direction != snap.Direction {
			if _, err := m.st.UpdateIterationDirection(ctx, iterationID, snap.Direction, actor); err != nil {
				return false, err
			}
		}
	}

	err = m.st.WithTx(ctx, func(tx *sql.Tx) error {
		for _, ts := range snap.Tasks {
			status := ts.Status
			if status == "" || status == domain.TaskPendingApproval {
				status = domain.TaskQueued
			}
			_, _, txErr := m.st.UpsertTaskForPlanTx(ctx, tx, domain.Task{
				IterationID:        iterationID,
				ID:                 ts.ID,
				Title:              ts.Title,
				Description:        ts.Description,
				AcceptanceCriteria: ts.AcceptanceCriteria,
				Kind:               ts.Kind,
				Source:             ts.Source,
				Priority:           ts.Priority,
				Status:             status,
			}, actor)
			if txErr != nil {
				return txErr
			}
		}
		dbEdges := make([]domain.TaskEdge, len(snap.Edges))
		for i, e := range snap.Edges {
			dbEdges[i] = domain.TaskEdge{IterationID: iterationID, TaskID: e.TaskID, DependsOnTaskID: e.DependsOnTaskID}
		}
		if txErr := m.st.ReplaceEdgesTx(ctx, tx, iterationID, dbEdges); txErr != nil {
			return txErr
		}
		_, txErr := m.st.RefreshPlanFingerprintTx(ctx, tx, iterationID)
		return txErr
	})
	if err != nil {
		return false, err
	}

	if updatedIt, err := m.st.GetIteration(ctx, iterationID); err == nil {
		_ = m.st.MarkIterationPlanned(ctx, iterationID, updatedIt.PlanFingerprint)
	}

	dispatched := false
	if m.sched != nil {
		if wakeRes, wErr := m.sched.Wake(ctx, scheduler.WakeRequest{
			IterationID: iterationID,
			Reason:      "plan_human_approved",
		}); wErr == nil && len(wakeRes.Dispatched) > 0 {
			dispatched = true
		}
	}
	return dispatched, nil
}

// HandleAssessGoal handles the bound manager.assess_goal tool (I11).
// Strictly verifies evidence before marking a goal achieved; missing/invalid evidence keeps the goal incomplete.
func (m *Manager) HandleAssessGoal(ctx context.Context, rawParams json.RawMessage, sessCtx gatewayplugin.SessionActionContext) (AssessGoalResult, error) {
	sess, err := m.authenticateManagerCall(ctx, sessCtx)
	if err != nil {
		return AssessGoalResult{}, err
	}
	unlock := m.lockIteration(sess.IterationID)
	defer unlock()

	var in AssessGoalInput
	if err := json.Unmarshal(rawParams, &in); err != nil {
		return AssessGoalResult{}, fmt.Errorf("%w: invalid assess_goal params: %v", ErrInvalidInput, err)
	}
	if err := parseAssessGoalJSONFields(&in); err != nil {
		return AssessGoalResult{}, err
	}
	if strings.TrimSpace(in.Summary) == "" {
		return AssessGoalResult{}, fmt.Errorf("%w: summary is required", ErrInvalidInput)
	}

	evBytes, _ := json.Marshal(in.Evidence)
	if len(in.Evidence) == 0 {
		evBytes = []byte("[]")
	}
	missBytes, _ := json.Marshal(in.MissingCriteria)
	if len(in.MissingCriteria) == 0 {
		missBytes = []byte("[]")
	}

	verified := false
	rejectionReason := ""
	if in.Achieved {
		rejectionReason = m.verifyGoalEvidence(ctx, sess.IterationID, in.Evidence)
		verified = rejectionReason == ""
	}

	turnRef := sess.ActiveTurnID
	if turnRef == "" && sessCtx.Turn > 0 {
		turnRef = fmt.Sprintf("turn-%d", sessCtx.Turn)
	}
	rec, err := m.st.RecordGoalAssessment(ctx, store.ManagerGoalAssessment{
		IterationID:         sess.IterationID,
		TurnID:              turnRef,
		AgentID:             sess.AgentID,
		ClaimedAchieved:     in.Achieved,
		VerifiedAchieved:    verified,
		RejectionReason:     rejectionReason,
		Summary:             strings.TrimSpace(in.Summary),
		EvidenceJSON:        string(evBytes),
		MissingCriteriaJSON: string(missBytes),
	})
	if err != nil {
		return AssessGoalResult{}, err
	}

	sess, err = m.st.GetManagerSession(ctx, sess.IterationID)
	if err != nil {
		return AssessGoalResult{}, err
	}
	if verified {
		sess.GoalAchieved = true
		sess.GoalAchievedAt = m.st.NowMs()
		sess.GoalSummary = strings.TrimSpace(in.Summary)
		sess.GoalEvidenceJSON = string(evBytes)
		if _, err := m.st.SaveManagerSession(ctx, sess); err != nil {
			return AssessGoalResult{}, err
		}
		if it, err := m.st.GetIteration(ctx, sess.IterationID); err == nil {
			_ = m.st.MarkIterationPlanned(ctx, sess.IterationID, it.PlanFingerprint)
		}
		_ = m.st.WithTx(ctx, func(tx *sql.Tx) error {
			_, txErr := m.st.AppendEventTx(ctx, tx, domain.Event{
				IterationID: sess.IterationID,
				Kind:        "manager.goal_achieved",
				Actor:       "agent:" + sess.AgentID,
				PayloadJSON: fmt.Sprintf(`{"assessmentId":%d}`, rec.ID),
			})
			return txErr
		})
	} else if in.Achieved {
		_ = m.st.WithTx(ctx, func(tx *sql.Tx) error {
			_, txErr := m.st.AppendEventTx(ctx, tx, domain.Event{
				IterationID: sess.IterationID,
				Kind:        "manager.goal_evidence_rejected",
				Actor:       "agent:" + sess.AgentID,
				PayloadJSON: fmt.Sprintf(`{"assessmentId":%d,"reason":%q}`, rec.ID, rejectionReason),
			})
			return txErr
		})
	}

	return AssessGoalResult{
		IterationID:     sess.IterationID,
		Accepted:        !in.Achieved || verified,
		GoalAchieved:    sess.GoalAchieved,
		RejectionReason: rejectionReason,
		Assessment:      rec,
	}, nil
}

func (m *Manager) verifyGoalEvidence(ctx context.Context, iterationID string, evidence []GoalEvidenceItem) string {
	if len(evidence) == 0 {
		return "missing_evidence"
	}
	tasks, err := m.st.ListTasks(ctx, iterationID)
	if err != nil {
		return "store_error"
	}
	taskByID := make(map[string]domain.Task, len(tasks))
	acceptedCount := 0
	for _, t := range tasks {
		taskByID[t.ID] = t
		switch t.Status {
		case domain.TaskAccepted:
			acceptedCount++
		case domain.TaskSkipped, domain.TaskCancelled:
			// terminal non-blocking
		default:
			return "unfinished_tasks_remaining:" + t.ID + ":" + string(t.Status)
		}
	}

	validItems := 0
	for _, item := range evidence {
		if strings.TrimSpace(item.Summary) == "" {
			return "evidence_missing_summary"
		}
		switch item.Kind {
		case "task_accepted":
			if strings.TrimSpace(item.TaskID) == "" {
				return "evidence_missing_task_id"
			}
			t, ok := taskByID[item.TaskID]
			if !ok {
				return "evidence_task_not_found:" + item.TaskID
			}
			if t.Status != domain.TaskAccepted {
				return "evidence_task_not_accepted:" + item.TaskID
			}
			validItems++
		case "artifact":
			if strings.TrimSpace(item.ArtifactRef) == "" {
				return "evidence_missing_artifact_ref"
			}
			art, err := m.st.GetArtifact(ctx, item.ArtifactRef)
			if err != nil || art.IterationID != iterationID {
				return "evidence_artifact_not_found:" + item.ArtifactRef
			}
			validItems++
		case "command":
			if strings.TrimSpace(item.Command) == "" || item.ExitCode == nil || *item.ExitCode != 0 {
				return "evidence_command_not_passed"
			}
			validItems++
		case "verification", "link":
			if item.TaskID != "" {
				t, ok := taskByID[item.TaskID]
				if !ok || t.Status != domain.TaskAccepted {
					return "evidence_task_not_accepted:" + item.TaskID
				}
			}
			if item.Kind == "link" && strings.TrimSpace(item.LinkURL) == "" {
				return "evidence_missing_link_url"
			}
			validItems++
		default:
			return "evidence_invalid_kind:" + item.Kind
		}
	}
	if validItems == 0 {
		return "missing_evidence"
	}
	if len(tasks) > 0 && acceptedCount == 0 {
		return "no_accepted_tasks"
	}
	return ""
}

// HandleProposeExploration handles the bound manager.propose_exploration tool (I12).
// Deduplicates against completed/active/rejected history, gates out-of-scope proposals for human
// approval, caps batch size, and applies exponential backoff on empty exploration turns.
func (m *Manager) HandleProposeExploration(ctx context.Context, rawParams json.RawMessage, sessCtx gatewayplugin.SessionActionContext) (ProposeExploreResult, error) {
	sess, err := m.authenticateManagerCall(ctx, sessCtx)
	if err != nil {
		return ProposeExploreResult{}, err
	}
	unlock := m.lockIteration(sess.IterationID)
	defer unlock()

	var in ProposeExploreInput
	if err := json.Unmarshal(rawParams, &in); err != nil {
		return ProposeExploreResult{}, fmt.Errorf("%w: invalid propose_exploration params: %v", ErrInvalidInput, err)
	}
	if in.CandidatesJSON != "" && len(in.Candidates) == 0 {
		if err := json.Unmarshal([]byte(in.CandidatesJSON), &in.Candidates); err != nil {
			return ProposeExploreResult{}, fmt.Errorf("%w: invalid candidatesJson: %v", ErrInvalidInput, err)
		}
	}

	cfg, _, err := m.st.GetManagerConfig(ctx, sess.IterationID)
	if err != nil {
		return ProposeExploreResult{}, err
	}
	sess, err = m.st.GetManagerSession(ctx, sess.IterationID)
	if err != nil {
		return ProposeExploreResult{}, err
	}
	if sess.GoalAchieved {
		return ProposeExploreResult{
			IterationID:      sess.IterationID,
			ConsecutiveEmpty: sess.ExploreConsecutiveEmpty,
			NextAllowedAt:    sess.ExploreNextAllowedAt,
		}, nil
	}

	existingTasks, err := m.st.ListTasks(ctx, sess.IterationID)
	if err != nil {
		return ProposeExploreResult{}, err
	}
	history, err := m.st.ListExplorationHistory(ctx, sess.IterationID, 500)
	if err != nil {
		return ProposeExploreResult{}, err
	}

	seenDedup := make(map[string]struct{}, len(existingTasks)+len(history))
	seenCanon := make(map[string]struct{}, len(existingTasks)+len(history))
	seenIDs := make(map[string]struct{}, len(existingTasks))
	for _, t := range existingTasks {
		seenIDs[t.ID] = struct{}{}
		if t.DedupKey != "" {
			seenDedup[strings.ToLower(strings.TrimSpace(t.DedupKey))] = struct{}{}
		}
		seenCanon[canonicalExploreKey(t.Title, "")] = struct{}{}
	}
	for _, h := range history {
		if h.DedupKey != "" {
			seenDedup[strings.ToLower(strings.TrimSpace(h.DedupKey))] = struct{}{}
		}
		if h.CanonicalKey != "" {
			seenCanon[h.CanonicalKey] = struct{}{}
			// Also block matching title regardless of scope if previously rejected/proposed.
			seenCanon[canonicalExploreKey(h.Title, "")] = struct{}{}
		}
	}

	var inScopeCands []ExploreCandidateInput
	var outOfScopeCands []ExploreCandidateInput
	var decisions []ExploreItemDecision
	dedupCount := 0
	outOfScopeCount := 0
	acceptedQuota := cfg.ExploreBatchSize
	if acceptedQuota <= 0 {
		acceptedQuota = store.DefaultExploreBatchSize
	}

	for _, cand := range in.Candidates {
		title := strings.TrimSpace(cand.Title)
		if title == "" {
			continue
		}
		if strings.TrimSpace(cand.AcceptanceCriteria) == "" {
			return ProposeExploreResult{}, fmt.Errorf("%w: exploration candidate %q requires acceptanceCriteria", ErrInvalidInput, title)
		}
		dk := strings.ToLower(strings.TrimSpace(cand.DedupKey))
		ckWithScope := canonicalExploreKey(title, cand.Scope)
		ckTitleOnly := canonicalExploreKey(title, "")

		isDup := false
		if cand.ID != "" {
			if _, exists := seenIDs[cand.ID]; exists {
				isDup = true
			}
		}
		if !isDup && dk != "" {
			if _, exists := seenDedup[dk]; exists {
				isDup = true
			}
		}
		if !isDup {
			if _, exists := seenCanon[ckWithScope]; exists {
				isDup = true
			} else if _, exists := seenCanon[ckTitleOnly]; exists {
				isDup = true
			}
		}
		if isDup {
			dedupCount++
			decisions = append(decisions, ExploreItemDecision{
				TaskID:  cand.ID,
				Title:   title,
				Scope:   cand.Scope,
				Outcome: "deduplicated",
				Reason:  "duplicate_of_existing_or_rejected",
			})
			_, _ = m.st.RecordExplorationHistory(ctx, store.ExplorationHistoryRecord{
				IterationID:  sess.IterationID,
				DedupKey:     dk,
				CanonicalKey: ckWithScope,
				TaskID:       cand.ID,
				Title:        title,
				Scope:        cand.Scope,
				Outcome:      "deduplicated",
				Reason:       "duplicate_of_existing_or_rejected",
			})
			continue
		}

		if len(inScopeCands)+len(outOfScopeCands) >= acceptedQuota {
			decisions = append(decisions, ExploreItemDecision{
				TaskID:  cand.ID,
				Title:   title,
				Scope:   cand.Scope,
				Outcome: "truncated_batch",
				Reason:  "exceeded_explore_batch_size",
			})
			continue
		}

		if cand.ID == "" {
			cand.ID = fmt.Sprintf("exp-%d-%d", m.st.NowMs(), len(inScopeCands)+len(outOfScopeCands)+1)
		}
		if !domain.StableIDRegexp.MatchString(cand.ID) {
			return ProposeExploreResult{}, fmt.Errorf("%w: invalid exploration task id %q", ErrInvalidInput, cand.ID)
		}
		seenIDs[cand.ID] = struct{}{}
		if dk != "" {
			seenDedup[dk] = struct{}{}
		}
		seenCanon[ckWithScope] = struct{}{}
		seenCanon[ckTitleOnly] = struct{}{}

		if isOutOfScope(cand, cfg.ExploreAllowedScopes, cfg.ExploreForbiddenScopes) {
			outOfScopeCount++
			outOfScopeCands = append(outOfScopeCands, cand)
		} else {
			inScopeCands = append(inScopeCands, cand)
		}
	}

	var addedInScope []string
	var pendingHuman []string
	dispatched := false
	actor := "agent:" + sess.AgentID

	// Submit in-scope exploration tasks through C3a plan review.
	if len(inScopeCands) > 0 {
		planTasks := make([]ProposePlanTaskInput, len(inScopeCands))
		for i, c := range inScopeCands {
			planTasks[i] = ProposePlanTaskInput{
				ID:                 c.ID,
				Title:              c.Title,
				Description:        c.Description,
				AcceptanceCriteria: c.AcceptanceCriteria,
				Kind:               domain.TaskKindComplete,
				Source:             domain.SourceExplore,
				Priority:           c.Priority,
				RawRequest:         c.Rationale,
				DedupKey:           c.DedupKey,
			}
		}
		propRes, pErr := m.proposeTasksInternal(ctx, sess, planTasks, nil, actor)
		if pErr != nil {
			return ProposeExploreResult{}, pErr
		}
		if propRes.Dispatched {
			dispatched = true
		}
		for _, c := range inScopeCands {
			outcome := "accepted"
			reason := "in_scope_auto_approved"
			if propRes.RequiresHuman {
				outcome = "pending_human"
				reason = strings.Join(propRes.HumanReasons, ",")
				pendingHuman = append(pendingHuman, c.ID)
			} else {
				addedInScope = append(addedInScope, c.ID)
			}
			decisions = append(decisions, ExploreItemDecision{
				TaskID:  c.ID,
				Title:   c.Title,
				Scope:   c.Scope,
				Outcome: outcome,
				Reason:  reason,
			})
			_, _ = m.st.RecordExplorationHistory(ctx, store.ExplorationHistoryRecord{
				IterationID:  sess.IterationID,
				DedupKey:     strings.ToLower(strings.TrimSpace(c.DedupKey)),
				CanonicalKey: canonicalExploreKey(c.Title, c.Scope),
				TaskID:       c.ID,
				Title:        c.Title,
				Scope:        c.Scope,
				Outcome:      outcome,
				Reason:       reason,
			})
		}
	}

	// Submit out-of-scope exploration tasks with explicit scope expansion so C3a ALWAYS requires human approval.
	if len(outOfScopeCands) > 0 {
		planTasks := make([]ProposePlanTaskInput, len(outOfScopeCands))
		expandedRoots := make([]string, 0, len(outOfScopeCands))
		for i, c := range outOfScopeCands {
			planTasks[i] = ProposePlanTaskInput{
				ID:                 c.ID,
				Title:              c.Title,
				Description:        c.Description,
				AcceptanceCriteria: c.AcceptanceCriteria,
				Kind:               domain.TaskKindComplete,
				Source:             domain.SourceExplore,
				Priority:           c.Priority,
				RawRequest:         c.Rationale,
				DedupKey:           c.DedupKey,
			}
			scopeTag := strings.TrimSpace(c.Scope)
			if scopeTag == "" && len(c.Paths) > 0 {
				scopeTag = strings.Join(c.Paths, ",")
			}
			if scopeTag == "" {
				scopeTag = c.ID
			}
			expandedRoots = append(expandedRoots, "explore:out_of_scope:"+scopeTag)
		}
		_, pErr := m.proposeTasksInternal(ctx, sess, planTasks, &planreview.ScopeSnapshot{
			Roots: expandedRoots,
		}, actor)
		if pErr != nil {
			return ProposeExploreResult{}, pErr
		}
		for _, c := range outOfScopeCands {
			pendingHuman = append(pendingHuman, c.ID)
			decisions = append(decisions, ExploreItemDecision{
				TaskID:  c.ID,
				Title:   c.Title,
				Scope:   c.Scope,
				Outcome: "pending_human",
				Reason:  "out_of_scope_requires_human",
			})
			_, _ = m.st.RecordExplorationHistory(ctx, store.ExplorationHistoryRecord{
				IterationID:  sess.IterationID,
				DedupKey:     strings.ToLower(strings.TrimSpace(c.DedupKey)),
				CanonicalKey: canonicalExploreKey(c.Title, c.Scope),
				TaskID:       c.ID,
				Title:        c.Title,
				Scope:        c.Scope,
				Outcome:      "pending_human",
				Reason:       "out_of_scope_requires_human",
			})
		}
	}

	// Update exponential backoff state.
	now := m.st.NowMs()
	sess.ExploreLastRunAt = now
	if in.NoMoreWork || (len(addedInScope) == 0 && len(pendingHuman) == 0) {
		sess.ExploreConsecutiveEmpty++
		interval := computeBackoffInterval(
			cfg.ExploreBaseIntervalMs,
			cfg.ExploreMaxIntervalMs,
			cfg.ExploreBackoffMultiplier,
			sess.ExploreConsecutiveEmpty,
		)
		sess.ExploreNextAllowedAt = now + interval
		_ = m.st.WithTx(ctx, func(tx *sql.Tx) error {
			_, txErr := m.st.AppendEventTx(ctx, tx, domain.Event{
				IterationID: sess.IterationID,
				Kind:        "manager.explore_backoff",
				Actor:       actor,
				PayloadJSON: fmt.Sprintf(`{"consecutiveEmpty":%d,"intervalMs":%d,"nextAllowedAt":%d}`,
					sess.ExploreConsecutiveEmpty, interval, sess.ExploreNextAllowedAt),
			})
			return txErr
		})
	} else {
		sess.ExploreConsecutiveEmpty = 0
		sess.ExploreNextAllowedAt = 0
	}
	if _, err := m.st.SaveManagerSession(ctx, sess); err != nil {
		return ProposeExploreResult{}, err
	}

	return ProposeExploreResult{
		IterationID:       sess.IterationID,
		AddedInScope:      addedInScope,
		PendingHuman:      pendingHuman,
		DeduplicatedCount: dedupCount,
		OutOfScopeCount:   outOfScopeCount,
		Decisions:         decisions,
		ConsecutiveEmpty:  sess.ExploreConsecutiveEmpty,
		NextAllowedAt:     sess.ExploreNextAllowedAt,
		Dispatched:        dispatched,
	}, nil
}

// proposeTasksInternal submits a set of new tasks through C3a plan review while holding the iteration lock.
func (m *Manager) proposeTasksInternal(
	ctx context.Context,
	sess store.ManagerSession,
	tasks []ProposePlanTaskInput,
	scope *planreview.ScopeSnapshot,
	actor string,
) (ProposePlanResult, error) {
	it, err := m.st.GetIteration(ctx, sess.IterationID)
	if err != nil {
		return ProposePlanResult{}, err
	}
	existingTasks, err := m.st.ListTasks(ctx, sess.IterationID)
	if err != nil {
		return ProposePlanResult{}, err
	}
	existingEdges, err := m.st.ListEdges(ctx, sess.IterationID)
	if err != nil {
		return ProposePlanResult{}, err
	}

	snapTasks := make([]planreview.TaskSnapshot, 0, len(existingTasks)+len(tasks))
	for _, t := range existingTasks {
		snapTasks = append(snapTasks, planreview.TaskSnapshot{
			ID:                 t.ID,
			Title:              t.Title,
			Description:        t.Description,
			AcceptanceCriteria: t.AcceptanceCriteria,
			Kind:               t.Kind,
			Source:             t.Source,
			Priority:           t.Priority,
			Status:             t.Status,
			UserAssigned:       t.Source == domain.SourceManual,
		})
	}
	for _, pt := range tasks {
		snapTasks = append(snapTasks, planreview.TaskSnapshot{
			ID:                 pt.ID,
			Title:              strings.TrimSpace(pt.Title),
			Description:        pt.Description,
			AcceptanceCriteria: strings.TrimSpace(pt.AcceptanceCriteria),
			Kind:               pt.Kind,
			Source:             pt.Source,
			Priority:           pt.Priority,
			Status:             domain.TaskQueued,
		})
	}
	snapEdges := make([]planreview.EdgeSnapshot, len(existingEdges))
	for i, e := range existingEdges {
		snapEdges[i] = planreview.EdgeSnapshot{TaskID: e.TaskID, DependsOnTaskID: e.DependsOnTaskID}
	}

	snap := planreview.PlanSnapshot{
		Direction: it.Direction,
		Tasks:     snapTasks,
		Edges:     snapEdges,
	}
	if scope != nil {
		snap.Scope = *scope
	}

	// If scope is explicitly expanded (out-of-scope exploration) and there is no active plan yet,
	// ensure RequiresHuman is true even under PolicyAuto by checking scope != nil.
	propRes, err := m.pr.ProposeVersion(ctx, planreview.ProposeInput{
		IterationID: sess.IterationID,
		Snapshot:    &snap,
		CreatedBy:   actor,
	})
	if err != nil {
		return ProposePlanResult{}, err
	}
	requiresHuman := propRes.RequiresHuman
	if scope != nil && len(scope.Roots) > 0 && !requiresHuman {
		// Force pending_approval on first version too when out-of-scope exploration was proposed.
		requiresHuman = true
		propRes.RequiresHuman = true
		propRes.HumanReasons = append(propRes.HumanReasons, planreview.TriggerScopeExpanded)
	}

	taskStatus := domain.TaskQueued
	if requiresHuman {
		taskStatus = domain.TaskPendingApproval
	}
	err = m.st.WithTx(ctx, func(tx *sql.Tx) error {
		for _, pt := range tasks {
			_, _, txErr := m.st.CreateTaskTx(ctx, tx, domain.Task{
				IterationID:        sess.IterationID,
				ID:                 pt.ID,
				Title:              strings.TrimSpace(pt.Title),
				Description:        pt.Description,
				AcceptanceCriteria: strings.TrimSpace(pt.AcceptanceCriteria),
				Kind:               pt.Kind,
				Source:             pt.Source,
				RawRequest:         pt.RawRequest,
				Originator:         actor,
				DedupKey:           pt.DedupKey,
				Priority:           pt.Priority,
				Status:             taskStatus,
			}, "", actor)
			if txErr != nil {
				return txErr
			}
		}
		return nil
	})
	if err != nil {
		return ProposePlanResult{}, err
	}

	dispatched := false
	if !requiresHuman && m.sched != nil {
		if wakeRes, wErr := m.sched.Wake(ctx, scheduler.WakeRequest{
			IterationID: sess.IterationID,
			Reason:      "exploration_tasks_approved",
		}); wErr == nil && len(wakeRes.Dispatched) > 0 {
			dispatched = true
		}
	}

	return ProposePlanResult{
		IterationID:     sess.IterationID,
		PlanVersionNo:   propRes.Version.VersionNo,
		ActiveVersionNo: propRes.ActiveVersionNo,
		RequiresHuman:   requiresHuman,
		HumanReasons:    propRes.HumanReasons,
		Dispatched:      dispatched,
		Diff:            propRes.Diff,
		Version:         propRes.Version,
	}, nil
}

// RecordExplorationRejection records a rejected exploration proposal so future runs deduplicate it.
func (m *Manager) RecordExplorationRejection(ctx context.Context, in RejectExploreInput) (store.ExplorationHistoryRecord, error) {
	if strings.TrimSpace(in.IterationID) == "" || strings.TrimSpace(in.Title) == "" {
		return store.ExplorationHistoryRecord{}, fmt.Errorf("%w: iterationId and title are required", ErrInvalidInput)
	}
	return m.st.RecordExplorationHistory(ctx, store.ExplorationHistoryRecord{
		IterationID:  in.IterationID,
		DedupKey:     strings.ToLower(strings.TrimSpace(in.DedupKey)),
		CanonicalKey: canonicalExploreKey(in.Title, in.Scope),
		Title:        strings.TrimSpace(in.Title),
		Scope:        strings.TrimSpace(in.Scope),
		Outcome:      "rejected",
		Reason:       strings.TrimSpace(in.Reason),
	})
}

// RecordManagerUsage explicitly records manager token usage (idempotent by idempotencyKey).
func (m *Manager) RecordManagerUsage(ctx context.Context, in RecordUsageInput) (bool, ManagerUsageStatus, error) {
	if strings.TrimSpace(in.IterationID) == "" {
		return false, ManagerUsageStatus{}, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	cfg, _, err := m.st.GetManagerConfig(ctx, in.IterationID)
	if err != nil {
		return false, ManagerUsageStatus{}, err
	}
	dayKey := m.dayKey(cfg.Timezone)
	replayed, err := m.st.RecordUsage(ctx, domain.UsageRecord{
		IterationID:    in.IterationID,
		Scope:          domain.UsageScopeManager,
		SessionID:      in.SessionID,
		DayKey:         dayKey,
		InputTokens:    in.InputTokens,
		OutputTokens:   in.OutputTokens,
		TotalTokens:    in.TotalTokens,
		IdempotencyKey: in.IdempotencyKey,
	})
	if err != nil {
		return false, ManagerUsageStatus{}, err
	}
	status, err := m.GetManagerUsage(ctx, in.IterationID)
	return replayed, status, err
}

// GetManagerUsage returns separate manager vs worker daily token usage and limits.
func (m *Manager) GetManagerUsage(ctx context.Context, iterationID string) (ManagerUsageStatus, error) {
	it, err := m.st.GetIteration(ctx, iterationID)
	if err != nil {
		return ManagerUsageStatus{}, err
	}
	cfg, _, err := m.st.GetManagerConfig(ctx, iterationID)
	if err != nil {
		return ManagerUsageStatus{}, err
	}
	dayKey := m.dayKey(cfg.Timezone)
	mgrUsed, err := m.st.SumDailyUsage(ctx, iterationID, domain.UsageScopeManager, dayKey)
	if err != nil {
		return ManagerUsageStatus{}, err
	}
	workerUsed, err := m.st.SumDailyUsage(ctx, iterationID, domain.UsageScopeWorker, dayKey)
	if err != nil {
		return ManagerUsageStatus{}, err
	}
	return ManagerUsageStatus{
		IterationID:            iterationID,
		DayKey:                 dayKey,
		ManagerDailyUsedTokens: mgrUsed,
		ManagerDailyLimit:      it.ManagerDailyTokenLimit,
		ManagerLimitReached:    it.ManagerDailyTokenLimit > 0 && mgrUsed >= it.ManagerDailyTokenLimit,
		WorkerDailyUsedTokens:  workerUsed,
		WorkerDailyLimit:       it.WorkerDailyTokenLimit,
	}, nil
}

// GetStatus returns the full operational state of an iteration's manager planner.
func (m *Manager) GetStatus(ctx context.Context, iterationID string) (ManagerStatus, error) {
	it, err := m.st.GetIteration(ctx, iterationID)
	if err != nil {
		return ManagerStatus{}, err
	}
	cfg, _, err := m.st.GetManagerConfig(ctx, iterationID)
	if err != nil {
		return ManagerStatus{}, err
	}
	lease, err := m.st.GetPlannerLease(ctx, iterationID)
	if err != nil {
		return ManagerStatus{}, err
	}
	usage, err := m.GetManagerUsage(ctx, iterationID)
	if err != nil {
		return ManagerStatus{}, err
	}
	tasks, err := m.st.ListTasks(ctx, iterationID)
	if err != nil {
		return ManagerStatus{}, err
	}
	edges, err := m.st.ListEdges(ctx, iterationID)
	if err != nil {
		return ManagerStatus{}, err
	}
	pendingInbounds, err := m.st.ListPendingInboundMessages(ctx, iterationID)
	if err != nil {
		return ManagerStatus{}, err
	}

	st := ManagerStatus{
		IterationID:            iterationID,
		Config:                 cfg,
		Lease:                  lease,
		PlanFingerprint:        it.PlanFingerprint,
		LastPlannedFingerprint: it.LastPlannedFingerprint,
		LastPlannedAt:          it.LastPlannedAt,
		Usage:                  usage,
		ReadyTaskCount:         len(dag.ComputeReady(tasks, edges).Ready),
		PendingInboundCount:    len(pendingInbounds),
	}
	if sess, err := m.st.GetManagerSession(ctx, iterationID); err == nil {
		st.HasSession = true
		st.Session = &sess
	}
	if sel, err := m.selectManagerCandidate(ctx, iterationID); err == nil {
		st.SelectedCandidate = &sel
	}
	return st, nil
}

func parseProposePlanJSONFields(in *ProposePlanInput) error {
	if in.TasksJSON != "" && len(in.Tasks) == 0 {
		if err := json.Unmarshal([]byte(in.TasksJSON), &in.Tasks); err != nil {
			return fmt.Errorf("%w: invalid tasksJson: %v", ErrInvalidInput, err)
		}
	}
	if in.EdgesJSON != "" && len(in.Edges) == 0 {
		if err := json.Unmarshal([]byte(in.EdgesJSON), &in.Edges); err != nil {
			return fmt.Errorf("%w: invalid edgesJson: %v", ErrInvalidInput, err)
		}
	}
	if in.CancelJSON != "" && len(in.CancelTaskIDs) == 0 {
		if err := json.Unmarshal([]byte(in.CancelJSON), &in.CancelTaskIDs); err != nil {
			return fmt.Errorf("%w: invalid cancelTaskIdsJson: %v", ErrInvalidInput, err)
		}
	}
	if in.ScopeJSON != "" && in.Scope == nil {
		var sc planreview.ScopeSnapshot
		if err := json.Unmarshal([]byte(in.ScopeJSON), &sc); err != nil {
			return fmt.Errorf("%w: invalid scopeJson: %v", ErrInvalidInput, err)
		}
		in.Scope = &sc
	}
	return nil
}

func parseAssessGoalJSONFields(in *AssessGoalInput) error {
	if in.EvidenceJSON != "" && len(in.Evidence) == 0 {
		if err := json.Unmarshal([]byte(in.EvidenceJSON), &in.Evidence); err != nil {
			return fmt.Errorf("%w: invalid evidenceJson: %v", ErrInvalidInput, err)
		}
	}
	if in.MissingCriteriaJSON != "" && len(in.MissingCriteria) == 0 {
		if err := json.Unmarshal([]byte(in.MissingCriteriaJSON), &in.MissingCriteria); err != nil {
			return fmt.Errorf("%w: invalid missingCriteriaJson: %v", ErrInvalidInput, err)
		}
	}
	return nil
}

func canonicalExploreKey(title, scope string) string {
	norm := func(s string) string {
		return strings.ToLower(strings.Join(strings.Fields(strings.TrimSpace(s)), " "))
	}
	nt := norm(title)
	ns := norm(scope)
	if ns == "" {
		return nt
	}
	return nt + "|" + ns
}

func isOutOfScope(cand ExploreCandidateInput, allowed, forbidden []string) bool {
	if cand.OutOfScope {
		return true
	}
	targets := make([]string, 0, 1+len(cand.Paths))
	if s := strings.TrimSpace(cand.Scope); s != "" {
		targets = append(targets, s)
	}
	for _, p := range cand.Paths {
		if s := strings.TrimSpace(p); s != "" {
			targets = append(targets, s)
		}
	}
	for _, t := range targets {
		if _, ok := domain.NormalizeScopePath(t); !ok {
			return true
		}
	}
	for _, f := range forbidden {
		f = strings.TrimSpace(f)
		if f == "" {
			continue
		}
		for _, t := range targets {
			if matchesScope(t, f) {
				return true
			}
		}
	}
	if len(allowed) == 0 {
		return false
	}
	if len(targets) == 0 {
		return true
	}
	for _, t := range targets {
		matched := false
		for _, a := range allowed {
			if matchesScope(t, strings.TrimSpace(a)) {
				matched = true
				break
			}
		}
		if !matched {
			return true
		}
	}
	return false
}

func matchesScope(target, rule string) bool {
	return domain.MatchScopePath(rule, target)
}

func computeBackoffInterval(baseMs, maxMs int64, mult, consecutiveEmpty int) int64 {
	if baseMs <= 0 {
		baseMs = store.DefaultExploreBaseIntervalMs
	}
	if maxMs < baseMs {
		maxMs = baseMs
	}
	if mult < 2 {
		mult = 2
	}
	if consecutiveEmpty <= 1 {
		return baseMs
	}
	interval := baseMs
	for i := 1; i < consecutiveEmpty; i++ {
		if interval > maxMs/int64(mult) {
			return maxMs
		}
		interval *= int64(mult)
	}
	if interval > maxMs {
		return maxMs
	}
	return interval
}

// ReconcileReport summarizes active manager sessions reconciled after restart or event gap.
type ReconcileReport struct {
	Checked      int `json:"checked"`
	Finalized    int `json:"finalized"`
	StillRunning int `json:"stillRunning"`
	Errors       int `json:"errors"`
}

// Reconcile inspects manager sessions that still record an active turn after restart or event gap.
// If the gateway reports that the turn already ended, it finalizes usage and releases the planner lease idempotently.
func (m *Manager) Reconcile(ctx context.Context) (ReconcileReport, error) {
	var report ReconcileReport
	if m.topics == nil {
		return report, nil
	}
	sessions, err := m.st.ListActiveManagerSessions(ctx)
	if err != nil {
		return report, err
	}
	for _, sess := range sessions {
		m.reconcileSession(ctx, sess, &report)
	}
	return report, nil
}

// ReconcileIteration does the same for one iteration while the plugin runs, and has a plan that was sent back redone.
func (m *Manager) ReconcileIteration(ctx context.Context, iterationID string) error {
	if m.topics == nil {
		return nil
	}
	sess, err := m.st.GetManagerSession(ctx, iterationID)
	if errors.Is(err, domain.ErrNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	if sess.ActiveTurnID == "" {
		return m.redoSentBackPlan(ctx, iterationID)
	}
	var report ReconcileReport
	m.reconcileSession(ctx, sess, &report)
	if report.Errors > 0 {
		return fmt.Errorf("planner: the main agent's session of %s could not be read", iterationID)
	}
	return nil
}

func (m *Manager) reconcileSession(ctx context.Context, sess store.ManagerSession, report *ReconcileReport) {
	report.Checked++
	if sess.TopicID == "" {
		if m.releaseLostTurn(ctx, sess.IterationID, sess.ActiveTurnID) != nil {
			report.Errors++
			return
		}
		report.Finalized++
		return
	}
	got, gErr := m.topics.GetTopic(ctx, gatewayplugin.GetTopicParams{TopicID: sess.TopicID})
	if topicsclient.IsNoSuchTopic(gErr) {
		if m.releaseLostTurn(ctx, sess.IterationID, sess.ActiveTurnID) != nil {
			report.Errors++
			return
		}
		report.Finalized++
		return
	}
	if gErr != nil {
		report.Errors++
		return
	}
	if got.Topic.Busy || (got.LatestTurn != nil && got.LatestTurn.Status == gatewayplugin.TopicTurnStatusRunning) {
		report.StillRunning++
		// Its lease lasts as long as its turn: with the lease gone a second turn would be started beside it.
		m.keepLease(ctx, sess)
		return
	}
	// After a gateway restart the topic is idle and LatestTurn is nil (or an older/history turn).
	if got.LatestTurn == nil || got.LatestTurn.TurnID != sess.ActiveTurnID {
		if m.releaseLostTurn(ctx, sess.IterationID, sess.ActiveTurnID) != nil {
			report.Errors++
			return
		}
		report.Finalized++
		return
	}
	turn := *got.LatestTurn
	if turn.TopicID == "" {
		turn.TopicID = sess.TopicID
	}
	if _, hErr := m.handleTopicTurnEnded(ctx, turn); hErr != nil {
		report.Errors++
		return
	}
	report.Finalized++
}

func (m *Manager) releaseLostTurn(ctx context.Context, iterationID, activeTurnID string) error {
	unlock := m.lockIteration(iterationID)
	defer unlock()
	sess, err := m.st.GetManagerSession(ctx, iterationID)
	if errors.Is(err, domain.ErrNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	if sess.ActiveTurnID == "" || (activeTurnID != "" && sess.ActiveTurnID != activeTurnID) {
		return nil
	}
	if sess.ActiveLeaseToken != "" {
		leaseStatus, _ := m.st.GetPlannerLease(ctx, sess.IterationID)
		if leaseStatus.SessionID != "" && leaseStatus.Token == sess.ActiveLeaseToken {
			_, _ = m.st.ReleasePlannerLease(ctx, sess.IterationID, leaseStatus.SessionID, sess.ActiveLeaseToken)
		}
	}
	sess.ActiveTurnID = ""
	sess.ActiveRunKind = ""
	sess.ActiveLeaseToken = ""
	sess.ActiveFingerprint = ""
	_, err = m.st.SaveManagerSession(ctx, sess)
	return err
}

func (m *Manager) keepLease(ctx context.Context, sess store.ManagerSession) {
	if sess.ActiveTurnID == "" || sess.ActiveLeaseToken == "" {
		return
	}
	lease, err := m.st.GetPlannerLease(ctx, sess.IterationID)
	if err != nil || !lease.Active || lease.Token != sess.ActiveLeaseToken {
		return
	}
	cfg, _, err := m.st.GetManagerConfig(ctx, sess.IterationID)
	if err != nil {
		return
	}
	_, _ = m.st.RenewPlannerLease(ctx, sess.IterationID, lease.SessionID, lease.Token, time.Duration(cfg.LeaseTTLMs)*time.Millisecond)
}
