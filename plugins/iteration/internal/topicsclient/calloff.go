package topicsclient

import (
	"context"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
)

type caller interface {
	GetTopic(ctx context.Context, params gatewayplugin.GetTopicParams) (gatewayplugin.GetTopicResult, error)
	ControlTopic(ctx context.Context, params gatewayplugin.ControlTopicParams) (gatewayplugin.ControlTopicResult, error)
}

// CallOff stops an agent whose work is no longer wanted, for good. A person who has taken the session over keeps it.
func CallOff(ctx context.Context, topics caller, topicID, operation, reason string) error {
	if topicID == "" || topics == nil {
		return nil
	}
	got, err := topics.GetTopic(ctx, gatewayplugin.GetTopicParams{TopicID: topicID})
	if IsNoSuchTopic(err) {
		return nil
	}
	if err != nil {
		return err
	}
	if !got.Topic.Busy || got.Topic.ControlStatus == gatewayplugin.TopicControlStatusTakenOver || got.Topic.ControlStatus == gatewayplugin.TopicControlStatusTerminated {
		return nil
	}
	_, err = topics.ControlTopic(ctx, gatewayplugin.ControlTopicParams{
		OperationID: operation, TopicID: topicID, Action: gatewayplugin.TopicControlActionTerminate, Reason: reason,
	})
	return err
}
