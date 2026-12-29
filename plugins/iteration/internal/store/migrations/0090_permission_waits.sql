-- I36 (C7c): Gateway tool-permission wait tracking for iteration work sessions.
-- Stores only redacted summaries and decision outcomes; never stores sensitive tool details or grants approval.

CREATE TABLE permission_waits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id TEXT NOT NULL UNIQUE,
    iteration_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    attempt_no INTEGER NOT NULL,
    topic_id TEXT NOT NULL,
    turn_id TEXT NOT NULL DEFAULT '',
    agent_id TEXT NOT NULL,
    summary TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'waiting',
    scope TEXT NOT NULL DEFAULT '',
    reason TEXT NOT NULL DEFAULT '',
    retry_guidance TEXT NOT NULL DEFAULT '',
    rework_exempt INTEGER NOT NULL DEFAULT 1,
    no_failover INTEGER NOT NULL DEFAULT 1,
    review_mode TEXT NOT NULL DEFAULT 'human_only',
    asked_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL DEFAULT 0,
    resolved_at INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (iteration_id, task_id) REFERENCES tasks(iteration_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_permission_waits_iter_status
    ON permission_waits (iteration_id, status, asked_at DESC);

CREATE INDEX idx_permission_waits_task_attempt
    ON permission_waits (iteration_id, task_id, attempt_no, id DESC);

CREATE INDEX idx_permission_waits_topic_status
    ON permission_waits (topic_id, status, id DESC);
