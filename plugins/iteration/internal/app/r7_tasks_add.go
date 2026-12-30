package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/dag"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/ingest"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/runprofile"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// parseChecklistTextWithExisting parses checklist text in the context of an existing
// iteration's tasks and DAG edges, avoiding ID collisions and allowing dependencies on existing tasks.
func parseChecklistTextWithExisting(raw string, existingTasks []domain.Task, existingEdges []domain.TaskEdge) d1bParseResult {
	existingIDs := make(map[string]struct{}, len(existingTasks))
	maxT := 0
	for _, tk := range existingTasks {
		existingIDs[tk.ID] = struct{}{}
		if strings.HasPrefix(tk.ID, "T") {
			if n, err := strconv.Atoi(strings.TrimPrefix(tk.ID, "T")); err == nil && n > maxT {
				maxT = n
			}
		}
	}

	lines := strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n")
	parsed := make([]d1bParsedTask, 0)
	errs := make([]d1bParseError, 0)
	explicitIDs := make(map[string]int)

	type rawLineItem struct {
		line               int
		explicitID         string
		title              string
		description        string
		acceptanceCriteria string
		priority           int
		deps               []string
	}
	items := make([]rawLineItem, 0)

	checkExplicitID := func(lineNo int, id string) bool {
		if !domain.StableIDRegexp.MatchString(id) {
			errs = append(errs, d1bParseError{
				Line:      lineNo,
				Code:      "invalid_id",
				Field:     "id",
				Message:   fmt.Sprintf("Line %d: invalid task ID %q", lineNo, id),
				MessageZh: fmt.Sprintf("第 %d 行：任务编号「%s」格式不合法", lineNo, id),
			})
			return false
		}
		if _, dup := existingIDs[id]; dup {
			errs = append(errs, d1bParseError{
				Line:      lineNo,
				Code:      "existing_id",
				Field:     "id",
				Message:   fmt.Sprintf("Line %d: task ID %q already exists in this iteration", lineNo, id),
				MessageZh: fmt.Sprintf("第 %d 行：任务编号「%s」已存在于当前迭代", lineNo, id),
			})
			return false
		}
		if prev, dup := explicitIDs[id]; dup {
			errs = append(errs, d1bParseError{
				Line:      lineNo,
				Code:      "duplicate_id",
				Field:     "id",
				Message:   fmt.Sprintf("Line %d: duplicate task ID %q (first seen on line %d)", lineNo, id, prev),
				MessageZh: fmt.Sprintf("第 %d 行：任务编号「%s」与第 %d 行重复", lineNo, id, prev),
			})
			return false
		}
		explicitIDs[id] = lineNo
		return true
	}

	for i, line := range lines {
		lineNo := i + 1
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		if strings.HasPrefix(trimmed, "{") {
			var obj struct {
				ID                 string   `json:"id"`
				Title              string   `json:"title"`
				Description        string   `json:"description"`
				AcceptanceCriteria string   `json:"acceptanceCriteria"`
				Priority           int      `json:"priority"`
				DependsOn          []string `json:"dependsOn"`
			}
			if err := json.Unmarshal([]byte(trimmed), &obj); err != nil {
				errs = append(errs, d1bParseError{
					Line:      lineNo,
					Code:      "invalid_json",
					Field:     "line",
					Message:   fmt.Sprintf("Line %d: invalid JSON syntax (%v)", lineNo, err),
					MessageZh: fmt.Sprintf("第 %d 行：JSON 格式有误（%v）", lineNo, err),
				})
				continue
			}
			id := strings.TrimSpace(obj.ID)
			title := strings.TrimSpace(obj.Title)
			if title == "" {
				errs = append(errs, d1bParseError{
					Line:      lineNo,
					Code:      "empty_title",
					Field:     "title",
					Message:   fmt.Sprintf("Line %d: task title is empty", lineNo),
					MessageZh: fmt.Sprintf("第 %d 行：任务标题不能为空", lineNo),
				})
				continue
			}
			if id != "" && !checkExplicitID(lineNo, id) {
				continue
			}
			items = append(items, rawLineItem{
				line:               lineNo,
				explicitID:         id,
				title:              title,
				description:        strings.TrimSpace(obj.Description),
				acceptanceCriteria: strings.TrimSpace(obj.AcceptanceCriteria),
				priority:           obj.Priority,
				deps:               cleanDepList(obj.DependsOn),
			})
			continue
		}

		body := strings.TrimSpace(d1bListMarkerRe.ReplaceAllString(trimmed, ""))
		if body == "" {
			errs = append(errs, d1bParseError{
				Line:      lineNo,
				Code:      "empty_title",
				Field:     "title",
				Message:   fmt.Sprintf("Line %d: task title is empty", lineNo),
				MessageZh: fmt.Sprintf("第 %d 行：任务标题不能为空", lineNo),
			})
			continue
		}

		var deps []string
		if m := d1bBracketDepsRe.FindStringSubmatch(body); len(m) == 3 {
			body = strings.TrimSpace(m[1])
			deps = splitDepString(m[2])
			if len(deps) == 0 {
				errs = append(errs, d1bParseError{
					Line:      lineNo,
					Code:      "empty_dependency",
					Field:     "dependsOn",
					Message:   fmt.Sprintf("Line %d: dependency list is empty", lineNo),
					MessageZh: fmt.Sprintf("第 %d 行：依赖列表不能为空", lineNo),
				})
				continue
			}
		} else if m := d1bArrowDepsRe.FindStringSubmatch(body); len(m) == 3 {
			body = strings.TrimSpace(m[1])
			deps = splitDepString(m[2])
			if len(deps) == 0 {
				errs = append(errs, d1bParseError{
					Line:      lineNo,
					Code:      "empty_dependency",
					Field:     "dependsOn",
					Message:   fmt.Sprintf("Line %d: dependency list is empty", lineNo),
					MessageZh: fmt.Sprintf("第 %d 行：依赖列表不能为空", lineNo),
				})
				continue
			}
		}

		explicitID := ""
		title := body
		if m := d1bExplicitIDRe.FindStringSubmatch(body); len(m) == 3 {
			candID := m[1]
			rest := strings.TrimSpace(m[2])
			if !strings.EqualFold(candID, "http") && !strings.EqualFold(candID, "https") {
				explicitID = candID
				title = rest
			}
		}
		if title == "" {
			errs = append(errs, d1bParseError{
				Line:      lineNo,
				Code:      "empty_title",
				Field:     "title",
				Message:   fmt.Sprintf("Line %d: task title is empty", lineNo),
				MessageZh: fmt.Sprintf("第 %d 行：任务标题不能为空", lineNo),
			})
			continue
		}
		if explicitID != "" && !checkExplicitID(lineNo, explicitID) {
			continue
		}
		items = append(items, rawLineItem{
			line:       lineNo,
			explicitID: explicitID,
			title:      title,
			deps:       deps,
		})
	}

	usedIDs := make(map[string]struct{}, len(existingIDs)+len(items))
	for id := range existingIDs {
		usedIDs[id] = struct{}{}
	}
	for id := range explicitIDs {
		usedIDs[id] = struct{}{}
	}
	autoSeq := maxT + 1
	idToLine := make(map[string]int, len(items))
	for _, it := range items {
		id := it.explicitID
		if id == "" {
			for {
				cand := fmt.Sprintf("T%d", autoSeq)
				autoSeq++
				if _, taken := usedIDs[cand]; !taken {
					id = cand
					usedIDs[cand] = struct{}{}
					break
				}
			}
		}
		idToLine[id] = it.line
		parsed = append(parsed, d1bParsedTask{
			Line:               it.line,
			ID:                 id,
			Title:              it.title,
			Description:        it.description,
			AcceptanceCriteria: it.acceptanceCriteria,
			Priority:           it.priority,
			DependsOn:          it.deps,
		})
	}

	newEdges := make([]dag.EdgeInput, 0)
	seenEdge := make(map[string]struct{})
	for _, tk := range parsed {
		for _, dep := range tk.DependsOn {
			if dep == tk.ID {
				errs = append(errs, d1bParseError{
					Line:      tk.Line,
					Code:      "self_dependency",
					Field:     "dependsOn",
					Message:   fmt.Sprintf("Line %d (%s): a task cannot depend on itself", tk.Line, tk.ID),
					MessageZh: fmt.Sprintf("第 %d 行（%s）：任务不能依赖自己", tk.Line, tk.ID),
				})
				continue
			}
			_, inNew := idToLine[dep]
			_, inExisting := existingIDs[dep]
			if !inNew && !inExisting {
				errs = append(errs, d1bParseError{
					Line:      tk.Line,
					Code:      "missing_dependency",
					Field:     "dependsOn",
					Message:   fmt.Sprintf("Line %d (%s): dependency %q does not exist", tk.Line, tk.ID, dep),
					MessageZh: fmt.Sprintf("第 %d 行（%s）：依赖的任务「%s」不存在", tk.Line, tk.ID, dep),
				})
				continue
			}
			key := tk.ID + "->" + dep
			if _, dup := seenEdge[key]; dup {
				continue
			}
			seenEdge[key] = struct{}{}
			newEdges = append(newEdges, dag.EdgeInput{TaskID: tk.ID, DependsOnTaskID: dep})
		}
	}

	if len(newEdges) > 0 {
		allIDs := make(map[string]struct{}, len(existingIDs)+len(parsed))
		for id := range existingIDs {
			allIDs[id] = struct{}{}
		}
		for _, tk := range parsed {
			allIDs[tk.ID] = struct{}{}
		}
		allEdges := make([]dag.EdgeInput, 0, len(existingEdges)+len(newEdges))
		for _, e := range existingEdges {
			allEdges = append(allEdges, dag.EdgeInput{TaskID: e.TaskID, DependsOnTaskID: e.DependsOnTaskID})
		}
		allEdges = append(allEdges, newEdges...)
		if err := dag.ValidateEdges(allIDs, allEdges); err != nil {
			if errors.Is(err, dag.ErrCycleDetected) {
				chain := strings.TrimSpace(strings.TrimPrefix(err.Error(), dag.ErrCycleDetected.Error()+":"))
				displayChain := strings.ReplaceAll(chain, " -> ", " → ")
				errs = append(errs, d1bParseError{
					Line:      0,
					Code:      "dependency_cycle",
					Field:     "dependsOn",
					Message:   fmt.Sprintf("Dependency cycle detected: %s", displayChain),
					MessageZh: fmt.Sprintf("检测到循环依赖：%s", displayChain),
				})
			} else {
				errs = append(errs, d1bParseError{
					Line:      0,
					Code:      "invalid_graph",
					Field:     "dependsOn",
					Message:   err.Error(),
					MessageZh: fmt.Sprintf("依赖关系无效：%v", err),
				})
			}
		}
	}

	return d1bParseResult{
		Valid:  len(errs) == 0 && len(parsed) > 0,
		Tasks:  parsed,
		Edges:  newEdges,
		Errors: errs,
	}
}

func (a *App) handleViewTasksAddParse(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	st, err := a.Store()
	if err != nil {
		return nil, err
	}
	var in struct {
		IterationID string `json:"iterationId"`
		Text        string `json:"text"`
	}
	if len(req.Params) == 0 || json.Unmarshal(req.Params, &in) != nil || strings.TrimSpace(in.IterationID) == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	iterID := strings.TrimSpace(in.IterationID)
	existingTasks, err := st.ListTasks(ctx, iterID)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	existingEdges, err := st.ListEdges(ctx, iterID)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	return parseChecklistTextWithExisting(in.Text, existingTasks, existingEdges), nil
}

func (a *App) handleViewTasksAdd(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	actor, err := RequireHumanViewActor(req)
	if err != nil {
		return nil, err
	}
	st, err := a.Store()
	if err != nil {
		return nil, err
	}
	var in struct {
		IterationID string `json:"iterationId"`
		Text        string `json:"text"`
	}
	if len(req.Params) == 0 || json.Unmarshal(req.Params, &in) != nil || strings.TrimSpace(in.IterationID) == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId and text are required", nil)
	}
	iterID := strings.TrimSpace(in.IterationID)
	it, err := st.GetIteration(ctx, iterID)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	if it.Status == domain.IterationTerminated {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, fmt.Sprintf("cannot add tasks to %s iteration", it.Status), nil)
	}

	existingTasks, err := st.ListTasks(ctx, iterID)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	existingEdges, err := st.ListEdges(ctx, iterID)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	parsed := parseChecklistTextWithExisting(in.Text, existingTasks, existingEdges)
	if !parsed.Valid || len(parsed.Tasks) == 0 {
		msg := "please enter at least one valid task"
		if len(parsed.Errors) > 0 {
			msg = parsed.Errors[0].Message
		}
		errData, _ := json.Marshal(map[string]any{"errors": parsed.Errors})
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, msg, errData)
	}

	var status domain.TaskStatus
	var held string
	err = st.WithTx(ctx, func(tx *sql.Tx) (err error) {
		status, held, _, err = st.ArrivalTx(ctx, tx, iterID)
		return err
	})
	if errors.Is(err, store.ErrNotTakingTasks) {
		return map[string]any{"addedCount": 0, "refused": true}, nil
	} else if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}

	nowMs := time.Now().UnixMilli()
	taskInputs := make([]ingest.TaskInput, 0, len(parsed.Tasks))
	addedIDs := make([]string, 0, len(parsed.Tasks))
	for _, tk := range parsed.Tasks {
		addedIDs = append(addedIDs, tk.ID)
		taskInputs = append(taskInputs, ingest.TaskInput{
			Line:               tk.Line,
			ID:                 tk.ID,
			Title:              tk.Title,
			Description:        tk.Description,
			AcceptanceCriteria: tk.AcceptanceCriteria,
			Kind:               domain.TaskKindComplete,
			Source:             domain.SourceManual,
			Priority:           tk.Priority,
			Originator:         actor,
			Status:             status,
			WaitReason:         held,
		})
	}
	if _, err := ingest.BatchImport(ctx, st, ingest.ImportRequest{
		IterationID: iterID,
		DefaultSrc:  domain.SourceManual,
		Actor:       actor,
		EventPrefix: fmt.Sprintf("r7:add:%s:%d", iterID, nowMs),
		Items:       taskInputs,
	}); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("import tasks: %v", err), nil)
	}
	if len(parsed.Edges) > 0 {
		if _, err := dag.ApplyUpdate(ctx, st, iterID, dag.GraphUpdate{
			Add: parsed.Edges,
		}, fmt.Sprintf("r7:add:dag:%s:%d", iterID, nowMs), actor); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("apply dependencies: %v", err), nil)
		}
	}

	taken := takenUp{IterationStatus: it.Status}
	if held == "" {
		if taken, err = a.takeUpPersonsTasks(ctx, iterID, addedIDs, actor, fmt.Sprintf("r7:add:plan:%s:%d", iterID, nowMs)); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
		}
	}

	a.viewHub().NotifyStoreChange()
	latestSeq, _ := st.LatestEventSeq(ctx)
	return map[string]any{
		"addedCount":      len(addedIDs),
		"taskIds":         addedIDs,
		"planVersionNo":   taken.PlanVersionNo,
		"requiresHuman":   taken.RequiresHuman,
		"iterationStatus": taken.IterationStatus,
		"needsReauth":     taken.NeedsReauth,
		"held":            held != "",
		"revision":        a.viewHub().Revision(),
		"latestSeq":       latestSeq,
	}, nil
}

// takenUp is what became of tasks the person added, or let in.
type takenUp struct {
	PlanVersionNo   int
	RequiresHuman   bool // the person reviews every plan: approving this one has the iteration go on
	IterationStatus domain.IterationStatus
	NeedsReauth     bool // nothing starts until the person has authorized the iteration again
}

// takeUpPersonsTasks has the iteration go on with tasks the person added themselves, or let in.
func (a *App) takeUpPersonsTasks(ctx context.Context, iterID string, taskIDs []string, actor, eventID string) (takenUp, error) {
	var out takenUp
	st, err := a.Store()
	if err != nil {
		return out, err
	}
	prMgr, err := a.planReviewManager()
	if err != nil {
		return out, err
	}
	prop, err := prMgr.ProposeVersion(ctx, planreview.ProposeInput{IterationID: iterID, CreatedBy: actor, EventID: eventID})
	if err != nil {
		return out, fmt.Errorf("propose plan version: %w", err)
	}
	out.PlanVersionNo, out.RequiresHuman = prop.Version.VersionNo, prop.RequiresHuman
	if !out.RequiresHuman {
		profMgr, err := a.RunProfileManager()
		if err != nil {
			return out, err
		}
		if _, err := profMgr.HandleNewTaskArrived(ctx, runprofile.NewTaskArrivedRequest{
			IterationID: iterID, Source: domain.SourceManual, TaskID: taskIDs[0], Actor: actor,
		}); err != nil {
			return out, err
		}
		a.triggerAutoWake(iterID, "r7_tasks_added")
	}
	it, err := st.GetIteration(ctx, iterID)
	if err != nil {
		return out, err
	}
	out.IterationStatus = it.Status
	out.NeedsReauth = it.Status != domain.IterationDraft && !a.hasGrant(ctx, iterID)
	return out, nil
}

type uiDecideTaskParams struct {
	IterationID string `json:"iterationId"`
	TaskID      string `json:"taskId"`
	Decision    string `json:"decision"`
	Reason      string `json:"reason,omitempty"`
}

// handleUIDecisionsTaskDecide is the person's yes or no to a task that was brought after the iteration was done.
func (a *App) handleUIDecisionsTaskDecide(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	actor, err := RequireHumanViewActor(req)
	if err != nil {
		return nil, err
	}
	st, err := a.Store()
	if err != nil {
		return nil, err
	}
	var in uiDecideTaskParams
	if json.Unmarshal(req.Params, &in) != nil || in.IterationID == "" || in.TaskID == "" || in.Decision != "accepted" && in.Decision != "dismissed" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId, taskId and decision (accepted|dismissed) are required", nil)
	}
	take := in.Decision == "accepted"
	eventID := fmt.Sprintf("ui-arrival:%s:%s:%s", in.IterationID, in.TaskID, in.Decision)
	task, err := st.DecideArrival(ctx, in.IterationID, in.TaskID, take, strings.TrimSpace(in.Reason), eventID, actor)
	if err != nil {
		return nil, d2cMapStoreErr(err)
	}
	var taken takenUp
	if take {
		taken, err = a.takeUpPersonsTasks(ctx, in.IterationID, []string{in.TaskID}, actor, eventID+":plan")
		if err == nil && !taken.RequiresHuman && taken.IterationStatus == domain.IterationCompleted {
			_, err = st.ReopenCompletedIteration(ctx, in.IterationID, actor, "let_in")
			a.triggerAutoWake(in.IterationID, "let_in")
		}
		if err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
		}
	}
	a.viewHub().NotifyStoreChange()
	_, _ = a.badgeHub().SyncNow(ctx)
	return map[string]any{
		"task":        task,
		"needsReauth": taken.NeedsReauth,
		"revision":    a.viewHub().Revision(),
		"latestSeq":   a.d2cLatestEventSeq(ctx),
	}, nil
}
