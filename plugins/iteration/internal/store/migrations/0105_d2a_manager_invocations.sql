CREATE TABLE IF NOT EXISTS manager_invocation_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    iteration_id TEXT NOT NULL,
    day_key TEXT NOT NULL,
    run_kind TEXT NOT NULL,
    reason_code TEXT NOT NULL,
    reason_detail TEXT NOT NULL DEFAULT '',
    turn_id TEXT NOT NULL DEFAULT '',
    topic_id TEXT NOT NULL DEFAULT '',
    invoked_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_manager_invocation_logs_iter_day
    ON manager_invocation_logs (iteration_id, day_key, invoked_at DESC);
