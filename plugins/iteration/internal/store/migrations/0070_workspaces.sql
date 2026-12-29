-- I17 / I18: Unified workspace mode policies and per-attempt workspace allocations.

CREATE TABLE iteration_workspace_policies (
    iteration_id TEXT PRIMARY KEY,
    mode TEXT NOT NULL DEFAULT 'shared_dir',
    host TEXT NOT NULL DEFAULT 'local',
    base_root TEXT NOT NULL DEFAULT '',
    allow_parallel INTEGER NOT NULL DEFAULT 0,
    parallel_risk_acked INTEGER NOT NULL DEFAULT 0,
    conflict_risk_notice TEXT NOT NULL DEFAULT '',
    isolated_root_rel TEXT NOT NULL DEFAULT '.fleetherd-iter/tasks',
    preserved_root_rel TEXT NOT NULL DEFAULT '.fleetherd-iter/preserved',
    updated_by TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE TABLE task_workspaces (
    id TEXT PRIMARY KEY,
    iteration_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    attempt_no INTEGER NOT NULL,
    mode TEXT NOT NULL,
    host TEXT NOT NULL,
    base_root TEXT NOT NULL,
    work_dir_rel TEXT NOT NULL DEFAULT '',
    work_dir_abs TEXT NOT NULL,
    grant_id TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active',
    allow_parallel_snapshot INTEGER NOT NULL DEFAULT 0,
    in_place_notice TEXT NOT NULL DEFAULT '',
    baseline_snapshot_json TEXT NOT NULL DEFAULT '',
    baseline_captured_at INTEGER NOT NULL DEFAULT 0,
    baseline_truncated INTEGER NOT NULL DEFAULT 0,
    last_diff_json TEXT NOT NULL DEFAULT '',
    last_diff_at INTEGER NOT NULL DEFAULT 0,
    preserved_dir_rel TEXT NOT NULL DEFAULT '',
    preserved_artifacts_json TEXT NOT NULL DEFAULT '',
    preserved_at INTEGER NOT NULL DEFAULT 0,
    cleaned_at INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (iteration_id, task_id, attempt_no),
    FOREIGN KEY (iteration_id, task_id) REFERENCES tasks(iteration_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_task_workspaces_iteration_status
    ON task_workspaces (iteration_id, status, created_at ASC);

CREATE INDEX idx_task_workspaces_shared_active
    ON task_workspaces (mode, host, base_root, status);

CREATE INDEX idx_task_workspaces_abs
    ON task_workspaces (host, work_dir_abs);
