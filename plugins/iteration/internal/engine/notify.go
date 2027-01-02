package engine

import (
	"context"
	"errors"
	"fmt"
	"strings"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

const actionCompletionNotify = "completion_notify"

type completionNotifyReq struct {
	Revision    int64  `json:"revision"`
	Title       string `json:"title"`
	Kind        string `json:"kind"`
	Done        int    `json:"done"`
	Total       int    `json:"total"`
	MainTopicID string `json:"mainTopicId,omitempty"`
}

func enqueueCompletionNotify(ctx context.Context, tx *store.Tx, cur store.Iteration, kind string, done, total int) error {
	rev := cur.Revision + 1
	title := strings.TrimSpace(cur.Config.Title)
	if title == "" {
		title = cur.ID
	}
	req := completionNotifyReq{
		Revision:    rev,
		Title:       title,
		Kind:        kind,
		Done:        done,
		Total:       total,
		MainTopicID: cur.MainTopicID,
	}
	return tx.PutAction(ctx, store.Action{
		ID:      fmt.Sprintf("completion-notify:%s:r%d", cur.ID, rev),
		IID:     cur.ID,
		Kind:    actionCompletionNotify,
		State:   store.ActionReady,
		Request: mustJSON(req),
	})
}

func (e *Engine) stepCompletionNotifies(ctx context.Context, it store.Iteration) error {
	if e.gw == nil || it.State != store.StateCompleted {
		return nil
	}
	acts, err := e.st.ReadyActions(ctx, it.ID, actionCompletionNotify)
	if err != nil || len(acts) == 0 {
		return err
	}
	for _, act := range acts {
		actID := act.ID
		e.spawn(it.ID, "completion-notify:"+actID, func(ctx context.Context) error {
			return e.sendCompletionNotify(ctx, it.ID, actID)
		})
	}
	return nil
}

func (e *Engine) sendCompletionNotify(ctx context.Context, iid, actID string) error {
	var cur store.Iteration
	var req completionNotifyReq
	claimed := false
	err := e.st.Tx(ctx, func(tx *store.Tx) error {
		var err error
		cur, err = tx.Iteration(ctx, iid)
		if err != nil {
			if errors.Is(err, store.ErrNotFound) {
				return nil
			}
			return err
		}
		act, err := tx.Action(ctx, actID)
		if err != nil {
			if errors.Is(err, store.ErrNotFound) {
				return nil
			}
			return err
		}
		if act.State != store.ActionReady {
			return nil
		}
		ok, err := tx.Claim(ctx, actID)
		if err != nil || !ok {
			return err
		}
		if err := jsonUnmarshal(act.Request, &req); err != nil {
			return tx.FinishAction(ctx, actID, store.ActionFailed, map[string]any{"error": err.Error(), "permanent": true}, 0)
		}
		claimed = true
		return nil
	})
	if err != nil || !claimed {
		return err
	}

	params := buildCompletionNotifyParams(cur, actID, req)
	res, sendErr := e.gw.Notify(ctx, params)
	if sendErr != nil {
		if sdk.IsGatewayRestarting(sendErr) {
			_ = e.st.Tx(ctx, func(tx *store.Tx) error {
				return tx.ReleaseAction(ctx, actID)
			})
			return sendErr
		}
		if isPermanentNotifyRefusal(sendErr) {
			e.logf("iteration %s: completion notify %s skipped: %v", cur.ID, actID, sendErr)
			_ = e.st.Tx(ctx, func(tx *store.Tx) error {
				return tx.FinishAction(ctx, actID, store.ActionDone, map[string]any{"skipped": errText(sendErr)}, 0)
			})
			return nil
		}
		_ = e.st.Tx(ctx, func(tx *store.Tx) error {
			return tx.FinishAction(ctx, actID, store.ActionReady, map[string]any{"error": errText(sendErr)}, 0)
		})
		return sendErr
	}

	_ = e.st.Tx(ctx, func(tx *store.Tx) error {
		return tx.FinishAction(ctx, actID, store.ActionDone, map[string]any{"id": res.ID, "pushed": res.Pushed}, 0)
	})
	return nil
}

func buildCompletionNotifyParams(cur store.Iteration, actID string, req completionNotifyReq) sdk.NotifyParams {
	title := strings.TrimSpace(req.Title)
	if title == "" {
		title = strings.TrimSpace(cur.Config.Title)
	}
	if title == "" {
		title = cur.ID
	}

	var heading sdk.LocalizedText
	var summary sdk.LocalizedText
	switch req.Kind {
	case "limit_max_tasks":
		heading = sdk.Localized(
			fmt.Sprintf("Iteration ended: %s", title),
			map[string]string{"zh-CN": fmt.Sprintf("迭代已结束：%s", title)},
		)
		summary = sdk.Localized(
			fmt.Sprintf("Reached task limit (%d/%d completed)", req.Done, req.Total),
			map[string]string{"zh-CN": fmt.Sprintf("已达任务上限（完成 %d/%d 项）", req.Done, req.Total)},
		)
	case "limit_deadline":
		heading = sdk.Localized(
			fmt.Sprintf("Iteration ended: %s", title),
			map[string]string{"zh-CN": fmt.Sprintf("迭代已结束：%s", title)},
		)
		summary = sdk.Localized(
			fmt.Sprintf("Reached deadline (%d/%d completed)", req.Done, req.Total),
			map[string]string{"zh-CN": fmt.Sprintf("已到截止时间（完成 %d/%d 项）", req.Done, req.Total)},
		)
	case "goal_completed":
		heading = sdk.Localized(
			fmt.Sprintf("Iteration completed: %s", title),
			map[string]string{"zh-CN": fmt.Sprintf("迭代已完成：%s", title)},
		)
		summary = sdk.Localized(
			fmt.Sprintf("Goal reached (%d/%d tasks completed)", req.Done, req.Total),
			map[string]string{"zh-CN": fmt.Sprintf("已达成目标（完成 %d/%d 项任务）", req.Done, req.Total)},
		)
	default:
		heading = sdk.Localized(
			fmt.Sprintf("Iteration completed: %s", title),
			map[string]string{"zh-CN": fmt.Sprintf("迭代已完成：%s", title)},
		)
		summary = sdk.Localized(
			fmt.Sprintf("%d/%d tasks completed", req.Done, req.Total),
			map[string]string{"zh-CN": fmt.Sprintf("已完成 %d/%d 项任务", req.Done, req.Total)},
		)
	}

	groupTitle := sdk.Localized("Iterations", map[string]string{"zh-CN": "迭代"})
	viewTitle := sdk.PlainText(title)
	pushTrue := true
	topic := cur.MainTopicID
	if topic == "" {
		topic = req.MainTopicID
	}
	tag := ""
	if topic == "" {
		tag = "iteration:" + cur.ID
	}

	return sdk.NotifyParams{
		OperationID: actID,
		ID:          fmt.Sprintf("complete:%s:r%d", cur.ID, req.Revision),
		Group: &sdk.NotificationGroup{
			ID:    "iterations",
			Title: &groupTitle,
		},
		Title: heading,
		Body:  &summary,
		Push:  &pushTrue,
		Tag:   tag,
		Topic: topic,
		OpenView: &sdk.NotificationOpenView{
			View:   "iterations",
			Title:  &viewTitle,
			Key:    "iteration:" + cur.ID,
			Params: map[string]any{"iteration": cur.ID},
			Mode:   "tab",
		},
	}
}

func isPermanentNotifyRefusal(err error) bool {
	var rpcErr *sdk.RPCError
	if !errors.As(err, &rpcErr) {
		return false
	}
	switch rpcErr.Code {
	case sdk.ErrCodeCapabilityUnavailable, sdk.ErrCodeMethodNotFound, sdk.ErrCodeInvalidParams, sdk.ErrCodePermissionDenied:
		return true
	default:
		return false
	}
}
