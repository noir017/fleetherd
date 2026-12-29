package rework

import "context"

// ManagerIsNext reports whether the next thing that goes wrong with a task is put to the main agent: its worker has had
// all the rounds there are.
func (m *Manager) ManagerIsNext(ctx context.Context, iterationID, taskID string) (bool, error) {
	st, err := m.store.GetTaskReworkState(ctx, iterationID, taskID)
	if err != nil {
		return false, err
	}
	reworks, interventions, err := m.effectiveLimits(ctx, iterationID, st)
	return err == nil && st.ReworkCount >= reworks && st.ManagerInterventions < interventions, err
}
