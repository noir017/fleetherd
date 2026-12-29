package topicsclient

import (
	"context"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
)

type reader interface {
	GetTopic(ctx context.Context, params gatewayplugin.GetTopicParams) (gatewayplugin.GetTopicResult, error)
}

// Ended returns the turn a topic has come to rest at. News of a turn that ended, or of a topic that was closed, may be
// late or told twice, and the session may have been given something else to do since: what counts is what the gateway
// shows now. ok is false while something goes on or waits there, while somebody has the topic paused or taken over, which
// is what ended the turn then, and when the gateway, restarted, does not know the turn; the next reconcile sees to it.
// ended is the turn the news is of, "" when it names none.
func Ended(ctx context.Context, topics reader, topicID, ended string) (turn gatewayplugin.TopicTurnRecord, ok bool, err error) {
	got, err := topics.GetTopic(ctx, gatewayplugin.GetTopicParams{TopicID: topicID})
	if IsNoSuchTopic(err) {
		return turn, false, nil
	}
	if err != nil {
		return turn, false, err
	}
	last := got.LatestTurn
	if last == nil || last.Status == gatewayplugin.TopicTurnStatusRunning || strings.HasPrefix(last.TurnID, "history-") || len(got.PendingInbound) > 0 {
		return turn, false, nil
	}
	if ctrl := ControlOf(got.Topic); ctrl == gatewayplugin.TopicControlStatusPaused || ctrl == gatewayplugin.TopicControlStatusTakenOver {
		return turn, false, nil
	}
	// The gateway tells of the end while the session is still winding down.
	if got.Topic.Busy && last.TurnID != ended {
		return turn, false, nil
	}
	turn = *last
	turn.TopicID = topicID
	return turn, true, nil
}
