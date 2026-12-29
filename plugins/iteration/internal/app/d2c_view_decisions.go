package app

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

type uiDecisionsListParams struct {
	IterationID string `json:"iterationId,omitempty"`
	Kind        string `json:"kind,omitempty"`
}

type uiDecisionSuggestionDecideParams struct {
	SuggestionID string `json:"suggestionId"`
	Decision     string `json:"decision"`
	Reason       string `json:"reason,omitempty"`
}

func (a *App) handleUIDecisionsList(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	if _, err := RequireHumanViewActor(req); err != nil {
		return nil, err
	}
	var p uiDecisionsListParams
	if len(req.Params) > 0 {
		if err := json.Unmarshal(req.Params, &p); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid decisions list params", nil)
		}
	}
	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}

	allItems, err := a.listPendingDecisions(ctx, st, strings.TrimSpace(p.IterationID))
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}

	countsByKind := map[string]int{
		"all":            len(allItems),
		"plan_review":    0,
		"acceptance":     0,
		"permission":     0,
		"blocked":        0,
		"grant_required": 0,
		"suggestion":     0,
		"landing_hold":   0,
	}
	iterSeen := make(map[string]string)
	for _, it := range allItems {
		countsByKind[it.Kind]++
		iterSeen[it.IterationID] = it.IterationTitle
	}

	filterKind := strings.TrimSpace(p.Kind)
	filtered := allItems
	if filterKind != "" && filterKind != "all" {
		filtered = make([]store.PendingDecisionRow, 0, len(allItems))
		for _, it := range allItems {
			if it.Kind == filterKind {
				filtered = append(filtered, it)
			}
		}
	}

	iterOpts := make([]map[string]string, 0, len(iterSeen))
	for id, title := range iterSeen {
		iterOpts = append(iterOpts, map[string]string{
			"id":    id,
			"title": title,
		})
	}
	// Deterministic order by iteration id.
	for i := 1; i < len(iterOpts); i++ {
		for j := i; j > 0 && iterOpts[j]["id"] < iterOpts[j-1]["id"]; j-- {
			iterOpts[j], iterOpts[j-1] = iterOpts[j-1], iterOpts[j]
		}
	}

	return map[string]any{
		"items":        filtered,
		"totalCount":   len(allItems),
		"countsByKind": countsByKind,
		"iterations":   iterOpts,
		"revision":     a.viewHub().Revision(),
		"latestSeq":    a.d2cLatestEventSeq(ctx),
	}, nil
}

// listPendingDecisions merges store-level pending decisions with runtime grant checks
// so running iterations stopped for missing or revoked authorization also appear in "waiting for me".
func (a *App) listPendingDecisions(ctx context.Context, st *store.Store, filterIterationID string) ([]store.PendingDecisionRow, error) {
	items, err := st.ListPendingDecisions(ctx, filterIterationID)
	if err != nil {
		return nil, err
	}
	if a.scopeGrantsLister() == nil && a.scopeGrantGetter() == nil {
		return items, nil
	}
	iterIDs, err := st.ListIterationIDsByStatus(ctx, domain.IterationRunning)
	if err != nil {
		return items, nil
	}
	filterID := strings.TrimSpace(filterIterationID)
	for _, iterID := range iterIDs {
		if filterID != "" && iterID != filterID {
			continue
		}
		it, gErr := st.GetIteration(ctx, iterID)
		if gErr != nil || it.Status != domain.IterationRunning {
			continue
		}
		if _, denyCode, ok := a.checkIterationScopeGrant(ctx, st, it.ID); !ok {
			items = append(items, store.PendingDecisionRow{
				ID:             fmt.Sprintf("grant:%s", it.ID),
				Kind:           "grant_required",
				IterationID:    it.ID,
				IterationTitle: it.Title,
				Summary:        denyCode,
				CanInline:      false,
				TargetTab:      "grants",
				CreatedAt:      it.UpdatedAt,
			})
		}
	}
	for i := 1; i < len(items); i++ {
		for j := i; j > 0 && items[j].CreatedAt > items[j-1].CreatedAt; j-- {
			items[j], items[j-1] = items[j-1], items[j]
		}
	}
	return items, nil
}

func (a *App) handleUIDecisionsSuggestionDecide(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	actor, err := RequireHumanViewActor(req)
	if err != nil {
		return nil, err
	}
	var p uiDecisionSuggestionDecideParams
	if len(req.Params) > 0 {
		if err := json.Unmarshal(req.Params, &p); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid suggestion decide params", nil)
		}
	}
	sugID := strings.TrimSpace(p.SuggestionID)
	decision := strings.TrimSpace(p.Decision)
	if sugID == "" || (decision != "accepted" && decision != "dismissed") {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "suggestionId and decision (accepted|dismissed) are required", nil)
	}
	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	nowMs := st.NowMs()
	updated, err := st.UpdateCollabSuggestionStatus(
		ctx,
		sugID,
		decision,
		actor,
		p.Reason,
		fmt.Sprintf("ev-sug:%s:%s:%d", sugID, decision, nowMs),
	)
	if err != nil {
		return nil, d2cMapStoreErr(err)
	}
	a.viewHub().NotifyStoreChange()
	_, _ = a.badgeHub().SyncNow(ctx)

	return map[string]any{
		"suggestion": updated,
		"revision":   a.viewHub().Revision(),
		"latestSeq":  a.d2cLatestEventSeq(ctx),
	}, nil
}
