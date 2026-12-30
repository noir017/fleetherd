package ingest

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// TaskInput describes one task to add or batch-import.
type TaskInput struct {
	Line               int               `json:"line,omitempty"`
	ID                 string            `json:"id,omitempty"`
	Title              string            `json:"title"`
	Description        string            `json:"description,omitempty"`
	AcceptanceCriteria string            `json:"acceptanceCriteria,omitempty"`
	Kind               domain.TaskKind   `json:"kind,omitempty"`
	Source             domain.TaskSource `json:"source,omitempty"`
	RawRequest         string            `json:"rawRequest,omitempty"`
	Originator         string            `json:"originator,omitempty"`
	DedupKey           string            `json:"dedupKey,omitempty"`
	Priority           int               `json:"priority,omitempty"`
	Status             domain.TaskStatus `json:"status,omitempty"`
	WaitReason         string            `json:"-"`
}

// RowError identifies a validation failure at a specific 1-based row/line number.
type RowError struct {
	Line   int    `json:"line"`
	Field  string `json:"field"`
	Reason string `json:"reason"`
}

// BatchValidationError reports all invalid rows in a batch without partial writes.
type BatchValidationError struct {
	Errors []RowError `json:"errors"`
}

func (e *BatchValidationError) Error() string {
	if len(e.Errors) == 0 {
		return "batch validation failed"
	}
	parts := make([]string, 0, len(e.Errors))
	for _, re := range e.Errors {
		parts = append(parts, fmt.Sprintf("line %d (%s): %s", re.Line, re.Field, re.Reason))
	}
	return "batch validation failed: " + strings.Join(parts, "; ")
}

func (e *BatchValidationError) Unwrap() error {
	return domain.ErrInvalidInput
}

// ImportRequest configures a single or batch task import.
type ImportRequest struct {
	IterationID  string
	DefaultSrc   domain.TaskSource
	CallerSource domain.TaskSource // If set (e.g. external/schedule), items cannot claim source=manual.
	Actor        string
	EventPrefix  string
	Items        []TaskInput
}

// SkippedItem records an item skipped because an equivalent task already exists.
type SkippedItem struct {
	Line           int    `json:"line"`
	ExistingTaskID string `json:"existingTaskId"`
	Reason         string `json:"reason"`
}

// ImportResult summarizes the outcome of a batch import.
type ImportResult struct {
	Created []domain.Task `json:"created"`
	Skipped []SkippedItem `json:"skipped"`
}

// AddTask imports a single task using the same validation and deduplication rules as BatchImport.
func AddTask(ctx context.Context, st *store.Store, req ImportRequest, item TaskInput) (domain.Task, bool, error) {
	req.Items = []TaskInput{item}
	res, err := BatchImport(ctx, st, req)
	if err != nil {
		return domain.Task{}, false, err
	}
	if len(res.Created) == 1 {
		return res.Created[0], false, nil
	}
	if len(res.Skipped) == 1 {
		existing, err := st.GetTask(ctx, req.IterationID, res.Skipped[0].ExistingTaskID)
		if err != nil {
			return domain.Task{}, true, err
		}
		return existing, true, nil
	}
	return domain.Task{}, false, fmt.Errorf("unexpected empty import result")
}

// BatchImport validates all items up front and commits valid non-duplicate tasks atomically.
// If any row fails validation, nothing is written and *BatchValidationError is returned.
func BatchImport(ctx context.Context, st *store.Store, req ImportRequest) (ImportResult, error) {
	if strings.TrimSpace(req.IterationID) == "" {
		return ImportResult{}, fmt.Errorf("%w: iterationId is required", domain.ErrInvalidInput)
	}
	if len(req.Items) == 0 {
		return ImportResult{}, fmt.Errorf("%w: at least one task item is required", domain.ErrInvalidInput)
	}

	normalized, rowErrs := validateAndNormalize(req)
	if len(rowErrs) > 0 {
		return ImportResult{}, &BatchValidationError{Errors: rowErrs}
	}

	var result ImportResult
	err := st.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := st.GetIterationTx(ctx, tx, req.IterationID); err != nil {
			return err
		}
		for i, item := range normalized {
			evID := ""
			if req.EventPrefix != "" {
				evID = fmt.Sprintf("%s:%d:%s", req.EventPrefix, item.line, item.task.ID)
			}
			created, dup, err := st.CreateTaskTx(ctx, tx, item.task, evID, req.Actor)
			if err != nil {
				return fmt.Errorf("line %d: %w", item.line, err)
			}
			if dup {
				reason := "duplicate_id"
				if item.task.DedupKey != "" && created.DedupKey == item.task.DedupKey {
					reason = "duplicate_dedup_key"
				}
				result.Skipped = append(result.Skipped, SkippedItem{
					Line:           item.line,
					ExistingTaskID: created.ID,
					Reason:         reason,
				})
				continue
			}
			result.Created = append(result.Created, created)
			_ = i
		}
		if len(result.Created) > 0 {
			if _, err := st.RefreshPlanFingerprintTx(ctx, tx, req.IterationID); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return ImportResult{}, err
	}
	return result, nil
}

type normalizedItem struct {
	line int
	task domain.Task
}

func validateAndNormalize(req ImportRequest) ([]normalizedItem, []RowError) {
	var out []normalizedItem
	var errs []RowError
	seenIDs := make(map[string]int, len(req.Items))
	seenDedup := make(map[string]int, len(req.Items))

	for idx, raw := range req.Items {
		line := raw.Line
		if line <= 0 {
			line = idx + 1
		}

		title := strings.TrimSpace(raw.Title)
		if title == "" {
			errs = append(errs, RowError{Line: line, Field: "title", Reason: "title is required"})
		}

		src := raw.Source
		if src == "" {
			src = req.DefaultSrc
		}
		if src == "" {
			src = domain.SourceManual
		}
		if !src.Valid() {
			errs = append(errs, RowError{Line: line, Field: "source", Reason: fmt.Sprintf("invalid source %q", src)})
		} else if req.CallerSource != "" && req.CallerSource != domain.SourceManual && src == domain.SourceManual {
			errs = append(errs, RowError{
				Line:   line,
				Field:  "source",
				Reason: fmt.Sprintf("%s caller cannot spoof manual source", req.CallerSource),
			})
		}

		kind := raw.Kind
		if kind == "" {
			kind = domain.TaskKindComplete
		}
		if !kind.Valid() {
			errs = append(errs, RowError{Line: line, Field: "kind", Reason: fmt.Sprintf("invalid kind %q", kind)})
		}

		status := raw.Status
		if status == "" {
			status = domain.TaskQueued
		}
		if !status.Valid() {
			errs = append(errs, RowError{Line: line, Field: "status", Reason: fmt.Sprintf("invalid status %q", status)})
		}

		dedupKey := strings.TrimSpace(raw.DedupKey)
		id := strings.TrimSpace(raw.ID)
		if id == "" {
			id = deriveStableID(req.IterationID, src, dedupKey, title, line)
		} else if !domain.StableIDRegexp.MatchString(id) {
			errs = append(errs, RowError{Line: line, Field: "id", Reason: fmt.Sprintf("invalid stable id %q", id)})
		}

		if id != "" && domain.StableIDRegexp.MatchString(id) {
			if prevLine, dup := seenIDs[id]; dup {
				errs = append(errs, RowError{
					Line:   line,
					Field:  "id",
					Reason: fmt.Sprintf("duplicate id %q in batch (first seen at line %d)", id, prevLine),
				})
			} else {
				seenIDs[id] = line
			}
		}

		if dedupKey != "" {
			if prevLine, dup := seenDedup[dedupKey]; dup {
				errs = append(errs, RowError{
					Line:   line,
					Field:  "dedupKey",
					Reason: fmt.Sprintf("duplicate dedupKey %q in batch (first seen at line %d)", dedupKey, prevLine),
				})
			} else {
				seenDedup[dedupKey] = line
			}
		}

		rawReq := raw.RawRequest
		if rawReq == "" {
			rawReq = title
		}

		out = append(out, normalizedItem{
			line: line,
			task: domain.Task{
				IterationID:        req.IterationID,
				ID:                 id,
				Title:              title,
				Description:        raw.Description,
				AcceptanceCriteria: raw.AcceptanceCriteria,
				Kind:               kind,
				Source:             src,
				RawRequest:         rawReq,
				Originator:         strings.TrimSpace(raw.Originator),
				DedupKey:           dedupKey,
				Priority:           raw.Priority,
				Status:             status,
				WaitReason:         raw.WaitReason,
			},
		})
	}
	return out, errs
}

func deriveStableID(iterationID string, src domain.TaskSource, dedupKey, title string, line int) string {
	h := sha256.New()
	if dedupKey != "" {
		_, _ = fmt.Fprintf(h, "%s|%s|dedup|%s", iterationID, src, dedupKey)
	} else {
		_, _ = fmt.Fprintf(h, "%s|%s|line|%d|%s", iterationID, src, line, title)
	}
	return "T-" + hex.EncodeToString(h.Sum(nil))[:12]
}

// ParseJSONLines parses newline-delimited JSON TaskInput records with exact 1-based line numbers.
// Blank lines are ignored; malformed JSON lines are reported with their exact line number.
func ParseJSONLines(raw string) ([]TaskInput, error) {
	lines := strings.Split(raw, "\n")
	var items []TaskInput
	var rowErrs []RowError
	for i, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		var item TaskInput
		if err := json.Unmarshal([]byte(trimmed), &item); err != nil {
			rowErrs = append(rowErrs, RowError{
				Line:   i + 1,
				Field:  "json",
				Reason: err.Error(),
			})
			continue
		}
		item.Line = i + 1
		if item.RawRequest == "" {
			item.RawRequest = trimmed
		}
		items = append(items, item)
	}
	if len(rowErrs) > 0 {
		return nil, &BatchValidationError{Errors: rowErrs}
	}
	return items, nil
}
