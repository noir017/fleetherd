package app

import (
	"context"
	"encoding/json"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

type uiHistoryListParams struct {
	IterationID string `json:"iterationId"`
	TaskID      string `json:"taskId,omitempty"`
	Actor       string `json:"actor,omitempty"`
	Query       string `json:"query,omitempty"`
	Limit       int    `json:"limit,omitempty"`
	Offset      int    `json:"offset,omitempty"`
}

func (a *App) handleUIIterationHistoryList(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	if _, err := RequireHumanViewActor(req); err != nil {
		return nil, err
	}
	var p uiHistoryListParams
	if len(req.Params) > 0 {
		if err := json.Unmarshal(req.Params, &p); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid history list params", nil)
		}
	}
	iterID := strings.TrimSpace(p.IterationID)
	if iterID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	if _, err := st.GetIteration(ctx, iterID); err != nil {
		return nil, d2cMapStoreErr(err)
	}

	events, err := st.ListIterationHistoryEvents(ctx, iterID, store.HistoryFilter{
		TaskID: p.TaskID,
		Actor:  p.Actor,
		Query:  p.Query,
		Limit:  p.Limit,
		Offset: p.Offset,
	})
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	tasks, actors, err := st.ListHistoryFilterOptions(ctx, iterID)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	managerCalls, err := st.ListManagerCalls(ctx, iterID, 100)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	retrospectives, err := st.ListRetrospectiveReports(ctx, iterID, 50)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}

	var managerTotalTokens int64
	for _, mc := range managerCalls {
		managerTotalTokens += mc.TotalTokens
	}

	return map[string]any{
		"iterationId":        iterID,
		"events":             events,
		"managerCalls":       managerCalls,
		"managerTotalTokens": managerTotalTokens,
		"retrospectives":     retrospectives,
		"filterOptions": map[string]any{
			"tasks":  tasks,
			"actors": actors,
		},
		"revision":  a.viewHub().Revision(),
		"latestSeq": a.d2cLatestEventSeq(ctx),
	}, nil
}
