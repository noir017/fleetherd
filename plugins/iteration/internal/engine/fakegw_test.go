package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"
)

// fakeGateway is the gateway as the engine sees it: workspace calls run real git in a real repository, sessions run
// a scripted executor, and side-effecting calls are kept by operation id the way the gateway's ledger keeps them.
type fakeGateway struct {
	t    *testing.T
	root string

	mu       sync.Mutex
	ledger   map[string]any
	topics   map[string]*fakeTopic
	byKey    map[string]string
	grants   map[string]sdk.ScopeGrant
	opens    int
	sends    int
	live     int
	maxLive  int
	tags     int
	execs    []string
	sink     func(eventID string, turn sdk.TopicTurnRecord)
	agent    func(cwd, prompt string) (string, error)
	crashOn  map[string]int
	crashed  chan string
	holdTurn chan struct{}
}

type fakeTopic struct {
	id, key, agent, cwd string
	turns               []*sdk.TopicTurnRecord
	replies             map[int]string
	busy                bool
}

func newFakeGateway(t *testing.T, root string) *fakeGateway {
	return &fakeGateway{t: t, root: root, ledger: map[string]any{}, topics: map[string]*fakeTopic{}, byKey: map[string]string{},
		grants: map[string]sdk.ScopeGrant{}, crashOn: map[string]int{}, crashed: make(chan string, 8)}
}

var errConnClosed = sdk.NewRPCError(sdk.ErrCodeConnectionClosed, "connection closed", nil)

// crash makes the nth call of a kind do its work and then report the connection lost, as when the plugin dies
// between the gateway doing something and the plugin hearing of it.
func (g *fakeGateway) crash(kind string, n int) { g.crashOn[kind] = n }

func (g *fakeGateway) maybeCrash(kind string, count int) error {
	if n, ok := g.crashOn[kind]; ok && n == count {
		delete(g.crashOn, kind)
		g.crashed <- kind
		return errConnClosed
	}
	return nil
}

func (g *fakeGateway) remember(op string, v any) (any, bool) {
	if old, ok := g.ledger[op]; ok {
		return old, true
	}
	g.ledger[op] = v
	return v, false
}

func (g *fakeGateway) WorkspaceOpen(_ context.Context, p sdk.WorkspaceOpenParams, _ ...sdk.CallOptions) (sdk.WorkspaceOpenResult, error) {
	if p.Root != g.root {
		return sdk.WorkspaceOpenResult{}, sdk.NewRPCError(sdk.ErrCodePermissionDenied, "outside authorized roots", nil)
	}
	return sdk.WorkspaceOpenResult{WorkspaceRef: "ws", Host: "local", Root: g.root}, nil
}

func (g *fakeGateway) WorkspaceClose(context.Context, sdk.WorkspaceCloseParams, ...sdk.CallOptions) (sdk.WorkspaceCloseResult, error) {
	return sdk.WorkspaceCloseResult{Closed: true}, nil
}

func (g *fakeGateway) WorkspaceGit(ctx context.Context, p sdk.WorkspaceGitParams, _ ...sdk.CallOptions) (sdk.WorkspaceGitResult, error) {
	if p.Args[0] == "tag" {
		g.t.Errorf("git tag through workspace.git: %v", p.Args)
	}
	cmd := exec.CommandContext(ctx, "git", append([]string{"-c", "user.name=fleetherd", "-c", "user.email=fleetherd@local"}, p.Args...)...)
	cmd.Dir = filepath.Join(g.root, p.Cwd)
	var stdout, stderr strings.Builder
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	err := cmd.Run()
	code := 0
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		code = exit.ExitCode()
	} else if err != nil {
		return sdk.WorkspaceGitResult{}, err
	}
	return sdk.WorkspaceGitResult{ExitCode: &code, Stdout: stdout.String(), Stderr: stderr.String()}, nil
}

func (g *fakeGateway) WorkspaceExec(ctx context.Context, p sdk.WorkspaceExecParams, _ ...sdk.CallOptions) (sdk.WorkspaceExecReceipt, error) {
	g.mu.Lock()
	allowed := false
	for _, gr := range g.grants {
		if gr.GrantID == p.GrantID && gr.RevokedAt == 0 && slicesContains(gr.CommandHashes.Prepare, p.Command) {
			allowed = true
		}
	}
	g.execs = append(g.execs, p.Command)
	if strings.Contains(p.Command, " tag ") {
		g.tags++
	}
	g.mu.Unlock()
	if !allowed {
		return sdk.WorkspaceExecReceipt{}, sdk.NewRPCError(sdk.ErrCodePermissionDenied, "command not approved", nil)
	}
	cmd := exec.CommandContext(ctx, "sh", "-c", p.Command)
	cmd.Dir = filepath.Join(g.root, p.Cwd)
	out, err := cmd.CombinedOutput()
	code := 0
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		code = exit.ExitCode()
	}
	return sdk.WorkspaceExecReceipt{ExecID: p.ExecID, Status: sdk.WorkspaceExecStatusCompleted, ExitCode: &code, Tail: string(out)}, nil
}

func (g *fakeGateway) WorkspaceExecReceipt(context.Context, sdk.WorkspaceExecReceiptParams, ...sdk.CallOptions) (sdk.WorkspaceExecReceipt, error) {
	return sdk.WorkspaceExecReceipt{}, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "exec_not_found", nil)
}

func slicesContains(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}

func (g *fakeGateway) RequestScopeGrant(_ context.Context, p sdk.RequestScopeGrantParams) (sdk.RequestScopeGrantResult, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if p.ApprovalToken == "" {
		return sdk.RequestScopeGrantResult{}, sdk.NewRPCError(sdk.ErrCodePermissionDenied, "no approval", nil)
	}
	gr := sdk.ScopeGrant{GrantID: fmt.Sprintf("grant-%d", len(g.grants)+1), ScopeID: p.ScopeID, Host: "local", Roots: p.Roots, Agents: p.Agents,
		Purposes: p.Purposes, Git: p.Git}
	if p.Commands != nil {
		gr.CommandHashes.Prepare = p.Commands.Prepare
	}
	g.grants[gr.GrantID] = gr
	return sdk.RequestScopeGrantResult{Grant: gr}, nil
}

func (g *fakeGateway) GetScopeGrant(_ context.Context, p sdk.GetScopeGrantParams) (sdk.GetScopeGrantResult, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	for _, gr := range g.grants {
		if gr.ScopeID == p.ScopeID || gr.GrantID == p.GrantID {
			return sdk.GetScopeGrantResult{Grant: gr}, nil
		}
	}
	return sdk.GetScopeGrantResult{}, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "grant not found", nil)
}

func (g *fakeGateway) OpenWorkSession(_ context.Context, p sdk.OpenWorkSessionParams, _ ...sdk.CallOptions) (sdk.OpenWorkSessionResult, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if old, ok := g.ledger["open:"+p.OperationID]; ok {
		return old.(sdk.OpenWorkSessionResult), nil
	}
	var res sdk.OpenWorkSessionResult
	if id, ok := g.byKey[p.Key]; ok {
		res = sdk.OpenWorkSessionResult{Topic: g.summary(g.topics[id])}
	} else {
		g.opens++
		tp := &fakeTopic{id: fmt.Sprintf("topic-%d", g.opens), key: p.Key, agent: p.AgentID, cwd: p.Cwd, replies: map[int]string{}}
		g.topics[tp.id], g.byKey[p.Key] = tp, tp.id
		res = sdk.OpenWorkSessionResult{Topic: g.summary(tp), Created: true}
	}
	g.remember("open:"+p.OperationID, res)
	return res, g.maybeCrash("open", g.opens)
}

func (g *fakeGateway) summary(tp *fakeTopic) sdk.TopicSummary {
	zero := 0
	return sdk.TopicSummary{TopicID: tp.id, Key: tp.key, Role: sdk.ManagedTopicRoleWork, AgentID: tp.agent, Cwd: tp.cwd, Busy: tp.busy, BackgroundTasks: &zero}
}

func (g *fakeGateway) SendTopicMessage(_ context.Context, p sdk.SendTopicMessageParams, _ ...sdk.CallOptions) (sdk.SendTopicMessageResult, error) {
	g.mu.Lock()
	if old, ok := g.ledger["send:"+p.OperationID]; ok {
		g.mu.Unlock()
		return old.(sdk.SendTopicMessageResult), nil
	}
	tp := g.topics[p.TopicID]
	if tp == nil {
		g.mu.Unlock()
		return sdk.SendTopicMessageResult{}, sdk.NewRPCError(sdk.ErrCodePermissionDenied, "not owner", nil)
	}
	g.sends++
	g.live++
	g.maxLive = max(g.maxLive, g.live)
	seq := len(tp.turns) + 1
	turn := &sdk.TopicTurnRecord{TurnID: fmt.Sprintf("turn-%s-%d", tp.id, seq), TopicID: tp.id, AgentID: tp.agent, Source: "plugin",
		Status: sdk.TopicTurnStatusRunning, StartedAt: time.Now().UnixMilli(), TurnSeq: seq}
	tp.turns = append(tp.turns, turn)
	tp.busy = true
	res := sdk.SendTopicMessageResult{TopicID: tp.id, TurnID: turn.TurnID, Status: "started"}
	g.remember("send:"+p.OperationID, res)
	crash := g.maybeCrash("send", g.sends)
	agent, hold := g.agent, g.holdTurn
	g.mu.Unlock()
	go func() {
		if hold != nil {
			<-hold
		}
		reply, err := agent(tp.cwd, p.Text)
		g.mu.Lock()
		turn.Status, turn.EndedAt = sdk.TopicTurnStatusDone, time.Now().UnixMilli()
		if err != nil {
			turn.Status, turn.Error = sdk.TopicTurnStatusFailed, err.Error()
		}
		zero := 0
		turn.BackgroundTasks = &zero
		tp.replies[turn.TurnSeq] = reply
		tp.busy = false
		g.live--
		sink := g.sink
		rec := *turn
		g.mu.Unlock()
		if sink != nil {
			sink(fmt.Sprintf("evt-%s-%d", tp.id, rec.TurnSeq), rec)
		}
	}()
	return res, crash
}

func (g *fakeGateway) GetTopic(_ context.Context, p sdk.GetTopicParams, _ ...sdk.CallOptions) (sdk.GetTopicResult, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	id := p.TopicID
	if id == "" {
		id = g.byKey[p.Key]
	}
	tp := g.topics[id]
	if tp == nil {
		return sdk.GetTopicResult{}, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "no such topic", nil)
	}
	res := sdk.GetTopicResult{Topic: g.summary(tp)}
	if n := len(tp.turns); n > 0 {
		last := *tp.turns[n-1]
		res.LatestTurn = &last
	}
	return res, nil
}

func (g *fakeGateway) GetTopicTurn(_ context.Context, p sdk.GetTopicTurnParams, _ ...sdk.CallOptions) (sdk.GetTopicTurnResult, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	tp := g.topics[p.TopicID]
	if tp == nil || p.TurnSeq == nil || *p.TurnSeq < 1 || *p.TurnSeq > len(tp.turns) {
		return sdk.GetTopicTurnResult{}, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "no such turn", nil)
	}
	turn := *tp.turns[*p.TurnSeq-1]
	reply := tp.replies[turn.TurnSeq]
	status := sdk.TopicFullReplyStatusComplete
	if reply == "" {
		status = sdk.TopicFullReplyStatusEmpty
	}
	return sdk.GetTopicTurnResult{Turn: &turn, FullReplyStatus: status, FullReply: &reply}, nil
}

func (g *fakeGateway) counts() (opens, sends, maxLive, tags int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.opens, g.sends, g.maxLive, g.tags
}

func (g *fakeGateway) cwds() []string {
	g.mu.Lock()
	defer g.mu.Unlock()
	var out []string
	for _, tp := range g.topics {
		out = append(out, tp.cwd)
	}
	return out
}

// committer is an executor with no tools: it writes one file in its working directory, commits it, and says so.
func committer(cwd, prompt string) (string, error) {
	title := strings.SplitN(prompt, "\n", 2)[0]
	name := strings.ReplaceAll(strings.ToLower(title), " ", "-") + ".txt"
	if err := os.WriteFile(filepath.Join(cwd, name), []byte(title+"\n"), 0o644); err != nil {
		return "", err
	}
	for _, args := range [][]string{{"add", name}, {"-c", "user.name=agent", "-c", "user.email=agent@local", "commit", "-qm", title}} {
		cmd := exec.Command("git", args...)
		cmd.Dir = cwd
		if out, err := cmd.CombinedOutput(); err != nil {
			return "", fmt.Errorf("git %v: %v: %s", args, err, out)
		}
	}
	time.Sleep(30 * time.Millisecond)
	return "Done: wrote " + name + " and committed it.", nil
}

func gitOut(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v: %s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

func mustJSONText(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}
