package topicsclient

import (
	"context"
	"fmt"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
)

// Reason of a message that came while the topic was being closed: not a word of it was delivered.
const reasonTopicClosed = "topic_closed"

const maxResends = 3

type resending struct {
	Client
	tools func(ctx context.Context, topicKey string) []string
}

// Resending sends a message again that met the closing of its topic. The gateway gives the same answer to the same
// operation id for good, and a topic that was closed has lost its tools. tools returns those a session was opened with.
func Resending(c Client, tools func(ctx context.Context, topicKey string) []string) Client {
	if c == nil {
		return nil
	}
	return resending{c, tools}
}

func (r resending) SendTopicMessage(ctx context.Context, p gatewayplugin.SendTopicMessageParams) (gatewayplugin.SendTopicMessageResult, error) {
	first := p.OperationID
	res, err := r.Client.SendTopicMessage(ctx, p)
	for i := 1; i <= maxResends && Reason(err) == reasonTopicClosed && ctx.Err() == nil; i++ {
		p.OperationID = fmt.Sprintf("%s:s%d", first, i)
		got, gErr := r.Client.GetTopic(ctx, gatewayplugin.GetTopicParams{TopicID: p.TopicID})
		if gErr != nil {
			return res, gErr
		}
		if tools := r.tools(ctx, got.Topic.Key); len(tools) > 0 {
			if _, tErr := r.Client.SetTopicTools(ctx, gatewayplugin.SetTopicToolsParams{
				OperationID: p.OperationID + ":tools", TopicID: p.TopicID, Tools: tools,
			}); tErr != nil {
				return res, tErr
			}
		}
		res, err = r.Client.SendTopicMessage(ctx, p)
	}
	return res, err
}
