// Package session opens the gateway sessions of workers, reviewers and the manager agent in a way that a crash at any
// moment leaves something that can be finished: a session that never came to be is opened again, one that is there is
// taken up, and one that did not get its brief, or was cut off in the middle, gets the whole brief again.
package session

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/topicsclient"
)

var (
	// ErrUnsure means the call was cut off and what it did is not known. Nothing may be recorded as failed; Settle asks again.
	ErrUnsure = errors.New("session: the gateway did not say whether this happened")
	// ErrNotAuthorized means the person's permission for the iteration is gone. Nothing was asked of the gateway, which
	// would have put up a card.
	ErrNotAuthorized = errors.New("session: the iteration has no permission to work at the moment")
	// ErrTooOften means that a session was cut off again and again after getting its brief.
	ErrTooOften = errors.New("session: cut off too many times")
)

// MaxBriefs bounds how often one session gets its brief again: a turn that brings the gateway down does it every time.
const MaxBriefs = 8

// Opener opens sessions and sends briefs. Whoever calls it holds the lock of the job the session is for.
type Opener struct {
	store      *store.Store
	topics     topicsclient.Client
	authorized func(ctx context.Context, iterationID string) bool
	misplaced  func(context.Context, Misplaced)
}

// NewOpener returns an Opener. authorized may be nil when nothing has to be asked.
func NewOpener(st *store.Store, topics topicsclient.Client, authorized func(ctx context.Context, iterationID string) bool) *Opener {
	return &Opener{store: st, topics: topics, authorized: authorized}
}

// Opened is a session the gateway has.
type Opened struct {
	TopicID string
	TurnID  string // of the brief, when the gateway told
	Created bool
}

// Open records params and asks the gateway for the session. On ErrUnsure the caller leaves its record as `opening`.
// Asked for a key again, it finishes the first opening.
func (o *Opener) Open(ctx context.Context, iterationID string, p gatewayplugin.OpenWorkSessionParams) (Opened, error) {
	open, err := o.Prepare(ctx, iterationID, p)
	if err != nil {
		return Opened{}, err
	}
	return open(ctx)
}

// Prepare is the first half of Open, and open the other. Whoever puts the session on record itself does so between them:
// killed after that, it would have a session that nobody knows how to open.
func (o *Opener) Prepare(ctx context.Context, iterationID string, p gatewayplugin.OpenWorkSessionParams) (open func(context.Context) (Opened, error), err error) {
	raw, err := json.Marshal(p)
	if err != nil {
		return nil, err
	}
	first, err := o.store.SaveSessionOpening(ctx, store.SessionOpening{TopicKey: p.Key, IterationID: iterationID, ParamsJSON: string(raw)})
	if err != nil {
		return nil, err
	}
	return func(ctx context.Context) (Opened, error) {
		if !first {
			return o.Settle(ctx, p.Key)
		}
		if !o.allowed(ctx, iterationID) {
			return Opened{}, ErrNotAuthorized
		}
		// The permission p was made under may have been taken back, and given anew, since. Under one that is gone the
		// gateway asks the person, and says nothing until they answer.
		_, p, err := o.load(ctx, p.Key)
		if err != nil {
			return Opened{}, err
		}
		return o.call(ctx, p)
	}, nil
}

// openingTakes is longer than an opening that is being waited for: past it the gateway did not answer in time, and
// nobody but the sweep comes back to it.
const openingTakes = 45 * time.Second

// Stuck reports whether a session on record since then without a topic is to be settled by the sweep.
func Stuck(createdAt, nowMs int64) bool { return nowMs-createdAt >= openingTakes.Milliseconds() }

// Settle finishes an opening that was cut short: it takes up the session when the gateway has it, and has it in the right
// place, else opens it.
func (o *Opener) Settle(ctx context.Context, key string) (Opened, error) {
	got, err := o.topics.GetTopic(ctx, gatewayplugin.GetTopicParams{Key: key})
	if err == nil {
		rec, p, err := o.load(ctx, key)
		if err != nil && !errors.Is(err, domain.ErrNotFound) {
			return Opened{}, err
		}
		if err == nil && got.Topic.Broken != "" {
			return o.mend(ctx, rec, p, got.Topic)
		}
		if err == nil && !inPlace(got.Topic, p) { // without a record, from an older version, nothing is known against it
			return o.putRight(ctx, rec, p, got.Topic)
		}
		out := Opened{TopicID: got.Topic.TopicID}
		if got.LatestTurn != nil {
			out.TurnID = got.LatestTurn.TurnID
		}
		return out, nil
	}
	if !topicsclient.IsNoSuchTopic(err) {
		return Opened{}, fmt.Errorf("%w: %v", ErrUnsure, err)
	}
	rec, p, err := o.load(ctx, key)
	if err != nil {
		return Opened{}, err
	}
	if !o.allowed(ctx, rec.IterationID) {
		return Opened{}, ErrNotAuthorized
	}
	if rec.Opens > 1 {
		p.OperationID = fmt.Sprintf("%s:o%d", p.OperationID, rec.Opens)
	}
	// A gateway that never went away may still be at it: the same operation id joins that call.
	out, err := o.call(ctx, p)
	if err == nil || !spent(err) {
		return out, err
	}
	n, err := o.store.CountSessionOpen(ctx, key)
	if err != nil {
		return Opened{}, err
	}
	_, fresh, err := o.load(ctx, key)
	if err != nil {
		return Opened{}, err
	}
	fresh.OperationID = fmt.Sprintf("%s:o%d", fresh.OperationID, n)
	return o.call(ctx, fresh)
}

// Redeliver sends the session under key its whole brief again, after a line saying why. The brief stands on its own, so
// it does not matter how much of it the agent still knows.
func (o *Opener) Redeliver(ctx context.Context, key, topicID, why string) (turnID string, err error) {
	return o.RedeliverWithin(ctx, key, topicID, why, MaxBriefs)
}

// RedeliverWithin is Redeliver with a limit of the caller's; 0 is for one that keeps count itself.
func (o *Opener) RedeliverWithin(ctx context.Context, key, topicID, why string, limit int) (turnID string, err error) {
	rec, p, err := o.load(ctx, key)
	if err != nil {
		return "", err
	}
	if !o.allowed(ctx, rec.IterationID) {
		return "", ErrNotAuthorized
	}
	for again := false; ; again = true {
		n, err := o.store.CountSessionBrief(ctx, key)
		if err != nil {
			return "", err
		}
		if limit > 0 && !rec.Owed && n-rec.Excused > limit {
			return "", ErrTooOften
		}
		if len(p.Tools) > 0 { // a closing in between has taken them away
			if _, err := o.topics.SetTopicTools(ctx, gatewayplugin.SetTopicToolsParams{
				OperationID: fmt.Sprintf("%s:b%d:tools", p.OperationID, n), TopicID: topicID, Tools: p.Tools,
			}); err != nil {
				return "", fmt.Errorf("%w: give the session its tools: %v", ErrUnsure, err)
			}
		}
		sent, err := o.topics.SendTopicMessage(ctx, gatewayplugin.SendTopicMessageParams{
			OperationID: fmt.Sprintf("%s:b%d", p.OperationID, n),
			TopicID:     topicID,
			Text:        strings.TrimSpace(why) + "\n\n" + p.Prompt,
			AgentID:     p.AgentID,
			Model:       p.Model,
			Effort:      p.Effort,
			GrantID:     p.GrantID,
			ScopeID:     p.ScopeID,
			Purpose:     p.Purpose,
		})
		switch {
		case err == nil:
			return sent.TurnID, o.store.PaySessionBrief(ctx, key)
		case topicsclient.IsBroken(err):
			out, err := o.mend(ctx, rec, p, gatewayplugin.TopicSummary{TopicID: topicID})
			return out.TurnID, err
		case topicsclient.NotDelivered(err) && !again:
			continue
		case topicsclient.IsUnsure(err), overtaken(err), ctx.Err() != nil:
			return "", fmt.Errorf("%w: %v", ErrUnsure, err)
		}
		return "", err
	}
}

// Brief returns the brief recorded under key, or "".
func (o *Opener) Brief(ctx context.Context, key string) string {
	_, p, err := o.load(ctx, key)
	if err != nil {
		return ""
	}
	return p.Prompt
}

// Briefs returns how often the brief recorded under key was sent again after something had gone wrong.
func (o *Opener) Briefs(ctx context.Context, key string) int {
	rec, err := o.store.GetSessionOpening(ctx, key)
	if err != nil {
		return 0
	}
	return rec.Briefs - rec.Excused
}

// Allowed reports whether the iteration has the person's permission to work.
func (o *Opener) Allowed(ctx context.Context, iterationID string) bool {
	return o.allowed(ctx, iterationID)
}

// load returns the opening under key with the permission the iteration has now, which may not be the one it was made under.
func (o *Opener) load(ctx context.Context, key string) (store.SessionOpening, gatewayplugin.OpenWorkSessionParams, error) {
	var p gatewayplugin.OpenWorkSessionParams
	rec, err := o.store.GetSessionOpening(ctx, key)
	if err != nil {
		return rec, p, err
	}
	if err := json.Unmarshal([]byte(rec.ParamsJSON), &p); err != nil {
		return rec, p, fmt.Errorf("%w: session opening %q: %v", domain.ErrInvalidInput, key, err)
	}
	if grant := o.store.ResolveIterationGrant(ctx, rec.IterationID, "", p.ScopeID, p.Purpose); grant.GrantID != "" {
		p.GrantID, p.ScopeID = grant.GrantID, grant.ScopeID
	}
	return rec, p, nil
}

func (o *Opener) call(ctx context.Context, p gatewayplugin.OpenWorkSessionParams) (Opened, error) {
	res, err := o.topics.OpenWorkSession(ctx, p)
	if err != nil {
		if ctx.Err() != nil || topicsclient.IsUnsure(err) || overtaken(err) {
			return Opened{}, fmt.Errorf("%w: %w", ErrUnsure, err)
		}
		return Opened{}, err
	}
	out := Opened{TopicID: res.Topic.TopicID, Created: res.Created}
	var turn struct {
		TurnID string `json:"turnId"`
	}
	if len(res.Turn) > 0 && json.Unmarshal(res.Turn, &turn) == nil {
		out.TurnID = strings.TrimSpace(turn.TurnID)
	}
	return out, nil
}

// spent reports whether an operation id can never succeed again: its call died with the gateway that ran it, the params
// are no longer the same, or it was turned down for something that passes, which the gateway answers again whenever it is asked.
func spent(err error) bool {
	var rpc *gatewayplugin.RPCError
	return errors.As(err, &rpc) && (rpc.Code == gatewayplugin.ErrCodeOutcomeUnknown || topicsclient.Reason(err) == "operation_conflict") || overtaken(err)
}

// overtaken reports whether an opening came to nothing because of something else that happened: the topic was closed on
// the way, or opened, or asked about, once more, the gateway went down, or the person pressed "Pause all". Nothing is
// wrong with the session; it opens once that is over.
func overtaken(err error) bool {
	return topicsclient.NotDelivered(err) || topicsclient.IsPausedAll(err) || topicsclient.Reason(err) == "confirmation_withdrawn"
}

func (o *Opener) allowed(ctx context.Context, iterationID string) bool {
	return o.authorized == nil || o.authorized(ctx, iterationID)
}
