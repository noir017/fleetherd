package engine

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strings"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

type topicVisSummary struct {
	active   bool
	runCount int
	latest   store.Run
}

// stepTopicVisibilities keeps each managed work session's sidebar visibility in sync with its runs:
// active runs stay visible, while topics whose runs have all ended collapse into the Finished section
// carrying their role badge, task/run title, and completion timestamp.
func (e *Engine) stepTopicVisibilities(ctx context.Context, it store.Iteration) error {
	if e.gw == nil {
		return nil
	}
	runs, err := e.st.IterationRuns(ctx, it.ID)
	if err != nil {
		return err
	}
	if len(runs) == 0 {
		return nil
	}
	tasks, err := e.st.Tasks(ctx, it.ID)
	if err != nil {
		return err
	}
	taskByID := make(map[string]store.Task, len(tasks))
	for _, t := range tasks {
		taskByID[t.ID] = t
	}

	mainKey := mainTopicKey(it.ID)
	legacyMainKey := legacyManagerTopicKey(it.ID)
	byTopic := make(map[string]*topicVisSummary)
	for _, r := range runs {
		if r.TopicID == "" {
			continue
		}
		if it.MainTopicID != "" && r.TopicID == it.MainTopicID {
			continue
		}
		if r.TopicKey == mainKey {
			continue
		}
		if it.MainTopicID == "" && r.Role == store.RoleManager && r.TopicKey == legacyMainKey {
			continue
		}
		sum := byTopic[r.TopicID]
		if sum == nil {
			sum = &topicVisSummary{latest: r}
			byTopic[r.TopicID] = sum
		}
		sum.runCount++
		if r.EndedAt == 0 {
			sum.active = true
		}
		if runLater(r, sum.latest) {
			sum.latest = r
		}
	}

	for topicID, sum := range byTopic {
		var (
			vis      sdk.TopicVisibility
			reason   string
			finished *sdk.TopicFinishedSummary
			sig      string
		)
		if sum.active {
			vis = sdk.TopicVisibilityVisible
			reason = "work_resumed"
			sig = fmt.Sprintf("v:%d", sum.runCount)
		} else {
			vis = sdk.TopicVisibilityCollapsed
			reason = "work_finished"
			title := finishedTopicTitle(sum.latest, taskByID, it.Config.Title)
			finished = &sdk.TopicFinishedSummary{
				Badge:      sum.latest.Role,
				Title:      title,
				FinishedAt: sum.latest.EndedAt,
			}
			sig = fmt.Sprintf("c:%d:%s:%d:%s", sum.runCount, finished.Badge, finished.FinishedAt, finished.Title)
		}
		e.mu.Lock()
		synced := e.visSync[topicID] == sig
		e.mu.Unlock()
		if synced {
			continue
		}

		tid := topicID
		params := sdk.SetTopicVisibilityParams{
			OperationID: visOperationID(tid, sig),
			TopicID:     tid,
			Visibility:  vis,
			Reason:      reason,
			Finished:    finished,
		}
		e.spawn(it.ID, "vis:"+tid, func(ctx context.Context) error {
			return e.applyTopicVisibility(ctx, it.ID, tid, sig, params)
		})
	}
	return nil
}

func (e *Engine) applyTopicVisibility(ctx context.Context, iid, topicID, sig string, params sdk.SetTopicVisibilityParams) error {
	_, err := e.gw.SetTopicVisibility(ctx, params)
	if err == nil {
		e.mu.Lock()
		e.visSync[topicID] = sig
		e.mu.Unlock()
		return nil
	}
	if isPermanentVisibilityRefusal(err) {
		e.logf("iteration %s: set topic visibility %s (%s): %v", iid, topicID, params.Visibility, err)
		e.mu.Lock()
		e.visSync[topicID] = sig
		e.mu.Unlock()
		return nil
	}
	return err
}

func isPermanentVisibilityRefusal(err error) bool {
	if permanent(err) {
		return true
	}
	switch rpcReason(err) {
	case "topic_failed", "primary_topic", "not_found", "topic_not_found", "control_blocked", "waiting_human", "operation_conflict":
		return true
	default:
		return false
	}
}

func runLater(a, b store.Run) bool {
	if a.EndedAt != b.EndedAt {
		return a.EndedAt > b.EndedAt
	}
	if a.StartedAt != b.StartedAt {
		return a.StartedAt > b.StartedAt
	}
	return a.ID > b.ID
}

func finishedTopicTitle(r store.Run, tasks map[string]store.Task, iterTitle string) string {
	if r.Task != "" {
		if t, ok := tasks[r.Task]; ok {
			title := strings.TrimSpace(t.Spec.Title)
			if title != "" {
				return clip(t.ID+" "+title, 120)
			}
			return clip(t.ID, 120)
		}
		return clip(r.Task, 120)
	}
	if purpose := strings.TrimSpace(r.Input.Purpose); purpose != "" && purpose != r.Role {
		if base := strings.TrimSpace(iterTitle); base != "" {
			return clip(base+" · "+purpose, 120)
		}
		return clip(purpose, 120)
	}
	return clip(strings.TrimSpace(iterTitle), 120)
}

func visOperationID(topicID, sig string) string {
	sum := sha256.Sum256([]byte(topicID + "\x00" + sig))
	return "vis:" + topicID + ":" + hex.EncodeToString(sum[:6])
}
