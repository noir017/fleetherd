package rework

import (
	"context"
	"fmt"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/topicsclient"
)

// CallOff ends the main agent's turn about a task, because what it was asked about does not count any more.
func (m *Manager) CallOff(ctx context.Context, iterationID, taskID, reason string) error {
	defer m.lockTask(iterationID, taskID)()
	ivs, err := m.store.ListReworkInterventions(ctx, iterationID, taskID)
	if err != nil || len(ivs) == 0 {
		return err
	}
	iv := ivs[len(ivs)-1]
	if !iv.State.IsTerminal() {
		if _, err := m.store.FinishReworkIntervention(ctx, iterationID, taskID, iv.InterventionNo, store.InterventionFailed, "", "", "{}", reason); err != nil {
			return err
		}
		if iv.PlannerSessionID != "" && iv.PlannerLeaseToken != "" {
			_, _ = m.store.ReleasePlannerLease(ctx, iterationID, iv.PlannerSessionID, iv.PlannerLeaseToken)
		}
	}
	if m.topics == nil {
		return nil
	}
	return topicsclient.CallOff(ctx, m.topics, iv.TopicID, fmt.Sprintf("iter-call-off:%s:%s:m%d", iterationID, taskID, iv.InterventionNo), reason)
}
