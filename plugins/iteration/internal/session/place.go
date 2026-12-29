package session

import (
	"context"
	"fmt"
	"path"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// Misplaced is a session that the gateway has under the right key, but with another agent or in another directory than it
// was opened for. A gateway that is killed while it opens one can leave it so, and the agent then works in its own default
// directory, which as a rule is where the person's files are.
type Misplaced struct {
	IterationID string
	Key         string
	Title       string
	TopicID     string
	Host        string
	Cwd         string // where it was; "" for the agent's default directory
	WantCwd     string
	Since       int64 // it cannot have begun before
}

func inPlace(top gatewayplugin.TopicSummary, p gatewayplugin.OpenWorkSessionParams) bool {
	if top.AgentID != "" && p.AgentID != "" && top.AgentID != p.AgentID {
		return false
	}
	return strings.TrimSpace(p.Cwd) == "" || top.Cwd != "" && path.Clean(top.Cwd) == path.Clean(p.Cwd)
}

// OnMisplaced has fn told of every session that was in the wrong place, once nobody works there any more.
func (o *Opener) OnMisplaced(fn func(context.Context, Misplaced)) { o.misplaced = fn }

const movedNote = "The gateway was restarted while this session was being opened. Whatever you did before this message was in the wrong directory and does not count. Below is the whole job; the directory you are in now is the right one."

// putRight stops a session that is in the wrong place, moves it to the right one, and gives it its tools and its brief there. Cut off in
// between it is done again; nothing goes on in the wrong place meanwhile.
func (o *Opener) putRight(ctx context.Context, rec store.SessionOpening, p gatewayplugin.OpenWorkSessionParams, top gatewayplugin.TopicSummary) (Opened, error) {
	n, err := o.store.CountSessionOpen(ctx, rec.TopicKey) // each time it is tried it has operation ids of its own
	if err != nil {
		return Opened{}, err
	}
	op := fmt.Sprintf("%s:place%d", p.OperationID, n)
	if _, err := o.topics.CloseTopic(ctx, gatewayplugin.CloseTopicParams{OperationID: op + ":close", TopicID: top.TopicID}); err != nil {
		return Opened{}, fmt.Errorf("%w: stop the session in %q: %v", ErrUnsure, top.Cwd, err)
	}
	if o.misplaced != nil {
		o.misplaced(ctx, Misplaced{
			IterationID: rec.IterationID, Key: rec.TopicKey, Title: p.Title, TopicID: top.TopicID, Host: p.Host, Cwd: top.Cwd, WantCwd: p.Cwd, Since: rec.CreatedAt,
		})
	}
	if !o.allowed(ctx, rec.IterationID) {
		return Opened{}, ErrNotAuthorized
	}
	if _, err := o.topics.ResetTopicSession(ctx, gatewayplugin.ResetTopicSessionParams{
		OperationID: op, TopicID: top.TopicID, AgentID: p.AgentID, Cwd: p.Cwd, Model: p.Model, Effort: p.Effort, Reason: "it was opened in the wrong place",
	}); err != nil {
		return Opened{}, fmt.Errorf("%w: move the session to %q: %v", ErrUnsure, p.Cwd, err)
	}
	turnID, err := o.Redeliver(ctx, rec.TopicKey, top.TopicID, movedNote)
	return Opened{TopicID: top.TopicID, TurnID: turnID}, err
}

// mend has a topic that the gateway cannot work in opened again under its key: it is the same topic afterwards, whole, and
// begins with its brief. Only an older gateway left one without a directory, and had the agent work in its own.
func (o *Opener) mend(ctx context.Context, rec store.SessionOpening, p gatewayplugin.OpenWorkSessionParams, top gatewayplugin.TopicSummary) (Opened, error) {
	if top.Broken == gatewayplugin.TopicBrokenNoDirectory && o.misplaced != nil {
		o.misplaced(ctx, Misplaced{IterationID: rec.IterationID, Key: rec.TopicKey, Title: p.Title, TopicID: top.TopicID, Host: p.Host, WantCwd: p.Cwd, Since: rec.CreatedAt})
	}
	if !o.allowed(ctx, rec.IterationID) {
		return Opened{}, ErrNotAuthorized
	}
	n, err := o.store.CountSessionOpen(ctx, rec.TopicKey) // under the operation id it was opened with, the answer of then would come again
	if err != nil {
		return Opened{}, err
	}
	p.OperationID = fmt.Sprintf("%s:o%d", p.OperationID, n)
	out, err := o.call(ctx, p)
	if err != nil {
		return out, err
	}
	return out, o.store.PaySessionBrief(ctx, rec.TopicKey)
}
