package topicsclient

import (
	"context"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
)

type lookup struct {
	Client
	turn *gatewayplugin.TopicTurnRecord
}

func (l lookup) GetTopic(context.Context, gatewayplugin.GetTopicParams) (gatewayplugin.GetTopicResult, error) {
	return gatewayplugin.GetTopicResult{LatestTurn: l.turn}, nil
}

func (l lookup) GetTopicTurn(context.Context, gatewayplugin.GetTopicTurnParams) (gatewayplugin.GetTopicTurnResult, error) {
	return gatewayplugin.GetTopicTurnResult{Turn: l.turn}, nil
}

// A turn that ended while the plugin was away is only ever seen by looking: what it used is told then.
func TestCountingTellsOfEndedTurnsItLooksUp(t *testing.T) {
	used := &gatewayplugin.TopicTurnUsage{}
	for name, c := range map[string]struct {
		turn *gatewayplugin.TopicTurnRecord
		told int
	}{
		"ended":           {&gatewayplugin.TopicTurnRecord{TurnID: "t", Status: gatewayplugin.TopicTurnStatusDone, Usage: used}, 2},
		"still running":   {&gatewayplugin.TopicTurnRecord{TurnID: "t", Status: gatewayplugin.TopicTurnStatusRunning, Usage: used}, 0},
		"nothing to tell": {&gatewayplugin.TopicTurnRecord{TurnID: "history-1", Status: gatewayplugin.TopicTurnStatusDone}, 0},
		"no turn":         {nil, 0},
	} {
		told := 0
		client := Counting(lookup{turn: c.turn}, func(_ context.Context, turn gatewayplugin.TopicTurnRecord) {
			if told++; turn.TopicID != "topic" || turn.TurnID != "t" {
				t.Errorf("%s: told of %+v", name, turn)
			}
		})
		_, _ = client.GetTopic(context.Background(), gatewayplugin.GetTopicParams{TopicID: "topic"})
		_, _ = client.GetTopicTurn(context.Background(), gatewayplugin.GetTopicTurnParams{TopicID: "topic"})
		if told != c.told {
			t.Errorf("%s: told %d times, want %d", name, told, c.told)
		}
	}
}
