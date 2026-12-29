-- What a work, review or manager session was opened with, the brief included, kept from before topics.open is called:
-- an opening that was cut short is finished from here, and a session whose turn was cut off gets its brief again.
CREATE TABLE session_openings (
    topic_key TEXT PRIMARY KEY,
    iteration_id TEXT NOT NULL,
    params_json TEXT NOT NULL,
    opens INTEGER NOT NULL DEFAULT 1,
    briefs INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE INDEX idx_session_openings_iteration ON session_openings (iteration_id);
