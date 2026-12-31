package app

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"strings"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/engine"
)

const (
	SupervisionService = "iteration.supervision"
	TasksService       = "iteration.tasks"
	EventTaskSubmitted = "task.submitted"
)

// addInput is a task list as any entrance may send it. Tools can carry only plain values, so they send it as
// tasksJson; the other entrances may send it as tasks.
type addInput struct {
	Iteration  string             `json:"iteration,omitempty"`
	Tasks      []engine.TaskInput `json:"tasks,omitempty"`
	TasksJSON  string             `json:"tasksJson,omitempty"`
	Text       string             `json:"text,omitempty"`
	RequestID  string             `json:"requestId,omitempty"`
	DeliveryID string             `json:"deliveryId,omitempty"`
}

type completeInput struct {
	engine.CompleteInput
	EvidenceJSON string `json:"evidenceJson,omitempty"`
}

type editTaskInput struct {
	engine.EditTaskInput
	NeedsJSON *string `json:"needsJson,omitempty"`
}

type memoryPutInput struct {
	engine.MemoryPutInput
	TagsJSON string `json:"tagsJson,omitempty"`
}

type requirementsInput struct {
	engine.RequirementsInput
	CategoriesJSON string `json:"categoriesJson,omitempty"`
	TagsJSON       string `json:"tagsJson,omitempty"`
}

// call is one management operation as it came in: who asks, and what the gateway gave the call to ask for a grant
// with.
type call struct {
	actor    engine.Actor
	approval engine.Approval
}

type manageFunc func(a *App, ctx context.Context, eng *engine.Engine, c call, raw json.RawMessage) (any, error)

func decoded[T any](raw json.RawMessage) (T, error) {
	var in T
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &in); err != nil {
			return in, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "invalid params: "+err.Error(), nil)
		}
	}
	return in, nil
}

// typed is an operation that takes its input decoded as T.
func typed[T any, R any](fn func(*engine.Engine, context.Context, engine.Actor, T) (R, error)) manageFunc {
	return func(_ *App, ctx context.Context, eng *engine.Engine, c call, raw json.RawMessage) (any, error) {
		in, err := decoded[T](raw)
		if err != nil {
			return nil, err
		}
		return fn(eng, ctx, c.actor, in)
	}
}

// decideInput is a decision as any entrance may send it; a tool sends the tasks to approve as one comma-separated
// line.
type decideInput struct {
	engine.DecideInput
	TaskList string `json:"taskList,omitempty"`
}

func decide(fn func(*engine.Engine, context.Context, engine.Actor, engine.DecideInput) (engine.Changed, error)) manageFunc {
	return func(_ *App, ctx context.Context, eng *engine.Engine, c call, raw json.RawMessage) (any, error) {
		in, err := decoded[decideInput](raw)
		if err != nil {
			return nil, err
		}
		for _, id := range strings.Split(in.TaskList, ",") {
			if id = strings.TrimSpace(id); id != "" {
				in.Tasks = append(in.Tasks, id)
			}
		}
		return fn(eng, ctx, c.actor, in.DecideInput)
	}
}

// operations is the one table of management operations; every entrance looks its operation up here, and the
// engine's authorize says who may.
var operations = map[string]manageFunc{
	"view": typed((*engine.Engine).View),
	"tasks.add": func(_ *App, ctx context.Context, eng *engine.Engine, c call, raw json.RawMessage) (any, error) {
		in, err := decoded[addInput](raw)
		if err != nil {
			return nil, err
		}
		tasks, err := decodeTaskList(in)
		if err != nil {
			return nil, err
		}
		return eng.AddTasks(ctx, c.actor, engine.AddInput{Iteration: in.Iteration, Tasks: tasks, Text: in.Text, RequestID: in.RequestID})
	},
	"task.edit": func(_ *App, ctx context.Context, eng *engine.Engine, c call, raw json.RawMessage) (any, error) {
		in, err := decoded[editTaskInput](raw)
		if err != nil {
			return nil, err
		}
		if in.Needs == nil && in.NeedsJSON != nil && strings.TrimSpace(*in.NeedsJSON) != "" {
			var needs []string
			if err := json.Unmarshal([]byte(*in.NeedsJSON), &needs); err != nil {
				return nil, &engine.Refusal{Kind: engine.RefusedInvalid, Msg: "needsJson is not a JSON array of task ids: " + err.Error(),
					Said: engine.Say("bad_needs_json", "error", err.Error())}
			}
			if needs == nil {
				needs = []string{}
			}
			in.Needs = &needs
		}
		return eng.EditTask(ctx, c.actor, in.EditTaskInput)
	},
	"task.move":    typed((*engine.Engine).MoveTask),
	"task.cancel":  typed((*engine.Engine).CancelTask),
	"verify":       typed((*engine.Engine).Verify),
	"inspect":      decide((*engine.Engine).Inspect),
	"accept":       decide((*engine.Engine).Accept),
	"reject":       decide((*engine.Engine).Reject),
	"retry":        decide((*engine.Engine).Retry),
	"approve":      decide((*engine.Engine).Approve),
	"verification": decide((*engine.Engine).SetVerification),
	"pause":        typed((*engine.Engine).Pause),
	"resume":       typed((*engine.Engine).Resume),
	"complete": func(_ *App, ctx context.Context, eng *engine.Engine, c call, raw json.RawMessage) (any, error) {
		in, err := decoded[completeInput](raw)
		if err != nil {
			return nil, err
		}
		if len(in.Evidence) == 0 && strings.TrimSpace(in.EvidenceJSON) != "" {
			var ev []string
			if err := json.Unmarshal([]byte(in.EvidenceJSON), &ev); err != nil {
				return nil, &engine.Refusal{Kind: engine.RefusedInvalid, Msg: "evidenceJson is not a JSON array of task ids: " + err.Error(),
					Said: engine.Say("bad_needs_json", "error", err.Error())}
			}
			in.Evidence = ev
		}
		return eng.Complete(ctx, c.actor, in.CompleteInput)
	},
	"terminate":    typed((*engine.Engine).Terminate),
	"takeover":     typed((*engine.Engine).Takeover),
	"handback":     typed((*engine.Engine).Handback),
	"create":       (*App).create,
	"settings":     (*App).settings,
	"settings.get": typed((*engine.Engine).Settings),
	"landing.retry": func(_ *App, ctx context.Context, eng *engine.Engine, c call, raw json.RawMessage) (any, error) {
		in, err := decoded[engine.DecideInput](raw)
		if err != nil {
			return nil, err
		}
		return eng.RetryLanding(ctx, c.actor, in.Iteration)
	},
	"decisions": func(_ *App, ctx context.Context, eng *engine.Engine, c call, raw json.RawMessage) (any, error) {
		in, err := decoded[engine.ViewInput](raw)
		if err != nil {
			return nil, err
		}
		return eng.Decisions(ctx, c.actor, in.Iteration)
	},
	"history": typed((*engine.Engine).History),
	"diff":    typed((*engine.Engine).Diff),
	"memory.list": typed((*engine.Engine).MemoryList),
	"memory.put": func(_ *App, ctx context.Context, eng *engine.Engine, c call, raw json.RawMessage) (any, error) {
		in, err := decoded[memoryPutInput](raw)
		if err != nil {
			return nil, err
		}
		if len(in.Tags) == 0 && strings.TrimSpace(in.TagsJSON) != "" {
			var tags []string
			if err := json.Unmarshal([]byte(in.TagsJSON), &tags); err != nil {
				return nil, &engine.Refusal{Kind: engine.RefusedInvalid, Msg: "tagsJson is not a JSON array of strings: " + err.Error(),
					Said: engine.Say("bad_tags_json", "error", err.Error())}
			}
			in.Tags = tags
		}
		return eng.MemoryPut(ctx, c.actor, in.MemoryPutInput)
	},
	"memory.delete": typed((*engine.Engine).MemoryDelete),
	"requirements": func(_ *App, ctx context.Context, eng *engine.Engine, c call, raw json.RawMessage) (any, error) {
		in, err := decoded[requirementsInput](raw)
		if err != nil {
			return nil, err
		}
		if len(in.Categories) == 0 && strings.TrimSpace(in.CategoriesJSON) != "" {
			var cats []string
			if err := json.Unmarshal([]byte(in.CategoriesJSON), &cats); err != nil {
				return nil, &engine.Refusal{Kind: engine.RefusedInvalid, Msg: "categoriesJson is not a JSON array of strings: " + err.Error(),
					Said: engine.Say("bad_tags_json", "error", err.Error())}
			}
			in.Categories = cats
		}
		if len(in.Tags) == 0 && strings.TrimSpace(in.TagsJSON) != "" {
			var tags []string
			if err := json.Unmarshal([]byte(in.TagsJSON), &tags); err != nil {
				return nil, &engine.Refusal{Kind: engine.RefusedInvalid, Msg: "tagsJson is not a JSON array of strings: " + err.Error(),
					Said: engine.Say("bad_tags_json", "error", err.Error())}
			}
			in.Tags = tags
		}
		return eng.Requirements(ctx, c.actor, in.RequirementsInput)
	},
}

func (a *App) manage(ctx context.Context, op string, c call, raw json.RawMessage) (any, error) {
	eng, err := a.engine(ctx)
	if err != nil {
		return nil, err
	}
	out, err := operations[op](a, ctx, eng, c, raw)
	return out, a.rpcError(err)
}

// Session actions: manage.* for `fleetherd plugin-call iteration <action>` from any agent, tool.* for the tools bound
// to the sessions the plugin opens. They are two ids because the gateway lets an action that only a bound tool names
// be called only where that tool is bound; both lead to the same operation. The gateway vouches for the
// conversation; nothing in params says who is asking.
var sessionOps = map[string]string{
	"manage.view":          "view",
	"manage.tasks.add":     "tasks.add",
	"manage.task.edit":     "task.edit",
	"manage.task.move":     "task.move",
	"manage.task.cancel":   "task.cancel",
	"manage.verify":        "verify",
	"manage.inspect":       "inspect",
	"manage.accept":        "accept",
	"manage.reject":        "reject",
	"manage.approve":       "approve",
	"manage.verification":  "verification",
	"manage.retry":         "retry",
	"manage.landing.retry": "landing.retry",
	"manage.pause":         "pause",
	"manage.resume":        "resume",
	"manage.complete":      "complete",
	"manage.terminate":     "terminate",
	"manage.takeover":      "takeover",
	"manage.handback":      "handback",
	"manage.create":        "create",
	"manage.settings":      "settings",
	"manage.memory.list":   "memory.list",
	"manage.memory.put":    "memory.put",
	"manage.memory.delete": "memory.delete",
	"manage.requirements":  "requirements",
	"tool.view":            "view",
	"tool.tasks.add":       "tasks.add",
	"tool.task.edit":       "task.edit",
	"tool.task.move":       "task.move",
	"tool.task.cancel":     "task.cancel",
	"tool.verify":          "verify",
	"tool.accept":          "accept",
	"tool.reject":          "reject",
	"tool.approve":         "approve",
	"tool.verification":    "verification",
	"tool.retry":           "retry",
	"tool.landing.retry":   "landing.retry",
	"tool.pause":           "pause",
	"tool.resume":          "resume",
	"tool.complete":        "complete",
	"tool.terminate":       "terminate",
	"tool.takeover":        "takeover",
	"tool.handback":        "handback",
	"tool.create":          "create",
	"tool.settings":        "settings",
	"tool.memory.list":     "memory.list",
	"tool.memory.put":      "memory.put",
	"tool.memory.delete":   "memory.delete",
	"tool.requirements":    "requirements",
}

func (a *App) sessionCall(ctx context.Context, raw json.RawMessage) (any, error) {
	req, err := sdk.ParseSessionCallRequest(raw)
	if err != nil {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, err.Error(), nil)
	}
	op, ok := sessionOps[req.Action]
	if !ok {
		return nil, sdk.NewRPCError(sdk.ErrCodeMethodNotFound, "no session action "+req.Action, nil)
	}
	s := req.Context
	return a.manage(ctx, op, call{actor: engine.Actor{Kind: engine.ActorAgent, ID: s.Conversation, Agent: s.Agent},
		approval: engine.Approval{CallToken: s.CallToken}}, req.Params)
}

// Service actions of iteration.supervision, for other plugins; the caller's level is the iteration's setting.
var serviceOps = map[string]string{
	"iterations.list":     "view",
	"progress.get":        "view",
	"results.get":         "view",
	"task.add":            "tasks.add",
	"task.edit":           "task.edit",
	"task.move":           "task.move",
	"task.cancel":         "task.cancel",
	"task.verify":         "verify",
	"task.inspect":        "inspect",
	"task.retry":          "retry",
	"iteration.pause":     "pause",
	"iteration.resume":    "resume",
	"iteration.complete":  "complete",
	"iteration.terminate": "terminate",
	"session.takeover":    "takeover",
	"session.handback":    "handback",
	"task.accept":         "accept",
	"task.reject":         "reject",
	"tasks.approve":       "approve",
	"task.verification":   "verification",
	"landing.retry":       "landing.retry",
	"iteration.settings":  "settings",
	"memory.list":         "memory.list",
	"memory.put":          "memory.put",
	"memory.delete":       "memory.delete",
	"iteration.requirements": "requirements",
}

// requestKeyed are the operations a repeated requestId does once; a service call's operation id is that key.
var requestKeyed = map[string]bool{"tasks.add": true, "task.edit": true, "task.move": true, "task.cancel": true, "retry": true, "pause": true, "resume": true, "terminate": true,
	"complete": true,
	"takeover": true, "handback": true, "accept": true, "reject": true, "approve": true, "verification": true, "memory.put": true, "memory.delete": true}

func (a *App) serviceInvoke(ctx context.Context, raw json.RawMessage) (any, error) {
	req, err := sdk.ParseServiceInvokeRequest(raw)
	if err != nil {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, err.Error(), nil)
	}
	if req.Service == TasksService && req.Action == "submit" {
		return a.submitTasks(ctx, req)
	}
	op, ok := serviceOps[req.Action]
	if req.Service != SupervisionService || !ok {
		return nil, sdk.NewRPCError(sdk.ErrCodeMethodNotFound, "no action "+req.Service+"/"+req.Action, nil)
	}
	params := req.Params
	if requestKeyed[op] && req.Context.OperationID != "" {
		params = withDefault(params, "requestId", req.Context.OperationID)
	}
	if req.Action == "results.get" {
		params = withDefault(params, "body", true)
	}
	return a.manage(ctx, op, call{actor: engine.Actor{Kind: engine.ActorPlugin, ID: req.Context.Caller}}, params)
}

func decodeTaskList(in addInput) ([]engine.TaskInput, error) {
	tasks := in.Tasks
	if len(tasks) == 0 && strings.TrimSpace(in.TasksJSON) != "" {
		if err := json.Unmarshal([]byte(in.TasksJSON), &tasks); err != nil {
			return nil, &engine.Refusal{Kind: engine.RefusedInvalid, Msg: "tasksJson is not a JSON array of tasks: " + err.Error(),
				Said: engine.Say("bad_tasks_json", "error", err.Error())}
		}
	}
	return tasks, nil
}

func (a *App) submitTasks(ctx context.Context, req sdk.ServiceInvokeRequest) (any, error) {
	eng, err := a.engine(ctx)
	if err != nil {
		return nil, err
	}
	in, err := decoded[addInput](req.Params)
	if err != nil {
		return nil, err
	}
	tasks, err := decodeTaskList(in)
	if err != nil {
		return nil, a.rpcError(err)
	}
	deliveryID := strings.TrimSpace(in.DeliveryID)
	if deliveryID == "" {
		deliveryID = strings.TrimSpace(in.RequestID)
	}
	if deliveryID == "" {
		deliveryID = strings.TrimSpace(req.Context.OperationID)
	}
	actor := engine.Actor{Kind: engine.ActorPlugin, ID: req.Context.Caller}
	res, err := eng.AddTasks(ctx, actor, engine.AddInput{
		Iteration: in.Iteration,
		Tasks:     tasks,
		Text:      in.Text,
		RequestID: deliveryID,
		Delivery:  true,
	})
	if err != nil {
		return nil, a.rpcError(err)
	}
	if !res.Deduplicated {
		ids := make([]string, len(res.Tasks))
		for i, t := range res.Tasks {
			ids[i] = t.ID
		}
		a.publishEvent(ctx, sdk.ServicePublishParams{
			Service: TasksService,
			Event:   EventTaskSubmitted,
			Object:  in.Iteration,
			ID:      submittedEventID(in.Iteration, req.Context.Caller, deliveryID, ids),
			Data: map[string]any{
				"iteration":  in.Iteration,
				"tasks":      ids,
				"deliveryId": deliveryID,
				"caller":     req.Context.Caller,
			},
		})
	}
	return res, nil
}

func submittedEventID(iid, caller, deliveryID string, taskIDs []string) string {
	key := deliveryID
	if key == "" {
		key = strings.Join(taskIDs, ",")
	}
	raw := fmt.Sprintf("task.submitted:%s:%s:%s", iid, caller, key)
	if len(raw) <= 128 {
		return raw
	}
	sum := sha256.Sum256([]byte(raw))
	return fmt.Sprintf("task.submitted:%x", sum)
}

func (a *App) serviceAuthorize(ctx context.Context, raw json.RawMessage) (any, error) {
	req, err := sdk.ParseServiceAuthorizeRequest(raw)
	if err != nil {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, err.Error(), nil)
	}
	if req.Service != TasksService || (req.Event != EventTaskSubmitted && req.Event != "*") {
		return map[string]any{"allow": false}, nil
	}
	eng, err := a.engine(ctx)
	if err != nil {
		return nil, err
	}
	ok := eng.HasIteration(ctx, req.Object)
	return map[string]any{"allow": ok}, nil
}

func (a *App) serviceSnapshot(ctx context.Context, raw json.RawMessage) (any, error) {
	req, err := sdk.ParseServiceSnapshotRequest(raw)
	if err != nil {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, err.Error(), nil)
	}
	if req.Service != TasksService {
		return nil, sdk.NewPermissionDeniedError(sdk.UniformAccessDeniedMessage, nil)
	}
	eng, err := a.engine(ctx)
	if err != nil {
		return nil, err
	}
	out, err := eng.DeliverySnapshot(ctx, req.Object)
	if err != nil {
		return nil, a.rpcError(err)
	}
	return map[string]any{"data": out}, nil
}

func withDefault(raw json.RawMessage, key string, value any) json.RawMessage {
	m := map[string]any{}
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &m)
	}
	if _, ok := m[key]; !ok {
		m[key] = value
	}
	b, _ := json.Marshal(m)
	return b
}

// Page methods that are management operations; the person on the page is the actor.
var pageOps = map[string]string{
	"ui.iterations.list":             "view",
	"ui.iteration.board":             "view",
	"ui.iteration.task":              "view",
	"ui.iteration.tasks.add":         "tasks.add",
	"ui.iteration.task.edit":         "task.edit",
	"ui.iteration.task.move":         "task.move",
	"ui.iteration.task.cancel":       "task.cancel",
	"ui.iteration.task.verify":       "verify",
	"ui.iteration.task.accept":       "accept",
	"ui.iteration.task.reject":       "reject",
	"ui.iteration.task.retry":        "retry",
	"ui.iteration.task.inspect":      "inspect",
	"ui.iteration.task.takeover":     "takeover",
	"ui.iteration.task.handback":     "handback",
	"ui.iteration.task.verification": "verification",
	"ui.iteration.tasks.approve":     "approve",
	"ui.iteration.landing.retry":     "landing.retry",
	"ui.iteration.pause":             "pause",
	"ui.iteration.resume":            "resume",
	"ui.iteration.complete":          "complete",
	"ui.iteration.terminate":         "terminate",
	"ui.iteration.settings.get":      "settings.get",
	"ui.iteration.settings":          "settings",
	"ui.decisions.list":              "decisions",
	"ui.iteration.history.list":      "history",
	"ui.iteration.outcomes.diff":     "diff",
	"ui.iteration.memory.list":       "memory.list",
	"ui.iteration.memory.put":        "memory.put",
	"ui.iteration.memory.delete":     "memory.delete",
	"ui.iteration.requirements":      "requirements",
}

func human(req sdk.ViewCallRequest) (engine.Actor, error) {
	op := strings.TrimSpace(req.Context.Operator)
	if op == "" || req.Context.Actor != "operator" {
		return engine.Actor{}, sdk.NewRPCError(sdk.ErrCodePermissionDenied, "this needs a person signed in to the page", nil)
	}
	return engine.Actor{Kind: engine.ActorHuman, ID: op}, nil
}

func (a *App) viewCallRaw(ctx context.Context, raw json.RawMessage) (any, error) {
	var req sdk.ViewCallRequest
	if err := json.Unmarshal(raw, &req); err != nil || req.Method == "" {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "invalid views.call params", nil)
	}
	return a.viewCall(ctx, req)
}

func (a *App) viewCall(ctx context.Context, req sdk.ViewCallRequest) (any, error) {
	actor, err := human(req)
	if err != nil {
		return nil, err
	}
	if op, ok := pageOps[req.Method]; ok {
		return a.manage(ctx, op, call{actor: actor, approval: engine.Approval{ViewToken: req.Context.ApprovalToken}}, req.Params)
	}
	switch req.Method {
	case "ui.create.meta":
		return a.createMeta(ctx)
	case "ui.create.preview":
		return a.createPreview(ctx, actor, req.Params)
	case "ui.create.start":
		return a.createStart(ctx, actor, req)
	}
	return nil, sdk.NewRPCError(sdk.ErrCodeMethodNotFound, "no view method "+req.Method, nil)
}
