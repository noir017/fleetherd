package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

// CreateIteration persists a new iteration and an initial audit event atomically.
func (s *Store) CreateIteration(ctx context.Context, it domain.Iteration, eventID, actor string) (domain.Iteration, error) {
	if !domain.StableIDRegexp.MatchString(it.ID) {
		return domain.Iteration{}, fmt.Errorf("%w: invalid iteration id %q", domain.ErrInvalidInput, it.ID)
	}
	if strings.TrimSpace(it.Title) == "" {
		return domain.Iteration{}, fmt.Errorf("%w: iteration title is required", domain.ErrInvalidInput)
	}
	if it.Status == "" {
		it.Status = domain.IterationDraft
	}
	if !it.Status.Valid() {
		return domain.Iteration{}, fmt.Errorf("%w: invalid iteration status %q", domain.ErrInvalidInput, it.Status)
	}
	if it.MaxConcurrency <= 0 {
		it.MaxConcurrency = 1
	}
	if it.VerificationMode == "" {
		it.VerificationMode = domain.VerifyAll
	}
	if !it.VerificationMode.Valid() {
		return domain.Iteration{}, fmt.Errorf("%w: invalid verification mode %q", domain.ErrInvalidInput, it.VerificationMode)
	}
	if it.ManagerDailyTokenLimit < 0 || it.WorkerDailyTokenLimit < 0 {
		return domain.Iteration{}, fmt.Errorf("%w: token limits must be non-negative", domain.ErrInvalidInput)
	}

	now := s.NowMs()
	it.Version = 1
	it.CreatedAt = now
	it.UpdatedAt = now
	it.PlanFingerprint = domain.ComputePlanFingerprint(it.Direction, nil, nil)

	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `
			INSERT INTO iterations (
				id, title, direction, status, version, max_concurrency, verification_mode,
				active_planner_session_id, planner_lease_token, planner_lease_expires_at,
				plan_fingerprint, last_planned_fingerprint, last_planned_at,
				manager_daily_token_limit, worker_daily_token_limit,
				created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`,
			it.ID, it.Title, it.Direction, string(it.Status), it.Version, it.MaxConcurrency, string(it.VerificationMode),
			it.ActivePlannerSessionID, it.PlannerLeaseToken, it.PlannerLeaseExpiresAt,
			it.PlanFingerprint, it.LastPlannedFingerprint, it.LastPlannedAt,
			it.ManagerDailyTokenLimit, it.WorkerDailyTokenLimit,
			it.CreatedAt, it.UpdatedAt,
		)
		if err != nil {
			if isUniqueConstraintErr(err) {
				return fmt.Errorf("%w: iteration %q already exists", domain.ErrDuplicate, it.ID)
			}
			return fmt.Errorf("insert iteration: %w", err)
		}
		if eventID != "" {
			if _, err := s.AppendEventTx(ctx, tx, domain.Event{
				EventID:     eventID,
				IterationID: it.ID,
				Kind:        "iteration.created",
				Actor:       actor,
				PayloadJSON: "{}",
			}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return domain.Iteration{}, err
	}
	return it, nil
}

// GetIteration retrieves an iteration by ID.
func (s *Store) GetIteration(ctx context.Context, id string) (domain.Iteration, error) {
	return getIterationQuery(ctx, s.db, id)
}

// GetIterationTx retrieves an iteration by ID inside an existing transaction.
func (s *Store) GetIterationTx(ctx context.Context, tx *sql.Tx, id string) (domain.Iteration, error) {
	return getIterationQuery(ctx, tx, id)
}

func getIterationTx(ctx context.Context, tx *sql.Tx, id string) (domain.Iteration, error) {
	return getIterationQuery(ctx, tx, id)
}

type queryRower interface {
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

func getIterationQuery(ctx context.Context, q queryRower, id string) (domain.Iteration, error) {
	var it domain.Iteration
	var status, verifyMode string
	err := q.QueryRowContext(ctx, `
		SELECT id, title, direction, status, version, max_concurrency, verification_mode,
			active_planner_session_id, planner_lease_token, planner_lease_expires_at,
			plan_fingerprint, last_planned_fingerprint, last_planned_at,
			manager_daily_token_limit, worker_daily_token_limit,
			created_at, updated_at
		FROM iterations WHERE id = ?
	`, id).Scan(
		&it.ID, &it.Title, &it.Direction, &status, &it.Version, &it.MaxConcurrency, &verifyMode,
		&it.ActivePlannerSessionID, &it.PlannerLeaseToken, &it.PlannerLeaseExpiresAt,
		&it.PlanFingerprint, &it.LastPlannedFingerprint, &it.LastPlannedAt,
		&it.ManagerDailyTokenLimit, &it.WorkerDailyTokenLimit,
		&it.CreatedAt, &it.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.Iteration{}, fmt.Errorf("%w: iteration %q", domain.ErrNotFound, id)
	}
	if err != nil {
		return domain.Iteration{}, fmt.Errorf("select iteration %q: %w", id, err)
	}
	it.Status = domain.IterationStatus(status)
	it.VerificationMode = domain.VerificationMode(verifyMode)
	return it, nil
}

// UpdateIterationStatus updates an iteration's status using optimistic concurrency control.
func (s *Store) UpdateIterationStatus(
	ctx context.Context,
	id string,
	expectedVersion int64,
	nextStatus domain.IterationStatus,
	eventID, actor string,
) (domain.Iteration, error) {
	if !nextStatus.Valid() {
		return domain.Iteration{}, fmt.Errorf("%w: invalid iteration status %q", domain.ErrInvalidInput, nextStatus)
	}
	var updated domain.Iteration
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		now := s.NowMs()
		res, err := tx.ExecContext(ctx, `
			UPDATE iterations
			SET status = ?, version = version + 1, updated_at = ?
			WHERE id = ? AND version = ?
		`, string(nextStatus), now, id, expectedVersion)
		if err != nil {
			return fmt.Errorf("update iteration status: %w", err)
		}
		n, err := res.RowsAffected()
		if err != nil {
			return err
		}
		if n == 0 {
			if _, getErr := getIterationTx(ctx, tx, id); errors.Is(getErr, domain.ErrNotFound) {
				return getErr
			}
			return fmt.Errorf("%w: iteration %q expected version %d", domain.ErrVersionConflict, id, expectedVersion)
		}
		if eventID != "" {
			if _, err := s.AppendEventTx(ctx, tx, domain.Event{
				EventID:     eventID,
				IterationID: id,
				Kind:        "iteration.status_changed",
				Actor:       actor,
				PayloadJSON: fmt.Sprintf(`{"status":%q}`, nextStatus),
			}); err != nil {
				return err
			}
		}
		updated, err = getIterationTx(ctx, tx, id)
		return err
	})
	if err != nil {
		return domain.Iteration{}, err
	}
	return updated, nil
}

// RefreshPlanFingerprintTx recomputes and stores the iteration's plan_fingerprint inside tx.
func (s *Store) RefreshPlanFingerprintTx(ctx context.Context, tx *sql.Tx, iterationID string) (string, error) {
	it, err := getIterationTx(ctx, tx, iterationID)
	if err != nil {
		return "", err
	}
	tasks, err := listTasksTx(ctx, tx, iterationID)
	if err != nil {
		return "", err
	}
	edges, err := listEdgesTx(ctx, tx, iterationID)
	if err != nil {
		return "", err
	}
	fp := domain.ComputePlanFingerprint(it.Direction, tasks, edges)
	if _, err := tx.ExecContext(ctx, `
		UPDATE iterations SET plan_fingerprint = ?, updated_at = ? WHERE id = ?
	`, fp, s.NowMs(), iterationID); err != nil {
		return "", fmt.Errorf("update plan_fingerprint: %w", err)
	}
	return fp, nil
}
