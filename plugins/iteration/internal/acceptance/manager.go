package acceptance

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"

	"github.com/noir017/fleetherd/plugins/iteration/internal/artifacts"
	"github.com/noir017/fleetherd/plugins/iteration/internal/dag"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/keylock"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
)

// Dependencies wires storage, verification, artifact verification, landing hooks, and downstream callbacks.
type Dependencies struct {
	Store          *store.Store
	Verification   *verification.Manager
	Artifacts      *artifacts.Manager
	NLEvaluator    NaturalLanguageRuleEvaluator
	WakeDownstream func(ctx context.Context, iterationID, taskID, reason string)
	OnDecision     func(ctx context.Context, ev AcceptanceEvent)
}

// Manager coordinates I25 acceptance policies, human confirmation, version-bound decisions,
// and pre-accept landing hooks for downstream I26/I27/I30 packages.
type Manager struct {
	store          *store.Store
	verify         *verification.Manager
	artifacts      *artifacts.Manager
	wakeDownstream func(ctx context.Context, iterationID, taskID, reason string)
	onDecision     func(ctx context.Context, ev AcceptanceEvent)

	// locks serializes decisions about one task. Landing may take minutes, and only that task waits for it.
	locks keylock.Locks

	mu          sync.Mutex // the three below
	nlEvaluator NaturalLanguageRuleEvaluator
	hooks       []PreAcceptHook
	listeners   []decisionListener
}

type decisionListener struct {
	name string
	fn   func(ctx context.Context, ev AcceptanceEvent)
}

func (m *Manager) lockTask(iterationID, taskID string) func() {
	return m.locks.Lock(iterationID + "/" + taskID)
}

func NewManager(deps Dependencies) *Manager {
	return &Manager{
		store:          deps.Store,
		verify:         deps.Verification,
		artifacts:      deps.Artifacts,
		wakeDownstream: deps.WakeDownstream,
		onDecision:     deps.OnDecision,
		nlEvaluator:    deps.NLEvaluator,
	}
}

// RegisterPreAcceptHook registers or replaces (by Name) a pre-accept landing hook (I26/I27 seam).
func (m *Manager) RegisterPreAcceptHook(hook PreAcceptHook) {
	if hook == nil || strings.TrimSpace(hook.Name()) == "" {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for i, existing := range m.hooks {
		if existing.Name() == hook.Name() {
			m.hooks[i] = hook
			return
		}
	}
	m.hooks = append(m.hooks, hook)
}

// UnregisterPreAcceptHook removes a previously registered pre-accept hook by name.
func (m *Manager) UnregisterPreAcceptHook(name string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for i, existing := range m.hooks {
		if existing.Name() == name {
			m.hooks = append(m.hooks[:i], m.hooks[i+1:]...)
			return
		}
	}
}

// RegisterDecisionListener registers or replaces (by name) an acceptance decision listener (I27/I30 seam).
func (m *Manager) RegisterDecisionListener(name string, fn func(ctx context.Context, ev AcceptanceEvent)) {
	name = strings.TrimSpace(name)
	if name == "" || fn == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for i, existing := range m.listeners {
		if existing.name == name {
			m.listeners[i].fn = fn
			return
		}
	}
	m.listeners = append(m.listeners, decisionListener{name: name, fn: fn})
}

// SetNLEvaluator sets or clears the optional natural-language rule evaluator.
func (m *Manager) SetNLEvaluator(eval NaturalLanguageRuleEvaluator) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.nlEvaluator = eval
}

// SetPolicy sets the iteration's acceptance policy. Only human actors may modify acceptance policy.
func (m *Manager) SetPolicy(ctx context.Context, policy store.AcceptancePolicy, actor, eventID string) (store.AcceptancePolicy, error) {
	if !isHumanActor(actor) {
		return store.AcceptancePolicy{}, fmt.Errorf("%w: only a human may change acceptance policy", ErrHumanActorRequired)
	}
	policy.UpdatedBy = strings.TrimSpace(actor)
	return m.store.UpsertAcceptancePolicy(ctx, policy, eventID)
}

// GetPolicy returns the iteration's acceptance policy (defaults to on_demand).
func (m *Manager) GetPolicy(ctx context.Context, iterationID string) (store.AcceptancePolicy, error) {
	return m.store.GetAcceptancePolicy(ctx, iterationID)
}

// SetHumanTaskOverride lets a human mark or clear require_human on a task. Agents are always rejected.
func (m *Manager) SetHumanTaskOverride(
	ctx context.Context,
	iterationID, taskID string,
	decision store.TaskAcceptanceHumanDecision,
	reason, actor, eventID string,
) (store.TaskAcceptanceOverride, error) {
	if !isHumanActor(actor) {
		return store.TaskAcceptanceOverride{}, fmt.Errorf("%w: only a human may set or clear human acceptance marks", ErrHumanActorRequired)
	}
	return m.store.SetTaskAcceptanceHumanOverride(ctx, iterationID, taskID, decision, reason, actor, eventID)
}

// EscalateToHuman records a manager or reviewer proactive request for human confirmation.
func (m *Manager) EscalateToHuman(
	ctx context.Context,
	iterationID, taskID, role, reason, actor, manifestHash, eventID string,
) (store.TaskAcceptanceOverride, error) {
	if strings.TrimSpace(actor) == "" {
		return store.TaskAcceptanceOverride{}, fmt.Errorf("%w: actor is required", ErrInvalidInput)
	}
	return m.store.SetTaskAcceptanceAgentEscalation(ctx, iterationID, taskID, role, reason, actor, manifestHash, eventID)
}

// RecordNLJudgment stores a version-bound natural language rule judgment for a task.
func (m *Manager) RecordNLJudgment(
	ctx context.Context,
	iterationID, taskID string,
	judgment store.NLRuleJudgment,
	reason, actor, manifestHash, eventID string,
) (store.TaskAcceptanceOverride, error) {
	if strings.TrimSpace(actor) == "" {
		return store.TaskAcceptanceOverride{}, fmt.Errorf("%w: actor is required", ErrInvalidInput)
	}
	return m.store.SetTaskAcceptanceNLJudgment(ctx, iterationID, taskID, judgment, reason, actor, manifestHash, eventID)
}

// EvaluateTask performs a dry-run evaluation of acceptance policy for the task's current artifact version.
func (m *Manager) EvaluateTask(ctx context.Context, iterationID, taskID string, changedFiles []string) (PolicyEvaluation, error) {
	task, err := m.store.GetTask(ctx, iterationID, taskID)
	if err != nil {
		return PolicyEvaluation{}, err
	}
	policy, err := m.store.GetAcceptancePolicy(ctx, iterationID)
	if err != nil {
		return PolicyEvaluation{}, err
	}
	override, err := m.store.GetTaskAcceptanceOverride(ctx, iterationID, taskID)
	if err != nil {
		return PolicyEvaluation{}, err
	}

	var verSnap VerificationSnapshot
	if m.verify != nil {
		fresh, err := m.verify.CheckVerdictFreshness(ctx, iterationID, taskID)
		if err != nil {
			return PolicyEvaluation{}, err
		}
		if fresh.Valid && fresh.Run != nil {
			verSnap = VerificationSnapshot{
				Outcome:            fresh.Run.Outcome,
				RequestHumanAccept: fresh.Run.RequestHumanAccept,
				HumanAcceptReason:  fresh.Run.HumanAcceptReason,
				AgentID:            fresh.Run.AgentID,
			}
		}
	}

	taskArts, err := m.listAttemptArtifacts(ctx, iterationID, taskID, task.CurrentAttempt)
	if err != nil {
		return PolicyEvaluation{}, err
	}
	snapshot, _, manifestHash := verification.BuildArtifactSnapshot(taskArts)
	nlEval := m.evalNaturalLanguage(ctx, policy, task, snapshot, changedFiles, manifestHash)
	return EvaluatePolicy(policy, override, verSnap, snapshot, changedFiles, manifestHash, nlEval), nil
}

// HandleVerificationCompleted wires C4a VerificationManager.OnCompleted into I25 acceptance.
// Only passed and waived outcomes enter acceptance; rejected/failed/invalidated are ignored here (for I30).
func (m *Manager) HandleVerificationCompleted(ctx context.Context, ev verification.VerificationCompletedEvent) (*ProcessResult, error) {
	if ev.Outcome != store.VerificationPassed && ev.Outcome != store.VerificationWaived {
		return nil, nil
	}
	if ev.RequestHumanAccept {
		reason := strings.TrimSpace(ev.HumanAcceptReason)
		if reason == "" {
			reason = "reviewer requested human confirmation"
		}
		actor := strings.TrimSpace(ev.AgentID)
		if actor == "" {
			actor = "reviewer:unknown"
		} else if !strings.HasPrefix(strings.ToLower(actor), "reviewer:") {
			actor = "reviewer:" + actor
		}
		_, _ = m.store.SetTaskAcceptanceAgentEscalation(
			ctx,
			ev.IterationID, ev.TaskID,
			string(domain.RoleReviewer),
			reason, actor, ev.ArtifactManifestHash,
			fmt.Sprintf("acceptance.reviewer_escalate:%s:%s:v%d", ev.IterationID, ev.TaskID, ev.VerificationNo),
		)
	}
	// Build freshness directly from the event just emitted by VerificationManager to avoid
	// re-entering VerificationManager.mu while OnCompleted is invoked synchronously.
	run := store.VerificationRun{
		IterationID:          ev.IterationID,
		TaskID:               ev.TaskID,
		AttemptNo:            ev.AttemptNo,
		VerificationNo:       ev.VerificationNo,
		Outcome:              ev.Outcome,
		AgentID:              ev.AgentID,
		ArtifactManifestHash: ev.ArtifactManifestHash,
		RequestHumanAccept:   ev.RequestHumanAccept,
		HumanAcceptReason:    ev.HumanAcceptReason,
	}
	fresh := verification.FreshnessResult{
		Valid:                true,
		Stale:                false,
		Passed:               ev.Outcome == store.VerificationPassed,
		Waived:               ev.Outcome == store.VerificationWaived,
		Outcome:              ev.Outcome,
		CurrentManifestHash:  ev.ArtifactManifestHash,
		VerifiedManifestHash: ev.ArtifactManifestHash,
		Run:                  &run,
	}
	return m.processTaskWithFresh(ctx, ProcessRequest{
		IterationID: ev.IterationID,
		TaskID:      ev.TaskID,
	}, fresh)
}

// ProcessTask runs the full I25 acceptance pipeline for a task:
//  1. Verifies fresh passing or waived verification (waived tasks still pass through full acceptance).
//  2. Evaluates policy (auto / on_demand / all_confirm) + all triggers.
//  3. If human confirmation is required, persists pending_human and keeps downstream blocked.
//  4. If auto-accept is allowed, runs all PreAcceptHooks (I26/I27); only on success commits accepted and wakes downstream.
func (m *Manager) ProcessTask(ctx context.Context, req ProcessRequest) (*ProcessResult, error) {
	req.IterationID = strings.TrimSpace(req.IterationID)
	req.TaskID = strings.TrimSpace(req.TaskID)
	if req.IterationID == "" || req.TaskID == "" {
		return nil, fmt.Errorf("%w: iterationId and taskId are required", ErrInvalidInput)
	}

	// Step 1 (outside the task's lock: StartVerification may call OnCompleted):
	// ensure we have a fresh passing or waived verification record.
	fresh, err := m.ensureFreshVerification(ctx, req.IterationID, req.TaskID, req.SkipArtifactRecheck)
	if err != nil {
		return nil, err
	}
	return m.processTaskWithFresh(ctx, req, fresh)
}

func (m *Manager) processTaskWithFresh(ctx context.Context, req ProcessRequest, fresh verification.FreshnessResult) (*ProcessResult, error) {

	var eventToEmit *AcceptanceEvent
	var wakeIter, wakeTask, wakeReason string
	var result *ProcessResult

	err := func() error {
		defer m.lockTask(req.IterationID, req.TaskID)()

		task, err := m.store.GetTask(ctx, req.IterationID, req.TaskID)
		if err != nil {
			return err
		}
		if task.Status == domain.TaskAccepted {
			// Idempotent replay when already accepted for the same artifact version.
			if latest, lerr := m.store.GetLatestAcceptanceRecord(ctx, req.IterationID, req.TaskID); lerr == nil &&
				latest.Status == store.AcceptanceStatusAccepted &&
				latest.ArtifactManifestHash == fresh.VerifiedManifestHash {
				result = &ProcessResult{
					Record:   latest,
					Task:     task,
					Accepted: true,
				}
				return nil
			}
		}
		if task.Status != domain.TaskPendingAccept {
			return fmt.Errorf("%w: task %s status is %s, want pending_accept", ErrTaskNotReadyForAccept, task.ID, task.Status)
		}

		policy, err := m.store.GetAcceptancePolicy(ctx, req.IterationID)
		if err != nil {
			return err
		}
		override, err := m.store.GetTaskAcceptanceOverride(ctx, req.IterationID, req.TaskID)
		if err != nil {
			return err
		}

		attemptNo := task.CurrentAttempt
		if fresh.Run != nil && fresh.Run.AttemptNo > 0 {
			if task.CurrentAttempt > fresh.Run.AttemptNo {
				return fmt.Errorf("%w: task moved to newer attempt #%d (verified attempt #%d)",
					ErrStaleAcceptance, task.CurrentAttempt, fresh.Run.AttemptNo)
			}
			attemptNo = fresh.Run.AttemptNo
		}
		snapshot, snapshotJSON, manifestHash, err := m.buildVerifiedArtifactsLocked(ctx, req.IterationID, req.TaskID, attemptNo, req.SkipArtifactRecheck || fresh.ArtifactsChecked)
		if err != nil {
			if errors.Is(err, ErrArtifactNotVerified) && m.verify != nil {
				_, _ = m.verify.InvalidateForRework(ctx, req.IterationID, req.TaskID, err.Error(), "system:acceptance")
			}
			return err
		}
		if fresh.VerifiedManifestHash != "" && manifestHash != fresh.VerifiedManifestHash {
			return fmt.Errorf("%w: artifacts changed after verification (verified=%s current=%s)",
				ErrStaleAcceptance, shortHash(fresh.VerifiedManifestHash), shortHash(manifestHash))
		}

		verSnap := VerificationSnapshot{
			Outcome: fresh.Outcome,
		}
		var verificationNo int
		if fresh.Run != nil {
			verificationNo = fresh.Run.VerificationNo
			verSnap.RequestHumanAccept = fresh.Run.RequestHumanAccept
			verSnap.HumanAcceptReason = fresh.Run.HumanAcceptReason
			verSnap.AgentID = fresh.Run.AgentID
		}

		nlEval := m.evalNaturalLanguage(ctx, policy, task, snapshot, req.ChangedFiles, manifestHash)
		eval := EvaluatePolicy(policy, override, verSnap, snapshot, req.ChangedFiles, manifestHash, nlEval)
		source, reason := "auto_policy", "auto-accepted by policy"
		// Accepted before, and verified again only because what it had been given was done over: the same result is not
		// put to the person twice, unless the reviewer asks for them.
		if latest, lerr := m.store.GetLatestAcceptanceRecord(ctx, req.IterationID, req.TaskID); lerr == nil && latest.Rechecking() &&
			latest.AttemptNo == attemptNo && latest.ArtifactManifestHash == manifestHash && !verSnap.RequestHumanAccept {
			eval.RequiresHuman = false
			source, reason = "recheck", "still holds with "+strings.TrimPrefix(latest.InvalidatedReason, store.PrerequisiteChanged)+" done over"
		}

		triggersJSON, _ := json.Marshal(eval.Triggers)
		changedJSON, _ := json.Marshal(eval.ChangedFiles)

		// Branch A: requires human confirmation -> persist pending_human and keep task in pending_accept.
		if eval.RequiresHuman {
			summary := summarizeTriggers(eval.Triggers)
			// Avoid duplicating identical pending_human record for the same manifest hash.
			if latest, lerr := m.store.GetLatestAcceptanceRecord(ctx, req.IterationID, req.TaskID); lerr == nil &&
				latest.Status == store.AcceptanceStatusPendingHuman &&
				latest.ArtifactManifestHash == manifestHash &&
				latest.TriggersJSON == string(triggersJSON) {
				result = &ProcessResult{
					Evaluation:   eval,
					Record:       latest,
					Task:         task,
					WaitingHuman: true,
				}
				return nil
			}
			rec, updatedTask, err := m.store.CreateAcceptanceRecord(ctx, store.AcceptanceRecord{
				IterationID:          req.IterationID,
				TaskID:               req.TaskID,
				AttemptNo:            attemptNo,
				VerificationNo:       verificationNo,
				VerificationOutcome:  verSnap.Outcome,
				PolicyMode:           eval.PolicyMode,
				Status:               store.AcceptanceStatusPendingHuman,
				DecisionSource:       "policy_wait_human",
				DecidedBy:            "system:acceptance",
				Reason:               summary,
				TriggersJSON:         string(triggersJSON),
				ArtifactManifestHash: manifestHash,
				ArtifactSnapshotJSON: snapshotJSON,
				ChangedFilesJSON:     string(changedJSON),
			}, store.TaskAcceptanceUpdate{
				Apply:      true,
				Status:     domain.TaskPendingAccept,
				WaitReason: "awaiting_human_accept: " + summary,
			}, "acceptance.pending_human", req.EventID, "system:acceptance")
			if err != nil {
				return err
			}
			ev := buildAcceptanceEvent(rec, eval.Triggers, false, false, false, nil)
			eventToEmit = &ev
			result = &ProcessResult{
				Evaluation:   eval,
				Record:       rec,
				Task:         updatedTask,
				WaitingHuman: true,
			}
			return nil
		}

		// Branch B: auto-accept allowed -> run PreAcceptHooks (I26/I27 seam) before finalizing.
		hookRes, hookErr := m.runPreAcceptHooks(ctx, PreAcceptRequest{
			IterationID:          req.IterationID,
			Task:                 task,
			AttemptNo:            attemptNo,
			VerificationNo:       verificationNo,
			VerificationOutcome:  verSnap.Outcome,
			PolicyMode:           eval.PolicyMode,
			DecisionSource:       source,
			Actor:                "system:acceptance",
			ArtifactManifestHash: manifestHash,
			Artifacts:            snapshot,
			ChangedFiles:         eval.ChangedFiles,
		})
		// Cut off with the connection: nothing is known to have failed, so nothing is written down as failed.
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if hookErr != nil || !hookRes.Allowed {
			detail := hookRes.Detail
			if detail == "" {
				detail = hookRes.Reason
			}
			if hookErr != nil {
				detail = hookErr.Error()
			}
			if detail == "" {
				detail = "pre-accept landing hook denied acceptance"
			}
			if hookErr == nil && hookRes.WaitingHuman {
				waitTriggers := []ConfirmationTrigger{{
					Code:   "landing_waiting_human",
					Source: "landing",
					Detail: detail,
				}}
				waitTriggersJSON, _ := json.Marshal(waitTriggers)
				if latest, lerr := m.store.GetLatestAcceptanceRecord(ctx, req.IterationID, req.TaskID); lerr == nil &&
					latest.Status == store.AcceptanceStatusPendingHuman &&
					latest.ArtifactManifestHash == manifestHash &&
					latest.LandingStatus == "waiting_human" &&
					latest.Reason == detail {
					result = &ProcessResult{
						Evaluation:   eval,
						Record:       latest,
						Task:         task,
						WaitingHuman: true,
					}
					return nil
				}
				rec, updatedTask, cerr := m.store.CreateAcceptanceRecord(ctx, store.AcceptanceRecord{
					IterationID:          req.IterationID,
					TaskID:               req.TaskID,
					AttemptNo:            attemptNo,
					VerificationNo:       verificationNo,
					VerificationOutcome:  verSnap.Outcome,
					PolicyMode:           eval.PolicyMode,
					Status:               store.AcceptanceStatusPendingHuman,
					DecisionSource:       "landing_wait_human",
					DecidedBy:            "system:acceptance",
					Reason:               detail,
					TriggersJSON:         string(waitTriggersJSON),
					ArtifactManifestHash: manifestHash,
					ArtifactSnapshotJSON: snapshotJSON,
					ChangedFilesJSON:     string(changedJSON),
					LandingStatus:        "waiting_human",
					LandingDetail:        detail,
				}, store.TaskAcceptanceUpdate{
					Apply:      true,
					Status:     domain.TaskPendingAccept,
					WaitReason: "awaiting_human_accept: " + detail,
				}, "acceptance.pending_human", req.EventID, "system:acceptance")
				if cerr != nil {
					return cerr
				}
				ev := buildAcceptanceEvent(rec, waitTriggers, false, false, false, nil)
				eventToEmit = &ev
				result = &ProcessResult{
					Evaluation:   eval,
					Record:       rec,
					Task:         updatedTask,
					WaitingHuman: true,
				}
				return nil
			}
			rec, updatedTask, cerr := m.store.CreateAcceptanceRecord(ctx, store.AcceptanceRecord{
				IterationID:          req.IterationID,
				TaskID:               req.TaskID,
				AttemptNo:            attemptNo,
				VerificationNo:       verificationNo,
				VerificationOutcome:  verSnap.Outcome,
				PolicyMode:           eval.PolicyMode,
				Status:               store.AcceptanceStatusLandingFailed,
				DecisionSource:       "landing_hook",
				DecidedBy:            "system:acceptance",
				Reason:               detail,
				TriggersJSON:         string(triggersJSON),
				ArtifactManifestHash: manifestHash,
				ArtifactSnapshotJSON: snapshotJSON,
				ChangedFilesJSON:     string(changedJSON),
				LandingStatus:        "failed",
				LandingDetail:        detail,
				LandingNext:          landingNext(hookRes),
			}, store.TaskAcceptanceUpdate{
				Apply:      true,
				Status:     domain.TaskPendingAccept,
				WaitReason: "landing_failed: " + detail,
			}, "acceptance.landing_failed", req.EventID, "system:acceptance")
			if cerr != nil {
				return cerr
			}
			ev := buildAcceptanceEvent(rec, eval.Triggers, false, hookRes.NeedsRework, hookRes.Retryable, nil)
			eventToEmit = &ev
			result = &ProcessResult{
				Evaluation:   eval,
				Record:       rec,
				Task:         updatedTask,
				LandingError: detail,
				NeedsRework:  hookRes.NeedsRework,
			}
			return fmt.Errorf("%w: %s", ErrLandingFailed, detail)
		}

		landingStatus := "skipped"
		if m.hookCount() > 0 {
			landingStatus = "succeeded"
		}
		rec, updatedTask, err := m.store.CreateAcceptanceRecord(ctx, store.AcceptanceRecord{
			IterationID:          req.IterationID,
			TaskID:               req.TaskID,
			AttemptNo:            attemptNo,
			VerificationNo:       verificationNo,
			VerificationOutcome:  verSnap.Outcome,
			PolicyMode:           eval.PolicyMode,
			Status:               store.AcceptanceStatusAccepted,
			DecisionSource:       source,
			DecidedBy:            "system:acceptance",
			Reason:               reason,
			TriggersJSON:         string(triggersJSON),
			ArtifactManifestHash: manifestHash,
			ArtifactSnapshotJSON: snapshotJSON,
			ChangedFilesJSON:     string(changedJSON),
			LandingStatus:        landingStatus,
			LandingDetail:        hookRes.Detail,
		}, store.TaskAcceptanceUpdate{
			Apply:      true,
			Status:     domain.TaskAccepted,
			WaitReason: "",
		}, "acceptance.accepted", req.EventID, "system:acceptance")
		if err != nil {
			return err
		}
		ev := buildAcceptanceEvent(rec, eval.Triggers, true, false, false, nil)
		eventToEmit = &ev
		wakeIter = req.IterationID
		wakeTask = req.TaskID
		wakeReason = "task_accepted"
		result = &ProcessResult{
			Evaluation: eval,
			Record:     rec,
			Task:       updatedTask,
			Accepted:   true,
		}
		return nil
	}()

	if eventToEmit != nil {
		m.notifyDecision(ctx, *eventToEmit)
	}
	if err == nil && wakeIter != "" && m.wakeDownstream != nil {
		m.wakeDownstream(ctx, wakeIter, wakeTask, wakeReason)
		if result != nil {
			result.WokeSched = true
		}
	}
	return result, err
}

// humanAcceptance is what a person's accept is checked against: outside the task's lock first, then under it.
type humanAcceptance struct {
	override     bool
	fresh        verification.FreshnessResult
	task         domain.Task
	attemptNo    int
	snapshot     []verification.ArtifactSnapshotEntry
	snapshotJSON string
	manifestHash string
}

// beginHumanAccept checks who asks and, unless the person overrides the reviewer, that the verdict still holds.
func (m *Manager) beginHumanAccept(ctx context.Context, req *HumanAcceptRequest) (humanAcceptance, error) {
	req.IterationID = strings.TrimSpace(req.IterationID)
	req.TaskID = strings.TrimSpace(req.TaskID)
	req.Actor = strings.TrimSpace(req.Actor)
	req.Reason = strings.TrimSpace(req.Reason)
	var h humanAcceptance
	if req.IterationID == "" || req.TaskID == "" {
		return h, fmt.Errorf("%w: iterationId and taskId are required", ErrInvalidInput)
	}
	if !isHumanActor(req.Actor) {
		return h, fmt.Errorf("%w: only a human may accept a task waiting for human confirmation", ErrHumanActorRequired)
	}
	if err := m.notOver(ctx, req.IterationID); err != nil {
		return h, err
	}
	task, err := m.store.GetTask(ctx, req.IterationID, req.TaskID)
	if err != nil {
		return h, err
	}
	h.override = req.OverrideVerification || task.Status == domain.TaskBlocked || task.Status == domain.TaskFailed
	if !h.override {
		h.fresh, err = m.ensureFreshVerification(ctx, req.IterationID, req.TaskID, req.SkipArtifactRecheck)
		return h, err
	}
	if req.Reason == "" {
		return h, fmt.Errorf("%w: reason is required to override verification and accept anyway", ErrReasonRequired)
	}
	if task.CurrentAttempt <= 0 || task.WaitReason == "directory_changed" { // what there is of it is in the directory before
		return h, fmt.Errorf("%w: task %s has no completed attempt to accept", ErrTaskNotReadyForAccept, task.ID)
	}
	if run, rErr := m.store.GetLatestVerificationRun(ctx, req.IterationID, req.TaskID); rErr == nil {
		h.fresh = verification.FreshnessResult{Outcome: run.Outcome, Run: &run}
	}
	return h, nil
}

// notOver refuses what would be decided about an iteration the person has terminated: nothing of it is landed any more.
func (m *Manager) notOver(ctx context.Context, iterationID string) error {
	it, err := m.store.GetIteration(ctx, iterationID)
	if err == nil && it.Status == domain.IterationTerminated {
		err = ErrIterationTerminated
	}
	return err
}

// checkHumanAcceptLocked ties the accept to what was handed in. A result means the task is accepted already.
func (m *Manager) checkHumanAcceptLocked(ctx context.Context, req HumanAcceptRequest, h *humanAcceptance) (*ProcessResult, error) {
	task, err := m.store.GetTask(ctx, req.IterationID, req.TaskID)
	if err != nil {
		return nil, err
	}
	h.task = task
	switch task.Status {
	case domain.TaskAccepted:
		// By policy, or by another click, while this one was on its way.
		if latest, lerr := m.store.GetLatestAcceptanceRecord(ctx, req.IterationID, req.TaskID); lerr == nil && latest.Status == store.AcceptanceStatusAccepted {
			return &ProcessResult{Record: latest, Task: task, Accepted: true}, nil
		}
		return nil, fmt.Errorf("%w: task %s status is %s", ErrTaskNotReadyForAccept, task.ID, task.Status)
	case domain.TaskPendingAccept:
	case domain.TaskBlocked, domain.TaskFailed:
		if !h.override {
			return nil, fmt.Errorf("%w: task %s status is %s, want pending_accept", ErrTaskNotReadyForAccept, task.ID, task.Status)
		}
	default:
		return nil, fmt.Errorf("%w: task %s status is %s, want pending_accept", ErrTaskNotReadyForAccept, task.ID, task.Status)
	}

	h.attemptNo = task.CurrentAttempt
	if !h.override && h.fresh.Run != nil && h.fresh.Run.AttemptNo > 0 {
		h.attemptNo = h.fresh.Run.AttemptNo
	}
	h.snapshot, h.snapshotJSON, h.manifestHash, err = m.buildVerifiedArtifactsLocked(ctx, req.IterationID, req.TaskID, h.attemptNo, req.SkipArtifactRecheck || h.fresh.ArtifactsChecked)
	if err != nil {
		if errors.Is(err, ErrArtifactNotVerified) && m.verify != nil {
			_, _ = m.verify.InvalidateForRework(ctx, req.IterationID, req.TaskID, err.Error(), req.Actor)
		}
		return nil, err
	}
	if !h.override && h.fresh.VerifiedManifestHash != "" && h.manifestHash != h.fresh.VerifiedManifestHash {
		return nil, fmt.Errorf("%w: artifacts changed after verification (verified=%s current=%s)",
			ErrStaleAcceptance, shortHash(h.fresh.VerifiedManifestHash), shortHash(h.manifestHash))
	}
	if exp := strings.TrimSpace(req.ExpectedManifestHash); exp != "" && exp != h.manifestHash {
		reason := fmt.Sprintf("approval bound to manifest %s does not match current %s", shortHash(exp), shortHash(h.manifestHash))
		_, _ = m.store.RecordStaleWriteRejection(ctx, store.StaleWriteRejection{
			IterationID: req.IterationID,
			TaskID:      req.TaskID,
			Kind:        "stale_acceptance_decision",
			SourceRef:   "manifest:" + shortHash(exp),
			ExpectedRef: "manifest:" + shortHash(h.manifestHash),
			Reason:      reason,
			Actor:       req.Actor,
		})
		return nil, fmt.Errorf("%w: %s", ErrStaleAcceptance, reason)
	}
	return nil, nil
}

func (m *Manager) putHumanAccept(ctx context.Context, req HumanAcceptRequest, h humanAcceptance) error {
	return m.store.PutHumanAccept(ctx, store.HumanAccept{
		IterationID: req.IterationID, TaskID: req.TaskID, AttemptNo: h.attemptNo,
		ManifestHash: h.manifestHash, Actor: req.Actor, Reason: req.Reason, Override: h.override,
	})
}

// RecordHumanAccept writes down that the person accepted the task, without landing it: HumanAccept or SettleTask does
// that later. A result means it is accepted already and nothing was written.
func (m *Manager) RecordHumanAccept(ctx context.Context, req HumanAcceptRequest) (*ProcessResult, error) {
	h, err := m.beginHumanAccept(ctx, &req)
	if err != nil {
		return nil, err
	}
	defer m.lockTask(req.IterationID, req.TaskID)()
	if done, err := m.checkHumanAcceptLocked(ctx, req, &h); done != nil || err != nil {
		return done, err
	}
	return nil, m.putHumanAccept(ctx, req, h)
}

// HumanAccept accepts a task on a person's behalf, bound to the version handed in, and lands it. The PreAcceptHooks run
// before anything is committed; only when they pass is the task accepted and what waits for it woken.
func (m *Manager) HumanAccept(ctx context.Context, req HumanAcceptRequest) (*ProcessResult, error) {
	h, err := m.beginHumanAccept(ctx, &req)
	if err != nil {
		return nil, err
	}
	isOverride, fresh := h.override, h.fresh

	var eventToEmit *AcceptanceEvent
	var wakeIter, wakeTask, wakeReason string
	var result *ProcessResult

	err = func() error {
		defer m.lockTask(req.IterationID, req.TaskID)()

		done, err := m.checkHumanAcceptLocked(ctx, req, &h)
		if done != nil || err != nil {
			result = done
			return err
		}
		task, attemptNo := h.task, h.attemptNo
		snapshot, snapshotJSON, manifestHash := h.snapshot, h.snapshotJSON, h.manifestHash
		policy, err := m.store.GetAcceptancePolicy(ctx, req.IterationID)
		if err != nil {
			return err
		}

		var verificationNo int
		if fresh.Run != nil {
			verificationNo = fresh.Run.VerificationNo
		}
		changedFiles := collectChangedFiles(snapshot, req.ChangedFiles)
		changedJSON, _ := json.Marshal(changedFiles)

		decisionSource := "human_accept"
		if isOverride {
			decisionSource = "human_override_accept"
		}

		// From here on it may take minutes. Kept until a record answers it, so that a restart does not ask again.
		if err := m.putHumanAccept(ctx, req, h); err != nil {
			return err
		}
		hookRes, hookErr := m.runPreAcceptHooks(ctx, PreAcceptRequest{
			IterationID:          req.IterationID,
			Task:                 task,
			AttemptNo:            attemptNo,
			VerificationNo:       verificationNo,
			VerificationOutcome:  fresh.Outcome,
			PolicyMode:           policy.Mode,
			DecisionSource:       decisionSource,
			Actor:                req.Actor,
			ArtifactManifestHash: manifestHash,
			Artifacts:            snapshot,
			ChangedFiles:         changedFiles,
		})
		// Cut off with the connection: nothing is known to have failed, so nothing is written down as failed.
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if hookErr != nil || !hookRes.Allowed {
			detail := hookRes.Detail
			if detail == "" {
				detail = hookRes.Reason
			}
			if hookErr != nil {
				detail = hookErr.Error()
			}
			if detail == "" {
				detail = "pre-accept landing hook denied acceptance"
			}
			if hookErr == nil && hookRes.WaitingHuman {
				waitTriggers := []ConfirmationTrigger{{
					Code:   "landing_waiting_human",
					Source: "landing",
					Detail: detail,
				}}
				waitTriggersJSON, _ := json.Marshal(waitTriggers)
				rec, updatedTask, cerr := m.store.CreateAcceptanceRecord(ctx, store.AcceptanceRecord{
					IterationID:          req.IterationID,
					TaskID:               req.TaskID,
					AttemptNo:            attemptNo,
					VerificationNo:       verificationNo,
					VerificationOutcome:  fresh.Outcome,
					PolicyMode:           policy.Mode,
					Status:               store.AcceptanceStatusPendingHuman,
					DecisionSource:       "landing_wait_human",
					DecidedBy:            req.Actor,
					Reason:               detail,
					TriggersJSON:         string(waitTriggersJSON),
					ArtifactManifestHash: manifestHash,
					ArtifactSnapshotJSON: snapshotJSON,
					ChangedFilesJSON:     string(changedJSON),
					LandingStatus:        "waiting_human",
					LandingDetail:        detail,
				}, store.TaskAcceptanceUpdate{
					Apply:      true,
					Status:     domain.TaskPendingAccept,
					WaitReason: "awaiting_human_accept: " + detail,
				}, "acceptance.pending_human", req.EventID, req.Actor)
				if cerr != nil {
					return cerr
				}
				ev := buildAcceptanceEvent(rec, waitTriggers, false, false, false, nil)
				eventToEmit = &ev
				result = &ProcessResult{
					Record:       rec,
					Task:         updatedTask,
					WaitingHuman: true,
				}
				return nil
			}
			rec, updatedTask, cerr := m.store.CreateAcceptanceRecord(ctx, store.AcceptanceRecord{
				IterationID:          req.IterationID,
				TaskID:               req.TaskID,
				AttemptNo:            attemptNo,
				VerificationNo:       verificationNo,
				VerificationOutcome:  fresh.Outcome,
				PolicyMode:           policy.Mode,
				Status:               store.AcceptanceStatusLandingFailed,
				DecisionSource:       "landing_hook",
				DecidedBy:            req.Actor,
				Reason:               detail,
				HumanReason:          req.Reason,
				TriggersJSON:         "[]",
				ArtifactManifestHash: manifestHash,
				ArtifactSnapshotJSON: snapshotJSON,
				ChangedFilesJSON:     string(changedJSON),
				LandingStatus:        "failed",
				LandingDetail:        detail,
				LandingNext:          landingNext(hookRes),
			}, store.TaskAcceptanceUpdate{
				Apply:      true,
				Status:     domain.TaskPendingAccept,
				WaitReason: "landing_failed: " + detail,
			}, "acceptance.landing_failed", req.EventID, req.Actor)
			if cerr != nil {
				return cerr
			}
			ev := buildAcceptanceEvent(rec, nil, false, hookRes.NeedsRework, hookRes.Retryable, nil)
			eventToEmit = &ev
			result = &ProcessResult{
				Record:       rec,
				Task:         updatedTask,
				LandingError: detail,
				NeedsRework:  hookRes.NeedsRework,
			}
			return fmt.Errorf("%w: %s", ErrLandingFailed, detail)
		}

		landingStatus := "skipped"
		if m.hookCount() > 0 {
			landingStatus = "succeeded"
		}
		rec, updatedTask, err := m.store.CreateAcceptanceRecord(ctx, store.AcceptanceRecord{
			IterationID:          req.IterationID,
			TaskID:               req.TaskID,
			AttemptNo:            attemptNo,
			VerificationNo:       verificationNo,
			VerificationOutcome:  fresh.Outcome,
			PolicyMode:           policy.Mode,
			Status:               store.AcceptanceStatusAccepted,
			DecisionSource:       decisionSource,
			DecidedBy:            req.Actor,
			Reason:               strings.TrimSpace(req.Reason),
			TriggersJSON:         "[]",
			ArtifactManifestHash: manifestHash,
			ArtifactSnapshotJSON: snapshotJSON,
			ChangedFilesJSON:     string(changedJSON),
			LandingStatus:        landingStatus,
			LandingDetail:        hookRes.Detail,
		}, store.TaskAcceptanceUpdate{
			Apply:      true,
			Status:     domain.TaskAccepted,
			WaitReason: "",
		}, "acceptance.accepted", req.EventID, req.Actor)
		if err != nil {
			return err
		}
		ev := buildAcceptanceEvent(rec, nil, false, false, false, nil)
		eventToEmit = &ev
		wakeIter = req.IterationID
		wakeTask = req.TaskID
		wakeReason = "task_accepted"
		result = &ProcessResult{
			Record:   rec,
			Task:     updatedTask,
			Accepted: true,
		}
		return nil
	}()

	if eventToEmit != nil {
		m.notifyDecision(ctx, *eventToEmit)
	}
	if err == nil && wakeIter != "" && m.wakeDownstream != nil {
		m.wakeDownstream(ctx, wakeIter, wakeTask, wakeReason)
		if result != nil {
			result.WokeSched = true
		}
	}
	return result, err
}

// HumanReject rejects a task with a mandatory reason, recording who/when/version, invalidating verification,
// and moving the task to reopened so downstream stays blocked until rework passes verification and acceptance.
func (m *Manager) HumanReject(ctx context.Context, req HumanRejectRequest) (*ProcessResult, error) {
	req.IterationID = strings.TrimSpace(req.IterationID)
	req.TaskID = strings.TrimSpace(req.TaskID)
	req.Actor = strings.TrimSpace(req.Actor)
	req.Reason = strings.TrimSpace(req.Reason)
	if req.IterationID == "" || req.TaskID == "" {
		return nil, fmt.Errorf("%w: iterationId and taskId are required", ErrInvalidInput)
	}
	if !isHumanActor(req.Actor) {
		return nil, fmt.Errorf("%w: only a human may reject a task during acceptance", ErrHumanActorRequired)
	}
	if req.Reason == "" {
		return nil, fmt.Errorf("%w: human rejection must include a reason", ErrReasonRequired)
	}

	var eventToEmit *AcceptanceEvent
	var result *ProcessResult

	err := func() error {
		defer m.lockTask(req.IterationID, req.TaskID)()

		if err := m.notOver(ctx, req.IterationID); err != nil {
			return err
		}
		task, err := m.store.GetTask(ctx, req.IterationID, req.TaskID)
		if err != nil {
			return err
		}
		if task.Status != domain.TaskPendingAccept {
			return fmt.Errorf("%w: task %s status is %s, want pending_accept", ErrTaskNotReadyForAccept, task.ID, task.Status)
		}
		policy, err := m.store.GetAcceptancePolicy(ctx, req.IterationID)
		if err != nil {
			return err
		}

		taskArts, err := m.listAttemptArtifacts(ctx, req.IterationID, req.TaskID, task.CurrentAttempt)
		if err != nil {
			return err
		}
		snapshot, snapshotJSON, manifestHash := verification.BuildArtifactSnapshot(taskArts)
		if exp := strings.TrimSpace(req.ExpectedManifestHash); exp != "" && exp != manifestHash {
			_, _ = m.store.RecordStaleWriteRejection(ctx, store.StaleWriteRejection{
				IterationID: req.IterationID,
				TaskID:      req.TaskID,
				Kind:        "stale_acceptance_decision",
				SourceRef:   "manifest:" + shortHash(exp),
				ExpectedRef: "manifest:" + shortHash(manifestHash),
				Reason:      fmt.Sprintf("rejection bound to manifest %s does not match current %s", shortHash(exp), shortHash(manifestHash)),
				Actor:       req.Actor,
			})
			return fmt.Errorf("%w: rejection bound to manifest %s does not match current %s",
				ErrStaleAcceptance, shortHash(exp), shortHash(manifestHash))
		}

		var verificationNo int
		var verOutcome store.VerificationOutcome
		if latestVer, verr := m.store.GetLatestVerificationRun(ctx, req.IterationID, req.TaskID); verr == nil {
			verificationNo = latestVer.VerificationNo
			verOutcome = latestVer.Outcome
		}

		changedFiles := collectChangedFiles(snapshot, nil)
		changedJSON, _ := json.Marshal(changedFiles)

		rec, updatedTask, err := m.store.CreateAcceptanceRecord(ctx, store.AcceptanceRecord{
			IterationID:          req.IterationID,
			TaskID:               req.TaskID,
			AttemptNo:            task.CurrentAttempt,
			VerificationNo:       verificationNo,
			VerificationOutcome:  verOutcome,
			PolicyMode:           policy.Mode,
			Status:               store.AcceptanceStatusRejected,
			DecisionSource:       "human_reject",
			DecidedBy:            req.Actor,
			Reason:               req.Reason,
			TriggersJSON:         "[]",
			ArtifactManifestHash: manifestHash,
			ArtifactSnapshotJSON: snapshotJSON,
			ChangedFilesJSON:     string(changedJSON),
		}, store.TaskAcceptanceUpdate{
			Apply:         true,
			Status:        domain.TaskReopened,
			WaitReason:    "rejected_by_human: " + req.Reason,
			NeedsRecheck:  true,
			RecheckReason: "rejected_by_human: " + req.Reason,
		}, "acceptance.rejected", req.EventID, req.Actor)
		if err != nil {
			return err
		}
		ev := buildAcceptanceEvent(rec, nil, false, true, false, nil)
		eventToEmit = &ev
		result = &ProcessResult{
			Record:      rec,
			Task:        updatedTask,
			NeedsRework: true,
		}
		return nil
	}()
	if err != nil {
		return nil, err
	}

	// Invalidate prior passing/waived verification so rework must re-verify.
	if m.verify != nil {
		_, _ = m.verify.InvalidateForRework(ctx, req.IterationID, req.TaskID, "human_rejected: "+req.Reason, req.Actor)
	}
	if eventToEmit != nil {
		m.notifyDecision(ctx, *eventToEmit)
	}
	return result, nil
}

// CheckAcceptanceFreshness verifies that a task's latest acceptance record still matches the current
// attempt and artifact versions. If artifacts changed after acceptance, the old acceptance is invalidated,
// an accepted task is reopened (marking transitive downstream tasks needs_recheck), and Valid=false is returned.
func (m *Manager) CheckAcceptanceFreshness(ctx context.Context, iterationID, taskID string) (FreshnessResult, error) {
	var eventToEmit *AcceptanceEvent
	var out FreshnessResult

	err := func() error {
		defer m.lockTask(iterationID, taskID)()

		rec, err := m.store.GetLatestAcceptanceRecord(ctx, iterationID, taskID)
		if err != nil {
			if errors.Is(err, domain.ErrNotFound) {
				out = FreshnessResult{Valid: false, Reason: "no_acceptance_record"}
				return nil
			}
			return err
		}

		if rec.Status != store.AcceptanceStatusAccepted && rec.Status != store.AcceptanceStatusPendingHuman {
			out = FreshnessResult{
				Valid:                false,
				Stale:                rec.Status == store.AcceptanceStatusInvalidated,
				Status:               rec.Status,
				Reason:               rec.InvalidatedReason,
				AcceptedManifestHash: rec.ArtifactManifestHash,
				Record:               &rec,
			}
			return nil
		}

		stale, staleReason, curHash, err := m.checkRecordFreshnessLocked(ctx, rec)
		if err != nil {
			return err
		}
		if !stale {
			out = FreshnessResult{
				Valid:                rec.Status == store.AcceptanceStatusAccepted,
				Stale:                false,
				Status:               rec.Status,
				CurrentManifestHash:  curHash,
				AcceptedManifestHash: rec.ArtifactManifestHash,
				Record:               &rec,
			}
			return nil
		}

		wasAccepted := rec.Status == store.AcceptanceStatusAccepted
		invalidated, changed, err := m.store.InvalidateAcceptanceRecord(
			ctx, rec.IterationID, rec.TaskID, rec.AcceptanceNo,
			staleReason, "system:acceptance", "",
		)
		if err != nil {
			return err
		}

		var affected []string
		if wasAccepted {
			task, terr := m.store.GetTask(ctx, iterationID, taskID)
			if terr == nil && task.Status == domain.TaskAccepted {
				reopenRes, rerr := dag.ReopenTask(ctx, m.store, iterationID, taskID, task.Version, staleReason, "system:acceptance", "")
				if rerr == nil {
					affected = reopenRes.AffectedDownstream
				}
			}
		} else if changed {
			// pending_human invalidated -> flag task needs_recheck
			if task, terr := m.store.GetTask(ctx, iterationID, taskID); terr == nil && task.Status == domain.TaskPendingAccept {
				_, _ = m.store.UpdateTaskStatus(ctx, iterationID, taskID, task.Version, domain.TaskPendingAccept, "artifacts_changed_reverify_required", "", "system:acceptance")
			}
		}

		if changed {
			ev := buildAcceptanceEvent(invalidated, nil, false, false, false, affected)
			eventToEmit = &ev
		}
		out = FreshnessResult{
			Valid:                false,
			Stale:                true,
			Status:               invalidated.Status,
			Reason:               staleReason,
			CurrentManifestHash:  curHash,
			AcceptedManifestHash: rec.ArtifactManifestHash,
			AffectedDownstream:   affected,
			Record:               &invalidated,
		}
		return nil
	}()
	if err != nil {
		return FreshnessResult{}, err
	}
	if eventToEmit != nil {
		m.notifyDecision(ctx, *eventToEmit)
	}
	return out, nil
}

func (m *Manager) GetRecord(ctx context.Context, iterationID, taskID string, acceptanceNo int) (store.AcceptanceRecord, error) {
	return m.store.GetAcceptanceRecord(ctx, iterationID, taskID, acceptanceNo)
}

func (m *Manager) GetLatestRecord(ctx context.Context, iterationID, taskID string) (store.AcceptanceRecord, error) {
	return m.store.GetLatestAcceptanceRecord(ctx, iterationID, taskID)
}

func (m *Manager) ListRecords(ctx context.Context, iterationID, taskID string, status store.AcceptanceStatus) ([]store.AcceptanceRecord, error) {
	return m.store.ListAcceptanceRecords(ctx, iterationID, taskID, status)
}

func (m *Manager) ensureFreshVerification(ctx context.Context, iterationID, taskID string, skipRecheck bool) (verification.FreshnessResult, error) {
	if m.verify == nil {
		return verification.FreshnessResult{}, fmt.Errorf("%w: verification manager is unavailable", ErrVerificationRequired)
	}
	task, err := m.store.GetTask(ctx, iterationID, taskID)
	if err != nil {
		return verification.FreshnessResult{}, err
	}
	fresh, err := m.verify.CheckVerdictFreshness(ctx, iterationID, taskID)
	if err != nil {
		return verification.FreshnessResult{}, err
	}
	if fresh.Valid && (fresh.Passed || fresh.Waived) {
		return fresh, nil
	}
	// A verdict about an earlier attempt, taken back when that one was sent to be reworked, says nothing of this one.
	nothingYet := fresh.Reason == "no_verification_record" || fresh.Run != nil && fresh.Run.AttemptNo < task.CurrentAttempt
	if fresh.Stale && !nothingYet {
		return verification.FreshnessResult{}, fmt.Errorf("%w: %s", ErrStaleAcceptance, fresh.Reason)
	}
	if nothingYet {
		eval, err := m.verify.EvaluateTaskPolicy(ctx, iterationID, taskID)
		if err != nil {
			return verification.FreshnessResult{}, err
		}
		if eval.Action == verification.ActionWaive {
			if _, err := m.verify.StartVerification(ctx, verification.StartVerificationRequest{
				IterationID:         iterationID,
				TaskID:              taskID,
				Actor:               "system:acceptance",
				SkipArtifactRecheck: skipRecheck,
			}); err != nil {
				return verification.FreshnessResult{}, err
			}
			fresh, err = m.verify.CheckVerdictFreshness(ctx, iterationID, taskID)
			if err != nil {
				return verification.FreshnessResult{}, err
			}
			if fresh.Valid && fresh.Waived {
				return fresh, nil
			}
		}
	}
	reason := fresh.Reason
	if reason == "" {
		reason = string(fresh.Outcome)
	}
	return verification.FreshnessResult{}, fmt.Errorf("%w: %s", ErrVerificationRequired, reason)
}

func (m *Manager) buildVerifiedArtifactsLocked(
	ctx context.Context,
	iterationID, taskID string,
	attemptNo int,
	skipRecheck bool,
) ([]verification.ArtifactSnapshotEntry, string, string, error) {
	items, err := m.listAttemptArtifacts(ctx, iterationID, taskID, attemptNo)
	if err != nil {
		return nil, "", "", err
	}
	if !skipRecheck && m.attemptAlreadyLanded(ctx, iterationID, taskID, attemptNo) {
		skipRecheck = true
	}
	if !skipRecheck && m.artifacts != nil {
		verified := make([]store.TaskArtifact, 0, len(items))
		for _, a := range items {
			vr, verr := m.artifacts.Verify(ctx, artifacts.VerifyInput{
				IterationID: iterationID,
				RefID:       a.RefID,
			})
			if verr != nil {
				// Nobody could look: that says nothing about the artifact.
				return nil, "", "", fmt.Errorf("check artifact %s: %w", a.RefID, verr)
			}
			if vr.NeedsRepair || vr.Status != store.ArtifactStatusVerified {
				return nil, "", "", fmt.Errorf("%w: artifact %s status=%s (%s)", ErrArtifactNotVerified, a.RefID, vr.Status, vr.Reason)
			}
			verified = append(verified, vr.Artifact)
		}
		items = verified
	}
	entries, rawJSON, hash := verification.BuildArtifactSnapshot(items)
	return entries, rawJSON, hash, nil
}

func (m *Manager) attemptAlreadyLanded(ctx context.Context, iterationID, taskID string, attemptNo int) bool {
	if m.store == nil {
		return false
	}
	runs, err := m.store.ListLandingRuns(ctx, iterationID, taskID, 20)
	if err != nil {
		return false
	}
	for _, r := range runs {
		if r.AttemptNo == attemptNo && r.State == store.LandingStateLanded {
			return true
		}
	}
	return false
}

func (m *Manager) checkRecordFreshnessLocked(ctx context.Context, rec store.AcceptanceRecord) (stale bool, reason string, curHash string, err error) {
	task, err := m.store.GetTask(ctx, rec.IterationID, rec.TaskID)
	if errors.Is(err, domain.ErrNotFound) {
		return true, "task_not_found", "", nil
	}
	if err != nil {
		return false, "", "", err
	}
	if rec.AttemptNo > 0 && task.CurrentAttempt > rec.AttemptNo {
		return true, fmt.Sprintf("task moved to newer attempt #%d (accepted attempt #%d)", task.CurrentAttempt, rec.AttemptNo), "", nil
	}
	curArtifacts, err := m.listAttemptArtifacts(ctx, rec.IterationID, rec.TaskID, rec.AttemptNo)
	if err != nil {
		return false, "", "", err
	}
	_, _, curHash = verification.BuildArtifactSnapshot(curArtifacts)
	if curHash != rec.ArtifactManifestHash {
		return true, fmt.Sprintf("artifact manifest changed after acceptance (accepted=%s current=%s)",
			shortHash(rec.ArtifactManifestHash), shortHash(curHash)), curHash, nil
	}
	if m.artifacts != nil {
		var snapshot []verification.ArtifactSnapshotEntry
		_ = json.Unmarshal([]byte(rec.ArtifactSnapshotJSON), &snapshot)
		for _, entry := range snapshot {
			vr, err := m.artifacts.Verify(ctx, artifacts.VerifyInput{
				IterationID: rec.IterationID,
				RefID:       entry.RefID,
			})
			if err != nil {
				return false, "", curHash, fmt.Errorf("check artifact %s: %w", entry.RefID, err)
			}
			if vr.NeedsRepair || vr.Artifact.Digest != entry.Digest {
				return true, fmt.Sprintf("artifact %s changed after acceptance (%s: %s)", entry.RefID, vr.Status, vr.Reason), curHash, nil
			}
		}
	}
	return false, "", curHash, nil
}

func (m *Manager) listAttemptArtifacts(ctx context.Context, iterationID, taskID string, attemptNo int) ([]store.TaskArtifact, error) {
	all, err := m.store.ListArtifacts(ctx, iterationID, taskID)
	if err != nil {
		return nil, err
	}
	if attemptNo <= 0 {
		return all, nil
	}
	filtered := make([]store.TaskArtifact, 0, len(all))
	for _, a := range all {
		if a.AttemptNo == attemptNo {
			filtered = append(filtered, a)
		}
	}
	if len(filtered) > 0 {
		return filtered, nil
	}
	return all, nil
}

func (m *Manager) evalNaturalLanguage(
	ctx context.Context,
	policy store.AcceptancePolicy,
	task domain.Task,
	snapshot []verification.ArtifactSnapshotEntry,
	changedFiles []string,
	manifestHash string,
) *NaturalLanguageEvalResult {
	m.mu.Lock()
	eval := m.nlEvaluator
	m.mu.Unlock()
	return invokeNLEvaluator(ctx, eval, policy, task, snapshot, changedFiles, manifestHash)
}

func invokeNLEvaluator(
	ctx context.Context,
	eval NaturalLanguageRuleEvaluator,
	policy store.AcceptancePolicy,
	task domain.Task,
	snapshot []verification.ArtifactSnapshotEntry,
	changedFiles []string,
	manifestHash string,
) *NaturalLanguageEvalResult {
	if eval == nil || strings.TrimSpace(policy.NaturalLanguageRule) == "" {
		return nil
	}
	res, err := eval.Evaluate(ctx, NaturalLanguageEvalRequest{
		IterationID:          policy.IterationID,
		Task:                 task,
		Rule:                 policy.NaturalLanguageRule,
		ArtifactManifestHash: manifestHash,
		Artifacts:            snapshot,
		ChangedFiles:         collectChangedFiles(snapshot, changedFiles),
	})
	if err != nil {
		return &NaturalLanguageEvalResult{
			Judgment: store.NLRuleUncertain,
			Reason:   fmt.Sprintf("evaluator error: %v", err),
		}
	}
	if !res.Judgment.Valid() || res.Judgment == store.NLRuleUnset {
		return &NaturalLanguageEvalResult{
			Judgment: store.NLRuleUncertain,
			Reason:   "evaluator returned empty judgment",
		}
	}
	return &res
}

func landingNext(res PreAcceptResult) store.LandingNext {
	switch {
	case res.NeedsRework:
		return store.LandingNextRework
	case res.Retryable:
		return store.LandingNextRetry
	default:
		return ""
	}
}

func (m *Manager) hookCount() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.hooks)
}

func (m *Manager) runPreAcceptHooks(ctx context.Context, req PreAcceptRequest) (PreAcceptResult, error) {
	m.mu.Lock()
	hooks := append([]PreAcceptHook(nil), m.hooks...)
	m.mu.Unlock()
	var details []string
	for _, hook := range hooks {
		res, err := hook.BeforeAccept(ctx, req)
		if err != nil {
			return PreAcceptResult{
				Allowed:     false,
				Reason:      fmt.Sprintf("hook %s failed", hook.Name()),
				Detail:      err.Error(),
				NeedsRework: res.NeedsRework,
				Retryable:   res.Retryable,
			}, err
		}
		if !res.Allowed {
			if res.Reason == "" {
				res.Reason = fmt.Sprintf("hook %s rejected acceptance", hook.Name())
			}
			return res, nil
		}
		if strings.TrimSpace(res.Detail) != "" {
			details = append(details, fmt.Sprintf("%s: %s", hook.Name(), strings.TrimSpace(res.Detail)))
		}
	}
	return PreAcceptResult{
		Allowed: true,
		Detail:  strings.Join(details, "; "),
	}, nil
}

func (m *Manager) notifyDecision(ctx context.Context, ev AcceptanceEvent) {
	if m.onDecision != nil {
		m.onDecision(ctx, ev)
	}
	m.mu.Lock()
	listeners := append([]decisionListener(nil), m.listeners...)
	m.mu.Unlock()
	for _, l := range listeners {
		if l.fn != nil {
			l.fn(ctx, ev)
		}
	}
}

func buildAcceptanceEvent(
	rec store.AcceptanceRecord,
	triggers []ConfirmationTrigger,
	autoAccepted, needsRework, retryable bool,
	affected []string,
) AcceptanceEvent {
	return AcceptanceEvent{
		IterationID:          rec.IterationID,
		TaskID:               rec.TaskID,
		AcceptanceNo:         rec.AcceptanceNo,
		AttemptNo:            rec.AttemptNo,
		VerificationNo:       rec.VerificationNo,
		VerificationOutcome:  rec.VerificationOutcome,
		PolicyMode:           rec.PolicyMode,
		Status:               rec.Status,
		DecisionSource:       rec.DecisionSource,
		Actor:                rec.DecidedBy,
		DecidedAt:            rec.DecidedAt,
		Reason:               rec.Reason,
		Triggers:             triggers,
		ArtifactManifestHash: rec.ArtifactManifestHash,
		AutoAccepted:         autoAccepted,
		NeedsRework:          needsRework,
		Retryable:            retryable,
		AffectedDownstream:   affected,
	}
}

func summarizeTriggers(triggers []ConfirmationTrigger) string {
	if len(triggers) == 0 {
		return "human confirmation required"
	}
	parts := make([]string, 0, len(triggers))
	for _, t := range triggers {
		parts = append(parts, fmt.Sprintf("%s: %s", t.Code, t.Detail))
	}
	return strings.Join(parts, "; ")
}

func shortHash(h string) string {
	if len(h) > 12 {
		return h[:12]
	}
	return h
}
