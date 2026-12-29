-- 0160_task_human_hints.sql: one-shot human guidance attached when reopening a task.
CREATE TABLE IF NOT EXISTS task_human_hints (
    iteration_id TEXT NOT NULL,
    task_id      TEXT NOT NULL,
    hint         TEXT NOT NULL,
    updated_at   INTEGER NOT NULL,
    PRIMARY KEY (iteration_id, task_id),
    FOREIGN KEY (iteration_id, task_id) REFERENCES tasks(iteration_id, id) ON DELETE CASCADE
);
