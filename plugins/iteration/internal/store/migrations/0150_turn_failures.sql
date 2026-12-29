-- The gateway's own word for why a turn failed. Recovery classifies by it, and may be asked only after a restart.
ALTER TABLE attempt_sessions ADD COLUMN turn_failure_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE verification_runs ADD COLUMN turn_failure_reason TEXT NOT NULL DEFAULT '';
