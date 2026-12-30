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
	"github.com/noir017/fleetherd/plugins/iteration/internal/session"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/topicsclient"
	"github.com/noir017/fleetherd/plugins/iteration/internal/worktree"
)

// Dependencies wires optional and required collaborators into Manager.
type Dependencies struct {
	Store     *store.Store
	Topics    topicsclient.Client
	Handoff   *handoff.Manager
	Memory    *itermemory.Manager
	Artifacts *artifacts.Manager
	Worktree  *worktree.Manager
	Workspace WorkspacePreparer
	Sessions  *session.Opener
	// OnOpened is told of every session that has just been opened, before its agent can have got far.
	OnOpened   func(ctx context.Context, iterationID string)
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
	sessions   *session.Opener
	onOpened   func(ctx context.Context, iterationID string)
	onFinished func(ctx context.Context, ev AttemptFinishedEvent)

	// locks serializes what happens to one task: its receipts, its topic's events, reconciling it.
	locks keylock.Locks

	pendingMu sync.Mutex
	pending   []AttemptFinishedEvent
}

func (m *Manager) lockTask(ctx context.Context, iterationID, taskID string) (func(), error) {
	return m.locks.LockCtx(ctx, iterationID+"/"+taskID)
}

// lockTopic locks the task the topic works for. A topic that belongs to no attempt needs no lock.
func (m *Manager) lockTopic(ctx context.Context, topicID string) (func(), error) {
	sess, err := m.store.GetAttemptSessionByTopicID(ctx, strings.TrimSpace(topicID))
	if errors.Is(err, domain.ErrNotFound) {
		return func() {}, nil
	}
	if err != nil {
		return nil, err
	}
	return m.lockTask(ctx, sess.IterationID, sess.TaskID)
}

func NewManager(deps Dependencies) *Manager {
	sessions := deps.Sessions
	if sessions == nil {
		sessions = session.NewOpener(deps.Store, deps.Topics, nil)
	}
	return &Manager{
		sessions:   sessions,
		onOpened:   deps.OnOpened,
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

// StartAttempt opens an isolated work session for one task attempt and dispatches its assembled brief. When the gateway
// goes away in the middle, the session is returned as `opening`, and Reconcile finishes it. When the attempt cannot be
// started, the session is returned as `failed`: what follows is the same as for one that failed later on.
func (m *Manager) StartAttempt(ctx context.Context, req StartAttemptRequest) (*StartAttemptResult, error) {
	if m.topics == nil {
		return nil, ErrTopicsUnavailable
	}
	if strings.TrimSpace(req.IterationID) == "" || strings.TrimSpace(req.TaskID) == "" || strings.TrimSpace(req.AgentID) == "" {
		return nil, fmt.Errorf("%w: iterationId, taskId, and agentId are required", ErrInvalidInput)
	}
	// Held while the session opens: until it is bound, neither a reconcile nor its own agent can make sense of it.
	unlock, err := m.lockTask(ctx, req.IterationID, req.TaskID)
	if err != nil {
		return nil, err
	}
	defer unlock()
	if !m.sessions.Allowed(ctx, req.IterationID) {
		return nil, session.ErrNotAuthorized
	}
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

	res, err := m.startAttemptLocked(ctx, req, it, task, attempt, host, purpose, maxReminders, actor)
	if err != nil {
		// Cut off is not failed: with its context gone nothing is written, and the same operation id takes it up again.
		if ctx.Err() != nil {
			return nil, err
		}
		sess, fErr := m.failStartLocked(ctx, req, attempt, host, maxReminders, err)
		if fErr != nil {
			return nil, errors.Join(err, fErr)
		}
		return &StartAttemptResult{Session: sess}, nil
	}
	return res, nil
}

// failStartLocked writes down an attempt that ended before it had a session.
func (m *Manager) failStartLocked(ctx context.Context, req StartAttemptRequest, attempt domain.TaskAttempt, host string, maxReminders int, startErr error) (store.AttemptSession, error) {
	sess, _, err := m.store.CreateAttemptSession(ctx, store.AttemptSession{
		IterationID:     req.IterationID,
		TaskID:          req.TaskID,
		AttemptNo:       attempt.AttemptNo,
		TopicKey:        TopicKeyForAttempt(req.IterationID, req.TaskID, attempt.AttemptNo),
		AgentID:         attempt.AgentID,
		Model:           attempt.Model,
		Thinking:        attempt.Thinking,
		Host:            host,
		OpenOperationID: openOperationID(req.IterationID, req.TaskID, attempt.AttemptNo),
		State:           store.SessionStateOpening,
		MaxReminders:    maxReminders,
	})
	if err != nil {
		return sess, err
	}
	// OnFinished is not told: whoever asked for the start may hold locks, and sees it in the result.
	sess, _, err = m.store.FinishAttemptSession(
		ctx, sess.IterationID, sess.TaskID, sess.AttemptNo, store.SessionStateFailed, domain.AttemptFailed, "start_failed", startErr.Error(),
		fmt.Sprintf("evt-start-failed:%s:%s:a%d", sess.IterationID, sess.TaskID, sess.AttemptNo), "plugin:iteration",
	)
	return sess, err
}

func openOperationID(iterationID, taskID string, attemptNo int) string {
	return fmt.Sprintf("iter-open:%s:%s:a%d", iterationID, taskID, attemptNo)
}

func (m *Manager) startAttemptLocked(
	ctx context.Context, req StartAttemptRequest, it domain.Iteration, task domain.Task, attempt domain.TaskAttempt, host, purpose string, maxReminders int, actor string,
) (*StartAttemptResult, error) {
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
		if len(inputs.Prerequisites) > 0 && strings.TrimSpace(cwd) != "" {
			staged, stageErr := m.handoff.StageTaskInputs(ctx, handoff.StageInputsRequest{
				Host:     host,
				WorkDir:  cwd,
				RepoRoot: strings.TrimSpace(req.RepoRoot),
				GrantID:  strings.TrimSpace(req.GrantID),
				Inputs:   inputs,
			})
			if stageErr != nil {
				return nil, fmt.Errorf("stage prerequisite inputs: %w", stageErr)
			}
			inputs = staged
		}
		for _, ex := range inputs.Excluded {
			if ex.Status == domain.TaskSkipped || ex.Status == domain.TaskCancelled {
				inputs.Warnings = append(inputs.Warnings, fmt.Sprintf("%s (%s), which this task was to build on, was dropped from the plan: there is no result of it. Do this task without it.", ex.TaskID, ex.Title))
			}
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

	humanHint, err := m.store.GetTaskHumanHint(ctx, req.IterationID, req.TaskID)
	if err != nil {
		return nil, err
	}

	wt, err := m.store.GetWorktreeForAttemptOrLatest(ctx, req.IterationID, req.TaskID, attempt.AttemptNo)
	if err != nil && !errors.Is(err, domain.ErrNotFound) {
		return nil, err
	}
	req.ExtraBrief = WithNotSurplus(req.ExtraBrief, wt.BaseCommit)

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
		HumanHint:          humanHint,
		ResultToolName:     ExposedSubmitResultToolName,
		MaxRunes:           req.MaxPromptRunes,
	})

	topicKey := TopicKeyForAttempt(req.IterationID, req.TaskID, attempt.AttemptNo)
	openOpID := openOperationID(req.IterationID, req.TaskID, attempt.AttemptNo)

	params := gatewayplugin.OpenWorkSessionParams{
		OperationID:   openOpID,
		Key:           topicKey,
		AgentID:       attempt.AgentID,
		ParentTopicID: strings.TrimSpace(req.ParentTopicID),
		Platform:      strings.TrimSpace(req.Platform),
		Channel:       strings.TrimSpace(req.Channel),
		Title:         topicsclient.TruncateTitle(fmt.Sprintf("Work %s · %s (#%d)", task.ID, task.Title, attempt.AttemptNo)),
		Cwd:           cwd,
		Model:         attempt.Model,
		Effort:        attempt.Thinking,
		Prompt:        brief.Text,
		GrantID:       strings.TrimSpace(req.GrantID),
		ScopeID:       strings.TrimSpace(req.ScopeID),
		Purpose:       purpose,
		Host:          host,
		Tools:         []string{SubmitResultToolName},
	}
	open, err := m.sessions.Prepare(ctx, req.IterationID, params)
	if err != nil {
		return nil, err
	}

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

	out := &StartAttemptResult{
		Session:         sess,
		PromptTruncated: brief.Truncated,
		PromptRunes:     brief.Runes,
		WorktreePath:    worktreeRel,
	}
	if reuseID := strings.TrimSpace(req.ReuseTopicID); reuseID != "" {
		reused, ok, err := m.tryReuseWorkerTopic(ctx, reuseID, req, attempt, params, actor)
		if err != nil {
			return nil, err
		}
		if ok {
			out.Session, out.ReusedSession = reused, true
			return out, nil
		}
	}

	opened, openErr := open(ctx)
	if errors.Is(openErr, session.ErrUnsure) {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		return out, nil // still `opening`
	}
	if openErr != nil {
		return nil, fmt.Errorf("open work session: %w", openErr)
	}
	bound, err := m.bindOpened(ctx, sess, opened, actor)
	if err != nil {
		return nil, err
	}
	out.Session, out.Replayed = bound, !opened.Created
	return out, nil
}

func (m *Manager) bindOpened(ctx context.Context, sess store.AttemptSession, opened session.Opened, actor string) (store.AttemptSession, error) {
	bound, err := m.store.BindAttemptSessionTopic(
		ctx, sess.IterationID, sess.TaskID, sess.AttemptNo, opened.TopicID, opened.TurnID,
		fmt.Sprintf("evt-open:%s:%s:a%d", sess.IterationID, sess.TaskID, sess.AttemptNo), actor,
	)
	if err != nil || m.onOpened == nil {
		return bound, err
	}
	m.onOpened(ctx, sess.IterationID)
	return m.store.GetAttemptSession(ctx, sess.IterationID, sess.TaskID, sess.AttemptNo)
}

// HandleSubmitResult processes the bound `submit_result` session action using gateway-verified identity.
func (m *Manager) HandleSubmitResult(
	ctx context.Context,
	rawParams json.RawMessage,
	sessionCtx gatewayplugin.SessionActionContext,
) (*SubmitResultResponse, error) {
	defer m.flushFinished(ctx)
	topicID := strings.TrimSpace(sessionCtx.Conversation)
	unlock, err := m.lockTopic(ctx, topicID)
	if err != nil {
		return nil, err
	}
	defer unlock()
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

func (m *Manager) handleTurnEndedLocked(ctx context.Context, topicID string, turn gatewayplugin.TopicTurnRecord) error {
	sess, err := m.store.GetAttemptSessionByTopicID(ctx, topicID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return nil
		}
		return err
	}
	if sess.State.IsTerminal() || sess.ReceiptID != "" {
		m.closeTopicBestEffort(ctx, sess, turn.TurnID)
		return nil
	}
	if sess.State == store.SessionStateTakenOver || sess.State == store.SessionStatePaused {
		return nil
	}
	if m.sessions.Owed(ctx, sess.TopicKey) {
		return m.goOnLocked(ctx, sess) // it was a pause or a takeover that ended this turn
	}
	if m.topics == nil {
		return ErrTopicsUnavailable
	}
	told := turn.TurnID
	now, ok, err := topicsclient.Ended(ctx, m.topics, topicID, told)
	if err != nil {
		return err
	}
	if turn = now; !ok {
		return nil
	}
	if prior, pErr := m.fromBefore(ctx, sess, turn); pErr == nil && prior {
		_, _ = m.store.RecordStaleWriteRejection(ctx, store.StaleWriteRejection{
			IterationID: sess.IterationID,
			TaskID:      sess.TaskID,
			Kind:        "stale_turn_ended",
			SourceRef:   fmt.Sprintf("topic:%s:turn:%s", topicID, told),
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
		m.closeTopicBestEffort(ctx, updated, turn.TurnID)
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
		if topicsclient.CutOff(turn) {
			return m.redeliverLocked(ctx, sess, cutOffNote)
		}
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
		m.closeTopicBestEffort(ctx, updated, turn.TurnID)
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
		// Stopped by the pause of the whole iteration, which may be heard of before the pause is on record here.
		if it, iErr := m.store.GetIteration(ctx, sess.IterationID); iErr != nil || it.Status == domain.IterationPausedImmediate {
			return iErr
		}
		if paused, pErr := m.stoppedForPause(ctx, sess, turn); pErr != nil {
			return pErr
		} else if paused {
			return m.redeliverLocked(ctx, sess, cutOffNote)
		}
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
		m.closeTopicBestEffort(ctx, updated, turn.TurnID)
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

// stoppedForPause reports whether a turn was stopped by something that wants the session to go on afterwards, not by a
// person who does not want the job.
func (m *Manager) stoppedForPause(ctx context.Context, sess store.AttemptSession, turn gatewayplugin.TopicTurnRecord) (bool, error) {
	return m.store.StoppedByPause(ctx, sess.IterationID, sess.TopicID, turn.StartedAt, turn.EndedAt)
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
		m.closeTopicBestEffort(ctx, updated, endedTurnID)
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
	// The last one has the whole brief with it, for a session that no longer knows what it was asked.
	if brief := m.sessions.Brief(ctx, sess.TopicKey); nextReminder == sess.MaxReminders && brief != "" {
		reminderText += "\n\nThis is what you were asked to do:\n\n" + brief
	}
	if !m.sessions.Allowed(ctx, sess.IterationID) {
		return nil // Reconcile finds the turn that ended once the permission is back
	}
	// The permission of now, which may not be the one the session was opened under.
	grant := m.store.ResolveIterationGrant(ctx, sess.IterationID, "", sess.ScopeID, sess.Purpose)
	if grant.GrantID == "" {
		grant.GrantID, grant.ScopeID = sess.GrantID, sess.ScopeID
	}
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
	if errors.Is(err, topicsclient.ErrAgentRemoved) {
		return m.failLocked(ctx, sess, "agent_removed", err.Error(), &ReconcileReport{})
	}
	if err != nil && !topicsclient.IsUnsure(err) && ctx.Err() == nil {
		// Under this operation id the gateway repeats its refusal for days. The brief has a new one each time.
		return m.redeliverLocked(ctx, sess, cutOffNote)
	}
	if err != nil {
		return fmt.Errorf("send missing-receipt reminder: %w", err)
	}
	if endedTurnID != "" && sent.TurnID == endedTurnID {
		// Sent before the plugin went away and could write it down: the turn that has ended is the answer to it.
		sess, _, err = m.store.RecordAttemptReminder(ctx, sess.IterationID, sess.TaskID, sess.AttemptNo, "", sent.TurnID, "plugin:iteration")
		if err != nil || sess.State.IsTerminal() {
			return err
		}
		return m.handleMissingReceiptLocked(ctx, sess, endedTurnID)
	}
	_, _, err = m.store.RecordAttemptReminder(
		ctx, sess.IterationID, sess.TaskID, sess.AttemptNo,
		endedTurnID, sent.TurnID, "plugin:iteration",
	)
	return err
}

func (m *Manager) handleControlChangedLocked(ctx context.Context, change topicsclient.ControlChange) error {
	sess, err := m.store.GetAttemptSessionByTopicID(ctx, change.TopicID)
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
	switch change.Status {
	case gatewayplugin.TopicControlStatusTakenOver:
		nextState = store.SessionStateTakenOver
	case gatewayplugin.TopicControlStatusPaused:
		nextState = store.SessionStatePaused
	case gatewayplugin.TopicControlStatusTerminated:
		nextState = store.SessionStateStopped
		outcomeReason = "human_terminated"
		if change.Reason != "" {
			outcomeReason = "terminated:" + change.Reason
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

	actor := change.Actor
	if actor == "" {
		actor = "human"
	}
	// Written down before the state: whatever comes between them, the session still goes on when it is given back.
	if !change.ByPlugin() && (nextState == store.SessionStatePaused || nextState == store.SessionStateTakenOver) {
		if err := m.sessions.Owe(ctx, sess.TopicKey); err != nil {
			return err
		}
	}
	eventID := fmt.Sprintf("evt-ctrl:%s:%s:a%d:%s:%d", sess.IterationID, sess.TaskID, sess.AttemptNo, change.Status, sess.UpdatedAt)
	updated, changed, err := m.store.UpdateAttemptSessionControl(
		ctx, sess.IterationID, sess.TaskID, sess.AttemptNo,
		string(change.Status), nextState, outcomeReason, eventID, actor,
	)
	if err != nil {
		return err
	}
	if change.Status == gatewayplugin.TopicControlStatusActive && !change.ByPlugin() {
		return m.goOnLocked(ctx, updated)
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

// goOnLocked has a session that was paused or taken over, and is given back, hear its brief again. While the turn that
// was stopped is still winding down it does nothing: the end of that turn, or the next Reconcile, comes back to it.
func (m *Manager) goOnLocked(ctx context.Context, sess store.AttemptSession) error {
	if m.topics == nil || sess.State.IsTerminal() || sess.TopicID == "" || !m.sessions.Owed(ctx, sess.TopicKey) {
		return nil
	}
	// With only the scheduling paused, work that has begun is finished.
	it, err := m.store.GetIteration(ctx, sess.IterationID)
	if err != nil || it.Status != domain.IterationRunning && it.Status != domain.IterationPausedScheduling {
		return err
	}
	got, err := m.topics.GetTopic(ctx, gatewayplugin.GetTopicParams{TopicID: sess.TopicID})
	if err != nil {
		return err
	}
	if !topicsclient.Idle(got) {
		return nil
	}
	return m.redeliverLocked(ctx, sess, cutOffNote)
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
	// Nobody but this plugin closes a topic, and only one whose attempt is over: the news is of the attempt before, which
	// this one goes on in. What has become of this one is told by its own turn, if that has ended.
	turn, ok, err := topicsclient.Ended(ctx, m.topics, topicID, "")
	if err != nil || !ok {
		return err
	}
	return m.handleTurnEndedLocked(ctx, topicID, turn)
}

// Reconcile inspects all non-terminal attempt sessions against the live gateway after a plugin or gateway restart.
// A session that never came to be is opened; one that is there is never opened a second time.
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
		unlock, err := m.lockTask(ctx, sess.IterationID, sess.TaskID)
		if err != nil {
			return report, err
		}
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
		if sess.IterationID != iterationID || sess.TopicID == "" && !session.Stuck(sess.CreatedAt, m.store.NowMs()) {
			continue
		}
		unlock, ok := m.locks.TryLock(sess.IterationID + "/" + sess.TaskID)
		if !ok {
			continue // somebody is at it, and one that lands or hands in for minutes holds up nobody else
		}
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
	it, err := m.store.GetIteration(ctx, sess.IterationID)
	if err != nil {
		return err
	}
	running := it.Status == domain.IterationRunning
	if sess.TopicID == "" {
		if !running {
			report.PausedOrTakenOver++
			return nil
		}
		opened, err := m.sessions.Settle(ctx, sess.TopicKey)
		switch {
		case errors.Is(err, session.ErrUnsure), errors.Is(err, session.ErrNotAuthorized):
			report.StillRunning++
			return nil
		case err != nil:
			return m.failLocked(ctx, sess, "open_failed", err.Error(), report)
		}
		if sess, err = m.bindOpened(ctx, sess, opened, "plugin:iteration"); err != nil {
			return err
		}
		report.Reattached++
	}
	topicRes, err := m.topics.GetTopic(ctx, gatewayplugin.GetTopicParams{TopicID: sess.TopicID})
	if topicsclient.IsNoSuchTopic(err) {
		return m.failLocked(ctx, sess, "session_lost", "the work session is gone from the gateway", report)
	}
	if err != nil {
		return err
	}
	if topicRes.Topic.Broken != "" && running {
		return m.mendLocked(ctx, sess, report)
	}

	heardBefore := sess.LastTurnID
	if ctrl := topicsclient.ControlOf(topicRes.Topic); string(ctrl) != sess.ControlStatus {
		if err := m.handleControlChangedLocked(ctx, topicsclient.ControlChange{TopicID: sess.TopicID, Status: ctrl, Actor: "gateway", Reason: "reconciled"}); err != nil {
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
	if sess.LastTurnID != heardBefore {
		report.Reminded++
		return nil // given back, and has its brief: what the gateway said above is of before that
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

	if !running {
		report.PausedOrTakenOver++
		return nil
	}
	turn := topicRes.LatestTurn
	heard, err := m.heardLocked(ctx, sess, turn)
	if err != nil {
		return err
	}
	if m.sessions.Owed(ctx, sess.TopicKey) || !heard {
		if err := m.redeliverLocked(ctx, sess, cutOffNote); err != nil {
			return err
		}
		report.Reminded++
		return nil
	}

	beforeReminders := sess.ReminderCount
	if err := m.handleTurnEndedLocked(ctx, sess.TopicID, *turn); err != nil {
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

const cutOffNote = "This session was stopped for a while (paused, taken over by a person, or cut off by a restart), or this never reached you. " +
	"Go on now. Below is the whole task again. Look at the working directory first: keep what is already done, and go on from there. " +
	"A permission you were waiting for has to be asked for again."

// heardLocked reports whether turn is one this session was given and the gateway saw the end of. The gateway keeps turns
// in memory: after it was restarted it knows none, or only the last reply in its history.
func (m *Manager) heardLocked(ctx context.Context, sess store.AttemptSession, turn *gatewayplugin.TopicTurnRecord) (bool, error) {
	if turn == nil || sess.LastTurnID == "" || strings.HasPrefix(turn.TurnID, "history-") {
		return false, nil
	}
	prior, err := m.fromBefore(ctx, sess, *turn)
	return !prior, err
}

// fromBefore reports whether turn is of an earlier attempt in the same topic: on record as given to it, or begun before
// this attempt was there.
func (m *Manager) fromBefore(ctx context.Context, sess store.AttemptSession, turn gatewayplugin.TopicTurnRecord) (bool, error) {
	if turn.TurnID == sess.LastTurnID {
		return false, nil
	}
	if sess.AttemptNo > 1 && turn.StartedAt > 0 && turn.StartedAt < sess.CreatedAt {
		return true, nil
	}
	return m.store.IsTurnFromPriorAttempt(ctx, sess.TopicID, sess.AttemptNo, turn.TurnID)
}

// redeliverLocked gives an idle session its whole brief again. It is not a reminder: the agent has done nothing wrong.
func (m *Manager) redeliverLocked(ctx context.Context, sess store.AttemptSession, why string) error {
	turnID, err := m.sessions.Redeliver(ctx, sess.TopicKey, sess.TopicID, why)
	switch {
	case errors.Is(err, session.ErrUnsure), errors.Is(err, session.ErrNotAuthorized):
		return nil // looked at again by the next Reconcile
	case errors.Is(err, session.ErrTooOften), errors.Is(err, domain.ErrNotFound), errors.Is(err, topicsclient.ErrAgentRemoved):
		return m.failLocked(ctx, sess, "turn_failed", err.Error(), &ReconcileReport{})
	case err != nil:
		return fmt.Errorf("send the brief again: %w", err)
	}
	_, err = m.store.BindAttemptSessionTopic(ctx, sess.IterationID, sess.TaskID, sess.AttemptNo, sess.TopicID, turnID, "", "plugin:iteration")
	return err
}

// mendLocked has a session whose topic the gateway cannot work in opened again, with its whole brief.
func (m *Manager) mendLocked(ctx context.Context, sess store.AttemptSession, report *ReconcileReport) error {
	opened, err := m.sessions.Settle(ctx, sess.TopicKey)
	switch {
	case errors.Is(err, session.ErrUnsure), errors.Is(err, session.ErrNotAuthorized):
		report.StillRunning++
		return nil
	case err != nil:
		return m.failLocked(ctx, sess, "open_failed", err.Error(), report)
	}
	report.Reminded++
	_, err = m.store.BindAttemptSessionTopic(ctx, sess.IterationID, sess.TaskID, sess.AttemptNo, opened.TopicID, opened.TurnID, "", "plugin:iteration")
	return err
}

func (m *Manager) failLocked(ctx context.Context, sess store.AttemptSession, outcome, errMsg string, report *ReconcileReport) error {
	updated, changed, err := m.store.FinishAttemptSession(
		ctx, sess.IterationID, sess.TaskID, sess.AttemptNo,
		store.SessionStateFailed, domain.AttemptFailed, outcome, errMsg,
		fmt.Sprintf("evt-%s:%s:%s:a%d", outcome, sess.IterationID, sess.TaskID, sess.AttemptNo), "plugin:iteration",
	)
	if err != nil || !changed {
		return err
	}
	report.Finished++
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
	return nil
}

// GiveUp ends an attempt whose session is on record as at work while nothing has gone on in it for long, whatever keeps
// Reconcile from getting it to go on. What follows is what follows any failure.
func (m *Manager) GiveUp(ctx context.Context, sess store.AttemptSession, why string) error {
	defer m.flushFinished(ctx)
	unlock, err := m.lockTask(ctx, sess.IterationID, sess.TaskID)
	if err != nil {
		return err
	}
	defer unlock()
	return m.failLocked(ctx, sess, "session_lost", why, &ReconcileReport{})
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

func (m *Manager) closeTopicBestEffort(ctx context.Context, sess store.AttemptSession, endedTurnID string) {
	if m.topics == nil || sess.State == store.SessionStateTakenOver || sess.ControlStatus == string(gatewayplugin.TopicControlStatusTakenOver) {
		return
	}
	topicsclient.CloseEnded(ctx, m.topics, sess.TopicID, endedTurnID, fmt.Sprintf("iter-close:%s:%s:a%d", sess.IterationID, sess.TaskID, sess.AttemptNo))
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

func receiptStatusOf(state store.AttemptSessionState) string {
	if state == store.SessionStateFailed {
		return "failed"
	}
	return "succeeded"
}

// tryReuseWorkerTopic goes on in the session of an earlier attempt when it is still usable. ok is false when a new one
// has to be opened.
func (m *Manager) tryReuseWorkerTopic(
	ctx context.Context,
	topicID string,
	req StartAttemptRequest,
	attempt domain.TaskAttempt,
	params gatewayplugin.OpenWorkSessionParams,
	actor string,
) (sess store.AttemptSession, ok bool, err error) {
	got, err := m.topics.GetTopic(ctx, gatewayplugin.GetTopicParams{TopicID: topicID})
	if err != nil || strings.TrimSpace(got.Topic.TopicID) == "" ||
		strings.TrimSpace(got.Topic.AgentID) != attempt.AgentID ||
		got.Topic.PausedAll ||
		// A session stays in the directory it was started in.
		got.Topic.Cwd != "" && params.Cwd != "" && path.Clean(got.Topic.Cwd) != path.Clean(params.Cwd) ||
		got.Topic.ControlStatus != "" && got.Topic.ControlStatus != gatewayplugin.TopicControlStatusActive {
		return store.AttemptSession{}, false, ctx.Err()
	}
	if _, err := m.topics.SetTopicTools(ctx, gatewayplugin.SetTopicToolsParams{
		OperationID: fmt.Sprintf("iter-rework-tools:%s:%s:a%d", req.IterationID, req.TaskID, attempt.AttemptNo),
		TopicID:     topicID,
		Tools:       []string{SubmitResultToolName},
	}); err != nil {
		return store.AttemptSession{}, false, ctx.Err()
	}
	text := strings.TrimSpace(req.ExtraBrief)
	if text == "" {
		text = params.Prompt
	}
	// Bound before it is sent: a session that is ours and idle gets its brief (Reconcile), one nobody knows of would
	// have a second agent opened beside it.
	bind := func(turnID, eventID string) (store.AttemptSession, error) {
		return m.store.BindAttemptSessionTopic(ctx, req.IterationID, req.TaskID, attempt.AttemptNo, topicID, turnID, eventID, actor)
	}
	if sess, err = bind("", ""); err != nil {
		return store.AttemptSession{}, false, err
	}
	sent, err := m.topics.SendTopicMessage(ctx, gatewayplugin.SendTopicMessageParams{
		OperationID: fmt.Sprintf("iter-rework-send:%s:%s:a%d", req.IterationID, req.TaskID, attempt.AttemptNo),
		TopicID:     topicID,
		Text:        text,
		AgentID:     attempt.AgentID,
		Model:       attempt.Model,
		Effort:      attempt.Thinking,
		GrantID:     params.GrantID,
		ScopeID:     params.ScopeID,
		Purpose:     params.Purpose,
	})
	if topicsclient.IsUnsure(err) {
		return sess, true, ctx.Err()
	}
	if err != nil {
		return store.AttemptSession{}, false, ctx.Err()
	}
	sess, err = bind(strings.TrimSpace(sent.TurnID), fmt.Sprintf("evt-rework-reuse:%s:%s:a%d", req.IterationID, req.TaskID, attempt.AttemptNo))
	return sess, err == nil, err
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
