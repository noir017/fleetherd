CREATE TABLE schedule_rules (
    iteration_id TEXT NOT NULL,
    id TEXT NOT NULL,
    trigger_key TEXT NOT NULL UNIQUE,
    trigger_id TEXT NOT NULL DEFAULT '',
    mode TEXT NOT NULL DEFAULT 'enqueue_task',
    cron TEXT NOT NULL DEFAULT '',
    at TEXT NOT NULL DEFAULT '',
    tz TEXT NOT NULL DEFAULT '',
    grace_ms INTEGER NOT NULL DEFAULT 3600000,
    overlap_policy TEXT NOT NULL DEFAULT 'skip',
    task_title TEXT NOT NULL DEFAULT '',
    task_description TEXT NOT NULL DEFAULT '',
    task_acceptance_criteria TEXT NOT NULL DEFAULT '',
    task_kind TEXT NOT NULL DEFAULT 'complete',
    task_priority INTEGER NOT NULL DEFAULT 0,
    include_payload_as_data INTEGER NOT NULL DEFAULT 1,
    enabled INTEGER NOT NULL DEFAULT 1,
    last_planned_at TEXT NOT NULL DEFAULT '',
    last_fired_at TEXT NOT NULL DEFAULT '',
    last_task_id TEXT NOT NULL DEFAULT '',
    last_outcome TEXT NOT NULL DEFAULT '',
    coalesced_count INTEGER NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (iteration_id, id),
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE INDEX idx_schedule_rules_iteration
    ON schedule_rules (iteration_id, enabled);

CREATE TABLE schedule_occurrences (
    iteration_id TEXT NOT NULL,
    rule_id TEXT NOT NULL,
    slot_key TEXT NOT NULL,
    trigger_id TEXT NOT NULL DEFAULT '',
    planned_at TEXT NOT NULL DEFAULT '',
    fired_at TEXT NOT NULL DEFAULT '',
    late_ms INTEGER NOT NULL DEFAULT 0,
    outcome TEXT NOT NULL,
    task_id TEXT NOT NULL DEFAULT '',
    plan_version_no INTEGER NOT NULL DEFAULT 0,
    requires_human INTEGER NOT NULL DEFAULT 0,
    untrusted_data_isolated INTEGER NOT NULL DEFAULT 0,
    detail TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    PRIMARY KEY (iteration_id, rule_id, slot_key),
    FOREIGN KEY (iteration_id, rule_id) REFERENCES schedule_rules(iteration_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_schedule_occurrences_rule_created
    ON schedule_occurrences (iteration_id, rule_id, created_at DESC);

CREATE TABLE external_submitters (
    iteration_id TEXT NOT NULL,
    caller_kind TEXT NOT NULL,
    caller_id TEXT NOT NULL,
    scope_label TEXT NOT NULL DEFAULT '',
    allowed_kinds_json TEXT NOT NULL DEFAULT '["complete","requirement"]',
    max_priority INTEGER NOT NULL DEFAULT 0,
    max_priority_set INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active',
    granted_by TEXT NOT NULL,
    revoked_by TEXT NOT NULL DEFAULT '',
    revoked_at INTEGER NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (iteration_id, caller_kind, caller_id),
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE INDEX idx_external_submitters_iteration_status
    ON external_submitters (iteration_id, status);

CREATE TABLE external_deliveries (
    iteration_id TEXT NOT NULL,
    caller_kind TEXT NOT NULL,
    caller_id TEXT NOT NULL,
    dedup_key TEXT NOT NULL,
    originator TEXT NOT NULL,
    scope_label TEXT NOT NULL DEFAULT '',
    provenance_json TEXT NOT NULL DEFAULT '{}',
    task_id TEXT NOT NULL,
    plan_version_no INTEGER NOT NULL DEFAULT 0,
    requires_human INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (iteration_id, caller_kind, caller_id, dedup_key),
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE INDEX idx_external_deliveries_iteration_created
    ON external_deliveries (iteration_id, created_at DESC);
