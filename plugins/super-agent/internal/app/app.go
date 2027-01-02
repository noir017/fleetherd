package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/super-agent/internal/config"
	"github.com/noir017/fleetherd/plugins/super-agent/internal/store"
)

const (
	PluginID        = "super-agent"
	PluginVersion   = "0.1.0"
	PrimaryTopicKey = "main"
)

var appBootSeq atomic.Int64

// RequiredCapabilities are capabilities super-agent must have to operate.
var RequiredCapabilities = []string{
	sdk.CapabilitySessionsActions,
	sdk.CapabilityInstructionsManage,
}

// OptionalCapabilities are capabilities super-agent uses when granted.
var OptionalCapabilities = []string{
	sdk.CapabilityTopicsManage,
	sdk.CapabilityTopicsStop,
	sdk.CapabilityAgentsHealth,
	sdk.CapabilityUIEntries,
	sdk.CapabilityUiCards,
	sdk.CapabilityEventsSubscribe,
	sdk.CapabilityOperationsQuery,
	sdk.CapabilityTriggersManage,
}

// App coordinates the Super Agent plugin lifecycle, SQLite store, pinned primary topic, and session actions.
type App struct {
	stderr io.Writer

	mu            sync.RWMutex
	plugin        *sdk.Plugin
	st            *store.Store
	cfg           config.Config
	cfgApplied    bool
	fallbackAgent string
	primaryTopic  *sdk.TopicSummary
	instructions  sdk.ActiveInstructionsView
	bootID        string
	ensureSeq     atomic.Int64
	readyOnce     sync.Once
	readyCh       chan struct{}
	stopOnce      sync.Once
	stopCh        chan struct{}
	earlyTurnEnds map[string]sdk.TopicTurnRecord

	cfgSyncMu sync.Mutex
	patrolMu  sync.Mutex
	patrolRunning atomic.Bool
	watchMu   sync.Mutex

	primaryRetryMu   sync.Mutex
	primaryRetryOn   bool
	primaryRetryBase time.Duration
	notifyFlushMu    sync.Mutex
	noticeWait       time.Duration

	primaryInboundMu  sync.Mutex
	primaryDispatched map[string]bool

	dutyMu          sync.Mutex
	dutyTopicID     string
	dutyBusy        bool
	dutyActiveBatch string
	dutyBatchCount  int
	pausedAll       bool
	dutyControl     string
	patrolTriggerID string
	archiveTriggerArmed bool
	archiveTriggerCron  string

	presenceMu sync.Mutex
}

// New constructs a Super Agent application instance.
func New(stderr io.Writer) *App {
	if stderr == nil {
		stderr = os.Stderr
	}
	bootN := appBootSeq.Add(1)
	return &App{
		stderr:        stderr,
		cfg:           config.Defaults(),
		bootID:        fmt.Sprintf("%x-%d", time.Now().UnixNano(), bootN),
		readyCh:       make(chan struct{}),
		stopCh:        make(chan struct{}),
		noticeWait:    noticeRelayWait,
		earlyTurnEnds: make(map[string]sdk.TopicTurnRecord),
	}
}

// Handlers returns the top-level JSON-RPC handlers registered before RunStdio starts.
func (a *App) Handlers() map[string]sdk.Handler {
	return map[string]sdk.Handler{
		"settings.changed":     a.handleSettingsChanged,
		sdk.MethodSessionsCall: a.handleSessionCall,
		sdk.MethodUIAction:     a.handleUIAction,
		sdk.MethodEventsDeliver: a.handleEventsDeliver,
	}
}

func (a *App) sessionActionMap() map[string]sdk.SessionActionHandler {
	return map[string]sdk.SessionActionHandler{
		"status":               a.actionStatus,
		"roles":                a.actionRoles,
		"records.upsert":       a.actionRecordsUpsert,
		"records.list":         a.actionRecordsList,
		"records.get":          a.actionRecordsGet,
		"cursors.set":          a.actionCursorsSet,
		"cursors.get":          a.actionCursorsGet,
		"cursors.list":         a.actionCursorsList,
		"receipts.record":      a.actionReceiptsRecord,
		"receipts.list":        a.actionReceiptsList,
		"instructions.status":  a.actionInstructionsStatus,
		"instructions.propose": a.actionInstructionsPropose,
		"tasks.delegate":       a.actionTasksDelegate,
		"watch.add":            a.actionWatchAdd,
		"watch.remove":         a.actionWatchRemove,
		"watch.toggle":         a.actionWatchToggle,
		"watch.list":           a.actionWatchList,
		"watch.get":            a.actionWatchGet,
		"watch.check":          a.actionWatchCheck,
		"messages.deliver":     a.actionMessagesDeliver,
		"work.start":           a.actionWorkStart,
		"work.send":            a.actionWorkSend,
		"work.list":            a.actionWorkList,
		"work.get":             a.actionWorkGet,
		"work.pause":           a.actionWorkPause,
		"work.resume":          a.actionWorkResume,
		"work.terminate":       a.actionWorkTerminate,
		"work.pause_all":       a.actionWorkPauseAll,
		"work.resume_all":      a.actionWorkResumeAll,
		"work.complete":        a.actionWorkComplete,
		"work.archive":         a.actionWorkArchive,
		"work.sweep_archive":   a.actionWorkSweepArchive,
		"work.reopen":          a.actionWorkReopen,
		"work.reconcile":       a.actionWorkReconcile,
		"history.read_batch":   a.actionHistoryReadBatch,
		"session.rotate":       a.actionSessionRotate,
		"duty.status":          a.actionDutyStatus,
		"duty.patrol":          a.actionDutyPatrol,
		"duty.drain":           a.actionDutyDrain,
		"duty.notify":          a.actionDutyNotify,
		"duty.intervene":       a.actionDutyIntervene,
		"duty.briefing":        a.actionDutyBriefing,
		"review.schedule":      a.actionReviewSchedule,
		"review.reschedule":    a.actionReviewReschedule,
		"review.cancel":        a.actionReviewCancel,
		"review.list":          a.actionReviewList,
		"collab.policy.set":      a.actionCollabPolicySet,
		"collab.policy.get":      a.actionCollabPolicyGet,
		"collab.policy.list":     a.actionCollabPolicyList,
		"collab.check":           a.actionCollabCheck,
		"collab.action.queue":    a.actionCollabActionQueue,
		"collab.action.list":     a.actionCollabActionList,
		"collab.action.take":     a.actionCollabActionTake,
		"collab.action.complete": a.actionCollabActionComplete,
		"source.snapshot.record": a.actionSourceSnapshotRecord,
		"source.snapshot.get":    a.actionSourceSnapshotGet,
		"source.ingest":          a.actionSourceIngest,
		"permission.list":        a.actionPermissionList,
		"permission.decide":      a.actionPermissionDecide,
		"presence.status":        a.actionPresenceStatus,
		"handover.check":         a.actionHandoverCheck,
		"topics.stop":            a.actionTopicsStop,
	}
}

func (a *App) handleSessionCall(ctx context.Context, raw json.RawMessage) (any, error) {
	a.waitReady(ctx)
	req, err := sdk.ParseSessionCallRequest(raw)
	if err != nil {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, err.Error(), nil)
	}
	h := a.sessionActionMap()[req.Action]
	if h == nil {
		return nil, sdk.NewRPCError(sdk.ErrCodeMethodNotFound, fmt.Sprintf("session action not found: %s", req.Action), nil)
	}
	return h(ctx, req.Params, req.Context)
}

// Start initializes the SQLite database, loads active instructions, and ensures the pinned primary topic.
func (a *App) Start(ctx context.Context, p *sdk.Plugin) {
	defer a.readyOnce.Do(func() { close(a.readyCh) })
	a.mu.Lock()
	a.plugin = p
	a.mu.Unlock()

	if cfg, err := config.ParseInitJSON(p.Config()); err == nil {
		a.applyConfig(cfg, true)
	} else {
		a.logf("initial config parse failed (using defaults): %v", err)
	}

	dataDir, ok := p.DataDir()
	if !ok || strings.TrimSpace(dataDir) == "" {
		dataDir = filepath.Join(os.TempDir(), "fleetherd-super-agent")
	}
	dbPath := filepath.Join(dataDir, "super-agent.db")
	st, err := store.Open(dbPath)
	if err != nil {
		a.logf("open sqlite store %s failed: %v", dbPath, err)
	} else {
		a.mu.Lock()
		a.st = st
		a.mu.Unlock()
	}

	a.refreshInstructions(ctx)
	a.refreshFallbackAgent(ctx)
	primaryReady := a.ensurePrimaryTopic(ctx)
	a.subscribeTopicEvents(ctx)
	a.reconcileOnStart(ctx)
	a.initDuty(ctx)
	if primaryReady {
		a.onPrimaryTopicReady(ctx)
	}
}

// Stop cleanly closes the SQLite store.
func (a *App) Stop() {
	a.readyOnce.Do(func() { close(a.readyCh) })
	a.stopOnce.Do(func() {
		if a.stopCh != nil {
			close(a.stopCh)
		}
	})
	a.mu.Lock()
	st := a.st
	a.st = nil
	a.mu.Unlock()
	if st != nil {
		if err := st.Close(); err != nil {
			a.logf("close sqlite store: %v", err)
		}
	}
}

func (a *App) handleSettingsChanged(ctx context.Context, raw json.RawMessage) (any, error) {
	var params sdk.SettingsChangedParams
	if err := json.Unmarshal(raw, &params); err != nil {
		return nil, fmt.Errorf("invalid settings.changed params: %w", err)
	}
	nextCfg, err := config.ParseMap(params.Revision, params.Values)
	if err != nil {
		return nil, err
	}
	prev, applied := a.applyConfig(nextCfg, false)
	if !applied {
		return map[string]any{"applied": false, "revision": prev.Revision}, nil
	}

	if prev.Main != nextCfg.Main || prev.PrimaryTitle != nextCfg.PrimaryTitle || a.primaryTopicID() == "" {
		if a.ensurePrimaryTopic(ctx) {
			a.onPrimaryTopicReady(ctx)
		}
	}
	if prev.Runtime.PatrolIntervalMinutes != nextCfg.Runtime.PatrolIntervalMinutes ||
		prev.Subscriptions.PatrolEnabled != nextCfg.Subscriptions.PatrolEnabled {
		a.syncPatrolState(ctx, !prev.Subscriptions.PatrolEnabled && nextCfg.Subscriptions.PatrolEnabled)
	}
	if prev.Runtime.PatrolIntervalMinutes != nextCfg.Runtime.PatrolIntervalMinutes {
		a.syncArchiveSweepTrigger(ctx)
	}
	if prev.Collaboration.DefaultDepth != nextCfg.Collaboration.DefaultDepth {
		a.invalidateOnGlobalDepthDrop(ctx, prev.Collaboration.DefaultDepth, nextCfg.Collaboration.DefaultDepth)
	}
	a.onProxySettingsChanged(ctx, prev, nextCfg)
	return map[string]any{"applied": true, "revision": nextCfg.Revision}, nil
}

func (a *App) applyConfig(next config.Config, isInit bool) (config.Config, bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	prev := a.cfg
	if a.cfgApplied {
		if isInit || next.Revision < a.cfg.Revision {
			return prev, false
		}
	}
	a.cfg = next
	a.cfgApplied = true
	return prev, true
}

func (a *App) refreshInstructions(ctx context.Context) {
	a.mu.RLock()
	p := a.plugin
	a.mu.RUnlock()
	if p == nil || !p.HasCapability(sdk.CapabilityInstructionsManage) {
		return
	}
	active, err := p.GetInstructions(ctx)
	if err != nil {
		a.logf("load active instructions failed: %v", err)
		return
	}
	a.mu.Lock()
	a.instructions = active
	a.mu.Unlock()
}

func (a *App) refreshFallbackAgent(ctx context.Context) {
	a.mu.RLock()
	p := a.plugin
	a.mu.RUnlock()
	if p == nil || !p.HasCapability(sdk.CapabilityAgentsHealth) {
		return
	}
	res, err := p.GetAgentsHealth(ctx, sdk.GetAgentsHealthParams{})
	if err != nil {
		a.logf("agents.health failed: %v", err)
		return
	}
	picked := ""
	for _, rec := range res.Agents {
		if rec.Availability == sdk.AgentAvailabilityAvailable && rec.AgentID != "" {
			picked = rec.AgentID
			break
		}
	}
	if picked == "" && len(res.Agents) > 0 {
		picked = res.Agents[0].AgentID
	}
	if picked != "" {
		a.mu.Lock()
		a.fallbackAgent = picked
		a.mu.Unlock()
	}
}

func (a *App) ensurePrimaryTopic(ctx context.Context) bool {
	a.cfgSyncMu.Lock()
	defer a.cfgSyncMu.Unlock()

	a.mu.RLock()
	p := a.plugin
	cfg := a.cfg
	fallback := a.fallbackAgent
	st := a.st
	a.mu.RUnlock()

	if p == nil || !p.HasCapability(sdk.CapabilityTopicsManage) {
		return false
	}
	roles := cfg.ResolveRoles(fallback)
	if roles.Main.Agent == "" {
		a.refreshFallbackAgent(ctx)
		a.mu.RLock()
		cfg = a.cfg
		fallback = a.fallbackAgent
		a.mu.RUnlock()
		roles = cfg.ResolveRoles(fallback)
		if roles.Main.Agent == "" {
			a.logf("ensure primary topic deferred: no main agent available")
			a.schedulePrimaryRetry()
			return false
		}
	}
	pinned := true
	res, err := p.EnsureTopic(ctx, sdk.EnsureTopicParams{
		OperationID: a.nextOpID("ensure-main"),
		Key:         PrimaryTopicKey,
		Role:        sdk.ManagedTopicRolePrimary,
		AgentID:     roles.Main.Agent,
		Title:       cfg.PrimaryTitle,
		Model:       roles.Main.Model,
		Effort:      roles.Main.Effort,
		Pinned:      &pinned,
	})
	if err != nil {
		a.logf("ensure primary topic failed: %v", err)
		a.schedulePrimaryRetry()
		return false
	}
	topic := res.Topic
	a.mu.Lock()
	a.primaryTopic = &topic
	a.mu.Unlock()
	if st != nil {
		_ = st.SetMeta(ctx, "primary_topic_id", topic.TopicID)
	}
	return true
}

func (a *App) onPrimaryTopicReady(ctx context.Context) {
	if a.primaryTopicID() == "" {
		return
	}
	a.replayPendingPrimaryInbounds(ctx)
	a.resumeNoticeRelays(ctx)
	a.flushPendingNotifications(ctx)
	_, _ = a.drainDutyQueue(ctx, 0)
}

func (a *App) schedulePrimaryRetry() {
	p := a.currentPlugin()
	if p == nil || !p.HasCapability(sdk.CapabilityTopicsManage) {
		return
	}
	a.primaryRetryMu.Lock()
	if a.primaryRetryOn {
		a.primaryRetryMu.Unlock()
		return
	}
	a.primaryRetryOn = true
	base := a.primaryRetryBase
	a.primaryRetryMu.Unlock()

	if base <= 0 {
		base = time.Second
	}
	maxDelay := 30 * time.Second
	if a.primaryRetryBase > 0 && base*8 < maxDelay {
		maxDelay = base * 8
	}

	go func() {
		defer func() {
			a.primaryRetryMu.Lock()
			a.primaryRetryOn = false
			a.primaryRetryMu.Unlock()
		}()
		delay := base
		for {
			if a.primaryTopicID() != "" {
				return
			}
			timer := time.NewTimer(delay)
			select {
			case <-a.stopCh:
				timer.Stop()
				return
			case <-timer.C:
			}
			if a.primaryTopicID() != "" {
				return
			}
			retryCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			ok := a.ensurePrimaryTopic(retryCtx)
			if ok {
				a.onPrimaryTopicReady(retryCtx)
				cancel()
				return
			}
			cancel()
			if delay < maxDelay {
				delay *= 2
				if delay > maxDelay {
					delay = maxDelay
				}
			}
		}
	}()
}

func (a *App) waitReady(ctx context.Context) {
	if a.readyCh == nil {
		return
	}
	select {
	case <-a.readyCh:
	case <-ctx.Done():
	}
}

func (a *App) requireStore() (*store.Store, error) {
	a.mu.RLock()
	st := a.st
	a.mu.RUnlock()
	if st == nil {
		return nil, errors.New("sqlite store is not initialized")
	}
	return st, nil
}

func (a *App) actionStatus(ctx context.Context, _ json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	a.refreshInstructions(ctx)
	a.mu.RLock()
	cfg := a.cfg
	fallback := a.fallbackAgent
	primary := a.primaryTopic
	instr := a.instructions
	st := a.st
	a.mu.RUnlock()

	var counts store.Counts
	dbPath := ""
	if st != nil {
		dbPath = st.Path()
		if c, err := st.Counts(ctx); err == nil {
			counts = c
		}
	}
	return map[string]any{
		"pluginId":     PluginID,
		"version":      PluginVersion,
		"revision":     cfg.Revision,
		"primaryTopic": primary,
		"roles":        cfg.ResolveRoles(fallback),
		"runtime":      cfg.Runtime,
		"collaboration": cfg.Collaboration,
		"instructions": map[string]any{
			"activeVersion": instr.ActiveVersion,
			"sha256":        instr.SHA256,
			"content":       instr.Content,
			"pendingCount":  instr.PendingCount,
		},
		"store": map[string]any{
			"path":   dbPath,
			"counts": counts,
		},
	}, nil
}

func (a *App) actionRoles(_ context.Context, _ json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	a.mu.RLock()
	cfg := a.cfg
	fallback := a.fallbackAgent
	a.mu.RUnlock()
	return map[string]any{
		"revision": cfg.Revision,
		"raw": map[string]any{
			"main": cfg.Main,
			"duty": cfg.Duty,
			"work": cfg.Work,
		},
		"resolved": cfg.ResolveRoles(fallback),
	}, nil
}

func (a *App) actionRecordsUpsert(ctx context.Context, params json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	var req store.WorkRecord
	if err := json.Unmarshal(params, &req); err != nil {
		return nil, fmt.Errorf("invalid records.upsert params: %w", err)
	}
	rec, err := st.UpsertWorkRecord(ctx, req)
	if err != nil {
		return nil, err
	}
	return map[string]any{"record": rec}, nil
}

func (a *App) actionRecordsList(ctx context.Context, params json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	var req struct {
		Status string `json:"status"`
		Limit  int    `json:"limit"`
	}
	if len(params) > 0 {
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, fmt.Errorf("invalid records.list params: %w", err)
		}
	}
	recs, err := st.ListWorkRecords(ctx, req.Status, req.Limit)
	if err != nil {
		return nil, err
	}
	return map[string]any{"records": recs}, nil
}

func (a *App) actionRecordsGet(ctx context.Context, params json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	var req struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(params, &req); err != nil {
		return nil, fmt.Errorf("invalid records.get params: %w", err)
	}
	rec, ok, err := st.GetWorkRecord(ctx, req.ID)
	if err != nil {
		return nil, err
	}
	if !ok {
		return map[string]any{"found": false}, nil
	}
	return map[string]any{"found": true, "record": rec}, nil
}

func (a *App) actionCursorsSet(ctx context.Context, params json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	var req struct {
		Name  string          `json:"name"`
		Value string          `json:"value"`
		Meta  json.RawMessage `json:"meta"`
	}
	if err := json.Unmarshal(params, &req); err != nil {
		return nil, fmt.Errorf("invalid cursors.set params: %w", err)
	}
	cur, err := st.SetCursor(ctx, req.Name, req.Value, req.Meta)
	if err != nil {
		return nil, err
	}
	return map[string]any{"cursor": cur}, nil
}

func (a *App) actionCursorsGet(ctx context.Context, params json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	var req struct {
		Name string `json:"name"`
	}
	if err := json.Unmarshal(params, &req); err != nil {
		return nil, fmt.Errorf("invalid cursors.get params: %w", err)
	}
	cur, ok, err := st.GetCursor(ctx, req.Name)
	if err != nil {
		return nil, err
	}
	if !ok {
		return map[string]any{"found": false}, nil
	}
	return map[string]any{"found": true, "cursor": cur}, nil
}

func (a *App) actionCursorsList(ctx context.Context, _ json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	cursors, err := st.ListCursors(ctx)
	if err != nil {
		return nil, err
	}
	return map[string]any{"cursors": cursors}, nil
}

func (a *App) actionReceiptsRecord(ctx context.Context, params json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	var req store.Receipt
	if err := json.Unmarshal(params, &req); err != nil {
		return nil, fmt.Errorf("invalid receipts.record params: %w", err)
	}
	rcpt, created, err := st.RecordReceipt(ctx, req)
	if err != nil {
		return nil, err
	}
	return map[string]any{"receipt": rcpt, "created": created}, nil
}

func (a *App) actionReceiptsList(ctx context.Context, params json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	st, err := a.requireStore()
	if err != nil {
		return nil, err
	}
	var req struct {
		Kind  string `json:"kind"`
		Limit int    `json:"limit"`
	}
	if len(params) > 0 {
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, fmt.Errorf("invalid receipts.list params: %w", err)
		}
	}
	receipts, err := st.ListReceipts(ctx, req.Kind, req.Limit)
	if err != nil {
		return nil, err
	}
	return map[string]any{"receipts": receipts}, nil
}

func (a *App) actionInstructionsStatus(ctx context.Context, _ json.RawMessage, _ sdk.SessionActionContext) (any, error) {
	a.mu.RLock()
	p := a.plugin
	a.mu.RUnlock()
	if p == nil || !p.HasCapability(sdk.CapabilityInstructionsManage) {
		return nil, errors.New("instructions.manage capability is not available")
	}
	active, err := p.GetInstructions(ctx)
	if err != nil {
		return nil, err
	}
	a.mu.Lock()
	a.instructions = active
	a.mu.Unlock()
	return map[string]any{"active": active}, nil
}

func (a *App) actionInstructionsPropose(ctx context.Context, params json.RawMessage, sc sdk.SessionActionContext) (any, error) {
	a.mu.RLock()
	p := a.plugin
	a.mu.RUnlock()
	if p == nil || !p.HasCapability(sdk.CapabilityInstructionsManage) {
		return nil, errors.New("instructions.manage capability is not available")
	}
	var req sdk.ProposeInstructionsParams
	if err := json.Unmarshal(params, &req); err != nil {
		return nil, fmt.Errorf("invalid instructions.propose params: %w", err)
	}
	// Always bind proposer conversation and turn from the gateway-verified SessionActionContext
	// so same-turn self-approval checks cannot be bypassed by caller params.
	req.ProposerConversationID = strings.TrimSpace(sc.Conversation)
	if sc.Turn > 0 {
		t := sc.Turn
		req.ProposerTurn = &t
	} else {
		req.ProposerTurn = nil
	}
	res, err := p.ProposeInstructions(ctx, req)
	if err != nil {
		return nil, err
	}
	return res, nil
}

func (a *App) logf(format string, args ...any) {
	_, _ = fmt.Fprintf(a.stderr, "[super-agent] "+format+"\n", args...)
}
