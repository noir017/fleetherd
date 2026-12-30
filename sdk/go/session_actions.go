package gatewayplugin

import (
	"context"
	"encoding/json"
	"fmt"
)

const (
	// CapabilitySessionsActions is the capability declared by plugins handling sessions.call.
	CapabilitySessionsActions = "sessions.actions"
	// MethodSessionsCall is the JSON-RPC method sent by the gateway to invoke a plugin's session action.
	MethodSessionsCall = "sessions.call"
	// EventSourceConversations is the event source emitting conversation end/deletion events.
	EventSourceConversations = "gateway.conversations"
)

// SessionActionContext holds the gateway-verified session identity for a sessions.call request.
type SessionActionContext struct {
	Conversation string `json:"conversation"`
	Platform     string `json:"platform"`
	Topic        string `json:"topic,omitempty"`
	Agent        string `json:"agent"`
	Host         string `json:"host,omitempty"`
	Cwd          string `json:"cwd,omitempty"`
	Session      string `json:"session,omitempty"`
	Turn         int    `json:"turn,omitempty"`
	CallToken    string `json:"callToken,omitempty"`
}

// SessionCallRequest is the parsed payload of a sessions.call JSON-RPC request.
type SessionCallRequest struct {
	Action  string               `json:"action"`
	Params  json.RawMessage      `json:"params"`
	Context SessionActionContext `json:"context"`
}

// SessionActionHandler processes a single declared session action.
type SessionActionHandler func(ctx context.Context, params json.RawMessage, session SessionActionContext) (any, error)

type sessionActionContextKey struct{}

// SessionActionContextFromContext returns the gateway-verified SessionActionContext inside a SessionActionHandler.
func SessionActionContextFromContext(ctx context.Context) (SessionActionContext, bool) {
	if ctx == nil {
		return SessionActionContext{}, false
	}
	v, ok := ctx.Value(sessionActionContextKey{}).(SessionActionContext)
	return v, ok
}

// ParseSessionCallRequest parses and validates a raw sessions.call JSON-RPC params payload.
func ParseSessionCallRequest(raw json.RawMessage) (*SessionCallRequest, error) {
	if len(raw) == 0 {
		return nil, fmt.Errorf("sessions.call params must be an object")
	}
	var wire struct {
		Action  string                `json:"action"`
		Params  json.RawMessage       `json:"params"`
		Context *SessionActionContext `json:"context"`
	}
	if err := json.Unmarshal(raw, &wire); err != nil {
		return nil, fmt.Errorf("sessions.call params: %w", err)
	}
	if wire.Action == "" {
		return nil, fmt.Errorf("sessions.call: action must be a non-empty string")
	}
	if wire.Context == nil {
		return nil, fmt.Errorf("sessions.call: context must be an object")
	}
	if wire.Context.Conversation == "" {
		return nil, fmt.Errorf("sessions.call: context.conversation must be a non-empty string")
	}
	if wire.Context.Platform == "" {
		return nil, fmt.Errorf("sessions.call: context.platform must be a non-empty string")
	}
	if wire.Context.Agent == "" {
		return nil, fmt.Errorf("sessions.call: context.agent must be a non-empty string")
	}
	if wire.Context.Turn < 0 {
		return nil, fmt.Errorf("sessions.call: context.turn must be a positive integer")
	}
	params := wire.Params
	if len(params) == 0 || string(params) == "null" {
		params = json.RawMessage("{}")
	} else {
		var check map[string]json.RawMessage
		if err := json.Unmarshal(params, &check); err != nil {
			return nil, fmt.Errorf("sessions.call: params must be a JSON object")
		}
	}
	return &SessionCallRequest{
		Action:  wire.Action,
		Params:  params,
		Context: *wire.Context,
	}, nil
}

// HandleSessionAction registers a handler for a declared session action on sessions.call before Run starts.
func (p *Plugin) HandleSessionAction(action string, h SessionActionHandler) error {
	if action == "" || h == nil {
		return fmt.Errorf("%w: action and handler are required", ErrInvalidHandler)
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.started {
		return ErrAlreadyStarted
	}
	if _, exists := p.sessionActions[action]; exists {
		return fmt.Errorf("%w: %s", ErrDuplicateHandler, action)
	}
	p.sessionActions[action] = h
	if _, registered := p.handlers[MethodSessionsCall]; !registered {
		p.handlers[MethodSessionsCall] = p.dispatchSessionCall
	}
	return nil
}

func (p *Plugin) dispatchSessionCall(ctx context.Context, raw json.RawMessage) (any, error) {
	req, err := ParseSessionCallRequest(raw)
	if err != nil {
		return nil, NewRPCError(ErrCodeInvalidParams, err.Error(), nil)
	}
	p.mu.Lock()
	h := p.sessionActions[req.Action]
	p.mu.Unlock()
	if h == nil {
		return nil, NewRPCError(ErrCodeMethodNotFound, fmt.Sprintf("session action not found: %s", req.Action), nil)
	}
	callCtx := context.WithValue(ctx, sessionActionContextKey{}, req.Context)
	return h(callCtx, req.Params, req.Context)
}
