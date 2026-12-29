package topicsclient

import (
	"context"
	"encoding/json"
	"errors"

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
