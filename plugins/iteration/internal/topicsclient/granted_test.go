package topicsclient

import (
	"context"
	"errors"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
)

type reached struct {
	Client
	calls int
}

func (r *reached) OpenWorkSession(context.Context, gatewayplugin.OpenWorkSessionParams) (gatewayplugin.OpenWorkSessionResult, error) {
	r.calls++
	return gatewayplugin.OpenWorkSessionResult{}, nil
}

func (r *reached) SendTopicMessage(context.Context, gatewayplugin.SendTopicMessageParams) (gatewayplugin.SendTopicMessageResult, error) {
	r.calls++
	return gatewayplugin.SendTopicMessageResult{}, nil
}

func (r *reached) GetTopic(_ context.Context, p gatewayplugin.GetTopicParams) (gatewayplugin.GetTopicResult, error) {
	role := gatewayplugin.ManagedTopicRoleWork
	if p.TopicID == "main" {
		role = gatewayplugin.ManagedTopicRolePrimary
	}
	return gatewayplugin.GetTopicResult{Topic: gatewayplugin.TopicSummary{AgentID: "gone", Role: role}}, nil
}

// The gateway would ask the person with a card, and keep whoever called waiting for the answer.
func TestAnAgentTheGrantDoesNotHaveIsNotEvenTried(t *testing.T) {
	ctx := context.Background()
	gw := &reached{}
	c := Granted(gw, func(_ context.Context, grant, agent string) bool { return grant == "g" && agent == "gone" })
	open := func(grant, agent string) error {
		_, err := c.OpenWorkSession(ctx, gatewayplugin.OpenWorkSessionParams{GrantID: grant, AgentID: agent})
		return err
	}
	send := func(grant, agent string) error {
		_, err := c.SendTopicMessage(ctx, gatewayplugin.SendTopicMessageParams{TopicID: "t", GrantID: grant, AgentID: agent})
		return err
	}
	for name, err := range map[string]error{"open": open("g", "gone"), "send": send("g", "gone"), "send to whoever is there": send("g", "")} {
		if !errors.Is(err, ErrAgentRemoved) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if gw.calls != 0 {
		t.Fatalf("the gateway was called %d times", gw.calls)
	}
	_, main := c.SendTopicMessage(ctx, gatewayplugin.SendTopicMessageParams{TopicID: "main", GrantID: "g", AgentID: "gone"})
	for name, err := range map[string]error{"the main agent's own topic": main, "allowed": open("g", "here"), "never allowed, for the gateway to ask about": open("g", "stranger"), "no grant": send("", "gone")} {
		if err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
}
