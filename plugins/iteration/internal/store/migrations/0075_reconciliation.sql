-- I35: Event cursor persistence, stale-write rejection log, and reconciliation audit runs.

CREATE TABLE event_cursors (
    source          TEXT PRIMARY KEY,
    cursor          TEXT NOT NULL,
    last_event_id   TEXT NOT NULL DEFAULT '',
    gap_count       INTEGER NOT NULL DEFAULT 0,
    last_gap_reason TEXT NOT NULL DEFAULT '',
    updated_at      INTEGER NOT NULL
);

CREATE TABLE stale_write_rejections (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    iteration_id    TEXT NOT NULL DEFAULT '',
    task_id         TEXT NOT NULL DEFAULT '',
    kind            TEXT NOT NULL,
    source_ref      TEXT NOT NULL DEFAULT '',
    expected_ref    TEXT NOT NULL DEFAULT '',
    reason          TEXT NOT NULL,
    actor           TEXT NOT NULL DEFAULT '',
    payload_summary TEXT NOT NULL DEFAULT '',
    recorded_at     INTEGER NOT NULL
);

CREATE INDEX idx_stale_write_rejections_iter_task
    ON stale_write_rejections (iteration_id, task_id, recorded_at DESC);

CREATE TABLE reconcile_runs (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    trigger_kind TEXT NOT NULL,
    reason       TEXT NOT NULL DEFAULT '',
    stats_json   TEXT NOT NULL DEFAULT '{}',
    started_at   INTEGER NOT NULL,
    finished_at  INTEGER NOT NULL
);

CREATE INDEX idx_reconcile_runs_started
    ON reconcile_runs (started_at DESC);
