package session

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
)

// elsewhere is a gateway that was killed between "the topic is there" and "its directory is set".
type elsewhere struct {
	*gateway
	at     gatewayplugin.TopicSummary
	did    []string
	cutOff string // the call that is cut off, once
}

func (g *elsewhere) GetTopic(context.Context, gatewayplugin.GetTopicParams) (gatewayplugin.GetTopicResult, error) {
	return gatewayplugin.GetTopicResult{Topic: g.at, LatestTurn: &gatewayplugin.TopicTurnRecord{TurnID: "turn-astray"}}, nil
}

func (g *elsewhere) do(what string) error {
	g.did = append(g.did, what)
	if strings.HasPrefix(what, g.cutOff) && g.cutOff != "" {
		g.cutOff = ""
		return closed
	}
	return nil
}

func (g *elsewhere) CloseTopic(_ context.Context, p gatewayplugin.CloseTopicParams) (gatewayplugin.CloseTopicResult, error) {
	return gatewayplugin.CloseTopicResult{Closed: true}, g.do("close")
}

func (g *elsewhere) ResetTopicSession(_ context.Context, p gatewayplugin.ResetTopicSessionParams) (gatewayplugin.ResetTopicSessionResult, error) {
	err := g.do(fmt.Sprintf("move to %s in %s", p.AgentID, p.Cwd))
	if err == nil {
		g.at.AgentID, g.at.Cwd = p.AgentID, p.Cwd
	}
	return gatewayplugin.ResetTopicSessionResult{}, err
}

func (g *elsewhere) SetTopicTools(_ context.Context, p gatewayplugin.SetTopicToolsParams) (gatewayplugin.SetTopicToolsResult, error) {
	return gatewayplugin.SetTopicToolsResult{}, g.do("tools " + strings.Join(p.Tools, " "))
}

func (g *elsewhere) SendTopicMessage(_ context.Context, p gatewayplugin.SendTopicMessageParams) (gatewayplugin.SendTopicMessageResult, error) {
	if !strings.Contains(p.Text, "PAINT IT BLUE") {
		return gatewayplugin.SendTopicMessageResult{}, errors.New("not the whole brief")
	}
	return gatewayplugin.SendTopicMessageResult{TurnID: "turn-right"}, g.do("brief")
}

func TestASessionInTheWrongPlaceIsStoppedAndMoved(t *testing.T) {
	wanted := brief
	wanted.Cwd, wanted.Tools = "/work/.worktrees/T1/", []string{"submit"}
	all := []string{"close", "move to a in /work/.worktrees/T1/", "tools submit", "brief"}
	for name, tc := range map[string]struct {
		at     gatewayplugin.TopicSummary
		cutOff string
		first  []string // done before it was cut off
	}{
		"no directory on record": {at: gatewayplugin.TopicSummary{AgentID: "a"}},
		"another directory":      {at: gatewayplugin.TopicSummary{AgentID: "a", Cwd: "/work"}},
		"another agent":          {at: gatewayplugin.TopicSummary{AgentID: "b", Cwd: "/work/.worktrees/T1"}},
		"cut off at the closing": {at: gatewayplugin.TopicSummary{AgentID: "a"}, cutOff: "close", first: all[:1]},
		"cut off at the move":    {at: gatewayplugin.TopicSummary{AgentID: "a"}, cutOff: "move", first: all[:2]},
	} {
		t.Run(name, func(t *testing.T) {
			ctx, _, plain, o := setup(t)
			plain.die = "after"
			if _, err := o.Open(ctx, "it", wanted); !errors.Is(err, ErrUnsure) {
				t.Fatal(err)
			}
			tc.at.TopicID = "topic-k"
			g := &elsewhere{gateway: plain, at: tc.at, cutOff: tc.cutOff}
			o.topics = g
			var told []Misplaced
			o.OnMisplaced(func(_ context.Context, m Misplaced) { told = append(told, m) })
			if tc.cutOff != "" {
				if _, err := o.Settle(ctx, "k"); !errors.Is(err, ErrUnsure) || !slices.Equal(g.did, tc.first) {
					t.Fatalf("cut off: %v after %q", err, g.did)
				}
				g.did = nil
			}
			got, err := o.Settle(ctx, "k")
			if err != nil || got.TopicID != "topic-k" || got.TurnID != "turn-right" || !slices.Equal(g.did, all) {
				t.Fatalf("%+v %v after %q", got, err, g.did)
			}
			if len(told) == 0 || told[0].Cwd != tc.at.Cwd || told[0].WantCwd != wanted.Cwd || told[0].Since == 0 || told[0].IterationID != "it" {
				t.Fatalf("told %+v", told)
			}
			g.did = nil
			if _, err := o.Settle(ctx, "k"); err != nil || len(g.did) != 0 {
				t.Fatalf("in the right place it is left alone: %v, %q", err, g.did)
			}
		})
	}
}

// A topic without a directory or an agent on record is one nobody works in. Opened again under its key it is whole; under
// the operation id of the first time, the gateway would only repeat its answer of then.
func TestABrokenTopicIsOpenedAgainUnderItsKey(t *testing.T) {
	for _, broken := range []string{gatewayplugin.TopicBrokenNoDirectory, gatewayplugin.TopicBrokenNoAgent} {
		ctx, _, plain, o := setup(t)
		wanted := brief
		wanted.Cwd = "/work/.worktrees/T1"
		if _, err := o.Open(ctx, "it", wanted); err != nil {
			t.Fatal(err)
		}
		delete(plain.topics, "k") // it is there, and as good as not
		o.topics = &elsewhere{gateway: plain, at: gatewayplugin.TopicSummary{TopicID: "topic-k", Broken: broken}}
		told := 0
		o.OnMisplaced(func(context.Context, Misplaced) { told++ })
		got, err := o.Settle(ctx, "k")
		if err != nil || got.TopicID != "topic-k" || !slices.Equal(plain.opens, []string{"op", "op:o2"}) {
			t.Fatalf("%s: %+v %v, opened by %v", broken, got, err, plain.opens)
		}
		if want := map[string]int{gatewayplugin.TopicBrokenNoDirectory: 1}[broken]; told != want {
			t.Fatalf("%s: looked %d times for what was left elsewhere, want %d", broken, told, want)
		}
	}
}

// closing is a gateway that closes the topic while the first messages are on their way.
type closing struct {
	*gateway
	left int
	did  []string
}

func (g *closing) SetTopicTools(_ context.Context, p gatewayplugin.SetTopicToolsParams) (gatewayplugin.SetTopicToolsResult, error) {
	g.did = append(g.did, "tools")
	return gatewayplugin.SetTopicToolsResult{}, nil
}

func (g *closing) SendTopicMessage(_ context.Context, p gatewayplugin.SendTopicMessageParams) (gatewayplugin.SendTopicMessageResult, error) {
	g.did = append(g.did, p.OperationID)
	if g.left--; g.left >= 0 {
		return gatewayplugin.SendTopicMessageResult{}, gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, "the topic was closed", json.RawMessage(`{"reason":"topic_closed"}`))
	}
	return gatewayplugin.SendTopicMessageResult{TurnID: "turn"}, nil
}

func TestABriefThatMeetsAClosingIsSentAgain(t *testing.T) {
	for left, want := range [][]string{
		{"tools", "op:b1"}, {"tools", "op:b1", "tools", "op:b2"}, {"tools", "op:b1", "tools", "op:b2"},
	} {
		ctx, _, plain, o := setup(t)
		wanted := brief
		wanted.Tools = []string{"submit"}
		if _, err := o.Open(ctx, "it", wanted); err != nil {
			t.Fatal(err)
		}
		g := &closing{gateway: plain, left: left}
		o.topics = g
		turn, err := o.Redeliver(ctx, "k", "topic-k", "Again.")
		if left < 2 && (err != nil || turn != "turn") || left == 2 && !errors.Is(err, ErrUnsure) || !slices.Equal(g.did, want) {
			t.Fatalf("closed %d times: %q, %v after %v", left, turn, err, g.did)
		}
	}
}
