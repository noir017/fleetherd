package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

const (
	storeSubdirName = "store"
	dbFileName      = "iteration.db"
)

// Options configures Store behavior (such as an injectable clock for tests).
type Options struct {
	Now func() time.Time
}

// Store owns the plugin's isolated SQLite database.
type Store struct {
	db              *sql.DB
	dataDir         string
	dbPath          string
	now             func() time.Time
	changeMu        sync.RWMutex
	nextListenerID  int
	changeListeners map[int]func()
}

// Open initializes the isolated SQLite database inside dataDir/store/iteration.db.
// It refuses empty/relative paths and any symlinks at dataDir, store/, or the DB file.
func Open(ctx context.Context, dataDir string, opts ...Options) (*Store, error) {
	if strings.TrimSpace(dataDir) == "" || !filepath.IsAbs(dataDir) {
		return nil, fmt.Errorf("%w: dataDir must be a non-empty absolute path", domain.ErrInvalidDataDir)
	}
	cleanDir := filepath.Clean(dataDir)
	if err := ensureDirNoSymlink(cleanDir); err != nil {
		return nil, err
	}

	storeDir := filepath.Join(cleanDir, storeSubdirName)
	if err := ensureDirNoSymlink(storeDir); err != nil {
		return nil, err
	}

	dbPath := filepath.Join(storeDir, dbFileName)
	if err := refuseSymlinkIfExists(dbPath); err != nil {
		return nil, err
	}

	db, err := sql.Open("sqlite", dbPath+connOptions)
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

	nowFn := time.Now
	if len(opts) > 0 && opts[0].Now != nil {
		nowFn = opts[0].Now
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

// connOptions hold for every connection: the driver drops one whose query was cut off, and the next would be without them.
// A transaction asks for the write lock at once: one that reads first and then writes is refused on the spot while
// somebody else writes, however long busy_timeout is.
const connOptions = "?_txlock=immediate&_pragma=busy_timeout(5000)&_pragma=foreign_keys(1)&_pragma=synchronous(1)"

func configurePragmas(ctx context.Context, db *sql.DB) error {
	pragmas := []string{
		"PRAGMA busy_timeout = 5000", // first: the next ones may have to wait for whoever is in the file, too
		"PRAGMA foreign_keys = ON",
		"PRAGMA journal_mode = WAL",
		"PRAGMA synchronous = NORMAL",
	}
	for _, p := range pragmas {
		if _, err := db.ExecContext(ctx, p); err != nil {
			return fmt.Errorf("exec %q: %w", p, err)
		}
	}
	return nil
}

func ensureDirNoSymlink(dir string) error {
	fi, err := os.Lstat(dir)
	if err == nil {
		if fi.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("%w: %s", domain.ErrSymlinkRefused, dir)
		}
		if !fi.IsDir() {
			return fmt.Errorf("%w: %s is not a directory", domain.ErrInvalidDataDir, dir)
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
		return fmt.Errorf("%w: %s", domain.ErrSymlinkRefused, p)
	}
	return nil
}

// DBPath returns the path to the SQLite database file.
func (s *Store) DBPath() string { return s.dbPath }

// DataDir returns the plugin data directory bound to this store.
func (s *Store) DataDir() string { return s.dataDir }

// NowMs returns the current timestamp in Unix milliseconds using the store's clock.
func (s *Store) NowMs() int64 { return s.now().UnixMilli() }

// TodayDayKey returns the current UTC calendar date (YYYY-MM-DD) using the store's clock.
func (s *Store) TodayDayKey() string { return s.now().UTC().Format("2006-01-02") }

// OnChange registers a listener invoked after any committed write transaction.
// Calling the returned function unregisters the listener.
func (s *Store) OnChange(fn func()) func() {
	if s == nil || fn == nil {
		return func() {}
	}
	s.changeMu.Lock()
	if s.changeListeners == nil {
		s.changeListeners = make(map[int]func())
	}
	s.nextListenerID++
	id := s.nextListenerID
	s.changeListeners[id] = fn
	s.changeMu.Unlock()
	return func() {
		s.changeMu.Lock()
		delete(s.changeListeners, id)
		s.changeMu.Unlock()
	}
}

func (s *Store) notifyChange() {
	if s == nil {
		return
	}
	s.changeMu.RLock()
	if len(s.changeListeners) == 0 {
		s.changeMu.RUnlock()
		return
	}
	fns := make([]func(), 0, len(s.changeListeners))
	for _, fn := range s.changeListeners {
		fns = append(fns, fn)
	}
	s.changeMu.RUnlock()
	for _, fn := range fns {
		fn()
	}
}

// Close closes the underlying SQLite database connection.
func (s *Store) Close() error {
	if s == nil || s.db == nil {
		return nil
	}
	return s.db.Close()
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
	s.notifyChange()
	return nil
}

func isUniqueConstraintErr(err error) bool {
	if err == nil {
		return false
	}
	msg := err.Error()
	return strings.Contains(msg, "UNIQUE constraint failed") ||
		strings.Contains(msg, "PRIMARY KEY constraint failed")
}
