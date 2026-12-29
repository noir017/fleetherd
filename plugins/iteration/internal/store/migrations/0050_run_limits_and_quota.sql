CREATE TABLE iteration_run_limits (
    iteration_id TEXT PRIMARY KEY,
    timezone TEXT NOT NULL DEFAULT 'UTC',
    windows_json TEXT NOT NULL DEFAULT '[]',
    deadline_at INTEGER NOT NULL DEFAULT 0,
    max_tasks INTEGER NOT NULL DEFAULT 0,
    reviewer_daily_token_limit INTEGER NOT NULL DEFAULT 0,
    min_quota_remaining REAL NOT NULL DEFAULT 0,
    agent_min_quota_json TEXT NOT NULL DEFAULT '{}',
    next_runnable_at INTEGER NOT NULL DEFAULT 0,
    last_block_code TEXT NOT NULL DEFAULT '',
    last_block_reason TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE TABLE usage_turn_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    iteration_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    task_id TEXT NOT NULL DEFAULT '',
    attempt_no INTEGER NOT NULL DEFAULT 0,
    topic_id TEXT NOT NULL DEFAULT '',
    turn_id TEXT NOT NULL DEFAULT '',
    agent_id TEXT NOT NULL DEFAULT '',
    day_key TEXT NOT NULL,
    usage_status TEXT NOT NULL,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    tokens_short INTEGER NOT NULL DEFAULT 0,
    idempotency_key TEXT NOT NULL UNIQUE,
    recorded_at INTEGER NOT NULL,
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE INDEX idx_usage_turn_reports_iter_scope_day
    ON usage_turn_reports (iteration_id, scope, day_key);

CREATE TABLE iteration_usage_topics (
    topic_id TEXT PRIMARY KEY,
    iteration_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE INDEX idx_iteration_usage_topics_iter
    ON iteration_usage_topics (iteration_id, scope);
