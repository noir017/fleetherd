CREATE TABLE iteration_manager_configs (
    iteration_id TEXT PRIMARY KEY,
    platform TEXT NOT NULL DEFAULT '',
    channel TEXT NOT NULL DEFAULT '',
    cwd TEXT NOT NULL DEFAULT '',
    grant_id TEXT NOT NULL DEFAULT '',
    scope_id TEXT NOT NULL DEFAULT '',
    purpose TEXT NOT NULL DEFAULT 'manager',
    goal_enabled INTEGER NOT NULL DEFAULT 1,
    goal_criteria TEXT NOT NULL DEFAULT '',
    explore_enabled INTEGER NOT NULL DEFAULT 0,
    explore_min_ready_tasks INTEGER NOT NULL DEFAULT 2,
    explore_batch_size INTEGER NOT NULL DEFAULT 3,
    explore_direction TEXT NOT NULL DEFAULT '',
    explore_allowed_scopes_json TEXT NOT NULL DEFAULT '[]',
    explore_forbidden_scopes_json TEXT NOT NULL DEFAULT '[]',
    explore_base_interval_ms INTEGER NOT NULL DEFAULT 300000,
    explore_max_interval_ms INTEGER NOT NULL DEFAULT 14400000,
    explore_backoff_multiplier INTEGER NOT NULL DEFAULT 2,
    session_max_turns INTEGER NOT NULL DEFAULT 20,
    session_max_tokens INTEGER NOT NULL DEFAULT 120000,
    lease_ttl_ms INTEGER NOT NULL DEFAULT 300000,
    max_prompt_runes INTEGER NOT NULL DEFAULT 20000,
    timezone TEXT NOT NULL DEFAULT 'UTC',
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE TABLE manager_sessions (
    iteration_id TEXT PRIMARY KEY,
    topic_id TEXT NOT NULL UNIQUE,
    topic_key TEXT NOT NULL UNIQUE,
    agent_id TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    thinking TEXT NOT NULL DEFAULT '',
    control_status TEXT NOT NULL DEFAULT 'active',
    generation INTEGER NOT NULL DEFAULT 1,
    turn_count INTEGER NOT NULL DEFAULT 0,
    session_tokens INTEGER NOT NULL DEFAULT 0,
    reset_count INTEGER NOT NULL DEFAULT 0,
    active_turn_id TEXT NOT NULL DEFAULT '',
    active_run_kind TEXT NOT NULL DEFAULT '',
    active_lease_token TEXT NOT NULL DEFAULT '',
    active_fingerprint TEXT NOT NULL DEFAULT '',
    goal_achieved INTEGER NOT NULL DEFAULT 0,
    goal_achieved_at INTEGER NOT NULL DEFAULT 0,
    goal_summary TEXT NOT NULL DEFAULT '',
    goal_evidence_json TEXT NOT NULL DEFAULT '[]',
    explore_consecutive_empty INTEGER NOT NULL DEFAULT 0,
    explore_next_allowed_at INTEGER NOT NULL DEFAULT 0,
    explore_last_run_at INTEGER NOT NULL DEFAULT 0,
    last_reset_at INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE TABLE manager_inbound_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    iteration_id TEXT NOT NULL,
    inbound_id TEXT NOT NULL UNIQUE,
    topic_id TEXT NOT NULL,
    sender TEXT NOT NULL DEFAULT '',
    text TEXT NOT NULL,
    received_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    turn_id TEXT NOT NULL DEFAULT '',
    handled_at INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE INDEX idx_manager_inbound_iter_status
    ON manager_inbound_messages (iteration_id, status, received_at ASC);

CREATE TABLE manager_goal_assessments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    iteration_id TEXT NOT NULL,
    turn_id TEXT NOT NULL DEFAULT '',
    agent_id TEXT NOT NULL DEFAULT '',
    claimed_achieved INTEGER NOT NULL DEFAULT 0,
    verified_achieved INTEGER NOT NULL DEFAULT 0,
    rejection_reason TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL,
    evidence_json TEXT NOT NULL DEFAULT '[]',
    missing_criteria_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE INDEX idx_manager_goal_assessments_iter
    ON manager_goal_assessments (iteration_id, created_at DESC);

CREATE TABLE exploration_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    iteration_id TEXT NOT NULL,
    dedup_key TEXT NOT NULL,
    canonical_key TEXT NOT NULL,
    task_id TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT '',
    outcome TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE INDEX idx_exploration_history_iter_dedup
    ON exploration_history (iteration_id, dedup_key);

CREATE INDEX idx_exploration_history_iter_canon
    ON exploration_history (iteration_id, canonical_key);
