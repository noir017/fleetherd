CREATE TABLE git_scope_policies (
    iteration_id TEXT NOT NULL,
    task_id TEXT NOT NULL DEFAULT '',
    target_ref TEXT NOT NULL DEFAULT '',
    allowed_paths_json TEXT NOT NULL DEFAULT '[]',
    denied_paths_json TEXT NOT NULL DEFAULT '[]',
    require_commits INTEGER NOT NULL DEFAULT 0,
    forbid_baseline_drift INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (iteration_id, task_id),
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE TABLE task_git_records (
    id TEXT PRIMARY KEY,
    iteration_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    attempt_no INTEGER NOT NULL,
    worktree_id TEXT NOT NULL DEFAULT '',
    host TEXT NOT NULL,
    repo_root TEXT NOT NULL,
    worktree_rel TEXT NOT NULL DEFAULT '',
    branch TEXT NOT NULL DEFAULT '',
    observed_branch TEXT NOT NULL DEFAULT '',
    base_ref TEXT NOT NULL DEFAULT '',
    base_commit TEXT NOT NULL,
    target_ref TEXT NOT NULL DEFAULT '',
    target_ref_commit TEXT NOT NULL DEFAULT '',
    merge_base_commit TEXT NOT NULL DEFAULT '',
    head_commit TEXT NOT NULL,
    baseline_intact INTEGER NOT NULL DEFAULT 1,
    baseline_drifted INTEGER NOT NULL DEFAULT 0,
    commits_json TEXT NOT NULL DEFAULT '[]',
    committed_files_json TEXT NOT NULL DEFAULT '[]',
    uncommitted_files_json TEXT NOT NULL DEFAULT '[]',
    changed_files_json TEXT NOT NULL DEFAULT '[]',
    out_of_scope_files_json TEXT NOT NULL DEFAULT '[]',
    scope_allowed_json TEXT NOT NULL DEFAULT '[]',
    scope_denied_json TEXT NOT NULL DEFAULT '[]',
    reported_commits_json TEXT NOT NULL DEFAULT '[]',
    reported_mismatch INTEGER NOT NULL DEFAULT 0,
    direct_accept_allowed INTEGER NOT NULL DEFAULT 0,
    preserve_worktree INTEGER NOT NULL DEFAULT 1,
    violations_json TEXT NOT NULL DEFAULT '[]',
    record_version INTEGER NOT NULL DEFAULT 1,
    recorded_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (iteration_id, task_id, attempt_no),
    FOREIGN KEY (iteration_id, task_id) REFERENCES tasks(iteration_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_task_git_records_iteration_task
    ON task_git_records (iteration_id, task_id, attempt_no DESC);

CREATE INDEX idx_task_git_records_repo_branch
    ON task_git_records (host, repo_root, target_ref, recorded_at DESC);
