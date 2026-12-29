CREATE TABLE retrospective_configs (
    iteration_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 1,
    completed_threshold INTEGER NOT NULL DEFAULT 10,
    interval_ms INTEGER NOT NULL DEFAULT 21600000,
    anomaly_threshold INTEGER NOT NULL DEFAULT 3,
    anomaly_window_ms INTEGER NOT NULL DEFAULT 3600000,
    lease_ttl_ms INTEGER NOT NULL DEFAULT 600000,
    timezone TEXT NOT NULL DEFAULT 'UTC',
    purpose TEXT NOT NULL DEFAULT 'manager',
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE TABLE retrospective_states (
    iteration_id TEXT PRIMARY KEY,
    last_retro_at INTEGER NOT NULL DEFAULT 0,
    last_retro_run_no INTEGER NOT NULL DEFAULT 0,
    last_completed_count INTEGER NOT NULL DEFAULT 0,
    last_event_seq INTEGER NOT NULL DEFAULT 0,
    last_state_digest TEXT NOT NULL DEFAULT '',
    last_anomaly_retro_at INTEGER NOT NULL DEFAULT 0,
    next_interval_trigger_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE TABLE retrospective_runs (
    iteration_id TEXT NOT NULL,
    run_no INTEGER NOT NULL,
    operation_id TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL,
    trigger_reasons_json TEXT NOT NULL DEFAULT '[]',
    state_digest TEXT NOT NULL DEFAULT '',
    completed_count_snapshot INTEGER NOT NULL DEFAULT 0,
    anomaly_count_snapshot INTEGER NOT NULL DEFAULT 0,
    planner_session_id TEXT NOT NULL DEFAULT '',
    planner_lease_token TEXT NOT NULL DEFAULT '',
    topic_key TEXT NOT NULL DEFAULT '',
    topic_id TEXT NOT NULL DEFAULT '',
    turn_id TEXT NOT NULL DEFAULT '',
    agent_id TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    thinking TEXT NOT NULL DEFAULT '',
    report_json TEXT NOT NULL DEFAULT '{}',
    report_markdown TEXT NOT NULL DEFAULT '',
    memory_results_json TEXT NOT NULL DEFAULT '[]',
    rework_analyses_json TEXT NOT NULL DEFAULT '[]',
    plan_changes_json TEXT NOT NULL DEFAULT '{}',
    plan_version_no INTEGER NOT NULL DEFAULT 0,
    plan_status TEXT NOT NULL DEFAULT '',
    escalation_reasons_json TEXT NOT NULL DEFAULT '[]',
    error_message TEXT NOT NULL DEFAULT '',
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    started_at INTEGER NOT NULL,
    finished_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (iteration_id, run_no),
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE INDEX idx_retrospective_runs_topic
    ON retrospective_runs (topic_id)
    WHERE topic_id <> '';

CREATE INDEX idx_retrospective_runs_state
    ON retrospective_runs (iteration_id, state, run_no DESC);

CREATE TABLE retrospective_triggers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    iteration_id TEXT NOT NULL,
    trigger_key TEXT NOT NULL,
    trigger_kind TEXT NOT NULL,
    outcome TEXT NOT NULL,
    run_no INTEGER NOT NULL DEFAULT 0,
    skip_reason TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    UNIQUE (iteration_id, trigger_key),
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE INDEX idx_retrospective_triggers_iter
    ON retrospective_triggers (iteration_id, id DESC);
