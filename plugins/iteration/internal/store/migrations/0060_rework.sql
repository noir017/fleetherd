-- I30: Bounded rework, manager intervention, human escalation, and worker session reuse.

-- Allow sequential rework attempts to reuse the same live worker topic while keeping at most one active attempt per topic.
DROP INDEX IF EXISTS idx_attempt_sessions_topic_id;
CREATE INDEX IF NOT EXISTS idx_attempt_sessions_topic_id_latest
    ON attempt_sessions (topic_id, attempt_no DESC)
    WHERE topic_id <> '';
CREATE UNIQUE INDEX IF NOT EXISTS idx_attempt_sessions_active_topic_id
    ON attempt_sessions (topic_id)
    WHERE topic_id <> '' AND state NOT IN ('succeeded', 'failed', 'stopped');

CREATE TABLE rework_policies (
    iteration_id TEXT PRIMARY KEY,
    max_reworks INTEGER NOT NULL DEFAULT 3,
    max_manager_interventions INTEGER NOT NULL DEFAULT 1,
    updated_by TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE TABLE task_rework_states (
    iteration_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    rework_count INTEGER NOT NULL DEFAULT 0,
    manager_interventions INTEGER NOT NULL DEFAULT 0,
    max_reworks_override INTEGER,
    max_manager_override INTEGER,
    state TEXT NOT NULL DEFAULT 'idle',
    last_trigger_source TEXT NOT NULL DEFAULT '',
    last_reason TEXT NOT NULL DEFAULT '',
    last_findings_json TEXT NOT NULL DEFAULT '[]',
    last_evidence_json TEXT NOT NULL DEFAULT '[]',
    last_manifest_hash TEXT NOT NULL DEFAULT '',
    last_reused_session INTEGER NOT NULL DEFAULT 0,
    last_worker_topic_id TEXT NOT NULL DEFAULT '',
    assigned_agent_id TEXT NOT NULL DEFAULT '',
    assigned_model TEXT NOT NULL DEFAULT '',
    assigned_thinking TEXT NOT NULL DEFAULT '',
    revised_approach TEXT NOT NULL DEFAULT '',
    block_report_json TEXT NOT NULL DEFAULT '',
    version INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (iteration_id, task_id),
    FOREIGN KEY (iteration_id, task_id) REFERENCES tasks(iteration_id, id) ON DELETE CASCADE
);

CREATE TABLE rework_triggers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    iteration_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    trigger_key TEXT NOT NULL,
    source TEXT NOT NULL,
    counted INTEGER NOT NULL DEFAULT 1,
    action_taken TEXT NOT NULL,
    attempt_no INTEGER NOT NULL DEFAULT 0,
    intervention_no INTEGER NOT NULL DEFAULT 0,
    reason TEXT NOT NULL DEFAULT '',
    findings_json TEXT NOT NULL DEFAULT '[]',
    evidence_json TEXT NOT NULL DEFAULT '[]',
    manifest_hash TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    UNIQUE (iteration_id, task_id, trigger_key),
    FOREIGN KEY (iteration_id, task_id) REFERENCES tasks(iteration_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_rework_triggers_task
    ON rework_triggers (iteration_id, task_id, id ASC);

CREATE TABLE rework_interventions (
    iteration_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    intervention_no INTEGER NOT NULL,
    trigger_key TEXT NOT NULL DEFAULT '',
    operation_id TEXT NOT NULL UNIQUE,
    planner_session_id TEXT NOT NULL DEFAULT '',
    planner_lease_token TEXT NOT NULL DEFAULT '',
    topic_key TEXT NOT NULL DEFAULT '',
    topic_id TEXT NOT NULL DEFAULT '',
    agent_id TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    thinking TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL DEFAULT 'opening',
    decision_action TEXT NOT NULL DEFAULT '',
    decision_id TEXT NOT NULL DEFAULT '',
    decision_json TEXT NOT NULL DEFAULT '{}',
    summary TEXT NOT NULL DEFAULT '',
    reminder_count INTEGER NOT NULL DEFAULT 0,
    max_reminders INTEGER NOT NULL DEFAULT 2,
    last_reminded_turn_id TEXT NOT NULL DEFAULT '',
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    finished_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (iteration_id, task_id, intervention_no),
    FOREIGN KEY (iteration_id, task_id) REFERENCES tasks(iteration_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX idx_rework_interventions_topic_id
    ON rework_interventions (topic_id)
    WHERE topic_id <> '';

CREATE INDEX idx_rework_interventions_active
    ON rework_interventions (state, updated_at);
