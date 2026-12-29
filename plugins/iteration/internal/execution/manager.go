package execution

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"path/filepath"
	"strings"
	"sync"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/artifacts"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/handoff"
	"github.com/noir017/fleetherd/plugins/iteration/internal/itermemory"
	"github.com/noir017/fleetherd/plugins/iteration/internal/keylock"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/topicsclient"
	"github.com/noir017/fleetherd/plugins/iteration/internal/worktree"
)

// Dependencies wires optional and required collaborators into Manager.
type Dependencies struct {
	Store      *store.Store
	Topics     topicsclient.Client
	Handoff    *handoff.Manager
	Memory     *itermemory.Manager
	Artifacts  *artifacts.Manager
	Worktree   *worktree.Manager
	Workspace  WorkspacePreparer
	OnFinished func(ctx context.Context, ev AttemptFinishedEvent)
}

// Manager coordinates isolated work sessions, prompt assembly, bound result receipts,
// bounded missing-receipt reminders, human control transitions, and restart recovery (I08).
type Manager struct {
	store      *store.Store
	topics     topicsclient.Client
	handoff    *handoff.Manager
	memory     *itermemory.Manager
	artifacts  *artifacts.Manager
	worktree   *worktree.Manager
	workspace  WorkspacePreparer
	onFinished func(ctx context.Context, ev AttemptFinishedEvent)

	// locks serializes what happens to one task: its receipts, its topic's events, reconciling it.
	locks keylock.Locks

	pendingMu sync.Mutex
	pending   []AttemptFinishedEvent
}

func (m *Manager) lockTask(iterationID, taskID string) func() {
	return m.locks.Lock(iterationID + "/" + taskID)
}

// lockTopic locks the task the topic works for. A topic that belongs to no attempt needs no lock.
func (m *Manager) lockTopic(ctx context.Context, topicID string) func() {
	sess, err := m.store.GetAttemptSessionByTopicID(ctx, strings.TrimSpace(topicID))
	if err != nil {
		return func() {}
	}
	return m.lockTask(sess.IterationID, sess.TaskID)
}

func NewManager(deps Dependencies) *Manager {
	return &Manager{
		store:      deps.Store,
		topics:     deps.Topics,
		handoff:    deps.Handoff,
		memory:     deps.Memory,
		artifacts:  deps.Artifacts,
		worktree:   deps.Worktree,
		workspace:  deps.Workspace,
		onFinished: deps.OnFinished,
	}
}

// TopicKeyForAttempt returns the deterministic unique managed-topic key for one task attempt.
func TopicKeyForAttempt(iterationID, taskID string, attemptNo int) string {
	return fmt.Sprintf("iter:%s:task:%s:a%d", iterationID, taskID, attemptNo)
}

// StartAttempt opens an isolated work session for one task attempt and dispatches its assembled brief.
func (m *Manager) StartAttempt(ctx context.Context, req StartAttemptRequest) (*StartAttemptResult, error) {
	if m.topics == nil {
		return nil, ErrTopicsUnavailable
	}
	if strings.TrimSpace(req.IterationID) == "" || strings.TrimSpace(req.TaskID) == "" || strings.TrimSpace(req.AgentID) == "" {
		return nil, fmt.Errorf("%w: iterationId, taskId, and agentId are required", ErrInvalidInput)
	}
	// Held while the session opens: until it is bound, neither a reconcile nor its own agent can make sense of it.
	defer m.lockTask(req.IterationID, req.TaskID)()
	it, err := m.store.GetIteration(ctx, req.IterationID)
	if err != nil {
		return nil, err
	}
	task, err := m.store.GetTask(ctx, req.IterationID, req.TaskID)
	if err != nil {
		return nil, err
	}

	host := strings.TrimSpace(req.Host)
	if host == "" {
		host = "local"
	}
	purpose := strings.TrimSpace(req.Purpose)
	if purpose == "" {
		purpose = "work"
	}
	grant := m.store.ResolveIterationGrant(ctx, req.IterationID, req.GrantID, req.ScopeID, purpose)
	req.GrantID = grant.GrantID
	req.ScopeID = grant.ScopeID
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
	if req.MaxReminders != nil {
		if *req.MaxReminders < 0 {
			return nil, fmt.Errorf("%w: maxReminders must be non-negative", ErrInvalidInput)
		}
		maxReminders = *req.MaxReminders
	}
	actor := strings.TrimSpace(req.Actor)
	if actor == "" {
		actor = "plugin:iteration"
	}

	attempt, replayed, err := m.store.CreateAttempt(ctx, domain.TaskAttempt{
		IterationID: req.IterationID,
		TaskID:      req.TaskID,
		Role:        domain.RoleWorker,
		AgentID:     strings.TrimSpace(req.AgentID),
		Model:       strings.TrimSpace(req.Model),
		Thinking:    strings.TrimSpace(req.Thinking),
		Status:      domain.AttemptStarting,
		OperationID: strings.TrimSpace(req.OperationID),
	}, fmt.Sprintf("evt-att:%s:%s:%s", req.IterationID, req.TaskID, strings.TrimSpace(req.OperationID)), actor)
	if err != nil {
		return nil, err
	}

	if replayed {
		if existing, getErr := m.store.GetAttemptSession(ctx, req.IterationID, req.TaskID, attempt.AttemptNo); getErr == nil {
			return &StartAttemptResult{
				Session:         existing,
				Replayed:        true,
				PromptTruncated: existing.PromptTruncated,
				PromptRunes:     existing.PromptRunes,
				WorktreePath:    existing.WorktreeRelPath,
			}, nil
		}
	}

	cwd := strings.TrimSpace(req.Cwd)
	worktreeRel := ""
	workspaceNotice := ""
	if m.workspace != nil {
		prep, prepErr := m.workspace.PrepareAttemptWorkspace(ctx, PrepareWorkspaceInput{
			IterationID: req.IterationID,
			TaskID:      req.TaskID,
			AttemptNo:   attempt.AttemptNo,
			Host:        host,
			Cwd:         cwd,
			RepoRoot:    strings.TrimSpace(req.RepoRoot),
			BaseRef:     strings.TrimSpace(req.BaseRef),
			UseWorktree: req.UseWorktree,
			GrantID:     strings.TrimSpace(req.GrantID),
			Actor:       actor,
		})
		if prepErr != nil {
			return nil, fmt.Errorf("prepare workspace: %w", prepErr)
		}
		if prep != nil {
			if strings.TrimSpace(prep.Cwd) != "" {
				cwd = strings.TrimSpace(prep.Cwd)
			}
			worktreeRel = prep.WorktreeRel
			workspaceNotice = prep.PromptNotice
		}
	} else if req.UseWorktree {
		if m.worktree == nil {
			return nil, fmt.Errorf("%w: worktree manager is unavailable", ErrInvalidInput)
		}
		repoRoot := strings.TrimSpace(req.RepoRoot)
		if repoRoot == "" {
			repoRoot = cwd
		}
		wt, wtErr := m.worktree.Create(ctx, worktree.CreateInput{
			IterationID: req.IterationID,
			TaskID:      req.TaskID,
			AttemptNo:   attempt.AttemptNo,
			Host:        host,
			RepoRoot:    repoRoot,
			BaseRef:     strings.TrimSpace(req.BaseRef),
		})
		if wtErr != nil {
			return nil, fmt.Errorf("create worktree: %w", wtErr)
		}
		worktreeRel = wt.WorktreeRel
		if strings.TrimSpace(wt.WorktreeAbs) != "" {
			cwd = wt.WorktreeAbs
		} else if host == "local" {
			cwd = filepath.Join(repoRoot, filepath.FromSlash(wt.WorktreeRel))
		} else {
			cwd = path.Join(repoRoot, wt.WorktreeRel)
		}
	}

	prereqBlock := ""
	if m.handoff != nil {
		inputs, inErr := m.handoff.GetTaskInputs(ctx, handoff.GetTaskInputsRequest{
			IterationID:   req.IterationID,
			TaskID:        req.TaskID,
			BindAttemptNo: attempt.AttemptNo,
		})
		if inErr != nil {
			return nil, fmt.Errorf("load prerequisite inputs: %w", inErr)
		}
		prereqBlock = handoff.FormatPromptInputs(inputs)
	}

	memoryBlock := ""
	if m.memory != nil {
		memRes, memErr := m.memory.SelectForWorker(ctx, itermemory.WorkerContextRequest{
			IterationID: req.IterationID,
			TaskID:      req.TaskID,
		})
		if memErr != nil {
			return nil, fmt.Errorf("load worker memory: %w", memErr)
		}
		if memRes != nil {
			memoryBlock = memRes.Formatted
		}
	}

	brief := BuildTaskBrief(BriefInput{
		IterationID:        it.ID,
		IterationTitle:     it.Title,
		IterationDirection: it.Direction,
		TaskID:             task.ID,
		TaskTitle:          task.Title,
		TaskDescription:    task.Description,
		RawRequest:         task.RawRequest,
		AcceptanceCriteria: task.AcceptanceCriteria,
		AttemptNo:          attempt.AttemptNo,
		WorkDir:            cwd,
		WorkspaceNotice:    workspaceNotice,
		PrereqBlock:        prereqBlock,
		MemoryBlock:        memoryBlock,
		ExtraBrief:         req.ExtraBrief,
		ResultToolName:     ExposedSubmitResultToolName,
		MaxRunes:           req.MaxPromptRunes,
	})

	topicKey := TopicKeyForAttempt(req.IterationID, req.TaskID, attempt.AttemptNo)
	openOpID := fmt.Sprintf("iter-open:%s:%s:a%d", req.IterationID, req.TaskID, attempt.AttemptNo)

	// Write-ahead intent so a crash between topics.open and BindAttemptSessionTopic recovers cleanly without re-opening.
	sess, existed, err := m.store.CreateAttemptSession(ctx, store.AttemptSession{
		IterationID:     req.IterationID,
		TaskID:          req.TaskID,
		AttemptNo:       attempt.AttemptNo,
		TopicKey:        topicKey,
		AgentID:         attempt.AgentID,
		Model:           attempt.Model,
		Thinking:        attempt.Thinking,
		Host:            host,
		Cwd:             cwd,
		WorktreeRelPath: worktreeRel,
		GrantID:         strings.TrimSpace(req.GrantID),
		ScopeID:         strings.TrimSpace(req.ScopeID),
		Purpose:         purpose,
		ParentTopicID:   strings.TrimSpace(req.ParentTopicID),
		OpenOperationID: openOpID,
		State:           store.SessionStateOpening,
		ControlStatus:   string(gatewayplugin.TopicControlStatusActive),
		MaxReminders:    maxReminders,
		PromptTruncated: brief.Truncated,
		PromptRunes:     brief.Runes,
	})
	if err != nil {
		return nil, err
	}
	if existed && sess.TopicID != "" {
		return &StartAttemptResult{
			Session:         sess,
			Replayed:        true,
			PromptTruncated: sess.PromptTruncated,
			PromptRunes:     sess.PromptRunes,
			WorktreePath:    sess.WorktreeRelPath,
		}, nil
	}

	if reuseID := strings.TrimSpace(req.ReuseTopicID); reuseID != "" {
		if reused, ok := m.tryReuseWorkerTopic(ctx, reuseID, req, attempt, brief, purpose, actor); ok {
			return &StartAttemptResult{
				Session:         reused,
				Replayed:        false,
				ReusedSession:   true,
				PromptTruncated: brief.Truncated,
				PromptRunes:     brief.Runes,
				WorktreePath:    worktreeRel,
			}, nil
		}
	}

	title := fmt.Sprintf("[%s] %s (#%d)", task.ID, task.Title, attempt.AttemptNo)
	opened, openErr := m.topics.OpenWorkSession(ctx, gatewayplugin.OpenWorkSessionParams{
		OperationID:   openOpID,
		Key:           topicKey,
		AgentID:       attempt.AgentID,
		ParentTopicID: strings.TrimSpace(req.ParentTopicID),
		Platform:      strings.TrimSpace(req.Platform),
		Channel:       strings.TrimSpace(req.Channel),
		Title:         title,
		Cwd:           cwd,
		Model:         attempt.Model,
		Effort:        attempt.Thinking,
		Prompt:        brief.Text,
		GrantID:       strings.TrimSpace(req.GrantID),
		ScopeID:       strings.TrimSpace(req.ScopeID),
		Purpose:       purpose,
		Host:          host,
		Tools:         []string{SubmitResultToolName},
	})
	if openErr != nil {
		_, _, _ = m.store.FinishAttemptSession(
			ctx,
			req.IterationID, req.TaskID, attempt.AttemptNo,
			store.SessionStateFailed, domain.AttemptFailed,
			"open_failed", openErr.Error(),
			fmt.Sprintf("evt-open-fail:%s:%s:a%d", req.IterationID, req.TaskID, attempt.AttemptNo),
			actor,
		)
		return nil, fmt.Errorf("open work session: %w", openErr)
	}

	turnID := extractTurnID(opened.Turn)
	bound, bindErr := m.store.BindAttemptSessionTopic(
		ctx,
		req.IterationID, req.TaskID, attempt.AttemptNo,
		opened.Topic.TopicID, turnID,
		fmt.Sprintf("evt-open:%s:%s:a%d", req.IterationID, req.TaskID, attempt.AttemptNo),
		actor,
	)
	if bindErr != nil {
		return nil, bindErr
	}

	return &StartAttemptResult{
		Session:         bound,
		Replayed:        !opened.Created,
		PromptTruncated: brief.Truncated,
		PromptRunes:     brief.Runes,
		WorktreePath:    worktreeRel,
	}, nil
}

// HandleSubmitResult processes the bound `submit_result` session action using gateway-verified identity.
func (m *Manager) HandleSubmitResult(
	ctx context.Context,
	rawParams json.RawMessage,
	sessionCtx gatewayplugin.SessionActionContext,
) (*SubmitResultResponse, error) {
	defer m.flushFinished(ctx)
	topicID := strings.TrimSpace(sessionCtx.Conversation)
	defer m.lockTopic(ctx, topicID)()
	if topicID == "" {
		return nil, ErrSessionNotBound
	}
	sess, err := m.store.GetAttemptSessionByTopicID(ctx, topicID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return nil, ErrSessionNotBound
		}
		return nil, err
	}
	if strings.TrimSpace(sessionCtx.Agent) != sess.AgentID {
		return nil, fmt.Errorf("%w: got %q, expected %q", ErrAgentMismatch, sessionCtx.Agent, sess.AgentID)
	}

	parsed, err := parseSubmitParams(rawParams)
	if err != nil {
		return nil, err
	}

	// Idempotent replay: if a receipt was already recorded for this attempt with the same (or unspecified) receiptId, never duplicate artifacts or events.
	if sess.ReceiptID != "" && (strings.TrimSpace(parsed.ReceiptID) == "" || strings.TrimSpace(parsed.ReceiptID) == sess.ReceiptID) {
		return &SubmitResultResponse{
			Accepted:     true,
			Deduplicated: true,
			IterationID:  sess.IterationID,
			TaskID:       sess.TaskID,
			AttemptNo:    sess.AttemptNo,
			ReceiptID:    sess.ReceiptID,
			Status:       receiptStatusOf(sess.State),
			ArtifactRefs: decodeStringSlice(sess.ReceiptArtifactsJSON),
		}, nil
	}
	if sess.State == store.SessionStateTakenOver || sess.State == store.SessionStateStopped {
		return nil, fmt.Errorf("%w: state=%s", ErrSessionClosed, sess.State)
	}
	if sess.State.IsTerminal() {
		_, _ = m.store.RecordStaleWriteRejection(ctx, store.StaleWriteRejection{
			IterationID: sess.IterationID,
			TaskID:      sess.TaskID,
			Kind:        "stale_attempt_receipt",
			SourceRef:   fmt.Sprintf("attempt#%d:%s", sess.AttemptNo, topicID),
			Reason:      fmt.Sprintf("attempt session already terminal (state=%s)", sess.State),
			Actor:       "agent:" + sessionCtx.Agent,
		})
		m.revokeBoundToolsBestEffort(ctx, sess)
		return nil, fmt.Errorf("%w: state=%s", ErrSessionClosed, sess.State)
	}
	if latestNo, lErr := m.store.GetLatestAttemptNo(ctx, sess.IterationID, sess.TaskID); lErr == nil && latestNo > sess.AttemptNo {
		_, _ = m.store.RecordStaleWriteRejection(ctx, store.StaleWriteRejection{
			IterationID: sess.IterationID,
			TaskID:      sess.TaskID,
			Kind:        "superseded_attempt_receipt",
			SourceRef:   fmt.Sprintf("attempt#%d:%s", sess.AttemptNo, topicID),
			ExpectedRef: fmt.Sprintf("attempt#%d", latestNo),
			Reason:      fmt.Sprintf("attempt #%d superseded by attempt #%d", sess.AttemptNo, latestNo),
			Actor:       "agent:" + sessionCtx.Agent,
		})
		m.revokeBoundToolsBestEffort(ctx, sess)
		return nil, fmt.Errorf("%w: attempt #%d superseded by #%d", ErrSessionClosed, sess.AttemptNo, latestNo)
	}
	if it, itErr := m.store.GetIteration(ctx, sess.IterationID); itErr != nil || it.Status == domain.IterationTerminated || it.Status == domain.IterationCompleted {
		_, _ = m.store.RecordStaleWriteRejection(ctx, store.StaleWriteRejection{
			IterationID: sess.IterationID,
			TaskID:      sess.TaskID,
			Kind:        "terminal_iteration_receipt",
			SourceRef:   fmt.Sprintf("attempt#%d:%s", sess.AttemptNo, topicID),
			Reason:      "iteration is terminated or completed",
			Actor:       "agent:" + sessionCtx.Agent,
		})
		m.revokeBoundToolsBestEffort(ctx, sess)
		return nil, fmt.Errorf("%w: iteration ended", ErrSessionClosed)
	}
	if task, tErr := m.store.GetTask(ctx, sess.IterationID, sess.TaskID); tErr == nil &&
		(task.Status == domain.TaskAccepted || task.Status == domain.TaskCancelled) {
		_, _ = m.store.RecordStaleWriteRejection(ctx, store.StaleWriteRejection{
			IterationID: sess.IterationID,
			TaskID:      sess.TaskID,
			Kind:        "terminal_task_receipt",
			SourceRef:   fmt.Sprintf("attempt#%d:%s", sess.AttemptNo, topicID),
			Reason:      fmt.Sprintf("task already %s", task.Status),
			Actor:       "agent:" + sessionCtx.Agent,
		})
		m.revokeBoundToolsBestEffort(ctx, sess)
		return nil, fmt.Errorf("%w: task already %s", ErrSessionClosed, task.Status)
	}

	fp := receiptFingerprint(parsed.Status, parsed.Summary, parsed.Error, parsed.Artifacts)
	receiptKey := strings.TrimSpace(parsed.ReceiptID)
	if receiptKey == "" {
		receiptKey = "rcpt_" + fp[:24]
	}

	artifactRefs := make([]string, 0, len(parsed.Artifacts))
	if len(parsed.Artifacts) > 0 && m.artifacts != nil {
		for _, item := range parsed.Artifacts {
			reg, regErr := m.artifacts.Register(ctx, artifacts.RegisterInput{
				IterationID:   sess.IterationID,
				TaskID:        sess.TaskID,
				AttemptNo:     sess.AttemptNo,
				Kind:          item.Kind,
				Title:         item.Title,
				Host:          sess.Host,
				WorkspaceRoot: sess.Cwd,
				RelPath:       item.RelPath,
				CommitSHA:     item.CommitSHA,
				LinkURL:       item.LinkURL,
			})
			if regErr != nil {
				return nil, fmt.Errorf("%w: register artifact (%s): %v", ErrInvalidInput, item.Kind, regErr)
			}
			artifactRefs = append(artifactRefs, reg.RefID)
		}
	}
	refsJSON, _ := json.Marshal(artifactRefs)

	updated, deduplicated, err := m.store.RecordAttemptReceipt(ctx, store.RecordAttemptReceiptInput{
		IterationID:      sess.IterationID,
		TaskID:           sess.TaskID,
		AttemptNo:        sess.AttemptNo,
		ReceiptKey:       receiptKey,
		Fingerprint:      fp,
		TopicID:          topicID,
		AgentID:          sessionCtx.Agent,
		AgentSessionID:   strings.TrimSpace(sessionCtx.Session),
		TurnNo:           sessionCtx.Turn,
		Status:           parsed.Status,
		Summary:          parsed.Summary,
		ErrorMessage:     parsed.Error,
		ArtifactRefsJSON: string(refsJSON),
		Actor:            "agent:" + sessionCtx.Agent,
	})
	if err != nil {
		return nil, err
	}

	m.revokeBoundToolsBestEffort(ctx, updated)

	if !deduplicated {
		m.notifyFinished(ctx, AttemptFinishedEvent{
			IterationID:   updated.IterationID,
			TaskID:        updated.TaskID,
			AttemptNo:     updated.AttemptNo,
			TopicID:       updated.TopicID,
			AgentID:       updated.AgentID,
			State:         updated.State,
			OutcomeReason: updated.OutcomeReason,
			Summary:       updated.ReceiptSummary,
			ErrorMessage:  parsed.Error,
			ReceiptID:     updated.ReceiptID,
			ArtifactRefs:  decodeStringSlice(updated.ReceiptArtifactsJSON),
		})
	}

	return &SubmitResultResponse{
		Accepted:     true,
		Deduplicated: deduplicated,
		IterationID:  updated.IterationID,
		TaskID:       updated.TaskID,
		AttemptNo:    updated.AttemptNo,
		ReceiptID:    updated.ReceiptID,
		Status:       receiptStatusOf(updated.State),
		ArtifactRefs: decodeStringSlice(updated.ReceiptArtifactsJSON),
	}, nil
}

// HandleTopicEvent correlates gateway.topics lifecycle events with the matching task attempt.
func (m *Manager) HandleTopicEvent(ctx context.Context, ev gatewayplugin.PluginEvent) error {
	defer m.flushFinished(ctx)
	if ev.Source != "" && ev.Source != gatewayplugin.EventSourceGatewayTopics {
		return nil
	}

	switch ev.Type {
	case gatewayplugin.EventTopicTurnEnded:
		var turn gatewayplugin.TopicTurnRecord
		if err := json.Unmarshal(ev.Data, &turn); err != nil {
			return fmt.Errorf("decode %s: %w", ev.Type, err)
		}
		topicID := turn.TopicID
		if topicID == "" {
			topicID = ev.Object
		}
		defer m.lockTopic(ctx, topicID)()
		return m.handleTurnEndedLocked(ctx, topicID, turn)

	case gatewayplugin.EventTopicControlChanged:
		var payload struct {
			TopicID       string `json:"topicId"`
			Action        string `json:"action"`
			Actor         string `json:"actor"`
			ControlStatus string `json:"controlStatus"`
			Reason        string `json:"reason"`
		}
		if err := json.Unmarshal(ev.Data, &payload); err != nil {
			return fmt.Errorf("decode %s: %w", ev.Type, err)
		}
		topicID := payload.TopicID
		if topicID == "" {
			topicID = ev.Object
		}
		defer m.lockTopic(ctx, topicID)()
		return m.handleControlChangedLocked(ctx, topicID, payload.ControlStatus, payload.Actor, payload.Reason)

	case gatewayplugin.EventTopicClosed:
		var payload struct {
			TopicID string `json:"topicId"`
		}
		_ = json.Unmarshal(ev.Data, &payload)
		topicID := payload.TopicID
		if topicID == "" {
			topicID = ev.Object
		}
		defer m.lockTopic(ctx, topicID)()
		return m.handleTopicClosedLocked(ctx, topicID)

	default:
		return nil
	}
}

func (m *Manager) handleTurnEndedLocked(ctx context.Context, topicID string, turn gatewayplugin.TopicTurnRecord) error {
	sess, err := m.store.GetAttemptSessionByTopicID(ctx, topicID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return nil
		}
		return err
	}
	if sess.State.IsTerminal() || sess.ReceiptID != "" {
		return nil
	}
	if sess.State == store.SessionStateTakenOver || sess.State == store.SessionStatePaused {
		return nil
	}
	if prior, pErr := m.store.IsTurnFromPriorAttempt(ctx, topicID, sess.AttemptNo, turn.TurnID); pErr == nil && prior {
		_, _ = m.store.RecordStaleWriteRejection(ctx, store.StaleWriteRejection{
			IterationID: sess.IterationID,
			TaskID:      sess.TaskID,
			Kind:        "stale_turn_ended",
			SourceRef:   fmt.Sprintf("topic:%s:turn:%s", topicID, turn.TurnID),
			ExpectedRef: fmt.Sprintf("attempt#%d", sess.AttemptNo),
			Reason:      "late turn.ended from prior attempt on reused topic",
			Actor:       "gateway",
		})
		return nil
	}

	// If this attempt had a blocking permission outcome (denied/timeout/unavailable/interrupted),
	// finish cleanly without sending a missing-receipt reminder (never re-ask the same permission).
	if perm, hasBlocking, pErr := m.store.GetLatestBlockingPermissionForAttempt(
		ctx, sess.IterationID, sess.TaskID, sess.AttemptNo,
	); pErr == nil && hasBlocking {
		reason := "permission_" + string(perm.Status)
		msg := perm.RetryGuidance
		if msg == "" {
			msg = perm.Summary
		}
		updated, changed, fErr := m.store.FinishAttemptSession(
			ctx, sess.IterationID, sess.TaskID, sess.AttemptNo,
			store.SessionStateStopped, domain.AttemptCancelled,
			reason, msg,
			fmt.Sprintf("evt-turn-perm:%s:%s:a%d:%s", sess.IterationID, sess.TaskID, sess.AttemptNo, turn.TurnID),
			"gateway",
		)
		if fErr != nil {
			return fErr
		}
		m.revokeBoundToolsBestEffort(ctx, updated)
		if changed {
			m.notifyFinished(ctx, AttemptFinishedEvent{
				IterationID:   updated.IterationID,
				TaskID:        updated.TaskID,
				AttemptNo:     updated.AttemptNo,
				TopicID:       updated.TopicID,
				AgentID:       updated.AgentID,
				State:         updated.State,
				OutcomeReason: updated.OutcomeReason,
				ErrorMessage:  msg,
			})
		}
		return nil
	}

	switch turn.Status {
	case gatewayplugin.TopicTurnStatusDone:
		return m.handleMissingReceiptLocked(ctx, sess, turn.TurnID)

	case gatewayplugin.TopicTurnStatusFailed:
		errMsg := strings.TrimSpace(turn.Error)
		if errMsg == "" {
			errMsg = strings.TrimSpace(turn.FailureReason)
		}
		if errMsg == "" {
			errMsg = "work session turn failed"
		}
		// Written first: whoever decides what comes next reads it from the session, perhaps after a restart.
		if fErr := m.store.SetAttemptTurnFailure(ctx, sess.IterationID, sess.TaskID, sess.AttemptNo, strings.TrimSpace(turn.FailureReason)); fErr != nil {
			return fErr
		}
		updated, changed, fErr := m.store.FinishAttemptSession(
			ctx, sess.IterationID, sess.TaskID, sess.AttemptNo,
			store.SessionStateFailed, domain.AttemptFailed,
			"turn_failed", errMsg,
			fmt.Sprintf("evt-turn-fail:%s:%s:a%d:%s", sess.IterationID, sess.TaskID, sess.AttemptNo, turn.TurnID),
			"gateway",
		)
		if fErr != nil {
			return fErr
		}
		m.revokeBoundToolsBestEffort(ctx, updated)
		if changed {
			m.notifyFinished(ctx, AttemptFinishedEvent{
				IterationID:       updated.IterationID,
				TaskID:            updated.TaskID,
				AttemptNo:         updated.AttemptNo,
				TopicID:           updated.TopicID,
				AgentID:           updated.AgentID,
				State:             updated.State,
				OutcomeReason:     updated.OutcomeReason,
				TurnFailureReason: strings.TrimSpace(turn.FailureReason),
				ErrorMessage:      errMsg,
			})
		}
		return nil

	case gatewayplugin.TopicTurnStatusStopped:
		updated, changed, fErr := m.store.FinishAttemptSession(
			ctx, sess.IterationID, sess.TaskID, sess.AttemptNo,
			store.SessionStateStopped, domain.AttemptCancelled,
			"turn_stopped", "work session stopped",
			fmt.Sprintf("evt-turn-stop:%s:%s:a%d:%s", sess.IterationID, sess.TaskID, sess.AttemptNo, turn.TurnID),
			"human",
		)
		if fErr != nil {
			return fErr
		}
		m.revokeBoundToolsBestEffort(ctx, updated)
		if changed {
			m.notifyFinished(ctx, AttemptFinishedEvent{
				IterationID:   updated.IterationID,
				TaskID:        updated.TaskID,
				AttemptNo:     updated.AttemptNo,
				TopicID:       updated.TopicID,
				AgentID:       updated.AgentID,
				State:         updated.State,
				OutcomeReason: updated.OutcomeReason,
				ErrorMessage:  "work session stopped",
			})
		}
		return nil
	default:
		return nil
	}
}

func (m *Manager) handleMissingReceiptLocked(ctx context.Context, sess store.AttemptSession, endedTurnID string) error {
	if endedTurnID != "" && sess.LastRemindedTurnID == endedTurnID {
		return nil
	}
	if sess.ReminderCount >= sess.MaxReminders {
		errMsg := fmt.Sprintf("agent finished without calling %s after %d reminder(s)", ExposedSubmitResultToolName, sess.ReminderCount)
		updated, changed, err := m.store.FinishAttemptSession(
			ctx, sess.IterationID, sess.TaskID, sess.AttemptNo,
			store.SessionStateFailed, domain.AttemptFailed,
			"missing_receipt_exhausted", errMsg,
			fmt.Sprintf("evt-no-receipt:%s:%s:a%d", sess.IterationID, sess.TaskID, sess.AttemptNo),
			"plugin:iteration",
		)
		if err != nil {
			return err
		}
		m.revokeBoundToolsBestEffort(ctx, updated)
		if changed {
			m.notifyFinished(ctx, AttemptFinishedEvent{
				IterationID:   updated.IterationID,
				TaskID:        updated.TaskID,
				AttemptNo:     updated.AttemptNo,
				TopicID:       updated.TopicID,
				AgentID:       updated.AgentID,
				State:         updated.State,
				OutcomeReason: updated.OutcomeReason,
				ErrorMessage:  errMsg,
			})
		}
		return nil
	}

	if m.topics == nil {
		return ErrTopicsUnavailable
	}
	nextReminder := sess.ReminderCount + 1
	reminderText := fmt.Sprintf(
		"Reminder %d/%d: your turn ended without submitting a result receipt. Please call `%s` with `summary` and optional `artifactsJson` now so this task attempt can be recorded.",
		nextReminder, sess.MaxReminders, ExposedSubmitResultToolName,
	)
	grant := m.store.ResolveIterationGrant(ctx, sess.IterationID, sess.GrantID, sess.ScopeID, sess.Purpose)
	if grant.Purpose == "" {
		grant.Purpose = "work"
	}
	sent, err := m.topics.SendTopicMessage(ctx, gatewayplugin.SendTopicMessageParams{
		OperationID: fmt.Sprintf("iter-remind:%s:%s:a%d:r%d", sess.IterationID, sess.TaskID, sess.AttemptNo, nextReminder),
		TopicID:     sess.TopicID,
		Text:        reminderText,
		GrantID:     grant.GrantID,
		ScopeID:     grant.ScopeID,
		Purpose:     grant.Purpose,
	})
	if err != nil {
		return fmt.Errorf("send missing-receipt reminder: %w", err)
	}
	_, _, err = m.store.RecordAttemptReminder(
		ctx, sess.IterationID, sess.TaskID, sess.AttemptNo,
		endedTurnID, sent.TurnID, "plugin:iteration",
	)
	return err
}

func (m *Manager) handleControlChangedLocked(ctx context.Context, topicID, controlStatus, actor, reason string) error {
	sess, err := m.store.GetAttemptSessionByTopicID(ctx, topicID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return nil
		}
		return err
	}
	if sess.State.IsTerminal() {
		return nil
	}

	var nextState store.AttemptSessionState
	outcomeReason := ""
	switch gatewayplugin.TopicControlStatus(controlStatus) {
	case gatewayplugin.TopicControlStatusTakenOver:
		nextState = store.SessionStateTakenOver
	case gatewayplugin.TopicControlStatusPaused:
		nextState = store.SessionStatePaused
	case gatewayplugin.TopicControlStatusTerminated:
		nextState = store.SessionStateStopped
		outcomeReason = "human_terminated"
		if reason != "" {
			outcomeReason = "terminated:" + reason
		}
	case gatewayplugin.TopicControlStatusActive:
		if sess.ReminderCount > 0 {
			nextState = store.SessionStateReminding
		} else {
			nextState = store.SessionStateRunning
		}
	default:
		return nil
	}

	if actor == "" {
		actor = "human"
	}
	eventID := fmt.Sprintf("evt-ctrl:%s:%s:a%d:%s:%d", sess.IterationID, sess.TaskID, sess.AttemptNo, controlStatus, sess.UpdatedAt)
	updated, changed, err := m.store.UpdateAttemptSessionControl(
		ctx, sess.IterationID, sess.TaskID, sess.AttemptNo,
		controlStatus, nextState, outcomeReason, eventID, actor,
	)
	if err != nil {
		return err
	}
	if changed && nextState == store.SessionStateStopped {
		m.revokeBoundToolsBestEffort(ctx, updated)
		m.notifyFinished(ctx, AttemptFinishedEvent{
			IterationID:   updated.IterationID,
			TaskID:        updated.TaskID,
			AttemptNo:     updated.AttemptNo,
			TopicID:       updated.TopicID,
			AgentID:       updated.AgentID,
			State:         updated.State,
			OutcomeReason: updated.OutcomeReason,
			ErrorMessage:  outcomeReason,
		})
	}
	return nil
}

func (m *Manager) handleTopicClosedLocked(ctx context.Context, topicID string) error {
	sess, err := m.store.GetAttemptSessionByTopicID(ctx, topicID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return nil
		}
		return err
	}
	if sess.State.IsTerminal() || sess.ReceiptID != "" {
		return nil
	}
	updated, changed, err := m.store.FinishAttemptSession(
		ctx, sess.IterationID, sess.TaskID, sess.AttemptNo,
		store.SessionStateStopped, domain.AttemptCancelled,
		"topic_closed", "work session closed before result submission",
		fmt.Sprintf("evt-close:%s:%s:a%d", sess.IterationID, sess.TaskID, sess.AttemptNo),
		"gateway",
	)
	if err != nil {
		return err
	}
	if changed {
		m.notifyFinished(ctx, AttemptFinishedEvent{
			IterationID:   updated.IterationID,
			TaskID:        updated.TaskID,
			AttemptNo:     updated.AttemptNo,
			TopicID:       updated.TopicID,
			AgentID:       updated.AgentID,
			State:         updated.State,
			OutcomeReason: updated.OutcomeReason,
			ErrorMessage:  "work session closed before result submission",
		})
	}
	return nil
}

// Reconcile inspects all non-terminal attempt sessions against the live gateway after a plugin or gateway restart.
// It never re-opens or re-dispatches an already created session.
func (m *Manager) Reconcile(ctx context.Context) (*ReconcileReport, error) {
	defer m.flushFinished(ctx)
	if m.topics == nil {
		return nil, ErrTopicsUnavailable
	}
	active, err := m.store.ListActiveAttemptSessions(ctx)
	if err != nil {
		return nil, err
	}
	report := &ReconcileReport{}
	for _, sess := range active {
		report.Checked++
		unlock := m.lockTask(sess.IterationID, sess.TaskID)
		// It may have been opened, or have ended, while this waited for the lock.
		cur, err := m.store.GetAttemptSession(ctx, sess.IterationID, sess.TaskID, sess.AttemptNo)
		if err == nil && !cur.State.IsTerminal() {
			err = m.reconcileOneLocked(ctx, cur, report)
		}
		if err != nil {
			report.Errors++
		}
		unlock()
	}
	return report, nil
}

// ReconcileIteration does the same for one iteration while the plugin runs. A session that is only just being opened is
// left to whoever opens it.
func (m *Manager) ReconcileIteration(ctx context.Context, iterationID string) error {
	defer m.flushFinished(ctx)
	if m.topics == nil {
		return nil
	}
	active, err := m.store.ListActiveAttemptSessions(ctx)
	if err != nil {
		return err
	}
	var errs []error
	for _, sess := range active {
		if sess.IterationID != iterationID || sess.TopicID == "" {
			continue
		}
		unlock := m.lockTask(sess.IterationID, sess.TaskID)
		cur, err := m.store.GetAttemptSession(ctx, sess.IterationID, sess.TaskID, sess.AttemptNo)
		if err == nil && !cur.State.IsTerminal() {
			err = m.reconcileOneLocked(ctx, cur, &ReconcileReport{})
		}
		unlock()
		if err != nil {
			errs = append(errs, fmt.Errorf("session of %s/%s: %w", sess.IterationID, sess.TaskID, err))
		}
	}
	return errors.Join(errs...)
}

func (m *Manager) reconcileOneLocked(ctx context.Context, sess store.AttemptSession, report *ReconcileReport) error {
	var topicRes gatewayplugin.GetTopicResult
	var err error
	if sess.TopicID == "" {
		topicRes, err = m.topics.GetTopic(ctx, gatewayplugin.GetTopicParams{Key: sess.TopicKey})
		if err != nil {
			// Ambiguous crash before topic creation: mark failed rather than blindly re-opening.
			updated, changed, fErr := m.store.FinishAttemptSession(
				ctx, sess.IterationID, sess.TaskID, sess.AttemptNo,
				store.SessionStateFailed, domain.AttemptFailed,
				"open_interrupted", "plugin restarted before work session topic was confirmed",
				fmt.Sprintf("evt-reconcile-open-lost:%s:%s:a%d", sess.IterationID, sess.TaskID, sess.AttemptNo),
				"plugin:iteration",
			)
			if fErr != nil {
				return fErr
			}
			if changed {
				report.Finished++
				m.notifyFinished(ctx, AttemptFinishedEvent{
					IterationID:   updated.IterationID,
					TaskID:        updated.TaskID,
					AttemptNo:     updated.AttemptNo,
					AgentID:       updated.AgentID,
					State:         updated.State,
					OutcomeReason: updated.OutcomeReason,
					ErrorMessage:  "plugin restarted before work session topic was confirmed",
				})
			}
			return nil
		}
		latestTurnID := ""
		if topicRes.LatestTurn != nil {
			latestTurnID = topicRes.LatestTurn.TurnID
		}
		sess, err = m.store.BindAttemptSessionTopic(
			ctx, sess.IterationID, sess.TaskID, sess.AttemptNo,
			topicRes.Topic.TopicID, latestTurnID,
			fmt.Sprintf("evt-reattach:%s:%s:a%d", sess.IterationID, sess.TaskID, sess.AttemptNo),
			"plugin:iteration",
		)
		if err != nil {
			return err
		}
		report.Reattached++
	} else {
		topicRes, err = m.topics.GetTopic(ctx, gatewayplugin.GetTopicParams{TopicID: sess.TopicID})
		if err != nil {
			return err
		}
	}

	ctrl := topicRes.Topic.ControlStatus
	if ctrl != "" && string(ctrl) != sess.ControlStatus {
		if err := m.handleControlChangedLocked(ctx, sess.TopicID, string(ctrl), "gateway", "reconciled"); err != nil {
			return err
		}
		sess, err = m.store.GetAttemptSession(ctx, sess.IterationID, sess.TaskID, sess.AttemptNo)
		if err != nil {
			return err
		}
	}

	if sess.State.IsTerminal() {
		report.Finished++
		return nil
	}
	if sess.State == store.SessionStatePaused || sess.State == store.SessionStateTakenOver {
		report.PausedOrTakenOver++
		return nil
	}
	if topicRes.Topic.PendingPermission != nil {
		report.StillRunning++
		return nil
	}

	if topicRes.Topic.Busy || (topicRes.LatestTurn != nil && topicRes.LatestTurn.Status == gatewayplugin.TopicTurnStatusRunning) {
		report.StillRunning++
		return nil
	}

	var turn gatewayplugin.TopicTurnRecord
	if topicRes.LatestTurn != nil {
		turn = *topicRes.LatestTurn
	} else if sess.LastTurnID != "" {
		if it, iErr := m.store.GetIteration(ctx, sess.IterationID); iErr == nil && it.Status != domain.IterationRunning {
			report.PausedOrTakenOver++
			return nil
		}
		turn = gatewayplugin.TopicTurnRecord{
			TurnID:  sess.LastTurnID + ":restarted",
			TopicID: sess.TopicID,
			AgentID: sess.AgentID,
			Status:  gatewayplugin.TopicTurnStatusDone,
		}
	} else {
		report.StillRunning++
		return nil
	}

	beforeReminders := sess.ReminderCount
	if err := m.handleTurnEndedLocked(ctx, sess.TopicID, turn); err != nil {
		return err
	}
	after, err := m.store.GetAttemptSession(ctx, sess.IterationID, sess.TaskID, sess.AttemptNo)
	if err != nil {
		return err
	}
	if after.State.IsTerminal() {
		report.Finished++
	} else if after.ReminderCount > beforeReminders {
		report.Reminded++
	} else {
		report.StillRunning++
	}
	return nil
}

// GetAttemptSession retrieves an attempt session by (iterationID, taskID, attemptNo).
func (m *Manager) GetAttemptSession(ctx context.Context, iterationID, taskID string, attemptNo int) (store.AttemptSession, error) {
	return m.store.GetAttemptSession(ctx, iterationID, taskID, attemptNo)
}

// GetByTopicID retrieves the attempt session bound to a gateway topicId.
func (m *Manager) GetByTopicID(ctx context.Context, topicID string) (store.AttemptSession, error) {
	return m.store.GetAttemptSessionByTopicID(ctx, topicID)
}

// ListAttemptSessions lists attempt sessions for an iteration (and optional taskID).
func (m *Manager) ListAttemptSessions(ctx context.Context, iterationID, taskID string) ([]store.AttemptSession, error) {
	return m.store.ListAttemptSessions(ctx, iterationID, taskID)
}

func (m *Manager) revokeBoundToolsBestEffort(ctx context.Context, sess store.AttemptSession) {
	if m.topics == nil || sess.TopicID == "" {
		return
	}
	_, _ = m.topics.SetTopicTools(ctx, gatewayplugin.SetTopicToolsParams{
		OperationID: fmt.Sprintf("iter-revoke:%s:%s:a%d", sess.IterationID, sess.TaskID, sess.AttemptNo),
		TopicID:     sess.TopicID,
		Tools:       []string{},
	})
}

func (m *Manager) notifyFinished(_ context.Context, ev AttemptFinishedEvent) {
	if m.onFinished == nil {
		return
	}
	m.pendingMu.Lock()
	m.pending = append(m.pending, ev)
	m.pendingMu.Unlock()
}

// flushFinished tells what finished once the task's lock is gone.
func (m *Manager) flushFinished(ctx context.Context) {
	m.pendingMu.Lock()
	events := m.pending
	m.pending = nil
	m.pendingMu.Unlock()
	for _, ev := range events {
		m.onFinished(ctx, ev)
	}
}

type parsedSubmitParams struct {
	Summary   string
	Artifacts []SubmitArtifactInput
	ReceiptID string
	Status    string
	Error     string
}

func parseSubmitParams(raw json.RawMessage) (parsedSubmitParams, error) {
	var wire struct {
		Summary       string                `json:"summary"`
		ArtifactsJSON string                `json:"artifactsJson"`
		Artifacts     []SubmitArtifactInput `json:"artifacts"`
		ReceiptID     string                `json:"receiptId"`
		Status        string                `json:"status"`
		Error         string                `json:"error"`
	}
	if err := json.Unmarshal(raw, &wire); err != nil {
		return parsedSubmitParams{}, fmt.Errorf("%w: invalid submit_result params: %v", ErrInvalidInput, err)
	}
	summary := strings.TrimSpace(wire.Summary)
	if summary == "" {
		return parsedSubmitParams{}, fmt.Errorf("%w: summary is required", ErrInvalidInput)
	}
	status := strings.TrimSpace(wire.Status)
	if status == "" {
		status = "succeeded"
	}
	if status != "succeeded" && status != "failed" {
		return parsedSubmitParams{}, fmt.Errorf("%w: status must be succeeded or failed", ErrInvalidInput)
	}

	arts := wire.Artifacts
	if strings.TrimSpace(wire.ArtifactsJSON) != "" {
		var fromJSON []SubmitArtifactInput
		if err := json.Unmarshal([]byte(wire.ArtifactsJSON), &fromJSON); err != nil {
			return parsedSubmitParams{}, fmt.Errorf("%w: artifactsJson must be a JSON array: %v", ErrInvalidInput, err)
		}
		arts = append(arts, fromJSON...)
	}

	return parsedSubmitParams{
		Summary:   summary,
		Artifacts: arts,
		ReceiptID: strings.TrimSpace(wire.ReceiptID),
		Status:    status,
		Error:     strings.TrimSpace(wire.Error),
	}, nil
}

func receiptFingerprint(status, summary, errMsg string, arts []SubmitArtifactInput) string {
	b, _ := json.Marshal(struct {
		Status    string                `json:"status"`
		Summary   string                `json:"summary"`
		Error     string                `json:"error"`
		Artifacts []SubmitArtifactInput `json:"artifacts"`
	}{
		Status:    status,
		Summary:   summary,
		Error:     errMsg,
		Artifacts: arts,
	})
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func extractTurnID(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var obj struct {
		TurnID string `json:"turnId"`
	}
	if err := json.Unmarshal(raw, &obj); err != nil {
		return ""
	}
	return strings.TrimSpace(obj.TurnID)
}

func receiptStatusOf(state store.AttemptSessionState) string {
	if state == store.SessionStateFailed {
		return "failed"
	}
	return "succeeded"
}

func (m *Manager) tryReuseWorkerTopic(
	ctx context.Context,
	topicID string,
	req StartAttemptRequest,
	attempt domain.TaskAttempt,
	brief BuiltPrompt,
	purpose, actor string,
) (store.AttemptSession, bool) {
	got, err := m.topics.GetTopic(ctx, gatewayplugin.GetTopicParams{TopicID: topicID})
	if err != nil || strings.TrimSpace(got.Topic.TopicID) == "" {
		return store.AttemptSession{}, false
	}
	if strings.TrimSpace(got.Topic.AgentID) != attempt.AgentID {
		return store.AttemptSession{}, false
	}
	if got.Topic.PausedAll {
		return store.AttemptSession{}, false
	}
	if got.Topic.ControlStatus != "" && got.Topic.ControlStatus != gatewayplugin.TopicControlStatusActive {
		return store.AttemptSession{}, false
	}
	if _, err := m.topics.SetTopicTools(ctx, gatewayplugin.SetTopicToolsParams{
		OperationID: fmt.Sprintf("iter-rework-tools:%s:%s:a%d", req.IterationID, req.TaskID, attempt.AttemptNo),
		TopicID:     topicID,
		Tools:       []string{SubmitResultToolName},
	}); err != nil {
		return store.AttemptSession{}, false
	}
	text := strings.TrimSpace(req.ExtraBrief)
	if text == "" {
		text = brief.Text
	}
	sent, err := m.topics.SendTopicMessage(ctx, gatewayplugin.SendTopicMessageParams{
		OperationID: fmt.Sprintf("iter-rework-send:%s:%s:a%d", req.IterationID, req.TaskID, attempt.AttemptNo),
		TopicID:     topicID,
		Text:        text,
		AgentID:     attempt.AgentID,
		Model:       attempt.Model,
		Effort:      attempt.Thinking,
		GrantID:     strings.TrimSpace(req.GrantID),
		ScopeID:     strings.TrimSpace(req.ScopeID),
		Purpose:     purpose,
	})
	if err != nil {
		return store.AttemptSession{}, false
	}
	bound, err := m.store.BindAttemptSessionTopic(
		ctx,
		req.IterationID, req.TaskID, attempt.AttemptNo,
		topicID, strings.TrimSpace(sent.TurnID),
		fmt.Sprintf("evt-rework-reuse:%s:%s:a%d", req.IterationID, req.TaskID, attempt.AttemptNo),
		actor,
	)
	if err != nil {
		return store.AttemptSession{}, false
	}
	return bound, true
}

func decodeStringSlice(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return []string{}
	}
	var out []string
	if err := json.Unmarshal([]byte(raw), &out); err != nil || out == nil {
		return []string{}
	}
	return out
}
