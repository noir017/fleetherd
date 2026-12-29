package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

type PlanReviewPolicy string

const (
	PlanReviewAuto        PlanReviewPolicy = "auto"
	PlanReviewFirstReview PlanReviewPolicy = "first_review"
	PlanReviewEveryChange PlanReviewPolicy = "every_change"
)

func (p PlanReviewPolicy) Valid() bool {
	switch p {
	case PlanReviewAuto, PlanReviewFirstReview, PlanReviewEveryChange:
		return true
	default:
		return false
	}
}

type PlanVersionStatus string

const (
	PlanVersionPendingApproval PlanVersionStatus = "pending_approval"
	PlanVersionApproved        PlanVersionStatus = "approved"
	PlanVersionRejected        PlanVersionStatus = "rejected"
	PlanVersionSuperseded      PlanVersionStatus = "superseded"
)

func (s PlanVersionStatus) Valid() bool {
	switch s {
	case PlanVersionPendingApproval, PlanVersionApproved, PlanVersionRejected, PlanVersionSuperseded:
		return true
	default:
		return false
	}
}

type PlanSettings struct {
	IterationID     string           `json:"iterationId"`
	ReviewPolicy    PlanReviewPolicy `json:"reviewPolicy"`
	ActiveVersionNo int              `json:"activeVersionNo"`
	FirstApprovedAt int64            `json:"firstApprovedAt,omitempty"`
	UpdatedAt       int64            `json:"updatedAt,omitempty"`
}

type PlanVersionRecord struct {
	IterationID      string            `json:"iterationId"`
	VersionNo        int               `json:"versionNo"`
	ParentVersionNo  int               `json:"parentVersionNo,omitempty"`
	Status           PlanVersionStatus `json:"status"`
	ReviewPolicy     PlanReviewPolicy  `json:"reviewPolicy"`
	PlanFingerprint  string            `json:"planFingerprint"`
	Direction        string            `json:"direction"`
	SnapshotJSON     string            `json:"snapshotJson"`
	DiffJSON         string            `json:"diffJson"`
	RequiresHuman    bool              `json:"requiresHuman"`
	HumanReasonsJSON string            `json:"humanReasonsJson"`
	CreatedBy        string            `json:"createdBy,omitempty"`
	DecidedBy        string            `json:"decidedBy,omitempty"`
	DecisionNote     string            `json:"decisionNote,omitempty"`
	CreatedAt        int64             `json:"createdAt"`
	DecidedAt        int64             `json:"decidedAt,omitempty"`
}

// GetPlanSettingsTx returns the iteration's plan review settings, defaulting to first_review.
func (s *Store) GetPlanSettingsTx(ctx context.Context, tx *sql.Tx, iterationID string) (PlanSettings, error) {
	return getPlanSettingsQuery(ctx, tx, iterationID)
}

// GetPlanSettings returns the iteration's plan review settings, defaulting to first_review.
func (s *Store) GetPlanSettings(ctx context.Context, iterationID string) (PlanSettings, error) {
	if _, err := s.GetIteration(ctx, iterationID); err != nil {
		return PlanSettings{}, err
	}
	return getPlanSettingsQuery(ctx, s.db, iterationID)
}

func getPlanSettingsQuery(ctx context.Context, q queryRower, iterationID string) (PlanSettings, error) {
	var ps PlanSettings
	var policy string
	err := q.QueryRowContext(ctx, `
		SELECT iteration_id, review_policy, active_version_no, first_approved_at, updated_at
		FROM iteration_plan_settings
		WHERE iteration_id = ?
	`, iterationID).Scan(&ps.IterationID, &policy, &ps.ActiveVersionNo, &ps.FirstApprovedAt, &ps.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return PlanSettings{
			IterationID:     iterationID,
			ReviewPolicy:    PlanReviewFirstReview,
			ActiveVersionNo: 0,
		}, nil
	}
	if err != nil {
		return PlanSettings{}, fmt.Errorf("select plan settings %q: %w", iterationID, err)
	}
	ps.ReviewPolicy = PlanReviewPolicy(policy)
	return ps, nil
}

// UpsertPlanSettingsTx persists plan settings inside tx.
func (s *Store) UpsertPlanSettingsTx(ctx context.Context, tx *sql.Tx, ps PlanSettings) (PlanSettings, error) {
	if !ps.ReviewPolicy.Valid() {
		return PlanSettings{}, fmt.Errorf("%w: invalid review policy %q", domain.ErrInvalidInput, ps.ReviewPolicy)
	}
	ps.UpdatedAt = s.NowMs()
	_, err := tx.ExecContext(ctx, `
		INSERT INTO iteration_plan_settings (
			iteration_id, review_policy, active_version_no, first_approved_at, updated_at
		) VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(iteration_id) DO UPDATE SET
			review_policy = excluded.review_policy,
			active_version_no = excluded.active_version_no,
			first_approved_at = excluded.first_approved_at,
			updated_at = excluded.updated_at
	`, ps.IterationID, string(ps.ReviewPolicy), ps.ActiveVersionNo, ps.FirstApprovedAt, ps.UpdatedAt)
	if err != nil {
		return PlanSettings{}, fmt.Errorf("upsert plan settings: %w", err)
	}
	return ps, nil
}

// SetPlanReviewPolicy updates an iteration's review policy atomically and records an audit event.
func (s *Store) SetPlanReviewPolicy(
	ctx context.Context,
	iterationID string,
	policy PlanReviewPolicy,
	eventID, actor string,
) (PlanSettings, error) {
	if !policy.Valid() {
		return PlanSettings{}, fmt.Errorf("%w: invalid review policy %q", domain.ErrInvalidInput, policy)
	}
	var updated PlanSettings
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := s.GetIterationTx(ctx, tx, iterationID); err != nil {
			return err
		}
		cur, err := s.GetPlanSettingsTx(ctx, tx, iterationID)
		if err != nil {
			return err
		}
		cur.ReviewPolicy = policy
		updated, err = s.UpsertPlanSettingsTx(ctx, tx, cur)
		if err != nil {
			return err
		}
		if eventID != "" {
			if _, err := s.AppendEventTx(ctx, tx, domain.Event{
				EventID:     eventID,
				IterationID: iterationID,
				Kind:        "plan.policy_changed",
				Actor:       actor,
				PayloadJSON: fmt.Sprintf(`{"reviewPolicy":%q}`, policy),
			}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return PlanSettings{}, err
	}
	return updated, nil
}

// CreatePlanVersionTx inserts the next sequential plan version inside tx.
func (s *Store) CreatePlanVersionTx(
	ctx context.Context,
	tx *sql.Tx,
	rec PlanVersionRecord,
	eventID, eventKind, actor string,
) (PlanVersionRecord, error) {
	if !rec.Status.Valid() {
		return PlanVersionRecord{}, fmt.Errorf("%w: invalid plan version status %q", domain.ErrInvalidInput, rec.Status)
	}
	if !rec.ReviewPolicy.Valid() {
		return PlanVersionRecord{}, fmt.Errorf("%w: invalid review policy %q", domain.ErrInvalidInput, rec.ReviewPolicy)
	}
	var nextVer int
	if err := tx.QueryRowContext(
		ctx,
		`SELECT COALESCE(MAX(version_no), 0) + 1 FROM plan_versions WHERE iteration_id = ?`,
		rec.IterationID,
	).Scan(&nextVer); err != nil {
		return PlanVersionRecord{}, fmt.Errorf("next plan version_no: %w", err)
	}
	now := s.NowMs()
	rec.VersionNo = nextVer
	rec.CreatedAt = now
	if rec.Status == PlanVersionApproved && rec.DecidedAt == 0 {
		rec.DecidedAt = now
	}
	if rec.DiffJSON == "" {
		rec.DiffJSON = "{}"
	}
	if rec.HumanReasonsJSON == "" {
		rec.HumanReasonsJSON = "[]"
	}

	_, err := tx.ExecContext(ctx, `
		INSERT INTO plan_versions (
			iteration_id, version_no, parent_version_no, status, review_policy,
			plan_fingerprint, direction, snapshot_json, diff_json,
			requires_human, human_reasons_json, created_by, decided_by, decision_note,
			created_at, decided_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`,
		rec.IterationID, rec.VersionNo, rec.ParentVersionNo, string(rec.Status), string(rec.ReviewPolicy),
		rec.PlanFingerprint, rec.Direction, rec.SnapshotJSON, rec.DiffJSON,
		boolToInt(rec.RequiresHuman), rec.HumanReasonsJSON, rec.CreatedBy, rec.DecidedBy, rec.DecisionNote,
		rec.CreatedAt, rec.DecidedAt,
	)
	if err != nil {
		return PlanVersionRecord{}, fmt.Errorf("insert plan version: %w", err)
	}

	if eventID != "" && eventKind != "" {
		if _, err := s.AppendEventTx(ctx, tx, domain.Event{
			EventID:     eventID,
			IterationID: rec.IterationID,
			Kind:        eventKind,
			Actor:       actor,
			PayloadJSON: fmt.Sprintf(`{"versionNo":%d,"status":%q,"requiresHuman":%t}`, rec.VersionNo, rec.Status, rec.RequiresHuman),
		}); err != nil {
			return PlanVersionRecord{}, err
		}
	}
	return rec, nil
}

// GetPlanVersionTx retrieves a specific plan version inside tx.
func (s *Store) GetPlanVersionTx(ctx context.Context, tx *sql.Tx, iterationID string, versionNo int) (PlanVersionRecord, error) {
	return getPlanVersionQuery(ctx, tx, iterationID, versionNo)
}

// GetPlanVersion retrieves a specific plan version.
func (s *Store) GetPlanVersion(ctx context.Context, iterationID string, versionNo int) (PlanVersionRecord, error) {
	return getPlanVersionQuery(ctx, s.db, iterationID, versionNo)
}

func getPlanVersionQuery(ctx context.Context, q queryRower, iterationID string, versionNo int) (PlanVersionRecord, error) {
	var rec PlanVersionRecord
	var status, policy string
	var reqHuman int
	err := q.QueryRowContext(ctx, `
		SELECT iteration_id, version_no, parent_version_no, status, review_policy,
			plan_fingerprint, direction, snapshot_json, diff_json,
			requires_human, human_reasons_json, created_by, decided_by, decision_note,
			created_at, decided_at
		FROM plan_versions
		WHERE iteration_id = ? AND version_no = ?
	`, iterationID, versionNo).Scan(
		&rec.IterationID, &rec.VersionNo, &rec.ParentVersionNo, &status, &policy,
		&rec.PlanFingerprint, &rec.Direction, &rec.SnapshotJSON, &rec.DiffJSON,
		&reqHuman, &rec.HumanReasonsJSON, &rec.CreatedBy, &rec.DecidedBy, &rec.DecisionNote,
		&rec.CreatedAt, &rec.DecidedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return PlanVersionRecord{}, fmt.Errorf("%w: plan version %s#%d", domain.ErrNotFound, iterationID, versionNo)
	}
	if err != nil {
		return PlanVersionRecord{}, fmt.Errorf("select plan version %s#%d: %w", iterationID, versionNo, err)
	}
	rec.Status = PlanVersionStatus(status)
	rec.ReviewPolicy = PlanReviewPolicy(policy)
	rec.RequiresHuman = reqHuman != 0
	return rec, nil
}

// ListPlanVersions returns all plan versions for an iteration ordered newest first.
func (s *Store) ListPlanVersions(ctx context.Context, iterationID string) ([]PlanVersionRecord, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT iteration_id, version_no, parent_version_no, status, review_policy,
			plan_fingerprint, direction, snapshot_json, diff_json,
			requires_human, human_reasons_json, created_by, decided_by, decision_note,
			created_at, decided_at
		FROM plan_versions
		WHERE iteration_id = ?
		ORDER BY version_no DESC
	`, iterationID)
	if err != nil {
		return nil, fmt.Errorf("list plan versions: %w", err)
	}
	defer rows.Close()

	var out []PlanVersionRecord
	for rows.Next() {
		var rec PlanVersionRecord
		var status, policy string
		var reqHuman int
		if err := rows.Scan(
			&rec.IterationID, &rec.VersionNo, &rec.ParentVersionNo, &status, &policy,
			&rec.PlanFingerprint, &rec.Direction, &rec.SnapshotJSON, &rec.DiffJSON,
			&reqHuman, &rec.HumanReasonsJSON, &rec.CreatedBy, &rec.DecidedBy, &rec.DecisionNote,
			&rec.CreatedAt, &rec.DecidedAt,
		); err != nil {
			return nil, fmt.Errorf("scan plan version: %w", err)
		}
		rec.Status = PlanVersionStatus(status)
		rec.ReviewPolicy = PlanReviewPolicy(policy)
		rec.RequiresHuman = reqHuman != 0
		out = append(out, rec)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// LatestPendingPlanVersionTx returns the highest pending_approval version number, or 0 if none.
func (s *Store) LatestPendingPlanVersionTx(ctx context.Context, tx *sql.Tx, iterationID string) (int, error) {
	var v sql.NullInt64
	if err := tx.QueryRowContext(ctx, `
		SELECT MAX(version_no) FROM plan_versions
		WHERE iteration_id = ? AND status = ?
	`, iterationID, string(PlanVersionPendingApproval)).Scan(&v); err != nil {
		return 0, fmt.Errorf("latest pending plan version: %w", err)
	}
	if !v.Valid {
		return 0, nil
	}
	return int(v.Int64), nil
}

// DecidePlanVersionTx approves or rejects a pending plan version inside tx.
func (s *Store) DecidePlanVersionTx(
	ctx context.Context,
	tx *sql.Tx,
	iterationID string,
	versionNo int,
	expectedFingerprint string,
	approve bool,
	actor, note, eventID string,
) (PlanVersionRecord, error) {
	cur, err := s.GetPlanVersionTx(ctx, tx, iterationID, versionNo)
	if err != nil {
		return PlanVersionRecord{}, err
	}
	if cur.Status != PlanVersionPendingApproval {
		return PlanVersionRecord{}, fmt.Errorf("%w: plan version %d has status %q", domain.ErrVersionConflict, versionNo, cur.Status)
	}
	if expectedFingerprint != "" && cur.PlanFingerprint != expectedFingerprint {
		return PlanVersionRecord{}, fmt.Errorf("%w: plan version %d fingerprint mismatch", domain.ErrVersionConflict, versionNo)
	}

	now := s.NowMs()
	nextStatus := PlanVersionRejected
	eventKind := "plan.version_rejected"
	if approve {
		nextStatus = PlanVersionApproved
		eventKind = "plan.version_approved"
	}

	if _, err := tx.ExecContext(ctx, `
		UPDATE plan_versions
		SET status = ?, decided_by = ?, decision_note = ?, decided_at = ?
		WHERE iteration_id = ? AND version_no = ? AND status = ?
	`, string(nextStatus), actor, note, now, iterationID, versionNo, string(PlanVersionPendingApproval)); err != nil {
		return PlanVersionRecord{}, fmt.Errorf("update plan version decision: %w", err)
	}

	if approve {
		if _, err := tx.ExecContext(ctx, `
			UPDATE plan_versions
			SET status = ?, decided_by = ?, decision_note = ?, decided_at = ?
			WHERE iteration_id = ? AND version_no < ? AND status = ?
		`, string(PlanVersionSuperseded), actor, "superseded by newer approved version", now,
			iterationID, versionNo, string(PlanVersionPendingApproval)); err != nil {
			return PlanVersionRecord{}, fmt.Errorf("supersede older pending plan versions: %w", err)
		}

		settings, err := s.GetPlanSettingsTx(ctx, tx, iterationID)
		if err != nil {
			return PlanVersionRecord{}, err
		}
		settings.ActiveVersionNo = versionNo
		if settings.FirstApprovedAt == 0 {
			settings.FirstApprovedAt = now
		}
		if _, err := s.UpsertPlanSettingsTx(ctx, tx, settings); err != nil {
			return PlanVersionRecord{}, err
		}
		if err := s.GoOnWithApprovedPlanTx(ctx, tx, iterationID, actor); err != nil {
			return PlanVersionRecord{}, err
		}
	}

	if eventID != "" {
		if _, err := s.AppendEventTx(ctx, tx, domain.Event{
			EventID:     eventID,
			IterationID: iterationID,
			Kind:        eventKind,
			Actor:       actor,
			PayloadJSON: fmt.Sprintf(`{"versionNo":%d,"status":%q}`, versionNo, nextStatus),
		}); err != nil {
			return PlanVersionRecord{}, err
		}
	}

	return s.GetPlanVersionTx(ctx, tx, iterationID, versionNo)
}
