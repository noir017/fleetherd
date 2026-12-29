package topicsclient

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
)

// Reason returns data.reason of a gateway error, the word that says what went wrong, or "".
func Reason(err error) string {
	var rpc *gatewayplugin.RPCError
	if !errors.As(err, &rpc) || rpc == nil || len(rpc.Data) == 0 {
		return ""
	}
	var data struct {
		Reason string `json:"reason"`
	}
	_ = json.Unmarshal(rpc.Data, &data)
	return data.Reason
}

// IsPausedAll reports whether the gateway refused because a person has paused everything this plugin does.
func IsPausedAll(err error) bool {
	var rpc *gatewayplugin.RPCError
	if !errors.As(err, &rpc) || rpc == nil || len(rpc.Data) == 0 {
		return false
	}
	var data struct {
		Reason        string                           `json:"reason"`
		PausedAll     bool                             `json:"pausedAll"`
		ControlStatus gatewayplugin.TopicControlStatus `json:"controlStatus"`
	}
	_ = json.Unmarshal(rpc.Data, &data)
	return data.Reason == "control_blocked" && data.PausedAll && data.ControlStatus != gatewayplugin.TopicControlStatusTerminated
}

// IsNoSuchTopic reports whether the gateway said that the topic is not there (or not ours, which it tells the same way).
// A gateway that did not answer has not said so.
func IsNoSuchTopic(err error) bool { return Reason(err) == "not_topic_owner" }

// gatewayRestarting is what a gateway on its way down answers (src/daemon/conversation.ts, plugins/topics.ts).
const gatewayRestarting = "the gateway is restarting"

// NotDelivered reports whether a message, or an opening, came to nothing through no fault of its own: its topic was closed
// just then, or the gateway was on its way down. Sent again it arrives, but under an operation id of its own: under the old
// one the gateway repeats this answer for days.
func NotDelivered(err error) bool {
	return err != nil && (Reason(err) == "topic_closed" || strings.Contains(err.Error(), gatewayRestarting))
}

// IsBroken reports whether the gateway has the topic, but not who is to work in it or where. Opened again under its key it
// is whole (session.Opener.Settle).
func IsBroken(err error) bool { return Reason(err) == "topic_broken" }

// closedBeforeDone is CLOSED_BEFORE_DONE of src/daemon/agent.ts.
const closedBeforeDone = "the topic was closed before this message was answered"

// CutOff reports whether a turn failed because the gateway was restarted or its topic closed under it. Neither says
// anything about the agent or the job, which is told again.
func CutOff(turn gatewayplugin.TopicTurnRecord) bool {
	return strings.TrimSpace(turn.FailureReason) == "restart" || strings.Contains(turn.Error, closedBeforeDone)
}

// IsUnsure reports whether a call may or may not have had its effect: it was cut off, not refused.
func IsUnsure(err error) bool {
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var rpc *gatewayplugin.RPCError
	if !errors.As(err, &rpc) || rpc == nil {
		return false
	}
	switch rpc.Code {
	case gatewayplugin.ErrCodeConnectionClosed, gatewayplugin.ErrCodeRequestTimeout, gatewayplugin.ErrCodeRequestCancelled,
		gatewayplugin.ErrCodeOutcomeUnknown, gatewayplugin.ErrCodeNotInitialized:
		return true
	}
	return false
}
