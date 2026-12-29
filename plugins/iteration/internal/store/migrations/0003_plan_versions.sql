CREATE TABLE iteration_plan_settings (
    iteration_id TEXT PRIMARY KEY,
    review_policy TEXT NOT NULL DEFAULT 'first_review',
    active_version_no INTEGER NOT NULL DEFAULT 0,
    first_approved_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE TABLE plan_versions (
    iteration_id TEXT NOT NULL,
    version_no INTEGER NOT NULL,
    parent_version_no INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    review_policy TEXT NOT NULL,
    plan_fingerprint TEXT NOT NULL,
    direction TEXT NOT NULL DEFAULT '',
    snapshot_json TEXT NOT NULL,
    diff_json TEXT NOT NULL DEFAULT '{}',
    requires_human INTEGER NOT NULL DEFAULT 0,
    human_reasons_json TEXT NOT NULL DEFAULT '[]',
    created_by TEXT NOT NULL DEFAULT '',
    decided_by TEXT NOT NULL DEFAULT '',
    decision_note TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    decided_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (iteration_id, version_no),
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE INDEX idx_plan_versions_iteration_status
    ON plan_versions (iteration_id, status, version_no DESC);
