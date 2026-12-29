package memory

import "errors"

var (
	// ErrInvalidDataDir is returned when the store path is empty, relative, or not a directory.
	ErrInvalidDataDir = errors.New("memory: invalid data directory")
	// ErrSymlinkRefused is returned when the data directory, subdir, or DB file is a symlink.
	ErrSymlinkRefused = errors.New("memory: symlink refused")
	// ErrInvalidInput is returned when a space, key, author, source, or budget argument is invalid.
	ErrInvalidInput = errors.New("memory: invalid input")
	// ErrNotFound is returned when a requested memory note does not exist in the space.
	ErrNotFound = errors.New("memory: note not found")
	// ErrVersionConflict is returned when ExpectedVersion does not match the current note version.
	ErrVersionConflict = errors.New("memory: version conflict")
	// ErrHumanOwned is returned when an agent attempts to modify, archive, restore, or delete a human-protected note.
	ErrHumanOwned = errors.New("memory: note is protected by human author")
	// ErrIdempotencyConflict is returned when an idempotency key is reused for a different operation or payload.
	ErrIdempotencyConflict = errors.New("memory: idempotency key reused with different request")
)
