-- The gateway's own word for why a turn failed. Recovery classifies by it, and may be asked only after a restart.
ALTER TABLE attempt_sessions ADD COLUMN turn_failure_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE verification_runs ADD COLUMN turn_failure_reason TEXT NOT NULL DEFAULT '';

-- What is to follow a failed landing: 'rework', 'retry', or '' when only a person can help.
ALTER TABLE acceptance_records ADD COLUMN landing_next TEXT NOT NULL DEFAULT '';

-- A person's "accept", from the click until the landing it sets off is over: a restart in between must not lose it.
CREATE TABLE human_accepts (
    iteration_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    attempt_no INTEGER NOT NULL,
    manifest_hash TEXT NOT NULL DEFAULT '',
    actor TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    PRIMARY KEY (iteration_id, task_id),
    FOREIGN KEY (iteration_id, task_id) REFERENCES tasks(iteration_id, id) ON DELETE CASCADE
);
