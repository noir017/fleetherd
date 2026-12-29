-- I34: Pause epochs, per-session pause ownership, human confirmations, and termination/deletion tombstones.

CREATE TABLE iteration_pause_records (
    pause_id TEXT PRIMARY KEY,
    iteration_id TEXT NOT NULL,
    mode TEXT NOT NULL,
    actor TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    operation_id TEXT NOT NULL DEFAULT '',
    paused_at INTEGER NOT NULL,
    resumed_at INTEGER NOT NULL DEFAULT 0,
    resumed_by TEXT NOT NULL DEFAULT '',
    resume_operation_id TEXT NOT NULL DEFAULT '',
    active INTEGER NOT NULL DEFAULT 1,
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE INDEX idx_iteration_pause_records_iter_active
    ON iteration_pause_records (iteration_id, active, paused_at DESC);

CREATE TABLE iteration_pause_sessions (
    pause_id TEXT NOT NULL,
    iteration_id TEXT NOT NULL,
    topic_id TEXT NOT NULL,
    session_kind TEXT NOT NULL,
    task_id TEXT NOT NULL,
    attempt_no INTEGER NOT NULL DEFAULT 0,
    verification_no INTEGER NOT NULL DEFAULT 0,
    cwd TEXT NOT NULL DEFAULT '',
    worktree_rel_path TEXT NOT NULL DEFAULT '',
    pre_control_status TEXT NOT NULL DEFAULT '',
    pre_paused_by TEXT NOT NULL DEFAULT '',
    pause_action TEXT NOT NULL,
    pause_operation_id TEXT NOT NULL DEFAULT '',
    resume_action TEXT NOT NULL DEFAULT '',
    resume_operation_id TEXT NOT NULL DEFAULT '',
    continue_operation_id TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (pause_id, topic_id),
    FOREIGN KEY (pause_id) REFERENCES iteration_pause_records(pause_id) ON DELETE CASCADE
);

CREATE INDEX idx_iteration_pause_sessions_iter
    ON iteration_pause_sessions (iteration_id, pause_id);

CREATE TABLE iteration_confirmations (
    confirmation_id TEXT PRIMARY KEY,
    iteration_id TEXT NOT NULL,
    action TEXT NOT NULL,
    actor TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    card_id TEXT NOT NULL DEFAULT '',
    operation_id TEXT NOT NULL DEFAULT '',
    requested_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL DEFAULT 0,
    decided_at INTEGER NOT NULL DEFAULT 0,
    decided_by TEXT NOT NULL DEFAULT ''
);

CREATE INDEX idx_iteration_confirmations_iter
    ON iteration_confirmations (iteration_id, action, status);

CREATE INDEX idx_iteration_confirmations_card
    ON iteration_confirmations (card_id)
    WHERE card_id <> '';

CREATE TABLE iteration_tombstones (
    iteration_id TEXT PRIMARY KEY,
    final_action TEXT NOT NULL,
    actor TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    operation_id TEXT NOT NULL DEFAULT '',
    terminated_at INTEGER NOT NULL DEFAULT 0,
    deleted_at INTEGER NOT NULL DEFAULT 0,
    memory_purged INTEGER NOT NULL DEFAULT 0,
    effects_json TEXT NOT NULL DEFAULT '{}',
    updated_at INTEGER NOT NULL
);
