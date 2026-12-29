package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
	"github.com/noir017/fleetherd/sdk/go/memory"

	"github.com/noir017/fleetherd/plugins/iteration/internal/itermemory"
)

type uiMemoryListParams struct {
	IterationID     string `json:"iterationId"`
	Category        string `json:"category,omitempty"`
	Query           string `json:"query,omitempty"`
	IncludeArchived bool   `json:"includeArchived,omitempty"`
	Limit           int    `json:"limit,omitempty"`
	Offset          int    `json:"offset,omitempty"`
}

type uiMemoryGetParams struct {
	IterationID string `json:"iterationId"`
	Key         string `json:"key"`
	Limit       int    `json:"limit,omitempty"`
}

type uiMemoryPutParams struct {
	IterationID     string   `json:"iterationId"`
	Key             string   `json:"key"`
	Title           string   `json:"title,omitempty"`
	Category        string   `json:"category,omitempty"`
	Tags            []string `json:"tags,omitempty"`
	Content         string   `json:"content"`
	Pinned          bool     `json:"pinned,omitempty"`
	Priority        int      `json:"priority,omitempty"`
	ExpectedVersion *int64   `json:"expectedVersion,omitempty"`
	UnlockForAgent  bool     `json:"unlockForAgent,omitempty"`
	SourceNote      string   `json:"sourceNote,omitempty"`
}

type uiMemoryMutateParams struct {
	IterationID     string `json:"iterationId"`
	Key             string `json:"key"`
	ExpectedVersion *int64 `json:"expectedVersion,omitempty"`
}

func (a *App) handleUIIterationMemoryList(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	if _, err := RequireHumanViewActor(req); err != nil {
		return nil, err
	}
	var p uiMemoryListParams
	if len(req.Params) > 0 {
		if err := json.Unmarshal(req.Params, &p); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid memory list params", nil)
		}
	}
	iterID := strings.TrimSpace(p.IterationID)
	if iterID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.MemoryManager()
	if err != nil {
		return nil, err
	}

	limit := p.Limit
	if limit <= 0 {
		limit = 200
	}

	var res *memory.ListResult
	if q := strings.TrimSpace(p.Query); q != "" {
		res, err = mgr.Search(ctx, itermemory.SearchRequest{
			IterationID:     iterID,
			Query:           q,
			Category:        itermemory.Category(strings.TrimSpace(p.Category)),
			IncludeArchived: p.IncludeArchived,
			Limit:           limit,
			Offset:          p.Offset,
		})
	} else {
		res, err = mgr.List(ctx, itermemory.ListRequest{
			IterationID:     iterID,
			Category:        itermemory.Category(strings.TrimSpace(p.Category)),
			IncludeArchived: p.IncludeArchived,
			Limit:           limit,
			Offset:          p.Offset,
		})
	}
	if err != nil {
		return nil, mapC9bError(err)
	}

	// Also compute category counts across unfiltered active notes for pill badges.
	counts := map[string]int{
		"all":        0,
		"experience": 0,
		"rejection":  0,
		"constraint": 0,
		"decision":   0,
		"open_issue": 0,
		"note":       0,
	}
	if allRes, allErr := mgr.List(ctx, itermemory.ListRequest{
		IterationID:     iterID,
		IncludeArchived: p.IncludeArchived,
		Limit:           200,
	}); allErr == nil && allRes != nil {
		for _, n := range allRes.Notes {
			counts["all"]++
			cat := n.Category
			if cat == "" {
				cat = "note"
			}
			counts[cat]++
		}
	}

	notes := res.Notes
	if notes == nil {
		notes = []memory.Note{}
	}
	return map[string]any{
		"iterationId":      iterID,
		"notes":            notes,
		"total":            res.Total,
		"countsByCategory": counts,
		"revision":         a.viewHub().Revision(),
		"latestSeq":        a.d2cLatestEventSeq(ctx),
	}, nil
}

func (a *App) handleUIIterationMemoryGet(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	if _, err := RequireHumanViewActor(req); err != nil {
		return nil, err
	}
	var p uiMemoryGetParams
	if len(req.Params) > 0 {
		if err := json.Unmarshal(req.Params, &p); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid memory get params", nil)
		}
	}
	iterID := strings.TrimSpace(p.IterationID)
	key := strings.TrimSpace(p.Key)
	if iterID == "" || key == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId and key are required", nil)
	}
	mgr, err := a.MemoryManager()
	if err != nil {
		return nil, err
	}
	note, err := mgr.Get(ctx, iterID, key)
	if err != nil {
		return nil, mapC9bError(err)
	}
	limit := p.Limit
	if limit <= 0 {
		limit = 30
	}
	revs, err := mgr.ListRevisions(ctx, iterID, key, limit)
	if err != nil {
		return nil, mapC9bError(err)
	}
	if revs == nil {
		revs = []memory.Revision{}
	}
	return map[string]any{
		"note":      note,
		"revisions": revs,
		"revision":  a.viewHub().Revision(),
		"latestSeq": a.d2cLatestEventSeq(ctx),
	}, nil
}

func (a *App) handleUIIterationMemoryPut(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	actor, err := RequireHumanViewActor(req)
	if err != nil {
		return nil, err
	}
	var p uiMemoryPutParams
	if len(req.Params) > 0 {
		if err := json.Unmarshal(req.Params, &p); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid memory put params", nil)
		}
	}
	iterID := strings.TrimSpace(p.IterationID)
	key := strings.TrimSpace(p.Key)
	if iterID == "" || key == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId and key are required", nil)
	}
	if strings.TrimSpace(p.Content) == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "content is required", nil)
	}
	mgr, err := a.MemoryManager()
	if err != nil {
		return nil, err
	}
	cat := itermemory.Category(strings.TrimSpace(p.Category))
	if cat == "" {
		cat = itermemory.CategoryNote
	}
	res, err := mgr.Put(ctx, itermemory.PutRequest{
		IterationID: iterID,
		Key:         key,
		Title:       strings.TrimSpace(p.Title),
		Category:    cat,
		Tags:        p.Tags,
		Content:     p.Content,
		Pinned:      p.Pinned,
		Priority:    p.Priority,
		Actor:       itermemory.ActorHuman,
		ActorID:     actor,
		Source: memory.Source{
			Kind: itermemory.SourceHuman,
			Ref:  actor,
			Note: strings.TrimSpace(p.SourceNote),
		},
		ExpectedVersion: p.ExpectedVersion,
		UnlockForAgent:  p.UnlockForAgent,
	})
	if err != nil {
		if errors.Is(err, memory.ErrVersionConflict) {
			latest, _ := mgr.Get(ctx, iterID, key)
			raw, _ := json.Marshal(map[string]any{
				"code":   "version_conflict",
				"latest": latest,
			})
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "memory note was modified concurrently", raw)
		}
		return nil, mapC9bError(err)
	}
	a.viewHub().NotifyStoreChange()
	return map[string]any{
		"note":      res.Note,
		"revision":  a.viewHub().Revision(),
		"latestSeq": a.d2cLatestEventSeq(ctx),
	}, nil
}

func (a *App) handleUIIterationMemoryArchive(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	return a.handleUIIterationMemoryMutate(ctx, req, "archive")
}

func (a *App) handleUIIterationMemoryRestore(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	return a.handleUIIterationMemoryMutate(ctx, req, "restore")
}

func (a *App) handleUIIterationMemoryDelete(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	return a.handleUIIterationMemoryMutate(ctx, req, "delete")
}

func (a *App) handleUIIterationMemoryMutate(ctx context.Context, req *gatewayplugin.ViewCallRequest, op string) (any, error) {
	actor, err := RequireHumanViewActor(req)
	if err != nil {
		return nil, err
	}
	var p uiMemoryMutateParams
	if len(req.Params) > 0 {
		if err := json.Unmarshal(req.Params, &p); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid memory mutate params", nil)
		}
	}
	iterID := strings.TrimSpace(p.IterationID)
	key := strings.TrimSpace(p.Key)
	if iterID == "" || key == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId and key are required", nil)
	}
	mgr, err := a.MemoryManager()
	if err != nil {
		return nil, err
	}
	mreq := itermemory.MutateRequest{
		IterationID: iterID,
		Key:         key,
		Actor:       itermemory.ActorHuman,
		ActorID:     actor,
		Source: memory.Source{
			Kind: itermemory.SourceHuman,
			Ref:  actor,
		},
		ExpectedVersion: p.ExpectedVersion,
	}

	var out any
	switch op {
	case "archive":
		r, merr := mgr.Archive(ctx, mreq)
		err = merr
		if r != nil {
			out = map[string]any{"note": r.Note}
		}
	case "restore":
		r, merr := mgr.Restore(ctx, mreq)
		err = merr
		if r != nil {
			out = map[string]any{"note": r.Note}
		}
	case "delete":
		r, merr := mgr.Delete(ctx, mreq)
		err = merr
		if r != nil {
			out = map[string]any{"deleted": true, "key": key}
		}
	default:
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, fmt.Sprintf("unknown op %q", op), nil)
	}

	if err != nil {
		if errors.Is(err, memory.ErrVersionConflict) {
			latest, _ := mgr.Get(ctx, iterID, key)
			raw, _ := json.Marshal(map[string]any{
				"code":   "version_conflict",
				"latest": latest,
			})
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "memory note was modified concurrently", raw)
		}
		return nil, mapC9bError(err)
	}
	a.viewHub().NotifyStoreChange()
	if m, ok := out.(map[string]any); ok {
		m["revision"] = a.viewHub().Revision()
		m["latestSeq"] = a.d2cLatestEventSeq(ctx)
		return m, nil
	}
	return map[string]any{
		"ok":        true,
		"revision":  a.viewHub().Revision(),
		"latestSeq": a.d2cLatestEventSeq(ctx),
	}, nil
}
