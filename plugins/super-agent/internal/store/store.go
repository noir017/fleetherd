package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

const schemaSQL = `
CREATE TABLE IF NOT EXISTS work_records (
	id TEXT PRIMARY KEY,
	title TEXT NOT NULL,
	status TEXT NOT NULL,
	summary TEXT NOT NULL DEFAULT '',
	topic_id TEXT NOT NULL DEFAULT '',
	role TEXT NOT NULL DEFAULT 'work',
	meta_json TEXT NOT NULL DEFAULT '{}',
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_work_records_status_updated
	ON work_records (status, updated_at DESC);

CREATE TABLE IF NOT EXISTS cursors (
	name TEXT PRIMARY KEY,
	value TEXT NOT NULL,
	meta_json TEXT NOT NULL DEFAULT '{}',
	updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS receipts (
	id TEXT PRIMARY KEY,
	kind TEXT NOT NULL,
	target TEXT NOT NULL DEFAULT '',
	status TEXT NOT NULL,
	detail TEXT NOT NULL DEFAULT '',
	created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_receipts_kind_created
	ON receipts (kind, created_at DESC);

CREATE TABLE IF NOT EXISTS meta (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL,
	updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS watches (
	topic_id TEXT PRIMARY KEY,
	conversation_key TEXT NOT NULL DEFAULT '',
	work_id TEXT NOT NULL DEFAULT '',
	level TEXT NOT NULL DEFAULT 'focus',
	source_topic_id TEXT NOT NULL DEFAULT '',
	topic_link TEXT NOT NULL DEFAULT '',
	agent_id TEXT NOT NULL DEFAULT '',
	cwd TEXT NOT NULL DEFAULT '',
	title TEXT NOT NULL DEFAULT '',
	status TEXT NOT NULL DEFAULT 'active',
	last_message_id INTEGER NOT NULL DEFAULT 0,
	reported_at INTEGER NOT NULL DEFAULT 0,
	report_receipt TEXT NOT NULL DEFAULT '',
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_watches_status_updated
	ON watches (status, updated_at DESC);

CREATE TABLE IF NOT EXISTS work_sessions (
	work_key TEXT PRIMARY KEY,
	topic_id TEXT NOT NULL DEFAULT '',
	parent_topic_id TEXT NOT NULL DEFAULT '',
	title TEXT NOT NULL DEFAULT '',
	agent_id TEXT NOT NULL DEFAULT '',
	cwd TEXT NOT NULL DEFAULT '',
	model TEXT NOT NULL DEFAULT '',
	effort TEXT NOT NULL DEFAULT '',
	status TEXT NOT NULL DEFAULT 'running',
	outcome TEXT NOT NULL DEFAULT '',
	control_status TEXT NOT NULL DEFAULT 'active',
	paused_by TEXT NOT NULL DEFAULT '',
	visibility TEXT NOT NULL DEFAULT 'visible',
	last_turn_id TEXT NOT NULL DEFAULT '',
	result_summary TEXT NOT NULL DEFAULT '',
	completed_at INTEGER NOT NULL DEFAULT 0,
	archive_after INTEGER NOT NULL DEFAULT 0,
	archived_at INTEGER NOT NULL DEFAULT 0,
	closed_at INTEGER NOT NULL DEFAULT 0,
	terminated_at INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_work_sessions_status_updated
	ON work_sessions (status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_work_sessions_topic_id
	ON work_sessions (topic_id);

CREATE TABLE IF NOT EXISTS inflight_ops (
	operation_id TEXT PRIMARY KEY,
	kind TEXT NOT NULL,
	target_topic_id TEXT NOT NULL DEFAULT '',
	work_key TEXT NOT NULL DEFAULT '',
	work_id TEXT NOT NULL DEFAULT '',
	payload_summary TEXT NOT NULL DEFAULT '',
	status TEXT NOT NULL DEFAULT 'inflight',
	detail TEXT NOT NULL DEFAULT '',
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_inflight_ops_status_updated
	ON inflight_ops (status, updated_at DESC);

CREATE TABLE IF NOT EXISTS duty_queue (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	dedupe_key TEXT NOT NULL DEFAULT '',
	kind TEXT NOT NULL,
	topic_id TEXT NOT NULL DEFAULT '',
	summary TEXT NOT NULL,
	payload_json TEXT NOT NULL DEFAULT '{}',
	status TEXT NOT NULL DEFAULT 'pending',
	batch_id TEXT NOT NULL DEFAULT '',
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_duty_queue_status_id
	ON duty_queue (status, id ASC);

CREATE INDEX IF NOT EXISTS idx_duty_queue_batch
	ON duty_queue (batch_id);

CREATE TABLE IF NOT EXISTS duty_topics (
	topic_id TEXT PRIMARY KEY,
	topic_key TEXT NOT NULL,
	batch_id TEXT NOT NULL DEFAULT '',
	title TEXT NOT NULL DEFAULT '',
	status TEXT NOT NULL,
	notices INTEGER NOT NULL DEFAULT 0,
	notice_summary TEXT NOT NULL DEFAULT '',
	archive_after INTEGER NOT NULL DEFAULT 0,
	archived_at INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS notice_relays (
	id TEXT PRIMARY KEY,
	text TEXT NOT NULL,
	title TEXT NOT NULL DEFAULT '',
	created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS duty_interventions (
	target_key TEXT PRIMARY KEY,
	nudge_count INTEGER NOT NULL DEFAULT 0,
	retry_count INTEGER NOT NULL DEFAULT 0,
	last_nudge_at INTEGER NOT NULL DEFAULT 0,
	last_retry_at INTEGER NOT NULL DEFAULT 0,
	last_fingerprint TEXT NOT NULL DEFAULT '',
	same_fingerprint_count INTEGER NOT NULL DEFAULT 0,
	quota_exhausted INTEGER NOT NULL DEFAULT 0,
	quota_error TEXT NOT NULL DEFAULT '',
	quota_at INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS alert_state (
	alert_key TEXT PRIMARY KEY,
	tier TEXT NOT NULL,
	summary TEXT NOT NULL,
	merged_count INTEGER NOT NULL DEFAULT 1,
	last_notified_at INTEGER NOT NULL,
	push_status TEXT NOT NULL DEFAULT '',
	receipt_id TEXT NOT NULL DEFAULT '',
	updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pending_notifications (
	alert_key TEXT PRIMARY KEY,
	tier TEXT NOT NULL,
	summary TEXT NOT NULL,
	detail TEXT NOT NULL DEFAULT '',
	topic_id TEXT NOT NULL DEFAULT '',
	title TEXT NOT NULL DEFAULT '',
	state_fingerprint TEXT NOT NULL DEFAULT '',
	operation_id TEXT NOT NULL DEFAULT '',
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pending_notifications_created
	ON pending_notifications (created_at ASC);

CREATE TABLE IF NOT EXISTS review_schedules (
	review_key TEXT PRIMARY KEY,
	trigger_key TEXT NOT NULL UNIQUE,
	trigger_id TEXT NOT NULL DEFAULT '',
	kind TEXT NOT NULL DEFAULT 'recheck',
	schedule_spec TEXT NOT NULL DEFAULT '',
	tz TEXT NOT NULL DEFAULT '',
	topic_id TEXT NOT NULL DEFAULT '',
	work_id TEXT NOT NULL DEFAULT '',
	summary TEXT NOT NULL DEFAULT '',
	status TEXT NOT NULL DEFAULT 'active',
	fire_count INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS collab_policies (
	source TEXT NOT NULL,
	target_ref TEXT NOT NULL,
	depth TEXT NOT NULL,
	reason TEXT NOT NULL DEFAULT '',
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (source, target_ref)
);

CREATE TABLE IF NOT EXISTS collab_actions (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	dedupe_key TEXT NOT NULL DEFAULT '',
	source TEXT NOT NULL,
	target_ref TEXT NOT NULL,
	action TEXT NOT NULL,
	required_depth TEXT NOT NULL,
	params_json TEXT NOT NULL DEFAULT '{}',
	summary TEXT NOT NULL DEFAULT '',
	status TEXT NOT NULL DEFAULT 'pending',
	reason TEXT NOT NULL DEFAULT '',
	result_json TEXT NOT NULL DEFAULT '',
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_collab_actions_status_source
	ON collab_actions (status, source, target_ref, id ASC);

CREATE TABLE IF NOT EXISTS source_snapshots (
	source TEXT NOT NULL,
	target_ref TEXT NOT NULL,
	status TEXT NOT NULL DEFAULT '',
	summary TEXT NOT NULL DEFAULT '',
	read_cmd TEXT NOT NULL DEFAULT '',
	action_entry TEXT NOT NULL DEFAULT '',
	data_json TEXT NOT NULL DEFAULT '{}',
	captured_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (source, target_ref)
);

CREATE TABLE IF NOT EXISTS proxy_audit (
	audit_id TEXT PRIMARY KEY,
	request_id TEXT NOT NULL,
	topic_id TEXT NOT NULL,
	agent_id TEXT NOT NULL,
	mode TEXT NOT NULL,
	decision TEXT NOT NULL,
	option_id TEXT NOT NULL DEFAULT '',
	allows INTEGER,
	decider TEXT NOT NULL DEFAULT '',
	reason TEXT NOT NULL DEFAULT '',
	outcome TEXT NOT NULL,
	summary TEXT NOT NULL DEFAULT '',
	at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_proxy_audit_at
	ON proxy_audit (at DESC);

CREATE TABLE IF NOT EXISTS presence_state (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	offline INTEGER NOT NULL DEFAULT 0,
	offline_entered_at INTEGER NOT NULL DEFAULT 0,
	last_activity_at INTEGER NOT NULL DEFAULT 0,
	last_source TEXT NOT NULL DEFAULT '',
	last_platform TEXT NOT NULL DEFAULT '',
	handover_sent_for_offline_at INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL
);
`

// WorkRecord tracks a unit of work managed by Super Agent (not raw conversation history).
type WorkRecord struct {
	ID        string          `json:"id"`
	Title     string          `json:"title"`
	Status    string          `json:"status"`
	Summary   string          `json:"summary,omitempty"`
	TopicID   string          `json:"topicId,omitempty"`
	Role      string          `json:"role"`
	Meta      json.RawMessage `json:"meta,omitempty"`
	CreatedAt int64           `json:"createdAt"`
	UpdatedAt int64           `json:"updatedAt"`
}

// Cursor tracks a named read/event watermark.
type Cursor struct {
	Name      string          `json:"name"`
	Value     string          `json:"value"`
	Meta      json.RawMessage `json:"meta,omitempty"`
	UpdatedAt int64           `json:"updatedAt"`
}

// Receipt records an idempotent delivery or action receipt.
type Receipt struct {
	ID        string `json:"id"`
	Kind      string `json:"kind"`
	Target    string `json:"target,omitempty"`
	Status    string `json:"status"`
	Detail    string `json:"detail,omitempty"`
	CreatedAt int64  `json:"createdAt"`
}

// WatchRecord tracks focus follow-up state and incremental message cursor for a topic.
type WatchRecord struct {
	TopicID         string `json:"topicId"`
	ConversationKey string `json:"conversationKey,omitempty"`
	WorkID          string `json:"workId,omitempty"`
	Level           string `json:"level"`
	SourceTopicID   string `json:"sourceTopicId,omitempty"`
	TopicLink       string `json:"topicLink,omitempty"`
	AgentID         string `json:"agentId,omitempty"`
	Cwd             string `json:"cwd,omitempty"`
	Title           string `json:"title,omitempty"`
	Status          string `json:"status"`
	LastMessageID   int64  `json:"lastMessageId"`
	ReportedAt      int64  `json:"reportedAt,omitempty"`
	ReportReceipt   string `json:"reportReceipt,omitempty"`
	CreatedAt       int64  `json:"createdAt"`
	UpdatedAt       int64  `json:"updatedAt"`
}

// Counts summarizes persisted rows in the plugin SQLite store.
type Counts struct {
	WorkRecords     int `json:"workRecords"`
	Cursors         int `json:"cursors"`
	Receipts        int `json:"receipts"`
	Watches         int `json:"watches"`
	WorkSessions    int `json:"workSessions"`
	InflightOps     int `json:"inflightOps"`
	CollabPolicies  int `json:"collabPolicies"`
	CollabActions   int `json:"collabActions"`
	SourceSnapshots int `json:"sourceSnapshots"`
}

// Store owns Super Agent's private SQLite database.
type Store struct {
	db   *sql.DB
	path string
	now  func() int64
}

// Open opens (and initializes) the SQLite store at dbPath.
func Open(dbPath string) (*Store, error) {
	if strings.TrimSpace(dbPath) == "" {
		return nil, errors.New("store: dbPath is required")
	}
	if err := os.MkdirAll(filepath.Dir(dbPath), 0o700); err != nil {
		return nil, fmt.Errorf("store: mkdir %s: %w", filepath.Dir(dbPath), err)
	}
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return nil, fmt.Errorf("store: open sqlite: %w", err)
	}
	db.SetMaxOpenConns(1)
	pragmas := []string{
		"PRAGMA journal_mode=WAL;",
		"PRAGMA busy_timeout=5000;",
		"PRAGMA foreign_keys=ON;",
	}
	for _, p := range pragmas {
		if _, err := db.Exec(p); err != nil {
			_ = db.Close()
			return nil, fmt.Errorf("store: %s: %w", p, err)
		}
	}
	if _, err := db.Exec(schemaSQL); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("store: init schema: %w", err)
	}
	if err := ensureColumn(db, "pending_notifications", "state_fingerprint", "TEXT NOT NULL DEFAULT ''"); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("store: migrate pending_notifications: %w", err)
	}
	if err := ensureColumn(db, "work_sessions", "outcome", "TEXT NOT NULL DEFAULT ''"); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("store: migrate work_sessions: %w", err)
	}
	return &Store{
		db:   db,
		path: dbPath,
		now:  func() int64 { return time.Now().UnixMilli() },
	}, nil
}

func ensureColumn(db *sql.DB, table, column, colDef string) error {
	rows, err := db.Query(fmt.Sprintf("PRAGMA table_info(%s)", table))
	if err != nil {
		return err
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var cid int
		var name, typ string
		var notNull, pk int
		var dflt sql.NullString
		if err := rows.Scan(&cid, &name, &typ, &notNull, &dflt, &pk); err != nil {
			return err
		}
		if name == column {
			return nil
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	_, err = db.Exec(fmt.Sprintf("ALTER TABLE %s ADD COLUMN %s %s", table, column, colDef))
	return err
}

// Path returns the filesystem path of the SQLite database.
func (s *Store) Path() string { return s.path }

// SetClock overrides the store's millisecond clock (used in deterministic tests).
func (s *Store) SetClock(fn func() int64) {
	if fn != nil {
		s.now = fn
	}
}

// Close closes the underlying SQLite connection.
func (s *Store) Close() error {
	if s == nil || s.db == nil {
		return nil
	}
	return s.db.Close()
}

// UpsertWorkRecord inserts or updates a work progress record.
func (s *Store) UpsertWorkRecord(ctx context.Context, rec WorkRecord) (WorkRecord, error) {
	rec.ID = strings.TrimSpace(rec.ID)
	rec.Title = strings.TrimSpace(rec.Title)
	if rec.ID == "" {
		return WorkRecord{}, errors.New("work record id is required")
	}
	if rec.Title == "" {
		return WorkRecord{}, errors.New("work record title is required")
	}
	if strings.TrimSpace(rec.Status) == "" {
		rec.Status = "open"
	}
	if strings.TrimSpace(rec.Role) == "" {
		rec.Role = "work"
	}
	metaJSON := normalizeMeta(rec.Meta)
	now := s.now()
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO work_records (id, title, status, summary, topic_id, role, meta_json, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			title = excluded.title,
			status = excluded.status,
			summary = excluded.summary,
			topic_id = excluded.topic_id,
			role = excluded.role,
			meta_json = excluded.meta_json,
			updated_at = excluded.updated_at
	`, rec.ID, rec.Title, rec.Status, rec.Summary, rec.TopicID, rec.Role, metaJSON, now, now)
	if err != nil {
		return WorkRecord{}, fmt.Errorf("upsert work record: %w", err)
	}
	got, ok, err := s.GetWorkRecord(ctx, rec.ID)
	if err != nil {
		return WorkRecord{}, err
	}
	if !ok {
		return WorkRecord{}, fmt.Errorf("work record %q missing after upsert", rec.ID)
	}
	return got, nil
}

// GetWorkRecord retrieves a work progress record by ID.
func (s *Store) GetWorkRecord(ctx context.Context, id string) (WorkRecord, bool, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT id, title, status, summary, topic_id, role, meta_json, created_at, updated_at
		FROM work_records WHERE id = ?
	`, strings.TrimSpace(id))
	var rec WorkRecord
	var metaStr string
	err := row.Scan(&rec.ID, &rec.Title, &rec.Status, &rec.Summary, &rec.TopicID, &rec.Role, &metaStr, &rec.CreatedAt, &rec.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return WorkRecord{}, false, nil
	}
	if err != nil {
		return WorkRecord{}, false, fmt.Errorf("get work record: %w", err)
	}
	rec.Meta = json.RawMessage(metaStr)
	return rec, true, nil
}

// ListWorkRecords lists work progress records optionally filtered by status.
func (s *Store) ListWorkRecords(ctx context.Context, status string, limit int) ([]WorkRecord, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	var rows *sql.Rows
	var err error
	if strings.TrimSpace(status) != "" {
		rows, err = s.db.QueryContext(ctx, `
			SELECT id, title, status, summary, topic_id, role, meta_json, created_at, updated_at
			FROM work_records WHERE status = ? ORDER BY updated_at DESC, id ASC LIMIT ?
		`, strings.TrimSpace(status), limit)
	} else {
		rows, err = s.db.QueryContext(ctx, `
			SELECT id, title, status, summary, topic_id, role, meta_json, created_at, updated_at
			FROM work_records ORDER BY updated_at DESC, id ASC LIMIT ?
		`, limit)
	}
	if err != nil {
		return nil, fmt.Errorf("list work records: %w", err)
	}
	defer rows.Close()

	out := make([]WorkRecord, 0)
	for rows.Next() {
		var rec WorkRecord
		var metaStr string
		if err := rows.Scan(&rec.ID, &rec.Title, &rec.Status, &rec.Summary, &rec.TopicID, &rec.Role, &metaStr, &rec.CreatedAt, &rec.UpdatedAt); err != nil {
			return nil, fmt.Errorf("scan work record: %w", err)
		}
		rec.Meta = json.RawMessage(metaStr)
		out = append(out, rec)
	}
	return out, rows.Err()
}

// SetCursor saves or updates a named cursor.
func (s *Store) SetCursor(ctx context.Context, name, value string, meta json.RawMessage) (Cursor, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return Cursor{}, errors.New("cursor name is required")
	}
	metaJSON := normalizeMeta(meta)
	now := s.now()
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO cursors (name, value, meta_json, updated_at)
		VALUES (?, ?, ?, ?)
		ON CONFLICT(name) DO UPDATE SET
			value = excluded.value,
			meta_json = excluded.meta_json,
			updated_at = excluded.updated_at
	`, name, value, metaJSON, now)
	if err != nil {
		return Cursor{}, fmt.Errorf("set cursor: %w", err)
	}
	return Cursor{Name: name, Value: value, Meta: json.RawMessage(metaJSON), UpdatedAt: now}, nil
}

// GetCursor reads a named cursor.
func (s *Store) GetCursor(ctx context.Context, name string) (Cursor, bool, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT name, value, meta_json, updated_at FROM cursors WHERE name = ?
	`, strings.TrimSpace(name))
	var c Cursor
	var metaStr string
	err := row.Scan(&c.Name, &c.Value, &metaStr, &c.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return Cursor{}, false, nil
	}
	if err != nil {
		return Cursor{}, false, fmt.Errorf("get cursor: %w", err)
	}
	c.Meta = json.RawMessage(metaStr)
	return c, true, nil
}

// ListCursors returns all saved cursors ordered by name.
func (s *Store) ListCursors(ctx context.Context) ([]Cursor, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT name, value, meta_json, updated_at FROM cursors ORDER BY name ASC`)
	if err != nil {
		return nil, fmt.Errorf("list cursors: %w", err)
	}
	defer rows.Close()
	out := make([]Cursor, 0)
	for rows.Next() {
		var c Cursor
		var metaStr string
		if err := rows.Scan(&c.Name, &c.Value, &metaStr, &c.UpdatedAt); err != nil {
			return nil, fmt.Errorf("scan cursor: %w", err)
		}
		c.Meta = json.RawMessage(metaStr)
		out = append(out, c)
	}
	return out, rows.Err()
}

// RecordReceipt stores an idempotent delivery or action receipt.
// Returns (receipt, created, err). If id already exists, returns the existing receipt with created=false.
func (s *Store) RecordReceipt(ctx context.Context, r Receipt) (Receipt, bool, error) {
	r.ID = strings.TrimSpace(r.ID)
	r.Kind = strings.TrimSpace(r.Kind)
	r.Status = strings.TrimSpace(r.Status)
	if r.ID == "" || r.Kind == "" || r.Status == "" {
		return Receipt{}, false, errors.New("receipt id, kind, and status are required")
	}
	now := s.now()
	res, err := s.db.ExecContext(ctx, `
		INSERT OR IGNORE INTO receipts (id, kind, target, status, detail, created_at)
		VALUES (?, ?, ?, ?, ?, ?)
	`, r.ID, r.Kind, r.Target, r.Status, r.Detail, now)
	if err != nil {
		return Receipt{}, false, fmt.Errorf("record receipt: %w", err)
	}
	affected, _ := res.RowsAffected()
	row := s.db.QueryRowContext(ctx, `
		SELECT id, kind, target, status, detail, created_at FROM receipts WHERE id = ?
	`, r.ID)
	var got Receipt
	if err := row.Scan(&got.ID, &got.Kind, &got.Target, &got.Status, &got.Detail, &got.CreatedAt); err != nil {
		return Receipt{}, false, fmt.Errorf("read receipt: %w", err)
	}
	return got, affected > 0, nil
}

// ListReceipts lists receipts optionally filtered by kind.
func (s *Store) ListReceipts(ctx context.Context, kind string, limit int) ([]Receipt, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	var rows *sql.Rows
	var err error
	if strings.TrimSpace(kind) != "" {
		rows, err = s.db.QueryContext(ctx, `
			SELECT id, kind, target, status, detail, created_at
			FROM receipts WHERE kind = ? ORDER BY created_at DESC, id ASC LIMIT ?
		`, strings.TrimSpace(kind), limit)
	} else {
		rows, err = s.db.QueryContext(ctx, `
			SELECT id, kind, target, status, detail, created_at
			FROM receipts ORDER BY created_at DESC, id ASC LIMIT ?
		`, limit)
	}
	if err != nil {
		return nil, fmt.Errorf("list receipts: %w", err)
	}
	defer rows.Close()
	out := make([]Receipt, 0)
	for rows.Next() {
		var r Receipt
		if err := rows.Scan(&r.ID, &r.Kind, &r.Target, &r.Status, &r.Detail, &r.CreatedAt); err != nil {
			return nil, fmt.Errorf("scan receipt: %w", err)
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// ListReceiptsSince returns receipts created at or after sinceMs, newest first.
func (s *Store) ListReceiptsSince(ctx context.Context, sinceMs int64, limit int) ([]Receipt, error) {
	if limit <= 0 || limit > 500 {
		limit = 200
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, kind, target, status, detail, created_at
		FROM receipts WHERE created_at >= ? ORDER BY created_at DESC, id ASC LIMIT ?
	`, sinceMs, limit)
	if err != nil {
		return nil, fmt.Errorf("list receipts since: %w", err)
	}
	defer rows.Close()
	out := make([]Receipt, 0)
	for rows.Next() {
		var r Receipt
		if err := rows.Scan(&r.ID, &r.Kind, &r.Target, &r.Status, &r.Detail, &r.CreatedAt); err != nil {
			return nil, fmt.Errorf("scan receipt: %w", err)
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// GetLatestReceiptByKindTarget returns the most recently inserted receipt matching kind and target.
func (s *Store) GetLatestReceiptByKindTarget(ctx context.Context, kind, target string) (Receipt, bool, error) {
	kind = strings.TrimSpace(kind)
	target = strings.TrimSpace(target)
	if kind == "" || target == "" {
		return Receipt{}, false, nil
	}
	var r Receipt
	err := s.db.QueryRowContext(ctx, `
		SELECT id, kind, target, status, detail, created_at
		FROM receipts
		WHERE kind = ? AND target = ?
		ORDER BY rowid DESC
		LIMIT 1
	`, kind, target).Scan(&r.ID, &r.Kind, &r.Target, &r.Status, &r.Detail, &r.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return Receipt{}, false, nil
	}
	if err != nil {
		return Receipt{}, false, fmt.Errorf("get latest receipt: %w", err)
	}
	return r, true, nil
}

// GetReceipt returns one receipt by id, if present.
func (s *Store) GetReceipt(ctx context.Context, id string) (Receipt, bool, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return Receipt{}, false, errors.New("receipt id is required")
	}
	var r Receipt
	err := s.db.QueryRowContext(ctx, `
		SELECT id, kind, target, status, detail, created_at FROM receipts WHERE id = ?
	`, id).Scan(&r.ID, &r.Kind, &r.Target, &r.Status, &r.Detail, &r.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return Receipt{}, false, nil
	}
	if err != nil {
		return Receipt{}, false, fmt.Errorf("get receipt: %w", err)
	}
	return r, true, nil
}

// UpsertWatch inserts or updates a watched topic while never moving last_message_id backward.
func (s *Store) UpsertWatch(ctx context.Context, w WatchRecord) (WatchRecord, bool, error) {
	w.TopicID = strings.TrimSpace(w.TopicID)
	if w.TopicID == "" {
		return WatchRecord{}, false, errors.New("watch topicId is required")
	}
	w.ConversationKey = strings.TrimSpace(w.ConversationKey)
	if w.ConversationKey == "" {
		if ck := CanonicalConversationKey(w.TopicID); strings.Contains(ck, "#") {
			w.ConversationKey = ck
		}
	}
	if strings.TrimSpace(w.Level) == "" {
		w.Level = "focus"
	}
	if strings.TrimSpace(w.Status) == "" {
		w.Status = "active"
	}
	matches, err := s.findWatchesByAliases(ctx, w.TopicID, w.ConversationKey)
	if err != nil {
		return WatchRecord{}, false, err
	}
	now := s.now()
	if len(matches) > 0 {
		primary := matches[0]
		w.TopicID = primary.TopicID
		w.CreatedAt = primary.CreatedAt
		for _, existing := range matches {
			if w.ConversationKey == "" {
				w.ConversationKey = existing.ConversationKey
			}
			if w.WorkID == "" {
				w.WorkID = existing.WorkID
			}
			if w.SourceTopicID == "" {
				w.SourceTopicID = existing.SourceTopicID
			}
			if w.TopicLink == "" {
				w.TopicLink = existing.TopicLink
			}
			if w.AgentID == "" {
				w.AgentID = existing.AgentID
			}
			if w.Cwd == "" {
				w.Cwd = existing.Cwd
			}
			if w.Title == "" {
				w.Title = existing.Title
			}
			if w.LastMessageID < existing.LastMessageID {
				w.LastMessageID = existing.LastMessageID
			}
			if w.ReportedAt == 0 && existing.ReportedAt > 0 {
				w.ReportedAt = existing.ReportedAt
			}
			if w.ReportReceipt == "" && existing.ReportReceipt != "" {
				w.ReportReceipt = existing.ReportReceipt
			}
			if existing.CreatedAt > 0 && (w.CreatedAt == 0 || existing.CreatedAt < w.CreatedAt) {
				w.CreatedAt = existing.CreatedAt
			}
		}
		w.UpdatedAt = now
		_, err = s.db.ExecContext(ctx, `
			UPDATE watches
			SET conversation_key = ?, work_id = ?, level = ?, source_topic_id = ?, topic_link = ?,
			    agent_id = ?, cwd = ?, title = ?, status = ?, last_message_id = ?,
			    reported_at = ?, report_receipt = ?, updated_at = ?
			WHERE topic_id = ?
		`, w.ConversationKey, w.WorkID, w.Level, w.SourceTopicID, w.TopicLink,
			w.AgentID, w.Cwd, w.Title, w.Status, w.LastMessageID,
			w.ReportedAt, w.ReportReceipt, w.UpdatedAt, w.TopicID)
		if err != nil {
			return WatchRecord{}, false, fmt.Errorf("update watch: %w", err)
		}
		for _, dup := range matches[1:] {
			if dup.TopicID != w.TopicID {
				_, _ = s.db.ExecContext(ctx, `DELETE FROM watches WHERE topic_id = ?`, dup.TopicID)
			}
		}
		return w, false, nil
	}
	w.CreatedAt = now
	w.UpdatedAt = now
	_, err = s.db.ExecContext(ctx, `
		INSERT INTO watches (
			topic_id, conversation_key, work_id, level, source_topic_id, topic_link,
			agent_id, cwd, title, status, last_message_id, reported_at, report_receipt, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '', ?, ?)
	`, w.TopicID, w.ConversationKey, w.WorkID, w.Level, w.SourceTopicID, w.TopicLink,
		w.AgentID, w.Cwd, w.Title, w.Status, w.LastMessageID, w.CreatedAt, w.UpdatedAt)
	if err != nil {
		return WatchRecord{}, false, fmt.Errorf("insert watch: %w", err)
	}
	return w, true, nil
}

// GetWatch retrieves one watch record by topicId.
func (s *Store) GetWatch(ctx context.Context, topicID string) (WatchRecord, bool, error) {
	topicID = strings.TrimSpace(topicID)
	if topicID == "" {
		return WatchRecord{}, false, errors.New("watch topicId is required")
	}
	matches, err := s.findWatchesByAliases(ctx, topicID)
	if err != nil {
		return WatchRecord{}, false, fmt.Errorf("get watch: %w", err)
	}
	if len(matches) == 0 {
		return WatchRecord{}, false, nil
	}
	return matches[0], true, nil
}

func (s *Store) findWatchesByAliases(ctx context.Context, ids ...string) ([]WatchRecord, error) {
	aliases := collectTopicAliases(ids...)
	if len(aliases) == 0 {
		return nil, nil
	}
	ph := sqlPlaceholders(len(aliases))
	args := make([]any, 0, len(aliases)*2)
	for _, a := range aliases {
		args = append(args, a)
	}
	for _, a := range aliases {
		args = append(args, a)
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT topic_id, conversation_key, work_id, level, source_topic_id, topic_link,
		       agent_id, cwd, title, status, last_message_id, reported_at, report_receipt, created_at, updated_at
		FROM watches
		WHERE topic_id IN (`+ph+`) OR conversation_key IN (`+ph+`)
		ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, updated_at DESC, topic_id ASC
	`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]WatchRecord, 0, 2)
	for rows.Next() {
		var w WatchRecord
		if err := rows.Scan(
			&w.TopicID, &w.ConversationKey, &w.WorkID, &w.Level, &w.SourceTopicID, &w.TopicLink,
			&w.AgentID, &w.Cwd, &w.Title, &w.Status, &w.LastMessageID, &w.ReportedAt, &w.ReportReceipt, &w.CreatedAt, &w.UpdatedAt,
		); err != nil {
			return nil, err
		}
		out = append(out, w)
	}
	return out, rows.Err()
}

// ListWatches lists watches optionally filtered by status (e.g. "active", "completed", "removed"; empty for all).
func (s *Store) ListWatches(ctx context.Context, status string, limit int) ([]WatchRecord, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	var rows *sql.Rows
	var err error
	if strings.TrimSpace(status) != "" {
		rows, err = s.db.QueryContext(ctx, `
			SELECT topic_id, conversation_key, work_id, level, source_topic_id, topic_link,
			       agent_id, cwd, title, status, last_message_id, reported_at, report_receipt, created_at, updated_at
			FROM watches WHERE status = ? ORDER BY updated_at DESC, topic_id ASC LIMIT ?
		`, strings.TrimSpace(status), limit)
	} else {
		rows, err = s.db.QueryContext(ctx, `
			SELECT topic_id, conversation_key, work_id, level, source_topic_id, topic_link,
			       agent_id, cwd, title, status, last_message_id, reported_at, report_receipt, created_at, updated_at
			FROM watches ORDER BY updated_at DESC, topic_id ASC LIMIT ?
		`, limit)
	}
	if err != nil {
		return nil, fmt.Errorf("list watches: %w", err)
	}
	defer rows.Close()
	out := make([]WatchRecord, 0)
	for rows.Next() {
		var w WatchRecord
		if err := rows.Scan(
			&w.TopicID, &w.ConversationKey, &w.WorkID, &w.Level, &w.SourceTopicID, &w.TopicLink,
			&w.AgentID, &w.Cwd, &w.Title, &w.Status, &w.LastMessageID, &w.ReportedAt, &w.ReportReceipt, &w.CreatedAt, &w.UpdatedAt,
		); err != nil {
			return nil, fmt.Errorf("scan watch: %w", err)
		}
		out = append(out, w)
	}
	return out, rows.Err()
}

// RemoveWatch marks a watched topic as removed while preserving its cursor.
func (s *Store) RemoveWatch(ctx context.Context, topicID string) (WatchRecord, bool, error) {
	topicID = strings.TrimSpace(topicID)
	if topicID == "" {
		return WatchRecord{}, false, errors.New("watch topicId is required")
	}
	aliases := collectTopicAliases(topicID)
	ph := sqlPlaceholders(len(aliases))
	now := s.now()
	args := make([]any, 0, 1+len(aliases)*2)
	args = append(args, now)
	for _, a := range aliases {
		args = append(args, a)
	}
	for _, a := range aliases {
		args = append(args, a)
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE watches SET status = 'removed', updated_at = ?
		WHERE (topic_id IN (`+ph+`) OR conversation_key IN (`+ph+`)) AND status != 'removed'
	`, args...)
	if err != nil {
		return WatchRecord{}, false, fmt.Errorf("remove watch: %w", err)
	}
	affected, _ := res.RowsAffected()
	w, found, err := s.GetWatch(ctx, topicID)
	if err != nil || !found {
		return WatchRecord{}, false, err
	}
	return w, affected > 0, nil
}

// UpdateWatchCursor monotonically advances last_message_id (never decreases).
func (s *Store) UpdateWatchCursor(ctx context.Context, topicID string, lastMessageID int64) (WatchRecord, error) {
	topicID = strings.TrimSpace(topicID)
	if topicID == "" {
		return WatchRecord{}, errors.New("watch topicId is required")
	}
	existing, found, err := s.GetWatch(ctx, topicID)
	if err != nil {
		return WatchRecord{}, err
	}
	if !found {
		return WatchRecord{}, fmt.Errorf("watch not found: %s", topicID)
	}
	now := s.now()
	_, err = s.db.ExecContext(ctx, `
		UPDATE watches
		SET last_message_id = CASE WHEN ? > last_message_id THEN ? ELSE last_message_id END,
		    updated_at = ?
		WHERE topic_id = ?
	`, lastMessageID, lastMessageID, now, existing.TopicID)
	if err != nil {
		return WatchRecord{}, fmt.Errorf("update watch cursor: %w", err)
	}
	w, found, err := s.GetWatch(ctx, existing.TopicID)
	if err != nil {
		return WatchRecord{}, err
	}
	if !found {
		return WatchRecord{}, fmt.Errorf("watch not found: %s", topicID)
	}
	return w, nil
}

// MarkWatchCompleted atomically transitions an active watch to completed with its report receipt.
// Returns changed=true only on the first transition so completion reports are sent at most once.
func (s *Store) MarkWatchCompleted(ctx context.Context, topicID string, lastMessageID int64, receiptKey string) (WatchRecord, bool, error) {
	topicID = strings.TrimSpace(topicID)
	if topicID == "" {
		return WatchRecord{}, false, errors.New("watch topicId is required")
	}
	aliases := collectTopicAliases(topicID)
	ph := sqlPlaceholders(len(aliases))
	now := s.now()
	args := make([]any, 0, 5+len(aliases)*2)
	args = append(args, lastMessageID, lastMessageID, now, receiptKey, now)
	for _, a := range aliases {
		args = append(args, a)
	}
	for _, a := range aliases {
		args = append(args, a)
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE watches
		SET status = 'completed',
		    last_message_id = CASE WHEN ? > last_message_id THEN ? ELSE last_message_id END,
		    reported_at = CASE WHEN reported_at = 0 THEN ? ELSE reported_at END,
		    report_receipt = CASE WHEN report_receipt = '' THEN ? ELSE report_receipt END,
		    updated_at = ?
		WHERE (topic_id IN (`+ph+`) OR conversation_key IN (`+ph+`)) AND status = 'active'
	`, args...)
	if err != nil {
		return WatchRecord{}, false, fmt.Errorf("mark watch completed: %w", err)
	}
	affected, _ := res.RowsAffected()
	w, found, err := s.GetWatch(ctx, topicID)
	if err != nil || !found {
		return WatchRecord{}, false, err
	}
	return w, affected > 0, nil
}

// SetMeta saves an internal key-value metadata string.
func (s *Store) SetMeta(ctx context.Context, key, value string) error {
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
	`, key, value, s.now())
	return err
}

// GetMeta retrieves an internal metadata string.
func (s *Store) GetMeta(ctx context.Context, key string) (string, bool, error) {
	var v string
	err := s.db.QueryRowContext(ctx, `SELECT value FROM meta WHERE key = ?`, key).Scan(&v)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	return v, err == nil, err
}

// Counts returns row counts across the three domain tables.
func (s *Store) Counts(ctx context.Context) (Counts, error) {
	var c Counts
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM work_records`).Scan(&c.WorkRecords); err != nil {
		return c, err
	}
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM cursors`).Scan(&c.Cursors); err != nil {
		return c, err
	}
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM receipts`).Scan(&c.Receipts); err != nil {
		return c, err
	}
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM watches`).Scan(&c.Watches); err != nil {
		return c, err
	}
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM work_sessions`).Scan(&c.WorkSessions); err != nil {
		return c, err
	}
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM inflight_ops`).Scan(&c.InflightOps); err != nil {
		return c, err
	}
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM collab_policies`).Scan(&c.CollabPolicies); err != nil {
		return c, err
	}
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM collab_actions`).Scan(&c.CollabActions); err != nil {
		return c, err
	}
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM source_snapshots`).Scan(&c.SourceSnapshots); err != nil {
		return c, err
	}
	return c, nil
}

func normalizeMeta(raw json.RawMessage) string {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return "{}"
	}
	return trimmed
}
