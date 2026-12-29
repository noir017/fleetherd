package memory

// AuthorKind distinguishes human edits from agent edits.
type AuthorKind string

const (
	AuthorHuman AuthorKind = "human"
	AuthorAgent AuthorKind = "agent"
)

const (
	MaxSpaceBytes   = 128
	MaxKeyBytes     = 256
	MaxTitleBytes   = 512
	MaxContentBytes = 256 * 1024
	MaxSourceBytes  = 512
	DefaultListLimit = 50
	MaxListLimit     = 200
)

// Source records where a memory note or revision originated.
type Source struct {
	Kind string `json:"kind"`
	Ref  string `json:"ref,omitempty"`
	Note string `json:"note,omitempty"`
}

// Note is a single versioned Markdown memory item scoped to a Space.
type Note struct {
	Space          string     `json:"space"`
	Key            string     `json:"key"`
	Title          string     `json:"title,omitempty"`
	Category       string     `json:"category,omitempty"`
	Tags           []string   `json:"tags,omitempty"`
	Content        string     `json:"content"`
	Pinned         bool       `json:"pinned"`
	Priority       int        `json:"priority"`
	Archived       bool       `json:"archived"`
	Version        int64      `json:"version"`
	CreatedBy      AuthorKind `json:"createdBy"`
	CreatedByID    string     `json:"createdById,omitempty"`
	UpdatedBy      AuthorKind `json:"updatedBy"`
	UpdatedByID    string     `json:"updatedById,omitempty"`
	HumanProtected bool       `json:"humanProtected"`
	Source         Source     `json:"source"`
	CreatedAt      int64      `json:"createdAt"`
	UpdatedAt      int64      `json:"updatedAt"`
	ArchivedAt     int64      `json:"archivedAt,omitempty"`
}

// Revision records a historical mutation of a note along with its provenance.
type Revision struct {
	ID        int64      `json:"id"`
	Space     string     `json:"space"`
	Key       string     `json:"key"`
	Version   int64      `json:"version"`
	Op        string     `json:"op"`
	Title     string     `json:"title,omitempty"`
	Category  string     `json:"category,omitempty"`
	Tags      []string   `json:"tags,omitempty"`
	Content   string     `json:"content"`
	Pinned    bool       `json:"pinned"`
	Priority  int        `json:"priority"`
	Archived  bool       `json:"archived"`
	Author    AuthorKind `json:"author"`
	AuthorID  string     `json:"authorId,omitempty"`
	Source    Source     `json:"source"`
	CreatedAt int64      `json:"createdAt"`
}

// PutInput creates or updates a memory note in a space.
type PutInput struct {
	Space           string
	Key             string
	Title           string
	Category        string
	Tags            []string
	Content         string
	Pinned          bool
	Priority        int
	Author          AuthorKind
	AuthorID        string
	Source          Source
	// ExpectedVersion enforces optimistic concurrency when non-nil:
	//   *ExpectedVersion == 0 requires the note not to exist yet (create-only).
	//   *ExpectedVersion > 0 requires the existing note to have that exact version.
	ExpectedVersion *int64
	// IdempotencyKey deduplicates retries of the same write within the same space.
	IdempotencyKey string
	// UnlockForAgent may be set only by AuthorHuman to clear human protection on a note.
	UnlockForAgent bool
}

// MutationOptions configures Archive, Restore, and Delete calls.
type MutationOptions struct {
	Author          AuthorKind
	AuthorID        string
	Source          Source
	ExpectedVersion *int64
	IdempotencyKey  string
}

// WriteResult is returned by mutating operations.
type WriteResult struct {
	Note         Note `json:"note"`
	Created      bool `json:"created,omitempty"`
	Deduplicated bool `json:"deduplicated,omitempty"`
}

// DeleteResult is returned by Delete.
type DeleteResult struct {
	Space        string `json:"space"`
	Key          string `json:"key"`
	Version      int64  `json:"version"`
	Deduplicated bool   `json:"deduplicated,omitempty"`
}

// PurgeSpaceResult is returned by PurgeSpace.
type PurgeSpaceResult struct {
	Space              string `json:"space"`
	NotesDeleted       int64  `json:"notesDeleted"`
	RevisionsDeleted   int64  `json:"revisionsDeleted"`
	IdempotencyDeleted int64  `json:"idempotencyDeleted"`
}

// ListOptions filters and paginates notes within a single space.
type ListOptions struct {
	Space           string
	Category        string
	Tag             string
	PinnedOnly      bool
	IncludeArchived bool
	Limit           int
	Offset          int
}

// SearchOptions performs keyword search within a single space.
type SearchOptions struct {
	Space           string
	Query           string
	Category        string
	Tag             string
	IncludeArchived bool
	Limit           int
	Offset          int
}

// ListResult holds a page of notes and pagination metadata.
type ListResult struct {
	Notes   []Note `json:"notes"`
	Total   int    `json:"total"`
	HasMore bool   `json:"hasMore"`
}

// ContextOptions configures budget-bounded selection for model context injection.
type ContextOptions struct {
	Space           string
	MaxBytes        int
	MaxItems        int
	Categories      []string
	Tags            []string
	IncludeArchived bool
	// SizeFunc optionally overrides the byte-cost measurement for each note.
	// When nil, DefaultNoteContextBytes is used.
	SizeFunc func(Note) int
}

// ContextSelection holds the notes that fit within a context budget.
type ContextSelection struct {
	Notes        []Note   `json:"notes"`
	TotalBytes   int      `json:"totalBytes"`
	MaxBytes     int      `json:"maxBytes"`
	TotalMatched int      `json:"totalMatched"`
	OmittedCount int      `json:"omittedCount"`
	OmittedKeys  []string `json:"omittedKeys,omitempty"`
	Truncated    bool     `json:"truncated"`
}

// VersionPtr is a convenience helper for ExpectedVersion fields.
func VersionPtr(v int64) *int64 { return &v }
