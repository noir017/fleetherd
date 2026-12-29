package topicsclient

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
)

// closing is a gateway whose topic is being closed while the first messages arrive.
type closing struct {
	Client
	times int
	said  map[string]error
	log   []string
	tools []string
}

func (g *closing) GetTopic(context.Context, gatewayplugin.GetTopicParams) (gatewayplugin.GetTopicResult, error) {
	return gatewayplugin.GetTopicResult{Topic: gatewayplugin.TopicSummary{Key: "k"}}, nil
}

func (g *closing) SetTopicTools(_ context.Context, p gatewayplugin.SetTopicToolsParams) (gatewayplugin.SetTopicToolsResult, error) {
	g.tools = p.Tools
	return gatewayplugin.SetTopicToolsResult{}, nil
}

func (g *closing) SendTopicMessage(_ context.Context, p gatewayplugin.SendTopicMessageParams) (gatewayplugin.SendTopicMessageResult, error) {
	err, again := g.said[p.OperationID]
	if !again && g.times > 0 {
		g.times--
		g.tools = nil
		err = gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, "closed", json.RawMessage(`{"reason":"topic_closed"}`))
	}
	g.said[p.OperationID] = err
	g.log = append(g.log, fmt.Sprintf("%s %v", p.OperationID, g.tools))
	return gatewayplugin.SendTopicMessageResult{TurnID: "turn"}, err
}

func TestAMessageThatMetTheClosingIsSentAgainWithTheTools(t *testing.T) {
	ctx := context.Background()
	gw := &closing{times: 2, said: map[string]error{}}
	c := Resending(gw, func(_ context.Context, key string) []string { return map[string][]string{"k": {"submit"}}[key] })
	send := func() error {
		_, err := c.SendTopicMessage(ctx, gatewayplugin.SendTopicMessageParams{OperationID: "op", TopicID: "t"})
		return err
	}
	if err := send(); err != nil || !slices.Equal(gw.log, []string{"op []", "op:s1 []", "op:s2 [submit]"}) {
		t.Fatalf("%v, %v", gw.log, err)
	}
	// Asked again after a crash it comes to the same end: the agent hears it once.
	gw.log = nil
	if err := send(); err != nil || gw.log[len(gw.log)-1] != "op:s2 [submit]" {
		t.Fatalf("%v, %v", gw.log, err)
	}
	gw.times = 100
	gw.said = map[string]error{}
	if err := send(); Reason(err) != "topic_closed" {
		t.Fatalf("without end: %v", err)
	}
}
