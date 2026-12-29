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

const (
	DefaultExploreMinReadyTasks    = 2
	DefaultExploreBatchSize        = 3
	DefaultExploreBaseIntervalMs   = int64(5 * 60 * 1000)
	DefaultExploreMaxIntervalMs    = int64(4 * 60 * 60 * 1000)
	DefaultExploreBackoffMult      = 2
	DefaultManagerSessionMaxTurns  = 20
	DefaultManagerSessionMaxTokens = int64(120000)
	DefaultManagerLeaseTTLMs       = int64(5 * 60 * 1000)
	DefaultManagerMaxPromptRunes   = 20000
)

// ManagerConfig holds per-iteration manager, goal, exploration, and session-reset settings.
type ManagerConfig struct {
	IterationID              string   `json:"iterationId"`
	Platform                 string   `json:"platform,omitempty"`
	Channel                  string   `json:"channel,omitempty"`
	Cwd                      string   `json:"cwd,omitempty"`
	GrantID                  string   `json:"grantId,omitempty"`
	ScopeID                  string   `json:"scopeId,omitempty"`
	Purpose                  string   `json:"purpose,omitempty"`
	GoalEnabled              bool     `json:"goalEnabled"`
	GoalCriteria             string   `json:"goalCriteria,omitempty"`
	ExploreEnabled           bool     `json:"exploreEnabled"`
	ExploreMinReadyTasks     int      `json:"exploreMinReadyTasks"`
	ExploreBatchSize         int      `json:"exploreBatchSize"`
	ExploreDirection         string   `json:"exploreDirection,omitempty"`
	ExploreAllowedScopes     []string `json:"exploreAllowedScopes,omitempty"`
	ExploreForbiddenScopes   []string `json:"exploreForbiddenScopes,omitempty"`
	ExploreBaseIntervalMs    int64    `json:"exploreBaseIntervalMs"`
	ExploreMaxIntervalMs     int64    `json:"exploreMaxIntervalMs"`
	ExploreBackoffMultiplier int      `json:"exploreBackoffMultiplier"`
	SessionMaxTurns          int      `json:"sessionMaxTurns"`
	SessionMaxTokens         int64    `json:"sessionMaxTokens"`
	LeaseTTLMs               int64    `json:"leaseTtlMs"`
	MaxPromptRunes           int      `json:"maxPromptRunes"`
	Timezone                 string   `json:"timezone"`
	UpdatedAt                int64    `json:"updatedAt,omitempty"`
}

// DefaultManagerConfig returns defaults for an iteration's manager configuration.
func DefaultManagerConfig(iterationID string) ManagerConfig {
	return ManagerConfig{
		IterationID:              iterationID,
		Purpose:                  domain.PurposeManager,
		GoalEnabled:              true,
		ExploreEnabled:           false,
		ExploreMinReadyTasks:     DefaultExploreMinReadyTasks,
		ExploreBatchSize:         DefaultExploreBatchSize,
		ExploreBaseIntervalMs:    DefaultExploreBaseIntervalMs,
		ExploreMaxIntervalMs:     DefaultExploreMaxIntervalMs,
		ExploreBackoffMultiplier: DefaultExploreBackoffMult,
		SessionMaxTurns:          DefaultManagerSessionMaxTurns,
		SessionMaxTokens:         DefaultManagerSessionMaxTokens,
		LeaseTTLMs:               DefaultManagerLeaseTTLMs,
		MaxPromptRunes:           DefaultManagerMaxPromptRunes,
		Timezone:                 "UTC",
	}
}

func normalizeManagerConfig(in ManagerConfig) ManagerConfig {
	def := DefaultManagerConfig(in.IterationID)
	if strings.TrimSpace(in.Purpose) == "" {
		in.Purpose = def.Purpose
	}
	if in.ExploreMinReadyTasks <= 0 {
		in.ExploreMinReadyTasks = def.ExploreMinReadyTasks
	}
	if in.ExploreBatchSize <= 0 {
		in.ExploreBatchSize = def.ExploreBatchSize
	}
	if in.ExploreBaseIntervalMs <= 0 {
		in.ExploreBaseIntervalMs = def.ExploreBaseIntervalMs
	}
	if in.ExploreMaxIntervalMs <= 0 {
		in.ExploreMaxIntervalMs = def.ExploreMaxIntervalMs
	}
	if in.ExploreMaxIntervalMs < in.ExploreBaseIntervalMs {
		in.ExploreMaxIntervalMs = in.ExploreBaseIntervalMs
	}
	if in.ExploreBackoffMultiplier < 2 {
		in.ExploreBackoffMultiplier = def.ExploreBackoffMultiplier
	}
	if in.SessionMaxTurns <= 0 {
		in.SessionMaxTurns = def.SessionMaxTurns
	}
	if in.SessionMaxTokens <= 0 {
		in.SessionMaxTokens = def.SessionMaxTokens
	}
	if in.LeaseTTLMs <= 0 {
		in.LeaseTTLMs = def.LeaseTTLMs
	}
	if in.MaxPromptRunes <= 0 {
		in.MaxPromptRunes = def.MaxPromptRunes
	}
	if strings.TrimSpace(in.Timezone) == "" {
		in.Timezone = def.Timezone
	}
	return in
}

// ManagerSession tracks the primary topic, turn/token counters, goal status, and explore backoff.
type ManagerSession struct {
	IterationID             string `json:"iterationId"`
	TopicID                 string `json:"topicId"`
	TopicKey                string `json:"topicKey"`
	AgentID                 string `json:"agentId"`
	Model                   string `json:"model,omitempty"`
	Thinking                string `json:"thinking,omitempty"`
	ControlStatus           string `json:"controlStatus"`
	Generation              int    `json:"generation"`
	TurnCount               int    `json:"turnCount"`
	SessionTokens           int64  `json:"sessionTokens"`
	ResetCount              int    `json:"resetCount"`
	ActiveTurnID            string `json:"activeTurnId,omitempty"`
	ActiveRunKind           string `json:"activeRunKind,omitempty"`
	ActiveLeaseToken        string `json:"activeLeaseToken,omitempty"`
	ActiveFingerprint       string `json:"activeFingerprint,omitempty"`
	GoalAchieved            bool   `json:"goalAchieved"`
	GoalAchievedAt          int64  `json:"goalAchievedAt,omitempty"`
	GoalSummary             string `json:"goalSummary,omitempty"`
	GoalEvidenceJSON        string `json:"goalEvidenceJson,omitempty"`
	ExploreConsecutiveEmpty int    `json:"exploreConsecutiveEmpty"`
	ExploreNextAllowedAt    int64  `json:"exploreNextAllowedAt,omitempty"`
	ExploreLastRunAt        int64  `json:"exploreLastRunAt,omitempty"`
	LastResetAt             int64  `json:"lastResetAt,omitempty"`
	CreatedAt               int64  `json:"createdAt"`
	UpdatedAt               int64  `json:"updatedAt"`
}

// ManagerInboundMessage records a human message received on the iteration's primary topic.
type ManagerInboundMessage struct {
	ID          int64  `json:"id"`
	IterationID string `json:"iterationId"`
	InboundID   string `json:"inboundId"`
	TopicID     string `json:"topicId"`
	Sender      string `json:"sender,omitempty"`
	Text        string `json:"text"`
	ReceivedAt  int64  `json:"receivedAt"`
	Status      string `json:"status"`
	TurnID      string `json:"turnId,omitempty"`
	HandledAt   int64  `json:"handledAt,omitempty"`
}

// ManagerGoalAssessment records each manager goal-completion check and whether evidence verified.
type ManagerGoalAssessment struct {
	ID                  int64  `json:"id"`
	IterationID         string `json:"iterationId"`
	TurnID              string `json:"turnId,omitempty"`
	AgentID             string `json:"agentId,omitempty"`
	ClaimedAchieved     bool   `json:"claimedAchieved"`
	VerifiedAchieved    bool   `json:"verifiedAchieved"`
	RejectionReason     string `json:"rejectionReason,omitempty"`
	Summary             string `json:"summary"`
	EvidenceJSON        string `json:"evidenceJson"`
	MissingCriteriaJSON string `json:"missingCriteriaJson"`
	CreatedAt           int64  `json:"createdAt"`
}

// ExplorationHistoryRecord tracks proposed, accepted, pending, rejected, and deduplicated explore items.
type ExplorationHistoryRecord struct {
	ID           int64  `json:"id"`
	IterationID  string `json:"iterationId"`
	DedupKey     string `json:"dedupKey"`
	CanonicalKey string `json:"canonicalKey"`
	TaskID       string `json:"taskId,omitempty"`
	Title        string `json:"title"`
	Scope        string `json:"scope,omitempty"`
	Outcome      string `json:"outcome"`
	Reason       string `json:"reason,omitempty"`
	CreatedAt    int64  `json:"createdAt"`
}

func (s *Store) UpsertManagerConfig(ctx context.Context, cfg ManagerConfig) (ManagerConfig, error) {
	if strings.TrimSpace(cfg.IterationID) == "" {
		return ManagerConfig{}, fmt.Errorf("%w: iterationId is required", domain.ErrInvalidInput)
	}
	cfg = normalizeManagerConfig(cfg)
	allowedJSON, err := json.Marshal(cfg.ExploreAllowedScopes)
	if err != nil {
		return ManagerConfig{}, fmt.Errorf("marshal exploreAllowedScopes: %w", err)
	}
	if cfg.ExploreAllowedScopes == nil {
		allowedJSON = []byte("[]")
	}
	forbiddenJSON, err := json.Marshal(cfg.ExploreForbiddenScopes)
	if err != nil {
		return ManagerConfig{}, fmt.Errorf("marshal exploreForbiddenScopes: %w", err)
	}
	if cfg.ExploreForbiddenScopes == nil {
		forbiddenJSON = []byte("[]")
	}

	now := s.NowMs()
	cfg.UpdatedAt = now
	err = s.WithTx(ctx, func(tx *sql.Tx) error {
		if _, txErr := getIterationTx(ctx, tx, cfg.IterationID); txErr != nil {
			return txErr
		}
		_, txErr := tx.ExecContext(ctx, `
			INSERT INTO iteration_manager_configs (
				iteration_id, platform, channel, cwd, grant_id, scope_id, purpose,
				goal_enabled, goal_criteria,
				explore_enabled, explore_min_ready_tasks, explore_batch_size,
				explore_direction, explore_allowed_scopes_json, explore_forbidden_scopes_json,
				explore_base_interval_ms, explore_max_interval_ms, explore_backoff_multiplier,
				session_max_turns, session_max_tokens, lease_ttl_ms, max_prompt_runes,
				timezone, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(iteration_id) DO UPDATE SET
				platform = excluded.platform,
				channel = excluded.channel,
				cwd = excluded.cwd,
				grant_id = excluded.grant_id,
				scope_id = excluded.scope_id,
				purpose = excluded.purpose,
				goal_enabled = excluded.goal_enabled,
				goal_criteria = excluded.goal_criteria,
				explore_enabled = excluded.explore_enabled,
				explore_min_ready_tasks = excluded.explore_min_ready_tasks,
				explore_batch_size = excluded.explore_batch_size,
				explore_direction = excluded.explore_direction,
				explore_allowed_scopes_json = excluded.explore_allowed_scopes_json,
				explore_forbidden_scopes_json = excluded.explore_forbidden_scopes_json,
				explore_base_interval_ms = excluded.explore_base_interval_ms,
				explore_max_interval_ms = excluded.explore_max_interval_ms,
				explore_backoff_multiplier = excluded.explore_backoff_multiplier,
				session_max_turns = excluded.session_max_turns,
				session_max_tokens = excluded.session_max_tokens,
				lease_ttl_ms = excluded.lease_ttl_ms,
				max_prompt_runes = excluded.max_prompt_runes,
				timezone = excluded.timezone,
				updated_at = excluded.updated_at
		`,
			cfg.IterationID, cfg.Platform, cfg.Channel, cfg.Cwd, cfg.GrantID, cfg.ScopeID, cfg.Purpose,
			boolToInt(cfg.GoalEnabled), cfg.GoalCriteria,
			boolToInt(cfg.ExploreEnabled), cfg.ExploreMinReadyTasks, cfg.ExploreBatchSize,
			cfg.ExploreDirection, string(allowedJSON), string(forbiddenJSON),
			cfg.ExploreBaseIntervalMs, cfg.ExploreMaxIntervalMs, cfg.ExploreBackoffMultiplier,
			cfg.SessionMaxTurns, cfg.SessionMaxTokens, cfg.LeaseTTLMs, cfg.MaxPromptRunes,
			cfg.Timezone, now,
		)
		return txErr
	})
	if err != nil {
		return ManagerConfig{}, err
	}
	return cfg, nil
}

func (s *Store) GetManagerConfig(ctx context.Context, iterationID string) (ManagerConfig, bool, error) {
	if _, err := s.GetIteration(ctx, iterationID); err != nil {
		return ManagerConfig{}, false, err
	}
	var cfg ManagerConfig
	var goalEn, exploreEn int
	var allowedRaw, forbiddenRaw string
	err := s.db.QueryRowContext(ctx, `
		SELECT iteration_id, platform, channel, cwd, grant_id, scope_id, purpose,
			goal_enabled, goal_criteria,
			explore_enabled, explore_min_ready_tasks, explore_batch_size,
			explore_direction, explore_allowed_scopes_json, explore_forbidden_scopes_json,
			explore_base_interval_ms, explore_max_interval_ms, explore_backoff_multiplier,
			session_max_turns, session_max_tokens, lease_ttl_ms, max_prompt_runes,
			timezone, updated_at
		FROM iteration_manager_configs
		WHERE iteration_id = ?
	`, iterationID).Scan(
		&cfg.IterationID, &cfg.Platform, &cfg.Channel, &cfg.Cwd, &cfg.GrantID, &cfg.ScopeID, &cfg.Purpose,
		&goalEn, &cfg.GoalCriteria,
		&exploreEn, &cfg.ExploreMinReadyTasks, &cfg.ExploreBatchSize,
		&cfg.ExploreDirection, &allowedRaw, &forbiddenRaw,
		&cfg.ExploreBaseIntervalMs, &cfg.ExploreMaxIntervalMs, &cfg.ExploreBackoffMultiplier,
		&cfg.SessionMaxTurns, &cfg.SessionMaxTokens, &cfg.LeaseTTLMs, &cfg.MaxPromptRunes,
		&cfg.Timezone, &cfg.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return DefaultManagerConfig(iterationID), false, nil
	}
	if err != nil {
		return ManagerConfig{}, false, fmt.Errorf("select manager config: %w", err)
	}
	cfg.GoalEnabled = goalEn != 0
	cfg.ExploreEnabled = exploreEn != 0
	_ = json.Unmarshal([]byte(allowedRaw), &cfg.ExploreAllowedScopes)
	_ = json.Unmarshal([]byte(forbiddenRaw), &cfg.ExploreForbiddenScopes)
	return normalizeManagerConfig(cfg), true, nil
}

func scanManagerSession(row rowScanner) (ManagerSession, error) {
	var sess ManagerSession
	var goalAchieved int
	err := row.Scan(
		&sess.IterationID, &sess.TopicID, &sess.TopicKey, &sess.AgentID, &sess.Model, &sess.Thinking,
		&sess.ControlStatus, &sess.Generation, &sess.TurnCount, &sess.SessionTokens, &sess.ResetCount,
		&sess.ActiveTurnID, &sess.ActiveRunKind, &sess.ActiveLeaseToken, &sess.ActiveFingerprint,
		&goalAchieved, &sess.GoalAchievedAt, &sess.GoalSummary, &sess.GoalEvidenceJSON,
		&sess.ExploreConsecutiveEmpty, &sess.ExploreNextAllowedAt, &sess.ExploreLastRunAt,
		&sess.LastResetAt, &sess.CreatedAt, &sess.UpdatedAt,
	)
	if err != nil {
		return ManagerSession{}, err
	}
	sess.GoalAchieved = goalAchieved != 0
	return sess, nil
}

const selectManagerSessionCols = `
	iteration_id, topic_id, topic_key, agent_id, model, thinking,
	control_status, generation, turn_count, session_tokens, reset_count,
	active_turn_id, active_run_kind, active_lease_token, active_fingerprint,
	goal_achieved, goal_achieved_at, goal_summary, goal_evidence_json,
	explore_consecutive_empty, explore_next_allowed_at, explore_last_run_at,
	last_reset_at, created_at, updated_at
`

func (s *Store) UpsertManagerSession(ctx context.Context, sess ManagerSession) (ManagerSession, error) {
	if strings.TrimSpace(sess.IterationID) == "" || strings.TrimSpace(sess.TopicID) == "" || strings.TrimSpace(sess.TopicKey) == "" {
		return ManagerSession{}, fmt.Errorf("%w: iterationId, topicId, and topicKey are required", domain.ErrInvalidInput)
	}
	if strings.TrimSpace(sess.ControlStatus) == "" {
		sess.ControlStatus = "active"
	}
	if sess.Generation <= 0 {
		sess.Generation = 1
	}
	if strings.TrimSpace(sess.GoalEvidenceJSON) == "" {
		sess.GoalEvidenceJSON = "[]"
	}
	var out ManagerSession
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		if _, txErr := getIterationTx(ctx, tx, sess.IterationID); txErr != nil {
			return txErr
		}
		now := s.NowMs()
		if sess.CreatedAt == 0 {
			sess.CreatedAt = now
		}
		sess.UpdatedAt = now
		_, txErr := tx.ExecContext(ctx, `
			INSERT INTO manager_sessions (
				iteration_id, topic_id, topic_key, agent_id, model, thinking,
				control_status, generation, turn_count, session_tokens, reset_count,
				active_turn_id, active_run_kind, active_lease_token, active_fingerprint,
				goal_achieved, goal_achieved_at, goal_summary, goal_evidence_json,
				explore_consecutive_empty, explore_next_allowed_at, explore_last_run_at,
				last_reset_at, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(iteration_id) DO UPDATE SET
				topic_id = excluded.topic_id,
				topic_key = excluded.topic_key,
				agent_id = excluded.agent_id,
				model = excluded.model,
				thinking = excluded.thinking,
				control_status = excluded.control_status,
				generation = excluded.generation,
				updated_at = excluded.updated_at
		`,
			sess.IterationID, sess.TopicID, sess.TopicKey, sess.AgentID, sess.Model, sess.Thinking,
			sess.ControlStatus, sess.Generation, sess.TurnCount, sess.SessionTokens, sess.ResetCount,
			sess.ActiveTurnID, sess.ActiveRunKind, sess.ActiveLeaseToken, sess.ActiveFingerprint,
			boolToInt(sess.GoalAchieved), sess.GoalAchievedAt, sess.GoalSummary, sess.GoalEvidenceJSON,
			sess.ExploreConsecutiveEmpty, sess.ExploreNextAllowedAt, sess.ExploreLastRunAt,
			sess.LastResetAt, sess.CreatedAt, sess.UpdatedAt,
		)
		if txErr != nil {
			return fmt.Errorf("upsert manager_session: %w", txErr)
		}
		out, txErr = scanManagerSession(tx.QueryRowContext(ctx,
			`SELECT `+selectManagerSessionCols+` FROM manager_sessions WHERE iteration_id = ?`, sess.IterationID))
		return txErr
	})
	return out, err
}

func (s *Store) GetManagerSession(ctx context.Context, iterationID string) (ManagerSession, error) {
	sess, err := scanManagerSession(s.db.QueryRowContext(ctx,
		`SELECT `+selectManagerSessionCols+` FROM manager_sessions WHERE iteration_id = ?`, iterationID))
	if errors.Is(err, sql.ErrNoRows) {
		return ManagerSession{}, fmt.Errorf("%w: manager session for iteration %q", domain.ErrNotFound, iterationID)
	}
	return sess, err
}

func (s *Store) GetManagerSessionByTopicID(ctx context.Context, topicID string) (ManagerSession, error) {
	sess, err := scanManagerSession(s.db.QueryRowContext(ctx,
		`SELECT `+selectManagerSessionCols+` FROM manager_sessions WHERE topic_id = ?`, topicID))
	if errors.Is(err, sql.ErrNoRows) {
		return ManagerSession{}, fmt.Errorf("%w: manager session for topic %q", domain.ErrNotFound, topicID)
	}
	return sess, err
}

// ListActiveManagerSessions returns all manager sessions that currently have an active turn recorded.
func (s *Store) ListActiveManagerSessions(ctx context.Context) ([]ManagerSession, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT `+selectManagerSessionCols+` FROM manager_sessions WHERE active_turn_id != '' ORDER BY updated_at ASC`)
	if err != nil {
		return nil, fmt.Errorf("list active manager sessions: %w", err)
	}
	defer rows.Close()
	var out []ManagerSession
	for rows.Next() {
		sess, scanErr := scanManagerSession(rows)
		if scanErr != nil {
			return nil, fmt.Errorf("scan manager session: %w", scanErr)
		}
		out = append(out, sess)
	}
	return out, rows.Err()
}

func (s *Store) SaveManagerSession(ctx context.Context, sess ManagerSession) (ManagerSession, error) {
	if strings.TrimSpace(sess.IterationID) == "" {
		return ManagerSession{}, fmt.Errorf("%w: iterationId is required", domain.ErrInvalidInput)
	}
	if strings.TrimSpace(sess.GoalEvidenceJSON) == "" {
		sess.GoalEvidenceJSON = "[]"
	}
	now := s.NowMs()
	sess.UpdatedAt = now
	res, err := s.db.ExecContext(ctx, `
		UPDATE manager_sessions SET
			agent_id = ?, model = ?, thinking = ?,
			control_status = ?, generation = ?, turn_count = ?, session_tokens = ?, reset_count = ?,
			active_turn_id = ?, active_run_kind = ?, active_lease_token = ?, active_fingerprint = ?,
			goal_achieved = ?, goal_achieved_at = ?, goal_summary = ?, goal_evidence_json = ?,
			explore_consecutive_empty = ?, explore_next_allowed_at = ?, explore_last_run_at = ?,
			last_reset_at = ?, updated_at = ?
		WHERE iteration_id = ?
	`,
		sess.AgentID, sess.Model, sess.Thinking,
		sess.ControlStatus, sess.Generation, sess.TurnCount, sess.SessionTokens, sess.ResetCount,
		sess.ActiveTurnID, sess.ActiveRunKind, sess.ActiveLeaseToken, sess.ActiveFingerprint,
		boolToInt(sess.GoalAchieved), sess.GoalAchievedAt, sess.GoalSummary, sess.GoalEvidenceJSON,
		sess.ExploreConsecutiveEmpty, sess.ExploreNextAllowedAt, sess.ExploreLastRunAt,
		sess.LastResetAt, now, sess.IterationID,
	)
	if err != nil {
		return ManagerSession{}, fmt.Errorf("update manager_session: %w", err)
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return ManagerSession{}, fmt.Errorf("%w: manager session for iteration %q", domain.ErrNotFound, sess.IterationID)
	}
	return sess, nil
}

// MarkIterationPlanned updates last_planned_fingerprint and last_planned_at on the iteration.
func (s *Store) MarkIterationPlanned(ctx context.Context, iterationID, fingerprint string) error {
	now := s.NowMs()
	res, err := s.db.ExecContext(ctx, `
		UPDATE iterations
		SET last_planned_fingerprint = ?, last_planned_at = ?, updated_at = ?
		WHERE id = ?
	`, fingerprint, now, now, iterationID)
	if err != nil {
		return fmt.Errorf("mark iteration planned: %w", err)
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return fmt.Errorf("%w: iteration %q", domain.ErrNotFound, iterationID)
	}
	return nil
}

// SetManagerDailyTokenLimit sets the separate daily token cap for the manager role on an iteration.
func (s *Store) SetManagerDailyTokenLimit(ctx context.Context, iterationID string, limit int64, actor string) (domain.Iteration, error) {
	if limit < 0 {
		return domain.Iteration{}, fmt.Errorf("%w: managerDailyTokenLimit must be non-negative", domain.ErrInvalidInput)
	}
	var updated domain.Iteration
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		now := s.NowMs()
		res, txErr := tx.ExecContext(ctx, `
			UPDATE iterations
			SET manager_daily_token_limit = ?, version = version + 1, updated_at = ?
			WHERE id = ?
		`, limit, now, iterationID)
		if txErr != nil {
			return fmt.Errorf("set manager_daily_token_limit: %w", txErr)
		}
		n, _ := res.RowsAffected()
		if n == 0 {
			return fmt.Errorf("%w: iteration %q", domain.ErrNotFound, iterationID)
		}
		_, _ = s.AppendEventTx(ctx, tx, domain.Event{
			IterationID: iterationID,
			Kind:        "manager.token_limit_updated",
			Actor:       actor,
			PayloadJSON: fmt.Sprintf(`{"managerDailyTokenLimit":%d}`, limit),
		})
		updated, txErr = getIterationTx(ctx, tx, iterationID)
		return txErr
	})
	return updated, err
}

// UpdateIterationDirection updates the iteration direction and refreshes plan_fingerprint.
func (s *Store) UpdateIterationDirection(ctx context.Context, iterationID, direction, actor string) (domain.Iteration, error) {
	var updated domain.Iteration
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		now := s.NowMs()
		res, txErr := tx.ExecContext(ctx, `
			UPDATE iterations
			SET direction = ?, version = version + 1, updated_at = ?
			WHERE id = ?
		`, direction, now, iterationID)
		if txErr != nil {
			return fmt.Errorf("update iteration direction: %w", txErr)
		}
		n, _ := res.RowsAffected()
		if n == 0 {
			return fmt.Errorf("%w: iteration %q", domain.ErrNotFound, iterationID)
		}
		if _, txErr = s.RefreshPlanFingerprintTx(ctx, tx, iterationID); txErr != nil {
			return txErr
		}
		_, _ = s.AppendEventTx(ctx, tx, domain.Event{
			IterationID: iterationID,
			Kind:        "iteration.direction_updated",
			Actor:       actor,
			PayloadJSON: fmt.Sprintf(`{"directionLength":%d}`, len(direction)),
		})
		updated, txErr = getIterationTx(ctx, tx, iterationID)
		return txErr
	})
	return updated, err
}

// RecordInboundMessage stores an inbound primary-topic message idempotently by inbound_id.
func (s *Store) RecordInboundMessage(ctx context.Context, msg ManagerInboundMessage) (ManagerInboundMessage, bool, error) {
	if strings.TrimSpace(msg.IterationID) == "" || strings.TrimSpace(msg.InboundID) == "" {
		return ManagerInboundMessage{}, false, fmt.Errorf("%w: iterationId and inboundId are required", domain.ErrInvalidInput)
	}
	if msg.Status == "" {
		msg.Status = "pending"
	}
	if msg.ReceivedAt == 0 {
		msg.ReceivedAt = s.NowMs()
	}
	var out ManagerInboundMessage
	var deduped bool
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		res, txErr := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO manager_inbound_messages (
				iteration_id, inbound_id, topic_id, sender, text, received_at, status, turn_id, handled_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		`, msg.IterationID, msg.InboundID, msg.TopicID, msg.Sender, msg.Text, msg.ReceivedAt, msg.Status, msg.TurnID, msg.HandledAt)
		if txErr != nil {
			return fmt.Errorf("insert manager_inbound_message: %w", txErr)
		}
		n, _ := res.RowsAffected()
		deduped = n == 0
		return tx.QueryRowContext(ctx, `
			SELECT id, iteration_id, inbound_id, topic_id, sender, text, received_at, status, turn_id, handled_at
			FROM manager_inbound_messages WHERE inbound_id = ?
		`, msg.InboundID).Scan(
			&out.ID, &out.IterationID, &out.InboundID, &out.TopicID, &out.Sender,
			&out.Text, &out.ReceivedAt, &out.Status, &out.TurnID, &out.HandledAt,
		)
	})
	return out, deduped, err
}

func (s *Store) UpdateInboundMessageStatus(ctx context.Context, inboundID, status, turnID string) error {
	now := s.NowMs()
	handledAt := int64(0)
	if status == "handled" || status == "skipped" {
		handledAt = now
	}
	_, err := s.db.ExecContext(ctx, `
		UPDATE manager_inbound_messages
		SET status = ?, turn_id = CASE WHEN ? <> '' THEN ? ELSE turn_id END, handled_at = CASE WHEN ? > 0 THEN ? ELSE handled_at END
		WHERE inbound_id = ?
	`, status, turnID, turnID, handledAt, handledAt, inboundID)
	return err
}

func (s *Store) ListPendingInboundMessages(ctx context.Context, iterationID string) ([]ManagerInboundMessage, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, iteration_id, inbound_id, topic_id, sender, text, received_at, status, turn_id, handled_at
		FROM manager_inbound_messages
		WHERE iteration_id = ? AND status = 'pending'
		ORDER BY received_at ASC, id ASC
	`, iterationID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []ManagerInboundMessage
	for rows.Next() {
		var m ManagerInboundMessage
		if err := rows.Scan(&m.ID, &m.IterationID, &m.InboundID, &m.TopicID, &m.Sender,
			&m.Text, &m.ReceivedAt, &m.Status, &m.TurnID, &m.HandledAt); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

func (s *Store) RecordGoalAssessment(ctx context.Context, a ManagerGoalAssessment) (ManagerGoalAssessment, error) {
	if strings.TrimSpace(a.IterationID) == "" {
		return ManagerGoalAssessment{}, fmt.Errorf("%w: iterationId is required", domain.ErrInvalidInput)
	}
	if strings.TrimSpace(a.EvidenceJSON) == "" {
		a.EvidenceJSON = "[]"
	}
	if strings.TrimSpace(a.MissingCriteriaJSON) == "" {
		a.MissingCriteriaJSON = "[]"
	}
	if a.CreatedAt == 0 {
		a.CreatedAt = s.NowMs()
	}
	res, err := s.db.ExecContext(ctx, `
		INSERT INTO manager_goal_assessments (
			iteration_id, turn_id, agent_id, claimed_achieved, verified_achieved,
			rejection_reason, summary, evidence_json, missing_criteria_json, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`,
		a.IterationID, a.TurnID, a.AgentID, boolToInt(a.ClaimedAchieved), boolToInt(a.VerifiedAchieved),
		a.RejectionReason, a.Summary, a.EvidenceJSON, a.MissingCriteriaJSON, a.CreatedAt,
	)
	if err != nil {
		return ManagerGoalAssessment{}, fmt.Errorf("insert manager_goal_assessment: %w", err)
	}
	a.ID, _ = res.LastInsertId()
	return a, nil
}

func (s *Store) ListGoalAssessments(ctx context.Context, iterationID string, limit int) ([]ManagerGoalAssessment, error) {
	if limit <= 0 {
		limit = 20
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, iteration_id, turn_id, agent_id, claimed_achieved, verified_achieved,
			rejection_reason, summary, evidence_json, missing_criteria_json, created_at
		FROM manager_goal_assessments
		WHERE iteration_id = ?
		ORDER BY created_at DESC, id DESC
		LIMIT ?
	`, iterationID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []ManagerGoalAssessment
	for rows.Next() {
		var a ManagerGoalAssessment
		var claimed, verified int
		if err := rows.Scan(
			&a.ID, &a.IterationID, &a.TurnID, &a.AgentID, &claimed, &verified,
			&a.RejectionReason, &a.Summary, &a.EvidenceJSON, &a.MissingCriteriaJSON, &a.CreatedAt,
		); err != nil {
			return nil, err
		}
		a.ClaimedAchieved = claimed != 0
		a.VerifiedAchieved = verified != 0
		out = append(out, a)
	}
	return out, rows.Err()
}

func (s *Store) RecordExplorationHistory(ctx context.Context, rec ExplorationHistoryRecord) (ExplorationHistoryRecord, error) {
	if strings.TrimSpace(rec.IterationID) == "" || strings.TrimSpace(rec.CanonicalKey) == "" {
		return ExplorationHistoryRecord{}, fmt.Errorf("%w: iterationId and canonicalKey are required", domain.ErrInvalidInput)
	}
	if rec.CreatedAt == 0 {
		rec.CreatedAt = s.NowMs()
	}
	res, err := s.db.ExecContext(ctx, `
		INSERT INTO exploration_history (
			iteration_id, dedup_key, canonical_key, task_id, title, scope, outcome, reason, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, rec.IterationID, rec.DedupKey, rec.CanonicalKey, rec.TaskID, rec.Title, rec.Scope, rec.Outcome, rec.Reason, rec.CreatedAt)
	if err != nil {
		return ExplorationHistoryRecord{}, fmt.Errorf("insert exploration_history: %w", err)
	}
	rec.ID, _ = res.LastInsertId()
	return rec, nil
}

func (s *Store) ListExplorationHistory(ctx context.Context, iterationID string, limit int) ([]ExplorationHistoryRecord, error) {
	if limit <= 0 {
		limit = 200
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, iteration_id, dedup_key, canonical_key, task_id, title, scope, outcome, reason, created_at
		FROM exploration_history
		WHERE iteration_id = ?
		ORDER BY created_at DESC, id DESC
		LIMIT ?
	`, iterationID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []ExplorationHistoryRecord
	for rows.Next() {
		var r ExplorationHistoryRecord
		if err := rows.Scan(&r.ID, &r.IterationID, &r.DedupKey, &r.CanonicalKey, &r.TaskID,
			&r.Title, &r.Scope, &r.Outcome, &r.Reason, &r.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// UpsertTaskForPlanTx creates or updates a task inside a transaction without overwriting
// terminal or in-flight task statuses when updating an existing task.
func (s *Store) UpsertTaskForPlanTx(ctx context.Context, tx *sql.Tx, t domain.Task, actor string) (domain.Task, bool, error) {
	existing, err := getTaskTx(ctx, tx, t.IterationID, t.ID)
	if errors.Is(err, domain.ErrNotFound) {
		return s.CreateTaskTx(ctx, tx, t, "", actor)
	}
	if err != nil {
		return domain.Task{}, false, err
	}
	now := s.NowMs()
	nextStatus := existing.Status
	if t.Status != "" && t.Status.Valid() &&
		(existing.Status == domain.TaskPendingApproval || existing.Status == domain.TaskQueued || t.Status == domain.TaskCancelled) {
		nextStatus = t.Status
	}
	_, err = tx.ExecContext(ctx, `
		UPDATE tasks
		SET title = ?, description = ?, acceptance_criteria = ?, priority = ?, status = ?, version = version + 1, updated_at = ?
		WHERE iteration_id = ? AND id = ?
	`, t.Title, t.Description, t.AcceptanceCriteria, t.Priority, string(nextStatus), now, t.IterationID, t.ID)
	if err != nil {
		return domain.Task{}, false, fmt.Errorf("update task %q: %w", t.ID, err)
	}
	if _, err := s.RefreshPlanFingerprintTx(ctx, tx, t.IterationID); err != nil {
		return domain.Task{}, false, err
	}
	updated, err := getTaskTx(ctx, tx, t.IterationID, t.ID)
	return updated, false, err
}
