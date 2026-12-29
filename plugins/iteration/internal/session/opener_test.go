package session

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/topicsclient"
)

var closed = gatewayplugin.NewRPCError(gatewayplugin.ErrCodeConnectionClosed, "Connection closed", nil)

// gateway behaves like topics.manage with its operation ledger (src/daemon/plugins/{topics,operations}.ts): one topic per
// key, an answer kept per operation id, and `outcome unknown` for a call that died with the process that ran it.
type gateway struct {
	topicsclient.Client
	topics map[string]string // key -> topic id
	ledger map[string]error  // operation id -> how it ended; nil: well
	opens  []string          // operation ids that got as far as running
	grants []string
	sent   []gatewayplugin.SendTopicMessageParams
	die    string // "before" the call is heard, "during" it, or "after" the topic is there
	down   bool
	refuse error
}

func newGateway() *gateway { return &gateway{topics: map[string]string{}, ledger: map[string]error{}} }

func (g *gateway) OpenWorkSession(_ context.Context, p gatewayplugin.OpenWorkSessionParams) (gatewayplugin.OpenWorkSessionResult, error) {
	die := g.die
	if g.die = ""; die != "" {
		g.down = true
	}
	if die == "before" || die == "" && g.down {
		return gatewayplugin.OpenWorkSessionResult{}, closed
	}
	res := gatewayplugin.OpenWorkSessionResult{Created: true}
	if err, known := g.ledger[p.OperationID]; known {
		res.Topic.TopicID = g.topics[p.Key]
		return res, err
	}
	g.opens = append(g.opens, p.OperationID)
	g.grants = append(g.grants, p.GrantID)
	unknown := gatewayplugin.NewRPCError(gatewayplugin.ErrCodeOutcomeUnknown, "operation outcome is unknown", json.RawMessage(`{"reason":"outcome_unknown"}`))
	if die == "during" {
		g.ledger[p.OperationID] = unknown
		return gatewayplugin.OpenWorkSessionResult{}, closed
	}
	if g.refuse != nil {
		g.ledger[p.OperationID] = g.refuse
		return res, g.refuse
	}
	if _, there := g.topics[p.Key]; there {
		panic("a second session under " + p.Key)
	}
	g.topics[p.Key] = "topic-" + p.Key
	if die == "after" {
		g.ledger[p.OperationID] = unknown
		return gatewayplugin.OpenWorkSessionResult{}, closed
	}
	g.ledger[p.OperationID] = nil
	res.Topic.TopicID, res.Turn = g.topics[p.Key], json.RawMessage(`{"turnId":"turn-1"}`)
	return res, nil
}

func (g *gateway) GetTopic(_ context.Context, p gatewayplugin.GetTopicParams) (gatewayplugin.GetTopicResult, error) {
	if g.down {
		return gatewayplugin.GetTopicResult{}, closed
	}
	id, ok := g.topics[p.Key]
	if !ok {
		return gatewayplugin.GetTopicResult{}, gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, "topic is not owned by this plugin", json.RawMessage(`{"reason":"not_topic_owner"}`))
	}
	return gatewayplugin.GetTopicResult{Topic: gatewayplugin.TopicSummary{TopicID: id}}, nil
}

func (g *gateway) SendTopicMessage(_ context.Context, p gatewayplugin.SendTopicMessageParams) (gatewayplugin.SendTopicMessageResult, error) {
	if g.down {
		return gatewayplugin.SendTopicMessageResult{}, closed
	}
	g.sent = append(g.sent, p)
	return gatewayplugin.SendTopicMessageResult{TurnID: "turn-again"}, nil
}

func setup(t *testing.T) (context.Context, *store.Store, *gateway, *Opener) {
	t.Helper()
	ctx := context.Background()
	st, err := store.Open(ctx, t.TempDir(), store.Options{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if _, err := st.CreateIteration(ctx, domain.Iteration{ID: "it", Title: "it", Status: domain.IterationRunning}, "e", "t"); err != nil {
		t.Fatal(err)
	}
	g := newGateway()
	return ctx, st, g, NewOpener(st, g, nil)
}

var brief = gatewayplugin.OpenWorkSessionParams{OperationID: "op", Key: "k", AgentID: "a", Prompt: "PAINT IT BLUE", GrantID: "g-old", Purpose: "work"}

// Whenever the gateway dies, there is one session in the end, never two and never none.
func TestAnOpeningCutShortIsFinished(t *testing.T) {
	for die, opens := range map[string][]string{"before": {"op"}, "during": {"op", "op:o2"}, "after": {"op"}} {
		t.Run(die, func(t *testing.T) {
			ctx, _, g, o := setup(t)
			g.die = die
			if _, err := o.Open(ctx, "it", brief); !errors.Is(err, ErrUnsure) {
				t.Fatalf("cut off: %v", err)
			}
			// Still down: nothing is concluded from that, however often it is asked.
			for range 3 {
				if _, err := o.Settle(ctx, "k"); !errors.Is(err, ErrUnsure) {
					t.Fatalf("while it is down: %v", err)
				}
			}
			g.down = false
			for range 2 {
				got, err := o.Settle(ctx, "k")
				if err != nil || got.TopicID != "topic-k" {
					t.Fatalf("back: %+v %v", got, err)
				}
			}
			if !slices.Equal(g.opens, opens) {
				t.Fatalf("opened by %v, want %v", g.opens, opens)
			}
		})
	}
}

func TestAnOpeningCutShortTwice(t *testing.T) {
	ctx, _, g, o := setup(t)
	g.die = "during"
	_, _ = o.Open(ctx, "it", brief)
	g.down, g.die = false, ""
	// The second operation dies the same way.
	g.ledger["op:o2"] = g.ledger["op"]
	if _, err := o.Settle(ctx, "k"); !errors.Is(err, ErrUnsure) {
		t.Fatalf("second: %v", err)
	}
	if got, err := o.Settle(ctx, "k"); err != nil || got.TopicID != "topic-k" || !slices.Equal(g.opens, []string{"op", "op:o3"}) {
		t.Fatalf("third: %+v %v %v", got, err, g.opens)
	}
}

func TestARefusalIsNotUnsure(t *testing.T) {
	ctx, _, g, o := setup(t)
	g.refuse = gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "agent not found: a", nil)
	if _, err := o.Open(ctx, "it", brief); err == nil || errors.Is(err, ErrUnsure) {
		t.Fatalf("got %v", err)
	}
	// Killed before the caller wrote that down: the same answer again, not another try.
	if _, err := o.Settle(ctx, "k"); err == nil || !strings.Contains(err.Error(), "agent not found") || len(g.opens) != 1 {
		t.Fatalf("got %v, %v", err, g.opens)
	}
}

// An opening that another call overtook came to nothing, and its operation id is used up. It is asked for anew.
func TestAnOpeningThatWasOvertakenIsAskedForAnew(t *testing.T) {
	for reason, refuse := range map[string]error{
		"closed":     gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, "denied", json.RawMessage(`{"reason":"topic_closed"}`)),
		"withdrawn":  gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, "denied", json.RawMessage(`{"reason":"confirmation_withdrawn"}`)),
		"going down": gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "the gateway is restarting", nil),
	} {
		ctx, _, g, o := setup(t)
		g.refuse = refuse
		if _, err := o.Open(ctx, "it", brief); !errors.Is(err, ErrUnsure) {
			t.Fatalf("%s: %v", reason, err)
		}
		g.refuse = nil
		if got, err := o.Settle(ctx, "k"); err != nil || got.TopicID != "topic-k" || !slices.Equal(g.opens, []string{"op", "op:o2"}) {
			t.Fatalf("%s: %+v %v %v", reason, got, err, g.opens)
		}
	}
}

func TestTheBriefIsSentWholeUnderThePermissionOfNow(t *testing.T) {
	ctx, st, g, o := setup(t)
	if _, err := o.Open(ctx, "it", brief); err != nil {
		t.Fatal(err)
	}
	if _, err := st.SaveDispatchConfig(ctx, store.DispatchConfig{IterationID: "it", GrantID: "g-new", ScopeID: "it"}); err != nil {
		t.Fatal(err)
	}
	turn, err := o.Redeliver(ctx, "k", "topic-k", "Cut off.")
	if err != nil || turn != "turn-again" {
		t.Fatalf("%q %v", turn, err)
	}
	if got := g.sent[0]; !strings.HasPrefix(got.Text, "Cut off.") || !strings.HasSuffix(got.Text, "PAINT IT BLUE") || got.GrantID != "g-new" || got.AgentID != "a" {
		t.Fatalf("sent %+v", got)
	}

	// Each under an operation id of its own, and not for ever.
	var last error
	for range MaxBriefs {
		_, last = o.Redeliver(ctx, "k", "topic-k", "Cut off.")
	}
	ids := map[string]bool{}
	for _, s := range g.sent {
		ids[s.OperationID] = true
	}
	if !errors.Is(last, ErrTooOften) || len(g.sent) != MaxBriefs || len(ids) != MaxBriefs {
		t.Fatalf("%d sent under %d ids, then %v", len(g.sent), len(ids), last)
	}
}

func TestWithoutPermissionTheGatewayIsNotAsked(t *testing.T) {
	ctx, st, g, _ := setup(t)
	allowed := false
	o := NewOpener(st, g, func(context.Context, string) bool { return allowed })
	if _, err := o.Open(ctx, "it", brief); !errors.Is(err, ErrNotAuthorized) {
		t.Fatal(err)
	}
	if _, err := o.Settle(ctx, "k"); !errors.Is(err, ErrNotAuthorized) {
		t.Fatal(err)
	}
	if len(g.opens) != 0 {
		t.Fatalf("a card would have gone up: %v", g.opens)
	}
	allowed = true
	if got, err := o.Settle(ctx, "k"); err != nil || got.TopicID != "topic-k" {
		t.Fatalf("%+v %v", got, err)
	}
	allowed = false
	if _, err := o.Redeliver(ctx, "k", "topic-k", "x"); !errors.Is(err, ErrNotAuthorized) || len(g.sent) != 0 {
		t.Fatalf("%v %v", err, g.sent)
	}
}

// Taken back and given again between the claim and the opening: under the old permission the gateway would put up a card.
func TestAFirstOpeningIsUnderThePermissionOfNow(t *testing.T) {
	ctx, st, g, o := setup(t)
	if _, err := st.SaveDispatchConfig(ctx, store.DispatchConfig{IterationID: "it", Host: "local", Cwd: "/x", GrantID: "g-new", ScopeID: "it"}); err != nil {
		t.Fatal(err)
	}
	if _, err := o.Open(ctx, "it", brief); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(g.grants, []string{"g-new"}) {
		t.Fatalf("opened under %v", g.grants)
	}
}
