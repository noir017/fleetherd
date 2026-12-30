package verification

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/artifacts"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/keylock"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
	"github.com/noir017/fleetherd/plugins/iteration/internal/session"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/topicsclient"
)

// WorkspaceContextProvider resolves the actual working directory and (for shared_dir)
// baseline-vs-current file changes for clean reviewer sessions.
type WorkspaceContextProvider interface {
	ResolveVerificationContext(ctx context.Context, iterationID, taskID string, attemptNo int) (workDir string, changesSummary string, err error)
}

// Dependencies wires storage, gateway topics, artifact verification, and downstream hooks.
type Dependencies struct {
	Store     *store.Store
	Topics    topicsclient.Client
	Artifacts *artifacts.Manager
	Workspace WorkspaceContextProvider
	Sessions  *session.Opener
	// Availability says which agents are out at the moment, so that a review does not start with one of them.
	Availability func(ctx context.Context, iterationID string) (map[string]roles.AgentAvailability, error)
	// Trial gives a job the one try of an agent that is on trial (roles.AgentAvailability); false: another has it.
	Trial func(ctx context.Context, agentID, iterationID, taskID string) (bool, error)
	// OnOpened is told of every session that has just been opened, before its agent can have got far.
	OnOpened    func(ctx context.Context, iterationID string)
	OnCompleted func(ctx context.Context, ev VerificationCompletedEvent)
}

// Manager coordinates I23 verification policies and I24 clean verification sessions.
type Manager struct {
	store       *store.Store
	topics      topicsclient.Client
	artifacts   *artifacts.Manager
	workspace   WorkspaceContextProvider
	sessions    *session.Opener
	available   func(ctx context.Context, iterationID string) (map[string]roles.AgentAvailability, error)
	trial       func(ctx context.Context, agentID, iterationID, taskID string) (bool, error)
	onOpened    func(ctx context.Context, iterationID string)
	onCompleted func(ctx context.Context, ev VerificationCompletedEvent)

	// locks serializes what happens to one task's verification.
	locks keylock.Locks
	// slotMu makes "is a reviewer's slot free" and "take it" one step.
	slotMu sync.Mutex

	pendingMu sync.Mutex
	pending   []VerificationCompletedEvent
}

func (m *Manager) lockTask(ctx context.Context, iterationID, taskID string) (func(), error) {
	return m.locks.LockCtx(ctx, strings.TrimSpace(iterationID)+"/"+strings.TrimSpace(taskID))
}

// lockTopic locks the task the topic verifies. A topic that belongs to no run needs no lock.
func (m *Manager) lockTopic(ctx context.Context, topicID string) (func(), error) {
	run, err := m.store.GetVerificationRunByTopicID(ctx, strings.TrimSpace(topicID))
	if errors.Is(err, domain.ErrNotFound) {
		return func() {}, nil
	}
	if err != nil {
		return nil, err
	}
	return m.lockTask(ctx, run.IterationID, run.TaskID)
}

func NewManager(deps Dependencies) *Manager {
	sessions := deps.Sessions
	if sessions == nil {
		sessions = session.NewOpener(deps.Store, deps.Topics, nil)
	}
	return &Manager{
		sessions:    sessions,
		available:   deps.Availability,
		trial:       deps.Trial,
		onOpened:    deps.OnOpened,
		store:       deps.Store,
		topics:      deps.Topics,
		artifacts:   deps.Artifacts,
		workspace:   deps.Workspace,
		onCompleted: deps.OnCompleted,
	}
}

// SetPolicy updates the iteration's verification policy (all | on_demand | none). Human-only.
func (m *Manager) SetPolicy(
	ctx context.Context,
	policy store.VerificationPolicy,
	actor, eventID string,
) (store.VerificationPolicy, error) {
	if !isHumanActor(actor) {
		return store.VerificationPolicy{}, fmt.Errorf("%w: only a human may change verification policy", ErrHumanActorRequired)
	}
	policy.UpdatedBy = strings.TrimSpace(actor)
	return m.store.SetVerificationPolicy(ctx, policy, eventID)
}

// GetPolicy returns the iteration's verification policy.
func (m *Manager) GetPolicy(ctx context.Context, iterationID string) (store.VerificationPolicy, error) {
	return m.store.GetVerificationPolicy(ctx, iterationID)
}

// OverrideResponse pairs the saved override with the resulting effective PolicyEvaluation.
type OverrideResponse struct {
	Override   store.TaskVerificationOverride `json:"override"`
	Evaluation PolicyEvaluation               `json:"evaluation"`
}

// SetHumanTaskOverride records a human's explicit per-task verification requirement or waiver.
func (m *Manager) SetHumanTaskOverride(
	ctx context.Context,
	iterationID, taskID string,
	decision store.TaskVerificationDecision,
	reason, actor, eventID string,
) (OverrideResponse, error) {
	if !isHumanActor(actor) {
		return OverrideResponse{}, fmt.Errorf("%w: only a human may set human verification overrides", ErrHumanActorRequired)
	}
	ov, err := m.store.SetTaskVerificationHumanOverride(ctx, iterationID, taskID, decision, reason, actor, eventID)
	if err != nil {
		return OverrideResponse{}, err
	}
	pol, err := m.store.GetVerificationPolicy(ctx, iterationID)
	if err != nil {
		return OverrideResponse{}, err
	}
	return OverrideResponse{
		Override:   ov,
		Evaluation: EvaluatePolicy(pol, ov),
	}, nil
}

// SetManagerTaskDecision records the manager agent's per-task verification decision when authorized.
// Human per-task overrides are never overwritten and continue to take precedence.
func (m *Manager) SetManagerTaskDecision(
	ctx context.Context,
	iterationID, taskID string,
	decision store.TaskVerificationDecision,
	reason, actor, eventID string,
) (OverrideResponse, error) {
	pol, err := m.store.GetVerificationPolicy(ctx, iterationID)
	if err != nil {
		return OverrideResponse{}, err
	}
	if pol.Mode != domain.VerifyOnDemand || !pol.AllowManagerDecide {
		return OverrideResponse{}, ErrManagerDecisionNotAllowed
	}
	if strings.TrimSpace(actor) == "" {
		actor = "manager"
	}
	ov, err := m.store.SetTaskVerificationManagerDecision(ctx, iterationID, taskID, decision, reason, actor, eventID)
	if err != nil {
		return OverrideResponse{}, err
	}
	return OverrideResponse{
		Override:   ov,
		Evaluation: EvaluatePolicy(pol, ov),
	}, nil
}

// EvaluateTaskPolicy resolves I23 policy for a task without starting a session.
func (m *Manager) EvaluateTaskPolicy(ctx context.Context, iterationID, taskID string) (PolicyEvaluation, error) {
	pol, err := m.store.GetVerificationPolicy(ctx, iterationID)
	if err != nil {
		return PolicyEvaluation{}, err
	}
	ov, err := m.store.GetTaskVerificationOverride(ctx, iterationID, taskID)
	if err != nil {
		return PolicyEvaluation{}, err
	}
	return EvaluatePolicy(pol, ov), nil
}

// StartVerification evaluates I23 policy and either records a waived run, awaits manager decision,
// or opens a clean isolated I24 reviewer session covered by the startup scope grant.
// A session that cannot be opened is a run that failed, like one whose session failed later on.
func (m *Manager) StartVerification(ctx context.Context, req StartVerificationRequest) (*StartVerificationResult, error) {
	defer m.flushCompleted(ctx)
	unlock, err := m.lockTask(ctx, req.IterationID, req.TaskID)
	if err != nil {
		return nil, err
	}
	defer unlock()

	if strings.TrimSpace(req.IterationID) == "" || strings.TrimSpace(req.TaskID) == "" {
		return nil, fmt.Errorf("%w: iterationId and taskId are required", ErrInvalidInput)
	}

	it, err := m.store.GetIteration(ctx, req.IterationID)
	if err != nil {
		return nil, err
	}
	task, err := m.store.GetTask(ctx, req.IterationID, req.TaskID)
	if err != nil {
		return nil, err
	}
	pol, err := m.store.GetVerificationPolicy(ctx, req.IterationID)
	if err != nil {
		return nil, err
	}
	ov, err := m.store.GetTaskVerificationOverride(ctx, req.IterationID, req.TaskID)
	if err != nil {
		return nil, err
	}
	eval := EvaluatePolicy(pol, ov)

	if eval.Action == ActionPendingManager {
		return &StartVerificationResult{
			Evaluation:     eval,
			PendingManager: true,
		}, nil
	}

	attemptNo := req.AttemptNo
	if attemptNo <= 0 {
		attemptNo = task.CurrentAttempt
	}

	taskArtifacts, err := m.listAttemptArtifacts(ctx, req.IterationID, req.TaskID, attemptNo)
	if err != nil {
		return nil, err
	}
	snapshot, snapshotJSON, manifestHash := BuildArtifactSnapshot(taskArtifacts)

	actor := strings.TrimSpace(req.Actor)
	if actor == "" {
		actor = "system:verification"
	}

	if eval.Action == ActionWaive {
		opID := strings.TrimSpace(req.OperationID)
		if opID == "" {
			opID = fmt.Sprintf("iter-verify-waive:%s:%s:a%d:%s", req.IterationID, req.TaskID, attemptNo, shortHash(manifestHash))
		}
		run, existed, err := m.store.CreateVerificationRun(ctx, store.VerificationRun{
			IterationID:          req.IterationID,
			TaskID:               req.TaskID,
			AttemptNo:            attemptNo,
			PolicyMode:           eval.PolicyMode,
			DecisionSource:       eval.DecisionSource,
			DecisionReason:       eval.DecisionReason,
			Outcome:              store.VerificationWaived,
			OutcomeReason:        eval.DecisionSource,
			OpenOperationID:      opID,
			ArtifactSnapshotJSON: snapshotJSON,
			ArtifactManifestHash: manifestHash,
		}, "", actor)
		if err != nil {
			return nil, err
		}
		if !existed {
			m.notifyCompleted(ctx, buildCompletedEvent(run))
		}
		return &StartVerificationResult{
			Evaluation: eval,
			Run:        &run,
			Waived:     true,
			Replayed:   existed,
		}, nil
	}

	// ActionRequire -> launch clean verification session (I24).
	if m.topics == nil {
		return nil, ErrTopicsUnavailable
	}
	if !m.sessions.Allowed(ctx, req.IterationID) {
		return nil, session.ErrNotAuthorized
	}

	// Verify artifacts are intact before launching the reviewer.
	if !req.SkipArtifactRecheck && req.RecheckNote == "" && m.artifacts != nil {
		for _, art := range taskArtifacts {
			vr, err := m.artifacts.Verify(ctx, artifacts.VerifyInput{
				IterationID: req.IterationID,
				RefID:       art.RefID,
			})
			if err != nil {
				return nil, fmt.Errorf("%w: verify artifact %s: %v", ErrArtifactNotVerified, art.RefID, err)
			}
			if vr.NeedsRepair {
				return nil, fmt.Errorf("%w: artifact %s is %s (%s)", ErrArtifactNotVerified, art.RefID, vr.Status, vr.Reason)
			}
		}
	}

	reviewer, err := m.selectReviewer(ctx, req)
	if err != nil {
		return nil, err
	}

	host := strings.TrimSpace(req.Host)
	if host == "" {
		host = "local"
	}
	purpose := strings.TrimSpace(req.Purpose)
	if purpose == "" {
		purpose = DefaultVerificationPurpose
	}
	grant := m.store.ResolveIterationGrant(ctx, req.IterationID, req.GrantID, req.ScopeID, purpose)
	grantID := grant.GrantID
	scopeID := grant.ScopeID
	if grant.Purpose != "" {
		purpose = grant.Purpose
	}
	if strings.TrimSpace(req.Host) == "" && grant.Host != "" {
		host = grant.Host
	}
	if strings.TrimSpace(req.ParentTopicID) == "" {
		req.ParentTopicID = grant.ParentTopicID
	}
	if strings.TrimSpace(req.Platform) == "" {
		req.Platform = grant.Platform
	}
	if strings.TrimSpace(req.Channel) == "" {
		req.Channel = grant.Channel
	}
	maxReminders := DefaultMaxReminders
	if req.MaxReminders != nil && *req.MaxReminders >= 0 {
		maxReminders = *req.MaxReminders
	}
	openOpID := strings.TrimSpace(req.OperationID)
	if openOpID == "" {
		openOpID = fmt.Sprintf("iter-verify-open:%s:%s:a%d:%s", req.IterationID, req.TaskID, attemptNo, shortHash(manifestHash))
	}

	// Compute next verification_no preview for the prompt header; store enforces the exact sequence.
	nextVerNo := 1
	if latest, err := m.store.GetLatestVerificationRun(ctx, req.IterationID, req.TaskID); err == nil {
		nextVerNo = latest.VerificationNo + 1
	}

	effectiveCwd := strings.TrimSpace(req.Cwd)
	workspaceChanges := ""
	if m.workspace != nil {
		if resolvedDir, changes, wsErr := m.workspace.ResolveVerificationContext(ctx, req.IterationID, req.TaskID, attemptNo); wsErr == nil {
			if effectiveCwd == "" && strings.TrimSpace(resolvedDir) != "" {
				effectiveCwd = strings.TrimSpace(resolvedDir)
			}
			workspaceChanges = changes
		}
	}

	humanHint, err := m.store.GetTaskHumanHint(ctx, it.ID, task.ID)
	if err != nil {
		return nil, err
	}

	wt, err := m.store.GetWorktreeForAttemptOrLatest(ctx, it.ID, task.ID, attemptNo)
	if err != nil && !errors.Is(err, domain.ErrNotFound) {
		return nil, err
	}

	brief := BuildVerificationBrief(BriefInput{
		IterationID:          it.ID,
		IterationTitle:       it.Title,
		IterationDirection:   it.Direction,
		UnifiedRequirements:  pol.UnifiedRequirements,
		TaskID:               task.ID,
		TaskTitle:            task.Title,
		TaskDescription:      task.Description,
		RawRequest:           task.RawRequest,
		AcceptanceCriteria:   task.AcceptanceCriteria,
		HumanHint:            humanHint,
		AttemptNo:            attemptNo,
		VerificationNo:       nextVerNo,
		WorkDir:              effectiveCwd,
		WorkspaceChanges:     workspaceChanges,
		BaseCommit:           wt.BaseCommit,
		RecheckNote:          req.RecheckNote,
		Artifacts:            snapshot,
		ArtifactManifestHash: manifestHash,
		VerdictToolName:      ExposedSubmitVerificationToolName,
		MaxRunes:             req.MaxPromptRunes,
	})

	run, existed, err := m.createRunInSlot(ctx, it, store.VerificationRun{
		IterationID:          req.IterationID,
		TaskID:               req.TaskID,
		AttemptNo:            attemptNo,
		PolicyMode:           eval.PolicyMode,
		DecisionSource:       eval.DecisionSource,
		DecisionReason:       eval.DecisionReason,
		Outcome:              store.VerificationOpening,
		AgentID:              reviewer.AgentID,
		Model:                reviewer.Model,
		Thinking:             reviewer.Thinking,
		Host:                 host,
		Cwd:                  effectiveCwd,
		GrantID:              grantID,
		ScopeID:              scopeID,
		Purpose:              purpose,
		ParentTopicID:        strings.TrimSpace(req.ParentTopicID),
		OpenOperationID:      openOpID,
		MaxReminders:         maxReminders,
		PromptTruncated:      brief.Truncated,
		PromptRunes:          brief.Runes,
		ArtifactSnapshotJSON: snapshotJSON,
		ArtifactManifestHash: manifestHash,
	}, actor)
	if err != nil {
		return nil, err
	}
	if existed && run.TopicID != "" {
		return &StartVerificationResult{
			Evaluation:      eval,
			Run:             &run,
			Replayed:        true,
			PromptTruncated: run.PromptTruncated,
			PromptRunes:     run.PromptRunes,
		}, nil
	}

	title := topicsclient.TruncateTitle(fmt.Sprintf("Verify %s · %s (#%d)", task.ID, task.Title, run.VerificationNo))
	opened, openErr := m.sessions.Open(ctx, run.IterationID, gatewayplugin.OpenWorkSessionParams{
		OperationID:   openOpID,
		Key:           run.TopicKey,
		AgentID:       run.AgentID,
		ParentTopicID: run.ParentTopicID,
		Platform:      strings.TrimSpace(req.Platform),
		Channel:       strings.TrimSpace(req.Channel),
		Title:         title,
		Cwd:           run.Cwd,
		Model:         run.Model,
		Effort:        run.Thinking,
		Prompt:        brief.Text,
		GrantID:       run.GrantID,
		ScopeID:       run.ScopeID,
		Purpose:       run.Purpose,
		Host:          run.Host,
		Tools:         []string{SubmitVerificationToolName},
	})
	res := &StartVerificationResult{Evaluation: eval, Run: &run, PromptTruncated: brief.Truncated, PromptRunes: brief.Runes}
	if errors.Is(openErr, session.ErrUnsure) || errors.Is(openErr, session.ErrNotAuthorized) {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		return res, nil // still `opening`: Reconcile finishes it, once there is a permission
	}
	if openErr != nil {
		if err := m.failOpening(ctx, run, openErr, actor); err != nil {
			return nil, err
		}
		failed, err := m.store.GetVerificationRun(ctx, run.IterationID, run.TaskID, run.VerificationNo)
		res.Run = &failed
		return res, err
	}
	bound, err := m.bindOpened(ctx, run, opened, actor)
	if err != nil {
		return nil, err
	}
	res.Run, res.Replayed = &bound, !opened.Created
	return res, nil
}

func (m *Manager) failOpening(ctx context.Context, run store.VerificationRun, openErr error, actor string) error {
	authErr := topicsclient.IsAuthorizationOrCardError(openErr)
	failReason := "open_failed: " + openErr.Error()
	if authErr {
		failReason = "authorization_required: " + openErr.Error()
	}
	failed, transitioned, err := m.store.FinishVerificationFailed(
		ctx, run.IterationID, run.TaskID, run.VerificationNo, failReason,
		fmt.Sprintf("evt-verify-open-fail:%s:%s:v%d", run.IterationID, run.TaskID, run.VerificationNo), actor,
	)
	if authErr {
		if curTask, tErr := m.store.GetTask(ctx, run.IterationID, run.TaskID); tErr == nil {
			_, _ = m.store.UpdateTaskStatus(
				ctx,
				run.IterationID, run.TaskID,
				curTask.Version,
				domain.TaskBlocked,
				"waiting_human_authorization",
				fmt.Sprintf("evt-verify-auth-block:%s:%s:v%d", run.IterationID, run.TaskID, run.VerificationNo),
				actor,
			)
		}
		return err
	}
	if err == nil && transitioned {
		m.notifyCompleted(ctx, buildCompletedEvent(failed))
	}
	return err
}

func (m *Manager) bindOpened(ctx context.Context, run store.VerificationRun, opened session.Opened, actor string) (store.VerificationRun, error) {
	bound, err := m.store.BindVerificationTopic(
		ctx, run.IterationID, run.TaskID, run.VerificationNo, opened.TopicID, opened.TurnID,
		fmt.Sprintf("evt-verify-open:%s:%s:v%d", run.IterationID, run.TaskID, run.VerificationNo), actor,
	)
	if err != nil || m.onOpened == nil {
		return bound, err
	}
	m.onOpened(ctx, run.IterationID)
	return m.store.GetVerificationRun(ctx, run.IterationID, run.TaskID, run.VerificationNo)
}

// createRunInSlot writes the run down unless as many reviewers are at work as the person allows at once. One that a
// person has taken over or paused does not count, and neither does this task's own.
func (m *Manager) createRunInSlot(ctx context.Context, it domain.Iteration, run store.VerificationRun, actor string) (store.VerificationRun, bool, error) {
	m.slotMu.Lock()
	defer m.slotMu.Unlock()
	active, err := m.store.ListActiveVerificationRuns(ctx)
	if err != nil {
		return store.VerificationRun{}, false, err
	}
	busy := 0
	for _, r := range active {
		if r.IterationID == run.IterationID && r.TaskID != run.TaskID &&
			(r.Outcome == store.VerificationOpening || r.Outcome == store.VerificationRunning) {
			busy++
		}
	}
	if busy >= it.MaxConcurrency {
		return store.VerificationRun{}, false, ErrNoSlot
	}
	return m.store.CreateVerificationRun(ctx, run, "", actor)
}

// HandleSubmitVerdict processes the bound `submit_verification` tool call using gateway-verified identity.
func (m *Manager) HandleSubmitVerdict(
	ctx context.Context,
	rawParams json.RawMessage,
	sessionCtx gatewayplugin.SessionActionContext,
) (*SubmitVerdictResponse, error) {
	defer m.flushCompleted(ctx)
	topicID := strings.TrimSpace(sessionCtx.Conversation)
	unlock, err := m.lockTopic(ctx, topicID)
	if err != nil {
		return nil, err
	}
	defer unlock()
	if topicID == "" {
		return nil, ErrSessionNotBound
	}
	run, err := m.store.GetVerificationRunByTopicID(ctx, topicID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return nil, ErrSessionNotBound
		}
		return nil, err
	}
	if strings.TrimSpace(sessionCtx.Agent) != run.AgentID {
		return nil, fmt.Errorf("%w: got %q, expected %q", ErrAgentMismatch, sessionCtx.Agent, run.AgentID)
	}

	parsed, err := parseSubmitVerdictParams(rawParams)
	if err != nil {
		return nil, err
	}

	// Idempotent replay when verdict was already recorded.
	if run.VerdictID != "" && (strings.TrimSpace(parsed.VerdictID) == "" || strings.TrimSpace(parsed.VerdictID) == run.VerdictID) {
		return &SubmitVerdictResponse{
			Accepted:             true,
			Deduplicated:         true,
			IterationID:          run.IterationID,
			TaskID:               run.TaskID,
			VerificationNo:       run.VerificationNo,
			VerdictID:            run.VerdictID,
			Outcome:              run.Outcome,
			ArtifactManifestHash: run.ArtifactManifestHash,
			RequestHumanAccept:   run.RequestHumanAccept,
		}, nil
	}
	if run.Outcome == store.VerificationInvalidated {
		_, _ = m.store.RecordStaleWriteRejection(ctx, store.StaleWriteRejection{
			IterationID: run.IterationID,
			TaskID:      run.TaskID,
			Kind:        "stale_verification_verdict",
			SourceRef:   fmt.Sprintf("verify#%d:attempt#%d:%s", run.VerificationNo, run.AttemptNo, topicID),
			Reason:      "verification run already invalidated",
			Actor:       "agent:" + sessionCtx.Agent,
		})
		m.revokeBoundToolsBestEffort(ctx, run)
		return nil, ErrStaleVerification
	}
	if run.Outcome == store.VerificationTakenOver || run.Outcome == store.VerificationFailed {
		_, _ = m.store.RecordStaleWriteRejection(ctx, store.StaleWriteRejection{
			IterationID: run.IterationID,
			TaskID:      run.TaskID,
			Kind:        "stale_verification_verdict",
			SourceRef:   fmt.Sprintf("verify#%d:attempt#%d:%s", run.VerificationNo, run.AttemptNo, topicID),
			Reason:      fmt.Sprintf("verification session closed (outcome=%s)", run.Outcome),
			Actor:       "agent:" + sessionCtx.Agent,
		})
		m.revokeBoundToolsBestEffort(ctx, run)
		return nil, fmt.Errorf("%w: outcome=%s", ErrSessionClosed, run.Outcome)
	}
	if it, itErr := m.store.GetIteration(ctx, run.IterationID); itErr != nil ||
		it.Status == domain.IterationTerminated || it.Status == domain.IterationCompleted {
		_, _ = m.store.RecordStaleWriteRejection(ctx, store.StaleWriteRejection{
			IterationID: run.IterationID,
			TaskID:      run.TaskID,
			Kind:        "stale_verification_verdict",
			SourceRef:   fmt.Sprintf("verify#%d:attempt#%d:%s", run.VerificationNo, run.AttemptNo, topicID),
			Reason:      "iteration is terminated or completed",
			Actor:       "agent:" + sessionCtx.Agent,
		})
		m.revokeBoundToolsBestEffort(ctx, run)
		return nil, fmt.Errorf("%w: iteration ended", ErrStaleVerification)
	}
	if task, tErr := m.store.GetTask(ctx, run.IterationID, run.TaskID); tErr == nil &&
		(task.Status == domain.TaskAccepted || task.Status == domain.TaskCancelled) {
		_, _ = m.store.RecordStaleWriteRejection(ctx, store.StaleWriteRejection{
			IterationID: run.IterationID,
			TaskID:      run.TaskID,
			Kind:        "stale_verification_verdict",
			SourceRef:   fmt.Sprintf("verify#%d:attempt#%d:%s", run.VerificationNo, run.AttemptNo, topicID),
			Reason:      fmt.Sprintf("task already %s", task.Status),
			Actor:       "agent:" + sessionCtx.Agent,
		})
		m.revokeBoundToolsBestEffort(ctx, run)
		return nil, fmt.Errorf("%w: task already %s", ErrStaleVerification, task.Status)
	}
	if latestNo, lErr := m.store.GetLatestAttemptNo(ctx, run.IterationID, run.TaskID); lErr == nil &&
		run.AttemptNo > 0 && latestNo > run.AttemptNo {
		_, _ = m.store.RecordStaleWriteRejection(ctx, store.StaleWriteRejection{
			IterationID: run.IterationID,
			TaskID:      run.TaskID,
			Kind:        "stale_verification_verdict",
			SourceRef:   fmt.Sprintf("verify#%d:attempt#%d:%s", run.VerificationNo, run.AttemptNo, topicID),
			ExpectedRef: fmt.Sprintf("attempt#%d", latestNo),
			Reason:      fmt.Sprintf("verification for attempt #%d superseded by attempt #%d", run.AttemptNo, latestNo),
			Actor:       "agent:" + sessionCtx.Agent,
		})
		_, _, _ = m.store.InvalidateVerificationRun(ctx, run.IterationID, run.TaskID, run.VerificationNo, fmt.Sprintf("superseded_by_attempt_%d", latestNo), "system:verification")
		m.revokeBoundToolsBestEffort(ctx, run)
		return nil, fmt.Errorf("%w: verification for attempt #%d superseded by attempt #%d", ErrStaleVerification, run.AttemptNo, latestNo)
	}

	snapshot := decodeArtifactSnapshot(run.ArtifactSnapshotJSON)
	if err := ValidateEvidence(parsed.Verdict, parsed.Evidence, snapshot); err != nil {
		return nil, err
	}

	// Before accepting a passing verdict, re-verify that artifacts and attempt version have not drifted.
	if parsed.Verdict == "pass" {
		// When nobody can look right now, the verdict stands and acceptance looks again before it lands anything.
		stale, staleReason, _, freshErr := m.checkRunFreshnessLocked(ctx, run, true)
		if freshErr == nil && stale {
			_, _ = m.store.RecordStaleWriteRejection(ctx, store.StaleWriteRejection{
				IterationID: run.IterationID,
				TaskID:      run.TaskID,
				Kind:        "stale_verification_verdict",
				SourceRef:   fmt.Sprintf("verify#%d:attempt#%d:%s", run.VerificationNo, run.AttemptNo, topicID),
				Reason:      "artifact_changed_during_verification: " + staleReason,
				Actor:       "agent:" + sessionCtx.Agent,
			})
			invalidated, changed, invErr := m.store.InvalidateVerificationRun(
				ctx,
				run.IterationID, run.TaskID, run.VerificationNo,
				"artifact_changed_during_verification: "+staleReason,
				"system:verification",
			)
			m.revokeBoundToolsBestEffort(ctx, run)
			if invErr == nil && changed {
				m.notifyCompleted(ctx, buildCompletedEvent(invalidated))
			}
			return nil, fmt.Errorf("%w: %s", ErrStaleVerification, staleReason)
		}
	}

	outcome := store.VerificationPassed
	if parsed.Verdict == "reject" {
		outcome = store.VerificationRejected
	}
	evJSON, _ := json.Marshal(parsed.Evidence)
	findJSON, _ := json.Marshal(parsed.Findings)
	verdictID := strings.TrimSpace(parsed.VerdictID)
	if verdictID == "" {
		verdictID = "vrd_" + verdictFingerprint(parsed.Verdict, parsed.Summary, string(evJSON), string(findJSON))[:24]
	}

	updated, dedup, err := m.store.RecordVerificationVerdict(ctx, store.RecordVerificationVerdictInput{
		IterationID:        run.IterationID,
		TaskID:             run.TaskID,
		VerificationNo:     run.VerificationNo,
		VerdictID:          verdictID,
		Outcome:            outcome,
		Summary:            parsed.Summary,
		EvidenceJSON:       string(evJSON),
		FindingsJSON:       string(findJSON),
		RequestHumanAccept: parsed.RequestHumanAccept,
		HumanAcceptReason:  strings.TrimSpace(parsed.HumanAcceptReason),
		AgentSessionID:     strings.TrimSpace(sessionCtx.Session),
		TurnNo:             sessionCtx.Turn,
		Actor:              "agent:" + sessionCtx.Agent,
	})
	if err != nil {
		return nil, err
	}

	m.revokeBoundToolsBestEffort(ctx, updated)
	if !dedup {
		m.notifyCompleted(ctx, buildCompletedEvent(updated))
	}

	return &SubmitVerdictResponse{
		Accepted:             true,
		Deduplicated:         dedup,
		IterationID:          updated.IterationID,
		TaskID:               updated.TaskID,
		VerificationNo:       updated.VerificationNo,
		VerdictID:            updated.VerdictID,
		Outcome:              updated.Outcome,
		ArtifactManifestHash: updated.ArtifactManifestHash,
		RequestHumanAccept:   updated.RequestHumanAccept,
	}, nil
}

// CheckVerdictFreshness checks whether a task's latest verification verdict is still valid for the
// current attempt and artifact versions, automatically invalidating stale verdicts in storage.
// Downstream I25 acceptance should call this before accepting a task.
func (m *Manager) CheckVerdictFreshness(ctx context.Context, iterationID, taskID string) (FreshnessResult, error) {
	unlock, err := m.lockTask(ctx, iterationID, taskID)
	if err != nil {
		return FreshnessResult{}, err
	}
	defer unlock()

	run, err := m.store.GetLatestVerificationRun(ctx, iterationID, taskID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return FreshnessResult{Valid: false, Reason: "no_verification_record"}, nil
		}
		return FreshnessResult{}, err
	}

	if run.Outcome != store.VerificationPassed && run.Outcome != store.VerificationWaived {
		return FreshnessResult{
			Valid:                false,
			Stale:                run.Outcome == store.VerificationInvalidated,
			Outcome:              run.Outcome,
			Reason:               run.OutcomeReason,
			VerifiedManifestHash: run.ArtifactManifestHash,
			Run:                  &run,
		}, nil
	}

	// Once landing has succeeded, the task worktree may already be reclaimed;
	// do not invalidate a passed/waived verdict just because its worktree is gone.
	if m.attemptAlreadyLanded(ctx, run.IterationID, run.TaskID, run.AttemptNo) {
		return FreshnessResult{
			Valid:                true,
			Stale:                false,
			Waived:               run.Outcome == store.VerificationWaived,
			Passed:               run.Outcome == store.VerificationPassed,
			Outcome:              run.Outcome,
			CurrentManifestHash:  run.ArtifactManifestHash,
			VerifiedManifestHash: run.ArtifactManifestHash,
			Run:                  &run,
		}, nil
	}

	stale, staleReason, curHash, err := m.checkRunFreshnessLocked(ctx, run, true)
	if err != nil {
		return FreshnessResult{}, err
	}
	if stale {
		invalidated, changed, err := m.store.InvalidateVerificationRun(
			ctx,
			run.IterationID, run.TaskID, run.VerificationNo,
			staleReason,
			"system:verification",
		)
		if err != nil {
			return FreshnessResult{}, err
		}
		if changed {
			m.notifyCompleted(ctx, buildCompletedEvent(invalidated))
		}
		return FreshnessResult{
			Valid:                false,
			Stale:                true,
			Outcome:              invalidated.Outcome,
			Reason:               staleReason,
			CurrentManifestHash:  curHash,
			VerifiedManifestHash: run.ArtifactManifestHash,
			Run:                  &invalidated,
		}, nil
	}

	return FreshnessResult{
		Valid:                true,
		Stale:                false,
		ArtifactsChecked:     m.artifacts != nil,
		Waived:               run.Outcome == store.VerificationWaived,
		Passed:               run.Outcome == store.VerificationPassed,
		Outcome:              run.Outcome,
		CurrentManifestHash:  curHash,
		VerifiedManifestHash: run.ArtifactManifestHash,
		Run:                  &run,
	}, nil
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

// InvalidateForRework invalidates prior passed/waived verdicts when a task enters rework (I30 hook)
// or when its artifacts are modified (C2 hook).
func (m *Manager) InvalidateForRework(ctx context.Context, iterationID, taskID, reason, actor string) (int, error) {
	unlock, err := m.lockTask(ctx, iterationID, taskID)
	if err != nil {
		return 0, err
	}
	defer unlock()

	if strings.TrimSpace(reason) == "" {
		reason = "artifacts_or_attempt_changed"
	}
	if strings.TrimSpace(actor) == "" {
		actor = "system:verification"
	}
	return m.store.InvalidateTaskVerifications(ctx, iterationID, taskID, reason, actor)
}

func (m *Manager) GetRun(ctx context.Context, iterationID, taskID string, verificationNo int) (store.VerificationRun, error) {
	return m.store.GetVerificationRun(ctx, iterationID, taskID, verificationNo)
}

func (m *Manager) GetRunByTopicID(ctx context.Context, topicID string) (store.VerificationRun, error) {
	return m.store.GetVerificationRunByTopicID(ctx, topicID)
}

func (m *Manager) ListRuns(ctx context.Context, iterationID, taskID string) ([]store.VerificationRun, error) {
	return m.store.ListVerificationRuns(ctx, iterationID, taskID)
}

// HandleTopicEvent correlates gateway.topics lifecycle events with active verification sessions.
func (m *Manager) HandleTopicEvent(ctx context.Context, ev gatewayplugin.PluginEvent) error {
	defer m.flushCompleted(ctx)

	if ev.Source != "" && ev.Source != gatewayplugin.EventSourceGatewayTopics {
		return nil
	}

	switch ev.Type {
	case gatewayplugin.EventTopicTurnEnded:
		turn, ok := topicsclient.EndedTurn(ev)
		if !ok {
			return fmt.Errorf("decode %s: no turn in it", ev.Type)
		}
		unlock, err := m.lockTopic(ctx, turn.TopicID)
		if err != nil {
			return err
		}
		defer unlock()
		return m.handleTurnEndedLocked(ctx, turn.TopicID, turn)

	case gatewayplugin.EventTopicControlChanged:
		change, err := topicsclient.ChangedControl(ev)
		if err != nil {
			return err
		}
		unlock, err := m.lockTopic(ctx, change.TopicID)
		if err != nil {
			return err
		}
		defer unlock()
		return m.handleControlChangedLocked(ctx, change)

	case gatewayplugin.EventTopicClosed:
		var payload struct {
			TopicID string `json:"topicId"`
		}
		_ = json.Unmarshal(ev.Data, &payload)
		topicID := payload.TopicID
		if topicID == "" {
			topicID = ev.Object
		}
		unlock, err := m.lockTopic(ctx, topicID)
		if err != nil {
			return err
		}
		defer unlock()
		return m.handleTopicClosedLocked(ctx, topicID)

	default:
		return nil
	}
}

// Reconcile inspects active verification runs against the live gateway. A session that never came to be is opened; one
// that is there is never opened a second time.
func (m *Manager) Reconcile(ctx context.Context) (ReconcileReport, error) {
	defer m.flushCompleted(ctx)

	var report ReconcileReport
	if m.topics == nil {
		return report, nil
	}
	active, err := m.store.ListActiveVerificationRuns(ctx)
	if err != nil {
		return report, err
	}
	for _, run := range active {
		m.reconcileOne(ctx, run, &report)
	}
	return report, nil
}

// ReconcileIteration does the same for one iteration while the plugin runs. A session that is only just being opened is
// left to whoever opens it.
func (m *Manager) ReconcileIteration(ctx context.Context, iterationID string) error {
	defer m.flushCompleted(ctx)
	if m.topics == nil {
		return nil
	}
	active, err := m.store.ListActiveVerificationRuns(ctx)
	if err != nil {
		return err
	}
	var report ReconcileReport
	for _, run := range active {
		if run.IterationID == iterationID && (run.TopicID != "" || session.Stuck(run.CreatedAt, m.store.NowMs())) {
			m.reconcileOne(ctx, run, &report)
		}
	}
	if report.Errors > 0 {
		return fmt.Errorf("verification: %d session(s) of %s could not be read", report.Errors, iterationID)
	}
	return nil
}

func (m *Manager) reconcileOne(ctx context.Context, run store.VerificationRun, report *ReconcileReport) {
	unlock, ok := m.locks.TryLock(run.IterationID + "/" + run.TaskID)
	if !ok {
		return // somebody is at it; the next sweep looks again
	}
	defer unlock()
	report.Checked++
	// It may have been opened, or have ended, while this waited for the lock.
	if cur, err := m.store.GetVerificationRun(ctx, run.IterationID, run.TaskID, run.VerificationNo); err != nil {
		report.Errors++
		return
	} else if run = cur; run.Outcome.IsTerminal() {
		return
	}
	it, err := m.store.GetIteration(ctx, run.IterationID)
	if err != nil {
		report.Errors++
		return
	}
	running := it.Status == domain.IterationRunning
	if run.TopicID == "" {
		if !running {
			report.PausedOrTakenOver++
			return
		}
		opened, err := m.sessions.Settle(ctx, run.TopicKey)
		switch {
		case errors.Is(err, session.ErrUnsure), errors.Is(err, session.ErrNotAuthorized):
			report.StillRunning++
			return
		case errors.Is(err, domain.ErrNotFound):
			// The plugin went away before it had written down what to open it with, so the gateway was never asked and no
			// reviewer has failed. Put aside, it is begun again (reconcile.SettleTask).
			if _, _, err := m.store.InvalidateVerificationRun(ctx, run.IterationID, run.TaskID, run.VerificationNo, "never_opened", "system:reconcile"); err != nil {
				report.Errors++
				return
			}
			report.Finished++
			return
		case err != nil:
			if m.failOpening(ctx, run, err, "system:reconcile") != nil {
				report.Errors++
				return
			}
			report.Finished++
			return
		}
		if run, err = m.bindOpened(ctx, run, opened, "system:reconcile"); err != nil {
			report.Errors++
			return
		}
		report.Reattached++
	}

	got, err := m.topics.GetTopic(ctx, gatewayplugin.GetTopicParams{TopicID: run.TopicID})
	if topicsclient.IsNoSuchTopic(err) {
		if m.failOpening(ctx, run, errors.New("the verification session is gone from the gateway"), "system:reconcile") == nil {
			report.Finished++
			return
		}
	}
	if err != nil {
		report.Errors++
		return
	}
	if got.Topic.Broken != "" && running {
		if err := m.mendLocked(ctx, run); err != nil {
			report.Errors++
			return
		}
		report.Reminded++
		return
	}
	ctrl := topicsclient.ControlOf(got.Topic)
	if string(ctrl) != run.ControlStatus {
		change := topicsclient.ControlChange{TopicID: run.TopicID, Status: ctrl, Actor: "system:reconcile"}
		if ctrl == gatewayplugin.TopicControlStatusTerminated {
			change.Reason = "terminated"
		}
		if err := m.handleControlChangedLocked(ctx, change); err != nil {
			report.Errors++
			return
		}
		heardBefore := run.LastTurnID
		if run, err = m.store.GetVerificationRun(ctx, run.IterationID, run.TaskID, run.VerificationNo); err != nil {
			report.Errors++
			return
		}
		if run.LastTurnID != heardBefore {
			report.Reminded++
			return // given back, and has its brief: what the gateway said above is of before that
		}
	}
	switch ctrl {
	case gatewayplugin.TopicControlStatusTerminated:
		report.Finished++
		return
	case gatewayplugin.TopicControlStatusPaused, gatewayplugin.TopicControlStatusTakenOver:
		report.PausedOrTakenOver++
		return
	}
	if got.Topic.Busy || (got.LatestTurn != nil && got.LatestTurn.Status == gatewayplugin.TopicTurnStatusRunning) {
		report.StillRunning++
		return
	}
	if !running {
		report.PausedOrTakenOver++
		return
	}
	// The gateway keeps turns in memory: after it was restarted it knows none, or only the last reply in its history.
	turn := got.LatestTurn
	if turn == nil || run.LastTurnID == "" || strings.HasPrefix(turn.TurnID, "history-") || m.sessions.Owed(ctx, run.TopicKey) {
		if err := m.redeliverLocked(ctx, run); err != nil {
			report.Errors++
			return
		}
		report.Reminded++
		return
	}
	if turn != nil {
		switch turn.Status {
		case gatewayplugin.TopicTurnStatusDone:
			prevRem := run.ReminderCount
			if err := m.handleMissingVerdictLocked(ctx, run, turn.TurnID); err == nil {
				updated, _ := m.store.GetVerificationRun(ctx, run.IterationID, run.TaskID, run.VerificationNo)
				if updated.Outcome.IsTerminal() {
					report.Finished++
				} else if updated.ReminderCount > prevRem {
					report.Reminded++
				}
			}
			return
		case gatewayplugin.TopicTurnStatusFailed, gatewayplugin.TopicTurnStatusStopped:
			if err := m.handleTurnEndedLocked(ctx, run.TopicID, *turn); err == nil {
				report.Finished++
			}
			return
		}
	}
	report.StillRunning++
}

// GiveUp ends a run whose session is on record as at work while nothing has gone on in it for long.
func (m *Manager) GiveUp(ctx context.Context, run store.VerificationRun, why string) error {
	defer m.flushCompleted(ctx)
	unlock, err := m.lockTask(ctx, run.IterationID, run.TaskID)
	if err != nil {
		return err
	}
	defer unlock()
	failed, transitioned, err := m.store.FinishVerificationFailed(ctx, run.IterationID, run.TaskID, run.VerificationNo, "open_failed: "+why, "", "system:verification")
	if err == nil && transitioned {
		m.notifyCompleted(ctx, buildCompletedEvent(failed))
	}
	return err
}

const cutOffNote = "This session was stopped for a while (paused, taken over by a person, or cut off by a restart), or this never reached you. " +
	"Go on now. Below is the whole verification again. What you have already checked still counts; go on from there."

// mendLocked has a session whose topic the gateway cannot work in opened again, with its whole brief.
func (m *Manager) mendLocked(ctx context.Context, run store.VerificationRun) error {
	opened, err := m.sessions.Settle(ctx, run.TopicKey)
	switch {
	case errors.Is(err, session.ErrUnsure), errors.Is(err, session.ErrNotAuthorized):
		return nil
	case err != nil:
		return m.failOpening(ctx, run, err, "system:reconcile")
	}
	_, err = m.store.BindVerificationTopic(ctx, run.IterationID, run.TaskID, run.VerificationNo, opened.TopicID, opened.TurnID, "", "system:reconcile")
	return err
}

// redeliverLocked gives an idle session its whole brief again.
func (m *Manager) redeliverLocked(ctx context.Context, run store.VerificationRun) error {
	turnID, err := m.sessions.Redeliver(ctx, run.TopicKey, run.TopicID, cutOffNote)
	switch {
	case errors.Is(err, session.ErrUnsure), errors.Is(err, session.ErrNotAuthorized):
		return nil // looked at again by the next Reconcile
	case errors.Is(err, session.ErrTooOften), errors.Is(err, domain.ErrNotFound), errors.Is(err, topicsclient.ErrAgentRemoved):
		return m.failOpening(ctx, run, err, "system:reconcile")
	case err != nil:
		return fmt.Errorf("send the brief again: %w", err)
	}
	_, err = m.store.BindVerificationTopic(ctx, run.IterationID, run.TaskID, run.VerificationNo, run.TopicID, turnID, "", "system:reconcile")
	return err
}

func (m *Manager) handleTurnEndedLocked(ctx context.Context, topicID string, turn gatewayplugin.TopicTurnRecord) error {
	run, err := m.store.GetVerificationRunByTopicID(ctx, topicID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return nil
		}
		return err
	}
	if run.Outcome.IsTerminal() || run.VerdictID != "" {
		m.closeTopicBestEffort(ctx, run, turn.TurnID)
		return nil
	}
	if run.Outcome == store.VerificationTakenOver || run.Outcome == store.VerificationPaused {
		return nil
	}
	if m.sessions.Owed(ctx, run.TopicKey) {
		return m.goOnLocked(ctx, run) // it was a pause or a takeover that ended this turn
	}
	if m.topics == nil {
		return ErrTopicsUnavailable
	}
	now, ok, err := topicsclient.Ended(ctx, m.topics, topicID, turn.TurnID)
	if err != nil {
		return err
	}
	if turn = now; !ok {
		return nil
	}

	switch turn.Status {
	case gatewayplugin.TopicTurnStatusDone:
		return m.handleMissingVerdictLocked(ctx, run, turn.TurnID)
	case gatewayplugin.TopicTurnStatusFailed:
		if topicsclient.CutOff(turn) {
			return m.redeliverLocked(ctx, run)
		}
		reason := strings.TrimSpace(turn.Error)
		if reason == "" {
			reason = strings.TrimSpace(turn.FailureReason)
		}
		if reason == "" {
			reason = "turn_failed"
		}
		if err := m.store.SetVerificationTurnFailure(ctx, run.IterationID, run.TaskID, run.VerificationNo, strings.TrimSpace(turn.FailureReason)); err != nil {
			return err
		}
		failed, transitioned, err := m.store.FinishVerificationFailed(ctx, run.IterationID, run.TaskID, run.VerificationNo, reason, "", "gateway:topics")
		m.revokeBoundToolsBestEffort(ctx, run)
		m.closeTopicBestEffort(ctx, run, turn.TurnID)
		if err == nil && transitioned {
			ev := buildCompletedEvent(failed)
			ev.TurnFailureReason = strings.TrimSpace(turn.FailureReason)
			m.notifyCompleted(ctx, ev)
		}
		return err
	case gatewayplugin.TopicTurnStatusStopped:
		// Stopped by the pause of the whole iteration, which may be heard of before the pause is on record here.
		if it, err := m.store.GetIteration(ctx, run.IterationID); err != nil || it.Status == domain.IterationPausedImmediate {
			return err
		}
		if paused, err := m.store.StoppedByPause(ctx, run.IterationID, run.TopicID, turn.StartedAt, turn.EndedAt); err != nil {
			return err
		} else if paused {
			return m.redeliverLocked(ctx, run)
		}
		if err := m.store.SetVerificationTurnFailure(ctx, run.IterationID, run.TaskID, run.VerificationNo, "stopped"); err != nil {
			return err
		}
		failed, transitioned, err := m.store.FinishVerificationFailed(ctx, run.IterationID, run.TaskID, run.VerificationNo, "turn_stopped", "", "gateway:topics")
		m.revokeBoundToolsBestEffort(ctx, run)
		m.closeTopicBestEffort(ctx, run, turn.TurnID)
		if err == nil && transitioned {
			ev := buildCompletedEvent(failed)
			ev.TurnFailureReason = "stopped"
			m.notifyCompleted(ctx, ev)
		}
		return err
	default:
		return nil
	}
}

func (m *Manager) handleMissingVerdictLocked(ctx context.Context, run store.VerificationRun, endedTurnID string) error {
	if endedTurnID != "" && run.LastRemindedTurnID == endedTurnID {
		return nil
	}
	if run.ReminderCount >= run.MaxReminders {
		failed, transitioned, err := m.store.FinishVerificationFailed(
			ctx,
			run.IterationID, run.TaskID, run.VerificationNo,
			"missing_verdict_exhausted",
			"",
			"system:verification",
		)
		m.revokeBoundToolsBestEffort(ctx, run)
		m.closeTopicBestEffort(ctx, run, endedTurnID)
		if err == nil && transitioned {
			m.notifyCompleted(ctx, buildCompletedEvent(failed))
		}
		return err
	}
	if m.topics == nil || run.TopicID == "" {
		return nil
	}

	nextCount := run.ReminderCount + 1
	nudge := fmt.Sprintf(
		"Your turn finished without submitting a structured verification verdict. Please call `%s` with `verdict` (`pass` or `reject`), `summary`, and verifiable `evidenceJson` (required for `pass`). (Reminder %d/%d)",
		ExposedSubmitVerificationToolName, nextCount, run.MaxReminders,
	)
	if brief := m.sessions.Brief(ctx, run.TopicKey); nextCount == run.MaxReminders && brief != "" {
		nudge += "\n\nThis is what you were asked to do:\n\n" + brief
	}
	if !m.sessions.Allowed(ctx, run.IterationID) {
		return nil // Reconcile finds the turn that ended once the permission is back
	}
	// The permission of now, which may not be the one the session was opened under.
	grant := m.store.ResolveIterationGrant(ctx, run.IterationID, "", run.ScopeID, run.Purpose)
	if grant.GrantID == "" {
		grant.GrantID, grant.ScopeID = run.GrantID, run.ScopeID
	}
	if grant.Purpose == "" {
		grant.Purpose = DefaultVerificationPurpose
	}
	sent, err := m.topics.SendTopicMessage(ctx, gatewayplugin.SendTopicMessageParams{
		OperationID: fmt.Sprintf("iter-verify-remind:%s:%s:v%d:r%d", run.IterationID, run.TaskID, run.VerificationNo, nextCount),
		TopicID:     run.TopicID,
		Text:        nudge,
		GrantID:     grant.GrantID,
		ScopeID:     grant.ScopeID,
		Purpose:     grant.Purpose,
	})
	if errors.Is(err, topicsclient.ErrAgentRemoved) {
		return m.failOpening(ctx, run, err, "system:verification")
	}
	if err != nil && !topicsclient.IsUnsure(err) && ctx.Err() == nil {
		// Under this operation id the gateway repeats its refusal for days. The brief has a new one each time.
		return m.redeliverLocked(ctx, run)
	}
	if err != nil {
		return err
	}
	if endedTurnID != "" && sent.TurnID == endedTurnID {
		// Sent before the plugin went away and could write it down: the turn that has ended is the answer to it.
		run, _, err = m.store.RecordVerificationReminder(ctx, run.IterationID, run.TaskID, run.VerificationNo, "", sent.TurnID, "system:verification")
		if err != nil || run.Outcome.IsTerminal() {
			return err
		}
		return m.handleMissingVerdictLocked(ctx, run, endedTurnID)
	}
	_, _, err = m.store.RecordVerificationReminder(ctx, run.IterationID, run.TaskID, run.VerificationNo, endedTurnID, sent.TurnID, "system:verification")
	return err
}

func (m *Manager) handleControlChangedLocked(ctx context.Context, change topicsclient.ControlChange) error {
	run, err := m.store.GetVerificationRunByTopicID(ctx, change.TopicID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return nil
		}
		return err
	}
	if run.Outcome.IsTerminal() {
		return nil
	}
	var next store.VerificationOutcome
	reason := ""
	switch change.Status {
	case gatewayplugin.TopicControlStatusPaused:
		next = store.VerificationPaused
	case gatewayplugin.TopicControlStatusTakenOver:
		next = store.VerificationTakenOver
	case gatewayplugin.TopicControlStatusActive:
		next = store.VerificationRunning
	case gatewayplugin.TopicControlStatusTerminated, "stopped":
		next = store.VerificationFailed
		if reason = change.Reason; reason == "" {
			reason = "terminated_by_human"
		}
	default:
		return nil
	}
	// Written down before the outcome: whatever comes between them, the session still goes on when it is given back.
	if !change.ByPlugin() && (next == store.VerificationPaused || next == store.VerificationTakenOver) {
		if err := m.sessions.Owe(ctx, run.TopicKey); err != nil {
			return err
		}
	}
	updated, err := m.store.UpdateVerificationControl(ctx, run.IterationID, run.TaskID, run.VerificationNo, string(change.Status), next, reason, change.Actor)
	if err != nil {
		return err
	}
	if updated.Outcome.IsTerminal() {
		m.revokeBoundToolsBestEffort(ctx, updated)
		m.notifyCompleted(ctx, buildCompletedEvent(updated))
		return nil
	}
	if change.Status == gatewayplugin.TopicControlStatusActive && !change.ByPlugin() {
		return m.goOnLocked(ctx, updated)
	}
	return nil
}

// goOnLocked has a reviewer's session that was paused or taken over, and is given back, hear its brief again. While the
// turn that was stopped is still winding down it does nothing: the end of that turn, or the next Reconcile, comes back.
func (m *Manager) goOnLocked(ctx context.Context, run store.VerificationRun) error {
	if m.topics == nil || run.Outcome.IsTerminal() || run.TopicID == "" || !m.sessions.Owed(ctx, run.TopicKey) {
		return nil
	}
	it, err := m.store.GetIteration(ctx, run.IterationID)
	if err != nil || it.Status != domain.IterationRunning && it.Status != domain.IterationPausedScheduling {
		return err
	}
	got, err := m.topics.GetTopic(ctx, gatewayplugin.GetTopicParams{TopicID: run.TopicID})
	if err != nil || !topicsclient.Idle(got) {
		return err
	}
	return m.redeliverLocked(ctx, run)
}

func (m *Manager) handleTopicClosedLocked(ctx context.Context, topicID string) error {
	run, err := m.store.GetVerificationRunByTopicID(ctx, topicID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return nil
		}
		return err
	}
	if run.Outcome.IsTerminal() || m.topics == nil {
		return nil
	}
	// Nobody but this plugin closes a topic. What has become of the run is told by its own turn, if that has ended.
	turn, ok, err := topicsclient.Ended(ctx, m.topics, topicID, "")
	if err != nil || !ok {
		return err
	}
	return m.handleTurnEndedLocked(ctx, topicID, turn)
}

func (m *Manager) checkRunFreshnessLocked(ctx context.Context, run store.VerificationRun, liveCheck bool) (stale bool, reason string, curHash string, err error) {
	task, err := m.store.GetTask(ctx, run.IterationID, run.TaskID)
	if errors.Is(err, domain.ErrNotFound) {
		return true, "task_not_found", "", nil
	}
	if err != nil {
		return false, "", "", err
	}
	if run.AttemptNo > 0 && task.CurrentAttempt > run.AttemptNo {
		return true, fmt.Sprintf("task moved to newer attempt #%d (verified attempt #%d)", task.CurrentAttempt, run.AttemptNo), "", nil
	}

	curArtifacts, err := m.listAttemptArtifacts(ctx, run.IterationID, run.TaskID, run.AttemptNo)
	if err != nil {
		return false, "", "", err
	}
	_, _, curHash = BuildArtifactSnapshot(curArtifacts)
	if curHash != run.ArtifactManifestHash {
		return true, fmt.Sprintf("artifact manifest changed (verified=%s current=%s)", shortHash(run.ArtifactManifestHash), shortHash(curHash)), curHash, nil
	}

	if liveCheck && m.artifacts != nil {
		snapshot := decodeArtifactSnapshot(run.ArtifactSnapshotJSON)
		for _, entry := range snapshot {
			vr, err := m.artifacts.Verify(ctx, artifacts.VerifyInput{
				IterationID: run.IterationID,
				RefID:       entry.RefID,
			})
			if err != nil {
				// Nobody could look: that says nothing about the artifact.
				return false, "", curHash, fmt.Errorf("check artifact %s: %w", entry.RefID, err)
			}
			if vr.NeedsRepair || vr.Artifact.Digest != entry.Digest {
				return true, fmt.Sprintf("artifact %s changed (%s: %s)", entry.RefID, vr.Status, vr.Reason), curHash, nil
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

func (m *Manager) selectReviewer(ctx context.Context, req StartVerificationRequest) (domain.RoleCandidate, error) {
	var approvedSet map[string]struct{}
	if len(req.ApprovedAgents) > 0 {
		approvedSet = make(map[string]struct{}, len(req.ApprovedAgents))
		for _, id := range req.ApprovedAgents {
			if trimmed := strings.TrimSpace(id); trimmed != "" {
				approvedSet[trimmed] = struct{}{}
			}
		}
	}

	allRoles, err := m.store.ListRoleCandidates(ctx, req.IterationID)
	if err != nil {
		return domain.RoleCandidate{}, err
	}
	var reviewers []domain.RoleCandidate
	for _, c := range allRoles {
		if c.Role == domain.RoleReviewer {
			reviewers = append(reviewers, c)
		}
	}

	if agentID := strings.TrimSpace(req.AgentID); agentID != "" {
		if approvedSet != nil {
			if _, ok := approvedSet[agentID]; !ok {
				return domain.RoleCandidate{}, fmt.Errorf("%w: reviewer %q is outside approved agents", roles.ErrUnapprovedAgent, agentID)
			}
		}
		chosen := domain.RoleCandidate{
			Role:     domain.RoleReviewer,
			AgentID:  agentID,
			Model:    strings.TrimSpace(req.Model),
			Thinking: strings.TrimSpace(req.Thinking),
		}
		for _, c := range reviewers {
			if c.AgentID == agentID {
				if chosen.Model == "" {
					chosen.Model = c.Model
				}
				if chosen.Thinking == "" {
					chosen.Thinking = c.Thinking
				}
				break
			}
		}
		return chosen, nil
	}

	var states map[string]roles.AgentAvailability
	if m.available != nil {
		if states, err = m.available(ctx, req.IterationID); err != nil {
			return domain.RoleCandidate{}, err
		}
		states = roles.For(req.IterationID+"/"+req.TaskID, states)
	}
	sel, err := roles.SelectOrTry(reviewers, states, approvedSet)
	for err == nil && states[sel.Candidate.AgentID].Trial && m.trial != nil {
		ok, tErr := m.trial(ctx, sel.Candidate.AgentID, req.IterationID, req.TaskID)
		if tErr != nil {
			return domain.RoleCandidate{}, tErr
		}
		if ok {
			break
		}
		states[sel.Candidate.AgentID] = roles.AgentAvailability{Status: roles.AgentUnavailable, Reason: "on_trial"}
		sel, err = roles.SelectOrTry(reviewers, states, approvedSet)
	}
	if err != nil && !slices.ContainsFunc(reviewers, func(c domain.RoleCandidate) bool {
		_, ok := approvedSet[c.AgentID]
		return ok || approvedSet == nil
	}) {
		return domain.RoleCandidate{}, ErrNoReviewer
	}
	if err != nil {
		return domain.RoleCandidate{}, fmt.Errorf("%w: %v", ErrNoReviewerAvailable, err)
	}
	return sel.Candidate, nil
}

func (m *Manager) revokeBoundToolsBestEffort(ctx context.Context, run store.VerificationRun) {
	if m.topics == nil || run.TopicID == "" {
		return
	}
	_, _ = m.topics.SetTopicTools(ctx, gatewayplugin.SetTopicToolsParams{
		OperationID: fmt.Sprintf("iter-verify-revoke:%s:%s:v%d", run.IterationID, run.TaskID, run.VerificationNo),
		TopicID:     run.TopicID,
		Tools:       []string{},
	})
}

func (m *Manager) closeTopicBestEffort(ctx context.Context, run store.VerificationRun, endedTurnID string) {
	if m.topics == nil || run.Outcome == store.VerificationTakenOver || run.ControlStatus == string(gatewayplugin.TopicControlStatusTakenOver) {
		return
	}
	topicsclient.CloseEnded(ctx, m.topics, run.TopicID, endedTurnID, fmt.Sprintf("iter-verify-close:%s:%s:v%d", run.IterationID, run.TaskID, run.VerificationNo))
}

func (m *Manager) notifyCompleted(_ context.Context, ev VerificationCompletedEvent) {
	if m.onCompleted == nil {
		return
	}
	m.pendingMu.Lock()
	m.pending = append(m.pending, ev)
	m.pendingMu.Unlock()
}

// flushCompleted tells what completed once the task's lock is gone.
func (m *Manager) flushCompleted(ctx context.Context) {
	m.pendingMu.Lock()
	events := m.pending
	m.pending = nil
	m.pendingMu.Unlock()
	for _, ev := range events {
		m.onCompleted(ctx, ev)
	}
}

type parsedVerdictParams struct {
	Verdict            string
	Summary            string
	Evidence           []EvidenceItem
	Findings           []string
	RequestHumanAccept bool
	HumanAcceptReason  string
	VerdictID          string
}

func parseSubmitVerdictParams(raw json.RawMessage) (parsedVerdictParams, error) {
	var wire struct {
		Verdict            string          `json:"verdict"`
		Summary            string          `json:"summary"`
		EvidenceJSON       string          `json:"evidenceJson"`
		Evidence           []EvidenceItem  `json:"evidence"`
		FindingsJSON       string          `json:"findingsJson"`
		Findings           json.RawMessage `json:"findings"`
		RequestHumanAccept bool            `json:"requestHumanAccept"`
		HumanAcceptReason  string          `json:"humanAcceptReason"`
		VerdictID          string          `json:"verdictId"`
	}
	if err := json.Unmarshal(raw, &wire); err != nil {
		return parsedVerdictParams{}, fmt.Errorf("%w: invalid verdict JSON: %v", ErrInvalidInput, err)
	}
	verdict := strings.ToLower(strings.TrimSpace(wire.Verdict))
	if verdict != "pass" && verdict != "reject" {
		return parsedVerdictParams{}, fmt.Errorf("%w: verdict must be 'pass' or 'reject'", ErrInvalidInput)
	}
	summary := strings.TrimSpace(wire.Summary)
	if summary == "" {
		return parsedVerdictParams{}, fmt.Errorf("%w: summary is required", ErrInvalidInput)
	}

	evidence := wire.Evidence
	if strings.TrimSpace(wire.EvidenceJSON) != "" {
		var fromStr []EvidenceItem
		if err := json.Unmarshal([]byte(wire.EvidenceJSON), &fromStr); err != nil {
			return parsedVerdictParams{}, fmt.Errorf("%w: invalid evidenceJson: %v", ErrInvalidEvidence, err)
		}
		evidence = append(evidence, fromStr...)
	}

	var findings []string
	if strings.TrimSpace(wire.FindingsJSON) != "" {
		var fromStr []string
		if err := json.Unmarshal([]byte(wire.FindingsJSON), &fromStr); err != nil {
			return parsedVerdictParams{}, fmt.Errorf("%w: invalid findingsJson: %v", ErrInvalidInput, err)
		}
		findings = append(findings, fromStr...)
	}
	if len(wire.Findings) > 0 && string(wire.Findings) != "null" {
		var fromArr []string
		if err := json.Unmarshal(wire.Findings, &fromArr); err == nil {
			findings = append(findings, fromArr...)
		}
	}

	return parsedVerdictParams{
		Verdict:            verdict,
		Summary:            summary,
		Evidence:           evidence,
		Findings:           findings,
		RequestHumanAccept: wire.RequestHumanAccept,
		HumanAcceptReason:  wire.HumanAcceptReason,
		VerdictID:          wire.VerdictID,
	}, nil
}

func buildCompletedEvent(run store.VerificationRun) VerificationCompletedEvent {
	snap := decodeArtifactSnapshot(run.ArtifactSnapshotJSON)
	refs := make([]string, 0, len(snap))
	for _, s := range snap {
		refs = append(refs, s.RefID)
	}
	return VerificationCompletedEvent{
		IterationID:          run.IterationID,
		TaskID:               run.TaskID,
		AttemptNo:            run.AttemptNo,
		VerificationNo:       run.VerificationNo,
		PolicyMode:           run.PolicyMode,
		DecisionSource:       run.DecisionSource,
		Outcome:              run.Outcome,
		OutcomeReason:        run.OutcomeReason,
		TopicID:              run.TopicID,
		AgentID:              run.AgentID,
		VerdictID:            run.VerdictID,
		Summary:              run.VerdictSummary,
		Evidence:             decodeEvidenceItems(run.EvidenceJSON),
		Findings:             decodeStringSlice(run.FindingsJSON),
		RequestHumanAccept:   run.RequestHumanAccept,
		HumanAcceptReason:    run.HumanAcceptReason,
		ArtifactManifestHash: run.ArtifactManifestHash,
		ArtifactRefs:         refs,
	}
}

func verdictFingerprint(verdict, summary, evJSON, findJSON string) string {
	h := sha256.New()
	_, _ = fmt.Fprintf(h, "%s|%s|%s|%s", verdict, summary, evJSON, findJSON)
	return hex.EncodeToString(h.Sum(nil))
}

func shortHash(h string) string {
	if len(h) > 12 {
		return h[:12]
	}
	return h
}
