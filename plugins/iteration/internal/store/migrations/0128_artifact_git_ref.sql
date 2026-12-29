-- Package F4c: persist git commit + object ID for landed code-task artifacts
-- without mutating commit_sha (which is part of ComputeManifestHash).
ALTER TABLE task_artifacts ADD COLUMN landed_commit TEXT NOT NULL DEFAULT '';
ALTER TABLE task_artifacts ADD COLUMN landed_object_id TEXT NOT NULL DEFAULT '';

CREATE INDEX idx_task_artifacts_landed_backfill
    ON task_artifacts (iteration_id, task_id, landed_commit);
