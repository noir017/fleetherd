-- A new authorization is in force and the ones before it are still to be taken back. With from_dir the work moved to
-- another directory: what was begun before moved_at and is not accepted is done again there first.
CREATE TABLE grant_handovers (
    iteration_id TEXT PRIMARY KEY,
    from_host TEXT NOT NULL DEFAULT '',
    from_dir TEXT NOT NULL DEFAULT '',
    moved_at INTEGER NOT NULL DEFAULT 0,
    seq INTEGER NOT NULL DEFAULT 1,
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

-- Until now they were left in force.
INSERT INTO grant_handovers (iteration_id)
    SELECT c.iteration_id FROM iteration_dispatch_configs c JOIN iterations i ON i.id = c.iteration_id
    WHERE c.grant_id <> '' AND i.status <> 'terminated';

-- The attempts that do not count, because the work moved to another directory while they were under way.
CREATE TABLE void_attempts (
    iteration_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    attempt_no INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (iteration_id, task_id, attempt_no),
    FOREIGN KEY (iteration_id, task_id) REFERENCES tasks(iteration_id, id) ON DELETE CASCADE
);
