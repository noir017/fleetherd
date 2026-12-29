CREATE TABLE collab_grants (
    iteration_id TEXT NOT NULL,
    caller_plugin_id TEXT NOT NULL,
    level TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    updated_by TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (iteration_id, caller_plugin_id),
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE INDEX idx_collab_grants_iteration
    ON collab_grants (iteration_id, caller_plugin_id);

CREATE TABLE collab_suggestions (
    id TEXT PRIMARY KEY,
    iteration_id TEXT NOT NULL,
    task_id TEXT NOT NULL DEFAULT '',
    caller_plugin_id TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'general',
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    operation_id TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE INDEX idx_collab_suggestions_iteration
    ON collab_suggestions (iteration_id, created_at DESC, id DESC);

CREATE TABLE collab_operations (
    iteration_id TEXT NOT NULL,
    caller_plugin_id TEXT NOT NULL,
    action TEXT NOT NULL,
    dedup_key TEXT NOT NULL,
    response_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (iteration_id, caller_plugin_id, action, dedup_key)
);

CREATE TABLE collab_event_state (
    iteration_id TEXT PRIMARY KEY,
    last_status TEXT NOT NULL DEFAULT '',
    last_status_fingerprint TEXT NOT NULL DEFAULT '',
    last_status_emitted_at INTEGER NOT NULL DEFAULT 0,
    last_decision_fingerprint TEXT NOT NULL DEFAULT '',
    last_decision_emitted_at INTEGER NOT NULL DEFAULT 0,
    completed_emitted_at INTEGER NOT NULL DEFAULT 0,
    last_progress_at INTEGER NOT NULL DEFAULT 0,
    last_progress_seq INTEGER NOT NULL DEFAULT 0,
    last_stalled_emitted_at INTEGER NOT NULL DEFAULT 0,
    last_stalled_for_progress_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE TABLE collab_task_assignments (
    iteration_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    preferred_agent_id TEXT NOT NULL,
    assigned_by TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (iteration_id, task_id),
    FOREIGN KEY (iteration_id, task_id) REFERENCES tasks(iteration_id, id) ON DELETE CASCADE
);
