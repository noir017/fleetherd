package gatewayplugin

import (
	"context"
	"encoding/json"
)

const (
	CapabilityTriggersManage = "triggers.manage"
	TriggersEventSource      = "gateway.triggers"

	MethodTriggersUpsert = "triggers.upsert"
	MethodTriggersGet    = "triggers.get"
	MethodTriggersList   = "triggers.list"
	MethodTriggersPause  = "triggers.pause"
	MethodTriggersResume = "triggers.resume"
	MethodTriggersDelete = "triggers.delete"

	TriggerEventFired          = "trigger.fired"
	TriggerEventScheduleFailed = "schedule.failed"
)

type TriggerState string

const (
	TriggerStateActive TriggerState = "active"
	TriggerStatePaused TriggerState = "paused"
	TriggerStateDone   TriggerState = "done"
)

type TriggerLastStatus string

const (
	TriggerStatusFired              TriggerLastStatus = "fired"
	TriggerStatusMissed             TriggerLastStatus = "missed"
	TriggerStatusSkippedUnavailable TriggerLastStatus = "skipped_unavailable"
)

type TriggerSummary struct {
	TriggerID     string            `json:"triggerId"`
	PluginID      string            `json:"pluginId"`
	Key           string            `json:"key"`
	Cron          string            `json:"cron,omitempty"`
	At            string            `json:"at,omitempty"`
	TZ            string            `json:"tz"`
	State         TriggerState      `json:"state"`
	GraceMs       int64             `json:"graceMs"`
	Payload       map[string]any    `json:"payload,omitempty"`
	CreatedAt     string            `json:"createdAt"`
	UpdatedAt     string            `json:"updatedAt"`
	NextPlannedAt string            `json:"nextPlannedAt,omitempty"`
	LastPlannedAt string            `json:"lastPlannedAt,omitempty"`
	LastFiredAt   string            `json:"lastFiredAt,omitempty"`
	LastStatus    TriggerLastStatus `json:"lastStatus,omitempty"`
	LastError     string            `json:"lastError,omitempty"`
	FireCount     int               `json:"fireCount"`
}

type TriggerFiredEventData struct {
	TriggerID string         `json:"triggerId"`
	Key       string         `json:"key"`
	PluginID  string         `json:"pluginId"`
	PlannedAt string         `json:"plannedAt"`
	FiredAt   string         `json:"firedAt"`
	LateMs    int64          `json:"lateMs"`
	OneShot   bool           `json:"oneShot"`
	Payload   map[string]any `json:"payload,omitempty"`
}

type ScheduleFailedEventData struct {
	TaskID    string `json:"taskId"`
	TaskName  string `json:"taskName"`
	Kind      string `json:"kind"`
	Error     string `json:"error"`
	PlannedAt string `json:"plannedAt"`
	FailedAt  string `json:"failedAt"`
	TopicID   string `json:"topicId,omitempty"`
	Platform  string `json:"platform,omitempty"`
	Channel   string `json:"channel,omitempty"`
	Thread    string `json:"thread,omitempty"`
}

type UpsertTriggerParams struct {
	OperationID string         `json:"operationId"`
	Key         string         `json:"key"`
	Cron        string         `json:"cron,omitempty"`
	At          string         `json:"at,omitempty"`
	TZ          string         `json:"tz,omitempty"`
	GraceMs     *int64         `json:"graceMs,omitempty"`
	Payload     map[string]any `json:"payload,omitempty"`
}

type UpsertTriggerResult struct {
	Trigger TriggerSummary `json:"trigger"`
	Created bool           `json:"created"`
}

type TriggerSelectorParams struct {
	TriggerID string `json:"triggerId,omitempty"`
	Key       string `json:"key,omitempty"`
}

type MutateTriggerParams struct {
	OperationID string `json:"operationId"`
	TriggerID   string `json:"triggerId,omitempty"`
	Key         string `json:"key,omitempty"`
}

type GetTriggerResult struct {
	Trigger TriggerSummary `json:"trigger"`
}

type ListTriggersParams struct {
	State TriggerState `json:"state,omitempty"`
}

type ListTriggersResult struct {
	Triggers []TriggerSummary `json:"triggers"`
}

type DeleteTriggerResult struct {
	Deleted bool `json:"deleted"`
}

func (p *Plugin) UpsertTrigger(ctx context.Context, params UpsertTriggerParams) (UpsertTriggerResult, error) {
	raw, err := p.Call(ctx, MethodTriggersUpsert, params)
	if err != nil {
		return UpsertTriggerResult{}, err
	}
	var res UpsertTriggerResult
	if err := json.Unmarshal(raw, &res); err != nil {
		return UpsertTriggerResult{}, err
	}
	return res, nil
}

func (p *Plugin) GetTrigger(ctx context.Context, params TriggerSelectorParams) (GetTriggerResult, error) {
	raw, err := p.Call(ctx, MethodTriggersGet, params)
	if err != nil {
		return GetTriggerResult{}, err
	}
	var res GetTriggerResult
	if err := json.Unmarshal(raw, &res); err != nil {
		return GetTriggerResult{}, err
	}
	return res, nil
}

func (p *Plugin) ListTriggers(ctx context.Context, params ListTriggersParams) (ListTriggersResult, error) {
	raw, err := p.Call(ctx, MethodTriggersList, params)
	if err != nil {
		return ListTriggersResult{}, err
	}
	var res ListTriggersResult
	if err := json.Unmarshal(raw, &res); err != nil {
		return ListTriggersResult{}, err
	}
	return res, nil
}

func (p *Plugin) PauseTrigger(ctx context.Context, params MutateTriggerParams) (GetTriggerResult, error) {
	raw, err := p.Call(ctx, MethodTriggersPause, params)
	if err != nil {
		return GetTriggerResult{}, err
	}
	var res GetTriggerResult
	if err := json.Unmarshal(raw, &res); err != nil {
		return GetTriggerResult{}, err
	}
	return res, nil
}

func (p *Plugin) ResumeTrigger(ctx context.Context, params MutateTriggerParams) (GetTriggerResult, error) {
	raw, err := p.Call(ctx, MethodTriggersResume, params)
	if err != nil {
		return GetTriggerResult{}, err
	}
	var res GetTriggerResult
	if err := json.Unmarshal(raw, &res); err != nil {
		return GetTriggerResult{}, err
	}
	return res, nil
}

func (p *Plugin) DeleteTrigger(ctx context.Context, params MutateTriggerParams) (DeleteTriggerResult, error) {
	raw, err := p.Call(ctx, MethodTriggersDelete, params)
	if err != nil {
		return DeleteTriggerResult{}, err
	}
	var res DeleteTriggerResult
	if err := json.Unmarshal(raw, &res); err != nil {
		return DeleteTriggerResult{}, err
	}
	return res, nil
}
