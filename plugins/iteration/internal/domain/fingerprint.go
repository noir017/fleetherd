package domain

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"sort"
)

// ComputePlanFingerprint returns a deterministic SHA-256 digest of the iteration's
// user direction, tasks, and dependency edges. Later packages compare this against
// LastPlannedFingerprint to avoid waking the manager when nothing relevant changed.
func ComputePlanFingerprint(direction string, tasks []Task, edges []TaskEdge) string {
	h := sha256.New()
	_, _ = fmt.Fprintf(h, "dir:%d:%s\n", len(direction), direction)

	sortedTasks := make([]Task, len(tasks))
	copy(sortedTasks, tasks)
	sort.Slice(sortedTasks, func(i, j int) bool {
		return sortedTasks[i].ID < sortedTasks[j].ID
	})
	for _, t := range sortedTasks {
		_, _ = fmt.Fprintf(
			h,
			"task:%s|%s|%s|%s|%s|%s|%d|%t|%s\n",
			t.ID, t.Title, t.Description, t.AcceptanceCriteria,
			t.Kind, t.Status, t.Priority, t.NeedsRecheck, t.RawRequest,
		)
	}

	sortedEdges := make([]TaskEdge, len(edges))
	copy(sortedEdges, edges)
	sort.Slice(sortedEdges, func(i, j int) bool {
		if sortedEdges[i].TaskID != sortedEdges[j].TaskID {
			return sortedEdges[i].TaskID < sortedEdges[j].TaskID
		}
		return sortedEdges[i].DependsOnTaskID < sortedEdges[j].DependsOnTaskID
	})
	for _, e := range sortedEdges {
		_, _ = fmt.Fprintf(h, "edge:%s->%s\n", e.DependsOnTaskID, e.TaskID)
	}

	return hex.EncodeToString(h.Sum(nil))
}
