CREATE TABLE landing_configs (
    iteration_id TEXT PRIMARY KEY,
    host TEXT NOT NULL DEFAULT 'local',
    repo_root TEXT NOT NULL DEFAULT '',
    target_ref TEXT NOT NULL DEFAULT '',
    grant_id TEXT NOT NULL DEFAULT '',
    prepare_commands_json TEXT NOT NULL DEFAULT '[]',
    check_commands_json TEXT NOT NULL DEFAULT '[]',
    post_commands_json TEXT NOT NULL DEFAULT '[]',
    push_enabled INTEGER NOT NULL DEFAULT 0,
    push_remote TEXT NOT NULL DEFAULT 'origin',
    max_cas_retries INTEGER NOT NULL DEFAULT 3,
    reclaim_task_worktree INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE TABLE landing_runs (
    id TEXT PRIMARY KEY,
    iteration_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    attempt_no INTEGER NOT NULL,
    repo_key TEXT NOT NULL,
    host TEXT NOT NULL,
    repo_root TEXT NOT NULL,
    target_ref TEXT NOT NULL,
    grant_id TEXT NOT NULL DEFAULT '',
    task_branch TEXT NOT NULL DEFAULT '',
    task_head_commit TEXT NOT NULL DEFAULT '',
    record_version INTEGER NOT NULL DEFAULT 0,
    base_target_commit TEXT NOT NULL DEFAULT '',
    merged_commit TEXT NOT NULL DEFAULT '',
    landed_commit TEXT NOT NULL DEFAULT '',
    merge_worktree_rel TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL,
    cas_attempts INTEGER NOT NULL DEFAULT 0,
    conflict_files_json TEXT NOT NULL DEFAULT '[]',
    failed_command TEXT NOT NULL DEFAULT '',
    failure_output TEXT NOT NULL DEFAULT '',
    failure_reason TEXT NOT NULL DEFAULT '',
    post_results_json TEXT NOT NULL DEFAULT '[]',
    push_attempted INTEGER NOT NULL DEFAULT 0,
    push_succeeded INTEGER NOT NULL DEFAULT 0,
    push_error TEXT NOT NULL DEFAULT '',
    worktree_cleaned INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    finished_at INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (iteration_id, task_id) REFERENCES tasks(iteration_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_landing_runs_task
    ON landing_runs (iteration_id, task_id, attempt_no, created_at DESC);

CREATE INDEX idx_landing_runs_repo_state
    ON landing_runs (repo_key, state, created_at DESC);

CREATE INDEX idx_landing_runs_pending_cleanup
    ON landing_runs (state, worktree_cleaned);
