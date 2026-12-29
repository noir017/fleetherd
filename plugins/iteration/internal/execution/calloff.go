package execution

import (
	"context"
	"fmt"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/topicsclient"
)

// CallOff ends whatever a task has under way, because it does not count any more. Nobody is told that it failed.
func (m *Manager) CallOff(ctx context.Context, iterationID, taskID, outcome, reason string) error {
	unlock, err := m.lockTask(ctx, iterationID, taskID)
	if err != nil {
		return err
	}
	defer unlock()
	all, err := m.store.ListAttemptSessions(ctx, iterationID, taskID)
	if err != nil || len(all) == 0 {
		return err
	}
	last := all[len(all)-1]
	// On record first: what still comes from it is turned away then.
	if _, _, err := m.store.FinishAttemptSession(ctx, iterationID, taskID, last.AttemptNo, store.SessionStateStopped, domain.AttemptCancelled,
		outcome, reason, fmt.Sprintf("evt-called-off:%s:%s:a%d", iterationID, taskID, last.AttemptNo), "plugin:iteration"); err != nil {
		return err
	}
	if m.topics == nil {
		return nil
	}
	return topicsclient.CallOff(ctx, m.topics, last.TopicID, fmt.Sprintf("iter-call-off:%s:%s:a%d", iterationID, taskID, last.AttemptNo), reason)
}
