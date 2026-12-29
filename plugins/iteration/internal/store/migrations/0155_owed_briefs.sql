-- A session that a person paused or took over lost its turn to that, not to a failure: from then until it has heard its
-- brief again it is owed it. Those briefs are not counted among the ones a session gets after being cut off.
ALTER TABLE session_openings ADD COLUMN owed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE session_openings ADD COLUMN excused INTEGER NOT NULL DEFAULT 0;
