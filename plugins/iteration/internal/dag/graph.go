package dag

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"sort"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

var (
	ErrMissingTask    = errors.New("missing task in dependency edge")
	ErrSelfDependency = errors.New("task cannot depend on itself")
	ErrDuplicateEdge  = errors.New("duplicate dependency edge")
	ErrCycleDetected  = errors.New("dependency cycle detected")
	ErrNotReopenable  = errors.New("only accepted tasks can be reopened")
)

// EdgeInput represents a directed dependency: TaskID depends on DependsOnTaskID.
type EdgeInput struct {
	TaskID          string `json:"taskId"`
	DependsOnTaskID string `json:"dependsOnTaskId"`
}

// GraphUpdate describes a batch DAG mutation.
type GraphUpdate struct {
	Add        []EdgeInput `json:"add,omitempty"`
	Remove     []EdgeInput `json:"remove,omitempty"`
	ReplaceAll bool        `json:"replaceAll,omitempty"`
}

type edgeKey struct {
	taskID string
	depID  string
}

// ValidateEdges verifies that edges reference existing tasks, contain no self-loops,
// no duplicates, and no direct or indirect cycles.
func ValidateEdges(existingTaskIDs map[string]struct{}, edges []EdgeInput) error {
	seen := make(map[edgeKey]struct{}, len(edges))
	adj := make(map[string][]string, len(existingTaskIDs))
	inDegree := make(map[string]int, len(existingTaskIDs))
	for id := range existingTaskIDs {
		inDegree[id] = 0
	}

	for _, e := range edges {
		if _, ok := existingTaskIDs[e.TaskID]; !ok {
			return fmt.Errorf("%w: task %q does not exist", ErrMissingTask, e.TaskID)
		}
		if _, ok := existingTaskIDs[e.DependsOnTaskID]; !ok {
			return fmt.Errorf("%w: prerequisite %q does not exist", ErrMissingTask, e.DependsOnTaskID)
		}
		if e.TaskID == e.DependsOnTaskID {
			return fmt.Errorf("%w: %s -> %s", ErrSelfDependency, e.TaskID, e.DependsOnTaskID)
		}
		k := edgeKey{taskID: e.TaskID, depID: e.DependsOnTaskID}
		if _, dup := seen[k]; dup {
			return fmt.Errorf("%w: %s depends on %s", ErrDuplicateEdge, e.TaskID, e.DependsOnTaskID)
		}
		seen[k] = struct{}{}
		adj[e.DependsOnTaskID] = append(adj[e.DependsOnTaskID], e.TaskID)
		inDegree[e.TaskID]++
	}

	if cycle := findCycle(existingTaskIDs, adj, inDegree); len(cycle) > 0 {
		return fmt.Errorf("%w: %s", ErrCycleDetected, strings.Join(cycle, " -> "))
	}
	return nil
}

func findCycle(nodes map[string]struct{}, adj map[string][]string, inDegree map[string]int) []string {
	queue := make([]string, 0, len(nodes))
	for id := range nodes {
		if inDegree[id] == 0 {
			queue = append(queue, id)
		}
	}
	sort.Strings(queue)

	visited := 0
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		visited++
		nexts := adj[cur]
		sort.Strings(nexts)
		for _, nxt := range nexts {
			inDegree[nxt]--
			if inDegree[nxt] == 0 {
				queue = append(queue, nxt)
			}
		}
	}
	if visited == len(nodes) {
		return nil
	}

	// Reconstruct one concrete cycle path for diagnostics using DFS.
	const (
		unvisited = 0
		visiting  = 1
		done      = 2
	)
	color := make(map[string]int, len(nodes))
	parent := make(map[string]string, len(nodes))
	allIDs := make([]string, 0, len(nodes))
	for id := range nodes {
		allIDs = append(allIDs, id)
	}
	sort.Strings(allIDs)

	var cyclePath []string
	var dfs func(u string) bool
	dfs = func(u string) bool {
		color[u] = visiting
		nexts := adj[u]
		sort.Strings(nexts)
		for _, v := range nexts {
			if color[v] == visiting {
				path := []string{v}
				for cur := u; cur != v && cur != ""; cur = parent[cur] {
					path = append(path, cur)
				}
				path = append(path, v)
				for i, j := 0, len(path)-1; i < j; i, j = i+1, j-1 {
					path[i], path[j] = path[j], path[i]
				}
				cyclePath = path
				return true
			}
			if color[v] == unvisited {
				parent[v] = u
				if dfs(v) {
					return true
				}
			}
		}
		color[u] = done
		return false
	}

	for _, id := range allIDs {
		if color[id] == unvisited && dfs(id) {
			return cyclePath
		}
	}
	return []string{"cycle"}
}

// ApplyUpdate validates and applies a batch DAG update atomically.
// If validation fails, the transaction rolls back and the stored graph remains unchanged.
func ApplyUpdate(
	ctx context.Context,
	st *store.Store,
	iterationID string,
	upd GraphUpdate,
	eventID, actor string,
) ([]domain.TaskEdge, error) {
	var result []domain.TaskEdge
	err := st.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := st.GetIterationTx(ctx, tx, iterationID); err != nil {
			return err
		}
		tasks, err := st.ListTasksTx(ctx, tx, iterationID)
		if err != nil {
			return err
		}
		taskSet := make(map[string]struct{}, len(tasks))
		for _, t := range tasks {
			taskSet[t.ID] = struct{}{}
		}

		current, err := st.ListEdgesTx(ctx, tx, iterationID)
		if err != nil {
			return err
		}

		var candidate []EdgeInput
		if upd.ReplaceAll {
			candidate = append(candidate, upd.Add...)
		} else {
			removeSet := make(map[edgeKey]struct{}, len(upd.Remove))
			for _, r := range upd.Remove {
				if _, ok := taskSet[r.TaskID]; !ok {
					return fmt.Errorf("%w: task %q does not exist", ErrMissingTask, r.TaskID)
				}
				if _, ok := taskSet[r.DependsOnTaskID]; !ok {
					return fmt.Errorf("%w: prerequisite %q does not exist", ErrMissingTask, r.DependsOnTaskID)
				}
				removeSet[edgeKey{taskID: r.TaskID, depID: r.DependsOnTaskID}] = struct{}{}
			}
			for _, e := range current {
				k := edgeKey{taskID: e.TaskID, depID: e.DependsOnTaskID}
				if _, drop := removeSet[k]; !drop {
					candidate = append(candidate, EdgeInput{
						TaskID:          e.TaskID,
						DependsOnTaskID: e.DependsOnTaskID,
					})
				}
			}
			candidate = append(candidate, upd.Add...)
		}

		if err := ValidateEdges(taskSet, candidate); err != nil {
			return err
		}

		now := st.NowMs()
		persisted := make([]domain.TaskEdge, 0, len(candidate))
		for _, e := range candidate {
			persisted = append(persisted, domain.TaskEdge{
				IterationID:     iterationID,
				TaskID:          e.TaskID,
				DependsOnTaskID: e.DependsOnTaskID,
				CreatedAt:       now,
			})
		}
		sort.Slice(persisted, func(i, j int) bool {
			if persisted[i].TaskID != persisted[j].TaskID {
				return persisted[i].TaskID < persisted[j].TaskID
			}
			return persisted[i].DependsOnTaskID < persisted[j].DependsOnTaskID
		})

		if err := st.ReplaceEdgesTx(ctx, tx, iterationID, persisted); err != nil {
			return err
		}
		if _, err := st.RefreshPlanFingerprintTx(ctx, tx, iterationID); err != nil {
			return err
		}
		if eventID != "" {
			if _, err := st.AppendEventTx(ctx, tx, domain.Event{
				EventID:     eventID,
				IterationID: iterationID,
				Kind:        "dag.updated",
				Actor:       actor,
				PayloadJSON: fmt.Sprintf(`{"edgeCount":%d}`, len(persisted)),
			}); err != nil {
				return err
			}
		}
		result = persisted
		return nil
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

// UnsatisfiedDep describes one direct prerequisite that does not yet satisfy a task.
type UnsatisfiedDep struct {
	TaskID       string            `json:"taskId"`
	Status       domain.TaskStatus `json:"status"`
	NeedsRecheck bool              `json:"needsRecheck,omitempty"`
}

// TaskGraphInfo captures upstream/downstream relations and blocking chains for one task.
type TaskGraphInfo struct {
	TaskID              string           `json:"taskId"`
	Ready               bool             `json:"ready"`
	DirectPrerequisites []string         `json:"directPrerequisites,omitempty"`
	Downstream          []string         `json:"downstream,omitempty"`
	Unsatisfied         []UnsatisfiedDep `json:"unsatisfied,omitempty"`
	BlockingChains      [][]string       `json:"blockingChains,omitempty"`
}

// ReadyReport summarizes ready tasks and per-task dependency/blocking state.
type ReadyReport struct {
	Ready []domain.Task            `json:"ready"`
	Info  map[string]TaskGraphInfo `json:"info"`
}

// ComputeReady evaluates the DAG to find runnable tasks and blocking chains.
// Only queued tasks without needs_recheck whose direct prerequisites are ALL accepted are ready.
// Failed, pending_accept, verifying, running, and reopened tasks do NOT satisfy dependencies. One that was skipped or
// cancelled is done without: nothing will ever come of it, and what it waited for is waited for in its place.
func ComputeReady(tasks []domain.Task, edges []domain.TaskEdge) ReadyReport {
	byID := make(map[string]domain.Task, len(tasks))
	for _, t := range tasks {
		byID[t.ID] = t
	}

	prereqs := make(map[string][]string, len(tasks))
	downstream := make(map[string][]string, len(tasks))
	for _, e := range edges {
		prereqs[e.TaskID] = append(prereqs[e.TaskID], e.DependsOnTaskID)
		downstream[e.DependsOnTaskID] = append(downstream[e.DependsOnTaskID], e.TaskID)
	}
	for id := range prereqs {
		sort.Strings(prereqs[id])
	}
	for id := range downstream {
		sort.Strings(downstream[id])
	}

	report := ReadyReport{
		Info: make(map[string]TaskGraphInfo, len(tasks)),
	}

	for _, t := range tasks {
		unsat := unsatisfied(t.ID, byID, prereqs)

		isReady := t.Status == domain.TaskQueued && !t.NeedsRecheck && len(unsat) == 0
		var chains [][]string
		if len(unsat) > 0 {
			chains = buildBlockingChains(t.ID, byID, prereqs)
		}

		report.Info[t.ID] = TaskGraphInfo{
			TaskID:              t.ID,
			Ready:               isReady,
			DirectPrerequisites: prereqs[t.ID],
			Downstream:          downstream[t.ID],
			Unsatisfied:         unsat,
			BlockingChains:      chains,
		}
		if isReady {
			report.Ready = append(report.Ready, t)
		}
	}

	sort.Slice(report.Ready, func(i, j int) bool {
		if report.Ready[i].Priority != report.Ready[j].Priority {
			return report.Ready[i].Priority > report.Ready[j].Priority
		}
		if report.Ready[i].Seq != report.Ready[j].Seq {
			return report.Ready[i].Seq < report.Ready[j].Seq
		}
		return report.Ready[i].ID < report.Ready[j].ID
	})

	return report
}

func unsatisfied(taskID string, byID map[string]domain.Task, prereqs map[string][]string) []UnsatisfiedDep {
	var out []UnsatisfiedDep
	seen := map[string]bool{taskID: true}
	var walk func(id string)
	walk = func(id string) {
		for _, depID := range prereqs[id] {
			if seen[depID] {
				continue
			}
			seen[depID] = true
			dep, ok := byID[depID]
			switch {
			case !ok:
				out = append(out, UnsatisfiedDep{TaskID: depID, Status: domain.TaskBlocked})
			case dep.Status == domain.TaskSkipped, dep.Status == domain.TaskCancelled:
				walk(depID)
			case dep.Status != domain.TaskAccepted, dep.NeedsRecheck:
				out = append(out, UnsatisfiedDep{TaskID: dep.ID, Status: dep.Status, NeedsRecheck: dep.NeedsRecheck})
			}
		}
	}
	walk(taskID)
	return out
}

func buildBlockingChains(targetID string, byID map[string]domain.Task, prereqs map[string][]string) [][]string {
	var chains [][]string
	var walk func(cur string, suffix []string, depth int)
	walk = func(cur string, suffix []string, depth int) {
		if depth > len(byID)+1 {
			return
		}
		unsatDeps := unsatisfied(cur, byID, prereqs)
		if len(unsatDeps) == 0 {
			if len(suffix) > 1 {
				chain := make([]string, len(suffix))
				copy(chain, suffix)
				chains = append(chains, chain)
			}
			return
		}
		for _, dep := range unsatDeps {
			nextSuffix := append([]string{dep.TaskID}, suffix...)
			walk(dep.TaskID, nextSuffix, depth+1)
		}
	}
	walk(targetID, []string{targetID}, 0)
	return chains
}

// ReopenResult describes the task reopened and all downstream tasks marked for recheck.
type ReopenResult struct {
	Task               domain.Task `json:"task"`
	AffectedDownstream []string    `json:"affectedDownstream"`
}

// ReopenTask transitions an accepted task to reopened and marks all transitive downstream
// tasks with needs_recheck=true in one atomic transaction.
func ReopenTask(
	ctx context.Context,
	st *store.Store,
	iterationID, taskID string,
	expectedVersion int64,
	reason, eventID, actor string,
) (ReopenResult, error) {
	if strings.TrimSpace(reason) == "" {
		reason = "upstream task reopened"
	}
	var res ReopenResult
	err := st.WithTx(ctx, func(tx *sql.Tx) error {
		cur, err := st.GetTaskTx(ctx, tx, iterationID, taskID)
		if err != nil {
			return err
		}
		if cur.Status != domain.TaskAccepted {
			return fmt.Errorf("%w: task %q has status %q", ErrNotReopenable, taskID, cur.Status)
		}

		reopened, err := st.UpdateTaskStatusTx(
			ctx, tx, iterationID, taskID, expectedVersion,
			domain.TaskReopened, reason, eventID, actor,
		)
		if err != nil {
			return err
		}

		edges, err := st.ListEdgesTx(ctx, tx, iterationID)
		if err != nil {
			return err
		}
		affected := transitiveDownstream(taskID, edges)
		if len(affected) > 0 {
			if err := st.MarkTasksRecheckTx(ctx, tx, iterationID, affected, taskID, reason); err != nil {
				return err
			}
			if eventID != "" {
				if _, err := st.AppendEventTx(ctx, tx, domain.Event{
					EventID:     eventID + ":recheck",
					IterationID: iterationID,
					TaskID:      taskID,
					Kind:        "dag.downstream_marked_recheck",
					Actor:       actor,
					PayloadJSON: fmt.Sprintf(`{"affectedCount":%d}`, len(affected)),
				}); err != nil {
					return err
				}
			}
		}

		if _, err := st.RefreshPlanFingerprintTx(ctx, tx, iterationID); err != nil {
			return err
		}
		res = ReopenResult{
			Task:               reopened,
			AffectedDownstream: affected,
		}
		return nil
	})
	if err != nil {
		return ReopenResult{}, err
	}
	return res, nil
}

func transitiveDownstream(sourceID string, edges []domain.TaskEdge) []string {
	adj := make(map[string][]string)
	for _, e := range edges {
		adj[e.DependsOnTaskID] = append(adj[e.DependsOnTaskID], e.TaskID)
	}
	for k := range adj {
		sort.Strings(adj[k])
	}

	seen := map[string]struct{}{sourceID: {}}
	queue := []string{sourceID}
	var out []string
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		for _, nxt := range adj[cur] {
			if _, ok := seen[nxt]; ok {
				continue
			}
			seen[nxt] = struct{}{}
			out = append(out, nxt)
			queue = append(queue, nxt)
		}
	}
	return out
}
