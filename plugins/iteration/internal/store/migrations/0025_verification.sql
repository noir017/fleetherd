-- I23 & I24: Verification policies, per-task overrides, and clean verification runs with versioned evidence.

CREATE TABLE verification_policies (
    iteration_id TEXT PRIMARY KEY,
    mode TEXT NOT NULL DEFAULT 'all',
    allow_manager_decide INTEGER NOT NULL DEFAULT 0,
    unified_requirements TEXT NOT NULL DEFAULT '',
    updated_by TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE TABLE task_verification_overrides (
    iteration_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    human_decision TEXT NOT NULL DEFAULT '',
    human_reason TEXT NOT NULL DEFAULT '',
    human_actor TEXT NOT NULL DEFAULT '',
    human_updated_at INTEGER NOT NULL DEFAULT 0,
    manager_decision TEXT NOT NULL DEFAULT '',
    manager_reason TEXT NOT NULL DEFAULT '',
    manager_actor TEXT NOT NULL DEFAULT '',
    manager_updated_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (iteration_id, task_id),
    FOREIGN KEY (iteration_id, task_id) REFERENCES tasks(iteration_id, id) ON DELETE CASCADE
);

CREATE TABLE verification_runs (
    iteration_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    verification_no INTEGER NOT NULL,
    attempt_no INTEGER NOT NULL DEFAULT 0,
    policy_mode TEXT NOT NULL,
    decision_source TEXT NOT NULL,
    decision_reason TEXT NOT NULL DEFAULT '',
    outcome TEXT NOT NULL,
    control_status TEXT NOT NULL DEFAULT 'active',
    outcome_reason TEXT NOT NULL DEFAULT '',
    topic_key TEXT NOT NULL DEFAULT '',
    topic_id TEXT NOT NULL DEFAULT '',
    agent_id TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    thinking TEXT NOT NULL DEFAULT '',
    host TEXT NOT NULL DEFAULT 'local',
    cwd TEXT NOT NULL DEFAULT '',
    grant_id TEXT NOT NULL DEFAULT '',
    scope_id TEXT NOT NULL DEFAULT '',
    purpose TEXT NOT NULL DEFAULT 'review',
    parent_topic_id TEXT NOT NULL DEFAULT '',
    open_operation_id TEXT NOT NULL DEFAULT '',
    agent_session_id TEXT NOT NULL DEFAULT '',
    last_turn_id TEXT NOT NULL DEFAULT '',
    reminder_count INTEGER NOT NULL DEFAULT 0,
    max_reminders INTEGER NOT NULL DEFAULT 2,
    last_reminded_turn_id TEXT NOT NULL DEFAULT '',
    prompt_truncated INTEGER NOT NULL DEFAULT 0,
    prompt_runes INTEGER NOT NULL DEFAULT 0,
    artifact_snapshot_json TEXT NOT NULL DEFAULT '[]',
    artifact_manifest_hash TEXT NOT NULL DEFAULT '',
    verdict_id TEXT NOT NULL DEFAULT '',
    verdict_summary TEXT NOT NULL DEFAULT '',
    evidence_json TEXT NOT NULL DEFAULT '[]',
    findings_json TEXT NOT NULL DEFAULT '[]',
    request_human_accept INTEGER NOT NULL DEFAULT 0,
    human_accept_reason TEXT NOT NULL DEFAULT '',
    verdict_turn INTEGER NOT NULL DEFAULT 0,
    verdict_at INTEGER NOT NULL DEFAULT 0,
    invalidated_at INTEGER NOT NULL DEFAULT 0,
    invalidated_reason TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    finished_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (iteration_id, task_id, verification_no),
    FOREIGN KEY (iteration_id, task_id) REFERENCES tasks(iteration_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX idx_verification_runs_topic_key
    ON verification_runs (topic_key)
    WHERE topic_key <> '';

CREATE UNIQUE INDEX idx_verification_runs_topic_id
    ON verification_runs (topic_id)
    WHERE topic_id <> '';

CREATE UNIQUE INDEX idx_verification_runs_open_op
    ON verification_runs (open_operation_id)
    WHERE open_operation_id <> '';

CREATE INDEX idx_verification_runs_active
    ON verification_runs (outcome, updated_at);

CREATE INDEX idx_verification_runs_task
    ON verification_runs (iteration_id, task_id, verification_no DESC);
