CREATE TABLE task_handoff_bindings (
    iteration_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    attempt_no INTEGER NOT NULL,
    upstream_task_id TEXT NOT NULL,
    upstream_task_version INTEGER NOT NULL,
    upstream_attempt_no INTEGER NOT NULL,
    artifact_ref_id TEXT NOT NULL DEFAULT '',
    artifact_digest TEXT NOT NULL DEFAULT '',
    bound_at INTEGER NOT NULL,
    PRIMARY KEY (iteration_id, task_id, attempt_no, upstream_task_id, artifact_ref_id),
    FOREIGN KEY (iteration_id, task_id) REFERENCES tasks(iteration_id, id) ON DELETE CASCADE,
    FOREIGN KEY (iteration_id, upstream_task_id) REFERENCES tasks(iteration_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_task_handoff_bindings_upstream
    ON task_handoff_bindings (iteration_id, upstream_task_id);
