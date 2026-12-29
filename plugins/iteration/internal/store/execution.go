package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

// AttemptSessionState describes the lifecycle of a single task attempt's work session.
type AttemptSessionState string

const (
	SessionStateOpening   AttemptSessionState = "opening"
	SessionStateRunning   AttemptSessionState = "running"
	SessionStateReminding AttemptSessionState = "reminding"
	SessionStatePaused    AttemptSessionState = "paused"
	SessionStateTakenOver AttemptSessionState = "taken_over"
	SessionStateSucceeded AttemptSessionState = "succeeded"
	SessionStateFailed    AttemptSessionState = "failed"
	SessionStateStopped   AttemptSessionState = "stopped"
)

func (s AttemptSessionState) Valid() bool {
	switch s {
	case SessionStateOpening, SessionStateRunning, SessionStateReminding,
		SessionStatePaused, SessionStateTakenOver, SessionStateSucceeded,
		SessionStateFailed, SessionStateStopped:
		return true
	default:
		return false
	}
}

func (s AttemptSessionState) IsTerminal() bool {
	return s == SessionStateSucceeded || s == SessionStateFailed || s == SessionStateStopped
}

// AttemptSession persists the 1:1 binding between a task attempt and its isolated gateway work session.
type AttemptSession struct {
	IterationID          string              `json:"iterationId"`
	TaskID               string              `json:"taskId"`
	AttemptNo            int                 `json:"attemptNo"`
	TopicKey             string              `json:"topicKey"`
	TopicID              string              `json:"topicId,omitempty"`
	AgentID              string              `json:"agentId"`
	Model                string              `json:"model,omitempty"`
	Thinking             string              `json:"thinking,omitempty"`
	Host                 string              `json:"host"`
	Cwd                  string              `json:"cwd,omitempty"`
	WorktreeRelPath      string              `json:"worktreeRelPath,omitempty"`
	GrantID              string              `json:"grantId,omitempty"`
	ScopeID              string              `json:"scopeId,omitempty"`
	Purpose              string              `json:"purpose"`
	ParentTopicID        string              `json:"parentTopicId,omitempty"`
	OpenOperationID      string              `json:"openOperationId"`
	SendOperationID      string              `json:"sendOperationId,omitempty"`
	State                AttemptSessionState `json:"state"`
	ControlStatus        string              `json:"controlStatus"`
	OutcomeReason        string              `json:"outcomeReason,omitempty"`
	AgentSessionID       string              `json:"agentSessionId,omitempty"`
	LastTurnID           string              `json:"lastTurnId,omitempty"`
	LastTurnSeq          int                 `json:"lastTurnSeq,omitempty"`
	ReminderCount        int                 `json:"reminderCount"`
	MaxReminders         int                 `json:"maxReminders"`
	LastRemindedTurnID   string              `json:"lastRemindedTurnId,omitempty"`
	PromptTruncated      bool                `json:"promptTruncated,omitempty"`
	PromptRunes          int                 `json:"promptRunes,omitempty"`
	ReceiptID            string              `json:"receiptId,omitempty"`
	ReceiptFingerprint   string              `json:"receiptFingerprint,omitempty"`
	ReceiptTurn          int                 `json:"receiptTurn,omitempty"`
	ReceiptSummary       string              `json:"receiptSummary,omitempty"`
	ReceiptArtifactsJSON string              `json:"receiptArtifactsJson,omitempty"`
	ReceiptAt            int64               `json:"receiptAt,omitempty"`
	CreatedAt            int64               `json:"createdAt"`
	UpdatedAt            int64               `json:"updatedAt"`
	FinishedAt           int64               `json:"finishedAt,omitempty"`
}

// AttemptReceipt records an idempotent worker submission for an attempt.
type AttemptReceipt struct {
	IterationID      string `json:"iterationId"`
	TaskID           string `json:"taskId"`
	AttemptNo        int    `json:"attemptNo"`
	ReceiptKey       string `json:"receiptKey"`
	TopicID          string `json:"topicId"`
	AgentID          string `json:"agentId"`
	AgentSessionID   string `json:"agentSessionId,omitempty"`
	TurnNo           int    `json:"turnNo,omitempty"`
	Status           string `json:"status"`
	Summary          string `json:"summary"`
	ErrorMessage     string `json:"errorMessage,omitempty"`
	ArtifactRefsJSON string `json:"artifactRefsJson"`
	CreatedAt        int64  `json:"createdAt"`
}

const attemptSessionColumns = `
	iteration_id, task_id, attempt_no, topic_key, topic_id, agent_id, model, thinking,
	host, cwd, worktree_rel_path, grant_id, scope_id, purpose, parent_topic_id,
	open_operation_id, send_operation_id, state, control_status, outcome_reason,
	agent_session_id, last_turn_id, last_turn_seq, reminder_count, max_reminders,
	last_reminded_turn_id, prompt_truncated, prompt_runes, receipt_id, receipt_fingerprint,
	receipt_turn, receipt_summary, receipt_artifacts_json, receipt_at,
	created_at, updated_at, finished_at`

func scanAttemptSession(row rowScanner) (AttemptSession, error) {
	var s AttemptSession
	var state string
	var truncated int
	err := row.Scan(
		&s.IterationID, &s.TaskID, &s.AttemptNo, &s.TopicKey, &s.TopicID, &s.AgentID, &s.Model, &s.Thinking,
		&s.Host, &s.Cwd, &s.WorktreeRelPath, &s.GrantID, &s.ScopeID, &s.Purpose, &s.ParentTopicID,
		&s.OpenOperationID, &s.SendOperationID, &state, &s.ControlStatus, &s.OutcomeReason,
		&s.AgentSessionID, &s.LastTurnID, &s.LastTurnSeq, &s.ReminderCount, &s.MaxReminders,
		&s.LastRemindedTurnID, &truncated, &s.PromptRunes, &s.ReceiptID, &s.ReceiptFingerprint,
		&s.ReceiptTurn, &s.ReceiptSummary, &s.ReceiptArtifactsJSON, &s.ReceiptAt,
		&s.CreatedAt, &s.UpdatedAt, &s.FinishedAt,
	)
	if err != nil {
		return AttemptSession{}, err
	}
	s.State = AttemptSessionState(state)
	s.PromptTruncated = truncated != 0
	return s, nil
}

// CreateAttemptSession persists the write-ahead session record before calling topics.open.
// If a row already exists for (iterationID, taskID, attemptNo), returns it with existed=true.
func (s *Store) CreateAttemptSession(ctx context.Context, sess AttemptSession) (AttemptSession, bool, error) {
	if strings.TrimSpace(sess.TopicKey) == "" || strings.TrimSpace(sess.OpenOperationID) == "" {
		return AttemptSession{}, false, fmt.Errorf("%w: topicKey and openOperationId are required", domain.ErrInvalidInput)
	}
	if sess.State == "" {
		sess.State = SessionStateOpening
	}
	if !sess.State.Valid() {
		return AttemptSession{}, false, fmt.Errorf("%w: invalid session state %q", domain.ErrInvalidInput, sess.State)
	}
	if sess.Host == "" {
		sess.Host = "local"
	}
	if sess.Purpose == "" {
		sess.Purpose = "work"
	}
	if sess.ControlStatus == "" {
		sess.ControlStatus = "active"
	}
	if sess.ReceiptArtifactsJSON == "" {
		sess.ReceiptArtifactsJSON = "[]"
	}

	var out AttemptSession
	var existed bool
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		existing, getErr := getAttemptSessionTx(ctx, tx, sess.IterationID, sess.TaskID, sess.AttemptNo)
		if getErr == nil {
			out = existing
			existed = true
			return nil
		}
		if !errors.Is(getErr, domain.ErrNotFound) {
			return getErr
		}
		now := s.NowMs()
		sess.CreatedAt = now
		sess.UpdatedAt = now
		_, err := tx.ExecContext(ctx, `
			INSERT INTO attempt_sessions (`+attemptSessionColumns+`)
			VALUES (
				?, ?, ?, ?, ?, ?, ?, ?,
				?, ?, ?, ?, ?, ?, ?,
				?, ?, ?, ?, ?,
				?, ?, ?, ?, ?,
				?, ?, ?, ?, ?,
				?, ?, ?, ?,
				?, ?, ?
			)
		`,
			sess.IterationID, sess.TaskID, sess.AttemptNo, sess.TopicKey, sess.TopicID, sess.AgentID, sess.Model, sess.Thinking,
			sess.Host, sess.Cwd, sess.WorktreeRelPath, sess.GrantID, sess.ScopeID, sess.Purpose, sess.ParentTopicID,
			sess.OpenOperationID, sess.SendOperationID, string(sess.State), sess.ControlStatus, sess.OutcomeReason,
			sess.AgentSessionID, sess.LastTurnID, sess.LastTurnSeq, sess.ReminderCount, sess.MaxReminders,
			sess.LastRemindedTurnID, boolToInt(sess.PromptTruncated), sess.PromptRunes, sess.ReceiptID, sess.ReceiptFingerprint,
			sess.ReceiptTurn, sess.ReceiptSummary, sess.ReceiptArtifactsJSON, sess.ReceiptAt,
			sess.CreatedAt, sess.UpdatedAt, sess.FinishedAt,
		)
		if err != nil {
			return fmt.Errorf("insert attempt session: %w", err)
		}
		out = sess
		return nil
	})
	return out, existed, err
}

func getAttemptSessionTx(ctx context.Context, tx *sql.Tx, iterationID, taskID string, attemptNo int) (AttemptSession, error) {
	row := tx.QueryRowContext(ctx, `
		SELECT `+attemptSessionColumns+`
		FROM attempt_sessions
		WHERE iteration_id = ? AND task_id = ? AND attempt_no = ?
	`, iterationID, taskID, attemptNo)
	sess, err := scanAttemptSession(row)
	if errors.Is(err, sql.ErrNoRows) {
		return AttemptSession{}, fmt.Errorf("%w: attempt session %s/%s#%d", domain.ErrNotFound, iterationID, taskID, attemptNo)
	}
	return sess, err
}

// GetAttemptSession retrieves an attempt session by (iterationID, taskID, attemptNo).
func (s *Store) GetAttemptSession(ctx context.Context, iterationID, taskID string, attemptNo int) (AttemptSession, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT `+attemptSessionColumns+`
		FROM attempt_sessions
		WHERE iteration_id = ? AND task_id = ? AND attempt_no = ?
	`, iterationID, taskID, attemptNo)
	sess, err := scanAttemptSession(row)
	if errors.Is(err, sql.ErrNoRows) {
		return AttemptSession{}, fmt.Errorf("%w: attempt session %s/%s#%d", domain.ErrNotFound, iterationID, taskID, attemptNo)
	}
	return sess, err
}

// GetAttemptSessionByTopicID retrieves the attempt session bound to a gateway topicId.
func (s *Store) GetAttemptSessionByTopicID(ctx context.Context, topicID string) (AttemptSession, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT `+attemptSessionColumns+`
		FROM attempt_sessions
		WHERE topic_id = ?
		ORDER BY attempt_no DESC
		LIMIT 1
	`, topicID)
	sess, err := scanAttemptSession(row)
	if errors.Is(err, sql.ErrNoRows) {
		return AttemptSession{}, fmt.Errorf("%w: attempt session for topic %q", domain.ErrNotFound, topicID)
	}
	return sess, err
}

// GetAttemptSessionByTopicKey retrieves the attempt session bound to a deterministic topicKey.
func (s *Store) GetAttemptSessionByTopicKey(ctx context.Context, topicKey string) (AttemptSession, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT `+attemptSessionColumns+`
		FROM attempt_sessions
		WHERE topic_key = ?
	`, topicKey)
	sess, err := scanAttemptSession(row)
	if errors.Is(err, sql.ErrNoRows) {
		return AttemptSession{}, fmt.Errorf("%w: attempt session for key %q", domain.ErrNotFound, topicKey)
	}
	return sess, err
}

// ListAttemptSessions lists attempt sessions for an iteration (and optional taskID).
func (s *Store) ListAttemptSessions(ctx context.Context, iterationID, taskID string) ([]AttemptSession, error) {
	var rows *sql.Rows
	var err error
	if taskID != "" {
		rows, err = s.db.QueryContext(ctx, `
			SELECT `+attemptSessionColumns+`
			FROM attempt_sessions
			WHERE iteration_id = ? AND task_id = ?
			ORDER BY attempt_no ASC
		`, iterationID, taskID)
	} else {
		rows, err = s.db.QueryContext(ctx, `
			SELECT `+attemptSessionColumns+`
			FROM attempt_sessions
			WHERE iteration_id = ?
			ORDER BY created_at ASC, task_id ASC, attempt_no ASC
		`, iterationID)
	}
	if err != nil {
		return nil, fmt.Errorf("list attempt sessions: %w", err)
	}
	defer rows.Close()
	var out []AttemptSession
	for rows.Next() {
		item, scanErr := scanAttemptSession(rows)
		if scanErr != nil {
			return nil, scanErr
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

// ListActiveAttemptSessions returns all non-terminal attempt sessions for startup reconciliation.
func (s *Store) ListActiveAttemptSessions(ctx context.Context) ([]AttemptSession, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+attemptSessionColumns+`
		FROM attempt_sessions
		WHERE state IN ('opening', 'running', 'reminding', 'paused', 'taken_over')
		ORDER BY created_at ASC
	`)
	if err != nil {
		return nil, fmt.Errorf("list active attempt sessions: %w", err)
	}
	defer rows.Close()
	var out []AttemptSession
	for rows.Next() {
		item, scanErr := scanAttemptSession(rows)
		if scanErr != nil {
			return nil, scanErr
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

// BindAttemptSessionTopic attaches a gateway topicId + initial turnId to an opening session
// and transitions both attempt_sessions and task_attempts to running atomically.
func (s *Store) BindAttemptSessionTopic(
	ctx context.Context,
	iterationID, taskID string,
	attemptNo int,
	topicID, turnID, eventID, actor string,
) (AttemptSession, error) {
	if strings.TrimSpace(topicID) == "" {
		return AttemptSession{}, fmt.Errorf("%w: topicId is required", domain.ErrInvalidInput)
	}
	var updated AttemptSession
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		cur, err := getAttemptSessionTx(ctx, tx, iterationID, taskID, attemptNo)
		if err != nil {
			return err
		}
		now := s.NowMs()
		nextState := cur.State
		if nextState == SessionStateOpening {
			nextState = SessionStateRunning
		}
		lastTurn := cur.LastTurnID
		if turnID != "" {
			lastTurn = turnID
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE attempt_sessions
			SET topic_id = ?, last_turn_id = ?, state = ?, updated_at = ?
			WHERE iteration_id = ? AND task_id = ? AND attempt_no = ?
		`, topicID, lastTurn, string(nextState), now, iterationID, taskID, attemptNo); err != nil {
			return fmt.Errorf("bind attempt session topic: %w", err)
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE task_attempts
			SET session_id = ?,
			    status = CASE WHEN status = 'starting' THEN 'running' ELSE status END,
			    version = version + 1
			WHERE iteration_id = ? AND task_id = ? AND attempt_no = ?
		`, topicID, iterationID, taskID, attemptNo); err != nil {
			return fmt.Errorf("update task attempt session_id: %w", err)
		}
		if eventID != "" {
			payload, _ := json.Marshal(map[string]any{
				"topicId": topicID,
				"turnId":  lastTurn,
			})
			if _, err := s.AppendEventTx(ctx, tx, domain.Event{
				EventID:     eventID,
				IterationID: iterationID,
				TaskID:      taskID,
				AttemptNo:   attemptNo,
				Kind:        "attempt.session_opened",
				Actor:       actor,
				PayloadJSON: string(payload),
			}); err != nil {
				return err
			}
		}
		updated, err = getAttemptSessionTx(ctx, tx, iterationID, taskID, attemptNo)
		return err
	})
	return updated, err
}

// RecordAttemptReceiptInput describes a gateway-verified worker result submission.
type RecordAttemptReceiptInput struct {
	IterationID      string
	TaskID           string
	AttemptNo        int
	ReceiptKey       string
	Fingerprint      string
	TopicID          string
	AgentID          string
	AgentSessionID   string
	TurnNo           int
	Status           string // "succeeded" or "failed"
	Summary          string
	ErrorMessage     string
	ArtifactRefsJSON string
	Actor            string
}

// RecordAttemptReceipt atomically records a receipt once per attempt.
// Repeated calls for an already-recorded receipt return deduplicated=true with zero duplicate writes/events.
func (s *Store) RecordAttemptReceipt(
	ctx context.Context,
	in RecordAttemptReceiptInput,
) (sess AttemptSession, deduplicated bool, err error) {
	if strings.TrimSpace(in.ReceiptKey) == "" {
		return AttemptSession{}, false, fmt.Errorf("%w: receiptKey is required", domain.ErrInvalidInput)
	}
	if in.Status != "succeeded" && in.Status != "failed" {
		return AttemptSession{}, false, fmt.Errorf("%w: invalid receipt status %q", domain.ErrInvalidInput, in.Status)
	}
	if in.ArtifactRefsJSON == "" {
		in.ArtifactRefsJSON = "[]"
	}

	err = s.WithTx(ctx, func(tx *sql.Tx) error {
		cur, getErr := getAttemptSessionTx(ctx, tx, in.IterationID, in.TaskID, in.AttemptNo)
		if getErr != nil {
			return getErr
		}
		if cur.ReceiptID != "" {
			sess = cur
			deduplicated = true
			return nil
		}
		var existingKey string
		checkErr := tx.QueryRowContext(ctx, `
			SELECT receipt_key FROM attempt_receipts
			WHERE iteration_id = ? AND task_id = ? AND attempt_no = ? AND receipt_key = ?
		`, in.IterationID, in.TaskID, in.AttemptNo, in.ReceiptKey).Scan(&existingKey)
		if checkErr == nil {
			sess = cur
			deduplicated = true
			return nil
		}
		if !errors.Is(checkErr, sql.ErrNoRows) {
			return fmt.Errorf("check receipt duplicate: %w", checkErr)
		}

		now := s.NowMs()
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO attempt_receipts (
				iteration_id, task_id, attempt_no, receipt_key, topic_id, agent_id,
				agent_session_id, turn_no, status, summary, error_message, artifact_refs_json, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`,
			in.IterationID, in.TaskID, in.AttemptNo, in.ReceiptKey, in.TopicID, in.AgentID,
			in.AgentSessionID, in.TurnNo, in.Status, in.Summary, in.ErrorMessage, in.ArtifactRefsJSON, now,
		); err != nil {
			return fmt.Errorf("insert attempt receipt: %w", err)
		}

		nextState := SessionStateSucceeded
		attStatus := domain.AttemptSucceeded
		outcomeReason := "receipt_submitted"
		if in.Status == "failed" {
			nextState = SessionStateFailed
			attStatus = domain.AttemptFailed
			outcomeReason = "worker_reported_failure"
		}

		if _, err := tx.ExecContext(ctx, `
			UPDATE attempt_sessions
			SET state = ?, outcome_reason = ?, agent_session_id = CASE WHEN ? <> '' THEN ? ELSE agent_session_id END,
			    receipt_id = ?, receipt_fingerprint = ?, receipt_turn = ?, receipt_summary = ?,
			    receipt_artifacts_json = ?, receipt_at = ?, updated_at = ?, finished_at = ?
			WHERE iteration_id = ? AND task_id = ? AND attempt_no = ?
		`,
			string(nextState), outcomeReason, in.AgentSessionID, in.AgentSessionID,
			in.ReceiptKey, in.Fingerprint, in.TurnNo, in.Summary,
			in.ArtifactRefsJSON, now, now, now,
			in.IterationID, in.TaskID, in.AttemptNo,
		); err != nil {
			return fmt.Errorf("update attempt session receipt: %w", err)
		}

		if _, err := tx.ExecContext(ctx, `
			UPDATE task_attempts
			SET status = ?, summary = ?, error_message = ?, finished_at = ?, version = version + 1
			WHERE iteration_id = ? AND task_id = ? AND attempt_no = ?
		`, string(attStatus), in.Summary, in.ErrorMessage, now, in.IterationID, in.TaskID, in.AttemptNo); err != nil {
			return fmt.Errorf("update task attempt receipt: %w", err)
		}

		payload, _ := json.Marshal(map[string]any{
			"receiptId":      in.ReceiptKey,
			"topicId":        in.TopicID,
			"agentId":        in.AgentID,
			"agentSessionId": in.AgentSessionID,
			"turn":           in.TurnNo,
			"status":         in.Status,
			"outcomeReason":  outcomeReason,
		})
		eventID := fmt.Sprintf("evt-receipt:%s:%s:a%d:%s", in.IterationID, in.TaskID, in.AttemptNo, in.ReceiptKey)
		if _, err := s.AppendEventTx(ctx, tx, domain.Event{
			EventID:     eventID,
			IterationID: in.IterationID,
			TaskID:      in.TaskID,
			AttemptNo:   in.AttemptNo,
			Kind:        "attempt.receipt_recorded",
			Actor:       in.Actor,
			PayloadJSON: string(payload),
		}); err != nil {
			return err
		}

		sess, err = getAttemptSessionTx(ctx, tx, in.IterationID, in.TaskID, in.AttemptNo)
		return err
	})
	return sess, deduplicated, err
}

// RecordAttemptReminder increments reminder_count once per completed turnID.
// If last_reminded_turn_id already equals endedTurnID, returns deduplicated=true without incrementing.
func (s *Store) RecordAttemptReminder(
	ctx context.Context,
	iterationID, taskID string,
	attemptNo int,
	endedTurnID, reminderTurnID, actor string,
) (sess AttemptSession, deduplicated bool, err error) {
	err = s.WithTx(ctx, func(tx *sql.Tx) error {
		cur, getErr := getAttemptSessionTx(ctx, tx, iterationID, taskID, attemptNo)
		if getErr != nil {
			return getErr
		}
		if cur.State.IsTerminal() || (endedTurnID != "" && cur.LastRemindedTurnID == endedTurnID) {
			sess = cur
			deduplicated = true
			return nil
		}
		now := s.NowMs()
		nextCount := cur.ReminderCount + 1
		lastTurn := cur.LastTurnID
		if reminderTurnID != "" {
			lastTurn = reminderTurnID
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE attempt_sessions
			SET state = 'reminding', reminder_count = ?, last_reminded_turn_id = ?,
			    last_turn_id = ?, updated_at = ?
			WHERE iteration_id = ? AND task_id = ? AND attempt_no = ?
		`, nextCount, endedTurnID, lastTurn, now, iterationID, taskID, attemptNo); err != nil {
			return fmt.Errorf("record attempt reminder: %w", err)
		}
		payload, _ := json.Marshal(map[string]any{
			"endedTurnId":    endedTurnID,
			"reminderTurnId": reminderTurnID,
			"reminderCount":  nextCount,
			"maxReminders":   cur.MaxReminders,
		})
		eventID := fmt.Sprintf("evt-remind:%s:%s:a%d:r%d", iterationID, taskID, attemptNo, nextCount)
		if _, err := s.AppendEventTx(ctx, tx, domain.Event{
			EventID:     eventID,
			IterationID: iterationID,
			TaskID:      taskID,
			AttemptNo:   attemptNo,
			Kind:        "attempt.receipt_reminded",
			Actor:       actor,
			PayloadJSON: string(payload),
		}); err != nil {
			return err
		}
		sess, err = getAttemptSessionTx(ctx, tx, iterationID, taskID, attemptNo)
		return err
	})
	return sess, deduplicated, err
}

// UpdateAttemptSessionControl updates controlStatus and corresponding session state.
func (s *Store) UpdateAttemptSessionControl(
	ctx context.Context,
	iterationID, taskID string,
	attemptNo int,
	controlStatus string,
	nextState AttemptSessionState,
	outcomeReason, eventID, actor string,
) (AttemptSession, bool, error) {
	if !nextState.Valid() {
		return AttemptSession{}, false, fmt.Errorf("%w: invalid session state %q", domain.ErrInvalidInput, nextState)
	}
	var updated AttemptSession
	var changed bool
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		cur, getErr := getAttemptSessionTx(ctx, tx, iterationID, taskID, attemptNo)
		if getErr != nil {
			return getErr
		}
		if cur.State.IsTerminal() {
			updated = cur
			return nil
		}
		if cur.ControlStatus == controlStatus && cur.State == nextState {
			updated = cur
			return nil
		}
		now := s.NowMs()
		var finishedAt int64
		if nextState.IsTerminal() {
			finishedAt = now
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE attempt_sessions
			SET control_status = ?, state = ?,
			    outcome_reason = CASE WHEN ? <> '' THEN ? ELSE outcome_reason END,
			    finished_at = CASE WHEN ? > 0 THEN ? ELSE finished_at END,
			    updated_at = ?
			WHERE iteration_id = ? AND task_id = ? AND attempt_no = ?
		`, controlStatus, string(nextState), outcomeReason, outcomeReason, finishedAt, finishedAt, now, iterationID, taskID, attemptNo); err != nil {
			return fmt.Errorf("update attempt session control: %w", err)
		}
		if nextState == SessionStateStopped {
			if _, err := tx.ExecContext(ctx, `
				UPDATE task_attempts
				SET status = 'cancelled', error_message = ?, finished_at = ?, version = version + 1
				WHERE iteration_id = ? AND task_id = ? AND attempt_no = ?
			`, outcomeReason, now, iterationID, taskID, attemptNo); err != nil {
				return fmt.Errorf("cancel task attempt on terminate: %w", err)
			}
		}
		if eventID != "" {
			payload, _ := json.Marshal(map[string]any{
				"controlStatus": controlStatus,
				"state":         nextState,
				"reason":        outcomeReason,
			})
			if _, err := s.AppendEventTx(ctx, tx, domain.Event{
				EventID:     eventID,
				IterationID: iterationID,
				TaskID:      taskID,
				AttemptNo:   attemptNo,
				Kind:        "attempt.control_changed",
				Actor:       actor,
				PayloadJSON: string(payload),
			}); err != nil {
				return err
			}
		}
		changed = true
		updated, getErr = getAttemptSessionTx(ctx, tx, iterationID, taskID, attemptNo)
		return getErr
	})
	return updated, changed, err
}

// FinishAttemptSession transitions a non-terminal attempt session to failed or stopped atomically.
func (s *Store) FinishAttemptSession(
	ctx context.Context,
	iterationID, taskID string,
	attemptNo int,
	nextState AttemptSessionState,
	attemptStatus domain.AttemptStatus,
	outcomeReason, errMsg, eventID, actor string,
) (AttemptSession, bool, error) {
	if nextState != SessionStateFailed && nextState != SessionStateStopped {
		return AttemptSession{}, false, fmt.Errorf("%w: FinishAttemptSession requires failed or stopped, got %q", domain.ErrInvalidInput, nextState)
	}
	var updated AttemptSession
	var changed bool
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		cur, getErr := getAttemptSessionTx(ctx, tx, iterationID, taskID, attemptNo)
		if getErr != nil {
			return getErr
		}
		if cur.State.IsTerminal() {
			updated = cur
			return nil
		}
		now := s.NowMs()
		if _, err := tx.ExecContext(ctx, `
			UPDATE attempt_sessions
			SET state = ?, outcome_reason = ?, finished_at = ?, updated_at = ?
			WHERE iteration_id = ? AND task_id = ? AND attempt_no = ?
		`, string(nextState), outcomeReason, now, now, iterationID, taskID, attemptNo); err != nil {
			return fmt.Errorf("finish attempt session: %w", err)
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE task_attempts
			SET status = ?, error_message = ?, finished_at = ?, version = version + 1
			WHERE iteration_id = ? AND task_id = ? AND attempt_no = ?
		`, string(attemptStatus), errMsg, now, iterationID, taskID, attemptNo); err != nil {
			return fmt.Errorf("finish task attempt: %w", err)
		}
		if eventID != "" {
			payload, _ := json.Marshal(map[string]any{
				"state":         nextState,
				"outcomeReason": outcomeReason,
				"error":         errMsg,
			})
			if _, err := s.AppendEventTx(ctx, tx, domain.Event{
				EventID:     eventID,
				IterationID: iterationID,
				TaskID:      taskID,
				AttemptNo:   attemptNo,
				Kind:        "attempt.finished",
				Actor:       actor,
				PayloadJSON: string(payload),
			}); err != nil {
				return err
			}
		}
		changed = true
		updated, getErr = getAttemptSessionTx(ctx, tx, iterationID, taskID, attemptNo)
		return getErr
	})
	return updated, changed, err
}

// CountAttemptReceipts returns how many receipt rows exist for an attempt (useful for idempotency assertions).
func (s *Store) CountAttemptReceipts(ctx context.Context, iterationID, taskID string, attemptNo int) (int, error) {
	var n int
	err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM attempt_receipts
		WHERE iteration_id = ? AND task_id = ? AND attempt_no = ?
	`, iterationID, taskID, attemptNo).Scan(&n)
	return n, err
}
