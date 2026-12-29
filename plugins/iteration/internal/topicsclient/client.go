package topicsclient

import (
	"context"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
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
	params.Title = TruncateTitle(params.Title)
	return c.plugin.OpenWorkSession(ctx, params)
}

func (c *pluginClient) SendTopicMessage(ctx context.Context, params gatewayplugin.SendTopicMessageParams) (gatewayplugin.SendTopicMessageResult, error) {
	return c.plugin.SendTopicMessage(ctx, params)
}

func (c *pluginClient) GetTopic(ctx context.Context, params gatewayplugin.GetTopicParams) (gatewayplugin.GetTopicResult, error) {
	return c.plugin.GetTopic(ctx, params)
}

func (c *pluginClient) GetTopicTurn(ctx context.Context, params gatewayplugin.GetTopicTurnParams) (gatewayplugin.GetTopicTurnResult, error) {
	return c.plugin.GetTopicTurn(ctx, params)
}

func (c *pluginClient) ListTopics(ctx context.Context, params gatewayplugin.ListTopicsParams) (gatewayplugin.ListTopicsResult, error) {
	return c.plugin.ListTopics(ctx, params)
}

func (c *pluginClient) SetTopicTools(ctx context.Context, params gatewayplugin.SetTopicToolsParams) (gatewayplugin.SetTopicToolsResult, error) {
	return c.plugin.SetTopicTools(ctx, params)
}

func (c *pluginClient) CloseTopic(ctx context.Context, params gatewayplugin.CloseTopicParams) (gatewayplugin.CloseTopicResult, error) {
	return c.plugin.CloseTopic(ctx, params)
}

func (c *pluginClient) ControlTopic(ctx context.Context, params gatewayplugin.ControlTopicParams) (gatewayplugin.ControlTopicResult, error) {
	return c.plugin.ControlTopic(ctx, params)
}

func (c *pluginClient) ResetTopicSession(ctx context.Context, params gatewayplugin.ResetTopicSessionParams) (gatewayplugin.ResetTopicSessionResult, error) {
	return c.plugin.ResetTopicSession(ctx, params)
}
