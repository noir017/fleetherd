package memory

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

const (
	defaultSubdirName = "memory"
	defaultDBFileName = "memory.db"
)

// Options configures Store behavior.
type Options struct {
	// Now overrides the wall clock (useful for deterministic tests).
	Now func() time.Time
	// Subdir overrides the subdirectory created under dataDir (default "memory").
	Subdir string
	// FileName overrides the SQLite database file name (default "memory.db").
	FileName string
}

// Store owns an isolated SQLite database for multi-space Markdown memories.
type Store struct {
	db      *sql.DB
	dataDir string
	dbPath  string
	now     func() time.Time
}

// Open initializes the isolated SQLite database inside <dataDir>/memory/memory.db.
// It refuses empty/relative paths and symlinks at dataDir, the store subdirectory, or the DB file.
func Open(ctx context.Context, dataDir string, opts ...Options) (*Store, error) {
	if strings.TrimSpace(dataDir) == "" || !filepath.IsAbs(dataDir) {
		return nil, fmt.Errorf("%w: dataDir must be a non-empty absolute path", ErrInvalidDataDir)
	}
	cleanDir := filepath.Clean(dataDir)

	subdir := defaultSubdirName
	fileName := defaultDBFileName
	nowFn := time.Now
	if len(opts) > 0 {
		if opts[0].Now != nil {
			nowFn = opts[0].Now
		}
		if strings.TrimSpace(opts[0].Subdir) != "" {
			subdir = strings.TrimSpace(opts[0].Subdir)
		}
		if strings.TrimSpace(opts[0].FileName) != "" {
			fileName = strings.TrimSpace(opts[0].FileName)
		}
	}
	if err := validatePathComponent(subdir); err != nil {
		return nil, fmt.Errorf("%w: invalid subdir %q", ErrInvalidDataDir, subdir)
	}
	if err := validatePathComponent(fileName); err != nil {
		return nil, fmt.Errorf("%w: invalid file name %q", ErrInvalidDataDir, fileName)
	}

	if err := ensureDirNoSymlink(cleanDir); err != nil {
		return nil, err
	}
	storeDir := filepath.Join(cleanDir, subdir)
	if err := ensureDirNoSymlink(storeDir); err != nil {
		return nil, err
	}
	dbPath := filepath.Join(storeDir, fileName)
	if err := refuseSymlinkIfExists(dbPath); err != nil {
		return nil, err
	}

	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return nil, fmt.Errorf("open sqlite %s: %w", dbPath, err)
	}
	// Single connection serializes writes in-process and keeps PRAGMAs consistent.
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)

	if err := configurePragmas(ctx, db); err != nil {
		_ = db.Close()
		return nil, err
	}
	if err := os.Chmod(dbPath, 0o600); err != nil && !errors.Is(err, os.ErrNotExist) {
		_ = db.Close()
		return nil, fmt.Errorf("chmod sqlite db: %w", err)
	}

	s := &Store{
		db:      db,
		dataDir: cleanDir,
		dbPath:  dbPath,
		now:     nowFn,
	}
	if err := s.migrate(ctx); err != nil {
		_ = db.Close()
		return nil, err
	}
	return s, nil
}

func configurePragmas(ctx context.Context, db *sql.DB) error {
	pragmas := []string{
		"PRAGMA busy_timeout = 5000", // first: the next ones may have to wait for whoever is in the file, too
		"PRAGMA foreign_keys = ON",
		"PRAGMA journal_mode = WAL",
		"PRAGMA synchronous = FULL",
	}
	for _, p := range pragmas {
		if _, err := db.ExecContext(ctx, p); err != nil {
			return fmt.Errorf("exec %q: %w", p, err)
		}
	}
	return nil
}

func validatePathComponent(name string) error {
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, `/\`) || strings.ContainsRune(name, '\x00') {
		return ErrInvalidDataDir
	}
	return nil
}

func ensureDirNoSymlink(dir string) error {
	fi, err := os.Lstat(dir)
	if err == nil {
		if fi.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("%w: %s", ErrSymlinkRefused, dir)
		}
		if !fi.IsDir() {
			return fmt.Errorf("%w: %s is not a directory", ErrInvalidDataDir, dir)
		}
		return os.Chmod(dir, 0o700)
	}
	if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("lstat %s: %w", dir, err)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("mkdir %s: %w", dir, err)
	}
	return os.Chmod(dir, 0o700)
}

func refuseSymlinkIfExists(p string) error {
	fi, err := os.Lstat(p)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("lstat %s: %w", p, err)
	}
	if fi.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("%w: %s", ErrSymlinkRefused, p)
	}
	return nil
}

// DBPath returns the path to the SQLite database file.
func (s *Store) DBPath() string { return s.dbPath }

// DataDir returns the plugin data directory bound to this store.
func (s *Store) DataDir() string { return s.dataDir }

// NowMs returns the current timestamp in Unix milliseconds using the store's clock.
func (s *Store) NowMs() int64 { return s.now().UnixMilli() }

// Close closes the underlying SQLite database connection.
func (s *Store) Close() error {
	if s == nil || s.db == nil {
		return nil
	}
	return s.db.Close()
}

// IntegrityCheck runs SQLite's PRAGMA quick_check and returns an error if the database is damaged.
func (s *Store) IntegrityCheck(ctx context.Context) error {
	var result string
	if err := s.db.QueryRowContext(ctx, `PRAGMA quick_check`).Scan(&result); err != nil {
		return fmt.Errorf("sqlite quick_check: %w", err)
	}
	if result != "ok" {
		return fmt.Errorf("sqlite quick_check failed: %s", result)
	}
	return nil
}

// WithTx executes fn inside a SQLite transaction, rolling back on error or panic.
func (s *Store) WithTx(ctx context.Context, fn func(tx *sql.Tx) error) (err error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin tx: %w", err)
	}
	defer func() {
		if r := recover(); r != nil {
			_ = tx.Rollback()
			panic(r)
		}
		if err != nil {
			_ = tx.Rollback()
		}
	}()
	if err = fn(tx); err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return fmt.Errorf("commit tx: %w", err)
	}
	return nil
}
