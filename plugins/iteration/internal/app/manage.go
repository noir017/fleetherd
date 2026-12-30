package app

import (
	"context"
	"encoding/json"
	"strings"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/engine"
)

const SupervisionService = "iteration.supervision"

// manageInput is what any of the entrances may send for one management operation. Tools can carry only plain
// values, so they send a task list as tasksJson; the other entrances may send it as tasks.
type manageInput struct {
	Iteration string             `json:"iteration,omitempty"`
	Task      string             `json:"task,omitempty"`
	Body      bool               `json:"body,omitempty"`
	Tasks     []engine.TaskInput `json:"tasks,omitempty"`
	TasksJSON string             `json:"tasksJson,omitempty"`
	Text      string             `json:"text,omitempty"`
	RequestID string             `json:"requestId,omitempty"`
	Rev       int                `json:"rev,omitempty"`
	Decision  string             `json:"decision,omitempty"`
	Basis     string             `json:"basis,omitempty"`
}

type manageFunc func(ctx context.Context, eng *engine.Engine, actor engine.Actor, in manageInput) (any, error)

// operations is the one table of management operations; every entrance looks its operation up here.
var operations = map[engine.Op]manageFunc{
	engine.OpView: func(ctx context.Context, eng *engine.Engine, actor engine.Actor, in manageInput) (any, error) {
		return eng.View(ctx, actor, engine.ViewInput{Iteration: in.Iteration, Task: in.Task, Body: in.Body})
	},
	engine.OpAddTasks: func(ctx context.Context, eng *engine.Engine, actor engine.Actor, in manageInput) (any, error) {
		tasks := in.Tasks
		if len(tasks) == 0 && strings.TrimSpace(in.TasksJSON) != "" {
			if err := json.Unmarshal([]byte(in.TasksJSON), &tasks); err != nil {
				return nil, &engine.Refusal{Kind: engine.RefusedInvalid, Msg: "tasksJson is not a JSON array of tasks: " + err.Error()}
			}
		}
		return eng.AddTasks(ctx, actor, engine.AddInput{Iteration: in.Iteration, Tasks: tasks, Text: in.Text, RequestID: in.RequestID})
	},
	engine.OpVerify: func(ctx context.Context, eng *engine.Engine, actor engine.Actor, in manageInput) (any, error) {
		return eng.Verify(ctx, actor, engine.VerifyInput{Iteration: in.Iteration, Task: in.Task, Rev: in.Rev, Decision: in.Decision, Basis: in.Basis})
	},
}

func (a *App) manage(ctx context.Context, op engine.Op, actor engine.Actor, raw json.RawMessage) (any, error) {
	var in manageInput
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "invalid params: "+err.Error(), nil)
		}
	}
	eng, err := a.engine(ctx)
	if err != nil {
		return nil, err
	}
	out, err := operations[op](ctx, eng, actor, in)
	return out, a.rpcError(err)
}

// Session actions: manage.* for `fleetherd plugin-call iteration <action>` from any agent, tool.* for the tools bound
// to the sessions the plugin opens. They are two ids because the gateway lets an action that only a bound tool names
// be called only where that tool is bound; both lead to the same operation. The gateway vouches for the
// conversation; nothing in params says who is asking.
var sessionOps = map[string]engine.Op{
	"manage.view":      engine.OpView,
	"manage.tasks.add": engine.OpAddTasks,
	"manage.verify":    engine.OpVerify,
	"tool.view":        engine.OpView,
	"tool.tasks.add":   engine.OpAddTasks,
	"tool.verify":      engine.OpVerify,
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
	return a.manage(ctx, op, engine.Actor{Kind: engine.ActorAgent, ID: s.Conversation, Agent: s.Agent}, req.Params)
}

// Service actions of iteration.supervision, for other plugins; the caller's level is the iteration's setting.
var serviceOps = map[string]engine.Op{
	"iterations.list": engine.OpView,
	"progress.get":    engine.OpView,
	"results.get":     engine.OpView,
	"task.add":        engine.OpAddTasks,
	"task.verify":     engine.OpVerify,
}

func (a *App) serviceInvoke(ctx context.Context, raw json.RawMessage) (any, error) {
	req, err := sdk.ParseServiceInvokeRequest(raw)
	if err != nil {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, err.Error(), nil)
	}
	op, ok := serviceOps[req.Action]
	if req.Service != SupervisionService || !ok {
		return nil, sdk.NewRPCError(sdk.ErrCodeMethodNotFound, "no action "+req.Service+"/"+req.Action, nil)
	}
	params := req.Params
	if op == engine.OpAddTasks && req.Context.OperationID != "" {
		params = withDefault(params, "requestId", req.Context.OperationID)
	}
	if req.Action == "results.get" {
		params = withDefault(params, "body", true)
	}
	return a.manage(ctx, op, engine.Actor{Kind: engine.ActorPlugin, ID: req.Context.Caller}, params)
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
var pageOps = map[string]engine.Op{
	"ui.iterations.list":       engine.OpView,
	"ui.iteration.board":       engine.OpView,
	"ui.iteration.task":        engine.OpView,
	"ui.iteration.tasks.add":   engine.OpAddTasks,
	"ui.iteration.task.verify": engine.OpVerify,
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
		return a.manage(ctx, op, actor, req.Params)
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
