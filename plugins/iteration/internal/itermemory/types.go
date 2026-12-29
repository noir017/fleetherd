package itermemory

import (
	"errors"
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/sdk/go/memory"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

const (
	// SpacePrefix namespaces iteration memory inside the shared Go memory store.
	SpacePrefix = "iter:"

	// DefaultManagerMaxBytes bounds memory injected into the iteration manager.
	DefaultManagerMaxBytes = 8 * 1024
	// DefaultManagerMaxItems caps the number of notes injected into the manager.
	DefaultManagerMaxItems = 24

	// DefaultWorkerMaxBytes bounds memory injected into a worker task session.
	DefaultWorkerMaxBytes = 4 * 1024
	// DefaultWorkerMaxItems caps the number of notes injected into a worker.
	DefaultWorkerMaxItems = 12
)

var (
	ErrInvalidInput        = errors.New("itermemory: invalid input")
	ErrInvalidSource       = errors.New("itermemory: invalid provenance source")
	ErrUnauthorizedActor   = errors.New("itermemory: actor role may not modify iteration memory")
	ErrAuthorityBoundary   = errors.New("itermemory: memory cannot modify authorization or override user direction")
	ErrHumanActionRequired = errors.New("itermemory: action requires human actor")
)

// Category classifies an iteration memory entry.
type Category string

const (
	CategoryExperience Category = "experience"
	CategoryRejection  Category = "rejection"
	CategoryConstraint Category = "constraint"
	CategoryDecision   Category = "decision"
	CategoryOpenIssue  Category = "open_issue"
	CategoryNote       Category = "note"
)

// ValidForAgent reports whether c is one of the 5 structured manager categories.
func (c Category) ValidForAgent() bool {
	switch c {
	case CategoryExperience, CategoryRejection, CategoryConstraint,
		CategoryDecision, CategoryOpenIssue:
		return true
	default:
		return false
	}
}

// ValidForHuman reports whether c is valid for human-authored memory entries.
func (c Category) ValidForHuman() bool {
	return c.ValidForAgent() || c == CategoryNote
}

// ActorRole identifies who is reading or writing iteration memory.
type ActorRole string

const (
	ActorHuman    ActorRole = "human"
	ActorManager  ActorRole = "manager"
	ActorWorker   ActorRole = "worker"
	ActorReviewer ActorRole = "reviewer"
)

func (r ActorRole) Valid() bool {
	switch r {
	case ActorHuman, ActorManager, ActorWorker, ActorReviewer:
		return true
	default:
		return false
	}
}

// SourceKind constants for provenance tracking.
const (
	SourceHuman         = "human"
	SourceTask          = "task"
	SourceMessage       = "message"
	SourceReview        = "review"
	SourceRetrospective = "retrospective"
)

// SpaceForIteration returns the isolated memory space name for an iteration.
func SpaceForIteration(iterationID string) (string, error) {
	id := strings.TrimSpace(iterationID)
	if !domain.StableIDRegexp.MatchString(id) {
		return "", fmt.Errorf("%w: invalid iterationId %q", ErrInvalidInput, iterationID)
	}
	return SpacePrefix + id, nil
}

// PutRequest creates or updates an iteration memory note.
type PutRequest struct {
	IterationID     string        `json:"iterationId"`
	Key             string        `json:"key"`
	Title           string        `json:"title,omitempty"`
	Category        Category      `json:"category,omitempty"`
	Tags            []string      `json:"tags,omitempty"`
	Content         string        `json:"content"`
	Pinned          bool          `json:"pinned,omitempty"`
	Priority        int           `json:"priority,omitempty"`
	Actor           ActorRole     `json:"actor"`
	ActorID         string        `json:"actorId,omitempty"`
	Source          memory.Source `json:"source"`
	ExpectedVersion *int64        `json:"expectedVersion,omitempty"`
	IdempotencyKey  string        `json:"idempotencyKey,omitempty"`
	UnlockForAgent  bool          `json:"unlockForAgent,omitempty"`
}

// MutateRequest configures archive, restore, or delete of a memory note.
type MutateRequest struct {
	IterationID     string        `json:"iterationId"`
	Key             string        `json:"key"`
	Actor           ActorRole     `json:"actor"`
	ActorID         string        `json:"actorId,omitempty"`
	Source          memory.Source `json:"source"`
	ExpectedVersion *int64        `json:"expectedVersion,omitempty"`
	IdempotencyKey  string        `json:"idempotencyKey,omitempty"`
}

// ListRequest lists memory notes within a single iteration.
type ListRequest struct {
	IterationID     string   `json:"iterationId"`
	Category        Category `json:"category,omitempty"`
	Tag             string   `json:"tag,omitempty"`
	PinnedOnly      bool     `json:"pinnedOnly,omitempty"`
	IncludeArchived bool     `json:"includeArchived,omitempty"`
	Limit           int      `json:"limit,omitempty"`
	Offset          int      `json:"offset,omitempty"`
}

// SearchRequest performs keyword search within a single iteration.
type SearchRequest struct {
	IterationID     string   `json:"iterationId"`
	Query           string   `json:"query"`
	Category        Category `json:"category,omitempty"`
	Tag             string   `json:"tag,omitempty"`
	IncludeArchived bool     `json:"includeArchived,omitempty"`
	Limit           int      `json:"limit,omitempty"`
	Offset          int      `json:"offset,omitempty"`
}

// ManagerContextRequest selects budgeted memory for the iteration manager.
type ManagerContextRequest struct {
	IterationID     string     `json:"iterationId"`
	MaxBytes        int        `json:"maxBytes,omitempty"`
	MaxItems        int        `json:"maxItems,omitempty"`
	Categories      []Category `json:"categories,omitempty"`
	Tags            []string   `json:"tags,omitempty"`
	IncludeArchived bool       `json:"includeArchived,omitempty"`
}

// WorkerContextRequest selects budgeted memory for a worker executing a task.
type WorkerContextRequest struct {
	IterationID string     `json:"iterationId"`
	TaskID      string     `json:"taskId,omitempty"`
	MaxBytes    int        `json:"maxBytes,omitempty"`
	MaxItems    int        `json:"maxItems,omitempty"`
	Categories  []Category `json:"categories,omitempty"`
	Tags        []string   `json:"tags,omitempty"`
}

// ContextResult returns budgeted notes plus non-authoritative Markdown framing.
type ContextResult struct {
	IterationID string                   `json:"iterationId"`
	Space       string                   `json:"space"`
	Role        ActorRole                `json:"role"`
	Selection   *memory.ContextSelection `json:"selection"`
	Formatted   string                   `json:"formatted"`
}

// PurgeIterationRequest deletes an iteration's entire memory space upon iteration deletion.
type PurgeIterationRequest struct {
	IterationID string    `json:"iterationId"`
	Actor       ActorRole `json:"actor"`
	ActorID     string    `json:"actorId,omitempty"`
}
