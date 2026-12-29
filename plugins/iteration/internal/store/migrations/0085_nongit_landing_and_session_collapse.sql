-- I27: Non-Git acceptance landing audit records and completed work-session auto-collapse policy/state.

CREATE TABLE nongit_landing_configs (
    iteration_id TEXT PRIMARY KEY,
    auto_cleanup_isolated INTEGER NOT NULL DEFAULT 1,
    verify_artifacts_at_accept INTEGER NOT NULL DEFAULT 1,
    updated_by TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE TABLE nongit_landing_runs (
    id TEXT PRIMARY KEY,
    iteration_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    attempt_no INTEGER NOT NULL,
    workspace_mode TEXT NOT NULL,
    status TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    detail TEXT NOT NULL DEFAULT '',
    actor TEXT NOT NULL DEFAULT '',
    preserved_dir_rel TEXT NOT NULL DEFAULT '',
    preserved_count INTEGER NOT NULL DEFAULT 0,
    cleaned_isolated INTEGER NOT NULL DEFAULT 0,
    diff_summary_json TEXT NOT NULL DEFAULT '',
    artifact_manifest_hash TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (iteration_id, task_id) REFERENCES tasks(iteration_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_nongit_landing_runs_task
    ON nongit_landing_runs (iteration_id, task_id, attempt_no, created_at DESC);

CREATE TABLE session_collapse_policies (
    iteration_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 1,
    delay_seconds INTEGER NOT NULL DEFAULT 300,
    updated_by TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE TABLE session_collapse_states (
    iteration_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    attempt_no INTEGER NOT NULL,
    topic_id TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    exempt_reason TEXT NOT NULL DEFAULT '',
    completed_at INTEGER NOT NULL DEFAULT 0,
    collapse_after_at INTEGER NOT NULL DEFAULT 0,
    collapsed_at INTEGER NOT NULL DEFAULT 0,
    gateway_closed INTEGER NOT NULL DEFAULT 0,
    sidebar_collapse_pending_gateway_api INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (iteration_id, task_id, attempt_no),
    FOREIGN KEY (iteration_id, task_id) REFERENCES tasks(iteration_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_session_collapse_due
    ON session_collapse_states (status, collapse_after_at ASC);
