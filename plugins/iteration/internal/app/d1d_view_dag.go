package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/dag"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

const (
	d1dDenseTaskThreshold = 40
	d1dDenseEdgeThreshold = 80
)

func init() {
	registerModule("d1d_view_dag", registerD1dViewDAG)
}

func registerD1dViewDAG(r *Registry, a *App) {
	r.RegisterViewMethod("ui.iteration.dag.get", a.handleViewDAGGet)
	r.RegisterViewMethod("ui.iteration.dag.update", a.handleViewDAGUpdate)
}

type uiDAGTaskRef struct {
	ID           string            `json:"id"`
	Title        string            `json:"title"`
	Status       domain.TaskStatus `json:"status"`
	NeedsRecheck bool              `json:"needsRecheck,omitempty"`
}

type uiDAGNode struct {
	ID                      string            `json:"id"`
	Title                   string            `json:"title"`
	Status                  domain.TaskStatus `json:"status"`
	Priority                int               `json:"priority"`
	Source                  domain.TaskSource `json:"source"`
	NeedsRecheck            bool              `json:"needsRecheck,omitempty"`
	RecheckReason           string            `json:"recheckReason,omitempty"`
	WaitReason              string            `json:"waitReason,omitempty"`
	Ready                   bool              `json:"ready"`
	Layer                   int               `json:"layer"`
	DirectPrerequisites     []uiDAGTaskRef    `json:"directPrerequisites"`
	Downstream              []uiDAGTaskRef    `json:"downstream"`
	Unsatisfied             []uiDAGTaskRef    `json:"unsatisfied"`
	BlockingChains          [][]uiDAGTaskRef  `json:"blockingChains"`
	TransitiveDownstream    int               `json:"transitiveDownstream"`
}

type uiDAGEdge struct {
	TaskID          string `json:"taskId"`
	DependsOnTaskID string `json:"dependsOnTaskId"`
	Satisfied       bool   `json:"satisfied"`
}

type uiDAGLayer struct {
	Layer   int      `json:"layer"`
	TaskIDs []string `json:"taskIds"`
}

type uiDAGSummary struct {
	TotalTasks        int    `json:"totalTasks"`
	TotalEdges        int    `json:"totalEdges"`
	ReadyCount        int    `json:"readyCount"`
	RunningCount      int    `json:"runningCount"`
	BlockedCount      int    `json:"blockedCount"`
	DoneCount         int    `json:"doneCount"`
	FailedCount       int    `json:"failedCount"`
	RecheckCount      int    `json:"recheckCount"`
	LayerCount        int    `json:"layerCount"`
	RecommendListMode bool   `json:"recommendListMode"`
	DenseReason       string `json:"denseReason,omitempty"`
}

type uiDAGResponse struct {
	IterationID string       `json:"iterationId"`
	Summary     uiDAGSummary `json:"summary"`
	Nodes       []uiDAGNode  `json:"nodes"`
	Edges       []uiDAGEdge  `json:"edges"`
	Layers      []uiDAGLayer `json:"layers"`
	Revision    int64        `json:"revision"`
	LatestSeq   int64        `json:"latestSeq"`
}

func (a *App) handleViewDAGGet(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	if _, err := RequireHumanViewActor(req); err != nil {
		return nil, err
	}
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if len(req.Params) > 0 {
		if err := json.Unmarshal(req.Params, &in); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid ui.iteration.dag.get params", nil)
		}
	}
	in.IterationID = strings.TrimSpace(in.IterationID)
	if in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	return a.buildDAGView(ctx, in.IterationID)
}

func (a *App) handleViewDAGUpdate(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	actor, err := RequireHumanViewActor(req)
	if err != nil {
		return nil, err
	}
	st, err := a.Store()
	if err != nil {
		return nil, err
	}
	var in struct {
		IterationID string          `json:"iterationId"`
		Add         []dag.EdgeInput `json:"add,omitempty"`
		Remove      []dag.EdgeInput `json:"remove,omitempty"`
	}
	if len(req.Params) > 0 {
		if err := json.Unmarshal(req.Params, &in); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid ui.iteration.dag.update params", nil)
		}
	}
	in.IterationID = strings.TrimSpace(in.IterationID)
	if in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	if len(in.Add) == 0 && len(in.Remove) == 0 {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "at least one edge change is required", nil)
	}

	eventID := fmt.Sprintf("ui-dag-%s-%d", in.IterationID, st.NowMs())
	_, err = dag.ApplyUpdate(ctx, st, in.IterationID, dag.GraphUpdate{
		Add:    in.Add,
		Remove: in.Remove,
	}, eventID, actor)
	if err != nil {
		return nil, a.mapDAGViewError(ctx, in.IterationID, err)
	}
	return a.buildDAGView(ctx, in.IterationID)
}

func (a *App) mapDAGViewError(ctx context.Context, iterationID string, err error) error {
	switch {
	case errors.Is(err, domain.ErrNotFound):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iteration not found", nil)
	case errors.Is(err, dag.ErrCycleDetected):
		cycleRefs := a.extractCycleRefs(ctx, iterationID, err.Error())
		data, _ := json.Marshal(map[string]any{
			"code":  "dag_cycle",
			"cycle": cycleRefs,
		})
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), data)
	case errors.Is(err, dag.ErrSelfDependency):
		data := json.RawMessage(`{"code":"dag_self_dependency"}`)
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), data)
	case errors.Is(err, dag.ErrDuplicateEdge):
		data := json.RawMessage(`{"code":"dag_duplicate_edge"}`)
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), data)
	case errors.Is(err, dag.ErrMissingTask):
		data := json.RawMessage(`{"code":"dag_missing_task"}`)
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), data)
	default:
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
}

func (a *App) extractCycleRefs(ctx context.Context, iterationID, errMsg string) []uiDAGTaskRef {
	byID := make(map[string]domain.Task)
	if st, err := a.Store(); err == nil {
		if tasks, listErr := st.ListTasks(ctx, iterationID); listErr == nil {
			for _, t := range tasks {
				byID[t.ID] = t
			}
		}
	}
	marker := dag.ErrCycleDetected.Error() + ":"
	idx := strings.Index(errMsg, marker)
	if idx < 0 {
		return nil
	}
	pathStr := strings.TrimSpace(errMsg[idx+len(marker):])
	parts := strings.Split(pathStr, "->")
	refs := make([]uiDAGTaskRef, 0, len(parts))
	for _, p := range parts {
		id := strings.TrimSpace(p)
		if id == "" {
			continue
		}
		if t, ok := byID[id]; ok {
			refs = append(refs, uiDAGTaskRef{
				ID:           t.ID,
				Title:        t.Title,
				Status:       t.Status,
				NeedsRecheck: t.NeedsRecheck,
			})
		} else {
			refs = append(refs, uiDAGTaskRef{ID: id, Title: id})
		}
	}
	return refs
}

func (a *App) buildDAGView(ctx context.Context, iterationID string) (uiDAGResponse, error) {
	st, err := a.Store()
	if err != nil {
		return uiDAGResponse{}, err
	}
	if _, err := st.GetIteration(ctx, iterationID); err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return uiDAGResponse{}, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iteration not found", nil)
		}
		return uiDAGResponse{}, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to load iteration", nil)
	}
	tasks, err := st.ListTasks(ctx, iterationID)
	if err != nil {
		return uiDAGResponse{}, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to load tasks", nil)
	}
	edges, err := st.ListEdges(ctx, iterationID)
	if err != nil {
		return uiDAGResponse{}, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to load edges", nil)
	}
	latestSeq, err := st.LatestEventSeq(ctx)
	if err != nil {
		return uiDAGResponse{}, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to read event cursor", nil)
	}

	byID := make(map[string]domain.Task, len(tasks))
	for _, t := range tasks {
		byID[t.ID] = t
	}
	toRef := func(id string) uiDAGTaskRef {
		if t, ok := byID[id]; ok {
			return uiDAGTaskRef{
				ID:           t.ID,
				Title:        t.Title,
				Status:       t.Status,
				NeedsRecheck: t.NeedsRecheck,
			}
		}
		return uiDAGTaskRef{ID: id, Title: id, Status: domain.TaskBlocked}
	}

	readyReport := dag.ComputeReady(tasks, edges)
	layersByID := computeTopologicalLayers(tasks, edges)
	downstreamCounts := computeTransitiveDownstreamCounts(tasks, edges)

	maxLayer := -1
	layerBuckets := make(map[int][]string)
	nodes := make([]uiDAGNode, 0, len(tasks))
	summary := uiDAGSummary{
		TotalTasks: len(tasks),
		TotalEdges: len(edges),
	}

	for _, t := range tasks {
		info := readyReport.Info[t.ID]
		layer := layersByID[t.ID]
		if layer > maxLayer {
			maxLayer = layer
		}
		layerBuckets[layer] = append(layerBuckets[layer], t.ID)

		prereqs := make([]uiDAGTaskRef, 0, len(info.DirectPrerequisites))
		for _, id := range info.DirectPrerequisites {
			prereqs = append(prereqs, toRef(id))
		}
		downs := make([]uiDAGTaskRef, 0, len(info.Downstream))
		for _, id := range info.Downstream {
			downs = append(downs, toRef(id))
		}
		unsat := make([]uiDAGTaskRef, 0, len(info.Unsatisfied))
		for _, u := range info.Unsatisfied {
			unsat = append(unsat, toRef(u.TaskID))
		}
		chains := make([][]uiDAGTaskRef, 0, len(info.BlockingChains))
		for _, ch := range info.BlockingChains {
			mapped := make([]uiDAGTaskRef, 0, len(ch))
			for _, id := range ch {
				mapped = append(mapped, toRef(id))
			}
			chains = append(chains, mapped)
		}

		if info.Ready {
			summary.ReadyCount++
		}
		if t.NeedsRecheck {
			summary.RecheckCount++
		}
		switch t.Status {
		case domain.TaskRunning, domain.TaskVerifying:
			summary.RunningCount++
		case domain.TaskAccepted:
			summary.DoneCount++
		case domain.TaskFailed:
			summary.FailedCount++
		case domain.TaskBlocked:
			summary.BlockedCount++
		case domain.TaskQueued:
			if len(info.Unsatisfied) > 0 {
				summary.BlockedCount++
			}
		}

		nodes = append(nodes, uiDAGNode{
			ID:                   t.ID,
			Title:                t.Title,
			Status:               t.Status,
			Priority:             t.Priority,
			Source:               t.Source,
			NeedsRecheck:         t.NeedsRecheck,
			RecheckReason:        t.RecheckReason,
			WaitReason:           t.WaitReason,
			Ready:                info.Ready,
			Layer:                layer,
			DirectPrerequisites:  prereqs,
			Downstream:           downs,
			Unsatisfied:          unsat,
			BlockingChains:       chains,
			TransitiveDownstream: downstreamCounts[t.ID],
		})
	}

	layers := make([]uiDAGLayer, 0, maxLayer+1)
	for l := 0; l <= maxLayer; l++ {
		ids := layerBuckets[l]
		if ids == nil {
			ids = make([]string, 0)
		}
		layers = append(layers, uiDAGLayer{
			Layer:   l,
			TaskIDs: ids,
		})
	}
	summary.LayerCount = len(layers)
	if summary.TotalTasks > d1dDenseTaskThreshold {
		summary.RecommendListMode = true
		summary.DenseReason = "many_tasks"
	} else if summary.TotalEdges > d1dDenseEdgeThreshold {
		summary.RecommendListMode = true
		summary.DenseReason = "many_edges"
	}

	outEdges := make([]uiDAGEdge, 0, len(edges))
	for _, e := range edges {
		dep, ok := byID[e.DependsOnTaskID]
		satisfied := ok && dep.Status == domain.TaskAccepted && !dep.NeedsRecheck
		outEdges = append(outEdges, uiDAGEdge{
			TaskID:          e.TaskID,
			DependsOnTaskID: e.DependsOnTaskID,
			Satisfied:       satisfied,
		})
	}

	return uiDAGResponse{
		IterationID: iterationID,
		Summary:     summary,
		Nodes:       nodes,
		Edges:       outEdges,
		Layers:      layers,
		Revision:    a.viewHub().Revision(),
		LatestSeq:   latestSeq,
	}, nil
}

func computeTopologicalLayers(tasks []domain.Task, edges []domain.TaskEdge) map[string]int {
	inDegree := make(map[string]int, len(tasks))
	adj := make(map[string][]string, len(tasks))
	layers := make(map[string]int, len(tasks))
	for _, t := range tasks {
		inDegree[t.ID] = 0
		layers[t.ID] = 0
	}
	for _, e := range edges {
		if _, ok1 := inDegree[e.TaskID]; !ok1 {
			continue
		}
		if _, ok2 := inDegree[e.DependsOnTaskID]; !ok2 {
			continue
		}
		adj[e.DependsOnTaskID] = append(adj[e.DependsOnTaskID], e.TaskID)
		inDegree[e.TaskID]++
	}
	queue := make([]string, 0, len(tasks))
	for _, t := range tasks {
		if inDegree[t.ID] == 0 {
			queue = append(queue, t.ID)
		}
	}
	sort.Strings(queue)
	for len(queue) > 0 {
		u := queue[0]
		queue = queue[1:]
		nexts := adj[u]
		sort.Strings(nexts)
		for _, v := range nexts {
			if layers[u]+1 > layers[v] {
				layers[v] = layers[u] + 1
			}
			inDegree[v]--
			if inDegree[v] == 0 {
				queue = append(queue, v)
			}
		}
	}
	return layers
}

func computeTransitiveDownstreamCounts(tasks []domain.Task, edges []domain.TaskEdge) map[string]int {
	adj := make(map[string][]string, len(tasks))
	for _, e := range edges {
		adj[e.DependsOnTaskID] = append(adj[e.DependsOnTaskID], e.TaskID)
	}
	counts := make(map[string]int, len(tasks))
	for _, t := range tasks {
		seen := make(map[string]struct{})
		stack := append([]string(nil), adj[t.ID]...)
		for len(stack) > 0 {
			cur := stack[len(stack)-1]
			stack = stack[:len(stack)-1]
			if _, ok := seen[cur]; ok {
				continue
			}
			seen[cur] = struct{}{}
			stack = append(stack, adj[cur]...)
		}
		counts[t.ID] = len(seen)
	}
	return counts
}
