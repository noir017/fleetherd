CREATE TABLE landing_fallback_holds (
    iteration_id TEXT PRIMARY KEY,
    host TEXT NOT NULL DEFAULT 'local',
    repo_root TEXT NOT NULL,
    target_ref TEXT NOT NULL,
    fallback_branch TEXT NOT NULL,
    fallback_commit TEXT NOT NULL DEFAULT '',
    blocking_dir TEXT NOT NULL,
    blocking_reason TEXT NOT NULL,
    blocking_files_json TEXT NOT NULL DEFAULT '[]',
    detail TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active',
    last_task_id TEXT NOT NULL DEFAULT '',
    last_attempt_no INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    resolved_at INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE INDEX idx_landing_fallback_holds_status
    ON landing_fallback_holds (status, updated_at DESC);

CREATE TABLE landing_checkout_attempts (
    run_id TEXT PRIMARY KEY,
    iteration_id TEXT NOT NULL,
    checkout_dir TEXT NOT NULL DEFAULT '',
    target_ref TEXT NOT NULL,
    base_commit TEXT NOT NULL DEFAULT '',
    merged_commit TEXT NOT NULL DEFAULT '',
    fallback_branch TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (run_id) REFERENCES landing_runs(id) ON DELETE CASCADE
);
