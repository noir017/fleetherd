package memory_test

import (
	"bufio"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/noir017/fleetherd/sdk/go/memory"
)

func fixedClock(start int64) func() time.Time {
	cur := start
	return func() time.Time {
		t := time.UnixMilli(cur)
		cur += 1000
		return t
	}
}

func openTestStore(t *testing.T) *memory.Store {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "plugin-data", "test-plugin")
	st, err := memory.Open(context.Background(), dir, memory.Options{
		Now: fixedClock(1_700_000_000_000),
	})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func TestOpenSecurityAndMigrations(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()

	// Refuse empty and relative dataDir.
	if _, err := memory.Open(ctx, ""); !errors.Is(err, memory.ErrInvalidDataDir) {
		t.Fatalf("expected ErrInvalidDataDir for empty path, got %v", err)
	}
	if _, err := memory.Open(ctx, "relative/path"); !errors.Is(err, memory.ErrInvalidDataDir) {
		t.Fatalf("expected ErrInvalidDataDir for relative path, got %v", err)
	}

	// Refuse invalid subdir / filename.
	if _, err := memory.Open(ctx, root, memory.Options{Subdir: "../escape"}); !errors.Is(err, memory.ErrInvalidDataDir) {
		t.Fatalf("expected ErrInvalidDataDir for subdir escape, got %v", err)
	}
	if _, err := memory.Open(ctx, root, memory.Options{FileName: "a/b.db"}); !errors.Is(err, memory.ErrInvalidDataDir) {
		t.Fatalf("expected ErrInvalidDataDir for filename slash, got %v", err)
	}

	// Refuse symlinked dataDir.
	realDir := filepath.Join(root, "real")
	if err := os.MkdirAll(realDir, 0o700); err != nil {
		t.Fatal(err)
	}
	symDir := filepath.Join(root, "sym-data")
	if err := os.Symlink(realDir, symDir); err != nil {
		t.Fatal(err)
	}
	if _, err := memory.Open(ctx, symDir); !errors.Is(err, memory.ErrSymlinkRefused) {
		t.Fatalf("expected ErrSymlinkRefused for symlink dataDir, got %v", err)
	}

	// Open valid store, verify permissions, schema version, integrity, and idempotent reopen.
	dataDir := filepath.Join(root, "plugin-data", "iter")
	st, err := memory.Open(ctx, dataDir, memory.Options{Now: fixedClock(1_700_000_000_000)})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	ver, err := st.SchemaVersion(ctx)
	if err != nil || ver != 1 {
		t.Fatalf("expected schema version 1, got %d (err=%v)", ver, err)
	}
	if err := st.IntegrityCheck(ctx); err != nil {
		t.Fatalf("IntegrityCheck: %v", err)
	}
	fi, err := os.Stat(st.DBPath())
	if err != nil {
		t.Fatal(err)
	}
	if perm := fi.Mode().Perm(); perm != 0o600 {
		t.Fatalf("expected db mode 0600, got %o", perm)
	}
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}

	// Reopen should be idempotent.
	st2, err := memory.Open(ctx, dataDir, memory.Options{Now: fixedClock(1_700_000_000_000)})
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	_ = st2.Close()

	// Tamper with migration checksum and verify reopen refuses.
	rawDB, err := sql.Open("sqlite", filepath.Join(dataDir, "memory", "memory.db"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := rawDB.ExecContext(ctx, `UPDATE schema_migrations SET checksum = 'tampered' WHERE version = 1`); err != nil {
		_ = rawDB.Close()
		t.Fatal(err)
	}
	_ = rawDB.Close()
	if _, err := memory.Open(ctx, dataDir); err == nil || !strings.Contains(err.Error(), "checksum mismatch") {
		t.Fatalf("expected checksum mismatch error, got %v", err)
	}
}

func TestSpaceIsolation(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)

	r1, err := st.Put(ctx, memory.PutInput{
		Space:          "super-agent",
		Key:            "core",
		Title:          "Super Core",
		Content:        "Super agent private note",
		Author:         memory.AuthorAgent,
		Source:         memory.Source{Kind: "message", Ref: "msg:#100"},
		IdempotencyKey: "same-idem-key",
	})
	if err != nil {
		t.Fatalf("Put space1: %v", err)
	}
	r2, err := st.Put(ctx, memory.PutInput{
		Space:          "iter:alpha",
		Key:            "core",
		Title:          "Iter Core",
		Content:        "Iteration alpha private note",
		Author:         memory.AuthorAgent,
		Source:         memory.Source{Kind: "retrospective", Ref: "run:#1"},
		IdempotencyKey: "same-idem-key",
	})
	if err != nil {
		t.Fatalf("Put space2 with same key & idem key: %v", err)
	}
	if r1.Note.Content == r2.Note.Content {
		t.Fatal("notes in different spaces collided")
	}

	got1, err := st.Get(ctx, "super-agent", "core")
	if err != nil || got1.Content != "Super agent private note" {
		t.Fatalf("unexpected space1 note: %+v, err=%v", got1, err)
	}
	got2, err := st.Get(ctx, "iter:alpha", "core")
	if err != nil || got2.Content != "Iteration alpha private note" {
		t.Fatalf("unexpected space2 note: %+v, err=%v", got2, err)
	}

	// Search in space1 must never see space2.
	searchRes, err := st.Search(ctx, memory.SearchOptions{Space: "super-agent", Query: "alpha"})
	if err != nil || searchRes.Total != 0 {
		t.Fatalf("space isolation leaked in Search: total=%d err=%v", searchRes.Total, err)
	}

	// Context selection in space1 must only return space1 notes.
	sel, err := st.SelectForContext(ctx, memory.ContextOptions{Space: "super-agent", MaxBytes: 4096})
	if err != nil || len(sel.Notes) != 1 || sel.Notes[0].Space != "super-agent" {
		t.Fatalf("space isolation leaked in SelectForContext: %+v err=%v", sel, err)
	}

	// Deleting in space2 must not affect space1.
	if _, err := st.Delete(ctx, "iter:alpha", "core", memory.MutationOptions{Author: memory.AuthorAgent}); err != nil {
		t.Fatalf("Delete space2: %v", err)
	}
	if _, err := st.Get(ctx, "iter:alpha", "core"); !errors.Is(err, memory.ErrNotFound) {
		t.Fatalf("expected ErrNotFound in space2, got %v", err)
	}
	if _, err := st.Get(ctx, "super-agent", "core"); err != nil {
		t.Fatalf("space1 note was affected by space2 delete: %v", err)
	}

	spaces, err := st.ListSpaces(ctx)
	if err != nil || len(spaces) != 1 || spaces[0] != "super-agent" {
		t.Fatalf("unexpected ListSpaces: %v err=%v", spaces, err)
	}
}

func TestHumanOwnershipProtection(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)

	// 1. Human creates a note -> agent cannot overwrite, archive, or delete it.
	res, err := st.Put(ctx, memory.PutInput{
		Space:   "iter:1",
		Key:     "direction-rule",
		Title:   "Hard Rule",
		Content: "Never drop database tables without approval.",
		Author:  memory.AuthorHuman,
		Source:  memory.Source{Kind: "human", Ref: "webui"},
	})
	if err != nil {
		t.Fatalf("human Put: %v", err)
	}
	if !res.Note.HumanProtected {
		t.Fatal("expected HumanProtected=true on human-created note")
	}

	// Agent overwrite refused even with exact ExpectedVersion.
	if _, err := st.Put(ctx, memory.PutInput{
		Space:           "iter:1",
		Key:             "direction-rule",
		Content:         "Agent trying to overwrite",
		Author:          memory.AuthorAgent,
		Source:          memory.Source{Kind: "agent"},
		ExpectedVersion: memory.VersionPtr(1),
	}); !errors.Is(err, memory.ErrHumanOwned) {
		t.Fatalf("expected ErrHumanOwned on agent Put, got %v", err)
	}
	if _, err := st.Archive(ctx, "iter:1", "direction-rule", memory.MutationOptions{Author: memory.AuthorAgent}); !errors.Is(err, memory.ErrHumanOwned) {
		t.Fatalf("expected ErrHumanOwned on agent Archive, got %v", err)
	}
	if _, err := st.Delete(ctx, "iter:1", "direction-rule", memory.MutationOptions{Author: memory.AuthorAgent}); !errors.Is(err, memory.ErrHumanOwned) {
		t.Fatalf("expected ErrHumanOwned on agent Delete, got %v", err)
	}

	// Verify note was untouched.
	got, err := st.Get(ctx, "iter:1", "direction-rule")
	if err != nil || got.Version != 1 || got.Content != "Never drop database tables without approval." {
		t.Fatalf("human note was mutated: %+v err=%v", got, err)
	}

	// 2. Agent creates a note -> agent can edit -> human edits -> agent is now blocked.
	aRes, err := st.Put(ctx, memory.PutInput{
		Space:   "iter:1",
		Key:     "lesson/build",
		Content: "Initial agent note",
		Author:  memory.AuthorAgent,
		Source:  memory.Source{Kind: "task", Ref: "I01"},
	})
	if err != nil || aRes.Note.HumanProtected {
		t.Fatalf("expected agent note HumanProtected=false, got %+v err=%v", aRes, err)
	}
	aRes2, err := st.Put(ctx, memory.PutInput{
		Space:           "iter:1",
		Key:             "lesson/build",
		Content:         "Agent refined note",
		Author:          memory.AuthorAgent,
		Source:          memory.Source{Kind: "task", Ref: "I02"},
		ExpectedVersion: memory.VersionPtr(1),
	})
	if err != nil || aRes2.Note.Version != 2 {
		t.Fatalf("agent update failed: %+v err=%v", aRes2, err)
	}
	// Human edits the agent's note -> now human-protected.
	hRes, err := st.Put(ctx, memory.PutInput{
		Space:           "iter:1",
		Key:             "lesson/build",
		Content:         "Human corrected note",
		Author:          memory.AuthorHuman,
		Source:          memory.Source{Kind: "human", Ref: "webui"},
		ExpectedVersion: memory.VersionPtr(2),
	})
	if err != nil || !hRes.Note.HumanProtected || hRes.Note.Version != 3 {
		t.Fatalf("human edit failed: %+v err=%v", hRes, err)
	}
	// Agent is now refused.
	if _, err := st.Put(ctx, memory.PutInput{
		Space:           "iter:1",
		Key:             "lesson/build",
		Content:         "Agent sneaking back",
		Author:          memory.AuthorAgent,
		Source:          memory.Source{Kind: "agent"},
		ExpectedVersion: memory.VersionPtr(3),
	}); !errors.Is(err, memory.ErrHumanOwned) {
		t.Fatalf("expected ErrHumanOwned after human edit, got %v", err)
	}

	// Agent cannot pass UnlockForAgent.
	if _, err := st.Put(ctx, memory.PutInput{
		Space:          "iter:1",
		Key:            "lesson/build",
		Content:        "hack",
		Author:         memory.AuthorAgent,
		Source:         memory.Source{Kind: "agent"},
		UnlockForAgent: true,
	}); !errors.Is(err, memory.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput when agent sets UnlockForAgent, got %v", err)
	}

	// Human can explicitly unlock for agent.
	uRes, err := st.Put(ctx, memory.PutInput{
		Space:           "iter:1",
		Key:             "lesson/build",
		Content:         "Unlocked for agent maintenance",
		Author:          memory.AuthorHuman,
		Source:          memory.Source{Kind: "human"},
		ExpectedVersion: memory.VersionPtr(3),
		UnlockForAgent:  true,
	})
	if err != nil || uRes.Note.HumanProtected {
		t.Fatalf("expected human unlock to clear HumanProtected, got %+v err=%v", uRes, err)
	}
	if _, err := st.Put(ctx, memory.PutInput{
		Space:           "iter:1",
		Key:             "lesson/build",
		Content:         "Agent update after explicit unlock",
		Author:          memory.AuthorAgent,
		Source:          memory.Source{Kind: "agent"},
		ExpectedVersion: memory.VersionPtr(4),
	}); err != nil {
		t.Fatalf("expected agent update to succeed after unlock, got %v", err)
	}
}

func TestVersionConflictAndValidation(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)

	// Invalid inputs.
	badKeys := []string{"", "  ", "../escape", "a/../b", "/leading", "trailing/", `a\b`, "a//b", "has\x00nul"}
	for _, k := range badKeys {
		if _, err := st.Put(ctx, memory.PutInput{
			Space:   "s1",
			Key:     k,
			Content: "body",
			Author:  memory.AuthorAgent,
			Source:  memory.Source{Kind: "agent"},
		}); !errors.Is(err, memory.ErrInvalidInput) {
			t.Fatalf("key %q: expected ErrInvalidInput, got %v", k, err)
		}
	}
	// Missing source.kind.
	if _, err := st.Put(ctx, memory.PutInput{
		Space:   "s1",
		Key:     "k1",
		Content: "body",
		Author:  memory.AuthorAgent,
	}); !errors.Is(err, memory.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for missing source.kind, got %v", err)
	}

	// Create-only with ExpectedVersion=1 on missing note fails.
	if _, err := st.Put(ctx, memory.PutInput{
		Space:           "s1",
		Key:             "k1",
		Content:         "v1",
		Author:          memory.AuthorHuman,
		Source:          memory.Source{Kind: "human"},
		ExpectedVersion: memory.VersionPtr(1),
	}); !errors.Is(err, memory.ErrVersionConflict) {
		t.Fatalf("expected ErrVersionConflict, got %v", err)
	}

	// Create-only with ExpectedVersion=0 succeeds.
	r1, err := st.Put(ctx, memory.PutInput{
		Space:           "s1",
		Key:             "k1",
		Content:         "v1",
		Author:          memory.AuthorHuman,
		Source:          memory.Source{Kind: "human", Ref: "edit-1"},
		ExpectedVersion: memory.VersionPtr(0),
	})
	if err != nil || !r1.Created || r1.Note.Version != 1 {
		t.Fatalf("create failed: %+v err=%v", r1, err)
	}

	// Second create-only with ExpectedVersion=0 fails.
	if _, err := st.Put(ctx, memory.PutInput{
		Space:           "s1",
		Key:             "k1",
		Content:         "v1-dup",
		Author:          memory.AuthorHuman,
		Source:          memory.Source{Kind: "human"},
		ExpectedVersion: memory.VersionPtr(0),
	}); !errors.Is(err, memory.ErrVersionConflict) {
		t.Fatalf("expected ErrVersionConflict on duplicate create-only, got %v", err)
	}

	// Update to v2.
	if _, err := st.Put(ctx, memory.PutInput{
		Space:           "s1",
		Key:             "k1",
		Content:         "v2",
		Author:          memory.AuthorHuman,
		Source:          memory.Source{Kind: "human", Ref: "edit-2"},
		ExpectedVersion: memory.VersionPtr(1),
	}); err != nil {
		t.Fatalf("update v1->v2: %v", err)
	}

	// Stale update with ExpectedVersion=1 fails.
	if _, err := st.Put(ctx, memory.PutInput{
		Space:           "s1",
		Key:             "k1",
		Content:         "stale",
		Author:          memory.AuthorHuman,
		Source:          memory.Source{Kind: "human"},
		ExpectedVersion: memory.VersionPtr(1),
	}); !errors.Is(err, memory.ErrVersionConflict) {
		t.Fatalf("expected ErrVersionConflict on stale update, got %v", err)
	}
	// Stale archive fails.
	if _, err := st.Archive(ctx, "s1", "k1", memory.MutationOptions{
		Author:          memory.AuthorHuman,
		ExpectedVersion: memory.VersionPtr(1),
	}); !errors.Is(err, memory.ErrVersionConflict) {
		t.Fatalf("expected ErrVersionConflict on stale archive, got %v", err)
	}
	// Stale delete fails.
	if _, err := st.Delete(ctx, "s1", "k1", memory.MutationOptions{
		Author:          memory.AuthorHuman,
		ExpectedVersion: memory.VersionPtr(1),
	}); !errors.Is(err, memory.ErrVersionConflict) {
		t.Fatalf("expected ErrVersionConflict on stale delete, got %v", err)
	}
}

func TestIdempotencyDeduplication(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)

	// Duplicate Put create with same IdempotencyKey executes only once.
	in := memory.PutInput{
		Space:           "iter:42",
		Key:             "decision/sqlite",
		Title:           "SQLite Choice",
		Content:         "Use modernc.org/sqlite with CGO_ENABLED=0.",
		Author:          memory.AuthorAgent,
		Source:          memory.Source{Kind: "decision", Ref: "I37"},
		ExpectedVersion: memory.VersionPtr(0),
		IdempotencyKey:  "req-create-1",
	}
	first, err := st.Put(ctx, in)
	if err != nil || !first.Created || first.Deduplicated || first.Note.Version != 1 {
		t.Fatalf("first Put: %+v err=%v", first, err)
	}
	second, err := st.Put(ctx, in)
	if err != nil || !second.Deduplicated || second.Note.Version != 1 {
		t.Fatalf("second Put should be deduplicated at v1: %+v err=%v", second, err)
	}

	// Duplicate Put update with ExpectedVersion=1 should NOT fail with ErrVersionConflict on retry.
	upd := memory.PutInput{
		Space:           "iter:42",
		Key:             "decision/sqlite",
		Title:           "SQLite Choice",
		Content:         "Use modernc.org/sqlite with WAL + FULL.",
		Author:          memory.AuthorAgent,
		Source:          memory.Source{Kind: "decision", Ref: "I37"},
		ExpectedVersion: memory.VersionPtr(1),
		IdempotencyKey:  "req-update-1",
	}
	u1, err := st.Put(ctx, upd)
	if err != nil || u1.Deduplicated || u1.Note.Version != 2 {
		t.Fatalf("first update: %+v err=%v", u1, err)
	}
	u2, err := st.Put(ctx, upd)
	if err != nil || !u2.Deduplicated || u2.Note.Version != 2 {
		t.Fatalf("retry update should be deduplicated at v2: %+v err=%v", u2, err)
	}

	// Reusing IdempotencyKey with different payload must fail with ErrIdempotencyConflict.
	conflictIn := upd
	conflictIn.Content = "Different content"
	if _, err := st.Put(ctx, conflictIn); !errors.Is(err, memory.ErrIdempotencyConflict) {
		t.Fatalf("expected ErrIdempotencyConflict, got %v", err)
	}

	// Verify exact revision count == 2 (create + update, no duplicates).
	revs, err := st.ListRevisions(ctx, "iter:42", "decision/sqlite", 10)
	if err != nil || len(revs) != 2 {
		t.Fatalf("expected exactly 2 revisions, got %d (err=%v)", len(revs), err)
	}

	// Duplicate Archive with IdempotencyKey.
	archOpts := memory.MutationOptions{
		Author:          memory.AuthorAgent,
		ExpectedVersion: memory.VersionPtr(2),
		IdempotencyKey:  "req-arch-1",
	}
	a1, err := st.Archive(ctx, "iter:42", "decision/sqlite", archOpts)
	if err != nil || a1.Deduplicated || !a1.Note.Archived || a1.Note.Version != 3 {
		t.Fatalf("first Archive: %+v err=%v", a1, err)
	}
	a2, err := st.Archive(ctx, "iter:42", "decision/sqlite", archOpts)
	if err != nil || !a2.Deduplicated || a2.Note.Version != 3 {
		t.Fatalf("second Archive should be deduplicated at v3: %+v err=%v", a2, err)
	}

	// Duplicate Delete with IdempotencyKey.
	delOpts := memory.MutationOptions{
		Author:          memory.AuthorAgent,
		ExpectedVersion: memory.VersionPtr(3),
		IdempotencyKey:  "req-del-1",
	}
	d1, err := st.Delete(ctx, "iter:42", "decision/sqlite", delOpts)
	if err != nil || d1.Deduplicated || d1.Version != 4 {
		t.Fatalf("first Delete: %+v err=%v", d1, err)
	}
	d2, err := st.Delete(ctx, "iter:42", "decision/sqlite", delOpts)
	if err != nil || !d2.Deduplicated || d2.Version != 4 {
		t.Fatalf("second Delete should be deduplicated at v4: %+v err=%v", d2, err)
	}
}

func TestContextBudgetSelectionAndFormatting(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)

	// Invalid budget rejected.
	if _, err := st.SelectForContext(ctx, memory.ContextOptions{Space: "s1", MaxBytes: 0}); !errors.Is(err, memory.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for MaxBytes=0, got %v", err)
	}

	notes := []memory.PutInput{
		{
			Space:    "s1",
			Key:      "agent-low",
			Category: "lesson",
			Content:  "Low priority agent note.",
			Priority: 1,
			Author:   memory.AuthorAgent,
			Source:   memory.Source{Kind: "task", Ref: "T1"},
		},
		{
			Space:    "s1",
			Key:      "human-constraint",
			Title:    "Constraint",
			Category: "constraint",
			Content:  "Human written constraint.",
			Priority: 0,
			Author:   memory.AuthorHuman,
			Source:   memory.Source{Kind: "human", Ref: "webui", Note: "Operator set"},
		},
		{
			Space:    "s1",
			Key:      "pinned-core",
			Title:    "Core",
			Category: "core",
			Content:  "Always-first core memory.",
			Pinned:   true,
			Author:   memory.AuthorAgent,
			Source:   memory.Source{Kind: "system"},
		},
		{
			Space:    "s1",
			Key:      "huge-note",
			Category: "lesson",
			Content:  strings.Repeat("x", 1000),
			Priority: 5,
			Author:   memory.AuthorAgent,
			Source:   memory.Source{Kind: "task", Ref: "T2"},
		},
		{
			Space:    "s1",
			Key:      "archived-note",
			Category: "lesson",
			Content:  "Should not appear.",
			Pinned:   true,
			Author:   memory.AuthorAgent,
			Source:   memory.Source{Kind: "task", Ref: "T3"},
		},
	}
	for _, n := range notes {
		if _, err := st.Put(ctx, n); err != nil {
			t.Fatalf("Put %s: %v", n.Key, err)
		}
	}
	if _, err := st.Archive(ctx, "s1", "archived-note", memory.MutationOptions{Author: memory.AuthorAgent}); err != nil {
		t.Fatal(err)
	}

	// Budget large enough for pinned-core, human-constraint, and agent-low, but NOT huge-note.
	sel, err := st.SelectForContext(ctx, memory.ContextOptions{
		Space:    "s1",
		MaxBytes: 400,
	})
	if err != nil {
		t.Fatalf("SelectForContext: %v", err)
	}
	if sel.TotalMatched != 4 {
		t.Fatalf("expected 4 active notes matched, got %d", sel.TotalMatched)
	}
	if !sel.Truncated || sel.OmittedCount != 1 || len(sel.OmittedKeys) != 1 || sel.OmittedKeys[0] != "huge-note" {
		t.Fatalf("expected huge-note omitted, got truncated=%v omitted=%v", sel.Truncated, sel.OmittedKeys)
	}
	if sel.TotalBytes > 400 {
		t.Fatalf("TotalBytes %d exceeded MaxBytes 400", sel.TotalBytes)
	}
	if len(sel.Notes) != 3 {
		t.Fatalf("expected 3 selected notes, got %d", len(sel.Notes))
	}
	// Verify deterministic priority order: pinned-core -> human-constraint -> agent-low.
	wantOrder := []string{"pinned-core", "human-constraint", "agent-low"}
	for i, want := range wantOrder {
		if sel.Notes[i].Key != want {
			t.Fatalf("index %d: got key %q, want %q", i, sel.Notes[i].Key, want)
		}
	}

	rendered := memory.FormatContext(sel)
	if !strings.Contains(rendered, "Omitted 1 memory note(s)") || !strings.Contains(rendered, "huge-note") {
		t.Fatalf("FormatContext missing truncation notice:\n%s", rendered)
	}

	// MaxItems cap.
	selCap, err := st.SelectForContext(ctx, memory.ContextOptions{
		Space:    "s1",
		MaxBytes: 10000,
		MaxItems: 2,
	})
	if err != nil || len(selCap.Notes) != 2 || !selCap.Truncated || selCap.OmittedCount != 2 {
		t.Fatalf("MaxItems cap failed: %+v err=%v", selCap, err)
	}
}

func TestSearchListArchiveAndRestore(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)

	items := []memory.PutInput{
		{
			Space:    "iter:9",
			Key:      "rejection/vector-db",
			Title:    "否决向量库",
			Category: "rejection",
			Tags:     []string{"memory", "architecture"},
			Content:  "方案求简单，不做向量检索。",
			Author:   memory.AuthorHuman,
			Source:   memory.Source{Kind: "message", Ref: "msg:#721263", Note: "用户明确要求"},
		},
		{
			Space:    "iter:9",
			Key:      "decision/go-module",
			Title:    "Independent Go Module",
			Category: "decision",
			Tags:     []string{"go", "memory"},
			Content:  "Keep sdk/go zero-dependency by placing memory in sdk/go/memory.",
			Author:   memory.AuthorAgent,
			Source:   memory.Source{Kind: "task", Ref: "I37"},
		},
		{
			Space:    "iter:9",
			Key:      "open/ci-hook",
			Title:    "CI Script Hook",
			Category: "open-question",
			Tags:     []string{"ci"},
			Content:  "Add sdk/go/memory to test-sdk.mjs in E2.",
			Author:   memory.AuthorAgent,
			Source:   memory.Source{Kind: "task", Ref: "I37"},
		},
	}
	for _, it := range items {
		if _, err := st.Put(ctx, it); err != nil {
			t.Fatalf("Put %s: %v", it.Key, err)
		}
	}

	// Chinese search + source_ref search.
	rZh, err := st.Search(ctx, memory.SearchOptions{Space: "iter:9", Query: "向量 721263"})
	if err != nil || rZh.Total != 1 || rZh.Notes[0].Key != "rejection/vector-db" {
		t.Fatalf("Chinese/source search failed: %+v err=%v", rZh, err)
	}

	// Case-insensitive ASCII search.
	rEn, err := st.Search(ctx, memory.SearchOptions{Space: "iter:9", Query: "ZERO-DEPENDENCY sdk/go"})
	if err != nil || rEn.Total != 1 || rEn.Notes[0].Key != "decision/go-module" {
		t.Fatalf("English search failed: %+v err=%v", rEn, err)
	}

	// Pagination + tag filter.
	p1, err := st.List(ctx, memory.ListOptions{Space: "iter:9", Tag: "memory", Limit: 1, Offset: 0})
	if err != nil || p1.Total != 2 || len(p1.Notes) != 1 || !p1.HasMore {
		t.Fatalf("page 1 failed: %+v err=%v", p1, err)
	}
	p2, err := st.List(ctx, memory.ListOptions{Space: "iter:9", Tag: "memory", Limit: 1, Offset: 1})
	if err != nil || len(p2.Notes) != 1 || p2.HasMore {
		t.Fatalf("page 2 failed: %+v err=%v", p2, err)
	}

	// Archive hides from default List/Search, Restore brings back.
	if _, err := st.Archive(ctx, "iter:9", "open/ci-hook", memory.MutationOptions{Author: memory.AuthorAgent}); err != nil {
		t.Fatal(err)
	}
	lActive, err := st.List(ctx, memory.ListOptions{Space: "iter:9"})
	if err != nil || lActive.Total != 2 {
		t.Fatalf("expected 2 active notes, got %d err=%v", lActive.Total, err)
	}
	lAll, err := st.List(ctx, memory.ListOptions{Space: "iter:9", IncludeArchived: true})
	if err != nil || lAll.Total != 3 {
		t.Fatalf("expected 3 total notes with archived, got %d err=%v", lAll.Total, err)
	}
	if _, err := st.Restore(ctx, "iter:9", "open/ci-hook", memory.MutationOptions{Author: memory.AuthorAgent}); err != nil {
		t.Fatal(err)
	}
	lAfterRestore, err := st.List(ctx, memory.ListOptions{Space: "iter:9"})
	if err != nil || lAfterRestore.Total != 3 {
		t.Fatalf("expected 3 active notes after restore, got %d err=%v", lAfterRestore.Total, err)
	}
}

func TestTransactionRollbackOnErrorAndPanic(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)

	// Error mid-transaction rolls back completely.
	boom := errors.New("simulated failure")
	err := st.WithTx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `
			INSERT INTO memory_notes (
				space, note_key, title, category, tags_json, content,
				pinned, priority, archived, version,
				created_by, created_by_id, updated_by, updated_by_id, human_protected,
				source_kind, source_ref, source_note, created_at, updated_at, archived_at
			) VALUES ('s1', 'half-written', 't', '', '[]', 'body', 0, 0, 0, 1, 'agent', '', 'agent', '', 0, 'agent', '', '', 1, 1, 0)`)
		if err != nil {
			return err
		}
		return boom
	})
	if !errors.Is(err, boom) {
		t.Fatalf("expected boom error, got %v", err)
	}
	if _, err := st.Get(ctx, "s1", "half-written"); !errors.Is(err, memory.ErrNotFound) {
		t.Fatalf("rolled-back note should not exist, got %v", err)
	}

	// Panic mid-transaction rolls back completely.
	func() {
		defer func() { _ = recover() }()
		_ = st.WithTx(ctx, func(tx *sql.Tx) error {
			_, _ = tx.ExecContext(ctx, `
				INSERT INTO memory_notes (
					space, note_key, title, category, tags_json, content,
					pinned, priority, archived, version,
					created_by, created_by_id, updated_by, updated_by_id, human_protected,
					source_kind, source_ref, source_note, created_at, updated_at, archived_at
				) VALUES ('s1', 'panic-written', 't', '', '[]', 'body', 0, 0, 0, 1, 'agent', '', 'agent', '', 0, 'agent', '', '', 1, 1, 0)`)
			panic("simulated crash")
		})
	}()
	if _, err := st.Get(ctx, "s1", "panic-written"); !errors.Is(err, memory.ErrNotFound) {
		t.Fatalf("panicked note should not exist, got %v", err)
	}
}

// TestCrashMidWriteSubprocess kills a child process with SIGKILL while it holds an uncommitted
// write transaction, then verifies the reopened database passes IntegrityCheck, retains all
// committed notes, and discards the uncommitted half-write.
func TestCrashMidWriteSubprocess(t *testing.T) {
	if os.Getenv("MEMORY_CRASH_HELPER") == "1" {
		runCrashHelper()
		return
	}

	dataDir := filepath.Join(t.TempDir(), "crash-data")
	cmd := exec.Command(os.Args[0], "-test.run=^TestCrashMidWriteSubprocess$")
	cmd.Env = append(os.Environ(),
		"MEMORY_CRASH_HELPER=1",
		"MEMORY_CRASH_DATADIR="+dataDir,
	)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatalf("start helper: %v", err)
	}

	scanner := bufio.NewScanner(stdout)
	if !scanner.Scan() || scanner.Text() != "READY_TO_KILL" {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		t.Fatalf("helper did not signal READY_TO_KILL (got %q, err=%v)", scanner.Text(), scanner.Err())
	}

	// Hard kill mid-transaction.
	if err := cmd.Process.Kill(); err != nil {
		t.Fatalf("SIGKILL helper: %v", err)
	}
	_ = cmd.Wait()

	// Reopen database and verify integrity + committed state.
	ctx := context.Background()
	st, err := memory.Open(ctx, dataDir)
	if err != nil {
		t.Fatalf("reopen after SIGKILL: %v", err)
	}
	defer func() { _ = st.Close() }()

	if err := st.IntegrityCheck(ctx); err != nil {
		t.Fatalf("IntegrityCheck after SIGKILL failed: %v", err)
	}
	got, err := st.Get(ctx, "crash-space", "committed")
	if err != nil || got.Content != "safe before kill" {
		t.Fatalf("committed note lost after SIGKILL: %+v err=%v", got, err)
	}
	if _, err := st.Get(ctx, "crash-space", "uncommitted"); !errors.Is(err, memory.ErrNotFound) {
		t.Fatalf("uncommitted note survived SIGKILL: %v", err)
	}
}

func runCrashHelper() {
	ctx := context.Background()
	dataDir := os.Getenv("MEMORY_CRASH_DATADIR")
	st, err := memory.Open(ctx, dataDir)
	if err != nil {
		fmt.Fprintf(os.Stderr, "helper open: %v\n", err)
		os.Exit(2)
	}
	if _, err := st.Put(ctx, memory.PutInput{
		Space:   "crash-space",
		Key:     "committed",
		Content: "safe before kill",
		Author:  memory.AuthorAgent,
		Source:  memory.Source{Kind: "agent"},
	}); err != nil {
		fmt.Fprintf(os.Stderr, "helper put: %v\n", err)
		os.Exit(3)
	}

	_ = st.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO memory_notes (
				space, note_key, title, category, tags_json, content,
				pinned, priority, archived, version,
				created_by, created_by_id, updated_by, updated_by_id, human_protected,
				source_kind, source_ref, source_note, created_at, updated_at, archived_at
			) VALUES ('crash-space', 'uncommitted', 'partial', '', '[]', 'must roll back', 0, 0, 0, 1, 'agent', '', 'agent', '', 0, 'agent', '', '', 1, 1, 0)`); err != nil {
			fmt.Fprintf(os.Stderr, "helper tx insert: %v\n", err)
			os.Exit(4)
		}
		fmt.Println("READY_TO_KILL")
		time.Sleep(30 * time.Second)
		return nil
	})
}

func TestPurgeSpaceIsolatesSpacesAndIsIdempotent(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)

	if _, err := st.Put(ctx, memory.PutInput{
		Space:          "iter:a",
		Key:            "k1",
		Content:        "alpha note",
		Author:         memory.AuthorHuman,
		Source:         memory.Source{Kind: "human"},
		IdempotencyKey: "idem-a-1",
	}); err != nil {
		t.Fatalf("put iter:a k1: %v", err)
	}
	if _, err := st.Put(ctx, memory.PutInput{
		Space:   "iter:a",
		Key:     "k2",
		Content: "alpha note 2",
		Author:  memory.AuthorAgent,
		Source:  memory.Source{Kind: "task", Ref: "t1"},
	}); err != nil {
		t.Fatalf("put iter:a k2: %v", err)
	}
	if _, err := st.Put(ctx, memory.PutInput{
		Space:          "iter:b",
		Key:            "k1",
		Content:        "beta note",
		Author:         memory.AuthorHuman,
		Source:         memory.Source{Kind: "human"},
		IdempotencyKey: "idem-b-1",
	}); err != nil {
		t.Fatalf("put iter:b k1: %v", err)
	}

	if _, err := st.PurgeSpace(ctx, ""); !errors.Is(err, memory.ErrInvalidInput) {
		t.Fatalf("empty space err = %v, want ErrInvalidInput", err)
	}

	res, err := st.PurgeSpace(ctx, "iter:a")
	if err != nil {
		t.Fatalf("PurgeSpace iter:a: %v", err)
	}
	if res.NotesDeleted != 2 || res.RevisionsDeleted != 2 || res.IdempotencyDeleted != 1 {
		t.Fatalf("unexpected purge counts: %+v", res)
	}

	// Purged space is empty (notes & revisions).
	if _, err := st.Get(ctx, "iter:a", "k1"); !errors.Is(err, memory.ErrNotFound) {
		t.Fatalf("get purged note err = %v, want ErrNotFound", err)
	}
	revs, err := st.ListRevisions(ctx, "iter:a", "k1", 10)
	if err != nil || len(revs) != 0 {
		t.Fatalf("revs after purge = %d, err = %v; want 0", len(revs), err)
	}

	// Other space is completely untouched.
	bNote, err := st.Get(ctx, "iter:b", "k1")
	if err != nil || bNote.Content != "beta note" {
		t.Fatalf("iter:b affected by purge: note=%+v err=%v", bNote, err)
	}

	// Re-purging is idempotent.
	res2, err := st.PurgeSpace(ctx, "iter:a")
	if err != nil {
		t.Fatalf("second PurgeSpace: %v", err)
	}
	if res2.NotesDeleted != 0 || res2.RevisionsDeleted != 0 || res2.IdempotencyDeleted != 0 {
		t.Fatalf("second purge expected zero counts, got %+v", res2)
	}
}
