CREATE TABLE iteration_run_profiles (
    iteration_id TEXT PRIMARY KEY,
    preset_id TEXT NOT NULL DEFAULT '',
    sources_json TEXT NOT NULL DEFAULT '{}',
    stop_json TEXT NOT NULL DEFAULT '{}',
    runtime_state TEXT NOT NULL DEFAULT 'idle',
    wait_reason TEXT NOT NULL DEFAULT '',
    sleeping_since INTEGER NOT NULL DEFAULT 0,
    last_evaluated_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE TABLE iteration_completion_summaries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    iteration_id TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    stop_reason TEXT NOT NULL,
    stop_detail TEXT NOT NULL DEFAULT '',
    succeeded_count INTEGER NOT NULL DEFAULT 0,
    failed_count INTEGER NOT NULL DEFAULT 0,
    waiting_human_count INTEGER NOT NULL DEFAULT 0,
    skipped_or_cancelled_count INTEGER NOT NULL DEFAULT 0,
    total_tasks INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    manager_tokens INTEGER NOT NULL DEFAULT 0,
    worker_tokens INTEGER NOT NULL DEFAULT 0,
    reviewer_tokens INTEGER NOT NULL DEFAULT 0,
    unknown_turn_count INTEGER NOT NULL DEFAULT 0,
    on_new_task_after_stop TEXT NOT NULL DEFAULT 'reject',
    summary_text TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL DEFAULT '{}',
    completed_at INTEGER NOT NULL,
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE INDEX idx_iteration_completion_summaries_iter_active
    ON iteration_completion_summaries (iteration_id, active, completed_at DESC);
