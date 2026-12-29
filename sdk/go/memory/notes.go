package memory

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"
)

const noteSelectCols = `
	space, note_key, title, category, tags_json, content,
	pinned, priority, archived, version,
	created_by, created_by_id, updated_by, updated_by_id, human_protected,
	source_kind, source_ref, source_note,
	created_at, updated_at, archived_at`

const noteOrderBy = `
	ORDER BY pinned DESC, human_protected DESC, priority DESC, updated_at DESC, note_key ASC`

// Put creates or updates a memory note atomically inside a single transaction.
func (s *Store) Put(ctx context.Context, in PutInput) (*WriteResult, error) {
	space, err := normalizeSpace(in.Space)
	if err != nil {
		return nil, err
	}
	key, err := normalizeKey(in.Key)
	if err != nil {
		return nil, err
	}
	if err := validateAuthor(in.Author); err != nil {
		return nil, err
	}
	if in.UnlockForAgent && in.Author != AuthorHuman {
		return nil, fmt.Errorf("%w: only human author may set UnlockForAgent", ErrInvalidInput)
	}
	src, err := normalizeSource(in.Source, true)
	if err != nil {
		return nil, err
	}
	title := strings.TrimSpace(in.Title)
	if len(title) > MaxTitleBytes || !utf8.ValidString(title) {
		return nil, fmt.Errorf("%w: invalid title", ErrInvalidInput)
	}
	if len(in.Content) > MaxContentBytes || !utf8.ValidString(in.Content) {
		return nil, fmt.Errorf("%w: invalid content", ErrInvalidInput)
	}
	if title == "" && strings.TrimSpace(in.Content) == "" {
		return nil, fmt.Errorf("%w: title or content must be non-empty", ErrInvalidInput)
	}
	category := strings.TrimSpace(in.Category)
	if len(category) > 64 || !utf8.ValidString(category) {
		return nil, fmt.Errorf("%w: invalid category", ErrInvalidInput)
	}
	if in.ExpectedVersion != nil && *in.ExpectedVersion < 0 {
		return nil, fmt.Errorf("%w: expectedVersion must be >= 0", ErrInvalidInput)
	}
	idemKey, err := normalizeIdempotencyKey(in.IdempotencyKey)
	if err != nil {
		return nil, err
	}
	tags := normalizeTags(in.Tags)
	tagsJSON, err := marshalTags(tags)
	if err != nil {
		return nil, err
	}
	authorID := strings.TrimSpace(in.AuthorID)

	reqHash := hashRequest(struct {
		Op              string     `json:"op"`
		Space           string     `json:"space"`
		Key             string     `json:"key"`
		Title           string     `json:"title"`
		Category        string     `json:"category"`
		Tags            []string   `json:"tags"`
		Content         string     `json:"content"`
		Pinned          bool       `json:"pinned"`
		Priority        int        `json:"priority"`
		Author          AuthorKind `json:"author"`
		AuthorID        string     `json:"authorId"`
		Source          Source     `json:"source"`
		ExpectedVersion *int64     `json:"expectedVersion"`
		UnlockForAgent  bool       `json:"unlockForAgent"`
	}{
		Op:              "put",
		Space:           space,
		Key:             key,
		Title:           title,
		Category:        category,
		Tags:            tags,
		Content:         in.Content,
		Pinned:          in.Pinned,
		Priority:        in.Priority,
		Author:          in.Author,
		AuthorID:        authorID,
		Source:          src,
		ExpectedVersion: in.ExpectedVersion,
		UnlockForAgent:  in.UnlockForAgent,
	})

	var out *WriteResult
	err = s.WithTx(ctx, func(tx *sql.Tx) error {
		if idemKey != "" {
			var cached WriteResult
			hit, err := checkIdempotency(ctx, tx, space, idemKey, "put", reqHash, &cached)
			if err != nil {
				return err
			}
			if hit {
				cached.Deduplicated = true
				out = &cached
				return nil
			}
		}

		existing, found, err := getNoteTx(ctx, tx, space, key)
		if err != nil {
			return err
		}

		now := s.NowMs()
		var note Note
		var created bool
		var op string

		if !found {
			if in.ExpectedVersion != nil && *in.ExpectedVersion != 0 {
				return fmt.Errorf("%w: note %q does not exist (expected version %d)", ErrVersionConflict, key, *in.ExpectedVersion)
			}
			created = true
			op = "create"
			note = Note{
				Space:          space,
				Key:            key,
				Title:          title,
				Category:       category,
				Tags:           tags,
				Content:        in.Content,
				Pinned:         in.Pinned,
				Priority:       in.Priority,
				Archived:       false,
				Version:        1,
				CreatedBy:      in.Author,
				CreatedByID:    authorID,
				UpdatedBy:      in.Author,
				UpdatedByID:    authorID,
				HumanProtected: in.Author == AuthorHuman && !in.UnlockForAgent,
				Source:         src,
				CreatedAt:      now,
				UpdatedAt:      now,
				ArchivedAt:     0,
			}
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO memory_notes (
					space, note_key, title, category, tags_json, content,
					pinned, priority, archived, version,
					created_by, created_by_id, updated_by, updated_by_id, human_protected,
					source_kind, source_ref, source_note,
					created_at, updated_at, archived_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				note.Space, note.Key, note.Title, note.Category, tagsJSON, note.Content,
				boolToInt(note.Pinned), note.Priority, 0, note.Version,
				string(note.CreatedBy), note.CreatedByID, string(note.UpdatedBy), note.UpdatedByID, boolToInt(note.HumanProtected),
				note.Source.Kind, note.Source.Ref, note.Source.Note,
				note.CreatedAt, note.UpdatedAt, note.ArchivedAt,
			); err != nil {
				return fmt.Errorf("insert memory note: %w", err)
			}
		} else {
			if existing.HumanProtected && in.Author != AuthorHuman {
				return fmt.Errorf("%w: %s/%s", ErrHumanOwned, space, key)
			}
			if in.ExpectedVersion != nil && existing.Version != *in.ExpectedVersion {
				return fmt.Errorf("%w: note %q is at version %d (expected %d)", ErrVersionConflict, key, existing.Version, *in.ExpectedVersion)
			}
			op = "update"
			humanProtected := existing.HumanProtected
			if in.Author == AuthorHuman {
				humanProtected = !in.UnlockForAgent
			}
			note = Note{
				Space:          space,
				Key:            key,
				Title:          title,
				Category:       category,
				Tags:           tags,
				Content:        in.Content,
				Pinned:         in.Pinned,
				Priority:       in.Priority,
				Archived:       existing.Archived,
				Version:        existing.Version + 1,
				CreatedBy:      existing.CreatedBy,
				CreatedByID:    existing.CreatedByID,
				UpdatedBy:      in.Author,
				UpdatedByID:    authorID,
				HumanProtected: humanProtected,
				Source:         src,
				CreatedAt:      existing.CreatedAt,
				UpdatedAt:      now,
				ArchivedAt:     existing.ArchivedAt,
			}
			if _, err := tx.ExecContext(ctx, `
				UPDATE memory_notes SET
					title = ?, category = ?, tags_json = ?, content = ?,
					pinned = ?, priority = ?, version = ?,
					updated_by = ?, updated_by_id = ?, human_protected = ?,
					source_kind = ?, source_ref = ?, source_note = ?,
					updated_at = ?
				WHERE space = ? AND note_key = ?`,
				note.Title, note.Category, tagsJSON, note.Content,
				boolToInt(note.Pinned), note.Priority, note.Version,
				string(note.UpdatedBy), note.UpdatedByID, boolToInt(note.HumanProtected),
				note.Source.Kind, note.Source.Ref, note.Source.Note,
				note.UpdatedAt, space, key,
			); err != nil {
				return fmt.Errorf("update memory note: %w", err)
			}
		}

		if err := insertRevisionTx(ctx, tx, note, op, tagsJSON, now); err != nil {
			return err
		}

		res := WriteResult{Note: note, Created: created}
		if idemKey != "" {
			if err := saveIdempotencyTx(ctx, tx, space, idemKey, "put", reqHash, res, now); err != nil {
				return err
			}
		}
		out = &res
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// Get fetches a single note by space and key.
func (s *Store) Get(ctx context.Context, space, key string) (*Note, error) {
	normSpace, err := normalizeSpace(space)
	if err != nil {
		return nil, err
	}
	normKey, err := normalizeKey(key)
	if err != nil {
		return nil, err
	}
	row := s.db.QueryRowContext(ctx,
		`SELECT `+noteSelectCols+` FROM memory_notes WHERE space = ? AND note_key = ?`,
		normSpace, normKey,
	)
	n, err := scanNote(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, fmt.Errorf("%w: %s/%s", ErrNotFound, normSpace, normKey)
	}
	if err != nil {
		return nil, fmt.Errorf("get memory note: %w", err)
	}
	return &n, nil
}

// Archive marks a note as archived so it is excluded from default lists and context selection.
func (s *Store) Archive(ctx context.Context, space, key string, opts MutationOptions) (*WriteResult, error) {
	return s.setArchived(ctx, space, key, true, opts)
}

// Restore unarchives a previously archived note.
func (s *Store) Restore(ctx context.Context, space, key string, opts MutationOptions) (*WriteResult, error) {
	return s.setArchived(ctx, space, key, false, opts)
}

func (s *Store) setArchived(ctx context.Context, space, key string, archived bool, opts MutationOptions) (*WriteResult, error) {
	normSpace, err := normalizeSpace(space)
	if err != nil {
		return nil, err
	}
	normKey, err := normalizeKey(key)
	if err != nil {
		return nil, err
	}
	if err := validateAuthor(opts.Author); err != nil {
		return nil, err
	}
	if opts.ExpectedVersion != nil && *opts.ExpectedVersion <= 0 {
		return nil, fmt.Errorf("%w: expectedVersion must be > 0", ErrInvalidInput)
	}
	src, err := normalizeSource(opts.Source, false)
	if err != nil {
		return nil, err
	}
	if src.Kind == "" {
		src.Kind = string(opts.Author)
	}
	idemKey, err := normalizeIdempotencyKey(opts.IdempotencyKey)
	if err != nil {
		return nil, err
	}
	op := "archive"
	if !archived {
		op = "restore"
	}
	authorID := strings.TrimSpace(opts.AuthorID)
	reqHash := hashRequest(struct {
		Op              string     `json:"op"`
		Space           string     `json:"space"`
		Key             string     `json:"key"`
		Author          AuthorKind `json:"author"`
		AuthorID        string     `json:"authorId"`
		Source          Source     `json:"source"`
		ExpectedVersion *int64     `json:"expectedVersion"`
	}{
		Op:              op,
		Space:           normSpace,
		Key:             normKey,
		Author:          opts.Author,
		AuthorID:        authorID,
		Source:          src,
		ExpectedVersion: opts.ExpectedVersion,
	})

	var out *WriteResult
	err = s.WithTx(ctx, func(tx *sql.Tx) error {
		if idemKey != "" {
			var cached WriteResult
			hit, err := checkIdempotency(ctx, tx, normSpace, idemKey, op, reqHash, &cached)
			if err != nil {
				return err
			}
			if hit {
				cached.Deduplicated = true
				out = &cached
				return nil
			}
		}

		existing, found, err := getNoteTx(ctx, tx, normSpace, normKey)
		if err != nil {
			return err
		}
		if !found {
			return fmt.Errorf("%w: %s/%s", ErrNotFound, normSpace, normKey)
		}
		if existing.HumanProtected && opts.Author != AuthorHuman {
			return fmt.Errorf("%w: %s/%s", ErrHumanOwned, normSpace, normKey)
		}
		if opts.ExpectedVersion != nil && existing.Version != *opts.ExpectedVersion {
			return fmt.Errorf("%w: note %q is at version %d (expected %d)", ErrVersionConflict, normKey, existing.Version, *opts.ExpectedVersion)
		}

		now := s.NowMs()
		note := existing
		if existing.Archived != archived {
			note.Archived = archived
			if archived {
				note.ArchivedAt = now
			} else {
				note.ArchivedAt = 0
			}
			note.Version = existing.Version + 1
			note.UpdatedBy = opts.Author
			note.UpdatedByID = authorID
			if opts.Author == AuthorHuman {
				note.HumanProtected = true
			}
			note.Source = src
			note.UpdatedAt = now

			if _, err := tx.ExecContext(ctx, `
				UPDATE memory_notes SET
					archived = ?, archived_at = ?, version = ?,
					updated_by = ?, updated_by_id = ?, human_protected = ?,
					source_kind = ?, source_ref = ?, source_note = ?,
					updated_at = ?
				WHERE space = ? AND note_key = ?`,
				boolToInt(note.Archived), note.ArchivedAt, note.Version,
				string(note.UpdatedBy), note.UpdatedByID, boolToInt(note.HumanProtected),
				note.Source.Kind, note.Source.Ref, note.Source.Note,
				note.UpdatedAt, normSpace, normKey,
			); err != nil {
				return fmt.Errorf("%s memory note: %w", op, err)
			}
			tagsJSON, err := marshalTags(note.Tags)
			if err != nil {
				return err
			}
			if err := insertRevisionTx(ctx, tx, note, op, tagsJSON, now); err != nil {
				return err
			}
		}

		res := WriteResult{Note: note}
		if idemKey != "" {
			if err := saveIdempotencyTx(ctx, tx, normSpace, idemKey, op, reqHash, res, now); err != nil {
				return err
			}
		}
		out = &res
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// Delete removes a note from a space while recording a delete revision for auditability.
func (s *Store) Delete(ctx context.Context, space, key string, opts MutationOptions) (*DeleteResult, error) {
	normSpace, err := normalizeSpace(space)
	if err != nil {
		return nil, err
	}
	normKey, err := normalizeKey(key)
	if err != nil {
		return nil, err
	}
	if err := validateAuthor(opts.Author); err != nil {
		return nil, err
	}
	if opts.ExpectedVersion != nil && *opts.ExpectedVersion <= 0 {
		return nil, fmt.Errorf("%w: expectedVersion must be > 0", ErrInvalidInput)
	}
	src, err := normalizeSource(opts.Source, false)
	if err != nil {
		return nil, err
	}
	if src.Kind == "" {
		src.Kind = string(opts.Author)
	}
	idemKey, err := normalizeIdempotencyKey(opts.IdempotencyKey)
	if err != nil {
		return nil, err
	}
	authorID := strings.TrimSpace(opts.AuthorID)
	reqHash := hashRequest(struct {
		Op              string     `json:"op"`
		Space           string     `json:"space"`
		Key             string     `json:"key"`
		Author          AuthorKind `json:"author"`
		AuthorID        string     `json:"authorId"`
		Source          Source     `json:"source"`
		ExpectedVersion *int64     `json:"expectedVersion"`
	}{
		Op:              "delete",
		Space:           normSpace,
		Key:             normKey,
		Author:          opts.Author,
		AuthorID:        authorID,
		Source:          src,
		ExpectedVersion: opts.ExpectedVersion,
	})

	var out *DeleteResult
	err = s.WithTx(ctx, func(tx *sql.Tx) error {
		if idemKey != "" {
			var cached DeleteResult
			hit, err := checkIdempotency(ctx, tx, normSpace, idemKey, "delete", reqHash, &cached)
			if err != nil {
				return err
			}
			if hit {
				cached.Deduplicated = true
				out = &cached
				return nil
			}
		}

		existing, found, err := getNoteTx(ctx, tx, normSpace, normKey)
		if err != nil {
			return err
		}
		if !found {
			return fmt.Errorf("%w: %s/%s", ErrNotFound, normSpace, normKey)
		}
		if existing.HumanProtected && opts.Author != AuthorHuman {
			return fmt.Errorf("%w: %s/%s", ErrHumanOwned, normSpace, normKey)
		}
		if opts.ExpectedVersion != nil && existing.Version != *opts.ExpectedVersion {
			return fmt.Errorf("%w: note %q is at version %d (expected %d)", ErrVersionConflict, normKey, existing.Version, *opts.ExpectedVersion)
		}

		now := s.NowMs()
		delNote := existing
		delNote.Version = existing.Version + 1
		delNote.UpdatedBy = opts.Author
		delNote.UpdatedByID = authorID
		delNote.Source = src
		tagsJSON, err := marshalTags(delNote.Tags)
		if err != nil {
			return err
		}
		if err := insertRevisionTx(ctx, tx, delNote, "delete", tagsJSON, now); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM memory_notes WHERE space = ? AND note_key = ?`, normSpace, normKey); err != nil {
			return fmt.Errorf("delete memory note: %w", err)
		}

		res := DeleteResult{Space: normSpace, Key: normKey, Version: delNote.Version}
		if idemKey != "" {
			if err := saveIdempotencyTx(ctx, tx, normSpace, idemKey, "delete", reqHash, res, now); err != nil {
				return err
			}
		}
		out = &res
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// List returns notes in a single space with optional filters and pagination.
func (s *Store) List(ctx context.Context, opts ListOptions) (*ListResult, error) {
	space, err := normalizeSpace(opts.Space)
	if err != nil {
		return nil, err
	}
	limit, offset := clampPage(opts.Limit, opts.Offset)

	where := []string{"space = ?"}
	args := []any{space}
	if !opts.IncludeArchived {
		where = append(where, "archived = 0")
	}
	if opts.PinnedOnly {
		where = append(where, "pinned = 1")
	}
	if cat := strings.TrimSpace(opts.Category); cat != "" {
		where = append(where, "category = ?")
		args = append(args, cat)
	}
	if tag := strings.TrimSpace(opts.Tag); tag != "" {
		where = append(where, `EXISTS (SELECT 1 FROM json_each(tags_json) WHERE value = ?)`)
		args = append(args, tag)
	}
	return s.queryNotesPage(ctx, strings.Join(where, " AND "), args, limit, offset)
}

// Search performs simple keyword search (all whitespace-separated terms must match) within one space.
func (s *Store) Search(ctx context.Context, opts SearchOptions) (*ListResult, error) {
	space, err := normalizeSpace(opts.Space)
	if err != nil {
		return nil, err
	}
	limit, offset := clampPage(opts.Limit, opts.Offset)

	where := []string{"space = ?"}
	args := []any{space}
	if !opts.IncludeArchived {
		where = append(where, "archived = 0")
	}
	if cat := strings.TrimSpace(opts.Category); cat != "" {
		where = append(where, "category = ?")
		args = append(args, cat)
	}
	if tag := strings.TrimSpace(opts.Tag); tag != "" {
		where = append(where, `EXISTS (SELECT 1 FROM json_each(tags_json) WHERE value = ?)`)
		args = append(args, tag)
	}

	for _, term := range strings.Fields(opts.Query) {
		pattern := "%" + escapeLike(strings.ToLower(term)) + "%"
		where = append(where, `(
			LOWER(note_key) LIKE ? ESCAPE '\' OR
			LOWER(title) LIKE ? ESCAPE '\' OR
			LOWER(content) LIKE ? ESCAPE '\' OR
			LOWER(category) LIKE ? ESCAPE '\' OR
			LOWER(tags_json) LIKE ? ESCAPE '\' OR
			LOWER(source_ref) LIKE ? ESCAPE '\' OR
			LOWER(source_note) LIKE ? ESCAPE '\'
		)`)
		args = append(args, pattern, pattern, pattern, pattern, pattern, pattern, pattern)
	}

	return s.queryNotesPage(ctx, strings.Join(where, " AND "), args, limit, offset)
}

// ListRevisions returns revision history for a note in reverse chronological order.
func (s *Store) ListRevisions(ctx context.Context, space, key string, limit int) ([]Revision, error) {
	normSpace, err := normalizeSpace(space)
	if err != nil {
		return nil, err
	}
	normKey, err := normalizeKey(key)
	if err != nil {
		return nil, err
	}
	if limit <= 0 {
		limit = DefaultListLimit
	} else if limit > MaxListLimit {
		limit = MaxListLimit
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, space, note_key, version, op, title, category, tags_json, content,
		       pinned, priority, archived, author, author_id,
		       source_kind, source_ref, source_note, created_at
		FROM memory_revisions
		WHERE space = ? AND note_key = ?
		ORDER BY id DESC
		LIMIT ?`, normSpace, normKey, limit)
	if err != nil {
		return nil, fmt.Errorf("list revisions: %w", err)
	}
	defer func() { _ = rows.Close() }()

	var out []Revision
	for rows.Next() {
		var r Revision
		var tagsJSON, author string
		var pinned, archived int
		if err := rows.Scan(
			&r.ID, &r.Space, &r.Key, &r.Version, &r.Op, &r.Title, &r.Category, &tagsJSON, &r.Content,
			&pinned, &r.Priority, &archived, &author, &r.AuthorID,
			&r.Source.Kind, &r.Source.Ref, &r.Source.Note, &r.CreatedAt,
		); err != nil {
			return nil, fmt.Errorf("scan revision: %w", err)
		}
		r.Pinned = pinned != 0
		r.Archived = archived != 0
		r.Author = AuthorKind(author)
		r.Tags = unmarshalTags(tagsJSON)
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate revisions: %w", err)
	}
	return out, nil
}

// ListSpaces returns all distinct spaces that currently hold at least one note.
func (s *Store) ListSpaces(ctx context.Context) ([]string, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT DISTINCT space FROM memory_notes ORDER BY space ASC`)
	if err != nil {
		return nil, fmt.Errorf("list spaces: %w", err)
	}
	defer func() { _ = rows.Close() }()

	var spaces []string
	for rows.Next() {
		var sp string
		if err := rows.Scan(&sp); err != nil {
			return nil, fmt.Errorf("scan space: %w", err)
		}
		spaces = append(spaces, sp)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate spaces: %w", err)
	}
	return spaces, nil
}

// PurgeSpace atomically removes all notes, revisions, and idempotency records for a single space.
// Other spaces are untouched. Purging an empty space succeeds with zero counts.
func (s *Store) PurgeSpace(ctx context.Context, space string) (*PurgeSpaceResult, error) {
	sp, err := normalizeSpace(space)
	if err != nil {
		return nil, err
	}
	res := &PurgeSpaceResult{Space: sp}
	err = s.WithTx(ctx, func(tx *sql.Tx) error {
		r, err := tx.ExecContext(ctx, `DELETE FROM memory_notes WHERE space = ?`, sp)
		if err != nil {
			return fmt.Errorf("purge memory notes: %w", err)
		}
		res.NotesDeleted, _ = r.RowsAffected()

		r, err = tx.ExecContext(ctx, `DELETE FROM memory_revisions WHERE space = ?`, sp)
		if err != nil {
			return fmt.Errorf("purge memory revisions: %w", err)
		}
		res.RevisionsDeleted, _ = r.RowsAffected()

		r, err = tx.ExecContext(ctx, `DELETE FROM memory_idempotency WHERE space = ?`, sp)
		if err != nil {
			return fmt.Errorf("purge memory idempotency: %w", err)
		}
		res.IdempotencyDeleted, _ = r.RowsAffected()
		return nil
	})
	if err != nil {
		return nil, err
	}
	// Scrub deleted plaintext from SQLite freelist pages and WAL so raw disk scans
	// (e.g. grep on memory.db / memory.db-wal) cannot recover purged memory content.
	if res.NotesDeleted > 0 || res.RevisionsDeleted > 0 || res.IdempotencyDeleted > 0 {
		_, _ = s.db.ExecContext(ctx, `PRAGMA secure_delete = ON`)
		_, _ = s.db.ExecContext(ctx, `VACUUM`)
		_, _ = s.db.ExecContext(ctx, `PRAGMA wal_checkpoint(TRUNCATE)`)
	}
	return res, nil
}

func (s *Store) queryNotesPage(ctx context.Context, whereSQL string, args []any, limit, offset int) (*ListResult, error) {
	var total int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM memory_notes WHERE `+whereSQL, args...).Scan(&total); err != nil {
		return nil, fmt.Errorf("count memory notes: %w", err)
	}

	pageArgs := append(append([]any{}, args...), limit, offset)
	rows, err := s.db.QueryContext(ctx,
		`SELECT `+noteSelectCols+` FROM memory_notes WHERE `+whereSQL+noteOrderBy+` LIMIT ? OFFSET ?`,
		pageArgs...,
	)
	if err != nil {
		return nil, fmt.Errorf("query memory notes: %w", err)
	}
	defer func() { _ = rows.Close() }()

	notes := make([]Note, 0)
	for rows.Next() {
		n, err := scanNote(rows)
		if err != nil {
			return nil, fmt.Errorf("scan memory note: %w", err)
		}
		notes = append(notes, n)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate memory notes: %w", err)
	}
	return &ListResult{
		Notes:   notes,
		Total:   total,
		HasMore: offset+len(notes) < total,
	}, nil
}

func getNoteTx(ctx context.Context, tx *sql.Tx, space, key string) (Note, bool, error) {
	row := tx.QueryRowContext(ctx,
		`SELECT `+noteSelectCols+` FROM memory_notes WHERE space = ? AND note_key = ?`,
		space, key,
	)
	n, err := scanNote(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Note{}, false, nil
	}
	if err != nil {
		return Note{}, false, fmt.Errorf("query note %s/%s: %w", space, key, err)
	}
	return n, true, nil
}

func insertRevisionTx(ctx context.Context, tx *sql.Tx, note Note, op, tagsJSON string, now int64) error {
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO memory_revisions (
			space, note_key, version, op, title, category, tags_json, content,
			pinned, priority, archived, author, author_id,
			source_kind, source_ref, source_note, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		note.Space, note.Key, note.Version, op, note.Title, note.Category, tagsJSON, note.Content,
		boolToInt(note.Pinned), note.Priority, boolToInt(note.Archived), string(note.UpdatedBy), note.UpdatedByID,
		note.Source.Kind, note.Source.Ref, note.Source.Note, now,
	); err != nil {
		return fmt.Errorf("insert memory revision: %w", err)
	}
	return nil
}

func checkIdempotency(ctx context.Context, tx *sql.Tx, space, idemKey, op, reqHash string, dst any) (bool, error) {
	var existingOp, existingHash, resultJSON string
	err := tx.QueryRowContext(ctx,
		`SELECT op, request_hash, result_json FROM memory_idempotency WHERE space = ? AND idem_key = ?`,
		space, idemKey,
	).Scan(&existingOp, &existingHash, &resultJSON)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("query idempotency: %w", err)
	}
	if existingOp != op || existingHash != reqHash {
		return false, fmt.Errorf("%w: key %q in space %q", ErrIdempotencyConflict, idemKey, space)
	}
	if err := json.Unmarshal([]byte(resultJSON), dst); err != nil {
		return false, fmt.Errorf("unmarshal idempotency result: %w", err)
	}
	return true, nil
}

func saveIdempotencyTx(ctx context.Context, tx *sql.Tx, space, idemKey, op, reqHash string, res any, now int64) error {
	raw, err := json.Marshal(res)
	if err != nil {
		return fmt.Errorf("marshal idempotency result: %w", err)
	}
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO memory_idempotency (space, idem_key, op, request_hash, result_json, created_at)
		VALUES (?, ?, ?, ?, ?, ?)`,
		space, idemKey, op, reqHash, string(raw), now,
	); err != nil {
		return fmt.Errorf("save idempotency: %w", err)
	}
	return nil
}

type rowScanner interface {
	Scan(dest ...any) error
}

func scanNote(s rowScanner) (Note, error) {
	var n Note
	var tagsJSON, createdBy, updatedBy string
	var pinned, archived, humanProtected int
	if err := s.Scan(
		&n.Space, &n.Key, &n.Title, &n.Category, &tagsJSON, &n.Content,
		&pinned, &n.Priority, &archived, &n.Version,
		&createdBy, &n.CreatedByID, &updatedBy, &n.UpdatedByID, &humanProtected,
		&n.Source.Kind, &n.Source.Ref, &n.Source.Note,
		&n.CreatedAt, &n.UpdatedAt, &n.ArchivedAt,
	); err != nil {
		return Note{}, err
	}
	n.Pinned = pinned != 0
	n.Archived = archived != 0
	n.HumanProtected = humanProtected != 0
	n.CreatedBy = AuthorKind(createdBy)
	n.UpdatedBy = AuthorKind(updatedBy)
	n.Tags = unmarshalTags(tagsJSON)
	return n, nil
}

func normalizeSpace(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" || len(s) > MaxSpaceBytes || !utf8.ValidString(s) || hasControlChar(s) {
		return "", fmt.Errorf("%w: invalid space %q", ErrInvalidInput, raw)
	}
	for _, seg := range strings.Split(s, "/") {
		if seg == ".." {
			return "", fmt.Errorf("%w: space must not contain '..'", ErrInvalidInput)
		}
	}
	return s, nil
}

func normalizeKey(raw string) (string, error) {
	k := strings.TrimSpace(raw)
	if k == "" || len(k) > MaxKeyBytes || !utf8.ValidString(k) || hasControlChar(k) {
		return "", fmt.Errorf("%w: invalid key %q", ErrInvalidInput, raw)
	}
	if strings.HasPrefix(k, "/") || strings.HasSuffix(k, "/") || strings.Contains(k, `\`) || strings.Contains(k, "//") {
		return "", fmt.Errorf("%w: invalid key path %q", ErrInvalidInput, raw)
	}
	for _, seg := range strings.Split(k, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return "", fmt.Errorf("%w: key %q contains forbidden path segment", ErrInvalidInput, raw)
		}
	}
	return k, nil
}

func normalizeIdempotencyKey(raw string) (string, error) {
	k := strings.TrimSpace(raw)
	if k == "" {
		return "", nil
	}
	if len(k) > MaxKeyBytes || !utf8.ValidString(k) || hasControlChar(k) {
		return "", fmt.Errorf("%w: invalid idempotency key", ErrInvalidInput)
	}
	return k, nil
}

func validateAuthor(a AuthorKind) error {
	if a != AuthorHuman && a != AuthorAgent {
		return fmt.Errorf("%w: author must be %q or %q", ErrInvalidInput, AuthorHuman, AuthorAgent)
	}
	return nil
}

func normalizeSource(src Source, required bool) (Source, error) {
	out := Source{
		Kind: strings.TrimSpace(src.Kind),
		Ref:  strings.TrimSpace(src.Ref),
		Note: strings.TrimSpace(src.Note),
	}
	if required && out.Kind == "" {
		return Source{}, fmt.Errorf("%w: source.kind is required", ErrInvalidInput)
	}
	if len(out.Kind) > 64 || len(out.Ref) > MaxSourceBytes || len(out.Note) > MaxSourceBytes {
		return Source{}, fmt.Errorf("%w: source field exceeds maximum length", ErrInvalidInput)
	}
	if !utf8.ValidString(out.Kind) || !utf8.ValidString(out.Ref) || !utf8.ValidString(out.Note) {
		return Source{}, fmt.Errorf("%w: source contains invalid UTF-8", ErrInvalidInput)
	}
	return out, nil
}

func normalizeTags(tags []string) []string {
	if len(tags) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(tags))
	out := make([]string, 0, len(tags))
	for _, t := range tags {
		v := strings.TrimSpace(t)
		if v == "" || len(v) > 64 || !utf8.ValidString(v) {
			continue
		}
		if _, dup := seen[v]; dup {
			continue
		}
		seen[v] = struct{}{}
		out = append(out, v)
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func marshalTags(tags []string) (string, error) {
	if len(tags) == 0 {
		return "[]", nil
	}
	raw, err := json.Marshal(tags)
	if err != nil {
		return "", fmt.Errorf("marshal tags: %w", err)
	}
	return string(raw), nil
}

func unmarshalTags(raw string) []string {
	if raw == "" || raw == "[]" {
		return nil
	}
	var tags []string
	if err := json.Unmarshal([]byte(raw), &tags); err != nil || len(tags) == 0 {
		return nil
	}
	return tags
}

func hasControlChar(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] == 0x7f {
			return true
		}
	}
	return false
}

func boolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

func clampPage(limit, offset int) (int, int) {
	if limit <= 0 {
		limit = DefaultListLimit
	} else if limit > MaxListLimit {
		limit = MaxListLimit
	}
	if offset < 0 {
		offset = 0
	}
	return limit, offset
}

func escapeLike(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return r.Replace(s)
}

func hashRequest(v any) string {
	raw, _ := json.Marshal(v)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}
