-- I10: Scheduler dispatch configuration and atomic concurrency claims.

CREATE TABLE iteration_dispatch_configs (
    iteration_id TEXT PRIMARY KEY,
    host TEXT NOT NULL DEFAULT 'local',
    cwd TEXT NOT NULL DEFAULT '',
    repo_root TEXT NOT NULL DEFAULT '',
    base_ref TEXT NOT NULL DEFAULT '',
    use_worktree INTEGER NOT NULL DEFAULT 0,
    grant_id TEXT NOT NULL DEFAULT '',
    scope_id TEXT NOT NULL DEFAULT '',
    purpose TEXT NOT NULL DEFAULT 'work',
    parent_topic_id TEXT NOT NULL DEFAULT '',
    platform TEXT NOT NULL DEFAULT '',
    channel TEXT NOT NULL DEFAULT '',
    approved_agents_json TEXT NOT NULL DEFAULT '',
    max_reminders INTEGER NOT NULL DEFAULT -1,
    max_prompt_runes INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE TABLE dispatch_claims (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    iteration_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    claim_no INTEGER NOT NULL,
    operation_id TEXT NOT NULL UNIQUE,
    agent_id TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    thinking TEXT NOT NULL DEFAULT '',
    planner_session_id TEXT NOT NULL DEFAULT '',
    planner_lease_token TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL DEFAULT 'claimed',
    attempt_no INTEGER NOT NULL DEFAULT 0,
    topic_id TEXT NOT NULL DEFAULT '',
    release_reason TEXT NOT NULL DEFAULT '',
    error_message TEXT NOT NULL DEFAULT '',
    claimed_at INTEGER NOT NULL,
    dispatched_at INTEGER NOT NULL DEFAULT 0,
    finished_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    UNIQUE (iteration_id, task_id, claim_no),
    FOREIGN KEY (iteration_id, task_id) REFERENCES tasks(iteration_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX idx_dispatch_claims_active_task
    ON dispatch_claims (iteration_id, task_id)
    WHERE state IN ('claimed', 'dispatched');

CREATE INDEX idx_dispatch_claims_iteration_state
    ON dispatch_claims (iteration_id, state, claimed_at ASC);
