package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"math/rand"
	"os"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/rework"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/topicsclient"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
)

// gate is a gateway as far as this plugin sees one: topics with their turns, permissions, events. It never lies about
// what runs, which is what the rule is checked against.
type gate struct {
	now     func() time.Time
	topics  map[string]*gateTopic
	byKey   map[string]string
	ops     map[string]gatewayplugin.SendTopicMessageResult
	events  []gatewayplugin.PluginEvent
	n       int
	permits *permits
	cards   []string // questions to the person that would not have been needed
	paused  bool     // everything, by the person
	closed  map[string]int
	refused map[string]error // an answer is kept by operation id, a refusal too
	// windsDown: a turn that is paused goes on for a moment, until end is called.
	windsDown bool
	// fault is asked before (after=false) and after each call that changes something.
	fault func(call string, after bool) error
}

type gateTopic struct {
	sum   gatewayplugin.TopicSummary
	turn  *gatewayplugin.TopicTurnRecord
	text  string // what the turn was asked
	under string // the permission it was asked under
	said  int    // messages it got, the first one too
}

func newGate(now func() time.Time) *gate {
	g := &gate{now: now, topics: map[string]*gateTopic{}, byKey: map[string]string{}, ops: map[string]gatewayplugin.SendTopicMessageResult{}, closed: map[string]int{}, refused: map[string]error{}, fault: func(string, bool) error { return nil }}
	g.permits = &permits{revoked: g.takenBack}
	return g
}

func (g *gate) ms() int64 { return g.now().UnixMilli() }

func (g *gate) tell(kind, topic string, data any) {
	raw, _ := json.Marshal(data)
	g.n++
	g.events = append(g.events, gatewayplugin.PluginEvent{ID: fmt.Sprintf("ev-%d", g.n), Source: gatewayplugin.EventSourceGatewayTopics, Type: kind, Object: topic, Data: raw})
}

func (g *gate) begin(t *gateTopic, text string) string {
	g.n++
	t.turn = &gatewayplugin.TopicTurnRecord{TurnID: fmt.Sprintf("turn-%d", g.n), TopicID: t.sum.TopicID, AgentID: t.sum.AgentID, Status: gatewayplugin.TopicTurnStatusRunning, StartedAt: g.ms()}
	t.sum.Busy, t.text = true, text
	return t.turn.TurnID
}

func (g *gate) end(t *gateTopic, status gatewayplugin.TopicTurnStatus, reason, text string) {
	if t.turn == nil || t.turn.Status != gatewayplugin.TopicTurnStatusRunning {
		return
	}
	t.turn.Status, t.turn.FailureReason, t.turn.Error, t.turn.EndedAt = status, reason, text, g.ms()
	t.sum.Busy = false
	g.tell(gatewayplugin.EventTopicTurnEnded, t.sum.TopicID, *t.turn)
}

func denied(reason string) error {
	return gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, "denied: "+reason, json.RawMessage(`{"reason":"`+reason+`"}`))
}

// blocked is how a call is refused that a pause is in the way of.
func (g *gate) blocked(status gatewayplugin.TopicControlStatus) error {
	return gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, "denied: control_blocked",
		json.RawMessage(fmt.Sprintf(`{"reason":"control_blocked","controlStatus":%q,"pausedAll":%t}`, status, g.paused)))
}

// allowed: without a permission in force for the agent the gateway puts a card up and says nothing until it is answered.
func (g *gate) allowed(what, grant, agent string) error {
	for _, p := range g.permits.all {
		if p.GrantID == grant && p.RevokedAt == 0 && slices.Contains(p.Agents, agent) {
			return nil
		}
	}
	g.cards = append(g.cards, fmt.Sprintf("%s for %s under %q", what, agent, grant))
	return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeRequestTimeout, "nobody has answered the card yet", nil)
}

func (g *gate) inForce() string {
	for i := len(g.permits.all) - 1; i >= 0; i-- {
		if p := g.permits.all[i]; p.RevokedAt == 0 {
			return p.GrantID
		}
	}
	return ""
}

// startsUp is how long an agent takes until it has its work.
const startsUp = 5 * time.Second

// takenBack: an agent that is only starting under a permission does not get its work once that is gone.
func (g *gate) takenBack(grantID string) {
	for _, id := range slices.Sorted(maps.Keys(g.topics)) {
		if t := g.topics[id]; t.under == grantID && t.sum.Busy && g.ms()-t.turn.StartedAt < startsUp.Milliseconds() {
			g.end(t, gatewayplugin.TopicTurnStatusFailed, "other", "the topic was closed before this message was answered")
			g.tell(gatewayplugin.EventTopicClosed, id, map[string]string{"topicId": id})
		}
	}
}

func (g *gate) OpenWorkSession(_ context.Context, p gatewayplugin.OpenWorkSessionParams) (gatewayplugin.OpenWorkSessionResult, error) {
	if err, ok := g.refused[p.OperationID]; ok {
		return gatewayplugin.OpenWorkSessionResult{}, err
	}
	if err := g.fault("open", false); err != nil {
		if !topicsclient.IsUnsure(err) {
			g.refused[p.OperationID] = err
		}
		return gatewayplugin.OpenWorkSessionResult{}, err
	}
	created := false
	t := g.topics[g.byKey[p.Key]]
	if t == nil {
		if g.paused {
			g.refused[p.OperationID] = g.blocked(gatewayplugin.TopicControlStatusActive)
			return gatewayplugin.OpenWorkSessionResult{}, g.refused[p.OperationID]
		}
		if err := g.allowed("open "+p.Key, p.GrantID, p.AgentID); err != nil {
			return gatewayplugin.OpenWorkSessionResult{}, err
		}
		g.n++
		t = &gateTopic{sum: gatewayplugin.TopicSummary{TopicID: fmt.Sprintf("web:main/t%d", g.n), Key: p.Key, AgentID: p.AgentID, Cwd: p.Cwd, Role: gatewayplugin.ManagedTopicRoleWork, ControlStatus: gatewayplugin.TopicControlStatusActive, Tools: p.Tools}}
		g.topics[t.sum.TopicID], g.byKey[p.Key], created = t, t.sum.TopicID, true
		g.begin(t, p.Prompt)
		t.said++
		t.under = p.GrantID
	}
	turn, _ := json.Marshal(map[string]string{"turnId": t.turn.TurnID})
	if err := g.fault("open", true); err != nil {
		return gatewayplugin.OpenWorkSessionResult{}, err
	}
	return gatewayplugin.OpenWorkSessionResult{Topic: t.sum, Turn: turn, Created: created}, nil
}

func (g *gate) SendTopicMessage(_ context.Context, p gatewayplugin.SendTopicMessageParams) (gatewayplugin.SendTopicMessageResult, error) {
	if err, ok := g.refused[p.OperationID]; ok {
		return gatewayplugin.SendTopicMessageResult{}, err
	}
	if err := g.fault("send", false); err != nil {
		if !topicsclient.IsUnsure(err) {
			g.refused[p.OperationID] = err
		}
		return gatewayplugin.SendTopicMessageResult{}, err
	}
	if res, ok := g.ops[p.OperationID]; ok {
		return res, nil
	}
	t := g.topics[p.TopicID]
	switch {
	case t == nil:
		return gatewayplugin.SendTopicMessageResult{}, denied("not_topic_owner")
	case g.paused || t.sum.ControlStatus != gatewayplugin.TopicControlStatusActive:
		g.refused[p.OperationID] = g.blocked(t.sum.ControlStatus)
		return gatewayplugin.SendTopicMessageResult{}, g.refused[p.OperationID]
	}
	if err := g.allowed("send to "+t.sum.Key, p.GrantID, t.sum.AgentID); err != nil {
		return gatewayplugin.SendTopicMessageResult{}, err
	}
	var id string
	t.said++
	if t.sum.Busy {
		id = t.turn.TurnID // it hears it in the turn it is in
	} else {
		id = g.begin(t, p.Text)
		t.under = p.GrantID
	}
	res := gatewayplugin.SendTopicMessageResult{TopicID: p.TopicID, TurnID: id}
	g.ops[p.OperationID] = res
	return res, g.fault("send", true)
}

func (g *gate) GetTopic(_ context.Context, p gatewayplugin.GetTopicParams) (gatewayplugin.GetTopicResult, error) {
	id := p.TopicID
	if id == "" {
		id = g.byKey[p.Key]
	}
	t := g.topics[id]
	if t == nil {
		return gatewayplugin.GetTopicResult{}, denied("not_topic_owner")
	}
	res := gatewayplugin.GetTopicResult{Topic: t.sum}
	res.Topic.PausedAll = g.paused
	if t.turn != nil {
		turn := *t.turn
		res.LatestTurn = &turn
	}
	return res, nil
}

func (g *gate) GetTopicTurn(ctx context.Context, p gatewayplugin.GetTopicTurnParams) (gatewayplugin.GetTopicTurnResult, error) {
	got, err := g.GetTopic(ctx, gatewayplugin.GetTopicParams{TopicID: p.TopicID})
	return gatewayplugin.GetTopicTurnResult{Turn: got.LatestTurn}, err
}

func (g *gate) ListTopics(context.Context, gatewayplugin.ListTopicsParams) (gatewayplugin.ListTopicsResult, error) {
	var res gatewayplugin.ListTopicsResult
	for _, id := range slices.Sorted(maps.Keys(g.topics)) {
		sum := g.topics[id].sum
		sum.PausedAll = g.paused
		res.Topics = append(res.Topics, sum)
	}
	return res, nil
}

func (g *gate) SetTopicTools(_ context.Context, p gatewayplugin.SetTopicToolsParams) (gatewayplugin.SetTopicToolsResult, error) {
	if t := g.topics[p.TopicID]; t != nil {
		t.sum.Tools = p.Tools
	}
	return gatewayplugin.SetTopicToolsResult{}, g.fault("tools", false)
}

func (g *gate) CloseTopic(_ context.Context, p gatewayplugin.CloseTopicParams) (gatewayplugin.CloseTopicResult, error) {
	g.closed[p.TopicID]++
	if t := g.topics[p.TopicID]; t != nil {
		t.sum.Tools = nil
		g.end(t, gatewayplugin.TopicTurnStatusFailed, "other", "the topic was closed before this message was answered")
	}
	g.tell(gatewayplugin.EventTopicClosed, p.TopicID, map[string]string{"topicId": p.TopicID})
	return gatewayplugin.CloseTopicResult{TopicID: p.TopicID, Closed: true}, nil
}

func (g *gate) ControlTopic(_ context.Context, p gatewayplugin.ControlTopicParams) (gatewayplugin.ControlTopicResult, error) {
	t := g.topics[p.TopicID]
	if t == nil {
		return gatewayplugin.ControlTopicResult{}, denied("not_topic_owner")
	}
	g.control(t, string(p.Action), "plugin")
	return gatewayplugin.ControlTopicResult{}, g.fault("control", true)
}

func (g *gate) control(t *gateTopic, action, actor string) {
	switch action {
	case "pause", "takeover":
		t.sum.ControlStatus, t.sum.PausedBy = gatewayplugin.TopicControlStatusPaused, gatewayplugin.TopicControlActor(actor)
		if action == "takeover" {
			t.sum.ControlStatus, t.sum.PausedBy = gatewayplugin.TopicControlStatusTakenOver, ""
		}
		g.tellControl(t, actor) // first: the turn is only being stopped
		if !g.windsDown {
			g.end(t, gatewayplugin.TopicTurnStatusStopped, "", "")
		}
		return
	case "resume", "handback":
		t.sum.ControlStatus, t.sum.PausedBy = gatewayplugin.TopicControlStatusActive, ""
	case "terminate":
		t.sum.ControlStatus = gatewayplugin.TopicControlStatusTerminated
		g.end(t, gatewayplugin.TopicTurnStatusStopped, "", "")
	}
	g.tellControl(t, actor)
}

func (g *gate) tellControl(t *gateTopic, actor string) {
	g.tell(gatewayplugin.EventTopicControlChanged, t.sum.TopicID, map[string]any{"topicId": t.sum.TopicID, "controlStatus": t.sum.ControlStatus, "actor": actor, "pausedAll": g.paused})
}

// pauseAll is the switch of the main topic, which holds for everything.
func (g *gate) pauseAll(on bool) {
	g.paused = on
	for _, id := range slices.Sorted(maps.Keys(g.topics)) {
		t := g.topics[id]
		if t.sum.ControlStatus == gatewayplugin.TopicControlStatusTerminated {
			continue
		}
		g.tellControl(t, "human")
	}
	for _, id := range slices.Sorted(maps.Keys(g.topics)) {
		if t := g.topics[id]; on && t.sum.ControlStatus != gatewayplugin.TopicControlStatusTakenOver {
			g.end(t, gatewayplugin.TopicTurnStatusStopped, "", "")
		}
	}
}

func (g *gate) ResetTopicSession(context.Context, gatewayplugin.ResetTopicSessionParams) (gatewayplugin.ResetTopicSessionResult, error) {
	return gatewayplugin.ResetTopicSessionResult{}, nil
}

// restart: every turn is cut off and forgotten.
func (g *gate) restart() {
	for _, t := range g.topics {
		t.turn, t.sum.Busy = nil, false
	}
	g.events = nil
}

// life is a whole plugin on a real store, a gate, and agents and a person who do anything at any time.
type life struct {
	t     *testing.T
	rnd   *rand.Rand
	seed  int64
	dir   string
	now   time.Time
	g     *gate
	a     *App
	reg   *Registry
	log   *bytes.Buffer
	ctx   context.Context
	kill  context.CancelFunc
	did   []string
	added int
	out   map[string]time.Time // agents that fail until then
	// as the person has them in the settings
	mode    domain.VerificationMode
	lanes   int
	boss    bool
	cwd     string
	workers []string
}

func newLife(t *testing.T, seed int64) *life {
	t.Helper()
	rnd := rand.New(rand.NewSource(seed))
	mode := []domain.VerificationMode{domain.VerifyNone, domain.VerifyAll}[rnd.Intn(2)]
	return startLife(t, seed, mode, 1+rnd.Intn(3), rnd.Intn(2) == 0, "T1: a\nT2: b -> T1\nT3: c\nT4: d -> T2")
}

// startLife begins an iteration with the tasks of list, two agents to do them and, by mode, two who look at them.
func startLife(t *testing.T, seed int64, mode domain.VerificationMode, lanes int, boss bool, list string) *life {
	t.Helper()
	l := &life{t: t, seed: seed, rnd: rand.New(rand.NewSource(seed)), dir: t.TempDir(), now: time.Date(2026, 12, 30, 22, 0, 0, 0, time.UTC), log: &bytes.Buffer{}, out: map[string]time.Time{},
		mode: mode, lanes: lanes, boss: boss, cwd: "/projects/one", workers: []string{"w1", "w2"}}
	l.g = newGate(func() time.Time { return l.now })
	l.boot()
	st, _ := l.a.Store()
	roles := []domain.RoleCandidate{{Role: domain.RoleWorker, AgentID: "w1"}, {Role: domain.RoleWorker, AgentID: "w2", Ordinal: 1}}
	if mode == domain.VerifyAll {
		roles = append(roles, domain.RoleCandidate{Role: domain.RoleReviewer, AgentID: "r1"}, domain.RoleCandidate{Role: domain.RoleReviewer, AgentID: "r2", Ordinal: 1})
	}
	if boss {
		roles = append(roles, domain.RoleCandidate{Role: domain.RoleManager, AgentID: "boss"})
	}
	_, err := st.CreateIteration(l.ctx, domain.Iteration{ID: "it", Title: "it", Status: domain.IterationRunning, MaxConcurrency: lanes, VerificationMode: mode}, "ev", "human")
	if err == nil {
		err = st.SaveRoleCandidates(l.ctx, "it", roles)
	}
	if err == nil {
		grant := l.g.permits.give(gatewayplugin.RequestScopeGrantParams{ScopeID: "it", Host: "local", Roots: []string{l.cwd}, Agents: l.agents()})
		_, err = st.SaveDispatchConfig(l.ctx, store.DispatchConfig{IterationID: "it", Host: "local", Cwd: l.cwd, GrantID: grant.GrantID, ScopeID: "it", HasApprovedAgents: true, ApprovedAgents: l.agents()})
	}
	if err == nil {
		_, err = planreview.NewManager(st).SetPolicy(l.ctx, "it", store.PlanReviewAuto, "human:owner", "")
	}
	if err != nil {
		t.Fatal(err)
	}
	if err := l.view("ui.iteration.tasks.add", map[string]any{"iterationId": "it", "text": list}); err != nil {
		t.Fatal(err)
	}
	l.added = strings.Count(list, "\n") + 1
	return l
}

func (l *life) agents() []string {
	all := slices.Clone(l.workers)
	if l.mode == domain.VerifyAll {
		all = append(all, "r1", "r2")
	}
	if l.boss {
		all = append(all, "boss")
	}
	return all
}

// save is the person saving the settings page, which allows the iteration anew when it has to be.
func (l *life) save() error {
	list := func(ids ...string) []any {
		out := []any{}
		for _, id := range ids {
			out = append(out, map[string]any{"agentId": id})
		}
		return out
	}
	who := map[string]any{"worker": list(l.workers...), "reviewer": list(), "manager": list()}
	if l.mode == domain.VerifyAll {
		who["reviewer"] = list("r1", "r2")
	}
	if l.boss {
		who["manager"] = list("boss")
	}
	return l.view("ui.d2a.settings.save", map[string]any{
		"iterationId": "it", "template": "checklist", "title": "it", "host": "local", "directory": l.cwd, "workspaceMode": "shared", "workspaceAllowParallel": true,
		"workspaceAckConflictRisk": true, "maxConcurrency": l.lanes, "verificationMode": string(l.mode), "acceptanceMode": string(store.AcceptanceOnDemand),
		"planReviewMode": string(store.PlanReviewAuto), "roles": who,
	})
}

func (l *life) end() {
	l.kill()
	_ = l.a.closeStorage()
}

// boot starts the plugin on what is on disk, the way a gateway does after it was killed.
func (l *life) boot() {
	l.t.Helper()
	l.ctx, l.kill = context.WithCancel(context.Background())
	l.a = New(Options{Logger: l.log, Now: func() time.Time { return l.now }})
	if err := l.a.initStorage(l.ctx, l.dir); err != nil {
		l.t.Fatal(err)
	}
	l.a.mu.Lock()
	l.a.topics = topicsclient.Granted(topicsclient.Resending(l.g, l.a.sessionTools), l.a.agentRemoved)
	l.a.mu.Unlock()
	bg := l.a.background()
	bg.ctx, bg.cancel = l.ctx, l.kill
	l.g.permits.serve(l.a)
	l.reg = NewRegistry()
	registerModules(l.reg, l.a)
}

func (l *life) reboot() {
	l.t.Helper()
	l.kill()
	_ = l.a.closeStorage()
	l.g.events = nil // what was announced meanwhile is lost
	l.boot()
	coord, err := l.a.ReconcileCoordinator()
	if err != nil {
		l.t.Fatal(err)
	}
	sched, err := l.a.SchedulerManager()
	if err != nil {
		l.t.Fatal(err)
	}
	l.a.background().do("startup", func(ctx context.Context) {
		_, _ = sched.RecoverClaims(ctx)
		_, _ = coord.ReconcileAll(ctx, "startup", "test")
	})
	l.sweep()
}

func (l *life) note(format string, args ...any) {
	l.did = append(l.did, l.now.Format("15:04:05 ")+fmt.Sprintf(format, args...))
}

func (l *life) view(method string, params map[string]any) error {
	raw, _ := json.Marshal(params)
	_, err := callView(l.t, l.reg, gatewayplugin.ViewCallRequest{Instance: "i", View: IterationsViewID, Method: method, Params: raw, Context: humanViewCtx()})
	return err
}

func (l *life) store() *store.Store { st, _ := l.a.Store(); return st }

func (l *life) sweep() {
	l.a.nudgeAll()
	l.a.keepHouse()
}

// deliver hands over what the gateway has to tell: now and then twice, late, or in the wrong order.
func (l *life) deliver() {
	for len(l.g.events) > 0 && l.ctx.Err() == nil {
		i := 0
		if l.rnd.Intn(8) == 0 {
			i = l.rnd.Intn(len(l.g.events))
		}
		ev := l.g.events[i]
		l.g.events = slices.Delete(l.g.events, i, i+1)
		if l.rnd.Intn(6) == 0 {
			defer func() { l.g.events = append(l.g.events, ev) }() // once more, the next time
		}
		for _, h := range l.reg.eventHandlersForSource(ev.Source) {
			if _, err := h.fn(l.ctx, ev); err != nil && l.ctx.Err() == nil {
				l.note("event %s: %v", ev.Type, err)
			}
		}
	}
}

func (l *life) running() []*gateTopic {
	var out []*gateTopic
	for _, t := range l.g.topics {
		if t.turn != nil && t.turn.Status == gatewayplugin.TopicTurnStatusRunning {
			out = append(out, t)
		}
	}
	slices.SortFunc(out, func(a, b *gateTopic) int { return strings.Compare(a.sum.TopicID, b.sum.TopicID) })
	return out
}

func (l *life) act(t *gateTopic, action, agent string, params string) error {
	req := &gatewayplugin.SessionCallRequest{Action: action, Params: json.RawMessage(params), Context: gatewayplugin.SessionActionContext{Conversation: t.sum.TopicID, Platform: "web", Agent: agent, Turn: 1}}
	h := l.reg.sessionActions[action]
	if h == nil {
		l.t.Fatalf("no action %s", action)
	}
	_, err := h(l.ctx, req)
	return err
}

// finish lets one turn come to an end. good agents do their job.
func (l *life) finish(t *gateTopic, good bool) {
	agent := t.sum.AgentID
	how := "good"
	if !good || l.now.Before(l.out[agent]) {
		how = []string{"good", "good", "good", "crash", "net", "quota", "hung", "nothing", "cannot", "reject"}[l.rnd.Intn(10)]
		if l.now.Before(l.out[agent]) {
			how = "quota"
		}
	}
	l.finishAs(t, how)
}

func (l *life) finishAs(t *gateTopic, how string) {
	agent := t.sum.AgentID
	var err error
	switch how {
	case "crash":
		l.g.end(t, gatewayplugin.TopicTurnStatusFailed, "", "Internal error")
	case "net":
		l.g.end(t, gatewayplugin.TopicTurnStatusFailed, "connection", "read ECONNRESET")
	case "quota":
		l.g.end(t, gatewayplugin.TopicTurnStatusFailed, "limit", "You have hit your usage limit")
	case "hung":
		l.g.end(t, gatewayplugin.TopicTurnStatusFailed, "hung", "no output")
	case "nothing":
		l.g.end(t, gatewayplugin.TopicTurnStatusDone, "", "")
	default:
		switch agent[0] {
		case 'w':
			p := `{"summary":"did it"}`
			if how == "cannot" {
				p = `{"summary":"could not","status":"failed"}`
			}
			err = l.act(t, execution.SubmitResultActionID, agent, p)
		case 'r':
			p := `{"verdict":"pass","summary":"ok","evidenceJson":"[{\"kind\":\"command\",\"command\":\"true\",\"exitCode\":0,\"summary\":\"ran\"}]"}`
			if how == "reject" {
				p = `{"verdict":"reject","summary":"no","findingsJson":"[\"bad\"]"}`
			}
			err = l.act(t, verification.SubmitVerificationActionID, agent, p)
		case 'b':
			err = l.act(t, rework.SubmitInterventionActionID, agent, `{"action":"change_approach","summary":"again","approach":"another way"}`)
		}
		l.g.end(t, gatewayplugin.TopicTurnStatusDone, "", "")
	}
	l.note("%s ends in %s: %s %v", agent, t.sum.Key, how, err)
}

func (l *life) tasks() []domain.Task {
	ts, err := l.store().ListTasks(context.Background(), "it")
	if err != nil {
		l.t.Fatal(err)
	}
	return ts
}

func (l *life) status() domain.IterationStatus {
	it, err := l.store().GetIteration(context.Background(), "it")
	if err != nil {
		l.t.Fatal(err)
	}
	return it.Status
}

// something does one thing at random.
func (l *life) something() {
	one := func(want ...domain.TaskStatus) string {
		var ids []string
		for _, t := range l.tasks() {
			if slices.Contains(want, t.Status) {
				ids = append(ids, t.ID)
			}
		}
		if len(ids) == 0 {
			return ""
		}
		return ids[l.rnd.Intn(len(ids))]
	}
	on := func(id, method string, extra map[string]any) {
		if id == "" {
			return
		}
		p := map[string]any{"iterationId": "it", "taskId": id}
		for k, v := range extra {
			p[k] = v
		}
		l.note("%s %s %v", method, id, l.view(method, p))
	}
	life := func(what string) {
		l.note("%s: %v", what, l.view("ui.iteration.lifecycle."+what, map[string]any{"iterationId": "it"}))
	}
	switch x := l.rnd.Intn(118); {
	case x < 45:
		if r := l.running(); len(r) > 0 {
			l.finish(r[l.rnd.Intn(len(r))], false)
		}
	case x < 50:
		l.note("the plugin is killed")
		l.reboot()
	case x < 54:
		l.note("the plugin will be killed in a call")
		n := l.rnd.Intn(4)
		l.g.fault = func(string, bool) error {
			if n--; n < 0 {
				l.kill()
				return context.Canceled
			}
			return nil
		}
		l.sweep()
		if r := l.running(); len(r) > 0 {
			l.finish(r[0], true)
		}
		l.deliver()
		l.g.fault = func(string, bool) error { return nil }
		l.reboot()
	case x < 57:
		l.note("the gateway is killed")
		l.g.restart()
		l.reboot()
	case x < 62:
		life("pause-scheduling")
	case x < 66:
		life("pause-immediate")
	case x < 74:
		life("resume")
	case x < 78:
		l.added++
		on(fmt.Sprintf("T%d", l.added), "ui.iteration.tasks.add", map[string]any{"text": fmt.Sprintf("T%d: more", l.added)})
	case x < 82:
		on(one(domain.TaskAccepted, domain.TaskBlocked, domain.TaskFailed), "ui.iteration.task.reopen", nil)
	case x < 84:
		on(one(domain.TaskQueued, domain.TaskBlocked), "ui.iteration.task.skip", nil)
	case x < 86:
		on(one(domain.TaskPendingAccept, domain.TaskBlocked), "ui.iteration.task.accept", map[string]any{"reason": "fine by me"})
	case x < 90:
		if id := l.g.inForce(); id != "" {
			l.note("permission %s is taken back: %v", id, l.view("ui.iteration.grants.revoke-scope", map[string]any{"iterationId": "it", "grantId": id}))
		} else {
			l.allowAgain()
		}
	case x < 94:
		agent := []string{"w1", "w2", "r1", "r2"}[l.rnd.Intn(4)]
		l.out[agent] = l.now.Add(time.Duration(l.rnd.Intn(180)) * time.Minute)
		l.note("%s has no quota until %s", agent, l.out[agent].Format("15:04"))
	case x < 107:
		l.person()
	case x < 109:
		l.g.pauseAll(!l.g.paused)
		l.note("everything is paused from the main topic: %v", l.g.paused)
	case x < 112:
		l.cwd = []string{"/projects/one", "/projects/two", "/projects/three"}[l.rnd.Intn(3)]
		l.note("the iteration is to go on in %s: %v", l.cwd, l.save())
	case x < 115:
		l.workers = [][]string{{"w1", "w2"}, {"w2", "w1"}, {"w2"}, {"w1", "w3"}}[l.rnd.Intn(4)]
		l.note("the work is for %v: %v", l.workers, l.save())
	case x < 118:
		l.allowAgain()
	default:
		n := l.rnd.Intn(3)
		what := []error{denied("topic_closed"), errGoingDown, context.DeadlineExceeded, errors.New("rpc error -32000: something is wrong"), gatewayplugin.NewRPCError(gatewayplugin.ErrCodeConnectionClosed, "Connection closed", nil)}[l.rnd.Intn(5)]
		l.note("call %d fails: %v", n, what)
		l.g.fault = func(string, bool) error {
			if n--; n == -1 {
				return what
			}
			return nil
		}
		l.sweep()
		l.g.fault = func(string, bool) error { return nil }
	}
}

func (l *life) allowAgain() {
	l.note("the iteration is allowed again: %v", l.view("ui.iteration.grants.reauthorize", map[string]any{"iterationId": "it"}))
}

// person has them do something in one of the sessions: pause it, take it over, give it back, or now and then end it.
func (l *life) person() {
	var held, open []*gateTopic
	for _, id := range slices.Sorted(maps.Keys(l.g.topics)) {
		switch t := l.g.topics[id]; t.sum.ControlStatus {
		case gatewayplugin.TopicControlStatusPaused, gatewayplugin.TopicControlStatusTakenOver:
			held = append(held, t)
		case gatewayplugin.TopicControlStatusActive:
			if t.sum.Busy {
				open = append(open, t)
			}
		}
	}
	if len(held) > 0 && (len(open) == 0 || l.rnd.Intn(3) > 0) {
		l.giveBack(held[l.rnd.Intn(len(held))])
	} else if len(open) > 0 {
		t := open[l.rnd.Intn(len(open))]
		what := []string{"pause", "pause", "takeover", "takeover", "pause", "takeover", "terminate"}[l.rnd.Intn(7)]
		l.g.control(t, what, "human")
		l.note("the person: %s %s", what, t.sum.Key)
	}
}

func (l *life) giveBack(t *gateTopic) {
	what := "resume"
	if t.sum.ControlStatus == gatewayplugin.TopicControlStatusTakenOver {
		what = "handback"
	}
	l.g.control(t, what, "human")
	l.note("the person: %s %s", what, t.sum.Key)
}

// answers says what a task waits for as the gateway, the clock and the page have it, not as the plugin works it out.
func (l *life) answers(t domain.Task, rows []store.PendingDecisionRow) string {
	ctx, st := context.Background(), l.store()
	if l.g.paused {
		return "everything is held by the person"
	}
	for _, r := range rows {
		if r.TaskID == t.ID || r.TaskID == "" {
			return "person: " + r.Kind + " " + r.Summary
		}
	}
	for _, top := range l.g.topics {
		if strings.Contains(top.sum.Key, ":"+t.ID+":") || strings.HasSuffix(top.sum.Key, ":"+t.ID) {
			if top.turn != nil && top.turn.Status == gatewayplugin.TopicTurnStatusRunning {
				return "turn: " + top.sum.Key
			}
		}
	}
	if rec, err := st.GetTaskRecovery(ctx, "it", t.ID); err == nil && rec.State.Waits() && rec.NextRetryAt > l.now.UnixMilli() {
		return "due at a time"
	}
	health, _ := st.AgentHealthIn(ctx, "it", l.now.UnixMilli())
	for id, h := range health {
		role := "w"
		if t.Status == domain.TaskVerifying {
			role = "r"
		}
		if strings.HasPrefix(id, role) && (h.CooldownUntil > l.now.UnixMilli() || h.ProbeInFlightTaskID != "") {
			return "an agent rests"
		}
	}
	if t.Status == domain.TaskQueued || t.Status == domain.TaskAccepted {
		if d := l.before(t.ID); d != "" {
			return "after " + d
		}
	}
	it, _ := st.GetIteration(ctx, "it")
	n := len(l.running())
	for _, r := range rows {
		if r.Kind == "held_session" {
			n++ // it keeps its place, and the person is told
		}
	}
	if n >= it.MaxConcurrency {
		return "slots"
	}
	return ""
}

// before returns a task that is still to be done before this one, or that was skipped and holds it up.
func (l *life) before(taskID string) string {
	ctx, st := context.Background(), l.store()
	edges, _ := st.ListEdges(ctx, "it")
	for _, e := range edges {
		if e.TaskID != taskID {
			continue
		}
		d, err := st.GetTask(ctx, "it", e.DependsOnTaskID)
		if err != nil {
			l.t.Fatal(err)
		}
		if d.Status != domain.TaskAccepted || d.NeedsRecheck {
			return d.ID
		}
	}
	return ""
}

func (l *life) fail(format string, args ...any) {
	l.t.Helper()
	tail := l.did
	if len(tail) > 60 {
		tail = tail[len(tail)-60:]
	}
	evs, _ := l.store().ListEventsSince(context.Background(), 0, 100000)
	var told []string
	about := os.Getenv("STANDING_ABOUT") // a task: everything on record about it
	for _, e := range evs {
		if strings.HasPrefix(e.Kind, "iteration.") || strings.HasPrefix(e.Kind, "plan") || about != "" && e.TaskID == about {
			told = append(told, fmt.Sprintf("%s %s %s %.160s", time.UnixMilli(e.CreatedAt).UTC().Format("15:04:05"), e.Kind, e.Actor, e.PayloadJSON))
		}
	}
	if len(told) > 25 && about == "" {
		told = told[len(told)-25:]
	}
	l.t.Fatalf("seed %d: %s\n--- what was done\n%s\n--- on record\n%s\n--- log\n%s", l.seed, fmt.Sprintf(format, args...), strings.Join(tail, "\n"), strings.Join(told, "\n"), l.log.String())
}

// check lets time pass with nobody doing anything and holds the plugin to the rule.
func (l *life) check() {
	l.t.Helper()
	silent := map[string]time.Time{}
	for range 24 {
		l.deliver()
		l.sweep()
		if l.status() != domain.IterationRunning {
			return
		}
		rows, err := l.a.listPendingDecisions(l.ctx, l.store(), "it")
		if err != nil {
			l.fail("decisions: %v", err)
		}
		for _, t := range l.tasks() {
			if over(t) || l.answers(t, rows) != "" {
				delete(silent, t.ID)
				continue
			}
			if since, ok := silent[t.ID]; !ok {
				silent[t.ID] = l.now
			} else if l.now.Sub(since) > standingPatience+30*time.Second {
				l.fail("%s is %s(%s) and has waited for nobody since %s", t.ID, t.Status, t.WaitReason, since.Format("15:04:05"))
			}
		}
		l.now = l.now.Add(15 * time.Second)
	}
}

func seeds(def int) int {
	if n, err := strconv.Atoi(os.Getenv("STANDING_SEEDS")); err == nil && n > 0 {
		return n
	}
	return def
}

// Whatever agents, the person and the machine do, in whatever order: no job of a running iteration is ever left lying,
// and once everybody behaves, all of it gets done or is in front of the person.
func TestNoJobIsEverLeftLying(t *testing.T) {
	first := int64(1)
	if n, err := strconv.ParseInt(os.Getenv("STANDING_FIRST"), 10, 64); err == nil {
		first = n
	}
	for i := range seeds(8) {
		seed := first + int64(i)
		t.Run(strconv.FormatInt(seed, 10), func(t *testing.T) {
			t.Parallel()
			l := newLife(t, seed)
			defer l.end()
			for range 50 {
				l.something()
				l.deliver()
				l.sweep()
				l.now = l.now.Add(time.Duration(l.rnd.Intn(40)) * time.Second)
				if l.rnd.Intn(3) == 0 {
					l.check()
				}
			}
			l.morning()
			if len(l.g.cards) > 0 {
				l.fail("cards that nobody needed: %v", l.g.cards)
			}
			if l.caught() != "" {
				l.fail("the net had to catch: %s", l.caught())
			}
		})
	}
}

// A worker, and then a reviewer, whose turn is over while a command of its own still runs is at work for as long as that
// takes, and hands in when it is done.
func TestACommandLeftRunningIsWorkGoingOn(t *testing.T) {
	l := startLife(t, 1, domain.VerifyAll, 1, false, "T1: a")
	defer l.end()
	for _, role := range []string{"w", "r"} {
		for range 20 {
			l.deliver()
			l.sweep()
			if len(l.running()) > 0 {
				break
			}
			l.now = l.now.Add(15 * time.Second)
		}
		now := l.running()
		if len(now) != 1 || now[0].sum.AgentID[:1] != role {
			l.fail("nobody of %q is at it: %v", role, now)
		}
		one, none := 1, 0
		at := now[0]
		at.sum.BackgroundTasks = &one
		l.finishAs(at, "nothing")
		for range 12 * 4 {
			l.deliver()
			l.sweep()
			l.now = l.now.Add(15 * time.Second)
		}
		if l.caught() != "" || len(l.running()) > 0 || at.said != 1 || l.g.closed[at.sum.TopicID] > 0 {
			l.fail("12 minutes of a command in %s: caught %q, closed %d times, told %d times", at.sum.Key, l.caught(), l.g.closed[at.sum.TopicID], at.said)
		}
		l.finishAs(at, "good")
		at.sum.BackgroundTasks = &none
	}
	l.deliver()
	l.sweep()
	if got := l.tasks()[0]; got.Status != domain.TaskAccepted || got.CurrentAttempt != 1 {
		l.fail("T1 is %s after attempt %d", got.Status, got.CurrentAttempt)
	}
}

// caught returns what only the net got going again. Each is a defect of whoever was to see to it.
func (l *life) caught() string {
	var out []string
	for _, line := range strings.Split(l.log.String(), "\n") {
		if strings.Contains(line, "waited for nobody") {
			out = append(out, line)
		}
	}
	return strings.Join(out, "\n")
}

// morning: the permission is there, nothing is paused, and the agents do their job.
func (l *life) morning() {
	l.t.Helper()
	l.note("everybody behaves from here on")
	clear(l.out)
	if l.g.paused {
		l.g.pauseAll(false)
	}
	if l.g.inForce() == "" {
		l.allowAgain()
	}
	for _, id := range slices.Sorted(maps.Keys(l.g.topics)) {
		if t := l.g.topics[id]; t.sum.ControlStatus != gatewayplugin.TopicControlStatusActive && t.sum.ControlStatus != gatewayplugin.TopicControlStatusTerminated && t.sum.PausedBy != "plugin" {
			l.giveBack(t)
		}
	}
	if s := l.status(); s == domain.IterationPausedImmediate || s == domain.IterationPausedScheduling {
		if err := l.view("ui.iteration.lifecycle.resume", map[string]any{"iterationId": "it"}); err != nil {
			l.fail("resume: %v", err)
		}
	}
	for range 4 * 60 * 6 {
		l.deliver()
		l.sweep()
		for _, r := range l.running() {
			if l.now.UnixMilli()-r.turn.StartedAt > 30_000 {
				l.finish(r, true)
			}
		}
		l.now = l.now.Add(30 * time.Second)
		if l.settled() {
			return
		}
	}
	why := ""
	if sched, err := l.a.SchedulerManager(); err == nil {
		for _, t := range l.tasks() {
			if t.Status == domain.TaskQueued {
				b, err := sched.WhyNot(l.ctx, "it", t.ID)
				why += fmt.Sprintf(" %s: %+v %v;", t.ID, b, err)
			}
		}
	}
	rows, _ := l.a.listPendingDecisions(l.ctx, l.store(), "it")
	l.fail("12 hours later the iteration is %s: %v%s\nasked: %+v", l.status(), l.states(), why, rows)
}

func (l *life) states() []string {
	var out []string
	for _, t := range l.tasks() {
		out = append(out, fmt.Sprintf("%s %s(%s)", t.ID, t.Status, t.WaitReason))
	}
	return out
}

func (l *life) settled() bool {
	if l.status() == domain.IterationTerminated {
		return true
	}
	rows, err := l.a.listPendingDecisions(l.ctx, l.store(), "it")
	if err != nil {
		l.fail("decisions: %v", err)
	}
	asked := map[string]bool{}
	for _, r := range rows {
		asked[r.TaskID] = true
	}
	tasks := l.tasks()
	byID := map[string]domain.Task{}
	for _, t := range tasks {
		byID[t.ID] = t
	}
	var fine func(id string) bool
	fine = func(id string) bool {
		if over(byID[id]) || asked[id] {
			return true
		}
		if s := byID[id].Status; s != domain.TaskQueued && s != domain.TaskAccepted {
			return false
		}
		if asked[""] { // the plan, or the permission: nothing is begun before the person has said so
			return true
		}
		before := l.before(id) // one that waits for the person
		return before != "" && fine(before)
	}
	for _, t := range tasks {
		if !fine(t.ID) {
			return false
		}
	}
	return true
}
