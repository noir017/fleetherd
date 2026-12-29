-- I28/I29: Failure classification, bounded backoff, unknown-outcome reconciliation,
-- agent availability/cooldown tracking, and priority candidate failover.

CREATE TABLE agent_health (
    agent_id TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'available',
    reason TEXT NOT NULL DEFAULT '',
    failure_category TEXT NOT NULL DEFAULT '',
    last_error TEXT NOT NULL DEFAULT '',
    cooldown_until INTEGER NOT NULL DEFAULT 0,
    next_check_at INTEGER NOT NULL DEFAULT 0,
    check_count INTEGER NOT NULL DEFAULT 0,
    probe_in_flight_task_id TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL
);

CREATE INDEX idx_agent_health_status_check
    ON agent_health (status, next_check_at);

CREATE TABLE task_recovery_states (
    iteration_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'normal',
    last_attempt_no INTEGER NOT NULL DEFAULT 0,
    last_agent_id TEXT NOT NULL DEFAULT '',
    failure_class TEXT NOT NULL DEFAULT '',
    failure_reason TEXT NOT NULL DEFAULT '',
    last_error TEXT NOT NULL DEFAULT '',
    external_effect_risk INTEGER NOT NULL DEFAULT 0,
    operation_id TEXT NOT NULL DEFAULT '',
    retry_count INTEGER NOT NULL DEFAULT 0,
    max_retries INTEGER NOT NULL DEFAULT 3,
    next_retry_at INTEGER NOT NULL DEFAULT 0,
    handoff_count INTEGER NOT NULL DEFAULT 0,
    preserved_cwd TEXT NOT NULL DEFAULT '',
    preserved_worktree_rel TEXT NOT NULL DEFAULT '',
    preserved_topic_id TEXT NOT NULL DEFAULT '',
    preserved_summary TEXT NOT NULL DEFAULT '',
    preserved_artifacts_json TEXT NOT NULL DEFAULT '[]',
    site_snapshot_json TEXT NOT NULL DEFAULT '{}',
    resume_token TEXT NOT NULL DEFAULT '',
    version INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (iteration_id, task_id),
    FOREIGN KEY (iteration_id, task_id)
        REFERENCES tasks(iteration_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_task_recovery_state_due
    ON task_recovery_states (iteration_id, state, next_retry_at);

CREATE TABLE recovery_audit_log (
    id TEXT PRIMARY KEY,
    iteration_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    attempt_no INTEGER NOT NULL DEFAULT 0,
    action TEXT NOT NULL,
    from_agent_id TEXT NOT NULL DEFAULT '',
    to_agent_id TEXT NOT NULL DEFAULT '',
    detail_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE INDEX idx_recovery_audit_task
    ON recovery_audit_log (iteration_id, task_id, created_at);
