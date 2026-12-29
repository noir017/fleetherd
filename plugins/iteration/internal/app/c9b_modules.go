package app

import (
	"context"
	"encoding/json"
	"errors"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
	"github.com/noir017/fleetherd/sdk/go/memory"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/itermemory"
)

func init() {
	registerModule("c9b", registerC9bModules)
}

func registerC9bModules(r *Registry, a *App) {
	r.Register("iteration.memory.put", a.handleMemoryPut)
	r.Register("iteration.memory.get", a.handleMemoryGet)
	r.Register("iteration.memory.list", a.handleMemoryList)
	r.Register("iteration.memory.search", a.handleMemorySearch)
	r.Register("iteration.memory.revisions", a.handleMemoryRevisions)
	r.Register("iteration.memory.archive", a.handleMemoryArchive)
	r.Register("iteration.memory.restore", a.handleMemoryRestore)
	r.Register("iteration.memory.delete", a.handleMemoryDelete)
	r.Register("iteration.memory.context", a.handleMemoryContext)
	r.Register("iteration.memory.purge", a.handleMemoryPurge)
}

func mapC9bError(err error) error {
	switch {
	case errors.Is(err, memory.ErrHumanOwned):
		data, _ := json.Marshal(map[string]any{"reason": "human_owned"})
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, err.Error(), data)
	case errors.Is(err, itermemory.ErrUnauthorizedActor),
		errors.Is(err, itermemory.ErrAuthorityBoundary),
		errors.Is(err, itermemory.ErrHumanActionRequired):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, err.Error(), nil)
	case errors.Is(err, memory.ErrVersionConflict):
		data, _ := json.Marshal(map[string]any{"reason": "version_conflict"})
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), data)
	case errors.Is(err, memory.ErrIdempotencyConflict):
		data, _ := json.Marshal(map[string]any{"reason": "idempotency_conflict"})
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), data)
	case errors.Is(err, domain.ErrNotFound),
		errors.Is(err, memory.ErrNotFound):
		data, _ := json.Marshal(map[string]any{"reason": "not_found"})
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), data)
	case errors.Is(err, itermemory.ErrInvalidInput),
		errors.Is(err, itermemory.ErrInvalidSource),
		errors.Is(err, memory.ErrInvalidInput):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	default:
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
}

// MemoryManager returns an itermemory.Manager bound to this App's stores.
func (a *App) MemoryManager() (*itermemory.Manager, error) {
	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	mem, err := a.MemoryStore()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	return itermemory.NewManager(st, mem), nil
}

func (a *App) handleMemoryPut(ctx context.Context, raw json.RawMessage) (any, error) {
	var req itermemory.PutRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid memory put params", nil)
	}
	mgr, err := a.MemoryManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.Put(ctx, req)
	if err != nil {
		return nil, mapC9bError(err)
	}
	return res, nil
}

func (a *App) handleMemoryGet(ctx context.Context, raw json.RawMessage) (any, error) {
	var req struct {
		IterationID string `json:"iterationId"`
		Key         string `json:"key"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid memory get params", nil)
	}
	mgr, err := a.MemoryManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.Get(ctx, req.IterationID, req.Key)
	if err != nil {
		return nil, mapC9bError(err)
	}
	return res, nil
}

func (a *App) handleMemoryList(ctx context.Context, raw json.RawMessage) (any, error) {
	var req itermemory.ListRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid memory list params", nil)
	}
	mgr, err := a.MemoryManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.List(ctx, req)
	if err != nil {
		return nil, mapC9bError(err)
	}
	return res, nil
}

func (a *App) handleMemorySearch(ctx context.Context, raw json.RawMessage) (any, error) {
	var req itermemory.SearchRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid memory search params", nil)
	}
	mgr, err := a.MemoryManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.Search(ctx, req)
	if err != nil {
		return nil, mapC9bError(err)
	}
	return res, nil
}

func (a *App) handleMemoryRevisions(ctx context.Context, raw json.RawMessage) (any, error) {
	var req struct {
		IterationID string `json:"iterationId"`
		Key         string `json:"key"`
		Limit       int    `json:"limit,omitempty"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid memory revisions params", nil)
	}
	mgr, err := a.MemoryManager()
	if err != nil {
		return nil, err
	}
	revs, err := mgr.ListRevisions(ctx, req.IterationID, req.Key, req.Limit)
	if err != nil {
		return nil, mapC9bError(err)
	}
	return map[string]any{"revisions": revs}, nil
}

func (a *App) handleMemoryArchive(ctx context.Context, raw json.RawMessage) (any, error) {
	var req itermemory.MutateRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid memory archive params", nil)
	}
	mgr, err := a.MemoryManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.Archive(ctx, req)
	if err != nil {
		return nil, mapC9bError(err)
	}
	return res, nil
}

func (a *App) handleMemoryRestore(ctx context.Context, raw json.RawMessage) (any, error) {
	var req itermemory.MutateRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid memory restore params", nil)
	}
	mgr, err := a.MemoryManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.Restore(ctx, req)
	if err != nil {
		return nil, mapC9bError(err)
	}
	return res, nil
}

func (a *App) handleMemoryDelete(ctx context.Context, raw json.RawMessage) (any, error) {
	var req itermemory.MutateRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid memory delete params", nil)
	}
	mgr, err := a.MemoryManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.Delete(ctx, req)
	if err != nil {
		return nil, mapC9bError(err)
	}
	return res, nil
}

func (a *App) handleMemoryContext(ctx context.Context, raw json.RawMessage) (any, error) {
	var req struct {
		IterationID     string                `json:"iterationId"`
		Role            itermemory.ActorRole  `json:"role"`
		TaskID          string                `json:"taskId,omitempty"`
		MaxBytes        int                   `json:"maxBytes,omitempty"`
		MaxItems        int                   `json:"maxItems,omitempty"`
		Categories      []itermemory.Category `json:"categories,omitempty"`
		Tags            []string              `json:"tags,omitempty"`
		IncludeArchived bool                  `json:"includeArchived,omitempty"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid memory context params", nil)
	}
	mgr, err := a.MemoryManager()
	if err != nil {
		return nil, err
	}
	switch req.Role {
	case itermemory.ActorManager:
		res, err := mgr.SelectForManager(ctx, itermemory.ManagerContextRequest{
			IterationID:     req.IterationID,
			MaxBytes:        req.MaxBytes,
			MaxItems:        req.MaxItems,
			Categories:      req.Categories,
			Tags:            req.Tags,
			IncludeArchived: req.IncludeArchived,
		})
		if err != nil {
			return nil, mapC9bError(err)
		}
		return res, nil
	case itermemory.ActorWorker:
		res, err := mgr.SelectForWorker(ctx, itermemory.WorkerContextRequest{
			IterationID: req.IterationID,
			TaskID:      req.TaskID,
			MaxBytes:    req.MaxBytes,
			MaxItems:    req.MaxItems,
			Categories:  req.Categories,
			Tags:        req.Tags,
		})
		if err != nil {
			return nil, mapC9bError(err)
		}
		return res, nil
	default:
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "role must be manager or worker", nil)
	}
}

func (a *App) handleMemoryPurge(ctx context.Context, raw json.RawMessage) (any, error) {
	var req itermemory.PurgeIterationRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid memory purge params", nil)
	}
	mgr, err := a.MemoryManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.PurgeIteration(ctx, req)
	if err != nil {
		return nil, mapC9bError(err)
	}
	return res, nil
}
