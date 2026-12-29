package app

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"sort"
	"strings"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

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
		"all":          len(allItems),
		"plan_review":  0,
		"acceptance":   0,
		"permission":   0,
		"blocked":      0,
		"suggestion":   0,
		"landing_hold": 0,
		"stray_files":  0,
		"held_session": 0,
		"grant_reauth": 0,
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

// quietTooLong is when a task the plugin means to go on with by itself, and does not, is put to the person after all.
const quietTooLong = time.Hour

// listPendingDecisions is everything that waits for the person, and the one place that says so: the inbox, the sidebar
// badge, the counts and the board's "waiting for you" column are all read from it. What the plugin goes on with by
// itself, a landing under way or a failure it is about to retry, is not in it whatever the task's status reads.
func (a *App) listPendingDecisions(ctx context.Context, st *store.Store, filterIterationID string) ([]store.PendingDecisionRow, error) {
	rows, err := st.ListPendingDecisions(ctx, filterIterationID)
	if err != nil {
		return nil, err
	}
	items := rows[:0]
	quiet := st.NowMs() - quietTooLong.Milliseconds()
	for _, r := range rows {
		if r.TaskID != "" && !strings.HasPrefix(r.WaitCode, stuckPrefix) && r.CreatedAt > quiet && (r.Kind == "acceptance" || r.Kind == "blocked") {
			if settled, err := a.taskSettled(ctx, r.IterationID, r.TaskID); err == nil && !settled {
				continue
			}
		}
		items = append(items, r)
	}
	items = append(items, a.listGrantReauthDecisions(ctx, st, strings.TrimSpace(filterIterationID))...)
	items = append(items, a.stuckIterations(ctx, st, strings.TrimSpace(filterIterationID))...)
	if !a.pausedAll(ctx) { // then they hold everything, and know it
		held, err := st.ListHeldSessions(ctx, filterIterationID)
		if err != nil {
			return nil, err
		}
		items = append(items, held...)
	}
	sort.SliceStable(items, func(i, j int) bool { return items[i].CreatedAt > items[j].CreatedAt })
	return items, nil
}

// waitingFor is listPendingDecisions of one iteration, or of all, by iteration.
type waitingFor map[string][]store.PendingDecisionRow

func (a *App) waiting(ctx context.Context, st *store.Store, filterIterationID string) (waitingFor, error) {
	items, err := a.listPendingDecisions(ctx, st, filterIterationID)
	if err != nil {
		return nil, err
	}
	out := waitingFor{}
	for _, it := range items {
		out[it.IterationID] = append(out[it.IterationID], it)
	}
	return out, nil
}

func (w waitingFor) task(iterationID, taskID string) bool {
	return slices.ContainsFunc(w[iterationID], func(r store.PendingDecisionRow) bool {
		return r.TaskID == taskID && r.Kind != "landing_hold"
	})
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
