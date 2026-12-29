package memory

import (
	"context"
	"fmt"
	"strings"
)

// SelectForContext returns the highest-priority notes in a space that fit within opts.MaxBytes
// (and optional opts.MaxItems), in deterministic priority order:
// pinned -> human-protected -> priority DESC -> updated_at DESC -> key ASC.
// Notes that exceed the remaining budget are skipped and reported via Truncated/OmittedCount/OmittedKeys.
func (s *Store) SelectForContext(ctx context.Context, opts ContextOptions) (*ContextSelection, error) {
	space, err := normalizeSpace(opts.Space)
	if err != nil {
		return nil, err
	}
	if opts.MaxBytes <= 0 {
		return nil, fmt.Errorf("%w: maxBytes must be > 0", ErrInvalidInput)
	}
	if opts.MaxItems < 0 {
		return nil, fmt.Errorf("%w: maxItems must be >= 0", ErrInvalidInput)
	}

	sizeFn := opts.SizeFunc
	if sizeFn == nil {
		sizeFn = DefaultNoteContextBytes
	}

	where := []string{"space = ?"}
	args := []any{space}
	if !opts.IncludeArchived {
		where = append(where, "archived = 0")
	}
	if cats := normalizeTags(opts.Categories); len(cats) > 0 {
		placeholders := make([]string, len(cats))
		for i, c := range cats {
			placeholders[i] = "?"
			args = append(args, c)
		}
		where = append(where, "category IN ("+strings.Join(placeholders, ",")+")")
	}
	if tags := normalizeTags(opts.Tags); len(tags) > 0 {
		placeholders := make([]string, len(tags))
		for i, t := range tags {
			placeholders[i] = "?"
			args = append(args, t)
		}
		where = append(where, `EXISTS (SELECT 1 FROM json_each(tags_json) WHERE value IN (`+strings.Join(placeholders, ",")+`))`)
	}

	rows, err := s.db.QueryContext(ctx,
		`SELECT `+noteSelectCols+` FROM memory_notes WHERE `+strings.Join(where, " AND ")+noteOrderBy,
		args...,
	)
	if err != nil {
		return nil, fmt.Errorf("select context notes: %w", err)
	}
	defer func() { _ = rows.Close() }()

	sel := &ContextSelection{
		Notes:    make([]Note, 0),
		MaxBytes: opts.MaxBytes,
	}

	for rows.Next() {
		n, err := scanNote(rows)
		if err != nil {
			return nil, fmt.Errorf("scan context note: %w", err)
		}
		sel.TotalMatched++

		if opts.MaxItems > 0 && len(sel.Notes) >= opts.MaxItems {
			sel.Truncated = true
			sel.OmittedCount++
			sel.OmittedKeys = append(sel.OmittedKeys, n.Key)
			continue
		}

		cost := sizeFn(n)
		if cost < 0 {
			cost = 0
		}
		if sel.TotalBytes+cost > opts.MaxBytes {
			sel.Truncated = true
			sel.OmittedCount++
			sel.OmittedKeys = append(sel.OmittedKeys, n.Key)
			continue
		}

		sel.Notes = append(sel.Notes, n)
		sel.TotalBytes += cost
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate context notes: %w", err)
	}
	return sel, nil
}

// DefaultNoteContextBytes returns the UTF-8 byte length of a single note formatted by FormatNote.
func DefaultNoteContextBytes(n Note) int {
	return len(FormatNote(n))
}

// FormatNote renders a single note into a compact Markdown block with provenance metadata.
func FormatNote(n Note) string {
	var b strings.Builder
	heading := n.Title
	if heading == "" {
		heading = n.Key
	}
	b.WriteString("### ")
	b.WriteString(heading)
	if n.Title != "" && n.Title != n.Key {
		b.WriteString(" (`")
		b.WriteString(n.Key)
		b.WriteString("`)")
	}
	b.WriteByte('\n')

	var meta []string
	if n.Category != "" {
		meta = append(meta, "category="+n.Category)
	}
	if n.Pinned {
		meta = append(meta, "pinned")
	}
	if n.HumanProtected {
		meta = append(meta, "human")
	}
	src := n.Source.Kind
	if n.Source.Ref != "" {
		src += ":" + n.Source.Ref
	}
	if src != "" {
		meta = append(meta, "source="+src)
	}
	if len(meta) > 0 {
		b.WriteString("_")
		b.WriteString(strings.Join(meta, " | "))
		b.WriteString("_\n")
	}
	if n.Source.Note != "" {
		b.WriteString("> ")
		b.WriteString(n.Source.Note)
		b.WriteByte('\n')
	}
	if n.Content != "" {
		b.WriteString(n.Content)
		if !strings.HasSuffix(n.Content, "\n") {
			b.WriteByte('\n')
		}
	}
	b.WriteByte('\n')
	return b.String()
}

// FormatContext renders a ContextSelection into Markdown suitable for model context injection.
func FormatContext(sel *ContextSelection) string {
	if sel == nil || (len(sel.Notes) == 0 && !sel.Truncated) {
		return ""
	}
	var b strings.Builder
	for _, n := range sel.Notes {
		b.WriteString(FormatNote(n))
	}
	if sel.Truncated {
		b.WriteString(fmt.Sprintf("_(Omitted %d memory note(s) due to context budget: %s)_\n",
			sel.OmittedCount, strings.Join(sel.OmittedKeys, ", ")))
	}
	return b.String()
}
