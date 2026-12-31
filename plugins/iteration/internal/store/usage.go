package store

import (
	"context"
	"database/sql"
)

// RecordTurnUsage records one ended turn's token usage, deduplicated by (iid, turn_key).
// If the same turn is seen again with known tokens after an earlier unknown record, tokens are filled in once.
func (t *Tx) RecordTurnUsage(ctx context.Context, r TurnUsageRecord) error {
	var tokens sql.NullInt64
	if r.Tokens != nil {
		tokens = sql.NullInt64{Int64: *r.Tokens, Valid: true}
	}
	at := r.At
	if at <= 0 {
		at = t.now
	}
	_, err := t.tx.ExecContext(ctx, `INSERT INTO turn_usage (iid, turn_key, run_id, topic_id, turn_id, turn_seq, agent, role, tokens, tokens_short, at)
		VALUES (?,?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT(iid, turn_key) DO UPDATE SET
			tokens = COALESCE(turn_usage.tokens, excluded.tokens),
			tokens_short = CASE WHEN turn_usage.tokens IS NULL AND excluded.tokens IS NOT NULL THEN excluded.tokens_short ELSE turn_usage.tokens_short END`,
		r.IID, r.TurnKey, r.RunID, r.TopicID, nullStr(r.TurnID), r.TurnSeq, r.Agent, r.Role, tokens, boolInt(r.TokensShort), at)
	return err
}

func queryUsage(ctx context.Context, q queryer, iid string, startMs, endMs int64) (UsageSummary, error) {
	var u UsageSummary
	err := q.QueryRowContext(ctx, `SELECT
		COALESCE(SUM(CASE WHEN tokens IS NOT NULL THEN tokens ELSE 0 END), 0),
		COALESCE(SUM(CASE WHEN tokens IS NOT NULL THEN 1 ELSE 0 END), 0),
		COALESCE(SUM(CASE WHEN tokens IS NULL THEN 1 ELSE 0 END), 0),
		COUNT(*)
		FROM turn_usage WHERE iid = ? AND at >= ? AND at < ?`, iid, startMs, endMs).
		Scan(&u.KnownTokens, &u.KnownTurns, &u.UnknownTurns, &u.TotalTurns)
	return u, err
}

func (s *Store) UsageBetween(ctx context.Context, iid string, startMs, endMs int64) (UsageSummary, error) {
	return queryUsage(ctx, s.db, iid, startMs, endMs)
}

func (t *Tx) UsageBetween(ctx context.Context, iid string, startMs, endMs int64) (UsageSummary, error) {
	return queryUsage(ctx, t.tx, iid, startMs, endMs)
}
