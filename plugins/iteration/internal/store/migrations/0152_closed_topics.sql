-- When the agent process of a session that is over was last ended. Whoever hears of the end of its last turn does that at
-- once; one whose news was lost, the plugin being away, is found by looking here.
CREATE TABLE closed_topics (
    topic_id TEXT PRIMARY KEY,
    closed_at INTEGER NOT NULL
);
