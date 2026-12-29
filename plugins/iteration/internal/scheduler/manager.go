package scheduler

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/dag"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/keylock"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/progress"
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
	trial            func(ctx context.Context, agentID, iterationID, taskID string) (bool, error)
	leaseTTL         time.Duration
	onTaskSucceeded  func(ctx context.Context, it domain.Iteration, ev execution.AttemptFinishedEvent) (domain.TaskStatus, string)
	keepFailedClaims bool
	onEnded          func(iterationID, taskID string)

	gatesMu sync.RWMutex
	gates   []DispatchGate

	iterLocks keylock.Locks

	// opening holds the operations of the claims whose session this process is opening right now. Any other claim that
	// is still `claimed` was left behind by a start that was cut off or could not write down how it ended.
	openingMu sync.Mutex
	opening   map[string]int

	// slotMu makes "is the slot free" and "take it" one step across iterations, which may share a directory.
	slotMu sync.Mutex
}

func NewManager(deps Dependencies) *Manager {
	ttl := deps.LeaseTTL
	if ttl <= 0 {
		ttl = DefaultPlannerLeaseTTL
	}
	m := &Manager{
		store:            deps.Store,
		planReview:       deps.PlanReview,
		starter:          deps.Starter,
		availability:     deps.Availability,
		trial:            deps.Trial,
		leaseTTL:         ttl,
		onTaskSucceeded:  deps.OnTaskAttemptSucceeded,
		keepFailedClaims: deps.KeepFailedClaims,
		onEnded:          deps.OnEnded,
		opening:          map[string]int{},
	}
	// Built-in gates run first: iteration status (I34/lifecycle) and plan approval (I09).
	m.gates = []DispatchGate{
		iterationStatusGate(),
		planApprovalGate(deps.PlanReview),
	}
	if m.onEnded == nil {
		m.onEnded = func(string, string) {}
	}
	return m
}

func (m *Manager) lockIteration(ctx context.Context, iterationID string) (func(), error) {
	return m.iterLocks.LockCtx(ctx, iterationID)
}

// nowOpening marks a claim's operation as being started, until the returned function is called.
func (m *Manager) nowOpening(operationID string) func() {
	m.openingMu.Lock()
	m.opening[operationID]++
	m.openingMu.Unlock()
	return func() {
		m.openingMu.Lock()
		if m.opening[operationID]--; m.opening[operationID] <= 0 {
			delete(m.opening, operationID)
		}
		m.openingMu.Unlock()
	}
}

func (m *Manager) isOpening(operationID string) bool {
	m.openingMu.Lock()
	defer m.openingMu.Unlock()
	return m.opening[operationID] > 0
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

// Wake evaluates ready tasks in priority order, enforces all registered DispatchGates, atomically
// claims up to MaxConcurrency, and opens isolated execution sessions without calling the manager agent.
func (m *Manager) Wake(ctx context.Context, req WakeRequest) (WakeResult, error) {
	iterID := strings.TrimSpace(req.IterationID)
	if iterID == "" {
		return WakeResult{}, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	if m.starter == nil {
		return WakeResult{}, ErrExecutionUnavailable
	}

	var ended []string
	defer func() { // once the lock is released: whoever hears of it may want a slot
		for _, taskID := range ended {
			m.onEnded(iterID, taskID)
		}
	}()
	unlock, err := m.lockIteration(ctx, iterID)
	if err != nil {
		return WakeResult{IterationID: iterID}, err
	}
	defer unlock()

	result := WakeResult{
		IterationID: iterID,
		Reason:      strings.TrimSpace(req.Reason),
	}

	// Handing out ready tasks is not planning: it does not wait for the planner lease, which a main agent holds for
	// its whole turn and a killed process until it expires. Only a caller that names its lease has it checked.
	leaseSession := strings.TrimSpace(req.PlannerSessionID)
	leaseToken := strings.TrimSpace(req.LeaseToken)
	if leaseSession != "" {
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
		var unwritten []error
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
			started, startErr := m.open(ctx, startReq)
			if ctx.Err() != nil {
				// Let go of in the middle. Nothing can be written down now: SettleClaims takes up what was begun.
				return result, errors.Join(ctx.Err(), startErr)
			}
			if startErr != nil {
				// No attempt was used up (no permission, no gateway): non-auth failures return to queued;
				// authorization/confirmation-card errors route the task to human decisions.
				claimReason := "start_failed"
				nextStatus := domain.TaskQueued
				waitReason := ""
				if topicsclient.IsAuthorizationOrCardError(startErr) {
					claimReason = "authorization_required"
					nextStatus = domain.TaskBlocked
					waitReason = "waiting_human_authorization"
				}
				if _, _, err := m.store.ReleaseDispatchClaim(
					ctx,
					item.claim.ID,
					store.ClaimStateFailed,
					claimReason,
					startErr.Error(),
					nextStatus,
					waitReason,
					fmt.Sprintf("evt-claim-fail:%s:%s:c%d", iterID, item.claim.TaskID, item.claim.ClaimNo),
					actor,
				); err != nil {
					// The slot stays taken until SettleClaims gives it back.
					unwritten = append(unwritten, fmt.Errorf("start %s: %w; give its slot back: %w", item.claim.TaskID, startErr, err))
				}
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
				unwritten = append(unwritten, fmt.Errorf("%s was started: %w", item.claim.TaskID, markErr))
				continue
			}
			if started.Session.State.IsTerminal() {
				result.FailedStarts = append(result.FailedStarts, FailedStartItem{
					TaskID: item.claim.TaskID, ClaimID: item.claim.ID, AgentID: item.claim.AgentID, Error: started.Session.OutcomeReason,
				})
				ended = append(ended, item.claim.TaskID)
				continue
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

		if len(unwritten) > 0 || !slotFreed || len(afterClaims) >= it.MaxConcurrency {
			return result, errors.Join(unwritten...)
		}
	}
}

// open starts the attempt of a claim that is marked as being opened meanwhile.
func (m *Manager) open(ctx context.Context, req execution.StartAttemptRequest) (*execution.StartAttemptResult, error) {
	defer m.nowOpening(req.OperationID)()
	defer progress.At(ctx, 0, "starting "+req.TaskID)()
	return m.starter.StartAttempt(ctx, req)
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

	// Another iteration may have taken the shared directory since the gates were asked.
	m.slotMu.Lock()
	defer m.slotMu.Unlock()
	if b, err := m.slotGatesBlock(ctx, it, activeNow); err != nil || b != nil {
		if b != nil {
			blocked = append(blocked, *b)
		}
		return nil, readyCount, blocked, err
	}

	// Atomically re-verify iteration status, concurrency slots, and task states in SQLite tx.
	var claimed []claimedTask
	err = m.store.WithTx(ctx, func(tx *sql.Tx) error {
		if leaseSession != "" {
			if err := m.store.VerifyPlannerLeaseTx(ctx, tx, it.ID, leaseSession, leaseToken); err != nil {
				return err
			}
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
	self := it.ID + "/" + task.ID
	states := roles.For(self, baseStates)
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

	for {
		sel, err := roles.SelectCandidate(workerCandidates, states, approvedAgents)
		id := sel.Candidate.AgentID
		if err != nil || !states[id].Trial || m.trial == nil {
			return sel, blocked, err
		}
		if ok, err := m.trial(ctx, id, it.ID, task.ID); err != nil {
			return sel, blocked, err
		} else if ok {
			st := baseStates[id]
			st.Holder = self // out for the next job of this round
			baseStates[id] = st
			return sel, blocked, nil
		}
		states[id] = roles.AgentAvailability{Status: roles.AgentUnavailable, Reason: "on_trial"}
	}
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

// HandleAttemptFinished is FinishAttempt followed by a Wake that fills the freed slot.
func (m *Manager) HandleAttemptFinished(ctx context.Context, ev execution.AttemptFinishedEvent) (WakeResult, error) {
	reason, err := m.FinishAttempt(ctx, ev)
	if err != nil || reason != "attempt_finished" || m.starter == nil {
		return WakeResult{IterationID: ev.IterationID, Reason: reason}, err
	}
	return m.Wake(ctx, WakeRequest{IterationID: ev.IterationID, Reason: reason})
}

// FinishAttempt gives back the slot of a finished attempt and moves its task out of running. A failed attempt comes
// here only after recovery has been asked: a successor works in the same slot. Safe to repeat.
func (m *Manager) FinishAttempt(ctx context.Context, ev execution.AttemptFinishedEvent) (string, error) {
	it, err := m.store.GetIteration(ctx, ev.IterationID)
	if err != nil {
		return "", err
	}
	if it.Status == domain.IterationTerminated {
		if claim, cErr := m.store.GetActiveDispatchClaimByTask(ctx, ev.IterationID, ev.TaskID); cErr == nil {
			if _, _, err := m.store.ReleaseDispatchClaim(
				ctx, claim.ID, store.ClaimStateReleased, "iteration_terminated", "",
				domain.TaskCancelled, "iteration_terminated",
				fmt.Sprintf("evt-claim-term:%s:%s:a%d", ev.IterationID, ev.TaskID, ev.AttemptNo),
				"plugin:iteration",
			); err != nil {
				return "", err
			}
		}
		return "iteration_terminated_ignored", nil
	}

	nextStatus, waitReason, claimState := m.resolveFinishedTransition(ctx, it, ev)

	claim, err := m.store.GetActiveDispatchClaimByTask(ctx, ev.IterationID, ev.TaskID)
	if err == nil {
		if claim.AttemptNo > 0 && ev.AttemptNo > 0 && claim.AttemptNo != ev.AttemptNo {
			return "stale_attempt_ignored", nil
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
			return "", relErr
		}
	} else if errors.Is(err, domain.ErrNotFound) {
		// Rework, direct attempts, or attempts whose claim was yielded while waiting on a
		// human permission card may finish without an active dispatch claim; still transition
		// the task for the latest attempt so verification/acceptance or blocked state proceeds cleanly.
		// The task is read before the attempts: when another attempt begins in between, its version has moved on.
		task, tErr := m.store.GetTask(ctx, ev.IterationID, ev.TaskID)
		if ev.AttemptNo > 0 {
			if latestNo, lErr := m.store.GetLatestAttemptNo(ctx, ev.IterationID, ev.TaskID); lErr == nil && latestNo > ev.AttemptNo {
				return "stale_attempt_ignored", nil
			}
		}
		if tErr == nil &&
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
				return "", uErr
			}
		}
	} else {
		return "", err
	}

	return "attempt_finished", nil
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

// Recover is RecoverClaims followed by a Wake of every running iteration.
func (m *Manager) Recover(ctx context.Context) (RecoverReport, error) {
	report, err := m.RecoverClaims(ctx)
	if err != nil {
		return report, err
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

// RecoverClaims reconciles active claims after a plugin or gateway restart without re-dispatching in-flight work.
func (m *Manager) RecoverClaims(ctx context.Context) (RecoverReport, error) {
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

	return report, nil
}

// claimSettles is how old a claim without a session is when a sweep looks into it. Whoever took it may be about to start.
const claimSettles = 10 * time.Second

// SettleClaims takes up the claims of one iteration whose start was cut off, or whose end could not be written down,
// while the plugin went on running: the session is there and is bound to its slot, or it is not and the slot is free
// again. Until then such a claim holds a slot, and its task reads as running, with nobody at work.
func (m *Manager) SettleClaims(ctx context.Context, iterationID string) error {
	claims, err := m.store.ListActiveDispatchClaims(ctx, iterationID)
	if err != nil {
		return err
	}
	var errs []error
	for _, c := range claims {
		if c.State != store.ClaimStateClaimed || m.isOpening(c.OperationID) || m.store.NowMs()-c.UpdatedAt < claimSettles.Milliseconds() {
			continue
		}
		if err := m.reconcileClaim(ctx, c, &RecoverReport{}); err != nil {
			errs = append(errs, fmt.Errorf("slot of %s: %w", c.TaskID, err))
		}
	}
	return errors.Join(errs...)
}

func (m *Manager) reconcileClaim(ctx context.Context, claim store.DispatchClaim, report *RecoverReport) error {
	unlock, err := m.lockIteration(ctx, claim.IterationID)
	if err != nil {
		return err
	}
	defer unlock()
	if m.isOpening(claim.OperationID) {
		return nil
	}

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
		// What was not taken from the queue (StartInSlot) does not go back there; whoever asked for the slot asks again.
		next := domain.TaskQueued
		if !strings.HasPrefix(claim.OperationID, store.DispatchOperationPrefix) {
			next = ""
		}
		att, err := m.store.FindAttemptByOperationID(ctx, claim.OperationID)
		if errors.Is(err, domain.ErrNotFound) {
			// Crashed between DB claim and StartAttempt: revert task to queued and abandon claim.
			_, _, relErr := m.store.ReleaseDispatchClaim(
				ctx, claim.ID, store.ClaimStateAbandoned,
				"restart_before_start", "",
				next, "",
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
				next, "",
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
		// First what the start would have written, whatever has become of the session since: the task runs in this slot.
		if claim, err = m.store.MarkDispatchClaimDispatched(ctx, claim.ID, sess.AttemptNo, sess.TopicID); err != nil {
			return err
		}
		if !sess.State.IsTerminal() {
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
	if m.keepFailedClaims && sess.State == store.SessionStateFailed {
		report.ClaimsReattached++
		return nil
	}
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
