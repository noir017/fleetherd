package engine

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/noir017/fleetherd/sdk/go/memory"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

const (
	defaultRequirementsMemoryBytes  = 8 * 1024
	maxRequirementsMemoryBytes      = 64 * 1024
	defaultRequirementsMemoryItems  = 20
	maxRequirementsMemoryItems      = 100
	defaultRequirementsHistoryLimit = 10
	maxRequirementsHistoryLimit     = 50
	defaultRevisionsLimit           = 20
	maxRevisionsLimit               = 100
)

func memorySpace(iid string) string { return "iter:" + iid }

func memoryAuthor(a Actor) (memory.AuthorKind, string, bool) {
	if a.Kind == ActorHuman {
		return memory.AuthorHuman, strings.TrimSpace(a.ID), true
	}
	id := strings.TrimSpace(a.Agent)
	if a.ID != "" {
		if id != "" {
			id += ":" + a.ID
		} else {
			id = a.ID
		}
	}
	return memory.AuthorAgent, id, false
}

func resolveMemorySource(a Actor, src *memory.Source, kind, ref, note string) memory.Source {
	var out memory.Source
	if src != nil {
		out = *src
	}
	if strings.TrimSpace(kind) != "" {
		out.Kind = strings.TrimSpace(kind)
	}
	if strings.TrimSpace(ref) != "" {
		out.Ref = strings.TrimSpace(ref)
	}
	if strings.TrimSpace(note) != "" {
		out.Note = strings.TrimSpace(note)
	}
	if strings.TrimSpace(out.Kind) == "" {
		out.Kind = string(a.Kind)
	}
	if strings.TrimSpace(out.Ref) == "" {
		_, id, _ := memoryAuthor(a)
		out.Ref = id
	}
	return out
}

func mapMemoryErr(err error, key string) error {
	if err == nil {
		return nil
	}
	switch {
	case errors.Is(err, memory.ErrNotFound):
		return refuse(RefusedNotFound, say("memory_not_found", "key", key), "memory note %q not found", key)
	case errors.Is(err, memory.ErrVersionConflict):
		return refuse(RefusedStale, say("memory_conflict", "key", key), "%s", err.Error())
	case errors.Is(err, memory.ErrIdempotencyConflict):
		return refuse(RefusedConflict, say("memory_conflict", "key", key), "%s", err.Error())
	case errors.Is(err, memory.ErrHumanOwned):
		return refuse(RefusedDenied, say("denied"), "%s", err.Error())
	case errors.Is(err, memory.ErrInvalidInput):
		return refuse(RefusedInvalid, say("memory_invalid", "error", err.Error()), "%s", err.Error())
	default:
		return err
	}
}

func (e *Engine) requireMemory() (*memory.Store, error) {
	if e.mem == nil {
		return nil, refuse(RefusedInvalid, say("memory_unavailable"), "iteration memory store is not available")
	}
	return e.mem, nil
}

type MemoryListInput struct {
	Iteration       string `json:"iteration,omitempty"`
	Key             string `json:"key,omitempty"`
	Query           string `json:"query,omitempty"`
	Category        string `json:"category,omitempty"`
	Tag             string `json:"tag,omitempty"`
	PinnedOnly      bool   `json:"pinnedOnly,omitempty"`
	IncludeArchived bool   `json:"includeArchived,omitempty"`
	Limit           int    `json:"limit,omitempty"`
	Offset          int    `json:"offset,omitempty"`
	RevisionsLimit  int    `json:"revisionsLimit,omitempty"`
}

type MemoryListResult struct {
	Iteration string            `json:"iteration"`
	Space     string            `json:"space"`
	Notes     []memory.Note     `json:"notes"`
	Total     int               `json:"total"`
	HasMore   bool              `json:"hasMore"`
}

type MemoryNoteResult struct {
	Iteration string            `json:"iteration"`
	Space     string            `json:"space"`
	Note      memory.Note       `json:"note"`
	Revisions []memory.Revision `json:"revisions,omitempty"`
}

// MemoryList lists or searches memory notes in one iteration's isolated memory space,
// or fetches a single note along with its revision history when key is provided.
func (e *Engine) MemoryList(ctx context.Context, a Actor, in MemoryListInput) (any, error) {
	if err := e.bindIteration(ctx, a, &in.Iteration); err != nil {
		return nil, err
	}
	if in.Iteration == "" {
		return nil, refuse(RefusedInvalid, say("need_iteration"), "say which iteration")
	}
	it, err := e.iteration(ctx, a, in.Iteration, OpView)
	if err != nil {
		return nil, err
	}
	mem, err := e.requireMemory()
	if err != nil {
		return nil, err
	}
	space := memorySpace(it.ID)
	if key := strings.TrimSpace(in.Key); key != "" {
		note, err := mem.Get(ctx, space, key)
		if err != nil {
			return nil, mapMemoryErr(err, key)
		}
		revLimit := in.RevisionsLimit
		if revLimit <= 0 {
			revLimit = defaultRevisionsLimit
		} else if revLimit > maxRevisionsLimit {
			revLimit = maxRevisionsLimit
		}
		revs, err := mem.ListRevisions(ctx, space, key, revLimit)
		if err != nil {
			return nil, mapMemoryErr(err, key)
		}
		return MemoryNoteResult{Iteration: it.ID, Space: space, Note: *note, Revisions: revs}, nil
	}
	var res *memory.ListResult
	if q := strings.TrimSpace(in.Query); q != "" {
		res, err = mem.Search(ctx, memory.SearchOptions{
			Space:           space,
			Query:           q,
			Category:        in.Category,
			Tag:             in.Tag,
			IncludeArchived: in.IncludeArchived,
			Limit:           in.Limit,
			Offset:          in.Offset,
		})
	} else {
		res, err = mem.List(ctx, memory.ListOptions{
			Space:           space,
			Category:        in.Category,
			Tag:             in.Tag,
			PinnedOnly:      in.PinnedOnly,
			IncludeArchived: in.IncludeArchived,
			Limit:           in.Limit,
			Offset:          in.Offset,
		})
	}
	if err != nil {
		return nil, mapMemoryErr(err, "")
	}
	return MemoryListResult{
		Iteration: it.ID,
		Space:     space,
		Notes:     res.Notes,
		Total:     res.Total,
		HasMore:   res.HasMore,
	}, nil
}

type MemoryPutInput struct {
	Iteration       string         `json:"iteration,omitempty"`
	Key             string         `json:"key"`
	Title           string         `json:"title,omitempty"`
	Category        string         `json:"category,omitempty"`
	Tags            []string       `json:"tags,omitempty"`
	Content         string         `json:"content"`
	Pinned          bool           `json:"pinned,omitempty"`
	Priority        int            `json:"priority,omitempty"`
	Source          *memory.Source `json:"source,omitempty"`
	SourceKind      string         `json:"sourceKind,omitempty"`
	SourceRef       string         `json:"sourceRef,omitempty"`
	SourceNote      string         `json:"sourceNote,omitempty"`
	ExpectedVersion *int64         `json:"expectedVersion,omitempty"`
	RequestID       string         `json:"requestId,omitempty"`
}

type MemoryPutResult struct {
	Iteration    string      `json:"iteration"`
	Space        string      `json:"space"`
	Note         memory.Note `json:"note"`
	Created      bool        `json:"created,omitempty"`
	Deduplicated bool        `json:"deduplicated,omitempty"`
}

// MemoryPut creates or updates a memory note in the iteration's isolated memory space.
// It never alters iteration direction, settings, or tasks, and never triggers dispatch.
func (e *Engine) MemoryPut(ctx context.Context, a Actor, in MemoryPutInput) (MemoryPutResult, error) {
	if err := e.bindIteration(ctx, a, &in.Iteration); err != nil {
		return MemoryPutResult{}, err
	}
	if in.Iteration == "" {
		return MemoryPutResult{}, refuse(RefusedInvalid, say("need_iteration"), "say which iteration")
	}
	it, err := e.iteration(ctx, a, in.Iteration, OpMemoryWrite)
	if err != nil {
		return MemoryPutResult{}, err
	}
	mem, err := e.requireMemory()
	if err != nil {
		return MemoryPutResult{}, err
	}
	author, authorID, unlock := memoryAuthor(a)
	src := resolveMemorySource(a, in.Source, in.SourceKind, in.SourceRef, in.SourceNote)
	space := memorySpace(it.ID)
	res, err := mem.Put(ctx, memory.PutInput{
		Space:           space,
		Key:             in.Key,
		Title:           in.Title,
		Category:        in.Category,
		Tags:            in.Tags,
		Content:         in.Content,
		Pinned:          in.Pinned,
		Priority:        in.Priority,
		Author:          author,
		AuthorID:        authorID,
		Source:          src,
		ExpectedVersion: in.ExpectedVersion,
		IdempotencyKey:  in.RequestID,
		UnlockForAgent:  unlock,
	})
	if err != nil {
		return MemoryPutResult{}, mapMemoryErr(err, strings.TrimSpace(in.Key))
	}
	if !res.Deduplicated {
		_ = e.st.Tx(ctx, func(tx *store.Tx) error {
			_, err := tx.Record(ctx, store.HistoryEntry{
				IID:      it.ID,
				EventKey: fmt.Sprintf("memory:put:%s:%s:v%d", it.ID, res.Note.Key, res.Note.Version),
				Actor:    a.label(),
				Kind:     "memory_put",
				Detail: mustJSON(map[string]any{
					"key":      res.Note.Key,
					"version":  res.Note.Version,
					"created":  res.Created,
					"category": res.Note.Category,
					"source":   res.Note.Source.Kind,
				}),
			})
			return err
		})
		e.changed(it.ID)
		if it.Config.Stop == StopExplore || it.Config.Stop == StopGoal {
			e.Wake(it.ID)
		}
	}
	return MemoryPutResult{
		Iteration:    it.ID,
		Space:        space,
		Note:         res.Note,
		Created:      res.Created,
		Deduplicated: res.Deduplicated,
	}, nil
}

type MemoryDeleteInput struct {
	Iteration       string         `json:"iteration,omitempty"`
	Key             string         `json:"key"`
	Mode            string         `json:"mode,omitempty"` // "delete" (default), "archive", "restore"
	Source          *memory.Source `json:"source,omitempty"`
	SourceKind      string         `json:"sourceKind,omitempty"`
	SourceRef       string         `json:"sourceRef,omitempty"`
	SourceNote      string         `json:"sourceNote,omitempty"`
	ExpectedVersion *int64         `json:"expectedVersion,omitempty"`
	RequestID       string         `json:"requestId,omitempty"`
}

type MemoryDeleteResult struct {
	Iteration    string       `json:"iteration"`
	Space        string       `json:"space"`
	Key          string       `json:"key"`
	Mode         string       `json:"mode"`
	Version      int64        `json:"version"`
	Note         *memory.Note `json:"note,omitempty"`
	Deduplicated bool         `json:"deduplicated,omitempty"`
}

// MemoryDelete archives, restores, or deletes a memory note in the iteration's isolated memory space.
// It never alters iteration direction, settings, or tasks, and never triggers dispatch.
func (e *Engine) MemoryDelete(ctx context.Context, a Actor, in MemoryDeleteInput) (MemoryDeleteResult, error) {
	if err := e.bindIteration(ctx, a, &in.Iteration); err != nil {
		return MemoryDeleteResult{}, err
	}
	if in.Iteration == "" {
		return MemoryDeleteResult{}, refuse(RefusedInvalid, say("need_iteration"), "say which iteration")
	}
	it, err := e.iteration(ctx, a, in.Iteration, OpMemoryWrite)
	if err != nil {
		return MemoryDeleteResult{}, err
	}
	mem, err := e.requireMemory()
	if err != nil {
		return MemoryDeleteResult{}, err
	}
	mode := strings.ToLower(strings.TrimSpace(in.Mode))
	if mode == "" {
		mode = "delete"
	}
	if mode != "delete" && mode != "archive" && mode != "restore" {
		return MemoryDeleteResult{}, refuse(RefusedInvalid, say("bad_memory_mode", "mode", in.Mode), "mode must be delete, archive, or restore")
	}
	author, authorID, _ := memoryAuthor(a)
	opts := memory.MutationOptions{
		Author:          author,
		AuthorID:        authorID,
		Source:          resolveMemorySource(a, in.Source, in.SourceKind, in.SourceRef, in.SourceNote),
		ExpectedVersion: in.ExpectedVersion,
		IdempotencyKey:  in.RequestID,
	}
	space := memorySpace(it.ID)
	key := strings.TrimSpace(in.Key)
	out := MemoryDeleteResult{Iteration: it.ID, Space: space, Key: key, Mode: mode}
	var historyKind string
	switch mode {
	case "archive":
		res, err := mem.Archive(ctx, space, key, opts)
		if err != nil {
			return MemoryDeleteResult{}, mapMemoryErr(err, key)
		}
		out.Key, out.Version, out.Note, out.Deduplicated = res.Note.Key, res.Note.Version, &res.Note, res.Deduplicated
		historyKind = "memory_archived"
	case "restore":
		res, err := mem.Restore(ctx, space, key, opts)
		if err != nil {
			return MemoryDeleteResult{}, mapMemoryErr(err, key)
		}
		out.Key, out.Version, out.Note, out.Deduplicated = res.Note.Key, res.Note.Version, &res.Note, res.Deduplicated
		historyKind = "memory_restored"
	case "delete":
		res, err := mem.Delete(ctx, space, key, opts)
		if err != nil {
			return MemoryDeleteResult{}, mapMemoryErr(err, key)
		}
		out.Key, out.Version, out.Deduplicated = res.Key, res.Version, res.Deduplicated
		historyKind = "memory_deleted"
	}
	if !out.Deduplicated {
		_ = e.st.Tx(ctx, func(tx *store.Tx) error {
			_, err := tx.Record(ctx, store.HistoryEntry{
				IID:      it.ID,
				EventKey: fmt.Sprintf("memory:%s:%s:%s:v%d", mode, it.ID, out.Key, out.Version),
				Actor:    a.label(),
				Kind:     historyKind,
				Detail:   mustJSON(map[string]any{"key": out.Key, "version": out.Version}),
			})
			return err
		})
		e.changed(it.ID)
		if mode == "restore" && (it.Config.Stop == StopExplore || it.Config.Stop == StopGoal) {
			e.Wake(it.ID)
		}
	}
	return out, nil
}

type RequirementsInput struct {
	Iteration    string   `json:"iteration,omitempty"`
	MemoryBytes  int      `json:"memoryBytes,omitempty"`
	MemoryItems  int      `json:"memoryItems,omitempty"`
	Categories   []string `json:"categories,omitempty"`
	Tags         []string `json:"tags,omitempty"`
	HistoryLimit int      `json:"historyLimit,omitempty"`
}

type ConfirmedDirection struct {
	Title         string   `json:"title"`
	Stop          string   `json:"stop,omitempty"`
	Direction     string   `json:"direction,omitempty"`
	GoalCriteria  string   `json:"goalCriteria,omitempty"`
	Constraints   string   `json:"constraints,omitempty"`
	Method        string   `json:"method,omitempty"`
	Workspace     string   `json:"workspace"`
	Host          string   `json:"host"`
	Root          string   `json:"root"`
	TargetBranch  string   `json:"targetBranch,omitempty"`
	Concurrency   int      `json:"concurrency"`
	Verification  string   `json:"verification"`
	Acceptance    string   `json:"acceptance"`
	PlanReview    string   `json:"planReview"`
	ReworkLimit   int      `json:"reworkLimit"`
	CheckCommands []string `json:"checkCommands,omitempty"`
	HasManager    bool     `json:"hasManager"`
	Revision      int64    `json:"revision"`
	UpdatedAt     int64    `json:"updatedAt"`
}

type ConfirmedTaskRequirement struct {
	ID              string   `json:"id"`
	Title           string   `json:"title"`
	Body            string   `json:"body,omitempty"`
	Criteria        string   `json:"criteria,omitempty"`
	Needs           []string `json:"needs,omitempty"`
	Priority        int      `json:"priority"`
	Verify          string   `json:"verify,omitempty"`
	SelfAccept      bool     `json:"selfAccept,omitempty"`
	Approved        bool     `json:"approved"`
	Phase           string   `json:"phase"`
	WaitReason      string   `json:"waitReason,omitempty"`
	SpecRev         int      `json:"specRev"`
	Revision        int      `json:"revision"`
	OutputRev       int      `json:"outputRev,omitempty"`
	EffectiveAgent  string   `json:"effectiveAgent,omitempty"`
	EffectiveModel  string   `json:"effectiveModel,omitempty"`
	EffectiveMethod string   `json:"effectiveMethod,omitempty"`
	Overrides       []string `json:"overrides,omitempty"`
}

type OutcomeRef struct {
	Task       string `json:"task"`
	Rev        int    `json:"rev"`
	Phase      string `json:"phase"`
	Accepted   bool   `json:"accepted,omitempty"`
	Review     string `json:"review,omitempty"`
	Delivery   string `json:"delivery,omitempty"`
	GitHead    string `json:"gitHead,omitempty"`
	GitBranch  string `json:"gitBranch,omitempty"`
	ReplyChars int    `json:"replyChars,omitempty"`
	CreatedAt  int64  `json:"createdAt"`
}

// RequirementsView presents an iteration's confirmed direction and task requirements alongside
// budget-bounded memory notes, current outcome references, and recent execution records—read
// directly from existing authoritative stores without duplicating state.
type RequirementsView struct {
	Iteration string                     `json:"iteration"`
	State     string                     `json:"state"`
	Seq       int64                      `json:"seq"`
	Counts    Counts                     `json:"counts"`
	Direction ConfirmedDirection         `json:"direction"`
	Tasks     []ConfirmedTaskRequirement `json:"tasks"`
	Memory    *memory.ContextSelection   `json:"memory"`
	Outcomes  []OutcomeRef               `json:"outcomes"`
	Records   []HistoryItem              `json:"records"`
}

// Requirements reads an iteration's confirmed direction, task specs, isolated memory notes,
// current outcome references, and recent run/history records from the authoritative stores.
func (e *Engine) Requirements(ctx context.Context, a Actor, in RequirementsInput) (RequirementsView, error) {
	if err := e.bindIteration(ctx, a, &in.Iteration); err != nil {
		return RequirementsView{}, err
	}
	if in.Iteration == "" {
		return RequirementsView{}, refuse(RefusedInvalid, say("need_iteration"), "say which iteration")
	}
	it, err := e.iteration(ctx, a, in.Iteration, OpView)
	if err != nil {
		return RequirementsView{}, err
	}
	f, err := e.facts(ctx, it)
	if err != nil {
		return RequirementsView{}, err
	}
	sum, err := e.summary(ctx, it, f)
	if err != nil {
		return RequirementsView{}, err
	}
	seq, err := e.st.LatestSeq(ctx)
	if err != nil {
		return RequirementsView{}, err
	}
	taskReqs := make([]ConfirmedTaskRequirement, 0, len(f.tasks))
	outcomes := make([]OutcomeRef, 0)
	for _, t := range f.tasks {
		row := f.row(t)
		taskReqs = append(taskReqs, ConfirmedTaskRequirement{
			ID:              t.ID,
			Title:           t.Spec.Title,
			Body:            t.Spec.Body,
			Criteria:        t.Spec.Criteria,
			Needs:           t.Needs,
			Priority:        t.Priority,
			Verify:          t.Spec.Verify,
			SelfAccept:      t.Spec.SelfAccept,
			Approved:        t.Approved,
			Phase:           t.Phase,
			WaitReason:      t.WaitReason,
			SpecRev:         t.SpecRev,
			Revision:        t.Revision,
			OutputRev:       t.OutputRev,
			EffectiveAgent:  row.EffectiveAgent,
			EffectiveModel:  row.EffectiveModel,
			EffectiveMethod: row.EffectiveMethod,
			Overrides:       row.Overrides,
		})
		if o, ok := f.current(t); ok {
			ref := OutcomeRef{
				Task:       t.ID,
				Rev:        o.Rev,
				Phase:      t.Phase,
				Accepted:   o.Acceptance != nil && o.Acceptance.Decision == "accept",
				ReplyChars: o.Manifest.Reply.Chars,
				CreatedAt:  o.CreatedAt,
			}
			if o.Review != nil {
				ref.Review = o.Review.Decision
			}
			if o.Delivery != nil {
				ref.Delivery = o.Delivery.Kind
			}
			if o.Manifest.Git != nil {
				ref.GitHead = o.Manifest.Git.Head
				ref.GitBranch = o.Manifest.Git.Branch
			}
			outcomes = append(outcomes, ref)
		}
	}

	memBytes := in.MemoryBytes
	if memBytes <= 0 {
		memBytes = defaultRequirementsMemoryBytes
	} else if memBytes > maxRequirementsMemoryBytes {
		memBytes = maxRequirementsMemoryBytes
	}
	memItems := in.MemoryItems
	if memItems <= 0 {
		memItems = defaultRequirementsMemoryItems
	} else if memItems > maxRequirementsMemoryItems {
		memItems = maxRequirementsMemoryItems
	}
	var sel *memory.ContextSelection
	if e.mem != nil {
		sel, err = e.mem.SelectForContext(ctx, memory.ContextOptions{
			Space:      memorySpace(it.ID),
			MaxBytes:   memBytes,
			MaxItems:   memItems,
			Categories: in.Categories,
			Tags:       in.Tags,
		})
		if err != nil {
			return RequirementsView{}, mapMemoryErr(err, "")
		}
	} else {
		sel = &memory.ContextSelection{Notes: []memory.Note{}, MaxBytes: memBytes}
	}

	histLimit := in.HistoryLimit
	if histLimit <= 0 {
		histLimit = defaultRequirementsHistoryLimit
	} else if histLimit > maxRequirementsHistoryLimit {
		histLimit = maxRequirementsHistoryLimit
	}
	entries, err := e.st.HistoryBefore(ctx, it.ID, 0, histLimit)
	if err != nil {
		return RequirementsView{}, err
	}
	records := make([]HistoryItem, 0, len(entries))
	for _, h := range entries {
		if h.Kind == "request" {
			continue
		}
		records = append(records, HistoryItem{Seq: h.Seq, At: h.At, Kind: h.Kind, Task: h.Task, Actor: actorRef(h.Actor), Data: h.Detail})
	}

	return RequirementsView{
		Iteration: it.ID,
		State:     it.State,
		Seq:       seq,
		Counts:    sum.Counts,
		Direction: ConfirmedDirection{
			Title:         it.Config.Title,
			Stop:          it.Config.Stop,
			Direction:     it.Config.Direction,
			GoalCriteria:  it.Config.GoalCriteria,
			Constraints:   it.Config.Constraints,
			Method:        it.Config.Method,
			Workspace:     it.Config.Workspace,
			Host:          it.Config.Host,
			Root:          it.Config.Root,
			TargetBranch:  it.Config.TargetBranch,
			Concurrency:   it.Config.Concurrency,
			Verification:  it.Config.Verification,
			Acceptance:    it.Config.Acceptance,
			PlanReview:    it.Config.PlanReview,
			ReworkLimit:   it.Config.ReworkLimit,
			CheckCommands: slices.Clone(it.Config.Commands.Check),
			HasManager:    it.Config.Manager != nil,
			Revision:      it.Revision,
			UpdatedAt:     it.UpdatedAt,
		},
		Tasks:    taskReqs,
		Memory:   sel,
		Outcomes: outcomes,
		Records:  records,
	}, nil
}
