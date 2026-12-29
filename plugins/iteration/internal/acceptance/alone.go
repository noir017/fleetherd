package acceptance

// Alone keeps a task from being accepted, turned down or landed until release is called. It waits for what is under way.
func (m *Manager) Alone(iterationID, taskID string) (release func()) {
	return m.lockTask(iterationID, taskID)
}
