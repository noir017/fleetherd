CREATE TABLE acceptance_policies (
    iteration_id TEXT PRIMARY KEY,
    mode TEXT NOT NULL DEFAULT 'on_demand',
    require_human_paths_json TEXT NOT NULL DEFAULT '[]',
    auto_accept_paths_json TEXT NOT NULL DEFAULT '[]',
    require_human_kinds_json TEXT NOT NULL DEFAULT '[]',
    natural_language_rule TEXT NOT NULL DEFAULT '',
    updated_by TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE TABLE task_acceptance_overrides (
    iteration_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    human_decision TEXT NOT NULL DEFAULT '',
    human_reason TEXT NOT NULL DEFAULT '',
    human_updated_by TEXT NOT NULL DEFAULT '',
    human_updated_at INTEGER NOT NULL DEFAULT 0,
    agent_escalated INTEGER NOT NULL DEFAULT 0,
    agent_escalation_role TEXT NOT NULL DEFAULT '',
    agent_escalation_reason TEXT NOT NULL DEFAULT '',
    agent_escalated_by TEXT NOT NULL DEFAULT '',
    agent_escalated_at INTEGER NOT NULL DEFAULT 0,
    agent_escalation_manifest_hash TEXT NOT NULL DEFAULT '',
    nl_rule_judgment TEXT NOT NULL DEFAULT '',
    nl_rule_reason TEXT NOT NULL DEFAULT '',
    nl_rule_judged_by TEXT NOT NULL DEFAULT '',
    nl_rule_judged_at INTEGER NOT NULL DEFAULT 0,
    nl_rule_manifest_hash TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (iteration_id, task_id),
    FOREIGN KEY (iteration_id, task_id) REFERENCES tasks(iteration_id, id) ON DELETE CASCADE
);

CREATE TABLE acceptance_records (
    iteration_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    acceptance_no INTEGER NOT NULL,
    attempt_no INTEGER NOT NULL DEFAULT 0,
    verification_no INTEGER NOT NULL DEFAULT 0,
    verification_outcome TEXT NOT NULL DEFAULT '',
    policy_mode TEXT NOT NULL,
    status TEXT NOT NULL,
    decision_source TEXT NOT NULL DEFAULT '',
    decided_by TEXT NOT NULL DEFAULT '',
    decided_at INTEGER NOT NULL DEFAULT 0,
    reason TEXT NOT NULL DEFAULT '',
    triggers_json TEXT NOT NULL DEFAULT '[]',
    artifact_manifest_hash TEXT NOT NULL DEFAULT '',
    artifact_snapshot_json TEXT NOT NULL DEFAULT '[]',
    changed_files_json TEXT NOT NULL DEFAULT '[]',
    landing_status TEXT NOT NULL DEFAULT '',
    landing_detail TEXT NOT NULL DEFAULT '',
    invalidated_reason TEXT NOT NULL DEFAULT '',
    invalidated_by TEXT NOT NULL DEFAULT '',
    invalidated_at INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (iteration_id, task_id, acceptance_no),
    FOREIGN KEY (iteration_id, task_id) REFERENCES tasks(iteration_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_acceptance_records_iter_status
    ON acceptance_records (iteration_id, status, updated_at DESC);

CREATE INDEX idx_acceptance_records_task_latest
    ON acceptance_records (iteration_id, task_id, acceptance_no DESC);
