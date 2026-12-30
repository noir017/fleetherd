package app

import (
	"context"
	"encoding/json"
	"strings"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/engine"
)

const SupervisionService = "iteration.supervision"

// addInput is a task list as any entrance may send it. Tools can carry only plain values, so they send it as
// tasksJson; the other entrances may send it as tasks.
type addInput struct {
	Iteration string             `json:"iteration,omitempty"`
	Tasks     []engine.TaskInput `json:"tasks,omitempty"`
	TasksJSON string             `json:"tasksJson,omitempty"`
	Text      string             `json:"text,omitempty"`
	RequestID string             `json:"requestId,omitempty"`
}

type manageFunc func(ctx context.Context, eng *engine.Engine, actor engine.Actor, raw json.RawMessage) (any, error)

func decoded[T any](raw json.RawMessage) (T, error) {
	var in T
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &in); err != nil {
			return in, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "invalid params: "+err.Error(), nil)
		}
	}
	return in, nil
}

func steer(fn func(*engine.Engine, context.Context, engine.Actor, engine.DecideInput) (engine.IterationChanged, error)) manageFunc {
	return func(ctx context.Context, eng *engine.Engine, actor engine.Actor, raw json.RawMessage) (any, error) {
		in, err := decoded[engine.DecideInput](raw)
		if err != nil {
			return nil, err
		}
		return fn(eng, ctx, actor, in)
	}
}

func decide(fn func(*engine.Engine, context.Context, engine.Actor, engine.DecideInput) (engine.Changed, error)) manageFunc {
	return func(ctx context.Context, eng *engine.Engine, actor engine.Actor, raw json.RawMessage) (any, error) {
		in, err := decoded[engine.DecideInput](raw)
		if err != nil {
			return nil, err
		}
		return fn(eng, ctx, actor, in)
	}
}

// operations is the one table of management operations; every entrance looks its operation up here, and the
// engine's authorize says who may.
var operations = map[string]manageFunc{
	"view": func(ctx context.Context, eng *engine.Engine, actor engine.Actor, raw json.RawMessage) (any, error) {
		in, err := decoded[engine.ViewInput](raw)
		if err != nil {
			return nil, err
		}
		return eng.View(ctx, actor, in)
	},
	"tasks.add": func(ctx context.Context, eng *engine.Engine, actor engine.Actor, raw json.RawMessage) (any, error) {
		in, err := decoded[addInput](raw)
		if err != nil {
			return nil, err
		}
		tasks := in.Tasks
		if len(tasks) == 0 && strings.TrimSpace(in.TasksJSON) != "" {
			if err := json.Unmarshal([]byte(in.TasksJSON), &tasks); err != nil {
				return nil, &engine.Refusal{Kind: engine.RefusedInvalid, Msg: "tasksJson is not a JSON array of tasks: " + err.Error()}
			}
		}
		return eng.AddTasks(ctx, actor, engine.AddInput{Iteration: in.Iteration, Tasks: tasks, Text: in.Text, RequestID: in.RequestID})
	},
	"verify": func(ctx context.Context, eng *engine.Engine, actor engine.Actor, raw json.RawMessage) (any, error) {
		in, err := decoded[engine.VerifyInput](raw)
		if err != nil {
			return nil, err
		}
		return eng.Verify(ctx, actor, in)
	},
	"inspect":      decide((*engine.Engine).Inspect),
	"accept":       decide((*engine.Engine).Accept),
	"reject":       decide((*engine.Engine).Reject),
	"retry":        decide((*engine.Engine).Retry),
	"approve":      decide((*engine.Engine).Approve),
	"verification": decide((*engine.Engine).SetVerification),
	"move":         decide((*engine.Engine).Move),
	"skip":         decide((*engine.Engine).Skip),
	"takeover":     decide((*engine.Engine).Takeover),
	"handback":     decide((*engine.Engine).Handback),
	"pause":        steer((*engine.Engine).Pause),
	"resume":       steer((*engine.Engine).Resume),
	"terminate":    steer((*engine.Engine).Terminate),
	"settings.get": func(ctx context.Context, eng *engine.Engine, actor engine.Actor, raw json.RawMessage) (any, error) {
		in, err := decoded[engine.DecideInput](raw)
		if err != nil {
			return nil, err
		}
		return eng.SettingsGet(ctx, actor, in.Iteration)
	},
	"landing.retry": func(ctx context.Context, eng *engine.Engine, actor engine.Actor, raw json.RawMessage) (any, error) {
		in, err := decoded[engine.DecideInput](raw)
		if err != nil {
			return nil, err
		}
		return eng.RetryLanding(ctx, actor, in.Iteration)
	},
	"decisions": func(ctx context.Context, eng *engine.Engine, actor engine.Actor, raw json.RawMessage) (any, error) {
		in, err := decoded[engine.ViewInput](raw)
		if err != nil {
			return nil, err
		}
		return eng.Decisions(ctx, actor, in.Iteration)
	},
	"history": func(ctx context.Context, eng *engine.Engine, actor engine.Actor, raw json.RawMessage) (any, error) {
		in, err := decoded[engine.HistoryInput](raw)
		if err != nil {
			return nil, err
		}
		return eng.History(ctx, actor, in)
	},
	"diff": func(ctx context.Context, eng *engine.Engine, actor engine.Actor, raw json.RawMessage) (any, error) {
		in, err := decoded[engine.DiffInput](raw)
		if err != nil {
			return nil, err
		}
		return eng.Diff(ctx, actor, in)
	},
}

func (a *App) manage(ctx context.Context, op string, actor engine.Actor, raw json.RawMessage) (any, error) {
	eng, err := a.engine(ctx)
	if err != nil {
		return nil, err
	}
	out, err := operations[op](ctx, eng, actor, raw)
	return out, a.rpcError(err)
}

// Session actions: manage.* for `fleetherd plugin-call iteration <action>` from any agent, tool.* for the tools bound
// to the sessions the plugin opens. They are two ids because the gateway lets an action that only a bound tool names
// be called only where that tool is bound; both lead to the same operation. The gateway vouches for the
// conversation; nothing in params says who is asking.
var sessionOps = map[string]string{
	"manage.view":      "view",
	"manage.tasks.add": "tasks.add",
	"manage.verify":    "verify",
	"manage.inspect":   "inspect",
	"tool.view":        "view",
	"tool.tasks.add":   "tasks.add",
	"tool.verify":      "verify",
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
var serviceOps = map[string]string{
	"iterations.list":  "view",
	"progress.get":     "view",
	"results.get":      "view",
	"task.add":         "tasks.add",
	"task.verify":      "verify",
	"task.inspect":     "inspect",
	"task.retry":       "retry",
	"task.move":        "move",
	"task.skip":        "skip",
	"iteration.pause":  "pause",
	"iteration.resume": "resume",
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
	if (op == "tasks.add" || op == "retry" || op == "skip" || op == "move" || op == "pause" || op == "resume") && req.Context.OperationID != "" {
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
var pageOps = map[string]string{
	"ui.iterations.list":             "view",
	"ui.iteration.board":             "view",
	"ui.iteration.task":              "view",
	"ui.iteration.tasks.add":         "tasks.add",
	"ui.iteration.task.verify":       "verify",
	"ui.iteration.task.accept":       "accept",
	"ui.iteration.task.reject":       "reject",
	"ui.iteration.task.retry":        "retry",
	"ui.iteration.task.inspect":      "inspect",
	"ui.iteration.task.verification": "verification",
	"ui.iteration.tasks.approve":     "approve",
	"ui.iteration.landing.retry":     "landing.retry",
	"ui.decisions.list":              "decisions",
	"ui.iteration.task.move":         "move",
	"ui.iteration.task.skip":         "skip",
	"ui.iteration.task.takeover":     "takeover",
	"ui.iteration.task.handback":     "handback",
	"ui.iteration.pause":             "pause",
	"ui.iteration.resume":            "resume",
	"ui.iteration.terminate":         "terminate",
	"ui.iteration.settings.get":      "settings.get",
	"ui.iteration.history.list":      "history",
	"ui.iteration.outcomes.diff":     "diff",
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
	case "ui.iteration.settings.preview":
		return a.settings(ctx, actor, req, false)
	case "ui.iteration.settings.apply":
		return a.settings(ctx, actor, req, true)
	}
	return nil, sdk.NewRPCError(sdk.ErrCodeMethodNotFound, "no view method "+req.Method, nil)
}
