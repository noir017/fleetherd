package lifecycle

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"sync"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/itermemory"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/sources"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/worktree"
)

// Manager implements I34: pause scheduling, immediate pause, selective resume,
// confirmed termination, confirmed deletion (with memory purge), and startup reconciliation.
type Manager struct {
	store     *store.Store
	topics    TopicsClient
	triggers  TriggersClient
	grants    GrantsClient
	cards     CardsClient
	worktrees WorktreeReclaimer
	landing   MergeWorktreeCleaner
	memory    MemoryPurger
	scheduler SchedulerWaker
	brief     func(ctx context.Context, topicKey string) string
	allowed   func(ctx context.Context, iterationID string) bool
	locale    func() string
	logger    io.Writer
	now       func() time.Time

	locksMu sync.Mutex
	locks   map[string]*sync.Mutex
}

func NewManager(deps Dependencies) *Manager {
	nowFn := deps.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	brief, allowed := deps.Brief, deps.Authorized
	if brief == nil {
		brief = func(context.Context, string) string { return "" }
	}
	if allowed == nil {
		allowed = func(context.Context, string) bool { return true }
	}
	logger := deps.Logger
	if logger == nil {
		logger = os.Stderr
	}
	return &Manager{
		brief:     brief,
		allowed:   allowed,
		locale:    deps.Locale,
		logger:    logger,
		store:     deps.Store,
		topics:    deps.Topics,
		triggers:  deps.Triggers,
		grants:    deps.Grants,
		cards:     deps.Cards,
		worktrees: deps.Worktrees,
		landing:   deps.Landing,
		memory:    deps.Memory,
		scheduler: deps.Scheduler,
		now:       nowFn,
		locks:     make(map[string]*sync.Mutex),
	}
}

func (m *Manager) lockIteration(iterationID string) func() {
	m.locksMu.Lock()
	mu, ok := m.locks[iterationID]
	if !ok {
		mu = &sync.Mutex{}
		m.locks[iterationID] = mu
	}
	m.locksMu.Unlock()
	mu.Lock()
	return mu.Unlock
}

func isHumanActor(actor string) bool {
	trimmed := strings.TrimSpace(actor)
	if trimmed == "" {
		return false
	}
	lower := strings.ToLower(trimmed)
	switch lower {
	case "manager", "worker", "reviewer", "agent", "plugin", "system", "schedule", "recovery":
		return false
	}
	for _, prefix := range []string{"agent:", "manager:", "worker:", "reviewer:", "plugin:", "system:", "schedule:", "recovery:"} {
		if strings.HasPrefix(lower, prefix) {
			return false
		}
	}
	return true
}

func requireHumanActor(actor, action string) error {
	if !isHumanActor(actor) {
		return fmt.Errorf("%w: %s is restricted to human operators (got %q)", ErrHumanActorRequired, action, actor)
	}
	return nil
}

func requirePauseResumeActor(actor string, allowDelegatedPlugin bool, action string) error {
	if !allowDelegatedPlugin {
		return requireHumanActor(actor, action)
	}
	trimmed := strings.TrimSpace(actor)
	if !strings.HasPrefix(trimmed, "plugin:") || len(trimmed) <= len("plugin:") {
		return fmt.Errorf("%w: delegated %s requires verified plugin:<id> actor (got %q)", ErrHumanActorRequired, action, actor)
	}
	return nil
}

func newID(prefix string) string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return prefix + "_" + hex.EncodeToString(b[:])
}

// DispatchGate returns a scheduler.DispatchGate that blocks new dispatches whenever an iteration
// is paused, terminated, or deleted.
func (m *Manager) DispatchGate() scheduler.DispatchGate {
	return scheduler.NewGateFunc("lifecycle_control", func(ctx context.Context, gctx scheduler.DispatchGateContext) (scheduler.GateDecision, error) {
		if gctx.Iteration.Status != domain.IterationRunning {
			return scheduler.DenyIteration(
				"lifecycle_"+string(gctx.Iteration.Status),
				fmt.Sprintf("iteration %s is %s", gctx.Iteration.ID, gctx.Iteration.Status),
			), nil
		}
		if m.store != nil {
			if tomb, ok, err := m.store.GetTombstone(ctx, gctx.Iteration.ID); err != nil {
				return scheduler.GateDecision{}, err
			} else if ok {
				return scheduler.DenyIteration(
					"lifecycle_"+tomb.FinalAction,
					fmt.Sprintf("iteration %s has tombstone %s", gctx.Iteration.ID, tomb.FinalAction),
				), nil
			}
		}
		return scheduler.AllowDecision(), nil
	})
}

// PauseScheduling stops new task dispatches while letting in-flight execution, verification,
// and acceptance finish naturally.
func (m *Manager) PauseScheduling(ctx context.Context, req PauseRequest) (*LifecycleResult, error) {
	if err := requirePauseResumeActor(req.Actor, req.AllowDelegatedPlugin, "pause_scheduling"); err != nil {
		return nil, err
	}
	iterID := strings.TrimSpace(req.IterationID)
	if iterID == "" {
		return nil, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	unlock := m.lockIteration(iterID)
	defer unlock()

	it, err := m.loadIterationOrTombstoneError(ctx, iterID)
	if err != nil {
		return nil, err
	}
	switch it.Status {
	case domain.IterationPausedScheduling:
		rec, _, _ := m.store.GetActivePauseRecord(ctx, iterID)
		res := &LifecycleResult{
			IterationID: iterID,
			Status:      it.Status,
			Changed:     false,
			PauseID:     rec.PauseID,
		}
		if rec.PauseID != "" {
			res.PauseRecord = &rec
		}
		return res, nil
	case domain.IterationTerminated:
		return nil, ErrIterationTerminated
	case domain.IterationRunning:
		// proceed
	default:
		return nil, fmt.Errorf("%w: cannot pause_scheduling from status %s", ErrInvalidTransition, it.Status)
	}

	pauseID := newID("pause")
	opID := strings.TrimSpace(req.OperationID)
	if opID == "" {
		opID = "op-pause-sched:" + pauseID
	}
	updated, rec, err := m.store.CreatePauseRecordAndTransition(ctx, store.IterationPauseRecord{
		PauseID:     pauseID,
		IterationID: iterID,
		Mode:        domain.IterationPausedScheduling,
		Actor:       strings.TrimSpace(req.Actor),
		Reason:      strings.TrimSpace(req.Reason),
		OperationID: opID,
	}, it.Version, "evt-pause-sched:"+pauseID)
	if err != nil {
		return nil, err
	}
	return &LifecycleResult{
		IterationID: iterID,
		Status:      updated.Status,
		Changed:     true,
		PauseID:     rec.PauseID,
		PauseRecord: &rec,
	}, nil
}

type managedSessionRef struct {
	TopicID         string
	TopicKey        string
	Kind            store.PauseSessionKind
	TaskID          string
	AttemptNo       int
	VerificationNo  int
	Cwd             string
	WorktreeRelPath string
	LocalControl    string
}

func (m *Manager) listManagedSessions(ctx context.Context, iterationID string) ([]managedSessionRef, error) {
	attempts, err := m.store.ListActiveAttemptSessionsByIteration(ctx, iterationID)
	if err != nil {
		return nil, err
	}
	verifs, err := m.store.ListActiveVerificationRunsByIteration(ctx, iterationID)
	if err != nil {
		return nil, err
	}
	allReworkIvs, err := m.store.ListActiveReworkInterventions(ctx)
	if err != nil {
		return nil, err
	}
	var reworkIvs []store.ReworkIntervention
	for _, iv := range allReworkIvs {
		if iv.IterationID == iterationID {
			reworkIvs = append(reworkIvs, iv)
		}
	}
	seen := make(map[string]struct{}, len(attempts)+len(verifs)+len(reworkIvs))
	out := make([]managedSessionRef, 0, len(attempts)+len(verifs)+len(reworkIvs))
	for _, a := range attempts {
		if a.TopicID == "" {
			continue
		}
		if _, dup := seen[a.TopicID]; dup {
			continue
		}
		seen[a.TopicID] = struct{}{}
		out = append(out, managedSessionRef{
			TopicID:         a.TopicID,
			TopicKey:        a.TopicKey,
			Kind:            store.PauseSessionExecution,
			TaskID:          a.TaskID,
			AttemptNo:       a.AttemptNo,
			Cwd:             a.Cwd,
			WorktreeRelPath: a.WorktreeRelPath,
			LocalControl:    a.ControlStatus,
		})
	}
	for _, v := range verifs {
		if v.TopicID == "" {
			continue
		}
		if _, dup := seen[v.TopicID]; dup {
			continue
		}
		seen[v.TopicID] = struct{}{}
		out = append(out, managedSessionRef{
			TopicID:        v.TopicID,
			TopicKey:       v.TopicKey,
			Kind:           store.PauseSessionVerification,
			TaskID:         v.TaskID,
			AttemptNo:      v.AttemptNo,
			VerificationNo: v.VerificationNo,
			Cwd:            v.Cwd,
			LocalControl:   v.ControlStatus,
		})
	}
	for _, iv := range reworkIvs {
		if iv.TopicID == "" {
			continue
		}
		if _, dup := seen[iv.TopicID]; dup {
			continue
		}
		seen[iv.TopicID] = struct{}{}
		out = append(out, managedSessionRef{
			TopicID:   iv.TopicID,
			TopicKey:  iv.TopicKey,
			Kind:      store.PauseSessionReworkManager,
			TaskID:    iv.TaskID,
			AttemptNo: iv.InterventionNo,
		})
	}
	return out, nil
}

// PauseImmediate halts active execution and verification sessions while preserving their
// workspace, claims, and task state so Resume can continue from where they stopped.
// Sessions already paused by a human or taken over by a human are untouched and recorded as skipped.
func (m *Manager) PauseImmediate(ctx context.Context, req PauseRequest) (*LifecycleResult, error) {
	if err := requirePauseResumeActor(req.Actor, req.AllowDelegatedPlugin, "pause_immediate"); err != nil {
		return nil, err
	}
	iterID := strings.TrimSpace(req.IterationID)
	if iterID == "" {
		return nil, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	unlock := m.lockIteration(iterID)
	defer unlock()

	it, err := m.loadIterationOrTombstoneError(ctx, iterID)
	if err != nil {
		return nil, err
	}
	switch it.Status {
	case domain.IterationPausedImmediate:
		rec, _, _ := m.store.GetActivePauseRecord(ctx, iterID)
		res := &LifecycleResult{
			IterationID: iterID,
			Status:      it.Status,
			Changed:     false,
			PauseID:     rec.PauseID,
		}
		if rec.PauseID != "" {
			res.PauseRecord = &rec
		}
		return res, nil
	case domain.IterationTerminated:
		return nil, ErrIterationTerminated
	case domain.IterationRunning, domain.IterationPausedScheduling:
		// proceed
	default:
		return nil, fmt.Errorf("%w: cannot pause_immediate from status %s", ErrInvalidTransition, it.Status)
	}

	pauseID := newID("pause")
	opID := strings.TrimSpace(req.OperationID)
	if opID == "" {
		opID = "op-pause-imm:" + pauseID
	}
	reason := strings.TrimSpace(req.Reason)
	if reason == "" {
		reason = "iteration paused immediately by human"
	}

	updated, rec, err := m.store.CreatePauseRecordAndTransition(ctx, store.IterationPauseRecord{
		PauseID:     pauseID,
		IterationID: iterID,
		Mode:        domain.IterationPausedImmediate,
		Actor:       strings.TrimSpace(req.Actor),
		Reason:      reason,
		OperationID: opID,
	}, it.Version, "evt-pause-imm:"+pauseID)
	if err != nil {
		return nil, err
	}

	refs, err := m.listManagedSessions(ctx, iterID)
	if err != nil {
		return nil, err
	}

	res := &LifecycleResult{
		IterationID: iterID,
		Status:      updated.Status,
		Changed:     true,
		PauseID:     rec.PauseID,
		PauseRecord: &rec,
	}

	for _, ref := range refs {
		outcome, paused, err := m.pauseOneSession(ctx, pauseID, iterID, ref, strings.TrimSpace(req.Actor), reason)
		if err != nil {
			return nil, err
		}
		if paused {
			res.SideEffects.TopicsPaused++
		}
		res.Sessions = append(res.Sessions, outcome)
	}
	return res, nil
}

// PauseLate pauses the sessions that were still being opened when the iteration was paused at once. Called after every
// opening; it does nothing unless the iteration is paused that way.
func (m *Manager) PauseLate(ctx context.Context, iterationID string) error {
	it, err := m.store.GetIteration(ctx, iterationID)
	if err != nil || it.Status != domain.IterationPausedImmediate {
		return err
	}
	unlock := m.lockIteration(iterationID)
	defer unlock()
	rec, ok, err := m.store.GetActivePauseRecord(ctx, iterationID)
	if err != nil || !ok || rec.Mode != domain.IterationPausedImmediate {
		return err
	}
	seen, err := m.store.ListPauseSessions(ctx, rec.PauseID)
	if err != nil {
		return err
	}
	known := make(map[string]bool, len(seen))
	for _, s := range seen {
		known[s.TopicID] = true
	}
	refs, err := m.listManagedSessions(ctx, iterationID)
	if err != nil {
		return err
	}
	for _, ref := range refs {
		if known[ref.TopicID] {
			continue
		}
		if _, _, err := m.pauseOneSession(ctx, rec.PauseID, iterationID, ref, rec.Actor, rec.Reason); err != nil {
			return err
		}
	}
	return nil
}

func (m *Manager) pauseOneSession(
	ctx context.Context,
	pauseID, iterID string,
	ref managedSessionRef,
	actor, reason string,
) (SessionOutcome, bool, error) {
	preStatus := gatewayplugin.TopicControlStatus(ref.LocalControl)
	var prePausedBy gatewayplugin.TopicControlActor

	if m.topics != nil {
		topicRes, err := m.topics.GetTopic(ctx, gatewayplugin.GetTopicParams{TopicID: ref.TopicID})
		if err == nil {
			if topicRes.Topic.ControlStatus != "" {
				preStatus = topicRes.Topic.ControlStatus
			}
			prePausedBy = topicRes.Topic.PausedBy
		}
	}

	ps := store.IterationPauseSession{
		PauseID:          pauseID,
		IterationID:      iterID,
		TopicID:          ref.TopicID,
		SessionKind:      ref.Kind,
		TaskID:           ref.TaskID,
		AttemptNo:        ref.AttemptNo,
		VerificationNo:   ref.VerificationNo,
		Cwd:              ref.Cwd,
		WorktreeRelPath:  ref.WorktreeRelPath,
		PreControlStatus: string(preStatus),
		PrePausedBy:      string(prePausedBy),
	}

	switch {
	case preStatus == gatewayplugin.TopicControlStatusTakenOver:
		ps.PauseAction = store.PauseActionSkippedTakenOver
		if _, err := m.store.UpsertPauseSession(ctx, ps); err != nil {
			return SessionOutcome{}, false, err
		}
		return SessionOutcome{
			TopicID:     ref.TopicID,
			SessionKind: ref.Kind,
			TaskID:      ref.TaskID,
			Action:      string(store.PauseActionSkippedTakenOver),
			Detail:      "session is taken over by human",
		}, false, nil

	case preStatus == gatewayplugin.TopicControlStatusPaused && prePausedBy == gatewayplugin.TopicControlActorHuman:
		ps.PauseAction = store.PauseActionSkippedHumanPaused
		if _, err := m.store.UpsertPauseSession(ctx, ps); err != nil {
			return SessionOutcome{}, false, err
		}
		return SessionOutcome{
			TopicID:     ref.TopicID,
			SessionKind: ref.Kind,
			TaskID:      ref.TaskID,
			Action:      string(store.PauseActionSkippedHumanPaused),
			Detail:      "session was individually paused by human",
		}, false, nil

	case preStatus == gatewayplugin.TopicControlStatusTerminated:
		ps.PauseAction = store.PauseActionSkippedTerminated
		if _, err := m.store.UpsertPauseSession(ctx, ps); err != nil {
			return SessionOutcome{}, false, err
		}
		return SessionOutcome{
			TopicID:     ref.TopicID,
			SessionKind: ref.Kind,
			TaskID:      ref.TaskID,
			Action:      string(store.PauseActionSkippedTerminated),
			Detail:      "session already terminated",
		}, false, nil
	}

	// Before its turn is stopped: however soon the end of that turn is heard, and whatever happens until the resume, it is
	// known to be the pause's doing.
	if err := m.store.OweSessionBrief(ctx, ref.TopicKey); err != nil {
		return SessionOutcome{}, false, err
	}
	pauseOpID := fmt.Sprintf("op-iter-pause:%s:%s", pauseID, ref.TopicID)
	if m.topics != nil {
		if _, err := m.topics.ControlTopic(ctx, gatewayplugin.ControlTopicParams{
			OperationID: pauseOpID,
			TopicID:     ref.TopicID,
			Action:      gatewayplugin.TopicControlActionPause,
			Reason:      reason,
		}); err != nil {
			return SessionOutcome{}, false, fmt.Errorf("pause topic %s: %w", ref.TopicID, err)
		}
	}

	m.updateLocalSessionControl(ctx, iterID, ref, string(gatewayplugin.TopicControlStatusPaused), true, actor, pauseID)

	ps.PauseAction = store.PauseActionPaused
	ps.PauseOperationID = pauseOpID
	if _, err := m.store.UpsertPauseSession(ctx, ps); err != nil {
		return SessionOutcome{}, false, err
	}
	return SessionOutcome{
		TopicID:     ref.TopicID,
		SessionKind: ref.Kind,
		TaskID:      ref.TaskID,
		Action:      string(store.PauseActionPaused),
	}, true, nil
}

func (m *Manager) updateLocalSessionControl(
	ctx context.Context,
	iterID string,
	ref managedSessionRef,
	controlStatus string,
	paused bool,
	actor, epochID string,
) {
	switch ref.Kind {
	case store.PauseSessionExecution:
		nextState := store.SessionStateRunning
		if paused {
			nextState = store.SessionStatePaused
		}
		_, _, _ = m.store.UpdateAttemptSessionControl(
			ctx, iterID, ref.TaskID, ref.AttemptNo,
			controlStatus, nextState, "",
			fmt.Sprintf("evt-lc-ctrl:%s:%s:%s", epochID, ref.TopicID, controlStatus),
			actor,
		)
	case store.PauseSessionVerification:
		nextOutcome := store.VerificationRunning
		if paused {
			nextOutcome = store.VerificationPaused
		}
		_, _ = m.store.UpdateVerificationControl(
			ctx, iterID, ref.TaskID, ref.VerificationNo,
			controlStatus, nextOutcome, "", actor,
		)
	}
}

// Resume restores a paused iteration to running. For immediate pauses, it inspects live
// gateway state first and resumes ONLY sessions paused by this iteration pause, leaving
// individually human-paused or human-taken-over sessions untouched.
func (m *Manager) Resume(ctx context.Context, req ResumeRequest) (*LifecycleResult, error) {
	if err := requirePauseResumeActor(req.Actor, req.AllowDelegatedPlugin, "resume"); err != nil {
		return nil, err
	}
	iterID := strings.TrimSpace(req.IterationID)
	if iterID == "" {
		return nil, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	unlock := m.lockIteration(iterID)
	defer unlock()

	it, err := m.loadIterationOrTombstoneError(ctx, iterID)
	if err != nil {
		return nil, err
	}
	switch it.Status {
	case domain.IterationRunning:
		return &LifecycleResult{
			IterationID: iterID,
			Status:      it.Status,
			Changed:     false,
		}, nil
	case domain.IterationTerminated:
		return nil, ErrIterationTerminated
	case domain.IterationPausedScheduling, domain.IterationPausedImmediate:
		// proceed
	default:
		return nil, fmt.Errorf("%w: cannot resume from status %s", ErrInvalidTransition, it.Status)
	}

	opID := strings.TrimSpace(req.OperationID)
	if opID == "" {
		opID = "op-resume:" + newID("res")
	}
	reason := strings.TrimSpace(req.Reason)
	if reason == "" {
		reason = "iteration resumed by human"
	}

	res := &LifecycleResult{
		IterationID: iterID,
		Changed:     true,
	}

	activePause, hasPause, err := m.store.GetActivePauseRecord(ctx, iterID)
	if err != nil {
		return nil, err
	}
	if hasPause {
		res.PauseID = activePause.PauseID
	}

	if it.Status == domain.IterationPausedImmediate && hasPause {
		sessions, err := m.store.ListPauseSessions(ctx, activePause.PauseID)
		if err != nil {
			return nil, err
		}
		for _, ps := range sessions {
			if ps.PauseAction != store.PauseActionPaused {
				// Never touch sessions that were already human-paused, taken_over, or terminated.
				res.Sessions = append(res.Sessions, SessionOutcome{
					TopicID:     ps.TopicID,
					SessionKind: ps.SessionKind,
					TaskID:      ps.TaskID,
					Action:      string(store.ResumeActionLeftToHuman),
					Detail:      "not paused by iteration (" + string(ps.PauseAction) + ")",
				})
				continue
			}
			if ps.ResumeAction != store.ResumeActionNone {
				continue
			}
			outcome, resumed, continued, err := m.resumeOneSession(ctx, ps, strings.TrimSpace(req.Actor), reason)
			if err != nil {
				return nil, err
			}
			if resumed {
				res.SideEffects.TopicsResumed++
			}
			if continued {
				res.SideEffects.ContinueMessages++
			}
			res.Sessions = append(res.Sessions, outcome)
		}
	}

	updated, err := m.store.CompleteResumeAndTransition(
		ctx, iterID, it.Version, activePause.PauseID,
		strings.TrimSpace(req.Actor), reason, opID, "evt-resume:"+opID,
	)
	if err != nil {
		return nil, err
	}
	res.Status = updated.Status

	if m.scheduler != nil {
		if _, wErr := m.scheduler.Wake(ctx, scheduler.WakeRequest{
			IterationID: iterID,
			Reason:      "iteration_resumed",
		}); wErr == nil {
			res.SideEffects.SchedulerWakes++
		}
	}

	return res, nil
}

func (m *Manager) resumeOneSession(
	ctx context.Context,
	ps store.IterationPauseSession,
	actor, reason string,
) (SessionOutcome, bool, bool, error) {
	// 1. Check local completion state first so we never wake an already-finished attempt/verification.
	if m.isLocalSessionTerminalOrSubmitted(ctx, ps) {
		ps.ResumeAction = store.ResumeActionAlreadyFinished
		_, _ = m.store.UpsertPauseSession(ctx, ps)
		return SessionOutcome{
			TopicID:     ps.TopicID,
			SessionKind: ps.SessionKind,
			TaskID:      ps.TaskID,
			Action:      string(store.ResumeActionAlreadyFinished),
		}, false, false, nil
	}

	// 2. Inspect live gateway topic state before resuming ("恢复先查现场").
	var topicRes gatewayplugin.GetTopicResult
	hasLive := false
	if m.topics != nil {
		tr, err := m.topics.GetTopic(ctx, gatewayplugin.GetTopicParams{TopicID: ps.TopicID})
		if err == nil {
			topicRes = tr
			hasLive = true
		}
	}

	if hasLive {
		switch topicRes.Topic.ControlStatus {
		case gatewayplugin.TopicControlStatusTakenOver:
			ps.ResumeAction = store.ResumeActionLeftToHuman
			_, _ = m.store.UpsertPauseSession(ctx, ps)
			return SessionOutcome{
				TopicID:     ps.TopicID,
				SessionKind: ps.SessionKind,
				TaskID:      ps.TaskID,
				Action:      string(store.ResumeActionLeftToHuman),
				Detail:      "session was taken over by human during pause",
			}, false, false, nil
		case gatewayplugin.TopicControlStatusPaused:
			if topicRes.Topic.PausedBy == gatewayplugin.TopicControlActorHuman {
				ps.ResumeAction = store.ResumeActionLeftToHuman
				_, _ = m.store.UpsertPauseSession(ctx, ps)
				return SessionOutcome{
					TopicID:     ps.TopicID,
					SessionKind: ps.SessionKind,
					TaskID:      ps.TaskID,
					Action:      string(store.ResumeActionLeftToHuman),
					Detail:      "session is paused by human",
				}, false, false, nil
			}
		case gatewayplugin.TopicControlStatusTerminated:
			ps.ResumeAction = store.ResumeActionAlreadyTerminated
			_, _ = m.store.UpsertPauseSession(ctx, ps)
			return SessionOutcome{
				TopicID:     ps.TopicID,
				SessionKind: ps.SessionKind,
				TaskID:      ps.TaskID,
				Action:      string(store.ResumeActionAlreadyTerminated),
			}, false, false, nil
		}
	}

	// 3. Resume the gateway topic if paused by plugin.
	resumed := false
	resumeOpID := fmt.Sprintf("op-iter-resume:%s:%s", ps.PauseID, ps.TopicID)
	if m.topics != nil && (!hasLive || topicRes.Topic.ControlStatus == gatewayplugin.TopicControlStatusPaused) {
		if _, err := m.topics.ControlTopic(ctx, gatewayplugin.ControlTopicParams{
			OperationID: resumeOpID,
			TopicID:     ps.TopicID,
			Action:      gatewayplugin.TopicControlActionResume,
			Reason:      reason,
		}); err != nil {
			return SessionOutcome{}, false, false, fmt.Errorf("resume topic %s: %w", ps.TopicID, err)
		}
		resumed = true
		ps.ResumeOperationID = resumeOpID
	}

	m.updateLocalSessionControl(ctx, ps.IterationID, managedSessionRef{
		TopicID:        ps.TopicID,
		Kind:           ps.SessionKind,
		TaskID:         ps.TaskID,
		AttemptNo:      ps.AttemptNo,
		VerificationNo: ps.VerificationNo,
	}, string(gatewayplugin.TopicControlStatusActive), false, actor, ps.PauseID+"-resume")

	// 4. If the interrupted turn is no longer busy and no receipt/verdict was submitted yet,
	// send a single idempotent continuation prompt into the SAME topic (never opening a new session).
	// Where that cannot be done now, the session is still owed its brief, and its next reconcile sends it: the stopped turn
	// is winding down, the permission is gone (sending would put a card up), or everything is paused by the main topic.
	continued := false
	if m.topics != nil && (!hasLive || !topicRes.Topic.Busy && !topicRes.Topic.PausedAll) && m.allowed(ctx, ps.IterationID) {
		contOpID := fmt.Sprintf("op-iter-continue:%s:%s", ps.PauseID, ps.TopicID)
		purpose := "work"
		switch ps.SessionKind {
		case store.PauseSessionVerification:
			purpose = "review"
		case store.PauseSessionReworkManager:
			purpose = "plan"
		}
		grant := m.store.ResolveIterationGrant(ctx, ps.IterationID, "", "", purpose)
		sent, err := m.topics.SendTopicMessage(ctx, gatewayplugin.SendTopicMessageParams{
			OperationID: contOpID,
			TopicID:     ps.TopicID,
			Text:        m.continuePrompt(ctx, ps),
			GrantID:     grant.GrantID,
			ScopeID:     grant.ScopeID,
			Purpose:     grant.Purpose,
		})
		if err == nil {
			if err := m.heard(ctx, ps, sent.TurnID); err != nil {
				return SessionOutcome{}, resumed, true, err
			}
			continued = true
			ps.ContinueOperationID = contOpID
		}
	}
	ps.ResumeAction = store.ResumeActionResumed
	if continued {
		ps.ResumeAction = store.ResumeActionResumedAndContinued
	}

	if _, err := m.store.UpsertPauseSession(ctx, ps); err != nil {
		return SessionOutcome{}, resumed, continued, err
	}
	return SessionOutcome{
		TopicID:     ps.TopicID,
		SessionKind: ps.SessionKind,
		TaskID:      ps.TaskID,
		Action:      string(ps.ResumeAction),
	}, resumed, continued, nil
}

func (m *Manager) isLocalSessionTerminalOrSubmitted(ctx context.Context, ps store.IterationPauseSession) bool {
	switch ps.SessionKind {
	case store.PauseSessionExecution:
		sess, err := m.store.GetAttemptSession(ctx, ps.IterationID, ps.TaskID, ps.AttemptNo)
		if err != nil {
			return true
		}
		return sess.State.IsTerminal() || sess.ReceiptID != ""
	case store.PauseSessionVerification:
		run, err := m.store.GetVerificationRun(ctx, ps.IterationID, ps.TaskID, ps.VerificationNo)
		if err != nil {
			return true
		}
		return run.Outcome.IsTerminal() || run.VerdictID != ""
	case store.PauseSessionReworkManager:
		iv, err := m.store.GetReworkIntervention(ctx, ps.IterationID, ps.TaskID, ps.AttemptNo)
		if err != nil {
			return true
		}
		return iv.State.IsTerminal() || iv.DecisionID != ""
	default:
		return false
	}
}

// heard puts down that the session has its brief again, and the turn it got it in.
func (m *Manager) heard(ctx context.Context, ps store.IterationPauseSession, turnID string) error {
	if err := m.store.PaySessionBrief(ctx, m.topicKey(ctx, ps)); err != nil {
		return err
	}
	var err error
	switch ps.SessionKind {
	case store.PauseSessionExecution:
		_, err = m.store.BindAttemptSessionTopic(ctx, ps.IterationID, ps.TaskID, ps.AttemptNo, ps.TopicID, turnID, "", "system:lifecycle")
	case store.PauseSessionVerification:
		_, err = m.store.BindVerificationTopic(ctx, ps.IterationID, ps.TaskID, ps.VerificationNo, ps.TopicID, turnID, "", "system:lifecycle")
	}
	return err
}

func (m *Manager) topicKey(ctx context.Context, ps store.IterationPauseSession) string {
	switch ps.SessionKind {
	case store.PauseSessionVerification:
		if run, err := m.store.GetVerificationRun(ctx, ps.IterationID, ps.TaskID, ps.VerificationNo); err == nil {
			return run.TopicKey
		}
	case store.PauseSessionReworkManager:
		if iv, err := m.store.GetReworkIntervention(ctx, ps.IterationID, ps.TaskID, ps.AttemptNo); err == nil {
			return iv.TopicKey
		}
	default:
		if sess, err := m.store.GetAttemptSession(ctx, ps.IterationID, ps.TaskID, ps.AttemptNo); err == nil {
			return sess.TopicKey
		}
	}
	return ""
}

// continuePrompt is what a session hears after an immediate pause. It has the whole brief in it: a session paused in
// its first moments never got it, and nobody can tell how much one that was cut off still knows.
func (m *Manager) continuePrompt(ctx context.Context, ps store.IterationPauseSession) string {
	var b strings.Builder
	b.WriteString("Iteration has resumed after an immediate pause. ")
	b.WriteString("First inspect the preserved workspace and existing files/progress, then continue from where you stopped without redoing already completed work.")
	if ps.Cwd != "" {
		b.WriteString("\nWorkspace: ")
		b.WriteString(ps.Cwd)
	}
	switch ps.SessionKind {
	case store.PauseSessionVerification:
		b.WriteString("\nWhen verification is complete, submit your verdict using the bound verification tool.")
	case store.PauseSessionReworkManager:
		b.WriteString("\nWhen finished, submit your intervention decision using the bound submit_rework_intervention tool.")
	default:
		b.WriteString("\nWhen finished, submit your structured result using the bound submit_result tool.")
	}
	if brief := m.brief(ctx, m.topicKey(ctx, ps)); brief != "" {
		b.WriteString("\n\nThis is what you were asked to do:\n\n")
		b.WriteString(brief)
	}
	return b.String()
}

// RequestConfirmation creates a single-use human confirmation for terminating or deleting an iteration.
// When a gateway ui.cards client and topicId are available, it also posts a danger confirmation card.
func (m *Manager) RequestConfirmation(ctx context.Context, req ConfirmRequest) (*ConfirmationResult, error) {
	if err := requireHumanActor(req.Actor, "request_"+string(req.Action)); err != nil {
		return nil, err
	}
	iterID := strings.TrimSpace(req.IterationID)
	if iterID == "" {
		return nil, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	if !req.Action.Valid() {
		return nil, fmt.Errorf("%w: invalid action %q", ErrInvalidInput, req.Action)
	}

	unlock := m.lockIteration(iterID)
	defer unlock()

	it, err := m.loadIterationOrTombstoneError(ctx, iterID)
	if err != nil {
		return nil, err
	}
	if req.Action == store.ConfirmActionTerminate && it.Status == domain.IterationTerminated {
		return nil, ErrIterationTerminated
	}

	ttl := DefaultConfirmationTTL
	if req.TTLSeconds > 0 {
		ttl = time.Duration(req.TTLSeconds) * time.Second
	}
	now := m.now()
	confirmID := newID("confirm")
	opID := strings.TrimSpace(req.OperationID)
	if opID == "" {
		opID = "op-confirm:" + confirmID
	}

	c, err := m.store.CreateConfirmation(ctx, store.IterationConfirmation{
		ConfirmationID: confirmID,
		IterationID:    iterID,
		Action:         req.Action,
		Actor:          strings.TrimSpace(req.Actor),
		Reason:         strings.TrimSpace(req.Reason),
		OperationID:    opID,
		RequestedAt:    now.UnixMilli(),
		ExpiresAt:      now.Add(ttl).UnixMilli(),
	})
	if err != nil {
		return nil, err
	}

	cardPosted := false
	if m.cards != nil && strings.TrimSpace(req.TopicID) != "" {
		zh := m.locale != nil && m.locale() == "zh-CN"
		title := fmt.Sprintf("Confirm %s iteration %s", req.Action, iterID)
		body := "Terminating stops all active sessions, queued tasks, and scheduled triggers, reclaims managed worktrees, and preserves results and records."
		rows := []gatewayplugin.CardRow{
			{Label: "Iteration", Value: iterID},
			{Label: "Action", Value: string(req.Action)},
			{Label: "Current Status", Value: string(it.Status)},
		}
		actions := []gatewayplugin.CardAction{
			{ID: "confirm", Label: "Confirm " + string(req.Action), Style: gatewayplugin.CardActionDanger},
			{ID: "cancel", Label: "Cancel", Style: gatewayplugin.CardActionSecondary},
		}
		if req.Action == store.ConfirmActionDelete {
			body = "Deleting first terminates the iteration, then purges its long-term memory and removes the iteration record. This cannot be undone."
		}
		if zh {
			actionZh := "终止"
			if req.Action == store.ConfirmActionDelete {
				actionZh = "删除"
			}
			title = fmt.Sprintf("确认%s迭代 %s", actionZh, iterID)
			if req.Action == store.ConfirmActionDelete {
				body = "删除会先终止迭代，再清理它的长期记忆并移除迭代记录，操作不可撤销。"
			} else {
				body = "终止会停止所有运行中的会话、排队任务和定时触发器，回收托管工作树，并保留成果与记录。"
			}
			rows = []gatewayplugin.CardRow{
				{Label: "迭代", Value: iterID},
				{Label: "操作", Value: actionZh},
				{Label: "当前状态", Value: string(it.Status)},
			}
			actions = []gatewayplugin.CardAction{
				{ID: "confirm", Label: "确认" + actionZh, Style: gatewayplugin.CardActionDanger},
				{ID: "cancel", Label: "取消", Style: gatewayplugin.CardActionSecondary},
			}
		}
		cardRes, cardErr := m.cards.PostCard(ctx, gatewayplugin.PostCardParams{
			OperationID: "op-card:" + confirmID,
			TopicID:     strings.TrimSpace(req.TopicID),
			CardKey:     "iter-confirm:" + confirmID,
			Title:       title,
			Body:        body,
			Tone:        gatewayplugin.CardToneDanger,
			Rows:        rows,
			Actions:     actions,
		})
		if cardErr == nil && cardRes.Card.CardID != "" {
			cardPosted = true
			c.CardID = cardRes.Card.CardID
			_ = m.store.UpdateConfirmationCardID(ctx, confirmID, cardRes.Card.CardID)
		} else if cardErr != nil {
			fmt.Fprintf(m.logger, "[iteration] post confirmation card failed (iteration=%s topic=%s cardKey=iter-confirm:%s): %v\n", iterID, strings.TrimSpace(req.TopicID), confirmID, cardErr)
		}
	}

	return &ConfirmationResult{
		Confirmation: c,
		CardPosted:   cardPosted,
	}, nil
}

// CancelConfirmation cancels a pending confirmation request.
func (m *Manager) CancelConfirmation(ctx context.Context, confirmationID, actor string) (store.IterationConfirmation, error) {
	if err := requireHumanActor(actor, "cancel_confirmation"); err != nil {
		return store.IterationConfirmation{}, err
	}
	c, err := m.store.CancelConfirmation(ctx, strings.TrimSpace(confirmationID), strings.TrimSpace(actor))
	if err != nil {
		return store.IterationConfirmation{}, err
	}
	if m.cards != nil && c.CardID != "" {
		_, _ = m.cards.CloseCard(ctx, gatewayplugin.CloseCardParams{
			OperationID: "op-card-close:" + c.ConfirmationID,
			CardID:      c.CardID,
			State:       gatewayplugin.CardStateDismissed,
			StatusText:  "Cancelled by " + strings.TrimSpace(actor),
		})
	}
	return c, nil
}

// Terminate permanently stops an iteration after verifying a single-use human confirmation.
// Active sessions, queued tasks, and scheduled/recovery triggers are stopped; managed worktrees
// are reclaimed per C2 rules; results, artifacts, and records are preserved; late results are rejected.
func (m *Manager) Terminate(ctx context.Context, req TerminateRequest) (*LifecycleResult, error) {
	if err := requireHumanActor(req.Actor, "terminate"); err != nil {
		return nil, err
	}
	iterID := strings.TrimSpace(req.IterationID)
	if iterID == "" {
		return nil, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	unlock := m.lockIteration(iterID)
	defer unlock()

	it, err := m.loadIterationOrTombstoneError(ctx, iterID)
	if err != nil {
		return nil, err
	}
	if it.Status == domain.IterationTerminated {
		tomb, hasTomb, _ := m.store.GetTombstone(ctx, iterID)
		out := &LifecycleResult{
			IterationID: iterID,
			Status:      domain.IterationTerminated,
			Changed:     false,
		}
		if hasTomb {
			out.Tombstone = &tomb
		}
		return out, nil
	}

	confirmID := strings.TrimSpace(req.ConfirmationID)
	if !req.Confirmed || confirmID == "" {
		return nil, fmt.Errorf("%w: terminating iteration %q requires human confirmation", ErrConfirmationRequired, iterID)
	}
	conf, expired, err := m.store.ConsumeConfirmation(ctx, confirmID, iterID, store.ConfirmActionTerminate, strings.TrimSpace(req.Actor))
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) || errors.Is(err, domain.ErrInvalidInput) || errors.Is(err, domain.ErrVersionConflict) {
			return nil, fmt.Errorf("%w: %v", ErrConfirmationInvalid, err)
		}
		return nil, err
	}
	if expired {
		return nil, ErrConfirmationExpired
	}

	opID := strings.TrimSpace(req.OperationID)
	if opID == "" {
		opID = "op-term:" + confirmID
	}
	reason := strings.TrimSpace(req.Reason)
	if reason == "" {
		reason = conf.Reason
	}
	if reason == "" {
		reason = "iteration terminated by human"
	}

	res, err := m.executeTerminateLocked(ctx, iterID, strings.TrimSpace(req.Actor), reason, opID)
	if err != nil {
		return nil, err
	}
	res.ConfirmationID = confirmID

	if m.cards != nil && conf.CardID != "" {
		_, _ = m.cards.CloseCard(ctx, gatewayplugin.CloseCardParams{
			OperationID: "op-card-resolve:" + confirmID,
			CardID:      conf.CardID,
			State:       gatewayplugin.CardStateResolved,
			StatusText:  "Iteration terminated by " + strings.TrimSpace(req.Actor),
		})
	}
	return res, nil
}

func (m *Manager) executeTerminateLocked(
	ctx context.Context,
	iterID, actor, reason, opID string,
) (*LifecycleResult, error) {
	// Collect active resources before DB state transition so nothing is missed.
	attempts, err := m.store.ListActiveAttemptSessionsByIteration(ctx, iterID)
	if err != nil {
		return nil, err
	}
	verifs, err := m.store.ListActiveVerificationRunsByIteration(ctx, iterID)
	if err != nil {
		return nil, err
	}
	schedRules, err := m.store.ListScheduleRules(ctx, iterID)
	if err != nil {
		return nil, err
	}
	dispatchCfg, hasDispatchCfg, err := m.store.GetDispatchConfig(ctx, iterID)
	if err != nil {
		return nil, err
	}

	var effects SideEffects
	var sessionOutcomes []SessionOutcome

	// 1. Mark active attempt sessions stopped and active verification runs invalidated first
	// so any concurrent late submit_result / submit_verdict is rejected immediately.
	topicsToStop := make([]managedSessionRef, 0, len(attempts)+len(verifs))
	seenTopic := make(map[string]struct{}, len(attempts)+len(verifs))

	for _, a := range attempts {
		_, _, _ = m.store.FinishAttemptSession(
			ctx, a.IterationID, a.TaskID, a.AttemptNo,
			store.SessionStateStopped, domain.AttemptCancelled,
			"iteration_terminated", reason,
			fmt.Sprintf("evt-term-sess:%s:%s:a%d", a.IterationID, a.TaskID, a.AttemptNo),
			actor,
		)
		if a.TopicID != "" {
			if _, ok := seenTopic[a.TopicID]; !ok {
				seenTopic[a.TopicID] = struct{}{}
				topicsToStop = append(topicsToStop, managedSessionRef{
					TopicID:      a.TopicID,
					Kind:         store.PauseSessionExecution,
					TaskID:       a.TaskID,
					AttemptNo:    a.AttemptNo,
					LocalControl: a.ControlStatus,
				})
			}
		}
	}

	for _, v := range verifs {
		_, _, _ = m.store.InvalidateVerificationRun(
			ctx, v.IterationID, v.TaskID, v.VerificationNo,
			"iteration_terminated", actor,
		)
		if v.TopicID != "" {
			if _, ok := seenTopic[v.TopicID]; !ok {
				seenTopic[v.TopicID] = struct{}{}
				topicsToStop = append(topicsToStop, managedSessionRef{
					TopicID:        v.TopicID,
					Kind:           store.PauseSessionVerification,
					TaskID:         v.TaskID,
					VerificationNo: v.VerificationNo,
					LocalControl:   v.ControlStatus,
				})
			}
		}
	}

	if allIvs, ivErr := m.store.ListActiveReworkInterventions(ctx); ivErr == nil {
		for _, iv := range allIvs {
			if iv.IterationID != iterID {
				continue
			}
			_, _ = m.store.FinishReworkIntervention(ctx, iv.IterationID, iv.TaskID, iv.InterventionNo, store.InterventionFailed, "", "", "{}", "iteration_terminated")
			if iv.PlannerSessionID != "" && iv.PlannerLeaseToken != "" {
				_, _ = m.store.ReleasePlannerLease(ctx, iv.IterationID, iv.PlannerSessionID, iv.PlannerLeaseToken)
			}
			if iv.TopicID != "" {
				if _, ok := seenTopic[iv.TopicID]; !ok {
					seenTopic[iv.TopicID] = struct{}{}
					topicsToStop = append(topicsToStop, managedSessionRef{
						TopicID:   iv.TopicID,
						Kind:      store.PauseSessionReworkManager,
						TaskID:    iv.TaskID,
						AttemptNo: iv.InterventionNo,
					})
				}
			}
		}
	}

	// 2. Revoke bound tools and terminate gateway topics (respecting B3 human takeover ownership).
	if m.topics != nil {
		for _, ref := range topicsToStop {
			if _, err := m.topics.SetTopicTools(ctx, gatewayplugin.SetTopicToolsParams{
				OperationID: fmt.Sprintf("op-iter-term-tools:%s:%s", iterID, ref.TopicID),
				TopicID:     ref.TopicID,
				Tools:       []string{},
			}); err == nil {
				effects.ToolsRevoked++
			}

			ctrlStatus := gatewayplugin.TopicControlStatus(ref.LocalControl)
			if tr, err := m.topics.GetTopic(ctx, gatewayplugin.GetTopicParams{TopicID: ref.TopicID}); err == nil && tr.Topic.ControlStatus != "" {
				ctrlStatus = tr.Topic.ControlStatus
			}
			if ctrlStatus == gatewayplugin.TopicControlStatusTakenOver {
				sessionOutcomes = append(sessionOutcomes, SessionOutcome{
					TopicID:     ref.TopicID,
					SessionKind: ref.Kind,
					TaskID:      ref.TaskID,
					Action:      "skipped_taken_over",
					Detail:      "topic is taken over by human; marked stopped locally",
				})
				continue
			}
			if ctrlStatus == gatewayplugin.TopicControlStatusTerminated {
				sessionOutcomes = append(sessionOutcomes, SessionOutcome{
					TopicID:     ref.TopicID,
					SessionKind: ref.Kind,
					TaskID:      ref.TaskID,
					Action:      "already_terminated",
				})
				continue
			}

			if _, err := m.topics.ControlTopic(ctx, gatewayplugin.ControlTopicParams{
				OperationID: fmt.Sprintf("op-iter-term-ctrl:%s:%s", iterID, ref.TopicID),
				TopicID:     ref.TopicID,
				Action:      gatewayplugin.TopicControlActionTerminate,
				Reason:      reason,
			}); err == nil {
				effects.TopicsTerminated++
				sessionOutcomes = append(sessionOutcomes, SessionOutcome{
					TopicID:     ref.TopicID,
					SessionKind: ref.Kind,
					TaskID:      ref.TaskID,
					Action:      "terminated",
				})
			}
		}
	}

	// 3. Stop all gateway triggers belonging to this iteration (schedule rules + recovery triggers).
	if m.triggers != nil {
		deletedKeys := make(map[string]struct{})
		for _, rule := range schedRules {
			key := rule.TriggerKey
			if key == "" {
				key = sources.ScheduleTriggerKey(iterID, rule.ID)
			}
			if _, ok := deletedKeys[key]; ok {
				continue
			}
			if delRes, err := m.triggers.DeleteTrigger(ctx, gatewayplugin.MutateTriggerParams{
				OperationID: fmt.Sprintf("op-iter-term-trig:%s:%s", iterID, key),
				Key:         key,
			}); err == nil && delRes.Deleted {
				effects.TriggersDeleted++
			}
			deletedKeys[key] = struct{}{}
		}
		if listRes, err := m.triggers.ListTriggers(ctx, gatewayplugin.ListTriggersParams{}); err == nil {
			schedPrefix := fmt.Sprintf("iter:%s:", iterID)
			recPrefix := fmt.Sprintf("recovery:%s:", iterID)
			for _, trig := range listRes.Triggers {
				if !strings.HasPrefix(trig.Key, schedPrefix) && !strings.HasPrefix(trig.Key, recPrefix) {
					continue
				}
				if _, ok := deletedKeys[trig.Key]; ok {
					continue
				}
				if delRes, err := m.triggers.DeleteTrigger(ctx, gatewayplugin.MutateTriggerParams{
					OperationID: fmt.Sprintf("op-iter-term-trig:%s:%s", iterID, trig.Key),
					Key:         trig.Key,
				}); err == nil && delRes.Deleted {
					effects.TriggersDeleted++
				}
				deletedKeys[trig.Key] = struct{}{}
			}
		}
	}

	// 4. Atomically persist terminated state, cancel queued/active tasks, release claims, disable rules, record tombstone.
	dbRes, err := m.store.TerminateIterationTx(ctx, iterID, actor, reason, opID, "evt-term:"+opID)
	if err != nil {
		return nil, err
	}
	effects.ClaimsReleased += dbRes.ClaimsReleased
	effects.TasksCancelled += dbRes.TasksCancelled

	// 5. Reclaim all active managed worktrees per C2 safety rules BEFORE revoking workspace grant.
	if m.worktrees != nil {
		wts, wtErr := m.worktrees.List(ctx, iterID)
		if wtErr == nil {
			for _, wt := range wts {
				if wt.Status == store.WorktreeStatusReclaimed {
					continue
				}
				if _, rErr := m.worktrees.Reclaim(ctx, worktree.ReclaimInput{
					IterationID: iterID,
					TaskID:      wt.TaskID,
					AttemptNo:   wt.AttemptNo,
				}); rErr == nil {
					effects.WorktreesReclaimed++
				}
			}
		}
	}

	// 5b. Clean up any temporary landing merge worktrees (and serialize with in-flight merge)
	// BEFORE revoking workspace scope grant.
	if m.landing != nil {
		effects.WorktreesReclaimed += m.landing.CleanupIterationMergeWorktrees(ctx, iterID)
	}

	// 6. Revoke startup scope grant after worktrees have been reclaimed.
	if m.grants != nil && hasDispatchCfg && strings.TrimSpace(dispatchCfg.GrantID) != "" {
		if gRes, err := m.grants.RevokeScopeGrant(ctx, gatewayplugin.RevokeScopeGrantParams{
			OperationID: fmt.Sprintf("op-iter-term-grant:%s:%s", iterID, dispatchCfg.GrantID),
			GrantID:     dispatchCfg.GrantID,
		}); err == nil && gRes.Revoked {
			effects.GrantsRevoked++
		}
	}

	effectsBytes, _ := json.Marshal(effects)
	_ = m.store.UpdateTombstoneEffects(ctx, iterID, string(effectsBytes))
	tomb, hasTomb, _ := m.store.GetTombstone(ctx, iterID)

	res := &LifecycleResult{
		IterationID: iterID,
		Status:      domain.IterationTerminated,
		Changed:     dbRes.Changed,
		SideEffects: effects,
		Sessions:    sessionOutcomes,
	}
	if hasTomb {
		res.Tombstone = &tomb
	}
	return res, nil
}

// Delete terminates an iteration (if not already terminated), purges its long-term memory via C9b,
// and removes the iteration from iteration.db, requiring human confirmation.
func (m *Manager) Delete(ctx context.Context, req DeleteRequest) (*LifecycleResult, error) {
	if err := requireHumanActor(req.Actor, "delete"); err != nil {
		return nil, err
	}
	iterID := strings.TrimSpace(req.IterationID)
	if iterID == "" {
		return nil, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	unlock := m.lockIteration(iterID)
	defer unlock()

	// Idempotent replay when already deleted with the same operationId.
	if tomb, ok, err := m.store.GetTombstone(ctx, iterID); err != nil {
		return nil, err
	} else if ok && tomb.FinalAction == "deleted" {
		if req.OperationID != "" && tomb.OperationID == strings.TrimSpace(req.OperationID) {
			return &LifecycleResult{
				IterationID: iterID,
				Deleted:     true,
				Changed:     false,
				Tombstone:   &tomb,
			}, nil
		}
		return nil, ErrAlreadyDeleted
	}

	it, err := m.store.GetIteration(ctx, iterID)
	if err != nil {
		return nil, err
	}

	confirmID := strings.TrimSpace(req.ConfirmationID)
	if !req.Confirmed || confirmID == "" {
		return nil, fmt.Errorf("%w: deleting iteration %q requires human confirmation", ErrConfirmationRequired, iterID)
	}
	conf, expired, err := m.store.ConsumeConfirmation(ctx, confirmID, iterID, store.ConfirmActionDelete, strings.TrimSpace(req.Actor))
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) || errors.Is(err, domain.ErrInvalidInput) || errors.Is(err, domain.ErrVersionConflict) {
			return nil, fmt.Errorf("%w: %v", ErrConfirmationInvalid, err)
		}
		return nil, err
	}
	if expired {
		return nil, ErrConfirmationExpired
	}

	opID := strings.TrimSpace(req.OperationID)
	if opID == "" {
		opID = "op-del:" + confirmID
	}
	reason := strings.TrimSpace(req.Reason)
	if reason == "" {
		reason = conf.Reason
	}
	if reason == "" {
		reason = "iteration deleted by human"
	}

	var totalEffects SideEffects
	var sessions []SessionOutcome

	// 1. Terminate first if not already terminated.
	if it.Status != domain.IterationTerminated {
		termRes, err := m.executeTerminateLocked(ctx, iterID, strings.TrimSpace(req.Actor), reason, opID+":term")
		if err != nil {
			return nil, err
		}
		totalEffects.add(termRes.SideEffects)
		sessions = termRes.Sessions
	}

	// 2. Purge iteration long-term memory (C9b).
	memoryPurged := false
	if m.memory != nil {
		if _, err := m.memory.PurgeIteration(ctx, itermemory.PurgeIterationRequest{
			IterationID: iterID,
			Actor:       itermemory.ActorHuman,
		}); err != nil {
			return nil, fmt.Errorf("purge iteration memory: %w", err)
		}
		memoryPurged = true
		totalEffects.MemoryPurged = 1
	}

	// 3. Delete iteration row (cascades child records) and write deleted tombstone.
	effectsBytes, _ := json.Marshal(totalEffects)
	deleted, err := m.store.DeleteIterationTx(ctx, iterID, strings.TrimSpace(req.Actor), reason, opID, memoryPurged, string(effectsBytes))
	if err != nil {
		return nil, err
	}
	tomb, hasTomb, _ := m.store.GetTombstone(ctx, iterID)

	if m.cards != nil && conf.CardID != "" {
		_, _ = m.cards.CloseCard(ctx, gatewayplugin.CloseCardParams{
			OperationID: "op-card-resolve:" + confirmID,
			CardID:      conf.CardID,
			State:       gatewayplugin.CardStateResolved,
			StatusText:  "Iteration deleted by " + strings.TrimSpace(req.Actor),
		})
	}

	res := &LifecycleResult{
		IterationID:    iterID,
		Deleted:        deleted,
		Changed:        deleted,
		ConfirmationID: confirmID,
		SideEffects:    totalEffects,
		Sessions:       sessions,
	}
	if hasTomb {
		res.Tombstone = &tomb
	}
	return res, nil
}

// HandleCardEvent processes gateway ui.cards action events for terminate/delete confirmation cards.
func (m *Manager) HandleCardEvent(ctx context.Context, ev gatewayplugin.PluginEvent) (bool, error) {
	if ev.Type != gatewayplugin.CardEventAction {
		return false, nil
	}
	var data gatewayplugin.CardActionEventData
	if err := json.Unmarshal(ev.Data, &data); err != nil {
		return false, nil
	}
	if data.CardID == "" {
		return false, nil
	}
	conf, err := m.store.GetConfirmationByCardID(ctx, data.CardID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return false, nil
		}
		return false, err
	}
	actor := strings.TrimSpace(data.Actor.UserID)
	if actor == "" {
		actor = "human"
	}

	switch data.ActionID {
	case "cancel":
		_, err := m.CancelConfirmation(ctx, conf.ConfirmationID, actor)
		return true, err
	case "confirm":
		if conf.Action == store.ConfirmActionDelete {
			_, err := m.Delete(ctx, DeleteRequest{
				IterationID:    conf.IterationID,
				Actor:          actor,
				Reason:         conf.Reason,
				ConfirmationID: conf.ConfirmationID,
				Confirmed:      true,
				OperationID:    "op-card-confirm:" + conf.ConfirmationID,
			})
			return true, err
		}
		_, err := m.Terminate(ctx, TerminateRequest{
			IterationID:    conf.IterationID,
			Actor:          actor,
			Reason:         conf.Reason,
			ConfirmationID: conf.ConfirmationID,
			Confirmed:      true,
			OperationID:    "op-card-confirm:" + conf.ConfirmationID,
		})
		return true, err
	default:
		return false, nil
	}
}

// Status returns the current lifecycle state, active pause tracking, pending confirmations,
// and tombstone (if terminated or deleted) for an iteration.
func (m *Manager) Status(ctx context.Context, iterationID string) (*LifecycleStatus, error) {
	iterID := strings.TrimSpace(iterationID)
	if iterID == "" {
		return nil, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	out := &LifecycleStatus{IterationID: iterID}
	if tomb, ok, err := m.store.GetTombstone(ctx, iterID); err != nil {
		return nil, err
	} else if ok {
		out.Tombstone = &tomb
	}

	it, err := m.store.GetIteration(ctx, iterID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			if out.Tombstone != nil {
				out.Exists = false
				return out, nil
			}
			return nil, err
		}
		return nil, err
	}
	out.Exists = true
	out.Status = it.Status

	if rec, ok, err := m.store.GetActivePauseRecord(ctx, iterID); err != nil {
		return nil, err
	} else if ok {
		out.ActivePause = &rec
		if sessions, sErr := m.store.ListPauseSessions(ctx, rec.PauseID); sErr == nil {
			out.PauseSessions = sessions
		}
	}
	if confs, err := m.store.ListPendingConfirmations(ctx, iterID); err == nil {
		out.PendingConfirmations = confs
	}
	return out, nil
}

// ReconcileStartup verifies lifecycle invariants after a plugin or gateway restart:
// - Never alters or auto-pauses running / paused_scheduling / paused_immediate iterations.
// - Never revives terminated iterations; idempotently cleans up any stray active sessions/worktrees.
func (m *Manager) ReconcileStartup(ctx context.Context) (*StartupReconcileReport, error) {
	termIDs, err := m.store.ListIterationIDsByStatus(ctx, domain.IterationTerminated)
	if err != nil {
		return nil, err
	}
	report := &StartupReconcileReport{}
	for _, iterID := range termIDs {
		report.TerminatedChecked++
		unlock := m.lockIteration(iterID)
		attempts, _ := m.store.ListActiveAttemptSessionsByIteration(ctx, iterID)
		for _, a := range attempts {
			_, changed, _ := m.store.FinishAttemptSession(
				ctx, a.IterationID, a.TaskID, a.AttemptNo,
				store.SessionStateStopped, domain.AttemptCancelled,
				"iteration_terminated", "reconciled on startup",
				fmt.Sprintf("evt-reconcile-term:%s:%s:a%d", a.IterationID, a.TaskID, a.AttemptNo),
				"system:reconcile",
			)
			if changed {
				report.SessionsStopped++
			}
		}
		if m.worktrees != nil {
			wts, _ := m.worktrees.List(ctx, iterID)
			for _, wt := range wts {
				if wt.Status != store.WorktreeStatusReclaimed {
					if _, rErr := m.worktrees.Reclaim(ctx, worktree.ReclaimInput{
						IterationID: iterID,
						TaskID:      wt.TaskID,
						AttemptNo:   wt.AttemptNo,
					}); rErr == nil {
						report.WorktreesCleaned++
					}
				}
			}
		}
		unlock()
	}

	// Also finish any incomplete immediate pause (e.g. plugin crashed mid-PauseImmediate).
	pausedIDs, pErr := m.store.ListIterationIDsByStatus(ctx, domain.IterationPausedImmediate)
	if pErr == nil {
		for _, iterID := range pausedIDs {
			unlock := m.lockIteration(iterID)
			rec, ok, rErr := m.store.GetActivePauseRecord(ctx, iterID)
			if rErr == nil && ok {
				existing, _ := m.store.ListPauseSessions(ctx, rec.PauseID)
				recorded := make(map[string]struct{}, len(existing))
				for _, ps := range existing {
					recorded[ps.TopicID] = struct{}{}
				}
				if refs, lErr := m.listManagedSessions(ctx, iterID); lErr == nil {
					for _, ref := range refs {
						if _, already := recorded[ref.TopicID]; already {
							continue
						}
						_, _, _ = m.pauseOneSession(ctx, rec.PauseID, iterID, ref, "system:reconcile", "reconciled on startup")
					}
				}
			}
			unlock()
		}
	}
	return report, nil
}

func (m *Manager) loadIterationOrTombstoneError(ctx context.Context, iterID string) (domain.Iteration, error) {
	it, err := m.store.GetIteration(ctx, iterID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			if tomb, ok, tErr := m.store.GetTombstone(ctx, iterID); tErr == nil && ok && tomb.FinalAction == "deleted" {
				return domain.Iteration{}, ErrAlreadyDeleted
			}
		}
		return domain.Iteration{}, err
	}
	return it, nil
}
