package reconcile

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/acceptance"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/recovery"
	"github.com/noir017/fleetherd/plugins/iteration/internal/rework"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/session"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
)

// Stage is where something failed.
type Stage string

const (
	StageWork   Stage = "work"
	StageReview Stage = "review"
	StageLand   Stage = "land"
)

// FailedWork is a work or review session that ended without a result, or a landing that failed through no fault of the
// result.
type FailedWork struct {
	IterationID       string
	TaskID            string
	Stage             Stage
	No                int // attempt number of a worker, verification number of a reviewer, acceptance number of a landing
	AgentID           string
	TopicID           string
	OutcomeReason     string
	TurnFailureReason string
	ErrorMessage      string
	Retryable         bool // of a landing: whoever landed it says that trying again may help
}

// AskRecovery decides what follows failed work. keepSlot means that somebody already works on in the slot it held.
// It may be asked twice about the same failure and then answers the same.
type AskRecovery func(ctx context.Context, failed FailedWork) (keepSlot bool, err error)

// step is the next thing a task needs from the plugin itself. It is read from the database and from nothing else, so
// it does not matter who should have done it, or how often the plugin was killed in between.
type step int

const (
	stepNone          step = iota
	stepFinish             // its session has ended, its slot and its status do not know yet
	stepAskReview          // its reviewer's session failed
	stepAskLanding         // it could not be landed, and reworking it would not help
	stepVerify             // done, and nobody verifies it
	stepReworkVerdict      // turned down by the reviewer
	stepAccept             // to be accepted, or landed
	stepHumanAccept        // a person accepted it and the landing was cut off
	stepReworkAccept       // turned down by a person, or not landable as it is
	stepReopen             // accepted once, and a person wants it done over
	stepIntervention       // the main agent decided what to do about it
	stepResume             // a rework, or the main agent's turn, was decided and never started
	stepRecheck            // something before it was done over: see recheck.go
	stepLeaveBehind        // the iteration has moved to another directory while it was under way
)

const maxStepsInARow = 12

type taskState struct {
	iteration domain.Iteration
	task      domain.Task
	session   store.AttemptSession // of the latest attempt
	run       store.VerificationRun
	record    store.AcceptanceRecord
	accept    store.HumanAccept
	step      step
}

func (s taskState) key() string {
	return fmt.Sprintf("%d|%s|%s|a%d:%s|v%d:%s|r%d:%s", s.step, s.task.Status, s.task.WaitReason,
		s.session.AttemptNo, s.session.State, s.run.VerificationNo, s.run.Outcome, s.record.AcceptanceNo, s.record.Status)
}

// Settled says that nothing is left for SettleTask to do right now.
func (c *Coordinator) Settled(ctx context.Context, iterationID, taskID string) (bool, error) {
	s, err := c.look(ctx, iterationID, taskID)
	// Without a reviewer it is the person's turn, though the next look tries again.
	return s.step == stepNone || s.task.Status == domain.TaskBlocked && s.task.WaitReason == WaitNoReviewer, err
}

// SettleTask takes one task as far as it goes without an agent or a person: gives back its slot, has it verified,
// accepted and landed, or reworked. Any part of it may be cut off and is taken up again by the next call. moved says
// whether anything changed.
func (c *Coordinator) SettleTask(ctx context.Context, iterationID, taskID string) (moved bool, err error) {
	return c.settle(ctx, iterationID, taskID, &Report{})
}

func (c *Coordinator) settle(ctx context.Context, iterationID, taskID string, rep *Report) (moved bool, err error) {
	defer c.tasks.Lock(iterationID + "/" + taskID)()
	var path []string
	for {
		before, lookErr := c.look(ctx, iterationID, taskID)
		if lookErr != nil {
			return moved, lookErr
		}
		if before.step == stepNone {
			return moved, err
		}
		// No task needs this many steps in a row without anybody working on it in between.
		if path = append(path, before.key()); len(path) > maxStepsInARow {
			return moved, fmt.Errorf("task %s/%s goes round in circles: %s", iterationID, taskID, strings.Join(path[len(path)-4:], " -> "))
		}
		err = c.take(ctx, before)
		if ctx.Err() != nil {
			return moved, ctx.Err()
		}
		if notNow(err) {
			return moved, nil // its turn comes with a free slot, the permission, or an agent that is back
		}
		after, lookErr := c.look(ctx, iterationID, taskID)
		if lookErr != nil {
			return moved, lookErr
		}
		if after.key() == before.key() {
			return moved, err
		}
		moved = true
		switch before.step {
		case stepVerify:
			rep.VerificationsStarted++
		case stepAccept, stepHumanAccept:
			rep.AcceptancesProcessed++
		case stepReworkVerdict, stepReworkAccept:
			rep.ReworksTriggered++
		}
	}
}

func notNow(err error) bool {
	for _, target := range []error{
		scheduler.ErrNoSlot, verification.ErrNoSlot, verification.ErrNoReviewerAvailable, session.ErrNotAuthorized, recovery.ErrNotNow,
	} {
		if errors.Is(err, target) {
			return true
		}
	}
	return false
}

func (c *Coordinator) look(ctx context.Context, iterationID, taskID string) (taskState, error) {
	var s taskState
	var err error
	if s.iteration, err = c.store.GetIteration(ctx, iterationID); err != nil {
		return s, err
	}
	running := s.iteration.Status == domain.IterationRunning
	if s.task, err = c.store.GetTask(ctx, iterationID, taskID); err != nil {
		return s, err
	}
	if c.leaveBehind != nil {
		if left, err := c.store.IsLeftBehind(ctx, iterationID, taskID); err != nil || left {
			s.step = stepLeaveBehind
			return s, err
		}
	}
	if due, err := c.recheckDue(ctx, s.task); err != nil || due && running {
		s.step = stepRecheck
		return s, err
	}
	switch s.task.Status {
	case domain.TaskRunning, domain.TaskVerifying, domain.TaskPendingAccept, domain.TaskReopened, domain.TaskFailed, domain.TaskBlocked:
	case domain.TaskQueued:
		if s.task.CurrentAttempt == 0 {
			return s, nil
		}
	default:
		return s, nil
	}
	if c.rework != nil && running && s.task.Status != domain.TaskQueued {
		if _, todo, err := c.rework.InterventionToApply(ctx, iterationID, taskID); err != nil {
			return s, err
		} else if todo {
			s.step = stepIntervention
			return s, nil
		}
		if key, err := c.rework.Unfinished(ctx, iterationID, taskID); err != nil {
			return s, err
		} else if key != "" {
			s.step = stepResume
			return s, nil
		}
	}
	sessions, err := c.store.ListAttemptSessions(ctx, iterationID, taskID)
	if err != nil {
		return s, err
	}
	if len(sessions) > 0 {
		s.session = sessions[len(sessions)-1]
	} else if s.task.Status == domain.TaskRunning {
		return s, nil
	} else {
		s.session = store.AttemptSession{AttemptNo: s.task.CurrentAttempt, State: store.SessionStateSucceeded}
	}
	if s.task.Status == domain.TaskFailed && (len(sessions) == 0 || s.session.AttemptNo < s.task.CurrentAttempt) {
		// An attempt from before a start that fails had a session on record.
		s.session = store.AttemptSession{AttemptNo: s.task.CurrentAttempt, State: store.SessionStateFailed, OutcomeReason: s.task.WaitReason}
	}
	if !s.session.State.IsTerminal() {
		return s, nil
	}
	if err := c.lookAtLatest(ctx, &s); err != nil {
		return s, err
	}
	if !running {
		// Paused or stopped: nothing new begins, but work that has ended is put down as ended.
		if ended, err := c.endedUnnoticed(ctx, s); err != nil || !ended {
			return s, err
		}
		s.step = stepFinish
		return s, nil
	}
	s.step, err = c.nextStep(ctx, s)
	return s, err
}

// lookAtLatest reads the latest verification and acceptance, as far as they are about the latest attempt.
func (c *Coordinator) lookAtLatest(ctx context.Context, s *taskState) error {
	runs, err := c.store.ListVerificationRuns(ctx, s.task.IterationID, s.task.ID)
	if err != nil {
		return err
	}
	if n := len(runs); n > 0 && runs[n-1].AttemptNo == s.session.AttemptNo {
		s.run = runs[n-1]
	}
	rec, err := c.store.GetLatestAcceptanceRecord(ctx, s.task.IterationID, s.task.ID)
	if err != nil && !errors.Is(err, domain.ErrNotFound) {
		return err
	}
	if err == nil && rec.AttemptNo == s.session.AttemptNo {
		s.record = rec
	}
	accept, ok, err := c.store.GetHumanAccept(ctx, s.task.IterationID, s.task.ID)
	if ok && accept.AttemptNo == s.session.AttemptNo {
		s.accept = accept
	}
	return err
}

func (c *Coordinator) nextStep(ctx context.Context, s taskState) (step, error) {
	if ended, err := c.endedUnnoticed(ctx, s); err != nil {
		return stepNone, err
	} else if ended {
		return stepFinish, nil
	}
	rec, err := c.store.GetTaskRecovery(ctx, s.task.IterationID, s.task.ID)
	if err != nil && !errors.Is(err, domain.ErrNotFound) {
		return stepNone, err
	}
	switch s.task.Status {
	case domain.TaskReopened, domain.TaskFailed, domain.TaskRunning, domain.TaskVerifying, domain.TaskBlocked:
		if todo, err := c.reworkDue(ctx, s, s.run.Outcome == store.VerificationRejected, verdictKey(s.run)); err != nil || todo {
			return stepReworkVerdict, err
		}
		if s.run.Outcome == store.VerificationFailed && !s.told(rec, store.RecoveryStageReview, s.run.VerificationNo) &&
			(s.task.Status == domain.TaskVerifying || s.task.Status == domain.TaskFailed) {
			if s.task.Status == domain.TaskVerifying && rec.Stage == store.RecoveryStageReview && rec.LastAttemptNo == s.run.VerificationNo {
				return stepVerify, nil // recovery has given its answer to this failure, and since then somebody wanted it to go on
			}
			return stepAskReview, nil
		}
	}
	switch s.task.Status {
	case domain.TaskReopened, domain.TaskPendingAccept, domain.TaskRunning, domain.TaskVerifying, domain.TaskBlocked:
		due := s.record.Status == store.AcceptanceStatusRejected ||
			s.record.Status == store.AcceptanceStatusLandingFailed && s.record.LandingNext == store.LandingNextRework
		if todo, err := c.reworkDue(ctx, s, due, acceptanceKey(s.record)); err != nil || todo {
			return stepReworkAccept, err
		}
	}
	if s.task.Status == domain.TaskReopened && s.record.Status != store.AcceptanceStatusRejected {
		if todo, err := c.reworkDue(ctx, s, true, reopenKey(s)); err != nil || todo {
			return stepReopen, err
		}
	}
	if s.session.State == store.SessionStateFailed && s.task.Status == domain.TaskFailed &&
		!s.told(rec, store.RecoveryStageWork, s.session.AttemptNo) {
		return stepFinish, nil // nothing stays failed without somebody having decided about it
	}
	if s.accept.Actor != "" && (s.task.Status == domain.TaskBlocked || s.task.Status == domain.TaskFailed) {
		return stepHumanAccept, nil
	}
	if s.session.State != store.SessionStateSucceeded || rec.State.Waits() {
		return stepNone, nil
	}
	switch s.task.Status {
	case domain.TaskVerifying, domain.TaskBlocked:
		if s.task.Status == domain.TaskBlocked && s.task.WaitReason != WaitNoReviewer {
			break
		}
		if s.task.WaitReason != "pending_verification_decision" &&
			(s.run.Outcome == "" || s.run.Outcome == store.VerificationInvalidated) {
			return stepVerify, nil
		}
	case domain.TaskPendingAccept:
		if s.record.Status == store.AcceptanceStatusLandingFailed && s.record.LandingNext != store.LandingNextRework &&
			!s.told(rec, store.RecoveryStageLand, s.record.AcceptanceNo) && c.askRecovery != nil {
			return stepAskLanding, nil
		}
		if s.accept.Actor != "" {
			return stepHumanAccept, nil
		}
		if s.record.Status == "" || s.record.Status == store.AcceptanceStatusInvalidated {
			return stepAccept, nil
		}
	}
	return stepNone, nil
}

// endedUnnoticed: the latest session is over, but the task is still on record as running or its slot as taken.
func (c *Coordinator) endedUnnoticed(ctx context.Context, s taskState) (bool, error) {
	if c.scheduler == nil {
		return false, nil
	}
	claim, err := c.store.GetActiveDispatchClaimByTask(ctx, s.task.IterationID, s.task.ID)
	if err == nil {
		return claim.AttemptNo == s.session.AttemptNo, nil
	}
	if !errors.Is(err, domain.ErrNotFound) {
		return false, err
	}
	// Without a slot: it was given away while a person was asked for a permission.
	if s.task.Status == domain.TaskBlocked {
		return strings.HasPrefix(s.task.WaitReason, "waiting_permission"), nil
	}
	if s.task.Status != domain.TaskRunning {
		return false, nil
	}
	// A rework that is counted but not started also reads "running", over a session that was dealt with long ago.
	for _, key := range []string{verdictKey(s.run), acceptanceKey(s.record)} {
		if key == "" {
			continue
		}
		if _, found, err := c.store.GetReworkTrigger(ctx, s.task.IterationID, s.task.ID, key); err != nil || found {
			return false, err
		}
	}
	return true, nil
}

// reworkDue: turned down, and either nobody has dealt with it or what was decided has not been started.
func (c *Coordinator) reworkDue(ctx context.Context, s taskState, turnedDown bool, key string) (bool, error) {
	if c.rework == nil || !turnedDown || key == "" {
		return false, nil
	}
	handled, started, err := c.rework.TriggerState(ctx, s.task.IterationID, s.task.ID, key)
	if s.task.Status == domain.TaskBlocked {
		return handled && !started, err // blocked for a person otherwise
	}
	return !started, err
}

// told reports whether recovery has settled this very failure. One it wanted to hand on to somebody, and could not, is
// asked about again.
func (s taskState) told(rec store.TaskRecoveryRecord, stage store.RecoveryStage, no int) bool {
	if rec.Stage != stage || rec.LastAttemptNo != no {
		return false
	}
	switch rec.State {
	case store.RecoveryStateNormal:
		return false
	case store.RecoveryStateExhausted:
		return strings.HasPrefix(s.task.WaitReason, "waiting_human_")
	}
	return true
}

func verdictKey(run store.VerificationRun) string {
	if run.VerificationNo == 0 {
		return ""
	}
	return fmt.Sprintf("verify:%s:%s:v%d", run.IterationID, run.TaskID, run.VerificationNo)
}

func acceptanceKey(rec store.AcceptanceRecord) string {
	if rec.AcceptanceNo == 0 {
		return ""
	}
	return fmt.Sprintf("acceptance:%s:%s:a%d:%s", rec.IterationID, rec.TaskID, rec.AcceptanceNo, rec.Status)
}

func reopenKey(s taskState) string {
	return fmt.Sprintf("reopen:%s:%s:a%d", s.task.IterationID, s.task.ID, s.session.AttemptNo)
}

func (c *Coordinator) take(ctx context.Context, s taskState) error {
	switch s.step {
	case stepLeaveBehind:
		return c.leaveBehind(ctx, s.task)
	case stepFinish:
		return c.finishAttempt(ctx, s)
	case stepAskReview:
		return c.askAboutReview(ctx, s)
	case stepAskLanding:
		// To land it again, whoever answers invalidates the record; that makes it stepAccept.
		_, err := c.askRecovery(ctx, FailedWork{
			IterationID: s.task.IterationID, TaskID: s.task.ID, Stage: StageLand, No: s.record.AcceptanceNo,
			OutcomeReason: s.record.Reason, ErrorMessage: s.record.LandingDetail, Retryable: s.record.LandingNext == store.LandingNextRetry,
		})
		return err
	case stepVerify:
		return c.verify(ctx, s)
	case stepReworkVerdict:
		return c.reworkVerdict(ctx, s)
	case stepAccept:
		_, err := c.acceptance.ProcessTask(ctx, acceptance.ProcessRequest{IterationID: s.task.IterationID, TaskID: s.task.ID})
		return landingIsOnRecord(err)
	case stepHumanAccept:
		_, err := c.acceptance.HumanAccept(ctx, acceptance.HumanAcceptRequest{
			IterationID: s.task.IterationID, TaskID: s.task.ID, Actor: s.accept.Actor, Reason: s.accept.Reason,
			ExpectedManifestHash: s.accept.ManifestHash,
			OverrideVerification: s.accept.Override,
		})
		if errors.Is(err, acceptance.ErrStaleAcceptance) {
			// Accepted was another version than the one there is now: that one has to be asked about again.
			return c.store.DeleteHumanAccept(ctx, s.task.IterationID, s.task.ID)
		}
		return landingIsOnRecord(err)
	case stepReworkAccept:
		return c.reworkAcceptance(ctx, s)
	case stepReopen:
		_, err := c.rework.HandleTrigger(ctx, rework.TriggerInput{
			IterationID: s.task.IterationID, TaskID: s.task.ID, TriggerKey: reopenKey(s),
			Source: rework.SourceHumanRejected, AttemptNo: s.session.AttemptNo,
			Summary: s.task.WaitReason, Reason: s.task.WaitReason, Actor: "human",
		})
		return err
	case stepIntervention:
		return c.rework.ApplyIntervention(ctx, s.task.IterationID, s.task.ID)
	case stepResume:
		return c.rework.Resume(ctx, s.task.IterationID, s.task.ID)
	case stepRecheck:
		return c.recheck(ctx, s)
	default:
		return nil
	}
}

// landingIsOnRecord drops the error of a landing that failed: the record says so, and what follows is read from it.
func landingIsOnRecord(err error) error {
	if errors.Is(err, acceptance.ErrLandingFailed) {
		return nil
	}
	return err
}

func (c *Coordinator) finishAttempt(ctx context.Context, s taskState) error {
	ev := execution.AttemptFinishedEvent{
		IterationID:   s.task.IterationID,
		TaskID:        s.task.ID,
		AttemptNo:     s.session.AttemptNo,
		TopicID:       s.session.TopicID,
		AgentID:       s.session.AgentID,
		State:         s.session.State,
		OutcomeReason: s.session.OutcomeReason,
	}
	// Recovery first, while the slot is still held: whoever takes over works in it.
	if s.session.State == store.SessionStateFailed && c.askRecovery != nil {
		reason, msg, err := c.store.GetAttemptFailure(ctx, ev.IterationID, ev.TaskID, ev.AttemptNo)
		if err != nil && !errors.Is(err, domain.ErrNotFound) {
			return err
		}
		ev.TurnFailureReason, ev.ErrorMessage = reason, msg
		keep, err := c.askRecovery(ctx, FailedWork{
			IterationID: ev.IterationID, TaskID: ev.TaskID, Stage: StageWork, No: ev.AttemptNo,
			AgentID: ev.AgentID, TopicID: ev.TopicID,
			OutcomeReason: ev.OutcomeReason, TurnFailureReason: reason, ErrorMessage: msg,
		})
		if err != nil || keep {
			return err
		}
	}
	_, err := c.scheduler.FinishAttempt(ctx, ev)
	return err
}

func (c *Coordinator) askAboutReview(ctx context.Context, s taskState) error {
	if c.askRecovery == nil {
		return nil
	}
	reason, err := c.store.GetVerificationTurnFailure(ctx, s.run.IterationID, s.run.TaskID, s.run.VerificationNo)
	if err != nil {
		return err
	}
	_, err = c.askRecovery(ctx, FailedWork{
		IterationID: s.run.IterationID, TaskID: s.run.TaskID, Stage: StageReview, No: s.run.VerificationNo,
		AgentID: s.run.AgentID, TopicID: s.run.TopicID,
		OutcomeReason: s.run.OutcomeReason, TurnFailureReason: reason, ErrorMessage: s.run.OutcomeReason,
	})
	return err
}

func (c *Coordinator) verify(ctx context.Context, s taskState) error {
	if c.verification == nil {
		return nil
	}
	req, err := c.verificationRequest(ctx, s)
	if err != nil {
		return err
	}
	if s.run.VerificationNo > 0 {
		// The verdict before no longer holds. Without a name of its own this would find that run and start none.
		req.OperationID = fmt.Sprintf("iter-verify-again:%s:%s:a%d:v%d", s.task.IterationID, s.task.ID, s.session.AttemptNo, s.run.VerificationNo)
	}
	_, err = c.startVerification(ctx, req)
	return err
}

// VerifyAgain has candidate verify the latest attempt again, after a verification that failed without a verdict. Called
// by recovery, which may itself have been asked from SettleTask.
func (c *Coordinator) VerifyAgain(ctx context.Context, iterationID, taskID string, candidate domain.RoleCandidate, operationID string) (store.VerificationRun, error) {
	s, err := c.look(ctx, iterationID, taskID)
	if err != nil {
		return store.VerificationRun{}, err
	}
	req, err := c.verificationRequest(ctx, s)
	if err != nil {
		return store.VerificationRun{}, err
	}
	req.AgentID, req.Model, req.Thinking = candidate.AgentID, candidate.Model, candidate.Thinking
	req.OperationID, req.Actor = operationID, "recovery"
	return c.startVerification(ctx, req)
}

func (c *Coordinator) verificationRequest(ctx context.Context, s taskState) (verification.StartVerificationRequest, error) {
	cfg, _, err := c.store.GetDispatchConfig(ctx, s.task.IterationID)
	if err != nil {
		return verification.StartVerificationRequest{}, err
	}
	host, cwd := cfg.Host, cfg.Cwd
	if s.session.Host != "" {
		host = s.session.Host
	}
	if s.session.Cwd != "" {
		cwd = s.session.Cwd
	}
	note := ""
	if s.record.Rechecking() {
		inputs := ""
		if c.inputs != nil {
			if cwd, inputs, err = c.inputs(ctx, s.task, s.session); err != nil {
				return verification.StartVerificationRequest{}, err
			}
		} else if err := c.store.RebindHandoff(ctx, s.task.IterationID, s.task.ID, s.session.AttemptNo); err != nil {
			return verification.StartVerificationRequest{}, err
		}
		note = recheckNote(s.record, inputs)
	}
	return verification.StartVerificationRequest{
		RecheckNote:   note,
		IterationID:   s.task.IterationID,
		TaskID:        s.task.ID,
		AttemptNo:     s.session.AttemptNo,
		Host:          host,
		Cwd:           cwd,
		GrantID:       cfg.GrantID,
		ScopeID:       cfg.ScopeID,
		ParentTopicID: cfg.ParentTopicID,
		Platform:      cfg.Platform,
		Channel:       cfg.Channel,
	}, nil
}

func (c *Coordinator) startVerification(ctx context.Context, req verification.StartVerificationRequest) (store.VerificationRun, error) {
	res, err := c.verification.StartVerification(ctx, req)
	switch {
	case errors.Is(err, verification.ErrArtifactNotVerified) && c.rework != nil:
		// What was handed in is gone or not the same any more, and no reviewer can help that.
		if _, err := c.rework.HandleTrigger(ctx, rework.TriggerInput{
			IterationID: req.IterationID,
			TaskID:      req.TaskID,
			TriggerKey:  fmt.Sprintf("artifact:%s:%s:a%d", req.IterationID, req.TaskID, req.AttemptNo),
			Source:      rework.SourceVerificationRejected,
			AttemptNo:   req.AttemptNo,
			Summary:     "what was handed in can no longer be found as it was",
			Reason:      err.Error(),
			Actor:       "system:reconcile",
		}); err != nil {
			return store.VerificationRun{}, err
		}
		return store.VerificationRun{}, recovery.ErrNotNow
	case errors.Is(err, verification.ErrNoReviewer):
		// The person sees it, and once there is one the next look starts it.
		task, tErr := c.store.GetTask(ctx, req.IterationID, req.TaskID)
		if tErr == nil && task.WaitReason != WaitNoReviewer {
			_, tErr = c.store.UpdateTaskStatus(ctx, req.IterationID, req.TaskID, task.Version, domain.TaskBlocked, WaitNoReviewer, "", "system:reconcile")
		}
		return store.VerificationRun{}, errors.Join(tErr, recovery.ErrNotNow)
	case err != nil || res.Run == nil:
		return store.VerificationRun{}, err
	}
	return *res.Run, nil
}

// WaitNoReviewer is the wait_reason of a task that is done and has nobody who may verify it.
const WaitNoReviewer = "waiting_human_no_reviewer"

func (c *Coordinator) reworkVerdict(ctx context.Context, s taskState) error {
	var findings []string
	_ = json.Unmarshal([]byte(s.run.FindingsJSON), &findings)
	var evidence []verification.EvidenceItem
	_ = json.Unmarshal([]byte(s.run.EvidenceJSON), &evidence)
	reason := s.run.VerdictSummary
	if reason == "" {
		reason = s.run.OutcomeReason
	}
	_, err := c.rework.HandleTrigger(ctx, rework.TriggerInput{
		IterationID:          s.run.IterationID,
		TaskID:               s.run.TaskID,
		TriggerKey:           verdictKey(s.run),
		Source:               rework.SourceVerificationRejected,
		AttemptNo:            s.run.AttemptNo,
		VerificationNo:       s.run.VerificationNo,
		Summary:              s.run.VerdictSummary,
		Reason:               reason,
		Findings:             findings,
		Evidence:             evidence,
		ArtifactManifestHash: s.run.ArtifactManifestHash,
		Actor:                "verification",
	})
	return err
}

func (c *Coordinator) reworkAcceptance(ctx context.Context, s taskState) error {
	source := rework.SourceHumanRejected
	if s.record.Status == store.AcceptanceStatusLandingFailed {
		source = rework.SourceLandingFailed
	}
	actor := s.record.DecidedBy
	if actor == "" {
		actor = "acceptance"
	}
	_, err := c.rework.HandleTrigger(ctx, rework.TriggerInput{
		IterationID:          s.record.IterationID,
		TaskID:               s.record.TaskID,
		TriggerKey:           acceptanceKey(s.record),
		Source:               source,
		AttemptNo:            s.record.AttemptNo,
		VerificationNo:       s.record.VerificationNo,
		Summary:              s.record.Reason,
		Reason:               s.record.Reason,
		ArtifactManifestHash: s.record.ArtifactManifestHash,
		Actor:                actor,
	})
	return err
}
