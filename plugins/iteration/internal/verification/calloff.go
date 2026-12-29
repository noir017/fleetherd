package verification

import (
	"context"
	"fmt"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/topicsclient"
)

// CallOff ends whatever is being verified of a task, and what was found out about it, because it does not count any more.
func (m *Manager) CallOff(ctx context.Context, iterationID, taskID, reason string) error {
	unlock, err := m.lockTask(ctx, iterationID, taskID)
	if err != nil {
		return err
	}
	defer unlock()
	runs, err := m.store.ListVerificationRuns(ctx, iterationID, taskID)
	if err != nil || len(runs) == 0 {
		return err
	}
	for _, run := range runs {
		if run.Outcome == store.VerificationPassed || run.Outcome == store.VerificationWaived || !run.Outcome.IsTerminal() {
			if _, _, err := m.store.InvalidateVerificationRun(ctx, iterationID, taskID, run.VerificationNo, reason, "plugin:iteration"); err != nil {
				return err
			}
		}
	}
	if m.topics == nil {
		return nil
	}
	last := runs[len(runs)-1]
	return topicsclient.CallOff(ctx, m.topics, last.TopicID, fmt.Sprintf("iter-call-off:%s:%s:v%d", iterationID, taskID, last.VerificationNo), reason)
}
