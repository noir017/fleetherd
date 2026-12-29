package store

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

var (
	ErrPlannerLeaseHeld = errors.New("planner lease is held by another active session")
	ErrPlannerLeaseLost = errors.New("planner lease is expired or owned by another session")
	ErrTaskNotClaimable = errors.New("task is not claimable")
)

// DispatchOperationPrefix starts the operation of every claim that was taken from the ready queue.
const DispatchOperationPrefix = "iter-dispatch:"

type DispatchClaimState string

const (
	ClaimStateClaimed    DispatchClaimState = "claimed"
	ClaimStateDispatched DispatchClaimState = "dispatched"
	ClaimStateReleased   DispatchClaimState = "released"
	ClaimStateFailed     DispatchClaimState = "failed"
	ClaimStateAbandoned  DispatchClaimState = "abandoned"
)

func (s DispatchClaimState) IsActive() bool {
	return s == ClaimStateClaimed || s == ClaimStateDispatched
}

// PlannerLease represents an acquired single-active-planner lease on an iteration.
type PlannerLease struct {
	IterationID       string `json:"iterationId"`
	SessionID         string `json:"sessionId"`
	Token             string `json:"token"`
	ExpiresAt         int64  `json:"expiresAt"`
	TakenOver         bool   `json:"takenOver,omitempty"`
	PreviousSessionID string `json:"previousSessionId,omitempty"`
}

// PlannerLeaseStatus describes the current lease holder and whether it is still live.
type PlannerLeaseStatus struct {
	IterationID string `json:"iterationId"`
	SessionID   string `json:"sessionId,omitempty"`
	Token       string `json:"token,omitempty"`
	ExpiresAt   int64  `json:"expiresAt,omitempty"`
	Active      bool   `json:"active"`
}

// DispatchConfig persists runtime session launch defaults for an iteration so
// event-driven wakeups and post-restart recovery can dispatch without caller state.
type DispatchConfig struct {
	IterationID       string   `json:"iterationId"`
	Host              string   `json:"host,omitempty"`
	Cwd               string   `json:"cwd,omitempty"`
	RepoRoot          string   `json:"repoRoot,omitempty"`
	BaseRef           string   `json:"baseRef,omitempty"`
	UseWorktree       bool     `json:"useWorktree,omitempty"`
	GrantID           string   `json:"grantId,omitempty"`
	ScopeID           string   `json:"scopeId,omitempty"`
	Purpose           string   `json:"purpose,omitempty"`
	ParentTopicID     string   `json:"parentTopicId,omitempty"`
	Platform          string   `json:"platform,omitempty"`
	Channel           string   `json:"channel,omitempty"`
	ApprovedAgents    []string `json:"approvedAgents,omitempty"`
	HasApprovedAgents bool     `json:"hasApprovedAgents,omitempty"`
	MaxReminders      *int     `json:"maxReminders,omitempty"`
	MaxPromptRunes    int      `json:"maxPromptRunes,omitempty"`
	UpdatedAt         int64    `json:"updatedAt,omitempty"`
}

// DispatchClaim records an atomic task claim and tracks whether it still occupies a concurrency slot.
type DispatchClaim struct {
	ID                int64              `json:"id"`
	IterationID       string             `json:"iterationId"`
	TaskID            string             `json:"taskId"`
	ClaimNo           int                `json:"claimNo"`
	OperationID       string             `json:"operationId"`
	AgentID           string             `json:"agentId"`
	Model             string             `json:"model,omitempty"`
	Thinking          string             `json:"thinking,omitempty"`
	PlannerSessionID  string             `json:"plannerSessionId,omitempty"`
	PlannerLeaseToken string             `json:"plannerLeaseToken,omitempty"`
	State             DispatchClaimState `json:"state"`
	AttemptNo         int                `json:"attemptNo,omitempty"`
	TopicID           string             `json:"topicId,omitempty"`
	ReleaseReason     string             `json:"releaseReason,omitempty"`
	ErrorMessage      string             `json:"errorMessage,omitempty"`
	ClaimedAt         int64              `json:"claimedAt"`
	DispatchedAt      int64              `json:"dispatchedAt,omitempty"`
	FinishedAt        int64              `json:"finishedAt,omitempty"`
	UpdatedAt         int64              `json:"updatedAt"`
}

// CreateDispatchClaimInput specifies one task claim to create atomically inside a transaction.
type CreateDispatchClaimInput struct {
	IterationID       string
	TaskID            string
	AgentID           string
	Model             string
	Thinking          string
	PlannerSessionID  string
	PlannerLeaseToken string
	Actor             string
}

func newLeaseToken() string {
	var buf [16]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return fmt.Sprintf("lease-%d", time.Now().UnixNano())
	}
	return "lease-" + hex.EncodeToString(buf[:])
}

// AcquirePlannerLease acquires or takes over (if expired) the single-active-planner lease
// for an iteration using the C1 lease columns on iterations.
func (s *Store) AcquirePlannerLease(
	ctx context.Context,
	iterationID, sessionID string,
	ttl time.Duration,
) (PlannerLease, error) {
	sessionID = strings.TrimSpace(sessionID)
	if sessionID == "" {
		return PlannerLease{}, fmt.Errorf("%w: sessionId is required", domain.ErrInvalidInput)
	}
	if ttl <= 0 {
		return PlannerLease{}, fmt.Errorf("%w: lease ttl must be positive", domain.ErrInvalidInput)
	}

	var out PlannerLease
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		it, err := getIterationTx(ctx, tx, iterationID)
		if err != nil {
			return err
		}
		now := s.NowMs()
		if it.ActivePlannerSessionID != "" && it.ActivePlannerSessionID != sessionID && it.PlannerLeaseExpiresAt > now {
			return fmt.Errorf("%w: session %q until %d", ErrPlannerLeaseHeld, it.ActivePlannerSessionID, it.PlannerLeaseExpiresAt)
		}

		takenOver := it.ActivePlannerSessionID != "" && it.ActivePlannerSessionID != sessionID && it.PlannerLeaseExpiresAt <= now
		prevSession := ""
		if takenOver {
			prevSession = it.ActivePlannerSessionID
		}

		token := newLeaseToken()
		expiresAt := now + ttl.Milliseconds()
		if _, err := tx.ExecContext(ctx, `
			UPDATE iterations
			SET active_planner_session_id = ?, planner_lease_token = ?, planner_lease_expires_at = ?, updated_at = ?
			WHERE id = ?
		`, sessionID, token, expiresAt, now, iterationID); err != nil {
			return fmt.Errorf("acquire planner lease: %w", err)
		}

		kind := "planner.lease_acquired"
		if takenOver {
			kind = "planner.lease_taken_over"
		}
		payload, _ := json.Marshal(map[string]any{
			"sessionId":         sessionID,
			"expiresAt":         expiresAt,
			"takenOver":         takenOver,
			"previousSessionId": prevSession,
		})
		if _, err := s.AppendEventTx(ctx, tx, domain.Event{
			EventID:     fmt.Sprintf("evt-lease:%s:%s", iterationID, token),
			IterationID: iterationID,
			Kind:        kind,
			Actor:       sessionID,
			PayloadJSON: string(payload),
		}); err != nil {
			return err
		}

		out = PlannerLease{
			IterationID:       iterationID,
			SessionID:         sessionID,
			Token:             token,
			ExpiresAt:         expiresAt,
			TakenOver:         takenOver,
			PreviousSessionID: prevSession,
		}
		return nil
	})
	return out, err
}

// RenewPlannerLease extends an active lease held by (sessionID, token).
func (s *Store) RenewPlannerLease(
	ctx context.Context,
	iterationID, sessionID, token string,
	ttl time.Duration,
) (PlannerLease, error) {
	sessionID = strings.TrimSpace(sessionID)
	token = strings.TrimSpace(token)
	if sessionID == "" || token == "" {
		return PlannerLease{}, fmt.Errorf("%w: sessionId and token are required", domain.ErrInvalidInput)
	}
	if ttl <= 0 {
		return PlannerLease{}, fmt.Errorf("%w: lease ttl must be positive", domain.ErrInvalidInput)
	}

	var out PlannerLease
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		it, err := getIterationTx(ctx, tx, iterationID)
		if err != nil {
			return err
		}
		now := s.NowMs()
		if it.ActivePlannerSessionID != sessionID || it.PlannerLeaseToken != token || it.PlannerLeaseExpiresAt <= now {
			return ErrPlannerLeaseLost
		}
		expiresAt := now + ttl.Milliseconds()
		if _, err := tx.ExecContext(ctx, `
			UPDATE iterations
			SET planner_lease_expires_at = ?, updated_at = ?
			WHERE id = ? AND active_planner_session_id = ? AND planner_lease_token = ?
		`, expiresAt, now, iterationID, sessionID, token); err != nil {
			return fmt.Errorf("renew planner lease: %w", err)
		}
		out = PlannerLease{
			IterationID: iterationID,
			SessionID:   sessionID,
			Token:       token,
			ExpiresAt:   expiresAt,
		}
		return nil
	})
	return out, err
}

// ReleasePlannerLease releases the lease if currently owned by (sessionID, token).
// Returns released=false without error if the lease is already empty.
func (s *Store) ReleasePlannerLease(ctx context.Context, iterationID, sessionID, token string) (bool, error) {
	sessionID = strings.TrimSpace(sessionID)
	token = strings.TrimSpace(token)
	if sessionID == "" || token == "" {
		return false, fmt.Errorf("%w: sessionId and token are required", domain.ErrInvalidInput)
	}

	var released bool
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		it, err := getIterationTx(ctx, tx, iterationID)
		if err != nil {
			return err
		}
		if it.ActivePlannerSessionID == "" && it.PlannerLeaseToken == "" {
			return nil
		}
		if it.ActivePlannerSessionID != sessionID || it.PlannerLeaseToken != token {
			return ErrPlannerLeaseLost
		}
		now := s.NowMs()
		if _, err := tx.ExecContext(ctx, `
			UPDATE iterations
			SET active_planner_session_id = '', planner_lease_token = '', planner_lease_expires_at = 0, updated_at = ?
			WHERE id = ? AND active_planner_session_id = ? AND planner_lease_token = ?
		`, now, iterationID, sessionID, token); err != nil {
			return fmt.Errorf("release planner lease: %w", err)
		}
		released = true
		return nil
	})
	return released, err
}

// GetPlannerLease returns the current planner lease status for an iteration.
func (s *Store) GetPlannerLease(ctx context.Context, iterationID string) (PlannerLeaseStatus, error) {
	it, err := s.GetIteration(ctx, iterationID)
	if err != nil {
		return PlannerLeaseStatus{}, err
	}
	now := s.NowMs()
	return PlannerLeaseStatus{
		IterationID: it.ID,
		SessionID:   it.ActivePlannerSessionID,
		Token:       it.PlannerLeaseToken,
		ExpiresAt:   it.PlannerLeaseExpiresAt,
		Active:      it.ActivePlannerSessionID != "" && it.PlannerLeaseExpiresAt > now,
	}, nil
}

// VerifyPlannerLeaseTx ensures (sessionID, token) still holds a live lease inside tx.
func (s *Store) VerifyPlannerLeaseTx(ctx context.Context, tx *sql.Tx, iterationID, sessionID, token string) error {
	it, err := getIterationTx(ctx, tx, iterationID)
	if err != nil {
		return err
	}
	now := s.NowMs()
	if it.ActivePlannerSessionID != sessionID || it.PlannerLeaseToken != token || it.PlannerLeaseExpiresAt <= now {
		return ErrPlannerLeaseLost
	}
	return nil
}

// SaveDispatchConfig upserts dispatch runtime parameters for an iteration.
func (s *Store) SaveDispatchConfig(ctx context.Context, cfg DispatchConfig) (DispatchConfig, error) {
	if strings.TrimSpace(cfg.IterationID) == "" {
		return DispatchConfig{}, fmt.Errorf("%w: iterationId is required", domain.ErrInvalidInput)
	}
	if strings.TrimSpace(cfg.Host) == "" {
		cfg.Host = "local"
	}
	if strings.TrimSpace(cfg.Purpose) == "" {
		cfg.Purpose = "work"
	}
	maxReminders := -1
	if cfg.MaxReminders != nil {
		if *cfg.MaxReminders < 0 {
			return DispatchConfig{}, fmt.Errorf("%w: maxReminders must be non-negative", domain.ErrInvalidInput)
		}
		maxReminders = *cfg.MaxReminders
	}
	if cfg.MaxPromptRunes < 0 {
		return DispatchConfig{}, fmt.Errorf("%w: maxPromptRunes must be non-negative", domain.ErrInvalidInput)
	}

	approvedJSON := ""
	if cfg.HasApprovedAgents || len(cfg.ApprovedAgents) > 0 {
		list := cfg.ApprovedAgents
		if list == nil {
			list = []string{}
		}
		raw, err := json.Marshal(list)
		if err != nil {
			return DispatchConfig{}, fmt.Errorf("encode approvedAgents: %w", err)
		}
		approvedJSON = string(raw)
		cfg.HasApprovedAgents = true
	}

	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := getIterationTx(ctx, tx, cfg.IterationID); err != nil {
			return err
		}
		now := s.NowMs()
		cfg.UpdatedAt = now
		_, err := tx.ExecContext(ctx, `
			INSERT INTO iteration_dispatch_configs (
				iteration_id, host, cwd, repo_root, base_ref, use_worktree,
				grant_id, scope_id, purpose, parent_topic_id, platform, channel,
				approved_agents_json, max_reminders, max_prompt_runes, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(iteration_id) DO UPDATE SET
				host = excluded.host,
				cwd = excluded.cwd,
				repo_root = excluded.repo_root,
				base_ref = excluded.base_ref,
				use_worktree = excluded.use_worktree,
				grant_id = excluded.grant_id,
				scope_id = excluded.scope_id,
				purpose = excluded.purpose,
				parent_topic_id = excluded.parent_topic_id,
				platform = excluded.platform,
				channel = excluded.channel,
				approved_agents_json = excluded.approved_agents_json,
				max_reminders = excluded.max_reminders,
				max_prompt_runes = excluded.max_prompt_runes,
				updated_at = excluded.updated_at
		`,
			cfg.IterationID, cfg.Host, cfg.Cwd, cfg.RepoRoot, cfg.BaseRef, boolToInt(cfg.UseWorktree),
			cfg.GrantID, cfg.ScopeID, cfg.Purpose, cfg.ParentTopicID, cfg.Platform, cfg.Channel,
			approvedJSON, maxReminders, cfg.MaxPromptRunes, now,
		)
		if err != nil {
			return fmt.Errorf("save dispatch config: %w", err)
		}
		return nil
	})
	return cfg, err
}

// GetDispatchConfig retrieves the persisted dispatch configuration for an iteration.
func (s *Store) GetDispatchConfig(ctx context.Context, iterationID string) (DispatchConfig, bool, error) {
	var cfg DispatchConfig
	var useWT int
	var approvedJSON string
	var maxRem int
	err := s.db.QueryRowContext(ctx, `
		SELECT iteration_id, host, cwd, repo_root, base_ref, use_worktree,
			grant_id, scope_id, purpose, parent_topic_id, platform, channel,
			approved_agents_json, max_reminders, max_prompt_runes, updated_at
		FROM iteration_dispatch_configs
		WHERE iteration_id = ?
	`, iterationID).Scan(
		&cfg.IterationID, &cfg.Host, &cfg.Cwd, &cfg.RepoRoot, &cfg.BaseRef, &useWT,
		&cfg.GrantID, &cfg.ScopeID, &cfg.Purpose, &cfg.ParentTopicID, &cfg.Platform, &cfg.Channel,
		&approvedJSON, &maxRem, &cfg.MaxPromptRunes, &cfg.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return DispatchConfig{IterationID: iterationID, Host: "local", Purpose: "work"}, false, nil
	}
	if err != nil {
		return DispatchConfig{}, false, fmt.Errorf("get dispatch config: %w", err)
	}
	cfg.UseWorktree = useWT != 0
	if maxRem >= 0 {
		v := maxRem
		cfg.MaxReminders = &v
	}
	if approvedJSON != "" {
		cfg.HasApprovedAgents = true
		if err := json.Unmarshal([]byte(approvedJSON), &cfg.ApprovedAgents); err != nil {
			return DispatchConfig{}, false, fmt.Errorf("decode approvedAgents: %w", err)
		}
	}
	return cfg, true, nil
}

// ListIterationIDsByStatus returns iteration IDs currently in the given status.
func (s *Store) ListIterationIDsByStatus(ctx context.Context, status domain.IterationStatus) ([]string, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id FROM iterations WHERE status = ? ORDER BY created_at ASC, id ASC
	`, string(status))
	if err != nil {
		return nil, fmt.Errorf("list iterations by status: %w", err)
	}
	defer rows.Close()

	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, fmt.Errorf("scan iteration id: %w", err)
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

// ListRoleCandidatesTx reads role candidates inside an existing transaction.
func (s *Store) ListRoleCandidatesTx(ctx context.Context, tx *sql.Tx, iterationID string) ([]domain.RoleCandidate, error) {
	rows, err := tx.QueryContext(ctx, `
		SELECT role, ordinal, agent_id, model, thinking
		FROM iteration_roles
		WHERE iteration_id = ?
		ORDER BY role ASC, ordinal ASC
	`, iterationID)
	if err != nil {
		return nil, fmt.Errorf("list iteration_roles tx: %w", err)
	}
	defer rows.Close()

	var out []domain.RoleCandidate
	for rows.Next() {
		var c domain.RoleCandidate
		var role string
		if err := rows.Scan(&role, &c.Ordinal, &c.AgentID, &c.Model, &c.Thinking); err != nil {
			return nil, fmt.Errorf("scan role candidate: %w", err)
		}
		c.Role = domain.RoleName(role)
		out = append(out, c)
	}
	return out, rows.Err()
}

func scanDispatchClaim(row rowScanner) (DispatchClaim, error) {
	var c DispatchClaim
	var state string
	err := row.Scan(
		&c.ID, &c.IterationID, &c.TaskID, &c.ClaimNo, &c.OperationID,
		&c.AgentID, &c.Model, &c.Thinking, &c.PlannerSessionID, &c.PlannerLeaseToken,
		&state, &c.AttemptNo, &c.TopicID, &c.ReleaseReason, &c.ErrorMessage,
		&c.ClaimedAt, &c.DispatchedAt, &c.FinishedAt, &c.UpdatedAt,
	)
	if err != nil {
		return DispatchClaim{}, err
	}
	c.State = DispatchClaimState(state)
	return c, nil
}

const dispatchClaimColumns = `
	id, iteration_id, task_id, claim_no, operation_id,
	agent_id, model, thinking, planner_session_id, planner_lease_token,
	state, attempt_no, topic_id, release_reason, error_message,
	claimed_at, dispatched_at, finished_at, updated_at
`

// ListActiveDispatchClaimsTx returns active (claimed or dispatched) claims for an iteration inside tx.
func (s *Store) ListActiveDispatchClaimsTx(ctx context.Context, tx *sql.Tx, iterationID string) ([]DispatchClaim, error) {
	return listActiveDispatchClaimsQuery(ctx, tx, iterationID)
}

// ListActiveDispatchClaims returns active (claimed or dispatched) claims for iterationID (or all iterations if empty).
func (s *Store) ListActiveDispatchClaims(ctx context.Context, iterationID string) ([]DispatchClaim, error) {
	return listActiveDispatchClaimsQuery(ctx, s.db, iterationID)
}

func listActiveDispatchClaimsQuery(ctx context.Context, q queryExecer, iterationID string) ([]DispatchClaim, error) {
	var (
		rows *sql.Rows
		err  error
	)
	if iterationID != "" {
		rows, err = q.QueryContext(ctx, `
			SELECT `+dispatchClaimColumns+`
			FROM dispatch_claims
			WHERE iteration_id = ? AND state IN ('claimed', 'dispatched')
			ORDER BY claimed_at ASC, id ASC
		`, iterationID)
	} else {
		rows, err = q.QueryContext(ctx, `
			SELECT `+dispatchClaimColumns+`
			FROM dispatch_claims
			WHERE state IN ('claimed', 'dispatched')
			ORDER BY claimed_at ASC, id ASC
		`)
	}
	if err != nil {
		return nil, fmt.Errorf("list active dispatch claims: %w", err)
	}
	defer rows.Close()

	var out []DispatchClaim
	for rows.Next() {
		c, scanErr := scanDispatchClaim(rows)
		if scanErr != nil {
			return nil, fmt.Errorf("scan dispatch claim: %w", scanErr)
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// GetActiveDispatchClaimByTask returns the active claim for (iterationID, taskID), if any.
func (s *Store) GetActiveDispatchClaimByTask(ctx context.Context, iterationID, taskID string) (DispatchClaim, error) {
	c, err := scanDispatchClaim(s.db.QueryRowContext(ctx, `
		SELECT `+dispatchClaimColumns+`
		FROM dispatch_claims
		WHERE iteration_id = ? AND task_id = ? AND state IN ('claimed', 'dispatched')
	`, iterationID, taskID))
	if errors.Is(err, sql.ErrNoRows) {
		return DispatchClaim{}, fmt.Errorf("%w: active dispatch claim %s/%s", domain.ErrNotFound, iterationID, taskID)
	}
	if err != nil {
		return DispatchClaim{}, fmt.Errorf("get active dispatch claim: %w", err)
	}
	return c, nil
}

// CreateDispatchClaimTx atomically claims a queued task, transitions it to running,
// and records a unique dispatch_claims row inside tx.
func (s *Store) CreateDispatchClaimTx(ctx context.Context, tx *sql.Tx, in CreateDispatchClaimInput) (DispatchClaim, error) {
	var nextClaimNo int
	if err := tx.QueryRowContext(ctx, `
		SELECT COALESCE(MAX(claim_no), 0) + 1
		FROM dispatch_claims
		WHERE iteration_id = ? AND task_id = ?
	`, in.IterationID, in.TaskID).Scan(&nextClaimNo); err != nil {
		return DispatchClaim{}, fmt.Errorf("next claim no: %w", err)
	}

	now := s.NowMs()
	opID := fmt.Sprintf(DispatchOperationPrefix+"%s:%s:c%d", in.IterationID, in.TaskID, nextClaimNo)

	res, err := tx.ExecContext(ctx, `
		UPDATE tasks
		SET status = ?, wait_reason = '', version = version + 1, updated_at = ?
		WHERE iteration_id = ? AND id = ? AND status = ? AND needs_recheck = 0
	`, string(domain.TaskRunning), now, in.IterationID, in.TaskID, string(domain.TaskQueued))
	if err != nil {
		return DispatchClaim{}, fmt.Errorf("claim task update: %w", err)
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return DispatchClaim{}, err
	}
	if affected == 0 {
		return DispatchClaim{}, fmt.Errorf("%w: %s/%s", ErrTaskNotClaimable, in.IterationID, in.TaskID)
	}

	ins, err := tx.ExecContext(ctx, `
		INSERT INTO dispatch_claims (
			iteration_id, task_id, claim_no, operation_id,
			agent_id, model, thinking, planner_session_id, planner_lease_token,
			state, claimed_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`,
		in.IterationID, in.TaskID, nextClaimNo, opID,
		in.AgentID, in.Model, in.Thinking, in.PlannerSessionID, in.PlannerLeaseToken,
		string(ClaimStateClaimed), now, now,
	)
	if err != nil {
		if isUniqueConstraintErr(err) {
			return DispatchClaim{}, fmt.Errorf("%w: %s/%s already claimed", ErrTaskNotClaimable, in.IterationID, in.TaskID)
		}
		return DispatchClaim{}, fmt.Errorf("insert dispatch claim: %w", err)
	}
	claimID, err := ins.LastInsertId()
	if err != nil {
		return DispatchClaim{}, err
	}

	actor := strings.TrimSpace(in.Actor)
	if actor == "" {
		actor = "plugin:iteration"
	}
	payload, _ := json.Marshal(map[string]any{
		"claimNo":     nextClaimNo,
		"operationId": opID,
		"agentId":     in.AgentID,
		"model":       in.Model,
		"thinking":    in.Thinking,
	})
	if _, err := s.AppendEventTx(ctx, tx, domain.Event{
		EventID:     fmt.Sprintf("evt-claim:%s:%s:c%d", in.IterationID, in.TaskID, nextClaimNo),
		IterationID: in.IterationID,
		TaskID:      in.TaskID,
		Kind:        "task.claimed",
		Actor:       actor,
		PayloadJSON: string(payload),
	}); err != nil {
		return DispatchClaim{}, err
	}

	return DispatchClaim{
		ID:                claimID,
		IterationID:       in.IterationID,
		TaskID:            in.TaskID,
		ClaimNo:           nextClaimNo,
		OperationID:       opID,
		AgentID:           in.AgentID,
		Model:             in.Model,
		Thinking:          in.Thinking,
		PlannerSessionID:  in.PlannerSessionID,
		PlannerLeaseToken: in.PlannerLeaseToken,
		State:             ClaimStateClaimed,
		ClaimedAt:         now,
		UpdatedAt:         now,
	}, nil
}

// taskRunsTx puts a task whose attempt has a session on record as running, wherever it waited for that attempt. What a
// person or the end of the job has settled stays.
func (s *Store) taskRunsTx(ctx context.Context, tx *sql.Tx, iterationID, taskID string) error {
	_, err := tx.ExecContext(ctx, `
		UPDATE tasks
		SET status = ?, wait_reason = '', version = version + 1, updated_at = ?
		WHERE iteration_id = ? AND id = ? AND status NOT IN (?, ?, ?, ?)
	`,
		string(domain.TaskRunning), s.NowMs(), iterationID, taskID,
		string(domain.TaskRunning), string(domain.TaskAccepted), string(domain.TaskCancelled), string(domain.TaskSkipped),
	)
	if err != nil {
		return fmt.Errorf("put task on record as running: %w", err)
	}
	return nil
}

// MarkDispatchClaimDispatched records that the attempt of a claim has its session. The task runs from then on, also when
// it was waiting for a retry and the plugin went away while that session was being opened: left waiting, it would be
// handed out again once the session has handed in its result.
func (s *Store) MarkDispatchClaimDispatched(ctx context.Context, claimID int64, attemptNo int, topicID string) (DispatchClaim, error) {
	var updated DispatchClaim
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		cur, err := scanDispatchClaim(tx.QueryRowContext(ctx, `SELECT `+dispatchClaimColumns+` FROM dispatch_claims WHERE id = ?`, claimID))
		if err != nil {
			return fmt.Errorf("select dispatch claim: %w", err)
		}
		if cur.State == ClaimStateClaimed {
			if err := s.taskRunsTx(ctx, tx, cur.IterationID, cur.TaskID); err != nil {
				return err
			}
		}
		now := s.NowMs()
		if _, err := tx.ExecContext(ctx, `
			UPDATE dispatch_claims
			SET state = CASE WHEN state = 'claimed' THEN 'dispatched' ELSE state END,
			    attempt_no = CASE WHEN attempt_no = 0 THEN ? ELSE attempt_no END,
			    topic_id = CASE WHEN topic_id = '' THEN ? ELSE topic_id END,
			    dispatched_at = CASE WHEN dispatched_at = 0 THEN ? ELSE dispatched_at END,
			    updated_at = ?
			WHERE id = ?
		`, attemptNo, topicID, now, now, claimID); err != nil {
			return fmt.Errorf("mark dispatch claim dispatched: %w", err)
		}
		var scanErr error
		updated, scanErr = scanDispatchClaim(tx.QueryRowContext(ctx, `
			SELECT `+dispatchClaimColumns+` FROM dispatch_claims WHERE id = ?
		`, claimID))
		return scanErr
	})
	return updated, err
}

// ReleaseDispatchClaim marks an active claim terminal and optionally transitions the task out of running.
func (s *Store) ReleaseDispatchClaim(
	ctx context.Context,
	claimID int64,
	nextState DispatchClaimState,
	reason, errMsg string,
	nextTaskStatus domain.TaskStatus,
	taskWaitReason, eventID, actor string,
) (DispatchClaim, bool, error) {
	if nextState.IsActive() {
		return DispatchClaim{}, false, fmt.Errorf("%w: ReleaseDispatchClaim requires terminal state, got %q", domain.ErrInvalidInput, nextState)
	}
	var updated DispatchClaim
	var changed bool
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		cur, err := scanDispatchClaim(tx.QueryRowContext(ctx, `
			SELECT `+dispatchClaimColumns+` FROM dispatch_claims WHERE id = ?
		`, claimID))
		if errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("%w: dispatch claim %d", domain.ErrNotFound, claimID)
		}
		if err != nil {
			return fmt.Errorf("select dispatch claim: %w", err)
		}
		if !cur.State.IsActive() {
			updated = cur
			return nil
		}

		now := s.NowMs()
		if _, err := tx.ExecContext(ctx, `
			UPDATE dispatch_claims
			SET state = ?, release_reason = ?, error_message = ?, finished_at = ?, updated_at = ?
			WHERE id = ?
		`, string(nextState), reason, errMsg, now, now, claimID); err != nil {
			return fmt.Errorf("release dispatch claim: %w", err)
		}

		if nextTaskStatus != "" && nextTaskStatus.Valid() {
			res, err := tx.ExecContext(ctx, `
				UPDATE tasks
				SET status = ?, wait_reason = ?, version = version + 1, updated_at = ?
				WHERE iteration_id = ? AND id = ? AND status = ?
			`, string(nextTaskStatus), taskWaitReason, now, cur.IterationID, cur.TaskID, string(domain.TaskRunning))
			if err != nil {
				return fmt.Errorf("transition claimed task: %w", err)
			}
			if n, _ := res.RowsAffected(); n > 0 {
				if _, err := s.RefreshPlanFingerprintTx(ctx, tx, cur.IterationID); err != nil {
					return err
				}
			}
		}

		if eventID != "" {
			payload, _ := json.Marshal(map[string]any{
				"claimId":        claimID,
				"state":          nextState,
				"reason":         reason,
				"error":          errMsg,
				"nextTaskStatus": nextTaskStatus,
			})
			if _, err := s.AppendEventTx(ctx, tx, domain.Event{
				EventID:     eventID,
				IterationID: cur.IterationID,
				TaskID:      cur.TaskID,
				AttemptNo:   cur.AttemptNo,
				Kind:        "task.claim_released",
				Actor:       actor,
				PayloadJSON: string(payload),
			}); err != nil {
				return err
			}
		}

		changed = true
		updated, err = scanDispatchClaim(tx.QueryRowContext(ctx, `
			SELECT `+dispatchClaimColumns+` FROM dispatch_claims WHERE id = ?
		`, claimID))
		return err
	})
	return updated, changed, err
}

// FindAttemptByOperationID looks up a task attempt by its idempotency operation_id.
func (s *Store) FindAttemptByOperationID(ctx context.Context, operationID string) (domain.TaskAttempt, error) {
	if strings.TrimSpace(operationID) == "" {
		return domain.TaskAttempt{}, fmt.Errorf("%w: operationId is required", domain.ErrInvalidInput)
	}
	var out domain.TaskAttempt
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		var getErr error
		out, getErr = getAttemptByOperationTx(ctx, tx, operationID)
		return getErr
	})
	return out, err
}

// CountDispatchClaims returns how many dispatch_claims rows exist for (iterationID, taskID).
func (s *Store) CountDispatchClaims(ctx context.Context, iterationID, taskID string) (int, error) {
	var n int
	err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM dispatch_claims
		WHERE iteration_id = ? AND task_id = ?
	`, iterationID, taskID).Scan(&n)
	return n, err
}

// RecoveryClaimSyncInput binds a recovery-dispatched worker attempt to the task's single active concurrency slot.
type RecoveryClaimSyncInput struct {
	IterationID string
	TaskID      string
	AgentID     string
	Model       string
	Thinking    string
	AttemptNo   int
	TopicID     string
	OperationID string
	Actor       string
}

// SyncDispatchClaimForRecovery ensures a recovery handoff/retry occupies at most one active
// dispatch_claims slot for (iterationID, taskID): if an active claim already exists it is updated
// in place to the successor agent/attempt/topic; otherwise one dispatched claim is created.
func (s *Store) SyncDispatchClaimForRecovery(ctx context.Context, in RecoveryClaimSyncInput) (DispatchClaim, error) {
	if strings.TrimSpace(in.IterationID) == "" || strings.TrimSpace(in.TaskID) == "" {
		return DispatchClaim{}, fmt.Errorf("%w: iterationId and taskId are required", domain.ErrInvalidInput)
	}
	var updated DispatchClaim
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		now := s.NowMs()
		cur, err := scanDispatchClaim(tx.QueryRowContext(ctx, `
			SELECT `+dispatchClaimColumns+`
			FROM dispatch_claims
			WHERE iteration_id = ? AND task_id = ? AND state IN ('claimed', 'dispatched')
		`, in.IterationID, in.TaskID))
		if err == nil {
			if _, err := tx.ExecContext(ctx, `
				UPDATE dispatch_claims
				SET state = 'dispatched',
				    agent_id = ?,
				    model = ?,
				    thinking = ?,
				    attempt_no = ?,
				    topic_id = ?,
				    dispatched_at = CASE WHEN dispatched_at = 0 THEN ? ELSE dispatched_at END,
				    updated_at = ?
				WHERE id = ?
			`, in.AgentID, in.Model, in.Thinking, in.AttemptNo, in.TopicID, now, now, cur.ID); err != nil {
				return fmt.Errorf("update recovery dispatch claim: %w", err)
			}
			updated, err = scanDispatchClaim(tx.QueryRowContext(ctx, `
				SELECT `+dispatchClaimColumns+` FROM dispatch_claims WHERE id = ?
			`, cur.ID))
			if err != nil {
				return err
			}
		} else if errors.Is(err, sql.ErrNoRows) {
			var nextClaimNo int
			if err := tx.QueryRowContext(ctx, `
				SELECT COALESCE(MAX(claim_no), 0) + 1
				FROM dispatch_claims
				WHERE iteration_id = ? AND task_id = ?
			`, in.IterationID, in.TaskID).Scan(&nextClaimNo); err != nil {
				return fmt.Errorf("next recovery claim no: %w", err)
			}
			opID := strings.TrimSpace(in.OperationID)
			if opID == "" {
				opID = fmt.Sprintf("iter-recovery-claim:%s:%s:c%d", in.IterationID, in.TaskID, nextClaimNo)
			}
			ins, err := tx.ExecContext(ctx, `
				INSERT INTO dispatch_claims (
					iteration_id, task_id, claim_no, operation_id,
					agent_id, model, thinking, planner_session_id, planner_lease_token,
					state, attempt_no, topic_id, claimed_at, dispatched_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, '', '', 'dispatched', ?, ?, ?, ?, ?)
			`,
				in.IterationID, in.TaskID, nextClaimNo, opID,
				in.AgentID, in.Model, in.Thinking,
				in.AttemptNo, in.TopicID, now, now, now,
			)
			if err != nil {
				return fmt.Errorf("insert recovery dispatch claim: %w", err)
			}
			claimID, err := ins.LastInsertId()
			if err != nil {
				return err
			}
			updated, err = scanDispatchClaim(tx.QueryRowContext(ctx, `
				SELECT `+dispatchClaimColumns+` FROM dispatch_claims WHERE id = ?
			`, claimID))
			if err != nil {
				return err
			}
		} else {
			return fmt.Errorf("select active claim for recovery: %w", err)
		}

		return s.taskRunsTx(ctx, tx, in.IterationID, in.TaskID)
	})
	return updated, err
}
