CREATE TABLE IF NOT EXISTS memory_notes (
	space           TEXT NOT NULL,
	note_key        TEXT NOT NULL,
	title           TEXT NOT NULL DEFAULT '',
	category        TEXT NOT NULL DEFAULT '',
	tags_json       TEXT NOT NULL DEFAULT '[]',
	content         TEXT NOT NULL,
	pinned          INTEGER NOT NULL DEFAULT 0,
	priority        INTEGER NOT NULL DEFAULT 0,
	archived        INTEGER NOT NULL DEFAULT 0,
	version         INTEGER NOT NULL DEFAULT 1,
	created_by      TEXT NOT NULL CHECK (created_by IN ('human', 'agent')),
	created_by_id   TEXT NOT NULL DEFAULT '',
	updated_by      TEXT NOT NULL CHECK (updated_by IN ('human', 'agent')),
	updated_by_id   TEXT NOT NULL DEFAULT '',
	human_protected INTEGER NOT NULL DEFAULT 0,
	source_kind     TEXT NOT NULL,
	source_ref      TEXT NOT NULL DEFAULT '',
	source_note     TEXT NOT NULL DEFAULT '',
	created_at      INTEGER NOT NULL,
	updated_at      INTEGER NOT NULL,
	archived_at     INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (space, note_key)
);

CREATE INDEX IF NOT EXISTS idx_memory_notes_space_order
	ON memory_notes (space, archived, pinned DESC, human_protected DESC, priority DESC, updated_at DESC, note_key ASC);

CREATE INDEX IF NOT EXISTS idx_memory_notes_space_category
	ON memory_notes (space, category, archived);

CREATE TABLE IF NOT EXISTS memory_revisions (
	id          INTEGER PRIMARY KEY AUTOINCREMENT,
	space       TEXT NOT NULL,
	note_key    TEXT NOT NULL,
	version     INTEGER NOT NULL,
	op          TEXT NOT NULL,
	title       TEXT NOT NULL DEFAULT '',
	category    TEXT NOT NULL DEFAULT '',
	tags_json   TEXT NOT NULL DEFAULT '[]',
	content     TEXT NOT NULL,
	pinned      INTEGER NOT NULL DEFAULT 0,
	priority    INTEGER NOT NULL DEFAULT 0,
	archived    INTEGER NOT NULL DEFAULT 0,
	author      TEXT NOT NULL CHECK (author IN ('human', 'agent')),
	author_id   TEXT NOT NULL DEFAULT '',
	source_kind TEXT NOT NULL,
	source_ref  TEXT NOT NULL DEFAULT '',
	source_note TEXT NOT NULL DEFAULT '',
	created_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memory_revisions_lookup
	ON memory_revisions (space, note_key, id DESC);

CREATE TABLE IF NOT EXISTS memory_idempotency (
	space        TEXT NOT NULL,
	idem_key     TEXT NOT NULL,
	op           TEXT NOT NULL,
	request_hash TEXT NOT NULL,
	result_json  TEXT NOT NULL,
	created_at   INTEGER NOT NULL,
	PRIMARY KEY (space, idem_key)
);
