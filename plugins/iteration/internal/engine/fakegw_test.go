package engine

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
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

	mu      sync.Mutex
	ledger  map[string]any
	topics  map[string]*fakeTopic
	byKey   map[string]string
	grants  map[string]sdk.ScopeGrant
	opens   int
	sends   int
	live    int
	maxLive int
	tags    int
	execs   []string
	checkExecs []sdk.WorkspaceExecParams
	receipts   map[string]sdk.WorkspaceExecReceipt
	execHook   func(p sdk.WorkspaceExecParams) (sdk.WorkspaceExecReceipt, error, bool)
	receiptHit chan string
	sink    func(eventID string, turn sdk.TopicTurnRecord)
	now     func() time.Time
	usage   func(topic, agent string, seq int) *sdk.TopicTurnUsage
	writes  []string
	// gitCrash, when it says so for a command, has that command run and then the connection reported lost.
	gitCrash func(args []string) bool
	// unavailable has the gateway say it cannot give any turn's reply.
	unavailable bool
	agent       func(topic, cwd, prompt string) (string, error)
	prompts     []prompt
	crashOn     map[string]int
	crashed     chan string
	holdTurn    chan struct{}
	// down are the agents the gateway says are unavailable.
	down      map[string]bool
	healthRec map[string]sdk.AgentHealthRecord
	gits     int
	triggers map[string]sdk.UpsertTriggerParams
	// asks are the grant requests made; strictGrants has a session refused under a grant that does not name its agent.
	asks         []sdk.RequestScopeGrantParams
	strictGrants bool
	allowedTools map[string]bool
	controls     []sdk.ControlTopicParams
	visCalls     []sdk.SetTopicVisibilityParams
	visErr       func(p sdk.SetTopicVisibilityParams) error
	resets       []sdk.ResetTopicSessionParams
	resetHook    func(p sdk.ResetTopicSessionParams) error
	cards        []sdk.PostCardParams
	cardHook     func(p sdk.PostCardParams) error
	statusCalls  []sdk.SetTopicStatusParams
	statusErr    func(p sdk.SetTopicStatusParams) error
	notifyCalls  []sdk.NotifyParams
	notifyHook   func(p sdk.NotifyParams) error
	openHook     func(p sdk.OpenWorkSessionParams) error
	ensureHook   func(p sdk.EnsureTopicParams) error
	sendHook     func(p sdk.SendTopicMessageParams) error
	sendCalls    []sdk.SendTopicMessageParams
}

func (g *fakeGateway) UpsertTrigger(_ context.Context, p sdk.UpsertTriggerParams) (sdk.UpsertTriggerResult, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if len(strings.Fields(p.Cron)) != 5 || strings.Contains(p.Cron, "x") {
		return sdk.UpsertTriggerResult{}, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "bad cron "+p.Cron, nil)
	}
	if g.triggers == nil {
		g.triggers = map[string]sdk.UpsertTriggerParams{}
	}
	_, had := g.triggers[p.Key]
	g.triggers[p.Key] = p
	return sdk.UpsertTriggerResult{Trigger: sdk.TriggerSummary{Key: p.Key, Cron: p.Cron}, Created: !had}, nil
}

func (g *fakeGateway) DeleteTrigger(_ context.Context, p sdk.MutateTriggerParams) (sdk.DeleteTriggerResult, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	_, had := g.triggers[p.Key]
	delete(g.triggers, p.Key)
	return sdk.DeleteTriggerResult{Deleted: had}, nil
}

func (g *fakeGateway) triggerKeys() []string {
	g.mu.Lock()
	defer g.mu.Unlock()
	var out []string
	for k := range g.triggers {
		out = append(out, k)
	}
	return out
}

type fakeTopic struct {
	// cwd is where the session was opened; place is where its last message said to work.
	id, key, agent, title, cwd, changesDir, place string
	role                       sdk.ManagedTopicRole
	scopeID                    string
	visibility                 sdk.TopicVisibility
	finished                   *sdk.TopicFinishedSummary
	status                     *sdk.TopicStatus
	tools                      []string
	turns                      []*sdk.TopicTurnRecord
	replies                    map[int]string
	pending                    []sdk.TopicInboundMessage
	generation                 int
	bgTasks                    int
	bgUnknown                  bool
	busy                       bool
	paused                     bool
	takenOver                  bool
	stopCh                     chan struct{}
	queued                     []queuedTurn
}

type queuedTurn struct {
	turn   *sdk.TopicTurnRecord
	place  string
	text   string
	stopCh chan struct{}
}

type prompt struct{ topic, key, agent, model, text, grant string }

func newFakeGateway(t *testing.T, root string) *fakeGateway {
	return &fakeGateway{t: t, root: root, ledger: map[string]any{}, topics: map[string]*fakeTopic{}, byKey: map[string]string{},
		grants: map[string]sdk.ScopeGrant{}, receipts: map[string]sdk.WorkspaceExecReceipt{}, crashOn: map[string]int{}, crashed: make(chan string, 8)}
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
	dir := filepath.Join(g.root, p.Cwd)
	if err := g.checkGitMergeGrant(ctx, p, dir); err != nil {
		return sdk.WorkspaceGitResult{}, err
	}
	g.mu.Lock()
	g.gits++
	g.mu.Unlock()
	cmd := exec.CommandContext(ctx, "git", append([]string{"-c", "user.name=fleetherd", "-c", "user.email=fleetherd@local"}, p.Args...)...)
	cmd.Dir = dir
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
	g.mu.Lock()
	crash := g.gitCrash
	g.mu.Unlock()
	if crash != nil && code == 0 && crash(p.Args) {
		g.mu.Lock()
		g.gitCrash = nil
		g.mu.Unlock()
		g.crashed <- strings.Join(p.Args, " ")
		return sdk.WorkspaceGitResult{}, errConnClosed
	}
	return sdk.WorkspaceGitResult{ExitCode: &code, Stdout: stdout.String(), Stderr: stderr.String()}, nil
}

// checkGitMergeGrant mirrors the gateway's mergeArgv branch authorization rules:
//   - git merge --ff-only requires AllowCheckoutFastForward and a checked-out branch in TargetBranches (not BranchPrefixes).
//   - non-ff-only merges are forbidden at repo root and, when on a branch, require BranchPrefixes.
func (g *fakeGateway) checkGitMergeGrant(ctx context.Context, p sdk.WorkspaceGitParams, dir string) error {
	if len(p.Args) < 2 || p.Args[0] != "merge" || p.GrantID == "" {
		return nil
	}
	g.mu.Lock()
	gr, ok := g.grants[p.GrantID]
	g.mu.Unlock()
	if !ok || gr.Git == nil {
		return nil
	}
	isRoot := p.Cwd == "" || p.Cwd == "."
	isFFOnly := p.Args[1] == "--ff-only"
	symCmd := exec.CommandContext(ctx, "git", "symbolic-ref", "--short", "HEAD")
	symCmd.Dir = dir
	symOut, symErr := symCmd.Output()
	checkedOut := ""
	if symErr == nil {
		checkedOut = strings.TrimSpace(string(symOut))
	}
	if isFFOnly {
		if !gr.Git.AllowCheckoutFastForward {
			return sdk.NewRPCError(sdk.ErrCodePermissionDenied, "git checkout fast-forward is not authorized in grant", mustJSON(map[string]any{"reason": "git_checkout_ff_not_granted"}))
		}
		if checkedOut == "" {
			return sdk.NewRPCError(sdk.ErrCodePermissionDenied, "git checkout fast-forward requires a checked-out branch", mustJSON(map[string]any{"reason": "git_checkout_not_on_branch"}))
		}
		if !slicesContains(gr.Git.TargetBranches, checkedOut) {
			return sdk.NewRPCError(sdk.ErrCodePermissionDenied, fmt.Sprintf("git target branch %q is not authorized in grant", checkedOut), mustJSON(map[string]any{"reason": "git_ref_not_granted", "branch": checkedOut}))
		}
		return nil
	}
	if isRoot {
		return sdk.NewRPCError(sdk.ErrCodePermissionDenied, "git merge must run inside an isolated worktree, not the repository root", mustJSON(map[string]any{"reason": "git_merge_root_forbidden"}))
	}
	if checkedOut != "" && p.Args[1] != "--abort" && p.Args[1] != "--quit" {
		matched := false
		for _, pref := range gr.Git.BranchPrefixes {
			if strings.HasPrefix(checkedOut, pref) {
				matched = true
				break
			}
		}
		if !matched {
			return sdk.NewRPCError(sdk.ErrCodePermissionDenied, fmt.Sprintf("git branch %q is not authorized under branchPrefixes", checkedOut), mustJSON(map[string]any{"reason": "git_ref_not_granted", "branch": checkedOut}))
		}
	}
	return nil
}

func (g *fakeGateway) WorkspaceExec(ctx context.Context, p sdk.WorkspaceExecParams, _ ...sdk.CallOptions) (sdk.WorkspaceExecReceipt, error) {
	h := hashCommand(p.Command)
	g.mu.Lock()
	allowed := false
	for _, gr := range g.grants {
		if gr.GrantID != p.GrantID || gr.RevokedAt != 0 {
			continue
		}
		switch p.Kind {
		case sdk.WorkspaceExecPrepare:
			allowed = slicesContains(gr.CommandHashes.Prepare, h)
		case sdk.WorkspaceExecCheck:
			allowed = slicesContains(gr.CommandHashes.Check, h)
		case sdk.WorkspaceExecPost:
			allowed = slicesContains(gr.CommandHashes.Post, h)
		}
	}
	if p.ExecID != "" {
		if _, dup := g.receipts[p.ExecID]; dup {
			g.mu.Unlock()
			return sdk.WorkspaceExecReceipt{}, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "duplicate execId", mustJSON(map[string]any{"reason": "duplicate_exec_id"}))
		}
	}
	g.execs = append(g.execs, p.Command)
	if p.Kind == sdk.WorkspaceExecCheck {
		g.checkExecs = append(g.checkExecs, p)
	}
	if strings.Contains(p.Command, " tag ") {
		g.tags++
	}
	hook := g.execHook
	g.mu.Unlock()
	if !allowed {
		return sdk.WorkspaceExecReceipt{}, sdk.NewRPCError(sdk.ErrCodePermissionDenied, "command not approved", mustJSON(map[string]any{"reason": "command_not_granted"}))
	}
	if hook != nil {
		if rec, err, handled := hook(p); handled {
			if p.ExecID != "" && rec.ExecID != "" {
				g.mu.Lock()
				g.receipts[p.ExecID] = rec
				g.mu.Unlock()
			}
			return rec, err
		}
	}
	cmd := exec.CommandContext(ctx, "sh", "-c", p.Command)
	cmd.Dir = filepath.Join(g.root, p.Cwd)
	out, err := cmd.CombinedOutput()
	code := 0
	status := sdk.WorkspaceExecStatusCompleted
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		code = exit.ExitCode()
		status = sdk.WorkspaceExecStatusFailed
	} else if err != nil {
		status = sdk.WorkspaceExecStatusSpawnError
		rec := sdk.WorkspaceExecReceipt{ExecID: p.ExecID, Kind: p.Kind, CommandHash: h, Status: status, SpawnError: err.Error()}
		if p.ExecID != "" {
			g.mu.Lock()
			g.receipts[p.ExecID] = rec
			g.mu.Unlock()
		}
		return rec, nil
	}
	rec := sdk.WorkspaceExecReceipt{ExecID: p.ExecID, Kind: p.Kind, CommandHash: h, Status: status, ExitCode: &code, Tail: string(out), Bytes: int64(len(out))}
	if p.ExecID != "" {
		g.mu.Lock()
		g.receipts[p.ExecID] = rec
		g.mu.Unlock()
	}
	return rec, nil
}

func (g *fakeGateway) WorkspaceExecReceipt(_ context.Context, p sdk.WorkspaceExecReceiptParams, _ ...sdk.CallOptions) (sdk.WorkspaceExecReceipt, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.receiptHit != nil {
		select {
		case g.receiptHit <- p.ExecID:
		default:
		}
	}
	if rec, ok := g.receipts[p.ExecID]; ok {
		return rec, nil
	}
	return sdk.WorkspaceExecReceipt{}, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "exec not found", mustJSON(map[string]any{"reason": "exec_not_found"}))
}

func hashList(cmds []string) []string {
	if len(cmds) == 0 {
		return nil
	}
	out := make([]string, len(cmds))
	for i, c := range cmds {
		out[i] = hashCommand(c)
	}
	return out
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
	g.asks = append(g.asks, p)
	if p.ApprovalToken == "" && p.SessionCallToken == "" {
		return sdk.RequestScopeGrantResult{}, sdk.NewRPCError(sdk.ErrCodePermissionDenied, "no approval", nil)
	}
	gr := sdk.ScopeGrant{GrantID: fmt.Sprintf("grant-%d", len(g.grants)+1), ScopeID: p.ScopeID, Host: "local", Roots: p.Roots, Agents: p.Agents,
		Purposes: p.Purposes, Git: p.Git}
	if p.Commands != nil {
		gr.CommandHashes.Prepare = hashList(p.Commands.Prepare)
		gr.CommandHashes.Check = hashList(p.Commands.Check)
		gr.CommandHashes.Post = hashList(p.Commands.Post)
	}
	g.grants[gr.GrantID] = gr
	return sdk.RequestScopeGrantResult{Grant: gr}, nil
}

func (g *fakeGateway) GetScopeGrant(_ context.Context, p sdk.GetScopeGrantParams) (sdk.GetScopeGrantResult, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if gr, ok := g.grants[p.GrantID]; ok {
		return sdk.GetScopeGrantResult{Grant: gr}, nil
	}
	for n := len(g.grants); n > 0 && p.GrantID == ""; n-- {
		if gr := g.grants[fmt.Sprintf("grant-%d", n)]; gr.ScopeID == p.ScopeID {
			return sdk.GetScopeGrantResult{Grant: gr}, nil
		}
	}
	return sdk.GetScopeGrantResult{}, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "grant not found", nil)
}

func (g *fakeGateway) OpenWorkSession(_ context.Context, p sdk.OpenWorkSessionParams, _ ...sdk.CallOptions) (sdk.OpenWorkSessionResult, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.openHook != nil {
		hook := g.openHook
		g.mu.Unlock()
		err := hook(p)
		g.mu.Lock()
		if err != nil {
			return sdk.OpenWorkSessionResult{}, err
		}
	}
	if old, ok := g.ledger["open:"+p.OperationID]; ok {
		return old.(sdk.OpenWorkSessionResult), nil
	}
	if len(g.allowedTools) > 0 {
		for _, name := range p.Tools {
			if !g.allowedTools[name] {
				return sdk.OpenWorkSessionResult{}, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "undeclared bound tool "+name, nil)
			}
		}
	}
	var res sdk.OpenWorkSessionResult
	if id, ok := g.byKey[p.Key]; ok {
		if p.ChangesDir != "" {
			g.topics[id].changesDir = p.ChangesDir
		}
		res = sdk.OpenWorkSessionResult{Topic: g.summary(g.topics[id])}
	} else {
		g.opens++
		tp := &fakeTopic{id: fmt.Sprintf("topic-%d", g.opens), key: p.Key, role: sdk.ManagedTopicRoleWork, scopeID: p.ScopeID,
			agent: p.AgentID, cwd: p.Cwd, changesDir: p.ChangesDir, tools: p.Tools, replies: map[int]string{}}
		g.topics[tp.id], g.byKey[p.Key] = tp, tp.id
		res = sdk.OpenWorkSessionResult{Topic: g.summary(tp), Created: true}
	}
	g.remember("open:"+p.OperationID, res)
	return res, g.maybeCrash("open", g.opens)
}

func (g *fakeGateway) EnsureTopic(_ context.Context, p sdk.EnsureTopicParams, _ ...sdk.CallOptions) (sdk.EnsureTopicResult, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.ensureHook != nil {
		hook := g.ensureHook
		g.mu.Unlock()
		err := hook(p)
		g.mu.Lock()
		if err != nil {
			return sdk.EnsureTopicResult{}, err
		}
	}
	if old, ok := g.ledger["ensure:"+p.OperationID]; ok {
		return old.(sdk.EnsureTopicResult), nil
	}
	if len(g.allowedTools) > 0 {
		for _, name := range p.Tools {
			if !g.allowedTools[name] {
				return sdk.EnsureTopicResult{}, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "undeclared bound tool "+name, nil)
			}
		}
	}
	var res sdk.EnsureTopicResult
	if id, ok := g.byKey[p.Key]; ok {
		tp := g.topics[id]
		if tp.role != sdk.ManagedTopicRolePrimary {
			return sdk.EnsureTopicResult{}, sdk.NewRPCError(sdk.ErrCodeInvalidParams, fmt.Sprintf("key %q is already bound to a work session", p.Key), nil)
		}
		tp.agent = p.AgentID
		if p.Title != "" {
			tp.title = p.Title
		}
		if p.Tools != nil {
			tp.tools = p.Tools
		}
		if p.ScopeID != "" {
			tp.scopeID = p.ScopeID
		}
		res = sdk.EnsureTopicResult{Topic: g.summary(tp), Created: false}
	} else {
		g.opens++
		tp := &fakeTopic{id: fmt.Sprintf("topic-%d", g.opens), key: p.Key, role: sdk.ManagedTopicRolePrimary, scopeID: p.ScopeID,
			agent: p.AgentID, title: p.Title, cwd: p.Cwd, tools: p.Tools, replies: map[int]string{}}
		g.topics[tp.id], g.byKey[p.Key] = tp, tp.id
		res = sdk.EnsureTopicResult{Topic: g.summary(tp), Created: true}
	}
	g.remember("ensure:"+p.OperationID, res)
	return res, g.maybeCrash("ensure", g.opens)
}

func (g *fakeGateway) pushInbound(topicID, sender, text string) sdk.TopicInboundMessage {
	g.mu.Lock()
	defer g.mu.Unlock()
	tp := g.topics[topicID]
	nowFn := g.now
	if nowFn == nil {
		nowFn = time.Now
	}
	inb := sdk.TopicInboundMessage{
		InboundID: fmt.Sprintf("inb-%d", len(tp.pending)+1),
		TopicID:   topicID,
		Text:      text,
		Sender:    sender,
		Platform:  "web",
		Channel:   "main",
		MessageID: fmt.Sprintf("msg-%d", len(tp.pending)+1),
		At:        nowFn().UnixMilli(),
		Source:    "user",
	}
	tp.pending = append(tp.pending, inb)
	return inb
}

func (g *fakeGateway) summary(tp *fakeTopic) sdk.TopicSummary {
	bg := tp.bgTasks
	role := tp.role
	if role == "" {
		role = sdk.ManagedTopicRoleWork
	}
	status := sdk.TopicControlStatusActive
	if tp.takenOver {
		status = sdk.TopicControlStatusTakenOver
	} else if tp.paused {
		status = sdk.TopicControlStatusPaused
	}
	var bgPtr *int
	if !tp.bgUnknown || bg > 0 {
		bgPtr = &bg
	}
	return sdk.TopicSummary{TopicID: tp.id, Key: tp.key, Role: role, AgentID: tp.agent, Cwd: tp.cwd, Busy: tp.busy, BackgroundTasks: bgPtr, Generation: tp.generation, ControlStatus: status}
}

func (g *fakeGateway) ResetTopicSession(_ context.Context, p sdk.ResetTopicSessionParams, _ ...sdk.CallOptions) (sdk.ResetTopicSessionResult, error) {
	g.mu.Lock()
	if p.OperationID != "" {
		if old, ok := g.ledger["reset:"+p.OperationID]; ok {
			g.mu.Unlock()
			return old.(sdk.ResetTopicSessionResult), nil
		}
	}
	tp := g.topics[p.TopicID]
	if tp == nil {
		g.mu.Unlock()
		return sdk.ResetTopicSessionResult{}, sdk.NewRPCError(sdk.ErrCodePermissionDenied, "not owner", nil)
	}
	if tp.busy || tp.bgTasks > 0 {
		g.mu.Unlock()
		return sdk.ResetTopicSessionResult{}, sdk.NewRPCError(sdk.ErrCodePermissionDenied, "topic is busy", json.RawMessage(`{"reason":"topic_busy"}`))
	}
	hook := g.resetHook
	g.mu.Unlock()
	if hook != nil {
		if err := hook(p); err != nil {
			return sdk.ResetTopicSessionResult{}, err
		}
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	tp.generation++
	g.resets = append(g.resets, p)
	res := sdk.ResetTopicSessionResult{
		Topic:      g.summary(tp),
		Generation: tp.generation,
		SessionID:  fmt.Sprintf("sess-%s-g%d", tp.id, tp.generation),
	}
	if p.OperationID != "" {
		g.remember("reset:"+p.OperationID, res)
	}
	return res, nil
}

func (g *fakeGateway) PostCard(_ context.Context, p sdk.PostCardParams) (sdk.PostCardResult, error) {
	g.mu.Lock()
	if p.OperationID != "" {
		if old, ok := g.ledger["card:"+p.OperationID]; ok {
			g.mu.Unlock()
			return old.(sdk.PostCardResult), nil
		}
	}
	hook := g.cardHook
	g.mu.Unlock()
	if hook != nil {
		if err := hook(p); err != nil {
			return sdk.PostCardResult{}, err
		}
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	g.cards = append(g.cards, p)
	res := sdk.PostCardResult{
		Card: sdk.CardSummary{
			CardID:   fmt.Sprintf("crd_%d", len(g.cards)),
			PluginID: "iteration",
			TopicID:  p.TopicID,
			Title:    p.Title,
			State:    sdk.CardStateOpen,
		},
		Created: true,
	}
	if p.OperationID != "" {
		g.remember("card:"+p.OperationID, res)
	}
	return res, nil
}

func (g *fakeGateway) SendTopicMessage(_ context.Context, p sdk.SendTopicMessageParams, _ ...sdk.CallOptions) (sdk.SendTopicMessageResult, error) {
	g.mu.Lock()
	g.sendCalls = append(g.sendCalls, p)
	if g.sendHook != nil {
		hook := g.sendHook
		g.mu.Unlock()
		if err := hook(p); err != nil {
			return sdk.SendTopicMessageResult{}, err
		}
		g.mu.Lock()
	}
	if old, ok := g.ledger["send:"+p.OperationID]; ok {
		g.mu.Unlock()
		return old.(sdk.SendTopicMessageResult), nil
	}
	tp := g.topics[p.TopicID]
	if tp == nil {
		g.mu.Unlock()
		return sdk.SendTopicMessageResult{}, sdk.NewRPCError(sdk.ErrCodePermissionDenied, "not owner", nil)
	}
	if tp.paused {
		g.mu.Unlock()
		return sdk.SendTopicMessageResult{}, sdk.NewRPCError(sdk.ErrCodePermissionDenied, "topic is paused", json.RawMessage(`{"reason":"control_blocked"}`))
	}
	if gr, ok := g.grants[p.GrantID]; g.strictGrants && tp.role == sdk.ManagedTopicRoleWork && p.InboundID == "" && (!ok || !slicesContains(gr.Agents, tp.agent)) {
		g.mu.Unlock()
		return sdk.SendTopicMessageResult{}, sdk.NewRPCError(sdk.ErrCodePermissionDenied, "grant "+p.GrantID+" does not name "+tp.agent, nil)
	}
	text := p.Text
	source := "plugin"
	if p.InboundID != "" {
		found := false
		for i := range tp.pending {
			if tp.pending[i].InboundID == p.InboundID {
				found = true
				if tp.pending[i].Consumed {
					res := sdk.SendTopicMessageResult{TopicID: tp.id, TurnID: "dedup-" + p.InboundID, Status: "deduplicated", Deduplicated: true}
					g.mu.Unlock()
					return res, nil
				}
				tp.pending[i].Consumed = true
				text = tp.pending[i].Text
				source = "user"
				break
			}
		}
		if !found {
			g.mu.Unlock()
			return sdk.SendTopicMessageResult{}, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "unknown inboundId "+p.InboundID, nil)
		}
	}
	g.sends++
	g.live++
	g.maxLive = max(g.maxLive, g.live)
	seq := len(tp.turns) + 1
	nowFn := g.now
	if nowFn == nil {
		nowFn = time.Now
	}
	turn := &sdk.TopicTurnRecord{TurnID: fmt.Sprintf("turn-%s-%d", tp.id, seq), TopicID: tp.id, AgentID: tp.agent, Source: source,
		Status: sdk.TopicTurnStatusRunning, StartedAt: nowFn().UnixMilli(), TurnSeq: seq}
	tp.turns = append(tp.turns, turn)
	stopCh := make(chan struct{})
	if p.ChangesDir != "" {
		tp.changesDir = p.ChangesDir
	}
	g.prompts = append(g.prompts, prompt{topic: tp.id, key: tp.key, agent: p.AgentID, model: p.Model, text: text, grant: p.GrantID})
	if m := placeRe.FindStringSubmatch(text); m != nil {
		tp.place = m[1]
	} else if tp.place == "" {
		tp.place = tp.cwd
	}
	place := tp.place
	wasBusy := tp.busy
	status := "started"
	if p.Queue && wasBusy {
		status = "queued"
		tp.queued = append(tp.queued, queuedTurn{turn: turn, place: place, text: text, stopCh: stopCh})
	} else {
		tp.busy = true
		tp.stopCh = stopCh
	}
	res := sdk.SendTopicMessageResult{TopicID: tp.id, TurnID: turn.TurnID, Status: status}
	g.remember("send:"+p.OperationID, res)
	crash := g.maybeCrash("send", g.sends)
	g.mu.Unlock()
	if status != "queued" {
		go g.runTurn(tp, queuedTurn{turn: turn, place: place, text: text, stopCh: stopCh})
	}
	return res, crash
}

func (g *fakeGateway) runTurn(tp *fakeTopic, item queuedTurn) {
	for {
		g.mu.Lock()
		agent, hold := g.agent, g.holdTurn
		nowFn := g.now
		if nowFn == nil {
			nowFn = time.Now
		}
		g.mu.Unlock()
		stopped := false
		if hold != nil {
			select {
			case <-hold:
			case <-item.stopCh:
				stopped = true
			}
		}
		var reply string
		var err error
		if !stopped {
			reply, err = agent(tp.id, item.place, item.text)
		}
		g.mu.Lock()
		if tp.stopCh == item.stopCh {
			tp.stopCh = nil
		}
		if stopped {
			item.turn.Status, item.turn.EndedAt, item.turn.Error = sdk.TopicTurnStatusStopped, nowFn().UnixMilli(), "paused by plugin"
		} else {
			item.turn.Status, item.turn.EndedAt = sdk.TopicTurnStatusDone, nowFn().UnixMilli()
			if err != nil {
				item.turn.Status, item.turn.Error = sdk.TopicTurnStatusFailed, err.Error()
				var te *turnErr
				if errors.As(err, &te) && te.reason != "" {
					item.turn.FailureReason = te.reason
				}
			}
		}
		if g.usage != nil {
			item.turn.Usage = g.usage(tp.id, tp.agent, item.turn.TurnSeq)
		}
		bg := tp.bgTasks
		item.turn.BackgroundTasks = &bg
		tp.replies[item.turn.TurnSeq] = reply
		g.live--
		sink := g.sink
		rec := *item.turn
		var next *queuedTurn
		if len(tp.queued) > 0 {
			q := tp.queued[0]
			tp.queued = tp.queued[1:]
			tp.stopCh = q.stopCh
			next = &q
		} else {
			tp.busy = false
		}
		g.mu.Unlock()
		if sink != nil {
			sink(fmt.Sprintf("evt-%s-%d", tp.id, rec.TurnSeq), rec)
		}
		if next == nil {
			return
		}
		item = *next
	}
}

func (g *fakeGateway) ControlTopic(_ context.Context, p sdk.ControlTopicParams, _ ...sdk.CallOptions) (sdk.ControlTopicResult, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if old, ok := g.ledger["control:"+p.OperationID]; ok {
		return old.(sdk.ControlTopicResult), nil
	}
	tp := g.topics[p.TopicID]
	if tp == nil {
		return sdk.ControlTopicResult{}, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "no such topic", nil)
	}
	g.controls = append(g.controls, p)
	changed := false
	switch p.Action {
	case sdk.TopicControlActionPause:
		if tp.takenOver {
			return sdk.ControlTopicResult{}, sdk.NewRPCError(sdk.ErrCodePermissionDenied, "topic is taken over", nil)
		}
		if !tp.paused {
			tp.paused = true
			changed = true
		}
		if tp.stopCh != nil {
			close(tp.stopCh)
			tp.stopCh = nil
		}
	case sdk.TopicControlActionResume:
		if tp.takenOver {
			return sdk.ControlTopicResult{}, sdk.NewRPCError(sdk.ErrCodePermissionDenied, "topic is taken over", nil)
		}
		if tp.paused {
			tp.paused = false
			changed = true
		}
	case sdk.TopicControlActionTakeover:
		if !tp.takenOver {
			tp.takenOver = true
			tp.paused = false
			changed = true
		}
		if tp.stopCh != nil {
			close(tp.stopCh)
			tp.stopCh = nil
		}
	case sdk.TopicControlActionHandback:
		if !tp.takenOver {
			return sdk.ControlTopicResult{}, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "not taken over", mustJSON(map[string]any{"reason": "invalid_transition"}))
		}
		tp.takenOver = false
		changed = true
	default:
		return sdk.ControlTopicResult{}, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "unknown action", nil)
	}
	res := sdk.ControlTopicResult{Changed: changed, Topic: g.summary(tp)}
	g.remember("control:"+p.OperationID, res)
	return res, nil
}

func (g *fakeGateway) SetTopicVisibility(_ context.Context, p sdk.SetTopicVisibilityParams, _ ...sdk.CallOptions) (sdk.SetTopicVisibilityResult, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if old, ok := g.ledger["vis:"+p.OperationID]; ok {
		return old.(sdk.SetTopicVisibilityResult), nil
	}
	tp := g.topics[p.TopicID]
	if tp == nil {
		return sdk.SetTopicVisibilityResult{}, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "no such topic", json.RawMessage(`{"reason":"topic_not_found"}`))
	}
	if g.visErr != nil {
		if err := g.visErr(p); err != nil {
			return sdk.SetTopicVisibilityResult{}, err
		}
	}
	g.visCalls = append(g.visCalls, p)
	changed := tp.visibility != p.Visibility
	tp.visibility = p.Visibility
	if p.Visibility == sdk.TopicVisibilityCollapsed && p.Finished != nil {
		fin := *p.Finished
		tp.finished = &fin
	} else if p.Visibility == sdk.TopicVisibilityVisible {
		tp.finished = nil
	}
	res := sdk.SetTopicVisibilityResult{TopicID: p.TopicID, Visibility: p.Visibility, Changed: changed}
	g.ledger["vis:"+p.OperationID] = res
	return res, nil
}

func (g *fakeGateway) SetTopicStatus(_ context.Context, p sdk.SetTopicStatusParams, _ ...sdk.CallOptions) (sdk.SetTopicStatusResult, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	tp := g.topics[p.TopicID]
	if tp == nil {
		return sdk.SetTopicStatusResult{}, sdk.NewRPCError(sdk.ErrCodePermissionDenied, "topic is not owned by this plugin", json.RawMessage(`{"reason":"not_topic_owner"}`))
	}
	if g.statusErr != nil {
		if err := g.statusErr(p); err != nil {
			return sdk.SetTopicStatusResult{}, err
		}
	}
	g.statusCalls = append(g.statusCalls, p)
	var next *sdk.TopicStatus
	if p.Text != nil {
		s := sdk.TopicStatus{Text: *p.Text}
		if p.Tooltip != nil {
			tip := *p.Tooltip
			s.Tooltip = &tip
		}
		next = &s
	}
	tp.status = next
	return sdk.SetTopicStatusResult{TopicID: p.TopicID, Status: next, Changed: true}, nil
}

func (g *fakeGateway) Notify(_ context.Context, p sdk.NotifyParams) (sdk.NotifyResult, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.notifyHook != nil {
		if err := g.notifyHook(p); err != nil {
			return sdk.NotifyResult{}, err
		}
	}
	if prev, ok := g.ledger["notify:"+p.OperationID]; ok {
		return prev.(sdk.NotifyResult), nil
	}
	g.notifyCalls = append(g.notifyCalls, p)
	res := sdk.NotifyResult{OK: true, ID: p.ID, Pushed: p.Push == nil || *p.Push}
	g.ledger["notify:"+p.OperationID] = res
	return res, nil
}

func (g *fakeGateway) notifiedCalls() []sdk.NotifyParams {
	g.mu.Lock()
	defer g.mu.Unlock()
	return append([]sdk.NotifyParams(nil), g.notifyCalls...)
}

func (g *fakeGateway) controlCalls() []sdk.ControlTopicParams {
	g.mu.Lock()
	defer g.mu.Unlock()
	return append([]sdk.ControlTopicParams(nil), g.controls...)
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
	for _, inb := range tp.pending {
		if !inb.Consumed {
			res.PendingInbound = append(res.PendingInbound, inb)
		}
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
	if g.unavailable {
		return sdk.GetTopicTurnResult{Turn: &turn, FullReplyStatus: sdk.TopicFullReplyStatusUnavailable}, nil
	}
	status := sdk.TopicFullReplyStatusComplete
	if reply == "" {
		status = sdk.TopicFullReplyStatusEmpty
	}
	return sdk.GetTopicTurnResult{Turn: &turn, FullReplyStatus: status, FullReply: &reply}, nil
}

func (g *fakeGateway) GetAgentsHealth(_ context.Context, p sdk.GetAgentsHealthParams) (sdk.GetAgentsHealthResult, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	var out sdk.GetAgentsHealthResult
	for _, id := range p.AgentIDs {
		if rec, ok := g.healthRec[id]; ok {
			rec.AgentID = id
			out.Agents = append(out.Agents, rec)
			continue
		}
		a := sdk.AgentAvailabilityAvailable
		if g.down[id] {
			a = sdk.AgentAvailabilityUnavailable
		}
		out.Agents = append(out.Agents, sdk.AgentHealthRecord{AgentID: id, Availability: a})
	}
	return out, nil
}

type turnErr struct {
	reason string
	msg    string
}

func (e *turnErr) Error() string { return e.msg }

func (g *fakeGateway) setHealth(recs ...sdk.AgentHealthRecord) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.healthRec == nil {
		g.healthRec = map[string]sdk.AgentHealthRecord{}
	}
	for _, r := range recs {
		g.healthRec[r.AgentID] = r
	}
}

func (g *fakeGateway) clearHealth(ids ...string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if len(ids) == 0 {
		g.healthRec = nil
		return
	}
	for _, id := range ids {
		delete(g.healthRec, id)
	}
}

func (g *fakeGateway) setDown(agents ...string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.down = map[string]bool{}
	for _, a := range agents {
		g.down[a] = true
	}
}

func (g *fakeGateway) agentOf(topic string) string {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.topics[topic].agent
}

func (g *fakeGateway) counts() (opens, sends, maxLive, tags int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.opens, g.sends, g.maxLive, g.tags
}

// placeRe finds where a message says to work: the place a scripted session works in, as an agent reading it would.
var placeRe = regexp.MustCompile(`(?:Make your changes in|Your work is still in|checked out, detached, at|checked out at) (\S+) `)

// cwds are where the sessions were opened; places, where their messages said to work.
func (g *fakeGateway) cwds() (cwds, places []string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	for _, tp := range g.topics {
		cwds, places = append(cwds, tp.cwd), append(places, tp.place)
	}
	return cwds, places
}

// changesDirs returns each topic's (changesDir, place) pair for verifying turn-changes directory marking.
func (g *fakeGateway) changesDirs() [][2]string {
	g.mu.Lock()
	defer g.mu.Unlock()
	var out [][2]string
	for _, tp := range g.topics {
		out = append(out, [2]string{tp.changesDir, tp.place})
	}
	return out
}

func (g *fakeGateway) WorkspaceStat(_ context.Context, p sdk.WorkspaceStatParams, _ ...sdk.CallOptions) (sdk.WorkspaceStatResult, error) {
	fi, err := os.Stat(g.abs(p.Path))
	if errors.Is(err, os.ErrNotExist) {
		return sdk.WorkspaceStatResult{}, nil
	} else if err != nil {
		return sdk.WorkspaceStatResult{}, err
	}
	dir, size := fi.IsDir(), fi.Size()
	res := sdk.WorkspaceStatResult{Exists: true, Dir: &dir, Size: &size}
	if p.IncludeSHA256 && !dir {
		b, _ := os.ReadFile(g.abs(p.Path))
		sum := sha256.Sum256(b)
		res.SHA256 = hex.EncodeToString(sum[:])
	}
	return res, nil
}

func (g *fakeGateway) WorkspaceReadFile(_ context.Context, p sdk.WorkspaceReadFileParams, _ ...sdk.CallOptions) (sdk.WorkspaceReadFileResult, error) {
	b, err := os.ReadFile(g.abs(p.Path))
	if err != nil {
		return sdk.WorkspaceReadFileResult{}, sdk.NewRPCError(sdk.ErrCodeInvalidParams, err.Error(), nil)
	}
	if p.MaxBytes > 0 && len(b) > p.MaxBytes {
		b = b[:p.MaxBytes]
	}
	return sdk.WorkspaceReadFileResult{Content: string(b), Size: int64(len(b))}, nil
}

func (g *fakeGateway) WorkspaceWriteFile(_ context.Context, p sdk.WorkspaceWriteFileParams, _ ...sdk.CallOptions) (sdk.WorkspaceWriteFileResult, error) {
	if strings.Contains(g.abs(p.Path), "/.git/") {
		return sdk.WorkspaceWriteFileResult{}, sdk.NewRPCError(sdk.ErrCodePermissionDenied, "git dir", nil)
	}
	_, err := os.Stat(g.abs(p.Path))
	if p.Expect.Missing && err == nil {
		return sdk.WorkspaceWriteFileResult{}, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "exists", nil)
	}
	g.mu.Lock()
	g.writes = append(g.writes, p.Path)
	g.mu.Unlock()
	return sdk.WorkspaceWriteFileResult{Size: int64(len(p.Content))}, os.WriteFile(g.abs(p.Path), []byte(p.Content), 0o644)
}

func (g *fakeGateway) WorkspaceMkdirp(_ context.Context, p sdk.WorkspacePathParams, _ ...sdk.CallOptions) (sdk.WorkspaceMkdirpResult, error) {
	return sdk.WorkspaceMkdirpResult{Created: true}, os.MkdirAll(g.abs(p.Path), 0o755)
}

func (g *fakeGateway) abs(p string) string {
	if filepath.IsAbs(p) {
		return p
	}
	return filepath.Join(g.root, p)
}

func (g *fakeGateway) sent() []prompt {
	g.mu.Lock()
	defer g.mu.Unlock()
	return append([]prompt(nil), g.prompts...)
}

func (g *fakeGateway) topic(id string) fakeTopic {
	g.mu.Lock()
	defer g.mu.Unlock()
	return *g.topics[id]
}

// committer is an executor with no tools: it writes one file in its working directory, commits it, and says so.
func committer(_, cwd, prompt string) (string, error) {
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
