package topicsclient

import (
	"context"
	"errors"
	"fmt"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
)

// ErrAgentRemoved says that the person no longer lets the iteration use this agent. Recovery knows it by its text.
var ErrAgentRemoved = errors.New("agent_not_granted")

type granted struct {
	Client
	removed func(ctx context.Context, grantID, agentID string) bool
}

// Granted refuses what goes to an agent the person has taken off: the gateway would put a card into the topic, and
// answer once they have found it there. An agent that never was allowed is asked about, as ever. removed tells whether
// the grants before this one had the agent and this one does not.
func Granted(c Client, removed func(ctx context.Context, grantID, agentID string) bool) Client {
	if c == nil {
		return nil
	}
	return granted{c, removed}
}

func (g granted) check(ctx context.Context, grantID, agentID string) error {
	if strings.TrimSpace(grantID) == "" || agentID == "" {
		return nil
	}
	if g.removed(ctx, grantID, agentID) {
		return fmt.Errorf("%w: %s is no longer among the agents this iteration may use", ErrAgentRemoved, agentID)
	}
	return nil
}

func (g granted) OpenWorkSession(ctx context.Context, p gatewayplugin.OpenWorkSessionParams) (gatewayplugin.OpenWorkSessionResult, error) {
	if err := g.check(ctx, p.GrantID, p.AgentID); err != nil {
		return gatewayplugin.OpenWorkSessionResult{}, err
	}
	return g.Client.OpenWorkSession(ctx, p)
}

func (g granted) SendTopicMessage(ctx context.Context, p gatewayplugin.SendTopicMessageParams) (gatewayplugin.SendTopicMessageResult, error) {
	if err := g.checkSend(ctx, p); err != nil {
		return gatewayplugin.SendTopicMessageResult{}, err
	}
	return g.Client.SendTopicMessage(ctx, p)
}

func (g granted) checkSend(ctx context.Context, p gatewayplugin.SendTopicMessageParams) error {
	if p.GrantID == "" || p.AgentID != "" && g.check(ctx, p.GrantID, p.AgentID) == nil {
		return nil
	}
	got, err := g.Client.GetTopic(ctx, gatewayplugin.GetTopicParams{TopicID: p.TopicID})
	if err != nil || got.Topic.Role == gatewayplugin.ManagedTopicRolePrimary {
		return nil // the main agent's own topic needs no grant
	}
	if p.AgentID == "" {
		p.AgentID = got.Topic.AgentID
	}
	return g.check(ctx, p.GrantID, p.AgentID)
}
