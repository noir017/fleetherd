package gatewayplugin

import (
	"context"
	"encoding/json"
	"errors"
)

const (
	// CapabilityUIEntries is the capability required for declarative WebUI entries and actions.
	CapabilityUIEntries = "ui.entries"
	// MethodUISetEntries is the plugin-to-gateway RPC to replace dynamic entry states for a scope.
	MethodUISetEntries = "ui.set-entries"
	// MethodUIAction is the gateway-to-plugin RPC sent when the operator triggers an action entry.
	MethodUIAction = "ui.action"
)

// EntryItem describes one dynamic entry state in ui.set-entries.
// Badge may be nil (clear), a non-negative integer, or the string "dot".
// Set TitleLocalized to send a localized title object; otherwise Title is sent as a plain string.
type EntryItem struct {
	ID             string         `json:"id"`
	Visible        bool           `json:"visible"`
	Title          string         `json:"-"`
	TitleLocalized *LocalizedText `json:"-"`
	Badge          any            `json:"badge,omitempty"`
}

type entryItemWire struct {
	ID      string          `json:"id"`
	Visible bool            `json:"visible"`
	Title   json.RawMessage `json:"title,omitempty"`
	Badge   any             `json:"badge,omitempty"`
}

func (e EntryItem) MarshalJSON() ([]byte, error) {
	wire := entryItemWire{
		ID:      e.ID,
		Visible: e.Visible,
		Badge:   e.Badge,
	}
	if e.TitleLocalized != nil && !e.TitleLocalized.IsEmpty() {
		raw, err := json.Marshal(e.TitleLocalized)
		if err != nil {
			return nil, err
		}
		wire.Title = raw
	} else if e.Title != "" {
		raw, err := json.Marshal(e.Title)
		if err != nil {
			return nil, err
		}
		wire.Title = raw
	}
	return json.Marshal(wire)
}

func (e *EntryItem) UnmarshalJSON(data []byte) error {
	var wire entryItemWire
	if err := json.Unmarshal(data, &wire); err != nil {
		return err
	}
	e.ID = wire.ID
	e.Visible = wire.Visible
	e.Badge = wire.Badge
	e.Title = ""
	e.TitleLocalized = nil
	if len(wire.Title) > 0 && string(wire.Title) != "null" {
		var lt LocalizedText
		if err := json.Unmarshal(wire.Title, &lt); err != nil {
			return err
		}
		e.Title = lt.Default()
		if len(lt.Translations) > 0 {
			e.TitleLocalized = &lt
		}
	}
	return nil
}

// SetEntriesParams is the request payload for ui.set-entries.
type SetEntriesParams struct {
	Conversation string      `json:"conversation,omitempty"`
	Items        []EntryItem `json:"items"`
}

// SetEntriesResult is the response payload for ui.set-entries.
type SetEntriesResult struct {
	OK    bool   `json:"ok"`
	Scope string `json:"scope"`
	Count int    `json:"count"`
}

// UIActionContext carries gateway-minted identity and target IDs for ui.action.
type UIActionContext struct {
	Operator     string `json:"operator"`
	Actor        string `json:"actor,omitempty"`
	PluginID     string `json:"pluginId,omitempty"`
	Conversation string `json:"conversation,omitempty"`
	Topic        string `json:"topic,omitempty"`
	Message      string `json:"message,omitempty"`
}

// UIActionRequest is the payload sent by the gateway for ui.action.
type UIActionRequest struct {
	Entry   string          `json:"entry"`
	Action  string          `json:"action,omitempty"`
	Context UIActionContext `json:"context"`
}

// UIActionOpenView asks the page to open one of this plugin's declared views.
type UIActionOpenView struct {
	View   string          `json:"view"`
	Topic  string          `json:"topic,omitempty"`
	Params json.RawMessage `json:"params,omitempty"`
}

// UIActionResponse is the optional response returned by a plugin from ui.action.
type UIActionResponse struct {
	Message  string            `json:"message,omitempty"`
	OpenView *UIActionOpenView `json:"openView,omitempty"`
}

// UIActionHandler handles gateway-initiated ui.action requests.
type UIActionHandler func(ctx context.Context, req UIActionRequest) (UIActionResponse, error)

// SetEntries replaces the dynamic entry state for a conversation (or global when Conversation is empty).
func (p *Plugin) SetEntries(ctx context.Context, params SetEntriesParams) (SetEntriesResult, error) {
	if params.Items == nil {
		params.Items = []EntryItem{}
	}
	raw, err := p.Call(ctx, MethodUISetEntries, params)
	if err != nil {
		return SetEntriesResult{}, err
	}
	var out SetEntriesResult
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &out); err != nil {
			return SetEntriesResult{}, err
		}
	}
	return out, nil
}

// HandleUIAction registers a handler for gateway-initiated ui.action requests.
func (p *Plugin) HandleUIAction(handler UIActionHandler) error {
	if handler == nil {
		return errors.New("gatewayplugin: nil ui.action handler")
	}
	p.Handle(MethodUIAction, func(ctx context.Context, raw json.RawMessage) (any, error) {
		var req UIActionRequest
		if len(raw) > 0 {
			if err := json.Unmarshal(raw, &req); err != nil {
				return nil, NewRPCError(ErrCodeInvalidParams, "invalid ui.action params", nil)
			}
		}
		if req.Entry == "" {
			return nil, NewRPCError(ErrCodeInvalidParams, "entry is required", nil)
		}
		return handler(ctx, req)
	})
	return nil
}
