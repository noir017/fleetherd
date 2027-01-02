package gatewayplugin

import (
	"context"
	"encoding/json"
)

const (
	// CapabilityUINotifications is the capability required for sending WebUI panel and browser push notifications.
	CapabilityUINotifications = "ui.notifications"
	// MethodUINotify is the side-effecting plugin-to-gateway RPC to record a notification and optionally send a browser push.
	MethodUINotify = "ui.notify"
)

// NotificationGroup identifies the section under which a notification appears in the WebUI Notifications panel.
type NotificationGroup struct {
	ID    string         `json:"id,omitempty"`
	Title *LocalizedText `json:"title,omitempty"`
}

// NotificationOpenView specifies a plugin view to open when the notification is clicked.
type NotificationOpenView struct {
	View   string         `json:"view"`
	Title  *LocalizedText `json:"title,omitempty"`
	Key    string         `json:"key,omitempty"`
	Topic  string         `json:"topic,omitempty"`
	Params map[string]any `json:"params,omitempty"`
	Mode   string         `json:"mode,omitempty"`
}

// NotifyParams is the request payload for ui.notify.
type NotifyParams struct {
	OperationID string                `json:"operationId"`
	ID          string                `json:"id,omitempty"`
	Group       *NotificationGroup    `json:"group,omitempty"`
	Title       LocalizedText         `json:"title"`
	Body        *LocalizedText        `json:"body,omitempty"`
	Push        *bool                 `json:"push,omitempty"`
	Tag         string                `json:"tag,omitempty"`
	Topic       string                `json:"topic,omitempty"`
	OpenView    *NotificationOpenView `json:"openView,omitempty"`
	At          int64                 `json:"at,omitempty"`
}

// NotifyResult is the response payload for ui.notify.
type NotifyResult struct {
	OK     bool   `json:"ok"`
	ID     string `json:"id"`
	Pushed bool   `json:"pushed"`
}

// Notify records a notification in the WebUI Notifications panel and optionally triggers a browser push.
func (p *Plugin) Notify(ctx context.Context, params NotifyParams) (NotifyResult, error) {
	raw, err := p.Call(ctx, MethodUINotify, params)
	if err != nil {
		return NotifyResult{}, err
	}
	var out NotifyResult
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &out); err != nil {
			return NotifyResult{}, err
		}
	}
	return out, nil
}
