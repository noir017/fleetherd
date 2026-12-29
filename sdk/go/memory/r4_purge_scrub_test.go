package memory

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"testing"
)

func TestR4PurgeSpaceScrubsPlaintextFromDisk(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "memory.db")
	st, err := Open(ctx, dbPath)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	secret := "SUPER_UNIQUE_SECRET_MEMORY_TOKEN_987654321"
	if _, err := st.Put(ctx, PutInput{
		Space:    "iter-scrub",
		Key:      "note-1",
		Title:    "Secret Title",
		Content:  secret,
		Category: "note",
		Author:   AuthorHuman,
		AuthorID: "owner",
		Source:   Source{Kind: "human_ui", Ref: "test"},
	}); err != nil {
		t.Fatalf("Put: %v", err)
	}

	if _, err := st.PurgeSpace(ctx, "iter-scrub"); err != nil {
		t.Fatalf("PurgeSpace: %v", err)
	}

	for _, name := range []string{"memory.db", "memory.db-wal", "memory.db-shm"} {
		p := filepath.Join(dir, name)
		data, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		if bytes.Contains(data, []byte(secret)) {
			t.Fatalf("deleted memory plaintext still present in %s on disk", name)
		}
	}
}
