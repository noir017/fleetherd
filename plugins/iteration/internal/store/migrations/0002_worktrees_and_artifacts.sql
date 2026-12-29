CREATE TABLE task_worktrees (
    id TEXT PRIMARY KEY,
    iteration_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    attempt_no INTEGER NOT NULL,
    host TEXT NOT NULL,
    repo_root TEXT NOT NULL,
    worktree_rel TEXT NOT NULL,
    worktree_abs TEXT NOT NULL,
    branch TEXT NOT NULL,
    base_ref TEXT NOT NULL,
    base_commit TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    reclaimed_at INTEGER NOT NULL DEFAULT 0,
    UNIQUE (iteration_id, task_id, attempt_no),
    UNIQUE (host, repo_root, worktree_rel),
    FOREIGN KEY (iteration_id, task_id) REFERENCES tasks(iteration_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_task_worktrees_iteration_status
    ON task_worktrees (iteration_id, status, created_at ASC);

CREATE TABLE task_artifacts (
    ref_id TEXT PRIMARY KEY,
    iteration_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    attempt_no INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    host TEXT NOT NULL DEFAULT '',
    workspace_root TEXT NOT NULL DEFAULT '',
    rel_path TEXT NOT NULL DEFAULT '',
    commit_sha TEXT NOT NULL DEFAULT '',
    link_url TEXT NOT NULL DEFAULT '',
    digest TEXT NOT NULL DEFAULT '',
    size_bytes INTEGER NOT NULL DEFAULT 0,
    mtime_ms INTEGER NOT NULL DEFAULT 0,
    file_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'verified',
    last_check_note TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    verified_at INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (iteration_id, task_id) REFERENCES tasks(iteration_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_task_artifacts_task
    ON task_artifacts (iteration_id, task_id, attempt_no, created_at ASC);
