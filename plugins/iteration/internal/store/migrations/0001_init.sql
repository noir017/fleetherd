CREATE TABLE iterations (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    direction TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'draft',
    version INTEGER NOT NULL DEFAULT 1,
    max_concurrency INTEGER NOT NULL DEFAULT 1,
    verification_mode TEXT NOT NULL DEFAULT 'all',

    -- Single active planning session per iteration (used by C6/C7).
    active_planner_session_id TEXT NOT NULL DEFAULT '',
    planner_lease_token TEXT NOT NULL DEFAULT '',
    planner_lease_expires_at INTEGER NOT NULL DEFAULT 0,

    -- Skip waking manager when direction, tasks, and dependencies are unchanged (used by C6/C7).
    plan_fingerprint TEXT NOT NULL DEFAULT '',
    last_planned_fingerprint TEXT NOT NULL DEFAULT '',
    last_planned_at INTEGER NOT NULL DEFAULT 0,

    -- Separate daily token limits for manager vs worker/reviewer (used by C7/D2).
    manager_daily_token_limit INTEGER NOT NULL DEFAULT 0,
    worker_daily_token_limit INTEGER NOT NULL DEFAULT 0,

    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE tasks (
    iteration_id TEXT NOT NULL,
    id TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    acceptance_criteria TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'complete',
    source TEXT NOT NULL,
    raw_request TEXT NOT NULL DEFAULT '',
    originator TEXT NOT NULL DEFAULT '',
    dedup_key TEXT,
    priority INTEGER NOT NULL DEFAULT 0,
    seq INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    wait_reason TEXT NOT NULL DEFAULT '',
    version INTEGER NOT NULL DEFAULT 1,
    current_attempt INTEGER NOT NULL DEFAULT 0,
    needs_recheck INTEGER NOT NULL DEFAULT 0,
    recheck_reason TEXT NOT NULL DEFAULT '',
    recheck_source_task_id TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (iteration_id, id),
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX idx_tasks_iteration_dedup
    ON tasks (iteration_id, dedup_key)
    WHERE dedup_key IS NOT NULL AND dedup_key <> '';

CREATE INDEX idx_tasks_iteration_status
    ON tasks (iteration_id, status, priority DESC, seq ASC);

CREATE TABLE task_dependencies (
    iteration_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    depends_on_task_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (iteration_id, task_id, depends_on_task_id),
    FOREIGN KEY (iteration_id, task_id) REFERENCES tasks(iteration_id, id) ON DELETE CASCADE,
    FOREIGN KEY (iteration_id, depends_on_task_id) REFERENCES tasks(iteration_id, id) ON DELETE CASCADE,
    CHECK (task_id <> depends_on_task_id)
);

CREATE INDEX idx_task_dependencies_upstream
    ON task_dependencies (iteration_id, depends_on_task_id);

CREATE TABLE task_attempts (
    iteration_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    attempt_no INTEGER NOT NULL,
    role TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    thinking TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    session_id TEXT NOT NULL DEFAULT '',
    operation_id TEXT,
    summary TEXT NOT NULL DEFAULT '',
    error_message TEXT NOT NULL DEFAULT '',
    started_at INTEGER NOT NULL,
    finished_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (iteration_id, task_id, attempt_no),
    FOREIGN KEY (iteration_id, task_id) REFERENCES tasks(iteration_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX idx_task_attempts_operation
    ON task_attempts (operation_id)
    WHERE operation_id IS NOT NULL AND operation_id <> '';

CREATE TABLE events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL UNIQUE,
    iteration_id TEXT NOT NULL,
    task_id TEXT NOT NULL DEFAULT '',
    attempt_no INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL,
    actor TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE INDEX idx_events_iteration_seq
    ON events (iteration_id, seq);

CREATE TABLE iteration_roles (
    iteration_id TEXT NOT NULL,
    role TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    agent_id TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    thinking TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (iteration_id, role, ordinal),
    UNIQUE (iteration_id, role, agent_id, model, thinking),
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE TABLE usage_ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    iteration_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    task_id TEXT NOT NULL DEFAULT '',
    attempt_no INTEGER NOT NULL DEFAULT 0,
    session_id TEXT NOT NULL DEFAULT '',
    day_key TEXT NOT NULL,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    idempotency_key TEXT,
    recorded_at INTEGER NOT NULL,
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX idx_usage_ledger_idempotency
    ON usage_ledger (idempotency_key)
    WHERE idempotency_key IS NOT NULL AND idempotency_key <> '';

CREATE INDEX idx_usage_ledger_iteration_scope_day
    ON usage_ledger (iteration_id, scope, day_key);
