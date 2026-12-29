-- Which part of a job failed (work, review, land), so that only that part is done again, and who has had a go at it.
ALTER TABLE task_recovery_states ADD COLUMN stage TEXT NOT NULL DEFAULT 'work';
ALTER TABLE task_recovery_states ADD COLUMN tried_agents_json TEXT NOT NULL DEFAULT '[]';
