package scheduler

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/dag"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/topicsclient"
)

// Manager implements I10: stable priority queue, atomic concurrency claiming,
// single-active-planner lease enforcement, event-driven backfill, restart recovery,
// and pluggable dispatch gates for downstream packages.
type Manager struct {
	store            *store.Store
	planReview       *planreview.Manager
	starter          AttemptStarter
	availability     AgentAvailabilityProvider
	plannerSessionID string
	leaseTTL         time.Duration
	onTaskSucceeded  func(ctx context.Context, it domain.Iteration, ev execution.AttemptFinishedEvent) (domain.TaskStatus, string)

	gatesMu sync.RWMutex
	gates   []DispatchGate

	iterLocksMu sync.Mutex
	iterLocks   map[string]*sync.Mutex
}

func NewManager(deps Dependencies) *Manager {
	ttl := deps.LeaseTTL
	if ttl <= 0 {
		ttl = DefaultPlannerLeaseTTL
	}
	sessID := strings.TrimSpace(deps.PlannerSessionID)
	if sessID == "" {
		sessID = newSchedulerSessionID()
	}
	m := &Manager{
		store:            deps.Store,
		planReview:       deps.PlanReview,
		starter:          deps.Starter,
		availability:     deps.Availability,
		plannerSessionID: sessID,
		leaseTTL:         ttl,
		onTaskSucceeded:  deps.OnTaskAttemptSucceeded,
		iterLocks:        make(map[string]*sync.Mutex),
	}
	// Built-in gates run first: iteration status (I34/lifecycle) and plan approval (I09).
	m.gates = []DispatchGate{
		iterationStatusGate(),
		planApprovalGate(deps.PlanReview),
	}
	return m
}

func newSchedulerSessionID() string {
	var buf [8]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return fmt.Sprintf("scheduler:%d", time.Now().UnixNano())
	}
	return "scheduler:" + hex.EncodeToString(buf[:])
}

func (m *Manager) lockIteration(iterationID string) func() {
	m.iterLocksMu.Lock()
	mu, ok := m.iterLocks[iterationID]
	if !ok {
		mu = &sync.Mutex{}
		m.iterLocks[iterationID] = mu
	}
	m.iterLocksMu.Unlock()
	mu.Lock()
	return mu.Unlock
}

// RegisterGate appends a custom DispatchGate (e.g. time window, token budget, task cap, shared-dir).
// Replacing an existing gate with the same Name() keeps registration idempotent.
func (m *Manager) RegisterGate(gate DispatchGate) {
	if gate == nil || strings.TrimSpace(gate.Name()) == "" {
		return
	}
	m.gatesMu.Lock()
	defer m.gatesMu.Unlock()
	for i, existing := range m.gates {
		if existing.Name() == gate.Name() {
			m.gates[i] = gate
			return
		}
	}
	m.gates = append(m.gates, gate)
}

// UnregisterGate removes a custom DispatchGate by name.
func (m *Manager) UnregisterGate(name string) {
	m.gatesMu.Lock()
	defer m.gatesMu.Unlock()
	for i, existing := range m.gates {
		if existing.Name() == name {
			m.gates = append(m.gates[:i], m.gates[i+1:]...)
			return
		}
	}
}

func (m *Manager) snapshotGates() []DispatchGate {
	m.gatesMu.RLock()
	defer m.gatesMu.RUnlock()
	out := make([]DispatchGate, len(m.gates))
	copy(out, m.gates)
	return out
}

// SaveDispatchConfig persists runtime launch parameters for an iteration.
func (m *Manager) SaveDispatchConfig(ctx context.Context, cfg store.DispatchConfig) (store.DispatchConfig, error) {
	return m.store.SaveDispatchConfig(ctx, cfg)
}

// GetDispatchConfig retrieves runtime launch parameters for an iteration.
func (m *Manager) GetDispatchConfig(ctx context.Context, iterationID string) (store.DispatchConfig, bool, error) {
	return m.store.GetDispatchConfig(ctx, iterationID)
}

// AcquirePlannerLease acquires or takes over (if expired) the single-active-planner lease.
func (m *Manager) AcquirePlannerLease(ctx context.Context, iterationID, sessionID string, ttl time.Duration) (store.PlannerLease, error) {
	if ttl <= 0 {
		ttl = m.leaseTTL
	}
	return m.store.AcquirePlannerLease(ctx, iterationID, sessionID, ttl)
}

// RenewPlannerLease extends an active planner lease.
func (m *Manager) RenewPlannerLease(ctx context.Context, iterationID, sessionID, token string, ttl time.Duration) (store.PlannerLease, error) {
	if ttl <= 0 {
		ttl = m.leaseTTL
	}
	return m.store.RenewPlannerLease(ctx, iterationID, sessionID, token, ttl)
}

// ReleasePlannerLease releases an active planner lease held by (sessionID, token).
func (m *Manager) ReleasePlannerLease(ctx context.Context, iterationID, sessionID, token string) (bool, error) {
	return m.store.ReleasePlannerLease(ctx, iterationID, sessionID, token)
}

// GetPlannerLease inspects the current planner lease for an iteration.
func (m *Manager) GetPlannerLease(ctx context.Context, iterationID string) (store.PlannerLeaseStatus, error) {
	return m.store.GetPlannerLease(ctx, iterationID)
}

// Status returns a read-only snapshot of an iteration's queue, active claims, and lease.
func (m *Manager) Status(ctx context.Context, iterationID string) (QueueStatus, error) {
	if strings.TrimSpace(iterationID) == "" {
		return QueueStatus{}, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	it, err := m.store.GetIteration(ctx, iterationID)
	if err != nil {
		return QueueStatus{}, err
	}
	tasks, err := m.store.ListTasks(ctx, iterationID)
	if err != nil {
		return QueueStatus{}, err
	}
	edges, err := m.store.ListEdges(ctx, iterationID)
	if err != nil {
		return QueueStatus{}, err
	}
	claims, err := m.store.ListActiveDispatchClaims(ctx, iterationID)
	if err != nil {
		return QueueStatus{}, err
	}
	lease, err := m.store.GetPlannerLease(ctx, iterationID)
	if err != nil {
		return QueueStatus{}, err
	}

	readyReport := dag.ComputeReady(tasks, edges)
	blockedCount := 0
	for _, t := range tasks {
		if t.Status == domain.TaskBlocked || t.Status == domain.TaskFailed {
			blockedCount++
		} else if t.Status == domain.TaskQueued && !readyReport.Info[t.ID].Ready {
			blockedCount++
		}
	}

	avail := it.MaxConcurrency - len(claims)
	if avail < 0 {
		avail = 0
	}
	out := QueueStatus{
		IterationID:     it.ID,
		IterationStatus: it.Status,
		MaxConcurrency:  it.MaxConcurrency,
		ActiveCount:     len(claims),
		AvailableSlots:  avail,
		ActiveClaims:    claims,
		ReadyQueue:      readyReport.Ready,
		BlockedCount:    blockedCount,
		Lease:           lease,
	}
	if m.planReview != nil {
		if dp, dpErr := m.planReview.DispatchablePlan(ctx, iterationID); dpErr == nil {
			out.PlanApproved = dp.Approved
			out.ActivePlanVersion = dp.ActiveVersionNo
			out.PendingPlanVersion = dp.PendingVersionNo
		}
	}
	return out, nil
}

// Wake evaluates ready tasks in priority order, enforces the single-active-planner lease
// and all registered DispatchGates, atomically claims up to MaxConcurrency, and opens
// isolated execution sessions without calling the manager agent.
func (m *Manager) Wake(ctx context.Context, req WakeRequest) (WakeResult, error) {
	iterID := strings.TrimSpace(req.IterationID)
	if iterID == "" {
		return WakeResult{}, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	if m.starter == nil {
		return WakeResult{}, ErrExecutionUnavailable
	}

	unlock := m.lockIteration(iterID)
	defer unlock()

	result := WakeResult{
		IterationID: iterID,
		Reason:      strings.TrimSpace(req.Reason),
	}

	// Single-active-planner enforcement: only one session schedules an iteration at a time.
	leaseSession := strings.TrimSpace(req.PlannerSessionID)
	leaseToken := strings.TrimSpace(req.LeaseToken)
	releaseOwnedLease := false
	if leaseSession == "" {
		leaseSession = m.plannerSessionID
		lease, err := m.store.AcquirePlannerLease(ctx, iterID, leaseSession, m.leaseTTL)
		if err != nil {
			if errors.Is(err, store.ErrPlannerLeaseHeld) {
				if st, stErr := m.store.GetPlannerLease(ctx, iterID); stErr == nil {
					result.LeaseHeldBy = st.SessionID
				}
				return result, nil
			}
			return result, err
		}
		leaseToken = lease.Token
		releaseOwnedLease = true
		defer func() {
			if releaseOwnedLease {
				_, _ = m.store.ReleasePlannerLease(context.Background(), iterID, leaseSession, leaseToken)
			}
		}()
	} else {
		if leaseToken == "" {
			return result, fmt.Errorf("%w: leaseToken is required when plannerSessionId is provided", ErrInvalidInput)
		}
		st, err := m.store.GetPlannerLease(ctx, iterID)
		if err != nil {
			return result, err
		}
		if !st.Active || st.SessionID != leaseSession || st.Token != leaseToken {
			return result, store.ErrPlannerLeaseLost
		}
	}

	actor := strings.TrimSpace(req.Actor)
	if actor == "" {
		actor = "plugin:iteration"
	}

	// Loop so that if a StartAttempt fails and frees a slot, we can immediately fill it with the next ready task.
	attemptedTasks := make(map[string]struct{})
	for {
		it, err := m.store.GetIteration(ctx, iterID)
		if err != nil {
			return result, err
		}
		result.MaxConcurrency = it.MaxConcurrency

		activeClaims, err := m.store.ListActiveDispatchClaims(ctx, iterID)
		if err != nil {
			return result, err
		}
		if result.ActiveBefore == 0 && len(result.Dispatched) == 0 && len(result.FailedStarts) == 0 {
			result.ActiveBefore = len(activeClaims)
		}
		result.ActiveAfter = len(activeClaims)

		now := time.UnixMilli(m.store.NowMs()).UTC()
		gates := m.snapshotGates()

		// 1. Evaluate iteration-level gates before claiming anything.
		if blocked, gateErr := evalGates(ctx, gates, DispatchGateContext{
			Iteration:    it,
			ActiveClaims: len(activeClaims),
			Now:          now,
		}); gateErr != nil {
			return result, gateErr
		} else if blocked != nil {
			result.Blocked = append(result.Blocked, *blocked)
			return result, nil
		}

		availSlots := it.MaxConcurrency - len(activeClaims)
		if availSlots <= 0 {
			return result, nil
		}

		// Read DispatchConfig after evalGates so a config saved concurrently while
		// gates were running (e.g. dispatch_config gate) is never missed by StartAttempt.
		cfg, _, err := m.store.GetDispatchConfig(ctx, iterID)
		if err != nil {
			return result, err
		}
		var approvedAgents map[string]struct{}
		if cfg.HasApprovedAgents {
			approvedAgents = make(map[string]struct{}, len(cfg.ApprovedAgents))
			for _, a := range cfg.ApprovedAgents {
				if trimmed := strings.TrimSpace(a); trimmed != "" {
					approvedAgents[trimmed] = struct{}{}
				}
			}
		}

		// 2. Load runtime agent availability (optional provider) and augment with active session counts.
		agentStates, err := m.loadAgentStates(ctx, iterID, activeClaims)
		if err != nil {
			return result, err
		}

		// 3. Evaluate ready tasks and claim up to availSlots atomically.
		claimed, readyCount, taskBlocked, err := m.claimReadyBatch(
			ctx, it, availSlots, leaseSession, leaseToken, actor,
			gates, now, agentStates, approvedAgents, attemptedTasks,
		)
		if err != nil {
			return result, err
		}
		if readyCount > result.ReadyCount {
			result.ReadyCount = readyCount
		}
		result.Blocked = append(result.Blocked, taskBlocked...)

		if len(claimed) == 0 {
			return result, nil
		}

		// 4. Launch isolated work sessions outside the SQLite transaction.
		slotFreed := false
		resolvedGrant := m.store.ResolveIterationGrant(ctx, iterID, cfg.GrantID, cfg.ScopeID, cfg.Purpose)
		for _, item := range claimed {
			attemptedTasks[item.claim.TaskID] = struct{}{}
			startReq := execution.StartAttemptRequest{
				IterationID:    iterID,
				TaskID:         item.claim.TaskID,
				AgentID:        item.claim.AgentID,
				Model:          item.claim.Model,
				Thinking:       item.claim.Thinking,
				Host:           cfg.Host,
				Cwd:            cfg.Cwd,
				RepoRoot:       cfg.RepoRoot,
				BaseRef:        cfg.BaseRef,
				UseWorktree:    cfg.UseWorktree,
				GrantID:        resolvedGrant.GrantID,
				ScopeID:        resolvedGrant.ScopeID,
				Purpose:        resolvedGrant.Purpose,
				ParentTopicID:  resolvedGrant.ParentTopicID,
				Platform:       cfg.Platform,
				Channel:        cfg.Channel,
				OperationID:    item.claim.OperationID,
				MaxReminders:   cfg.MaxReminders,
				MaxPromptRunes: cfg.MaxPromptRunes,
				Actor:          actor,
			}
			started, startErr := m.starter.StartAttempt(ctx, startReq)
			if startErr != nil {
				claimReason := "start_failed"
				nextStatus := domain.TaskFailed
				waitReason := "start_failed"
				if topicsclient.IsAuthorizationOrCardError(startErr) {
					claimReason = "authorization_required"
					nextStatus = domain.TaskBlocked
					waitReason = "waiting_human_authorization"
				}
				_, _, _ = m.store.ReleaseDispatchClaim(
					ctx,
					item.claim.ID,
					store.ClaimStateFailed,
					claimReason,
					startErr.Error(),
					nextStatus,
					waitReason,
					fmt.Sprintf("evt-claim-fail:%s:%s:c%d", iterID, item.claim.TaskID, item.claim.ClaimNo),
					actor,
				)
				result.FailedStarts = append(result.FailedStarts, FailedStartItem{
					TaskID:  item.claim.TaskID,
					ClaimID: item.claim.ID,
					AgentID: item.claim.AgentID,
					Error:   startErr.Error(),
				})
				slotFreed = true
				continue
			}

			updatedClaim, markErr := m.store.MarkDispatchClaimDispatched(
				ctx,
				item.claim.ID,
				started.Session.AttemptNo,
				started.Session.TopicID,
			)
			if markErr != nil {
				return result, markErr
			}
			result.Dispatched = append(result.Dispatched, DispatchedItem{
				Claim:             updatedClaim,
				AttemptNo:         started.Session.AttemptNo,
				TopicID:           started.Session.TopicID,
				Replayed:          started.Replayed,
				SkippedCandidates: item.skipped,
			})
		}

		afterClaims, err := m.store.ListActiveDispatchClaims(ctx, iterID)
		if err != nil {
			return result, err
		}
		result.ActiveAfter = len(afterClaims)

		if !slotFreed || len(afterClaims) >= it.MaxConcurrency {
			return result, nil
		}
	}
}

type claimedTask struct {
	claim   store.DispatchClaim
	skipped []roles.SkippedCandidate
}

func (m *Manager) claimReadyBatch(
	ctx context.Context,
	it domain.Iteration,
	availSlots int,
	leaseSession, leaseToken, actor string,
	gates []DispatchGate,
	now time.Time,
	agentStates map[string]roles.AgentAvailability,
	approvedAgents map[string]struct{},
	attemptedTasks map[string]struct{},
) ([]claimedTask, int, []BlockedItem, error) {
	tasks, err := m.store.ListTasks(ctx, it.ID)
	if err != nil {
		return nil, 0, nil, err
	}
	edges, err := m.store.ListEdges(ctx, it.ID)
	if err != nil {
		return nil, 0, nil, err
	}
	allRoles, err := m.store.ListRoleCandidates(ctx, it.ID)
	if err != nil {
		return nil, 0, nil, err
	}
	var workerCandidates []domain.RoleCandidate
	for _, r := range allRoles {
		if r.Role == domain.RoleWorker {
			workerCandidates = append(workerCandidates, r)
		}
	}

	readyReport := dag.ComputeReady(tasks, edges)
	readyCount := len(readyReport.Ready)
	if readyCount == 0 {
		return nil, 0, nil, nil
	}

	// Filter ready tasks through task-level and candidate-level gates outside SQLite tx
	// (gates may read SQLite or external state).
	type candidatePlan struct {
		task      domain.Task
		selection roles.SelectionResult
	}
	var planned []candidatePlan
	var blocked []BlockedItem

	activeNow := it.MaxConcurrency - availSlots
	for _, task := range readyReport.Ready {
		if len(planned) >= availSlots {
			break
		}
		if _, alreadyTried := attemptedTasks[task.ID]; alreadyTried {
			continue
		}
		tCopy := task
		b, gateErr := evalGates(ctx, gates, DispatchGateContext{
			Iteration:    it,
			ActiveClaims: activeNow + len(planned),
			Now:          now,
			Task:         &tCopy,
		})
		if gateErr != nil {
			return nil, readyCount, blocked, gateErr
		}
		if b != nil {
			blocked = append(blocked, *b)
			if b.Scope == GateScopeIteration {
				break
			}
			continue
		}

		sel, selBlocked, selErr := m.selectCandidateWithGates(
			ctx, it, activeNow+len(planned), now, &tCopy,
			workerCandidates, agentStates, approvedAgents, gates,
		)
		if selErr != nil {
			if errors.Is(selErr, roles.ErrNoAvailableCandidate) {
				blocked = append(blocked, selBlocked...)
				blocked = append(blocked, BlockedItem{
					TaskID: task.ID,
					Gate:   "role_selection",
					Code:   "no_available_worker",
					Reason: selErr.Error(),
					Scope:  GateScopeIteration,
				})
				break
			}
			return nil, readyCount, blocked, selErr
		}
		blocked = append(blocked, selBlocked...)
		planned = append(planned, candidatePlan{task: task, selection: sel})
	}

	if len(planned) == 0 {
		return nil, readyCount, blocked, nil
	}

	// Atomically re-verify lease, iteration status, concurrency slots, and task states in SQLite tx.
	var claimed []claimedTask
	err = m.store.WithTx(ctx, func(tx *sql.Tx) error {
		if err := m.store.VerifyPlannerLeaseTx(ctx, tx, it.ID, leaseSession, leaseToken); err != nil {
			return err
		}
		curIt, err := m.store.GetIterationTx(ctx, tx, it.ID)
		if err != nil {
			return err
		}
		if curIt.Status != domain.IterationRunning {
			return nil
		}
		curActive, err := m.store.ListActiveDispatchClaimsTx(ctx, tx, it.ID)
		if err != nil {
			return err
		}
		remaining := curIt.MaxConcurrency - len(curActive)
		if remaining <= 0 {
			return nil
		}

		// Re-check approved plan snapshot inside the same tx if planreview is enabled.
		approvedTaskIDs, hasPlanCheck, err := loadApprovedTaskSetTx(ctx, m.store, tx, it.ID, m.planReview != nil)
		if err != nil {
			return err
		}

		for _, p := range planned {
			if len(claimed) >= remaining {
				break
			}
			if hasPlanCheck {
				if _, ok := approvedTaskIDs[p.task.ID]; !ok {
					continue
				}
			}
			c, claimErr := m.store.CreateDispatchClaimTx(ctx, tx, store.CreateDispatchClaimInput{
				IterationID:       it.ID,
				TaskID:            p.task.ID,
				AgentID:           p.selection.Candidate.AgentID,
				Model:             p.selection.Candidate.Model,
				Thinking:          p.selection.Candidate.Thinking,
				PlannerSessionID:  leaseSession,
				PlannerLeaseToken: leaseToken,
				Actor:             actor,
			})
			if errors.Is(claimErr, store.ErrTaskNotClaimable) {
				continue
			}
			if claimErr != nil {
				return claimErr
			}
			claimed = append(claimed, claimedTask{
				claim:   c,
				skipped: p.selection.Skipped,
			})
		}
		return nil
	})
	if err != nil {
		return nil, readyCount, blocked, err
	}
	return claimed, readyCount, blocked, nil
}

func (m *Manager) selectCandidateWithGates(
	ctx context.Context,
	it domain.Iteration,
	activeClaims int,
	now time.Time,
	task *domain.Task,
	workerCandidates []domain.RoleCandidate,
	baseStates map[string]roles.AgentAvailability,
	approvedAgents map[string]struct{},
	gates []DispatchGate,
) (roles.SelectionResult, []BlockedItem, error) {
	states := make(map[string]roles.AgentAvailability, len(baseStates))
	for k, v := range baseStates {
		states[k] = v
	}
	var blocked []BlockedItem

	for i := range workerCandidates {
		cand := workerCandidates[i]
		b, err := evalGates(ctx, gates, DispatchGateContext{
			Iteration:    it,
			ActiveClaims: activeClaims,
			Now:          now,
			Task:         task,
			Candidate:    &cand,
		})
		if err != nil {
			return roles.SelectionResult{}, blocked, err
		}
		if b != nil {
			blocked = append(blocked, *b)
			if b.Scope == GateScopeCandidate {
				states[cand.AgentID] = roles.AgentAvailability{
					Status: roles.AgentUnavailable,
					Reason: b.Code,
				}
				continue
			}
			// Iteration or task scope denial stops selection.
			return roles.SelectionResult{}, blocked, roles.ErrNoAvailableCandidate
		}
	}

	sel, err := roles.SelectCandidate(workerCandidates, states, approvedAgents)
	return sel, blocked, err
}

func (m *Manager) loadAgentStates(
	ctx context.Context,
	iterationID string,
	activeClaims []store.DispatchClaim,
) (map[string]roles.AgentAvailability, error) {
	states := make(map[string]roles.AgentAvailability)
	if m.availability != nil {
		provided, err := m.availability.AgentStates(ctx, iterationID)
		if err != nil {
			return nil, fmt.Errorf("load agent availability: %w", err)
		}
		for k, v := range provided {
			states[k] = v
		}
	}
	counts := make(map[string]int, len(activeClaims))
	for _, c := range activeClaims {
		counts[c.AgentID]++
	}
	for agentID, n := range counts {
		st := states[agentID]
		st.ActiveSessions = n
		if st.Status == "" || st.Status == roles.AgentAvailable {
			st.Status = roles.AgentBusy
		}
		states[agentID] = st
	}
	return states, nil
}

func evalGates(ctx context.Context, gates []DispatchGate, gctx DispatchGateContext) (*BlockedItem, error) {
	for _, gate := range gates {
		dec, err := gate.Check(ctx, gctx)
		if err != nil {
			// Fail closed on gate errors.
			return nil, fmt.Errorf("dispatch gate %q failed: %w", gate.Name(), err)
		}
		if !dec.Allow {
			scope := dec.Scope
			if scope == "" {
				if gctx.Candidate != nil {
					scope = GateScopeCandidate
				} else if gctx.Task != nil {
					scope = GateScopeTask
				} else {
					scope = GateScopeIteration
				}
			}
			taskID := ""
			if gctx.Task != nil {
				taskID = gctx.Task.ID
			}
			return &BlockedItem{
				TaskID: taskID,
				Gate:   gate.Name(),
				Code:   dec.Code,
				Reason: dec.Reason,
				Scope:  scope,
			}, nil
		}
	}
	return nil, nil
}

func loadApprovedTaskSetTx(
	ctx context.Context,
	st *store.Store,
	tx *sql.Tx,
	iterationID string,
	enabled bool,
) (map[string]struct{}, bool, error) {
	if !enabled {
		return nil, false, nil
	}
	settings, err := st.GetPlanSettingsTx(ctx, tx, iterationID)
	if err != nil {
		return nil, true, err
	}
	if settings.ActiveVersionNo <= 0 {
		return map[string]struct{}{}, true, nil
	}
	rec, err := st.GetPlanVersionTx(ctx, tx, iterationID, settings.ActiveVersionNo)
	if err != nil {
		return nil, true, err
	}
	var snap planreview.PlanSnapshot
	if err := json.Unmarshal([]byte(rec.SnapshotJSON), &snap); err != nil {
		return nil, true, fmt.Errorf("decode active plan snapshot: %w", err)
	}
	approved := make(map[string]struct{}, len(snap.Tasks))
	for _, t := range snap.Tasks {
		if t.Status != domain.TaskCancelled && t.Status != domain.TaskSkipped {
			approved[t.ID] = struct{}{}
		}
	}
	return approved, true, nil
}

// HandleAttemptFinished releases the finished task's concurrency slot, updates its task status
// out of running, and immediately wakes the scheduler to backfill the freed slot.
func (m *Manager) HandleAttemptFinished(ctx context.Context, ev execution.AttemptFinishedEvent) (WakeResult, error) {
	it, err := m.store.GetIteration(ctx, ev.IterationID)
	if err != nil {
		return WakeResult{}, err
	}
	if it.Status == domain.IterationTerminated {
		if claim, cErr := m.store.GetActiveDispatchClaimByTask(ctx, ev.IterationID, ev.TaskID); cErr == nil {
			_, _, _ = m.store.ReleaseDispatchClaim(
				ctx, claim.ID, store.ClaimStateReleased, "iteration_terminated", "",
				domain.TaskCancelled, "iteration_terminated",
				fmt.Sprintf("evt-claim-term:%s:%s:a%d", ev.IterationID, ev.TaskID, ev.AttemptNo),
				"plugin:iteration",
			)
		}
		return WakeResult{IterationID: ev.IterationID, Reason: "iteration_terminated_ignored"}, nil
	}

	nextStatus, waitReason, claimState := m.resolveFinishedTransition(ctx, it, ev)

	claim, err := m.store.GetActiveDispatchClaimByTask(ctx, ev.IterationID, ev.TaskID)
	if err == nil {
		if claim.AttemptNo > 0 && ev.AttemptNo > 0 && claim.AttemptNo != ev.AttemptNo {
			return WakeResult{IterationID: ev.IterationID, Reason: "stale_attempt_ignored"}, nil
		}
		_, _, relErr := m.store.ReleaseDispatchClaim(
			ctx,
			claim.ID,
			claimState,
			ev.OutcomeReason,
			ev.ErrorMessage,
			nextStatus,
			waitReason,
			fmt.Sprintf("evt-claim-done:%s:%s:a%d", ev.IterationID, ev.TaskID, ev.AttemptNo),
			"plugin:iteration",
		)
		if relErr != nil {
			return WakeResult{}, relErr
		}
	} else if errors.Is(err, domain.ErrNotFound) {
		// Rework, direct attempts, or attempts whose claim was yielded while waiting on a
		// human permission card may finish without an active dispatch claim; still transition
		// the task for the latest attempt so verification/acceptance or blocked state proceeds cleanly.
		if ev.AttemptNo > 0 {
			if latestNo, lErr := m.store.GetLatestAttemptNo(ctx, ev.IterationID, ev.TaskID); lErr == nil && latestNo > ev.AttemptNo {
				return WakeResult{IterationID: ev.IterationID, Reason: "stale_attempt_ignored"}, nil
			}
		}
		if task, tErr := m.store.GetTask(ctx, ev.IterationID, ev.TaskID); tErr == nil &&
			(task.Status == domain.TaskRunning ||
				(task.Status == domain.TaskBlocked && strings.HasPrefix(task.WaitReason, "waiting_permission"))) {
			if _, uErr := m.store.UpdateTaskStatus(
				ctx,
				ev.IterationID,
				ev.TaskID,
				task.Version,
				nextStatus,
				waitReason,
				fmt.Sprintf("evt-attempt-done:%s:%s:a%d", ev.IterationID, ev.TaskID, ev.AttemptNo),
				"plugin:iteration",
			); uErr != nil && !errors.Is(uErr, domain.ErrVersionConflict) {
				return WakeResult{}, uErr
			}
		}
	} else {
		return WakeResult{}, err
	}

	if m.starter == nil {
		return WakeResult{IterationID: ev.IterationID, Reason: "attempt_finished"}, nil
	}
	return m.Wake(ctx, WakeRequest{
		IterationID: ev.IterationID,
		Reason:      "attempt_finished",
	})
}

func (m *Manager) resolveFinishedTransition(
	ctx context.Context,
	it domain.Iteration,
	ev execution.AttemptFinishedEvent,
) (domain.TaskStatus, string, store.DispatchClaimState) {
	switch ev.State {
	case store.SessionStateSucceeded:
		if m.onTaskSucceeded != nil {
			if st, wr := m.onTaskSucceeded(ctx, it, ev); st != "" {
				return st, wr, store.ClaimStateReleased
			}
		}
		if it.VerificationMode == domain.VerifyNone {
			return domain.TaskPendingAccept, "", store.ClaimStateReleased
		}
		return domain.TaskVerifying, "", store.ClaimStateReleased
	case store.SessionStateStopped:
		reason := ev.OutcomeReason
		if reason == "" {
			reason = "session_stopped"
		}
		return domain.TaskBlocked, reason, store.ClaimStateReleased
	default:
		reason := ev.OutcomeReason
		if reason == "" {
			reason = "attempt_failed"
		}
		return domain.TaskFailed, reason, store.ClaimStateFailed
	}
}

// Recover reconciles active claims after a plugin or gateway restart without re-dispatching
// in-flight work, then wakes all running iterations to fill any remaining concurrency slots.
func (m *Manager) Recover(ctx context.Context) (RecoverReport, error) {
	var report RecoverReport
	claims, err := m.store.ListActiveDispatchClaims(ctx, "")
	if err != nil {
		return report, err
	}

	for _, claim := range claims {
		report.ClaimsChecked++
		if err := m.reconcileClaim(ctx, claim, &report); err != nil {
			report.Errors++
		}
	}

	runningIDs, err := m.store.ListIterationIDsByStatus(ctx, domain.IterationRunning)
	if err != nil {
		return report, err
	}
	for _, iterID := range runningIDs {
		report.IterationsWoken++
		res, wakeErr := m.Wake(ctx, WakeRequest{
			IterationID: iterID,
			Reason:      "startup_recover",
		})
		if wakeErr != nil {
			report.Errors++
			continue
		}
		report.TasksDispatched += len(res.Dispatched)
	}
	return report, nil
}

func (m *Manager) reconcileClaim(ctx context.Context, claim store.DispatchClaim, report *RecoverReport) error {
	unlock := m.lockIteration(claim.IterationID)
	defer unlock()

	// Re-read active claims under the iteration lock so an in-flight Wake/StartAttempt
	// claim is never mistaken for a pre-crash leftover.
	active, err := m.store.ListActiveDispatchClaims(ctx, claim.IterationID)
	if err != nil {
		return err
	}
	found := false
	for _, c := range active {
		if c.ID == claim.ID {
			claim = c
			found = true
			break
		}
	}
	if !found {
		return nil
	}

	if claim.State == store.ClaimStateClaimed {
		att, err := m.store.FindAttemptByOperationID(ctx, claim.OperationID)
		if errors.Is(err, domain.ErrNotFound) {
			// Crashed between DB claim and StartAttempt: revert task to queued and abandon claim.
			_, _, relErr := m.store.ReleaseDispatchClaim(
				ctx, claim.ID, store.ClaimStateAbandoned,
				"restart_before_start", "",
				domain.TaskQueued, "",
				fmt.Sprintf("evt-claim-abandon:%s:%s:c%d", claim.IterationID, claim.TaskID, claim.ClaimNo),
				"plugin:iteration",
			)
			if relErr != nil {
				return relErr
			}
			report.ClaimsAbandoned++
			return nil
		}
		if err != nil {
			return err
		}
		sess, sessErr := m.store.GetAttemptSession(ctx, claim.IterationID, claim.TaskID, att.AttemptNo)
		if errors.Is(sessErr, domain.ErrNotFound) {
			_, _, relErr := m.store.ReleaseDispatchClaim(
				ctx, claim.ID, store.ClaimStateAbandoned,
				"restart_before_session", "",
				domain.TaskQueued, "",
				fmt.Sprintf("evt-claim-abandon:%s:%s:c%d", claim.IterationID, claim.TaskID, claim.ClaimNo),
				"plugin:iteration",
			)
			if relErr != nil {
				return relErr
			}
			report.ClaimsAbandoned++
			return nil
		}
		if sessErr != nil {
			return sessErr
		}
		if !sess.State.IsTerminal() {
			if _, err := m.store.MarkDispatchClaimDispatched(ctx, claim.ID, sess.AttemptNo, sess.TopicID); err != nil {
				return err
			}
			report.ClaimsReattached++
			return nil
		}
		return m.releaseClaimForTerminalSession(ctx, claim, sess, report)
	}

	// claim.State == ClaimStateDispatched
	sess, err := m.store.GetAttemptSession(ctx, claim.IterationID, claim.TaskID, claim.AttemptNo)
	if errors.Is(err, domain.ErrNotFound) {
		_, _, relErr := m.store.ReleaseDispatchClaim(
			ctx, claim.ID, store.ClaimStateAbandoned,
			"missing_attempt_session", "",
			domain.TaskQueued, "",
			fmt.Sprintf("evt-claim-abandon:%s:%s:c%d", claim.IterationID, claim.TaskID, claim.ClaimNo),
			"plugin:iteration",
		)
		if relErr != nil {
			return relErr
		}
		report.ClaimsAbandoned++
		return nil
	}
	if err != nil {
		return err
	}
	if !sess.State.IsTerminal() {
		report.ClaimsReattached++
		return nil
	}
	return m.releaseClaimForTerminalSession(ctx, claim, sess, report)
}

func (m *Manager) releaseClaimForTerminalSession(
	ctx context.Context,
	claim store.DispatchClaim,
	sess store.AttemptSession,
	report *RecoverReport,
) error {
	it, err := m.store.GetIteration(ctx, claim.IterationID)
	if err != nil {
		return err
	}
	ev := execution.AttemptFinishedEvent{
		IterationID:   sess.IterationID,
		TaskID:        sess.TaskID,
		AttemptNo:     sess.AttemptNo,
		TopicID:       sess.TopicID,
		AgentID:       sess.AgentID,
		State:         sess.State,
		OutcomeReason: sess.OutcomeReason,
	}
	nextStatus, waitReason, claimState := m.resolveFinishedTransition(ctx, it, ev)
	_, _, relErr := m.store.ReleaseDispatchClaim(
		ctx, claim.ID, claimState,
		sess.OutcomeReason, "",
		nextStatus, waitReason,
		fmt.Sprintf("evt-claim-recover:%s:%s:a%d", claim.IterationID, claim.TaskID, sess.AttemptNo),
		"plugin:iteration",
	)
	if relErr != nil {
		return relErr
	}
	report.ClaimsReleased++
	return nil
}
