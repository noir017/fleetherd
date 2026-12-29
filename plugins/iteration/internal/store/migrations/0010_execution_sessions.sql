-- I08: Isolated execution work sessions and idempotent result receipts per task attempt.

CREATE TABLE attempt_sessions (
    iteration_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    attempt_no INTEGER NOT NULL,
    topic_key TEXT NOT NULL UNIQUE,
    topic_id TEXT NOT NULL DEFAULT '',
    agent_id TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    thinking TEXT NOT NULL DEFAULT '',
    host TEXT NOT NULL DEFAULT 'local',
    cwd TEXT NOT NULL DEFAULT '',
    worktree_rel_path TEXT NOT NULL DEFAULT '',
    grant_id TEXT NOT NULL DEFAULT '',
    scope_id TEXT NOT NULL DEFAULT '',
    purpose TEXT NOT NULL DEFAULT 'work',
    parent_topic_id TEXT NOT NULL DEFAULT '',
    open_operation_id TEXT NOT NULL,
    send_operation_id TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL DEFAULT 'opening',
    control_status TEXT NOT NULL DEFAULT 'active',
    outcome_reason TEXT NOT NULL DEFAULT '',
    agent_session_id TEXT NOT NULL DEFAULT '',
    last_turn_id TEXT NOT NULL DEFAULT '',
    last_turn_seq INTEGER NOT NULL DEFAULT 0,
    reminder_count INTEGER NOT NULL DEFAULT 0,
    max_reminders INTEGER NOT NULL DEFAULT 2,
    last_reminded_turn_id TEXT NOT NULL DEFAULT '',
    prompt_truncated INTEGER NOT NULL DEFAULT 0,
    prompt_runes INTEGER NOT NULL DEFAULT 0,
    receipt_id TEXT NOT NULL DEFAULT '',
    receipt_fingerprint TEXT NOT NULL DEFAULT '',
    receipt_turn INTEGER NOT NULL DEFAULT 0,
    receipt_summary TEXT NOT NULL DEFAULT '',
    receipt_artifacts_json TEXT NOT NULL DEFAULT '[]',
    receipt_at INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    finished_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (iteration_id, task_id, attempt_no),
    FOREIGN KEY (iteration_id, task_id, attempt_no)
        REFERENCES task_attempts(iteration_id, task_id, attempt_no) ON DELETE CASCADE
);

CREATE UNIQUE INDEX idx_attempt_sessions_topic_id
    ON attempt_sessions (topic_id)
    WHERE topic_id <> '';

CREATE INDEX idx_attempt_sessions_active
    ON attempt_sessions (state, updated_at);

CREATE INDEX idx_attempt_sessions_iteration
    ON attempt_sessions (iteration_id, task_id, attempt_no);

CREATE TABLE attempt_receipts (
    iteration_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    attempt_no INTEGER NOT NULL,
    receipt_key TEXT NOT NULL,
    topic_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    agent_session_id TEXT NOT NULL DEFAULT '',
    turn_no INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    summary TEXT NOT NULL,
    error_message TEXT NOT NULL DEFAULT '',
    artifact_refs_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    PRIMARY KEY (iteration_id, task_id, attempt_no, receipt_key),
    FOREIGN KEY (iteration_id, task_id, attempt_no)
        REFERENCES attempt_sessions(iteration_id, task_id, attempt_no) ON DELETE CASCADE
);
