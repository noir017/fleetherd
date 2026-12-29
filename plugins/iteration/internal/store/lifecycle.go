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

type PauseSessionKind string

const (
	PauseSessionExecution    PauseSessionKind = "execution"
	PauseSessionVerification PauseSessionKind = "verification"
	PauseSessionReworkManager PauseSessionKind = "rework_manager"
)

type PauseSessionAction string

const (
	PauseActionPaused             PauseSessionAction = "paused"
	PauseActionSkippedHumanPaused PauseSessionAction = "skipped_human_paused"
	PauseActionSkippedTakenOver   PauseSessionAction = "skipped_taken_over"
	PauseActionSkippedTerminated  PauseSessionAction = "skipped_terminated"
)

type ResumeSessionAction string

const (
	ResumeActionNone                ResumeSessionAction = ""
	ResumeActionResumed             ResumeSessionAction = "resumed"
	ResumeActionResumedAndContinued ResumeSessionAction = "resumed_and_continued"
	ResumeActionLeftToHuman         ResumeSessionAction = "left_to_human"
	ResumeActionAlreadyTerminated   ResumeSessionAction = "already_terminated"
	ResumeActionAlreadyFinished     ResumeSessionAction = "already_finished"
)

type ConfirmationAction string

const (
	ConfirmActionTerminate ConfirmationAction = "terminate"
	ConfirmActionDelete    ConfirmationAction = "delete"
)

func (a ConfirmationAction) Valid() bool {
	return a == ConfirmActionTerminate || a == ConfirmActionDelete
}

type ConfirmationStatus string

const (
	ConfirmStatusPending   ConfirmationStatus = "pending"
	ConfirmStatusConfirmed ConfirmationStatus = "confirmed"
	ConfirmStatusCancelled ConfirmationStatus = "cancelled"
	ConfirmStatusExpired   ConfirmationStatus = "expired"
)

type IterationPauseRecord struct {
	PauseID           string                 `json:"pauseId"`
	IterationID       string                 `json:"iterationId"`
	Mode              domain.IterationStatus `json:"mode"`
	Actor             string                 `json:"actor"`
	Reason            string                 `json:"reason,omitempty"`
	OperationID       string                 `json:"operationId,omitempty"`
	PausedAt          int64                  `json:"pausedAt"`
	ResumedAt         int64                  `json:"resumedAt,omitempty"`
	ResumedBy         string                 `json:"resumedBy,omitempty"`
	ResumeOperationID string                 `json:"resumeOperationId,omitempty"`
	Active            bool                   `json:"active"`
}

type IterationPauseSession struct {
	PauseID             string              `json:"pauseId"`
	IterationID         string              `json:"iterationId"`
	TopicID             string              `json:"topicId"`
	SessionKind         PauseSessionKind    `json:"sessionKind"`
	TaskID              string              `json:"taskId"`
	AttemptNo           int                 `json:"attemptNo,omitempty"`
	VerificationNo      int                 `json:"verificationNo,omitempty"`
	Cwd                 string              `json:"cwd,omitempty"`
	WorktreeRelPath     string              `json:"worktreeRelPath,omitempty"`
	PreControlStatus    string              `json:"preControlStatus,omitempty"`
	PrePausedBy         string              `json:"prePausedBy,omitempty"`
	PauseAction         PauseSessionAction  `json:"pauseAction"`
	PauseOperationID    string              `json:"pauseOperationId,omitempty"`
	ResumeAction        ResumeSessionAction `json:"resumeAction,omitempty"`
	ResumeOperationID   string              `json:"resumeOperationId,omitempty"`
	ContinueOperationID string              `json:"continueOperationId,omitempty"`
	CreatedAt           int64               `json:"createdAt"`
	UpdatedAt           int64               `json:"updatedAt"`
}

type IterationConfirmation struct {
	ConfirmationID string             `json:"confirmationId"`
	IterationID    string             `json:"iterationId"`
	Action         ConfirmationAction `json:"action"`
	Actor          string             `json:"actor"`
	Reason         string             `json:"reason,omitempty"`
	Status         ConfirmationStatus `json:"status"`
	CardID         string             `json:"cardId,omitempty"`
	OperationID    string             `json:"operationId,omitempty"`
	RequestedAt    int64              `json:"requestedAt"`
	ExpiresAt      int64              `json:"expiresAt,omitempty"`
	DecidedAt      int64              `json:"decidedAt,omitempty"`
	DecidedBy      string             `json:"decidedBy,omitempty"`
}

type IterationTombstone struct {
	IterationID  string `json:"iterationId"`
	FinalAction  string `json:"finalAction"`
	Actor        string `json:"actor"`
	Reason       string `json:"reason,omitempty"`
	OperationID  string `json:"operationId,omitempty"`
	TerminatedAt int64  `json:"terminatedAt,omitempty"`
	DeletedAt    int64  `json:"deletedAt,omitempty"`
	MemoryPurged bool   `json:"memoryPurged"`
	EffectsJSON  string `json:"effectsJson"`
	UpdatedAt    int64  `json:"updatedAt"`
}

type TerminateDBResult struct {
	Iteration      domain.Iteration
	Changed        bool
	ClaimsReleased int
	TasksCancelled int
	RulesDisabled  int
}

// CreatePauseRecordAndTransition atomically transitions an iteration into a paused state
// and inserts the active pause record.
func (s *Store) CreatePauseRecordAndTransition(
	ctx context.Context,
	rec IterationPauseRecord,
	expectedVersion int64,
	eventID string,
) (domain.Iteration, IterationPauseRecord, error) {
	if rec.Mode != domain.IterationPausedScheduling && rec.Mode != domain.IterationPausedImmediate {
		return domain.Iteration{}, IterationPauseRecord{}, fmt.Errorf("%w: invalid pause mode %q", domain.ErrInvalidInput, rec.Mode)
	}
	if strings.TrimSpace(rec.PauseID) == "" {
		return domain.Iteration{}, IterationPauseRecord{}, fmt.Errorf("%w: pauseId is required", domain.ErrInvalidInput)
	}
	var updated domain.Iteration
	now := s.NowMs()
	rec.PausedAt = now
	rec.Active = true

	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `
			UPDATE iterations
			SET status = ?, version = version + 1, updated_at = ?
			WHERE id = ? AND version = ?
		`, string(rec.Mode), now, rec.IterationID, expectedVersion)
		if err != nil {
			return fmt.Errorf("update iteration pause status: %w", err)
		}
		n, err := res.RowsAffected()
		if err != nil {
			return err
		}
		if n == 0 {
			if _, gErr := getIterationTx(ctx, tx, rec.IterationID); errors.Is(gErr, domain.ErrNotFound) {
				return gErr
			}
			return fmt.Errorf("%w: iteration %q expected version %d", domain.ErrVersionConflict, rec.IterationID, expectedVersion)
		}

		// Deactivate any superseded active pause record (e.g. paused_scheduling -> paused_immediate).
		if _, err := tx.ExecContext(ctx, `
			UPDATE iteration_pause_records
			SET active = 0
			WHERE iteration_id = ? AND active = 1
		`, rec.IterationID); err != nil {
			return fmt.Errorf("deactivate prior pause record: %w", err)
		}

		if _, err := tx.ExecContext(ctx, `
			INSERT INTO iteration_pause_records (
				pause_id, iteration_id, mode, actor, reason, operation_id,
				paused_at, resumed_at, resumed_by, resume_operation_id, active
			) VALUES (?, ?, ?, ?, ?, ?, ?, 0, '', '', 1)
		`, rec.PauseID, rec.IterationID, string(rec.Mode), rec.Actor, rec.Reason, rec.OperationID, now); err != nil {
			return fmt.Errorf("insert pause record: %w", err)
		}

		if eventID != "" {
			payload, _ := json.Marshal(map[string]any{
				"pauseId":     rec.PauseID,
				"mode":        rec.Mode,
				"reason":      rec.Reason,
				"operationId": rec.OperationID,
			})
			if _, err := s.AppendEventTx(ctx, tx, domain.Event{
				EventID:     eventID,
				IterationID: rec.IterationID,
				Kind:        "iteration." + string(rec.Mode),
				Actor:       rec.Actor,
				PayloadJSON: string(payload),
			}); err != nil {
				return err
			}
		}

		updated, err = getIterationTx(ctx, tx, rec.IterationID)
		return err
	})
	if err != nil {
		return domain.Iteration{}, IterationPauseRecord{}, err
	}
	return updated, rec, nil
}

// UpsertPauseSession records or updates a session's pause/resume tracking under a pause epoch.
func (s *Store) UpsertPauseSession(ctx context.Context, ps IterationPauseSession) (IterationPauseSession, error) {
	now := s.NowMs()
	if ps.CreatedAt == 0 {
		ps.CreatedAt = now
	}
	ps.UpdatedAt = now
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO iteration_pause_sessions (
			pause_id, iteration_id, topic_id, session_kind, task_id,
			attempt_no, verification_no, cwd, worktree_rel_path,
			pre_control_status, pre_paused_by, pause_action, pause_operation_id,
			resume_action, resume_operation_id, continue_operation_id,
			created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(pause_id, topic_id) DO UPDATE SET
			resume_action = excluded.resume_action,
			resume_operation_id = excluded.resume_operation_id,
			continue_operation_id = excluded.continue_operation_id,
			updated_at = excluded.updated_at
	`,
		ps.PauseID, ps.IterationID, ps.TopicID, string(ps.SessionKind), ps.TaskID,
		ps.AttemptNo, ps.VerificationNo, ps.Cwd, ps.WorktreeRelPath,
		ps.PreControlStatus, ps.PrePausedBy, string(ps.PauseAction), ps.PauseOperationID,
		string(ps.ResumeAction), ps.ResumeOperationID, ps.ContinueOperationID,
		ps.CreatedAt, ps.UpdatedAt,
	)
	if err != nil {
		return IterationPauseSession{}, fmt.Errorf("upsert pause session: %w", err)
	}
	return ps, nil
}

// GetActivePauseRecord returns the currently active pause record for an iteration, if any.
func (s *Store) GetActivePauseRecord(ctx context.Context, iterationID string) (IterationPauseRecord, bool, error) {
	var rec IterationPauseRecord
	var mode string
	var activeInt int
	err := s.db.QueryRowContext(ctx, `
		SELECT pause_id, iteration_id, mode, actor, reason, operation_id,
			paused_at, resumed_at, resumed_by, resume_operation_id, active
		FROM iteration_pause_records
		WHERE iteration_id = ? AND active = 1
		ORDER BY paused_at DESC
		LIMIT 1
	`, iterationID).Scan(
		&rec.PauseID, &rec.IterationID, &mode, &rec.Actor, &rec.Reason, &rec.OperationID,
		&rec.PausedAt, &rec.ResumedAt, &rec.ResumedBy, &rec.ResumeOperationID, &activeInt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return IterationPauseRecord{}, false, nil
	}
	if err != nil {
		return IterationPauseRecord{}, false, fmt.Errorf("get active pause record: %w", err)
	}
	rec.Mode = domain.IterationStatus(mode)
	rec.Active = activeInt != 0
	return rec, true, nil
}

// ListPauseSessions lists all session entries recorded under a pause epoch.
func (s *Store) ListPauseSessions(ctx context.Context, pauseID string) ([]IterationPauseSession, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT pause_id, iteration_id, topic_id, session_kind, task_id,
			attempt_no, verification_no, cwd, worktree_rel_path,
			pre_control_status, pre_paused_by, pause_action, pause_operation_id,
			resume_action, resume_operation_id, continue_operation_id,
			created_at, updated_at
		FROM iteration_pause_sessions
		WHERE pause_id = ?
		ORDER BY created_at ASC, topic_id ASC
	`, pauseID)
	if err != nil {
		return nil, fmt.Errorf("list pause sessions: %w", err)
	}
	defer func() { _ = rows.Close() }()

	var out []IterationPauseSession
	for rows.Next() {
		var ps IterationPauseSession
		var kind, pAction, rAction string
		if err := rows.Scan(
			&ps.PauseID, &ps.IterationID, &ps.TopicID, &kind, &ps.TaskID,
			&ps.AttemptNo, &ps.VerificationNo, &ps.Cwd, &ps.WorktreeRelPath,
			&ps.PreControlStatus, &ps.PrePausedBy, &pAction, &ps.PauseOperationID,
			&rAction, &ps.ResumeOperationID, &ps.ContinueOperationID,
			&ps.CreatedAt, &ps.UpdatedAt,
		); err != nil {
			return nil, fmt.Errorf("scan pause session: %w", err)
		}
		ps.SessionKind = PauseSessionKind(kind)
		ps.PauseAction = PauseSessionAction(pAction)
		ps.ResumeAction = ResumeSessionAction(rAction)
		out = append(out, ps)
	}
	return out, rows.Err()
}

// CompleteResumeAndTransition atomically marks active pause records resumed and transitions the iteration back to running.
func (s *Store) CompleteResumeAndTransition(
	ctx context.Context,
	iterationID string,
	expectedVersion int64,
	pauseID, actor, reason, operationID, eventID string,
) (domain.Iteration, error) {
	var updated domain.Iteration
	now := s.NowMs()

	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `
			UPDATE iterations
			SET status = ?, version = version + 1, updated_at = ?
			WHERE id = ? AND version = ?
		`, string(domain.IterationRunning), now, iterationID, expectedVersion)
		if err != nil {
			return fmt.Errorf("resume iteration status: %w", err)
		}
		n, err := res.RowsAffected()
		if err != nil {
			return err
		}
		if n == 0 {
			if _, gErr := getIterationTx(ctx, tx, iterationID); errors.Is(gErr, domain.ErrNotFound) {
				return gErr
			}
			return fmt.Errorf("%w: iteration %q expected version %d", domain.ErrVersionConflict, iterationID, expectedVersion)
		}

		if _, err := tx.ExecContext(ctx, `
			UPDATE iteration_pause_records
			SET active = 0, resumed_at = ?, resumed_by = ?, resume_operation_id = ?
			WHERE iteration_id = ? AND active = 1
		`, now, actor, operationID, iterationID); err != nil {
			return fmt.Errorf("close active pause record: %w", err)
		}

		if eventID != "" {
			payload, _ := json.Marshal(map[string]any{
				"pauseId":     pauseID,
				"reason":      reason,
				"operationId": operationID,
			})
			if _, err := s.AppendEventTx(ctx, tx, domain.Event{
				EventID:     eventID,
				IterationID: iterationID,
				Kind:        "iteration.resumed",
				Actor:       actor,
				PayloadJSON: string(payload),
			}); err != nil {
				return err
			}
		}

		updated, err = getIterationTx(ctx, tx, iterationID)
		return err
	})
	if err != nil {
		return domain.Iteration{}, err
	}
	return updated, nil
}

// ListActiveAttemptSessionsByIteration lists all non-terminal attempt sessions for a single iteration.
func (s *Store) ListActiveAttemptSessionsByIteration(ctx context.Context, iterationID string) ([]AttemptSession, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT iteration_id, task_id, attempt_no, topic_key, topic_id, agent_id, model, thinking,
			host, cwd, worktree_rel_path, grant_id, scope_id, purpose, parent_topic_id,
			open_operation_id, send_operation_id, state, control_status, outcome_reason,
			agent_session_id, last_turn_id, last_turn_seq, reminder_count, max_reminders,
			last_reminded_turn_id, prompt_truncated, prompt_runes, receipt_id,
			receipt_fingerprint, receipt_turn, receipt_summary, receipt_artifacts_json,
			receipt_at, created_at, updated_at, finished_at
		FROM attempt_sessions
		WHERE iteration_id = ? AND state NOT IN ('succeeded', 'failed', 'stopped')
		ORDER BY created_at ASC, task_id ASC, attempt_no ASC
	`, iterationID)
	if err != nil {
		return nil, fmt.Errorf("list active attempt sessions by iteration: %w", err)
	}
	defer func() { _ = rows.Close() }()

	var out []AttemptSession
	for rows.Next() {
		sess, err := scanAttemptSession(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, sess)
	}
	return out, rows.Err()
}

// ListActiveVerificationRunsByIteration lists all non-terminal verification runs for a single iteration.
func (s *Store) ListActiveVerificationRunsByIteration(ctx context.Context, iterationID string) ([]VerificationRun, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT `+verificationRunSelectCols+` FROM verification_runs WHERE iteration_id = ? AND outcome IN ('opening', 'running', 'paused', 'taken_over') ORDER BY created_at ASC, task_id ASC, verification_no ASC`,
		iterationID,
	)
	if err != nil {
		return nil, fmt.Errorf("list active verification runs by iteration: %w", err)
	}
	defer func() { _ = rows.Close() }()

	var out []VerificationRun
	for rows.Next() {
		run, err := scanVerificationRun(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, run)
	}
	return out, rows.Err()
}

// CreateConfirmation persists a pending human confirmation request for a destructive lifecycle action.
func (s *Store) CreateConfirmation(ctx context.Context, c IterationConfirmation) (IterationConfirmation, error) {
	if strings.TrimSpace(c.ConfirmationID) == "" || strings.TrimSpace(c.IterationID) == "" {
		return IterationConfirmation{}, fmt.Errorf("%w: confirmationId and iterationId are required", domain.ErrInvalidInput)
	}
	if !c.Action.Valid() {
		return IterationConfirmation{}, fmt.Errorf("%w: invalid confirmation action %q", domain.ErrInvalidInput, c.Action)
	}
	now := s.NowMs()
	if c.RequestedAt == 0 {
		c.RequestedAt = now
	}
	c.Status = ConfirmStatusPending
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO iteration_confirmations (
			confirmation_id, iteration_id, action, actor, reason, status,
			card_id, operation_id, requested_at, expires_at, decided_at, decided_by
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '')
	`, c.ConfirmationID, c.IterationID, string(c.Action), c.Actor, c.Reason, string(c.Status),
		c.CardID, c.OperationID, c.RequestedAt, c.ExpiresAt)
	if err != nil {
		if isUniqueConstraintErr(err) {
			return IterationConfirmation{}, fmt.Errorf("%w: confirmation %q already exists", domain.ErrDuplicate, c.ConfirmationID)
		}
		return IterationConfirmation{}, fmt.Errorf("insert confirmation: %w", err)
	}
	return c, nil
}

// UpdateConfirmationCardID attaches a gateway card ID to a pending confirmation.
func (s *Store) UpdateConfirmationCardID(ctx context.Context, confirmationID, cardID string) error {
	_, err := s.db.ExecContext(ctx, `
		UPDATE iteration_confirmations SET card_id = ? WHERE confirmation_id = ?
	`, cardID, confirmationID)
	return err
}

// GetConfirmation retrieves a confirmation by ID.
func (s *Store) GetConfirmation(ctx context.Context, confirmationID string) (IterationConfirmation, error) {
	return scanConfirmationRow(s.db.QueryRowContext(ctx, `
		SELECT confirmation_id, iteration_id, action, actor, reason, status,
			card_id, operation_id, requested_at, expires_at, decided_at, decided_by
		FROM iteration_confirmations
		WHERE confirmation_id = ?
	`, confirmationID))
}

// GetConfirmationByCardID retrieves a confirmation by its gateway card ID.
func (s *Store) GetConfirmationByCardID(ctx context.Context, cardID string) (IterationConfirmation, error) {
	return scanConfirmationRow(s.db.QueryRowContext(ctx, `
		SELECT confirmation_id, iteration_id, action, actor, reason, status,
			card_id, operation_id, requested_at, expires_at, decided_at, decided_by
		FROM iteration_confirmations
		WHERE card_id = ?
	`, cardID))
}

// ListPendingConfirmations lists pending confirmations for an iteration.
func (s *Store) ListPendingConfirmations(ctx context.Context, iterationID string) ([]IterationConfirmation, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT confirmation_id, iteration_id, action, actor, reason, status,
			card_id, operation_id, requested_at, expires_at, decided_at, decided_by
		FROM iteration_confirmations
		WHERE iteration_id = ? AND status = 'pending'
		ORDER BY requested_at DESC
	`, iterationID)
	if err != nil {
		return nil, fmt.Errorf("list pending confirmations: %w", err)
	}
	defer func() { _ = rows.Close() }()

	var out []IterationConfirmation
	for rows.Next() {
		c, err := scanConfirmationRow(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

func scanConfirmationRow(sc rowScanner) (IterationConfirmation, error) {
	var c IterationConfirmation
	var action, status string
	err := sc.Scan(
		&c.ConfirmationID, &c.IterationID, &action, &c.Actor, &c.Reason, &status,
		&c.CardID, &c.OperationID, &c.RequestedAt, &c.ExpiresAt, &c.DecidedAt, &c.DecidedBy,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return IterationConfirmation{}, fmt.Errorf("%w: confirmation", domain.ErrNotFound)
	}
	if err != nil {
		return IterationConfirmation{}, fmt.Errorf("scan confirmation: %w", err)
	}
	c.Action = ConfirmationAction(action)
	c.Status = ConfirmationStatus(status)
	return c, nil
}

// ConsumeConfirmation atomically validates and marks a pending confirmation as confirmed.
// Returns ErrVersionConflict if already used/cancelled, ErrInvalidInput if mismatched, or ErrNotFound.
func (s *Store) ConsumeConfirmation(
	ctx context.Context,
	confirmationID, iterationID string,
	action ConfirmationAction,
	decidedBy string,
) (IterationConfirmation, bool, error) {
	var out IterationConfirmation
	var expired bool
	now := s.NowMs()

	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		c, err := scanConfirmationRow(tx.QueryRowContext(ctx, `
			SELECT confirmation_id, iteration_id, action, actor, reason, status,
				card_id, operation_id, requested_at, expires_at, decided_at, decided_by
			FROM iteration_confirmations
			WHERE confirmation_id = ?
		`, confirmationID))
		if err != nil {
			return err
		}
		if c.IterationID != iterationID || c.Action != action {
			return fmt.Errorf("%w: confirmation %q does not match iteration %q action %q",
				domain.ErrInvalidInput, confirmationID, iterationID, action)
		}
		if c.Status != ConfirmStatusPending {
			return fmt.Errorf("%w: confirmation %q is already %s", domain.ErrVersionConflict, confirmationID, c.Status)
		}
		if c.ExpiresAt > 0 && now > c.ExpiresAt {
			expired = true
			_, _ = tx.ExecContext(ctx, `
				UPDATE iteration_confirmations
				SET status = 'expired', decided_at = ?, decided_by = 'system:expiry'
				WHERE confirmation_id = ? AND status = 'pending'
			`, now, confirmationID)
			return nil
		}

		res, err := tx.ExecContext(ctx, `
			UPDATE iteration_confirmations
			SET status = 'confirmed', decided_at = ?, decided_by = ?
			WHERE confirmation_id = ? AND status = 'pending'
		`, now, decidedBy, confirmationID)
		if err != nil {
			return fmt.Errorf("consume confirmation: %w", err)
		}
		n, _ := res.RowsAffected()
		if n == 0 {
			return fmt.Errorf("%w: confirmation %q was concurrently modified", domain.ErrVersionConflict, confirmationID)
		}
		c.Status = ConfirmStatusConfirmed
		c.DecidedAt = now
		c.DecidedBy = decidedBy
		out = c
		return nil
	})
	if err != nil {
		return IterationConfirmation{}, false, err
	}
	return out, expired, nil
}

// CancelConfirmation marks a pending confirmation as cancelled.
func (s *Store) CancelConfirmation(ctx context.Context, confirmationID, actor string) (IterationConfirmation, error) {
	now := s.NowMs()
	var out IterationConfirmation
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		c, err := scanConfirmationRow(tx.QueryRowContext(ctx, `
			SELECT confirmation_id, iteration_id, action, actor, reason, status,
				card_id, operation_id, requested_at, expires_at, decided_at, decided_by
			FROM iteration_confirmations
			WHERE confirmation_id = ?
		`, confirmationID))
		if err != nil {
			return err
		}
		if c.Status == ConfirmStatusCancelled {
			out = c
			return nil
		}
		if c.Status != ConfirmStatusPending {
			return fmt.Errorf("%w: confirmation %q is already %s", domain.ErrVersionConflict, confirmationID, c.Status)
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE iteration_confirmations
			SET status = 'cancelled', decided_at = ?, decided_by = ?
			WHERE confirmation_id = ? AND status = 'pending'
		`, now, actor, confirmationID); err != nil {
			return err
		}
		c.Status = ConfirmStatusCancelled
		c.DecidedAt = now
		c.DecidedBy = actor
		out = c
		return nil
	})
	return out, err
}

// TerminateIterationTx atomically transitions an iteration to terminated, releases active claims,
// cancels non-terminal queued/running/verifying/reopened tasks (preserving accepted/pending_accept/artifacts/records),
// disables schedule rules, cancels pending recovery retries, clears planner lease, and records a tombstone.
func (s *Store) TerminateIterationTx(
	ctx context.Context,
	iterationID, actor, reason, operationID, eventID string,
) (TerminateDBResult, error) {
	var out TerminateDBResult
	now := s.NowMs()

	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		it, err := getIterationTx(ctx, tx, iterationID)
		if err != nil {
			return err
		}
		if it.Status == domain.IterationTerminated {
			out.Iteration = it
			out.Changed = false
			return nil
		}

		// 1. Transition iteration to terminated and release planner lease.
		if _, err := tx.ExecContext(ctx, `
			UPDATE iterations
			SET status = 'terminated',
				version = version + 1,
				active_planner_session_id = '',
				planner_lease_token = '',
				planner_lease_expires_at = 0,
				updated_at = ?
			WHERE id = ?
		`, now, iterationID); err != nil {
			return fmt.Errorf("terminate iteration: %w", err)
		}

		// 2. Release all active dispatch claims.
		resClaims, err := tx.ExecContext(ctx, `
			UPDATE dispatch_claims
			SET state = 'released', release_reason = 'iteration_terminated',
				finished_at = ?, updated_at = ?
			WHERE iteration_id = ? AND state IN ('claimed', 'dispatched')
		`, now, now, iterationID)
		if err != nil {
			return fmt.Errorf("release dispatch claims on terminate: %w", err)
		}
		if n, _ := resClaims.RowsAffected(); n > 0 {
			out.ClaimsReleased = int(n)
		}

		// 3. Cancel queued, pending_approval, running, verifying, and reopened tasks.
		// Preserve accepted, pending_accept (completed work), failed, skipped, and cancelled tasks.
		resTasks, err := tx.ExecContext(ctx, `
			UPDATE tasks
			SET status = 'cancelled', wait_reason = 'iteration_terminated',
				version = version + 1, updated_at = ?
			WHERE iteration_id = ?
				AND status IN ('pending_approval', 'queued', 'running', 'verifying', 'reopened')
		`, now, iterationID)
		if err != nil {
			return fmt.Errorf("cancel tasks on terminate: %w", err)
		}
		if n, _ := resTasks.RowsAffected(); n > 0 {
			out.TasksCancelled = int(n)
		}

		// 4. Disable all schedule rules so no new scheduled tasks enqueue.
		resRules, err := tx.ExecContext(ctx, `
			UPDATE schedule_rules
			SET enabled = 0, updated_at = ?
			WHERE iteration_id = ? AND enabled = 1
		`, now, iterationID)
		if err != nil {
			return fmt.Errorf("disable schedule rules on terminate: %w", err)
		}
		if n, _ := resRules.RowsAffected(); n > 0 {
			out.RulesDisabled = int(n)
		}

		// 5. Deactivate any active pause records.
		if _, err := tx.ExecContext(ctx, `
			UPDATE iteration_pause_records
			SET active = 0
			WHERE iteration_id = ? AND active = 1
		`, iterationID); err != nil {
			return fmt.Errorf("deactivate pause records on terminate: %w", err)
		}

		// 6. Cancel pending recovery states so no backoff or waiting-candidate retry fires.
		if _, err := tx.ExecContext(ctx, `
			UPDATE task_recovery_states
			SET state = 'cancelled', next_retry_at = 0, updated_at = ?
			WHERE iteration_id = ? AND state NOT IN ('resolved', 'cancelled')
		`, now, iterationID); err != nil {
			return fmt.Errorf("cancel recovery states on terminate: %w", err)
		}

		// 7. Append audit event.
		if eventID != "" {
			payload, _ := json.Marshal(map[string]any{
				"reason":         reason,
				"operationId":    operationID,
				"claimsReleased": out.ClaimsReleased,
				"tasksCancelled": out.TasksCancelled,
				"rulesDisabled":  out.RulesDisabled,
			})
			if _, err := s.AppendEventTx(ctx, tx, domain.Event{
				EventID:     eventID,
				IterationID: iterationID,
				Kind:        "iteration.terminated",
				Actor:       actor,
				PayloadJSON: string(payload),
			}); err != nil {
				return err
			}
		}

		// 8. Record tombstone.
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO iteration_tombstones (
				iteration_id, final_action, actor, reason, operation_id,
				terminated_at, deleted_at, memory_purged, effects_json, updated_at
			) VALUES (?, 'terminated', ?, ?, ?, ?, 0, 0, '{}', ?)
			ON CONFLICT(iteration_id) DO UPDATE SET
				final_action = 'terminated',
				actor = excluded.actor,
				reason = excluded.reason,
				operation_id = excluded.operation_id,
				terminated_at = excluded.terminated_at,
				updated_at = excluded.updated_at
		`, iterationID, actor, reason, operationID, now, now); err != nil {
			return fmt.Errorf("upsert terminated tombstone: %w", err)
		}

		updated, err := getIterationTx(ctx, tx, iterationID)
		if err != nil {
			return err
		}
		out.Iteration = updated
		out.Changed = true
		return nil
	})
	if err != nil {
		return TerminateDBResult{}, err
	}
	return out, nil
}

// UpdateTombstoneEffects updates the recorded effects JSON on an iteration tombstone.
func (s *Store) UpdateTombstoneEffects(ctx context.Context, iterationID, effectsJSON string) error {
	_, err := s.db.ExecContext(ctx, `
		UPDATE iteration_tombstones SET effects_json = ?, updated_at = ? WHERE iteration_id = ?
	`, effectsJSON, s.NowMs(), iterationID)
	return err
}

// DeleteIterationTx deletes an already-terminated iteration (cascading child rows) and persists a deleted tombstone.
func (s *Store) DeleteIterationTx(
	ctx context.Context,
	iterationID, actor, reason, operationID string,
	memoryPurged bool,
	effectsJSON string,
) (bool, error) {
	now := s.NowMs()
	if effectsJSON == "" {
		effectsJSON = "{}"
	}
	purgedInt := 0
	if memoryPurged {
		purgedInt = 1
	}
	var deleted bool
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `DELETE FROM iterations WHERE id = ?`, iterationID)
		if err != nil {
			return fmt.Errorf("delete iteration %q: %w", iterationID, err)
		}
		n, _ := res.RowsAffected()
		deleted = n > 0

		// Expire any remaining pending confirmations for this iteration.
		_, _ = tx.ExecContext(ctx, `
			UPDATE iteration_confirmations
			SET status = 'cancelled', decided_at = ?, decided_by = ?
			WHERE iteration_id = ? AND status = 'pending'
		`, now, actor, iterationID)

		if _, err := tx.ExecContext(ctx, `
			INSERT INTO iteration_tombstones (
				iteration_id, final_action, actor, reason, operation_id,
				terminated_at, deleted_at, memory_purged, effects_json, updated_at
			) VALUES (?, 'deleted', ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(iteration_id) DO UPDATE SET
				final_action = 'deleted',
				actor = excluded.actor,
				reason = excluded.reason,
				operation_id = excluded.operation_id,
				deleted_at = excluded.deleted_at,
				memory_purged = CASE WHEN excluded.memory_purged = 1 THEN 1 ELSE iteration_tombstones.memory_purged END,
				effects_json = excluded.effects_json,
				updated_at = excluded.updated_at
		`, iterationID, actor, reason, operationID, now, now, purgedInt, effectsJSON, now); err != nil {
			return fmt.Errorf("upsert deleted tombstone: %w", err)
		}
		return nil
	})
	if err == nil && deleted {
		// Scrub deleted rows (e.g. session_openings containing injected memory) from SQLite pages and WAL.
		_, _ = s.db.ExecContext(ctx, `PRAGMA secure_delete = ON`)
		_, _ = s.db.ExecContext(ctx, `VACUUM`)
		_, _ = s.db.ExecContext(ctx, `PRAGMA wal_checkpoint(TRUNCATE)`)
	}
	return deleted, err
}

// GetTombstone retrieves the termination/deletion tombstone for an iteration, if any.
func (s *Store) GetTombstone(ctx context.Context, iterationID string) (IterationTombstone, bool, error) {
	var t IterationTombstone
	var purged int
	err := s.db.QueryRowContext(ctx, `
		SELECT iteration_id, final_action, actor, reason, operation_id,
			terminated_at, deleted_at, memory_purged, effects_json, updated_at
		FROM iteration_tombstones
		WHERE iteration_id = ?
	`, iterationID).Scan(
		&t.IterationID, &t.FinalAction, &t.Actor, &t.Reason, &t.OperationID,
		&t.TerminatedAt, &t.DeletedAt, &purged, &t.EffectsJSON, &t.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return IterationTombstone{}, false, nil
	}
	if err != nil {
		return IterationTombstone{}, false, fmt.Errorf("get tombstone: %w", err)
	}
	t.MemoryPurged = purged != 0
	return t, true, nil
}
