-- 0154: what an agent left in a directory that was not its own, until the person has seen it.
CREATE TABLE stray_files (
    topic_key TEXT PRIMARY KEY,
    iteration_id TEXT NOT NULL REFERENCES iterations(id) ON DELETE CASCADE,
    title TEXT NOT NULL DEFAULT '',
    host TEXT NOT NULL DEFAULT '',
    dir TEXT NOT NULL,
    files_json TEXT NOT NULL DEFAULT '[]',
    found_at INTEGER NOT NULL,
    seen_at INTEGER NOT NULL DEFAULT 0
);
