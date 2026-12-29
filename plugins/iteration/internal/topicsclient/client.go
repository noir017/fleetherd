package topicsclient

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/progress"
)

// MaxTitleRunes caps topic and grant titles safely below the gateway's 256-char limit.
const MaxTitleRunes = 200

// TruncateTitle collapses newlines and trims s to at most MaxTitleRunes Unicode runes.
func TruncateTitle(s string) string {
	s = strings.TrimSpace(strings.ReplaceAll(strings.ReplaceAll(s, "\r", " "), "\n", " "))
	runes := []rune(s)
	if len(runes) <= MaxTitleRunes {
		return s
	}
	return strings.TrimSpace(string(runes[:MaxTitleRunes-1])) + "…"
}

// IsAuthorizationOrCardError reports whether err is a scope-grant, authorization,
// or confirmation-card delivery failure rather than an agent runtime error.
func IsAuthorizationOrCardError(err error) bool {
	if err == nil {
		return false
	}
	var rpcErr *gatewayplugin.RPCError
	if errors.As(err, &rpcErr) && rpcErr.Code == gatewayplugin.ErrCodePermissionDenied {
		return true
	}
	lower := strings.ToLower(err.Error())
	for _, needle := range []string{
		"failed to post confirmation card",
		"confirmation card",
		"no confirmation target",
		"outside authorized",
		"not covered by scope grant",
		"scope grant",
		"scope_grant",
		"has been revoked",
		"grant_revoked",
		"scope_violation",
	} {
		if strings.Contains(lower, needle) {
			return true
		}
	}
	return false
}

// Client abstracts gateway topics.manage RPC calls so execution logic is testable in isolation.
type Client interface {
	OpenWorkSession(ctx context.Context, params gatewayplugin.OpenWorkSessionParams) (gatewayplugin.OpenWorkSessionResult, error)
	SendTopicMessage(ctx context.Context, params gatewayplugin.SendTopicMessageParams) (gatewayplugin.SendTopicMessageResult, error)
	GetTopic(ctx context.Context, params gatewayplugin.GetTopicParams) (gatewayplugin.GetTopicResult, error)
	GetTopicTurn(ctx context.Context, params gatewayplugin.GetTopicTurnParams) (gatewayplugin.GetTopicTurnResult, error)
	ListTopics(ctx context.Context, params gatewayplugin.ListTopicsParams) (gatewayplugin.ListTopicsResult, error)
	SetTopicTools(ctx context.Context, params gatewayplugin.SetTopicToolsParams) (gatewayplugin.SetTopicToolsResult, error)
	CloseTopic(ctx context.Context, params gatewayplugin.CloseTopicParams) (gatewayplugin.CloseTopicResult, error)
	ControlTopic(ctx context.Context, params gatewayplugin.ControlTopicParams) (gatewayplugin.ControlTopicResult, error)
	ResetTopicSession(ctx context.Context, params gatewayplugin.ResetTopicSessionParams) (gatewayplugin.ResetTopicSessionResult, error)
}

type pluginClient struct {
	plugin *gatewayplugin.Plugin
}

// NewPluginClient adapts a gatewayplugin.Plugin to Client.
func NewPluginClient(p *gatewayplugin.Plugin) Client {
	if p == nil {
		return nil
	}
	return &pluginClient{plugin: p}
}

func (c *pluginClient) OpenWorkSession(ctx context.Context, params gatewayplugin.OpenWorkSessionParams) (gatewayplugin.OpenWorkSessionResult, error) {
	defer progress.At(ctx, 0, "topics.open")()
	params.Title = TruncateTitle(params.Title)
	return c.plugin.OpenWorkSession(ctx, params)
}

func (c *pluginClient) SendTopicMessage(ctx context.Context, params gatewayplugin.SendTopicMessageParams) (gatewayplugin.SendTopicMessageResult, error) {
	defer progress.At(ctx, 0, "topics.send")()
	return c.plugin.SendTopicMessage(ctx, params)
}

func (c *pluginClient) GetTopic(ctx context.Context, params gatewayplugin.GetTopicParams) (gatewayplugin.GetTopicResult, error) {
	defer progress.At(ctx, 0, "topics.get")()
	return c.plugin.GetTopic(ctx, params)
}

func (c *pluginClient) GetTopicTurn(ctx context.Context, params gatewayplugin.GetTopicTurnParams) (gatewayplugin.GetTopicTurnResult, error) {
	defer progress.At(ctx, 0, "topics.turn")()
	return c.plugin.GetTopicTurn(ctx, params)
}

func (c *pluginClient) ListTopics(ctx context.Context, params gatewayplugin.ListTopicsParams) (gatewayplugin.ListTopicsResult, error) {
	defer progress.At(ctx, 0, "topics.list")()
	return c.plugin.ListTopics(ctx, params)
}

func (c *pluginClient) SetTopicTools(ctx context.Context, params gatewayplugin.SetTopicToolsParams) (gatewayplugin.SetTopicToolsResult, error) {
	defer progress.At(ctx, 0, "topics.tools")()
	return c.plugin.SetTopicTools(ctx, params)
}

func (c *pluginClient) CloseTopic(ctx context.Context, params gatewayplugin.CloseTopicParams) (gatewayplugin.CloseTopicResult, error) {
	defer progress.At(ctx, 0, "topics.close")()
	return c.plugin.CloseTopic(ctx, params)
}

func (c *pluginClient) ControlTopic(ctx context.Context, params gatewayplugin.ControlTopicParams) (gatewayplugin.ControlTopicResult, error) {
	defer progress.At(ctx, 0, "topics.control")()
	return c.plugin.ControlTopic(ctx, params)
}

func (c *pluginClient) ResetTopicSession(ctx context.Context, params gatewayplugin.ResetTopicSessionParams) (gatewayplugin.ResetTopicSessionResult, error) {
	defer progress.At(ctx, 0, "topics.reset")()
	return c.plugin.ResetTopicSession(ctx, params)
}

// GoesOn says whether something is still to come in a topic after the turn that ended: another turn has begun, or a
// message waits for its turn.
func GoesOn(got gatewayplugin.GetTopicResult, endedTurnID string) bool {
	if len(got.PendingInbound) > 0 {
		return true
	}
	return got.LatestTurn != nil && got.LatestTurn.TurnID != endedTurnID && got.LatestTurn.Status == gatewayplugin.TopicTurnStatusRunning
}

// EndedTurn reads the turn a topic.turn.ended event is about; the gateway sends the turn itself.
func EndedTurn(ev gatewayplugin.PluginEvent) (gatewayplugin.TopicTurnRecord, bool) {
	var turn gatewayplugin.TopicTurnRecord
	if ev.Type != gatewayplugin.EventTopicTurnEnded || json.Unmarshal(ev.Data, &turn) != nil {
		return turn, false
	}
	turn.TopicID = strings.TrimSpace(turn.TopicID)
	if turn.TopicID == "" {
		turn.TopicID = strings.TrimSpace(ev.Object)
	}
	return turn, turn.TopicID != ""
}

// ControlOf is who may act in a topic now. "Pause all" is kept beside a topic's own state; to whoever works in the topic
// it is a pause like any other.
func ControlOf(t gatewayplugin.TopicSummary) gatewayplugin.TopicControlStatus {
	return controlOf(t.ControlStatus, t.PausedAll)
}

func controlOf(status gatewayplugin.TopicControlStatus, pausedAll bool) gatewayplugin.TopicControlStatus {
	if status == "" {
		status = gatewayplugin.TopicControlStatusActive
	}
	if pausedAll && status == gatewayplugin.TopicControlStatusActive {
		return gatewayplugin.TopicControlStatusPaused
	}
	return status
}

// Idle says that a message sent into the topic now begins a turn of its own: nobody holds the topic, and no turn, not even
// one that was stopped and is still winding down, is going.
func Idle(got gatewayplugin.GetTopicResult) bool {
	return ControlOf(got.Topic) == gatewayplugin.TopicControlStatusActive && !got.Topic.Busy && got.Topic.PendingPermission == nil &&
		(got.LatestTurn == nil || got.LatestTurn.Status != gatewayplugin.TopicTurnStatusRunning)
}

// ControlChange is what a topic.control.changed event says.
type ControlChange struct {
	TopicID string
	Status  gatewayplugin.TopicControlStatus // as ControlOf has it
	Actor   string
	Reason  string
}

// ByPlugin says that this plugin asked for the change itself, and has dealt with what follows from it.
func (c ControlChange) ByPlugin() bool {
	return c.Actor == string(gatewayplugin.TopicControlActorPlugin)
}

// ChangedControl reads a topic.control.changed event.
func ChangedControl(ev gatewayplugin.PluginEvent) (ControlChange, error) {
	var data struct {
		TopicID       string                           `json:"topicId"`
		Actor         string                           `json:"actor"`
		ControlStatus gatewayplugin.TopicControlStatus `json:"controlStatus"`
		PausedAll     bool                             `json:"pausedAll"`
		Reason        string                           `json:"reason"`
	}
	if err := json.Unmarshal(ev.Data, &data); err != nil {
		return ControlChange{}, fmt.Errorf("decode %s: %w", ev.Type, err)
	}
	if data.TopicID = strings.TrimSpace(data.TopicID); data.TopicID == "" {
		data.TopicID = strings.TrimSpace(ev.Object)
	}
	return ControlChange{TopicID: data.TopicID, Status: controlOf(data.ControlStatus, data.PausedAll), Actor: data.Actor, Reason: data.Reason}, nil
}

type counting struct {
	Client
	ended func(ctx context.Context, turn gatewayplugin.TopicTurnRecord)
}

// Counting has every ended turn that is looked up told to ended, with what it used: the end of one that ended while the
// plugin or the gateway was away is not told in any other way. The same turn may be told more than once.
func Counting(c Client, ended func(ctx context.Context, turn gatewayplugin.TopicTurnRecord)) Client {
	return counting{Client: c, ended: ended}
}

func (c counting) tell(ctx context.Context, topicID string, turn *gatewayplugin.TopicTurnRecord) {
	if turn == nil || turn.Usage == nil || turn.Status == gatewayplugin.TopicTurnStatusRunning {
		return
	}
	t := *turn
	t.TopicID = topicID
	c.ended(ctx, t)
}

func (c counting) GetTopic(ctx context.Context, params gatewayplugin.GetTopicParams) (gatewayplugin.GetTopicResult, error) {
	res, err := c.Client.GetTopic(ctx, params)
	if err == nil {
		c.tell(ctx, params.TopicID, res.LatestTurn)
	}
	return res, err
}

func (c counting) GetTopicTurn(ctx context.Context, params gatewayplugin.GetTopicTurnParams) (gatewayplugin.GetTopicTurnResult, error) {
	res, err := c.Client.GetTopicTurn(ctx, params)
	if err == nil {
		c.tell(ctx, params.TopicID, res.Turn)
	}
	return res, err
}

type closer interface {
	GetTopic(ctx context.Context, params gatewayplugin.GetTopicParams) (gatewayplugin.GetTopicResult, error)
	CloseTopic(ctx context.Context, params gatewayplugin.CloseTopicParams) (gatewayplugin.CloseTopicResult, error)
}

// CloseEnded ends the agent's process of a session that is done. What was said there stays, and a message, a rework or
// the person's, starts it again where it was. One in which another turn has begun, or a person has taken over, is left
// alone; over is false then, and when the gateway did not answer.
func CloseEnded(ctx context.Context, topics closer, topicID, endedTurnID, operation string) (over bool) {
	if strings.TrimSpace(topicID) == "" {
		return true
	}
	got, err := topics.GetTopic(ctx, gatewayplugin.GetTopicParams{TopicID: topicID})
	if IsNoSuchTopic(err) {
		return true
	}
	if err != nil || GoesOn(got, endedTurnID) || got.Topic.ControlStatus == gatewayplugin.TopicControlStatusTakenOver {
		return false
	}
	if endedTurnID == "" && got.LatestTurn != nil {
		endedTurnID = got.LatestTurn.TurnID
	}
	_, err = topics.CloseTopic(ctx, gatewayplugin.CloseTopicParams{OperationID: operation + ":" + endedTurnID, TopicID: topicID})
	return err == nil
}
