package gatewayplugin

import (
	"context"
	"encoding/json"
)

const (
	CapabilityUiCards = "ui.cards"
	CardsEventSource  = "gateway.cards"

	MethodCardsPost   = "cards.post"
	MethodCardsUpdate = "cards.update"
	MethodCardsClose  = "cards.close"
	MethodCardsGet    = "cards.get"
	MethodCardsList   = "cards.list"

	CardEventAction    = "card.action"
	CardEventSubmitted = "card.submitted"
	CardEventCancelled = "card.cancelled"
)

type CardTone string

const (
	CardToneNeutral CardTone = "neutral"
	CardToneInfo    CardTone = "info"
	CardToneWarning CardTone = "warning"
	CardToneDanger  CardTone = "danger"
	CardToneSuccess CardTone = "success"
)

type CardState string

const (
	CardStateOpen        CardState = "open"
	CardStateResolved    CardState = "resolved"
	CardStateDismissed   CardState = "dismissed"
	CardStateExpired     CardState = "expired"
	CardStateUnavailable CardState = "unavailable"
)

type CardActionStyle string

const (
	CardActionPrimary   CardActionStyle = "primary"
	CardActionSecondary CardActionStyle = "secondary"
	CardActionDanger    CardActionStyle = "danger"
)

type CardRow struct {
	Label string `json:"label"`
	Value string `json:"value"`
}

// CardOpenView names one of the plugin's own declared views. A view already open under the same
// Key is brought forward with the new Params.
type CardOpenView struct {
	View   string         `json:"view"`
	Params map[string]any `json:"params,omitempty"`
	Key    string         `json:"key,omitempty"`
}

// CardAction is a button on a card. With OpenView set the Web UI opens that view itself and no
// card.action event is delivered.
type CardAction struct {
	ID    string `json:"id"`
	Label string `json:"label"`
	// LabelLocalized, when set, is sent instead of Label.
	LabelLocalized *LocalizedText  `json:"-"`
	Style          CardActionStyle `json:"style,omitempty"`
	Disabled       bool            `json:"disabled,omitempty"`
	OpenView       *CardOpenView   `json:"openView,omitempty"`
}

type CardChoiceOption struct {
	Label       string `json:"label"`
	Value       string `json:"value"`
	Description string `json:"description,omitempty"`
}

type CardFormField struct {
	Kind        string             `json:"kind"`
	Key         string             `json:"key"`
	Label       string             `json:"label"`
	Description string             `json:"description,omitempty"`
	Required    bool               `json:"required,omitempty"`
	Default     any                `json:"default,omitempty"`
	MinLength   *int               `json:"minLength,omitempty"`
	MaxLength   *int               `json:"maxLength,omitempty"`
	Secret      bool               `json:"secret,omitempty"`
	Integer     bool               `json:"integer,omitempty"`
	Min         *float64           `json:"min,omitempty"`
	Max         *float64           `json:"max,omitempty"`
	Options     []CardChoiceOption `json:"options,omitempty"`
}

type CardFormSpec struct {
	Fields      []CardFormField `json:"fields"`
	SubmitLabel string          `json:"submitLabel,omitempty"`
	CancelLabel string          `json:"cancelLabel,omitempty"`
}

type CardSummary struct {
	CardID        string    `json:"cardId"`
	PluginID      string    `json:"pluginId"`
	CardKey       string    `json:"cardKey,omitempty"`
	TopicID       string    `json:"topicId"`
	MessageID     string    `json:"messageId"`
	Title         string    `json:"title"`
	State         CardState `json:"state"`
	Version       int       `json:"version"`
	Persistent    bool      `json:"persistent"`
	CloseOnAction bool      `json:"closeOnAction"`
	CreatedAt     string    `json:"createdAt"`
	UpdatedAt     string    `json:"updatedAt"`
}

type PostCardParams struct {
	OperationID string `json:"operationId"`
	TopicID     string `json:"topicId"`
	CardKey     string `json:"cardKey,omitempty"`
	Title       string `json:"title"`
	// TitleLocalized, when set, is sent instead of Title.
	TitleLocalized *LocalizedText `json:"-"`
	Subtitle       string         `json:"subtitle,omitempty"`
	Body           string         `json:"body,omitempty"`
	Icon           string         `json:"icon,omitempty"`
	Tone           CardTone       `json:"tone,omitempty"`
	Badge          string         `json:"badge,omitempty"`
	Rows           []CardRow      `json:"rows,omitempty"`
	Actions        []CardAction   `json:"actions,omitempty"`
	Form           *CardFormSpec  `json:"form,omitempty"`
	StatusText     string         `json:"statusText,omitempty"`
	// StatusTextLocalized, when set, is sent instead of StatusText.
	StatusTextLocalized *LocalizedText `json:"-"`
	Persistent          *bool          `json:"persistent,omitempty"`
	CloseOnAction       *bool          `json:"closeOnAction,omitempty"`
}

type PostCardResult struct {
	Card    CardSummary `json:"card"`
	Created bool        `json:"created"`
}

type UpdateCardParams struct {
	OperationID string `json:"operationId"`
	CardID      string `json:"cardId"`
	Title       string `json:"title,omitempty"`
	// TitleLocalized, when set, is sent instead of Title.
	TitleLocalized *LocalizedText `json:"-"`
	Subtitle       string         `json:"subtitle,omitempty"`
	Body           string         `json:"body,omitempty"`
	Icon           string         `json:"icon,omitempty"`
	Tone           CardTone       `json:"tone,omitempty"`
	Badge          string         `json:"badge,omitempty"`
	Rows           []CardRow      `json:"rows,omitempty"`
	Actions        []CardAction   `json:"actions,omitempty"`
	Form           *CardFormSpec  `json:"form,omitempty"`
	StatusText     string         `json:"statusText,omitempty"`
	// StatusTextLocalized, when set, is sent instead of StatusText.
	StatusTextLocalized *LocalizedText `json:"-"`
}

type CloseCardParams struct {
	OperationID string    `json:"operationId"`
	CardID      string    `json:"cardId"`
	State       CardState `json:"state,omitempty"`
	StatusText  string    `json:"statusText,omitempty"`
	// StatusTextLocalized, when set, is sent instead of StatusText.
	StatusTextLocalized *LocalizedText `json:"-"`
}

type GetCardParams struct {
	CardID string `json:"cardId"`
}

type GetCardResult struct {
	Card CardSummary `json:"card"`
}

type ListCardsParams struct {
	TopicID string    `json:"topicId,omitempty"`
	State   CardState `json:"state,omitempty"`
}

type ListCardsResult struct {
	Cards []CardSummary `json:"cards"`
}

type CardActor struct {
	Platform string `json:"platform"`
	UserID   string `json:"userId"`
}

type CardActionEventData struct {
	CardID      string    `json:"cardId"`
	CardKey     string    `json:"cardKey,omitempty"`
	TopicID     string    `json:"topicId"`
	MessageID   string    `json:"messageId"`
	ActionID    string    `json:"actionId"`
	ActionLabel string    `json:"actionLabel"`
	Actor       CardActor `json:"actor"`
	ClickedAt   string    `json:"clickedAt"`
	ActionToken string    `json:"actionToken,omitempty"`
}

type CardSubmittedEventData struct {
	CardID      string         `json:"cardId"`
	CardKey     string         `json:"cardKey,omitempty"`
	TopicID     string         `json:"topicId"`
	MessageID   string         `json:"messageId"`
	Values      map[string]any `json:"values"`
	Actor       CardActor      `json:"actor"`
	SubmittedAt string         `json:"submittedAt"`
}

type CardCancelledEventData struct {
	CardID      string    `json:"cardId"`
	CardKey     string    `json:"cardKey,omitempty"`
	TopicID     string    `json:"topicId"`
	MessageID   string    `json:"messageId"`
	Actor       CardActor `json:"actor"`
	CancelledAt string    `json:"cancelledAt"`
}

func (p *Plugin) PostCard(ctx context.Context, params PostCardParams) (PostCardResult, error) {
	raw, err := p.Call(ctx, MethodCardsPost, params)
	if err != nil {
		return PostCardResult{}, err
	}
	var res PostCardResult
	if err := json.Unmarshal(raw, &res); err != nil {
		return PostCardResult{}, err
	}
	return res, nil
}

func (p *Plugin) UpdateCard(ctx context.Context, params UpdateCardParams) (GetCardResult, error) {
	raw, err := p.Call(ctx, MethodCardsUpdate, params)
	if err != nil {
		return GetCardResult{}, err
	}
	var res GetCardResult
	if err := json.Unmarshal(raw, &res); err != nil {
		return GetCardResult{}, err
	}
	return res, nil
}

func (p *Plugin) CloseCard(ctx context.Context, params CloseCardParams) (GetCardResult, error) {
	raw, err := p.Call(ctx, MethodCardsClose, params)
	if err != nil {
		return GetCardResult{}, err
	}
	var res GetCardResult
	if err := json.Unmarshal(raw, &res); err != nil {
		return GetCardResult{}, err
	}
	return res, nil
}

func (p *Plugin) GetCard(ctx context.Context, params GetCardParams) (GetCardResult, error) {
	raw, err := p.Call(ctx, MethodCardsGet, params)
	if err != nil {
		return GetCardResult{}, err
	}
	var res GetCardResult
	if err := json.Unmarshal(raw, &res); err != nil {
		return GetCardResult{}, err
	}
	return res, nil
}

func (p *Plugin) ListCards(ctx context.Context, params ListCardsParams) (ListCardsResult, error) {
	raw, err := p.Call(ctx, MethodCardsList, params)
	if err != nil {
		return ListCardsResult{}, err
	}
	var res ListCardsResult
	if err := json.Unmarshal(raw, &res); err != nil {
		return ListCardsResult{}, err
	}
	return res, nil
}
