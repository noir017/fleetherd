-- A fast-forward of a directory the person works in, from before it is tried until it is through or taken back: git may
-- give up on one after it has changed the files.
CREATE TABLE landing_checkout_undos (
    repo_key TEXT NOT NULL,
    merged_commit TEXT NOT NULL,
    iteration_id TEXT NOT NULL,
    host TEXT NOT NULL,
    repo_root TEXT NOT NULL,
    checkout_dir TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (repo_key, merged_commit),
    FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON DELETE CASCADE
);

CREATE INDEX idx_landing_checkout_undos_iteration ON landing_checkout_undos (iteration_id);
