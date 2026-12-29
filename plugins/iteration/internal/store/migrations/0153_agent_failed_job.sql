-- 0153: failures are counted per agent, by jobs in a row. failed_job is the only job that has failed with the agent since it
-- last did one ("iteration/task", '*' when it was several), failed_at when that was counted last.
ALTER TABLE agent_health ADD COLUMN failed_job TEXT NOT NULL DEFAULT '';
ALTER TABLE agent_health ADD COLUMN failed_at INTEGER NOT NULL DEFAULT 0;
