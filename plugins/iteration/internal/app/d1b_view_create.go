package app

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/dag"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/ingest"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planner"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
	"github.com/noir017/fleetherd/plugins/iteration/internal/runprofile"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/topicsclient"
)

const (
	d1bTemplateChecklist = string(runprofile.PresetChecklist)
	d1bTemplateGoal      = string(runprofile.PresetGoal)
	d1bTemplateDaemon    = string(runprofile.PresetDaemon)
	d1bTemplateExplore   = string(runprofile.PresetExplore)

	d1bWorkspaceWorktree = "worktree"
	d1bWorkspaceShared   = "shared"
	d1bWorkspaceIsolated = "isolated"

	d1bAgentsHealthOverrideKey = "d1b.agents_health_fn"
	d1bScopeGrantOverrideKey   = "d1b.scope_grant_fn"
	d1bDraftStoreServiceKey    = "d1b.draft_store"
	d1bMaxDraftPayloadBytes    = 64 * 1024
)

type d1bAgentsHealthFn func(ctx context.Context) ([]gatewayplugin.AgentHealthRecord, bool, error)
type d1bScopeGrantFn func(ctx context.Context, params gatewayplugin.RequestScopeGrantParams) (gatewayplugin.RequestScopeGrantResult, error)

func init() {
	registerModule("d1b_create", registerD1bCreate)
}

func registerD1bCreate(r *Registry, a *App) {
	r.UseCapabilities(
		gatewayplugin.CapabilityAgentsHealth,
		gatewayplugin.CapabilityGrantsScope,
	)
	r.RegisterViewMethod("ui.create.draft.clear", a.handleViewCreateDraftClear)
	r.RegisterViewMethod("ui.create.draft.save", a.handleViewCreateDraftSave)
	r.RegisterViewMethod("ui.create.meta", a.handleViewCreateMeta)
	r.RegisterViewMethod("ui.create.parseChecklist", a.handleViewCreateParseChecklist)
	r.RegisterViewMethod("ui.create.preview", a.handleViewCreatePreview)
	r.RegisterViewMethod("ui.create.start", a.handleViewCreateStart)
}

type d1bDraftStore struct {
	mu      sync.Mutex
	path    string
	loaded  bool
	entries map[string]json.RawMessage
}

func (a *App) createDraftStore() *d1bDraftStore {
	if v, ok := a.service(d1bDraftStoreServiceKey); ok {
		if ds, ok := v.(*d1bDraftStore); ok && ds != nil {
			return ds
		}
	}
	var filePath string
	dataDir := strings.TrimSpace(a.opts.DataDirOverride)
	if dataDir == "" {
		if p := a.Plugin(); p != nil {
			if d, ok := p.DataDir(); ok {
				dataDir = strings.TrimSpace(d)
			}
		}
	}
	if dataDir != "" {
		filePath = filepath.Join(dataDir, "kv", "d1b-create-drafts.json")
	}
	ds := &d1bDraftStore{
		path:    filePath,
		entries: make(map[string]json.RawMessage),
	}
	a.setService(d1bDraftStoreServiceKey, ds)
	return ds
}

func (d *d1bDraftStore) ensureLoadedLocked() {
	if d.loaded {
		return
	}
	d.loaded = true
	if d.path == "" {
		return
	}
	raw, err := os.ReadFile(d.path)
	if err != nil {
		return
	}
	var parsed map[string]json.RawMessage
	if json.Unmarshal(raw, &parsed) == nil && parsed != nil {
		d.entries = parsed
	}
}

func (d *d1bDraftStore) flushLocked() {
	if d.path == "" {
		return
	}
	dir := filepath.Dir(d.path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return
	}
	b, err := json.Marshal(d.entries)
	if err != nil {
		return
	}
	tmp := d.path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return
	}
	_ = os.Rename(tmp, d.path)
}

func (d *d1bDraftStore) Get(actor string) json.RawMessage {
	if actor == "" {
		return nil
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	d.ensureLoadedLocked()
	raw, ok := d.entries[actor]
	if !ok || len(raw) == 0 {
		return nil
	}
	out := make(json.RawMessage, len(raw))
	copy(out, raw)
	return out
}

func (d *d1bDraftStore) Save(actor string, payload json.RawMessage) {
	if actor == "" || len(payload) == 0 {
		return
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	d.ensureLoadedLocked()
	cp := make(json.RawMessage, len(payload))
	copy(cp, payload)
	d.entries[actor] = cp
	d.flushLocked()
}

func (d *d1bDraftStore) Clear(actor string) {
	if actor == "" {
		return
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	d.ensureLoadedLocked()
	if _, ok := d.entries[actor]; !ok {
		return
	}
	delete(d.entries, actor)
	d.flushLocked()
}

func (a *App) handleViewCreateDraftSave(_ context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	actor, err := RequireHumanViewActor(req)
	if err != nil {
		return nil, err
	}
	if len(req.Params) == 0 || len(req.Params) > d1bMaxDraftPayloadBytes || !json.Valid(req.Params) {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid draft payload", nil)
	}
	a.createDraftStore().Save(actor, req.Params)
	return map[string]any{"saved": true}, nil
}

func (a *App) handleViewCreateDraftClear(_ context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	actor, err := RequireHumanViewActor(req)
	if err != nil {
		return nil, err
	}
	a.createDraftStore().Clear(actor)
	return map[string]any{"cleared": true}, nil
}

type d1bTemplateOption struct {
	ID              string `json:"id"`
	Enabled         bool   `json:"enabled"`
	ComingSoon      bool   `json:"comingSoon"`
	RequiresManager bool   `json:"requiresManager"`
}

type d1bAgentOption struct {
	AgentID            string                                 `json:"agentId"`
	Host               string                                 `json:"host,omitempty"`
	HostStatus         gatewayplugin.AgentHostStatus          `json:"hostStatus"`
	Availability       gatewayplugin.AgentAvailabilityStatus  `json:"availability"`
	UnavailableReasons []gatewayplugin.AgentUnavailableReason `json:"unavailableReasons,omitempty"`
	QuotaStatus        gatewayplugin.AgentQuotaStatus         `json:"quotaStatus"`
}

type d1bParsedTask struct {
	Line               int      `json:"line"`
	ID                 string   `json:"id"`
	Title              string   `json:"title"`
	Description        string   `json:"description,omitempty"`
	AcceptanceCriteria string   `json:"acceptanceCriteria,omitempty"`
	Priority           int      `json:"priority,omitempty"`
	DependsOn          []string `json:"dependsOn,omitempty"`
}

type d1bParseError struct {
	Line      int    `json:"line"`
	Code      string `json:"code"`
	Field     string `json:"field"`
	Message   string `json:"message"`
	MessageZh string `json:"messageZh"`
}

type d1bParseResult struct {
	Valid  bool            `json:"valid"`
	Tasks  []d1bParsedTask `json:"tasks"`
	Edges  []dag.EdgeInput `json:"edges"`
	Errors []d1bParseError `json:"errors"`
}

type d1bRoleCandidateInput struct {
	AgentID  string `json:"agentId"`
	Model    string `json:"model,omitempty"`
	Thinking string `json:"thinking,omitempty"`
}

type d1bRolesInput struct {
	Worker   []d1bRoleCandidateInput `json:"worker"`
	Reviewer []d1bRoleCandidateInput `json:"reviewer"`
	Manager  []d1bRoleCandidateInput `json:"manager"`
}

type d1bCommandsInput struct {
	Prepare []string `json:"prepare,omitempty"`
	Check   []string `json:"check,omitempty"`
	Post    []string `json:"post,omitempty"`
}

type d1bScopeBaseline struct {
	Host         string           `json:"host,omitempty"`
	Directory    string           `json:"directory,omitempty"`
	TargetBranch string           `json:"targetBranch,omitempty"`
	Agents       []string         `json:"agents,omitempty"`
	Commands     d1bCommandsInput `json:"commands,omitempty"`
}

type d1bCreateDraftInput struct {
	Template               string            `json:"template"`
	Title                  string            `json:"title"`
	Direction              string            `json:"direction,omitempty"`
	Host                   string            `json:"host,omitempty"`
	Directory              string            `json:"directory"`
	WorkspaceMode          string            `json:"workspaceMode,omitempty"`
	TargetBranch           string            `json:"targetBranch,omitempty"`
	ChecklistText          string            `json:"checklistText"`
	Roles                  d1bRolesInput     `json:"roles"`
	MaxConcurrency         int               `json:"maxConcurrency,omitempty"`
	VerificationMode       string            `json:"verificationMode,omitempty"`
	AcceptanceMode         string            `json:"acceptanceMode,omitempty"`
	PlanReviewMode         string            `json:"planReviewMode,omitempty"`
	Commands               d1bCommandsInput  `json:"commands,omitempty"`
	WorkerDailyTokenLimit  int64             `json:"workerDailyTokenLimit,omitempty"`
	ManagerDailyTokenLimit int64             `json:"managerDailyTokenLimit,omitempty"`
	PreviousScope          *d1bScopeBaseline `json:"previousScope,omitempty"`
}

type d1bValidationIssue struct {
	Field     string `json:"field"`
	Code      string `json:"code"`
	Message   string `json:"message"`
	MessageZh string `json:"messageZh"`
}

type d1bAuthorizedAgent struct {
	AgentID string   `json:"agentId"`
	Roles   []string `json:"roles"`
}

type d1bReauthImpact struct {
	NeedsReauth   bool     `json:"needsReauth"`
	ChangedFields []string `json:"changedFields"`
}

type d1bPreviewSummary struct {
	Title                  string               `json:"title"`
	Template               string               `json:"template"`
	TaskCount              int                  `json:"taskCount"`
	EdgeCount              int                  `json:"edgeCount"`
	Host                   string               `json:"host"`
	Directory              string               `json:"directory"`
	WorkspaceMode          string               `json:"workspaceMode"`
	TargetBranch           string               `json:"targetBranch"`
	CheckoutUpdateDir      string               `json:"checkoutUpdateDir,omitempty"`
	FallbackBranch         string               `json:"fallbackBranch,omitempty"`
	Agents                 []d1bAuthorizedAgent `json:"agents"`
	Purposes               []string             `json:"purposes"`
	Commands               d1bCommandsInput     `json:"commands"`
	MaxConcurrency         int                  `json:"maxConcurrency"`
	WorkerDailyTokenLimit  int64                `json:"workerDailyTokenLimit"`
	ManagerDailyTokenLimit int64                `json:"managerDailyTokenLimit"`
	VerificationMode       string               `json:"verificationMode"`
	AcceptanceMode         string               `json:"acceptanceMode"`
	PlanReviewMode         string               `json:"planReviewMode"`
}

type d1bPreviewResult struct {
	Valid          bool                 `json:"valid"`
	Issues         []d1bValidationIssue `json:"issues"`
	Parsed         d1bParseResult       `json:"parsed"`
	Summary        d1bPreviewSummary    `json:"summary"`
	RequiresReauth []string             `json:"requiresReauth"`
	NoReauthNeeded []string             `json:"noReauthNeeded"`
	BaselineImpact *d1bReauthImpact     `json:"baselineImpact,omitempty"`
}

var (
	d1bListMarkerRe  = regexp.MustCompile(`^(?:[-*•]\s+|\d+[.)]\s+|\[[ xX]\]\s+)+`)
	d1bBracketDepsRe = regexp.MustCompile(`^(.*?)\s*[\[(]\s*(?:after|deps|depends|dependsOn|依赖)\s*[:：]\s*([^\]\)]+)[\])]\s*$`)
	d1bArrowDepsRe   = regexp.MustCompile(`^(.*?)\s*(?:->|<-|\|\s*(?:after|deps|depends|依赖)\s*[:：])\s*(.+)$`)
	d1bExplicitIDRe  = regexp.MustCompile(`^([A-Za-z0-9][A-Za-z0-9._-]{0,31})\s*[:：]\s*(.*)$`)
)

func (a *App) fetchAvailableAgents(ctx context.Context) ([]d1bAgentOption, bool) {
	if fnAny, ok := a.service(d1bAgentsHealthOverrideKey); ok {
		if fn, ok := fnAny.(d1bAgentsHealthFn); ok && fn != nil {
			recs, available, err := fn(ctx)
			if err != nil {
				return []d1bAgentOption{}, false
			}
			return mapAgentHealthOptions(recs), available
		}
	}
	p := a.Plugin()
	if p == nil || !p.HasCapability(gatewayplugin.CapabilityAgentsHealth) {
		return []d1bAgentOption{}, false
	}
	res, err := p.GetAgentsHealth(ctx, gatewayplugin.GetAgentsHealthParams{})
	if err != nil {
		return []d1bAgentOption{}, false
	}
	return mapAgentHealthOptions(res.Agents), true
}

func mapAgentHealthOptions(recs []gatewayplugin.AgentHealthRecord) []d1bAgentOption {
	out := make([]d1bAgentOption, 0, len(recs))
	for _, r := range recs {
		if strings.TrimSpace(r.AgentID) == "" {
			continue
		}
		out = append(out, d1bAgentOption{
			AgentID:            r.AgentID,
			Host:               r.Host,
			HostStatus:         r.HostStatus,
			Availability:       r.Availability,
			UnavailableReasons: r.UnavailableReasons,
			QuotaStatus:        r.QuotaStatus,
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].AgentID < out[j].AgentID })
	return out
}

func (a *App) requestStartupScopeGrant(ctx context.Context, params gatewayplugin.RequestScopeGrantParams) (gatewayplugin.RequestScopeGrantResult, error) {
	params.Title = topicsclient.TruncateTitle(params.Title)
	if fnAny, ok := a.service(d1bScopeGrantOverrideKey); ok {
		if fn, ok := fnAny.(d1bScopeGrantFn); ok && fn != nil {
			return fn(ctx, params)
		}
	}
	p := a.Plugin()
	if p == nil {
		return gatewayplugin.RequestScopeGrantResult{}, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "gateway plugin runtime is unavailable", nil)
	}
	if !p.HasCapability(gatewayplugin.CapabilityGrantsScope) {
		return gatewayplugin.RequestScopeGrantResult{}, gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, "grants.scope capability is not enabled", nil)
	}
	return p.RequestScopeGrant(ctx, params)
}

func (a *App) handleViewCreateMeta(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	st, err := a.Store()
	if err != nil {
		return nil, err
	}
	var savedDraft json.RawMessage
	if req != nil {
		if actor, aErr := RequireHumanViewActor(req); aErr == nil {
			savedDraft = a.createDraftStore().Get(actor)
		}
	}
	agents, agentsAvailable := a.fetchAvailableAgents(ctx)
	latestSeq, err := st.LatestEventSeq(ctx)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to read event cursor", nil)
	}
	templates := d2aBuildMetaTemplates()
	checklistPreset, _ := runprofile.GetPreset(runprofile.PresetChecklist)
	return map[string]any{
		"agents":          agents,
		"agentsAvailable": agentsAvailable,
		"templates":       templates,
		"draft":           savedDraft,
		"options":         canonicalOptionValues(),
		"defaults": map[string]any{
			"template":               d1bTemplateChecklist,
			"host":                   "local",
			"workspaceMode":          d1bWorkspaceWorktree,
			"targetBranch":           "main",
			"maxConcurrency":         2,
			"verificationMode":       string(domain.VerifyAll),
			"acceptanceMode":         string(store.AcceptanceOnDemand),
			"planReviewMode":         string(store.PlanReviewFirstReview),
			"workerDailyTokenLimit":  checklistPreset.Limits.WorkerDailyTokenLimit,
			"managerDailyTokenLimit": checklistPreset.Limits.ManagerDailyTokenLimit,
			"timezone":               checklistPreset.Limits.Timezone,
			"sources":                checklistPreset.Sources,
			"stop":                   checklistPreset.Stop,
			"commands":               d1bCommandsInput{},
		},
		"revision":  a.viewHub().Revision(),
		"latestSeq": latestSeq,
	}, nil
}

func (a *App) handleViewCreateParseChecklist(_ context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	var in struct {
		Text string `json:"text"`
	}
	if len(req.Params) > 0 {
		if err := json.Unmarshal(req.Params, &in); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid checklist parse params", nil)
		}
	}
	return parseChecklistText(in.Text), nil
}

func (a *App) handleViewCreatePreview(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	var in d2aCreateDraftInput
	if len(req.Params) > 0 {
		if err := json.Unmarshal(req.Params, &in); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid preview params", nil)
		}
	}
	res := d2aEvaluateCreateDraft(in, time.Now())
	a.applyCreatePreflight(ctx, &res)
	a.populateCheckoutPreview(ctx, &res.Summary)
	return res, nil
}

func (a *App) handleViewCreateStart(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	return a.d2aHandleViewCreateStart(ctx, req)
}

func (a *App) handleViewCreateStartLegacy(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	actor, err := RequireHumanViewActor(req)
	if err != nil {
		return nil, err
	}
	var in d1bCreateDraftInput
	if len(req.Params) == 0 || json.Unmarshal(req.Params, &in) != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid start iteration params", nil)
	}

	preview := evaluateCreateDraft(in)
	if !preview.Valid {
		msg := "iteration configuration is incomplete"
		if len(preview.Issues) > 0 {
			msg = preview.Issues[0].Message
		}
		errData, _ := json.Marshal(map[string]any{
			"issues": preview.Issues,
			"parsed": preview.Parsed,
		})
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, msg, errData)
	}

	st, err := a.Store()
	if err != nil {
		return nil, err
	}

	iterID := generateIterationID()
	agentIDs := make([]string, 0, len(preview.Summary.Agents))
	for _, ag := range preview.Summary.Agents {
		agentIDs = append(agentIDs, ag.AgentID)
	}

	grantParams := gatewayplugin.RequestScopeGrantParams{
		OperationID:   "iter-start:" + iterID,
		ScopeID:       iterID,
		Title:         preview.Summary.Title,
		Summary:       fmt.Sprintf("Checklist iteration (%d tasks)", preview.Summary.TaskCount),
		Host:          preview.Summary.Host,
		Roots:         []string{preview.Summary.Directory},
		Agents:        agentIDs,
		Purposes:      preview.Summary.Purposes,
		ApprovalToken: strings.TrimSpace(req.Context.ApprovalToken),
	}
	grantParams.Commands = buildScopeGrantCommands(preview.Summary.Commands)
	grantParams.Git = buildStartupGitGrant(preview.Summary, iterID)

	grantRes, err := a.requestStartupScopeGrant(ctx, grantParams)
	if err != nil {
		return nil, err
	}

	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:                     iterID,
		Title:                  preview.Summary.Title,
		Direction:              strings.TrimSpace(in.Direction),
		Status:                 domain.IterationDraft,
		MaxConcurrency:         preview.Summary.MaxConcurrency,
		VerificationMode:       domain.VerificationMode(preview.Summary.VerificationMode),
		ManagerDailyTokenLimit: preview.Summary.ManagerDailyTokenLimit,
		WorkerDailyTokenLimit:  preview.Summary.WorkerDailyTokenLimit,
	}, "d1b:create:"+iterID, actor); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}

	if rpMgr, err := a.RunProfileManager(); err == nil {
		if profile, pErr := runprofile.BuildProfileFromPreset(iterID, runprofile.PresetChecklist); pErr == nil {
			profile.Limits.WorkerDailyTokenLimit = preview.Summary.WorkerDailyTokenLimit
			profile.Limits.ManagerDailyTokenLimit = preview.Summary.ManagerDailyTokenLimit
			if _, err := rpMgr.SetProfile(ctx, profile); err != nil {
				return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("save run profile: %v", err), nil)
			}
		}
	}

	taskInputs := make([]ingest.TaskInput, 0, len(preview.Parsed.Tasks))
	for _, t := range preview.Parsed.Tasks {
		taskInputs = append(taskInputs, ingest.TaskInput{
			Line:               t.Line,
			ID:                 t.ID,
			Title:              t.Title,
			Description:        t.Description,
			AcceptanceCriteria: t.AcceptanceCriteria,
			Kind:               domain.TaskKindComplete,
			Source:             domain.SourceManual,
			Priority:           t.Priority,
			Originator:         actor,
			Status:             domain.TaskQueued,
		})
	}
	if _, err := ingest.BatchImport(ctx, st, ingest.ImportRequest{
		IterationID: iterID,
		DefaultSrc:  domain.SourceManual,
		Actor:       actor,
		EventPrefix: "d1b:import:" + iterID,
		Items:       taskInputs,
	}); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("import tasks: %v", err), nil)
	}

	if len(preview.Parsed.Edges) > 0 {
		if _, err := dag.ApplyUpdate(ctx, st, iterID, dag.GraphUpdate{
			Add: preview.Parsed.Edges,
		}, "d1b:dag:"+iterID, actor); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("apply dependencies: %v", err), nil)
		}
	}

	roleCfg := toRolesConfig(in.Roles)
	if err := st.SaveRoleCandidates(ctx, iterID, roles.Flatten(roleCfg)); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("save roles: %v", err), nil)
	}

	if vMgr, err := a.VerificationManager(); err == nil {
		if _, err := vMgr.SetPolicy(ctx, store.VerificationPolicy{
			IterationID: iterID,
			Mode:        domain.VerificationMode(preview.Summary.VerificationMode),
			UpdatedBy:   actor,
		}, actor, "d1b:vpolicy:"+iterID); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("set verification policy: %v", err), nil)
		}
	}

	if accMgr, err := a.AcceptanceManager(); err == nil {
		if _, err := accMgr.SetPolicy(ctx, store.AcceptancePolicy{
			IterationID: iterID,
			Mode:        store.AcceptanceMode(preview.Summary.AcceptanceMode),
			UpdatedBy:   actor,
		}, actor, "d1b:apolicy:"+iterID); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("set acceptance policy: %v", err), nil)
		}
	}

	prMgr, err := a.planReviewManager()
	if err != nil {
		return nil, err
	}
	if _, err := prMgr.SetPolicy(ctx, iterID, store.PlanReviewPolicy(preview.Summary.PlanReviewMode), actor, "d1b:prpolicy:"+iterID); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("set plan review policy: %v", err), nil)
	}
	allCmds := flattenCommands(preview.Summary.Commands)
	proposeRes, err := prMgr.ProposeVersion(ctx, planreview.ProposeInput{
		IterationID: iterID,
		Scope: &planreview.ScopeSnapshot{
			Agents:   agentIDs,
			Roots:    []string{preview.Summary.Directory},
			Purposes: preview.Summary.Purposes,
			Commands: allCmds,
		},
		CreatedBy:       actor,
		EventID:         "d1b:plan:propose:" + iterID,
		ForceNewVersion: true,
	})
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("propose initial plan: %v", err), nil)
	}
	if proposeRes.Version.Status != store.PlanVersionApproved {
		if _, err := prMgr.ApproveVersion(ctx, planreview.DecideInput{
			IterationID:         iterID,
			VersionNo:           proposeRes.Version.VersionNo,
			ExpectedFingerprint: proposeRes.Version.PlanFingerprint,
			HumanActor:          actor,
			Note:                "approved via startup preview",
			EventID:             "d1b:plan:approve:" + iterID,
		}); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("approve initial plan: %v", err), nil)
		}
	}

	schedMgr, err := a.SchedulerManager()
	if err != nil {
		return nil, err
	}
	parentTopicID := a.ensureIterationPrimaryTopic(ctx, iterID, preview.Summary.Title, preview.Summary.Directory, roleCfg, agentIDs)
	dispatchCfg := store.DispatchConfig{
		IterationID:       iterID,
		Host:              preview.Summary.Host,
		Cwd:               preview.Summary.Directory,
		RepoRoot:          preview.Summary.Directory,
		BaseRef:           preview.Summary.TargetBranch,
		UseWorktree:       preview.Summary.WorkspaceMode == d1bWorkspaceWorktree,
		ParentTopicID:     parentTopicID,
		GrantID:           grantRes.Grant.GrantID,
		ScopeID:           iterID,
		Purpose:           domain.PurposeWork,
		ApprovedAgents:    agentIDs,
		HasApprovedAgents: true,
	}
	if _, err := schedMgr.SaveDispatchConfig(ctx, dispatchCfg); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("save dispatch config: %v", err), nil)
	}
	if err := persistLandingConfigFromSummary(ctx, a, iterID, grantRes.Grant.GrantID, preview.Summary); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}

	curIter, err := st.GetIteration(ctx, iterID)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("reload iteration: %v", err), nil)
	}
	updated, err := st.UpdateIterationStatus(ctx, iterID, curIter.Version, domain.IterationRunning, "d1b:start:"+iterID, actor)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("mark iteration running: %v", err), nil)
	}
	a.replayPendingGrantEvent(ctx, iterID, false)
	if retroMgr, rErr := a.RetrospectiveManager(); rErr == nil {
		retroMgr.EnsureIntervalScheduled(ctx, iterID)
	}

	a.nudge(iterID)

	latestSeq, _ := st.LatestEventSeq(ctx)
	a.createDraftStore().Clear(actor)
	_, _ = a.PublishUIEvent(ctx, "state.changed", map[string]any{
		"reason":      "iteration.started",
		"iterationId": iterID,
		"revision":    a.viewHub().Revision(),
		"latestSeq":   latestSeq,
	})

	return map[string]any{
		"iterationId": updated.ID,
		"grantId":     grantRes.Grant.GrantID,
		"status":      string(updated.Status),
		"taskCount":   preview.Summary.TaskCount,
		"revision":    a.viewHub().Revision(),
		"latestSeq":   latestSeq,
	}, nil
}

func (a *App) ensureIterationPrimaryTopic(ctx context.Context, iterID, title, cwd string, roleCfg roles.Config, fallbackAgents []string) string {
	p := a.Plugin()
	if p == nil {
		return ""
	}
	var agentID, model, effort string
	var tools []string
	if len(roleCfg.Manager) > 0 && strings.TrimSpace(roleCfg.Manager[0].AgentID) != "" {
		cand := roleCfg.Manager[0]
		agentID = strings.TrimSpace(cand.AgentID)
		model = strings.TrimSpace(cand.Model)
		effort = strings.TrimSpace(cand.Thinking)
		tools = append([]string(nil), planner.BoundManagerTools...)
	} else if len(roleCfg.Worker) > 0 && strings.TrimSpace(roleCfg.Worker[0].AgentID) != "" {
		cand := roleCfg.Worker[0]
		agentID = strings.TrimSpace(cand.AgentID)
		model = strings.TrimSpace(cand.Model)
		effort = strings.TrimSpace(cand.Thinking)
	} else {
		for _, id := range fallbackAgents {
			if trimmed := strings.TrimSpace(id); trimmed != "" {
				agentID = trimmed
				break
			}
		}
	}
	if agentID == "" {
		return ""
	}
	ensured, err := p.EnsureTopic(ctx, gatewayplugin.EnsureTopicParams{
		OperationID: "manager-ensure:" + iterID,
		Key:         planner.PrimaryTopicKey(iterID),
		Role:        gatewayplugin.ManagedTopicRolePrimary,
		AgentID:     agentID,
		Title:       fmt.Sprintf("Iteration: %s", strings.TrimSpace(title)),
		Cwd:         strings.TrimSpace(cwd),
		Model:       model,
		Effort:      effort,
		Tools:       tools,
	})
	if err != nil {
		a.logSweepError("ensure_primary_topic "+iterID, err)
		return ""
	}
	return strings.TrimSpace(ensured.Topic.TopicID)
}

func generateIterationID() string {
	var b [4]byte
	_, _ = rand.Read(b[:])
	return "iter-" + hex.EncodeToString(b[:])
}

func parseChecklistText(raw string) d1bParseResult {
	lines := strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n")
	parsed := make([]d1bParsedTask, 0)
	errs := make([]d1bParseError, 0)
	explicitIDs := make(map[string]int)

	type rawLineItem struct {
		line               int
		explicitID         string
		title              string
		description        string
		acceptanceCriteria string
		priority           int
		deps               []string
	}
	items := make([]rawLineItem, 0)

	for i, line := range lines {
		lineNo := i + 1
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}

		if strings.HasPrefix(trimmed, "{") {
			var obj struct {
				ID                 string   `json:"id"`
				Title              string   `json:"title"`
				Description        string   `json:"description"`
				AcceptanceCriteria string   `json:"acceptanceCriteria"`
				Priority           int      `json:"priority"`
				DependsOn          []string `json:"dependsOn"`
			}
			if err := json.Unmarshal([]byte(trimmed), &obj); err != nil {
				errs = append(errs, d1bParseError{
					Line:      lineNo,
					Code:      "invalid_json",
					Field:     "line",
					Message:   fmt.Sprintf("Line %d: invalid JSON syntax (%v)", lineNo, err),
					MessageZh: fmt.Sprintf("第 %d 行：JSON 格式有误（%v）", lineNo, err),
				})
				continue
			}
			id := strings.TrimSpace(obj.ID)
			title := strings.TrimSpace(obj.Title)
			if title == "" {
				errs = append(errs, d1bParseError{
					Line:      lineNo,
					Code:      "empty_title",
					Field:     "title",
					Message:   fmt.Sprintf("Line %d: task title is empty", lineNo),
					MessageZh: fmt.Sprintf("第 %d 行：任务标题不能为空", lineNo),
				})
				continue
			}
			if id != "" {
				if !domain.StableIDRegexp.MatchString(id) {
					errs = append(errs, d1bParseError{
						Line:      lineNo,
						Code:      "invalid_id",
						Field:     "id",
						Message:   fmt.Sprintf("Line %d: invalid task ID %q", lineNo, id),
						MessageZh: fmt.Sprintf("第 %d 行：任务编号「%s」格式不合法", lineNo, id),
					})
					continue
				}
				if prev, dup := explicitIDs[id]; dup {
					errs = append(errs, d1bParseError{
						Line:      lineNo,
						Code:      "duplicate_id",
						Field:     "id",
						Message:   fmt.Sprintf("Line %d: duplicate task ID %q (first seen on line %d)", lineNo, id, prev),
						MessageZh: fmt.Sprintf("第 %d 行：任务编号「%s」与第 %d 行重复", lineNo, id, prev),
					})
					continue
				}
				explicitIDs[id] = lineNo
			}
			items = append(items, rawLineItem{
				line:               lineNo,
				explicitID:         id,
				title:              title,
				description:        strings.TrimSpace(obj.Description),
				acceptanceCriteria: strings.TrimSpace(obj.AcceptanceCriteria),
				priority:           obj.Priority,
				deps:               cleanDepList(obj.DependsOn),
			})
			continue
		}

		body := strings.TrimSpace(d1bListMarkerRe.ReplaceAllString(trimmed, ""))
		if body == "" {
			errs = append(errs, d1bParseError{
				Line:      lineNo,
				Code:      "empty_title",
				Field:     "title",
				Message:   fmt.Sprintf("Line %d: task title is empty", lineNo),
				MessageZh: fmt.Sprintf("第 %d 行：任务标题不能为空", lineNo),
			})
			continue
		}

		var deps []string
		if m := d1bBracketDepsRe.FindStringSubmatch(body); len(m) == 3 {
			body = strings.TrimSpace(m[1])
			deps = splitDepString(m[2])
			if len(deps) == 0 {
				errs = append(errs, d1bParseError{
					Line:      lineNo,
					Code:      "empty_dependency",
					Field:     "dependsOn",
					Message:   fmt.Sprintf("Line %d: dependency list is empty", lineNo),
					MessageZh: fmt.Sprintf("第 %d 行：依赖列表不能为空", lineNo),
				})
				continue
			}
		} else if m := d1bArrowDepsRe.FindStringSubmatch(body); len(m) == 3 {
			body = strings.TrimSpace(m[1])
			deps = splitDepString(m[2])
			if len(deps) == 0 {
				errs = append(errs, d1bParseError{
					Line:      lineNo,
					Code:      "empty_dependency",
					Field:     "dependsOn",
					Message:   fmt.Sprintf("Line %d: dependency list is empty", lineNo),
					MessageZh: fmt.Sprintf("第 %d 行：依赖列表不能为空", lineNo),
				})
				continue
			}
		}

		explicitID := ""
		title := body
		if m := d1bExplicitIDRe.FindStringSubmatch(body); len(m) == 3 {
			candID := m[1]
			rest := strings.TrimSpace(m[2])
			if !strings.EqualFold(candID, "http") && !strings.EqualFold(candID, "https") {
				explicitID = candID
				title = rest
			}
		}

		if title == "" {
			errs = append(errs, d1bParseError{
				Line:      lineNo,
				Code:      "empty_title",
				Field:     "title",
				Message:   fmt.Sprintf("Line %d: task title is empty", lineNo),
				MessageZh: fmt.Sprintf("第 %d 行：任务标题不能为空", lineNo),
			})
			continue
		}

		if explicitID != "" {
			if !domain.StableIDRegexp.MatchString(explicitID) {
				errs = append(errs, d1bParseError{
					Line:      lineNo,
					Code:      "invalid_id",
					Field:     "id",
					Message:   fmt.Sprintf("Line %d: invalid task ID %q", lineNo, explicitID),
					MessageZh: fmt.Sprintf("第 %d 行：任务编号「%s」格式不合法", lineNo, explicitID),
				})
				continue
			}
			if prev, dup := explicitIDs[explicitID]; dup {
				errs = append(errs, d1bParseError{
					Line:      lineNo,
					Code:      "duplicate_id",
					Field:     "id",
					Message:   fmt.Sprintf("Line %d: duplicate task ID %q (first seen on line %d)", lineNo, explicitID, prev),
					MessageZh: fmt.Sprintf("第 %d 行：任务编号「%s」与第 %d 行重复", lineNo, explicitID, prev),
				})
				continue
			}
			explicitIDs[explicitID] = lineNo
		}

		items = append(items, rawLineItem{
			line:       lineNo,
			explicitID: explicitID,
			title:      title,
			deps:       deps,
		})
	}

	usedIDs := make(map[string]struct{}, len(items))
	for id := range explicitIDs {
		usedIDs[id] = struct{}{}
	}
	autoSeq := 1
	idToLine := make(map[string]int, len(items))
	for _, it := range items {
		id := it.explicitID
		if id == "" {
			for {
				cand := fmt.Sprintf("T%d", autoSeq)
				autoSeq++
				if _, taken := usedIDs[cand]; !taken {
					id = cand
					usedIDs[cand] = struct{}{}
					break
				}
			}
		}
		idToLine[id] = it.line
		parsed = append(parsed, d1bParsedTask{
			Line:               it.line,
			ID:                 id,
			Title:              it.title,
			Description:        it.description,
			AcceptanceCriteria: it.acceptanceCriteria,
			Priority:           it.priority,
			DependsOn:          it.deps,
		})
	}

	edges := make([]dag.EdgeInput, 0)
	seenEdge := make(map[string]struct{})
	for _, t := range parsed {
		for _, dep := range t.DependsOn {
			if dep == t.ID {
				errs = append(errs, d1bParseError{
					Line:      t.Line,
					Code:      "self_dependency",
					Field:     "dependsOn",
					Message:   fmt.Sprintf("Line %d (%s): a task cannot depend on itself", t.Line, t.ID),
					MessageZh: fmt.Sprintf("第 %d 行（%s）：任务不能依赖自己", t.Line, t.ID),
				})
				continue
			}
			if _, ok := idToLine[dep]; !ok {
				errs = append(errs, d1bParseError{
					Line:      t.Line,
					Code:      "missing_dependency",
					Field:     "dependsOn",
					Message:   fmt.Sprintf("Line %d (%s): dependency %q does not exist in this checklist", t.Line, t.ID, dep),
					MessageZh: fmt.Sprintf("第 %d 行（%s）：依赖的任务「%s」不在清单里", t.Line, t.ID, dep),
				})
				continue
			}
			key := t.ID + "->" + dep
			if _, dup := seenEdge[key]; dup {
				continue
			}
			seenEdge[key] = struct{}{}
			edges = append(edges, dag.EdgeInput{TaskID: t.ID, DependsOnTaskID: dep})
		}
	}

	if len(edges) > 0 {
		existing := make(map[string]struct{}, len(parsed))
		for _, t := range parsed {
			existing[t.ID] = struct{}{}
		}
		if err := dag.ValidateEdges(existing, edges); err != nil {
			if errors.Is(err, dag.ErrCycleDetected) {
				chain := strings.TrimSpace(strings.TrimPrefix(err.Error(), dag.ErrCycleDetected.Error()+":"))
				cycleLine := 0
				if parts := strings.Split(chain, "->"); len(parts) > 0 {
					firstID := strings.TrimSpace(parts[0])
					cycleLine = idToLine[firstID]
				}
				displayChain := strings.ReplaceAll(chain, " -> ", " → ")
				errs = append(errs, d1bParseError{
					Line:      cycleLine,
					Code:      "dependency_cycle",
					Field:     "dependsOn",
					Message:   fmt.Sprintf("Dependency cycle detected: %s", displayChain),
					MessageZh: fmt.Sprintf("检测到循环依赖：%s", displayChain),
				})
			} else {
				errs = append(errs, d1bParseError{
					Line:      0,
					Code:      "invalid_graph",
					Field:     "dependsOn",
					Message:   err.Error(),
					MessageZh: fmt.Sprintf("依赖关系无效：%v", err),
				})
			}
		}
	}

	return d1bParseResult{
		Valid:  len(errs) == 0 && len(parsed) > 0,
		Tasks:  parsed,
		Edges:  edges,
		Errors: errs,
	}
}

func splitDepString(raw string) []string {
	parts := strings.FieldsFunc(raw, func(r rune) bool {
		return r == ',' || r == '，' || r == ';' || r == '；' || r == ' ' || r == '\t'
	})
	return cleanDepList(parts)
}

func cleanDepList(in []string) []string {
	if len(in) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, len(in))
	for _, s := range in {
		v := strings.TrimSpace(s)
		if v == "" {
			continue
		}
		if _, dup := seen[v]; dup {
			continue
		}
		seen[v] = struct{}{}
		out = append(out, v)
	}
	return out
}

func cleanCommands(in d1bCommandsInput) d1bCommandsInput {
	clean := func(list []string) []string {
		out := make([]string, 0, len(list))
		for _, item := range list {
			v := strings.TrimSpace(item)
			if v != "" {
				out = append(out, v)
			}
		}
		return out
	}
	return d1bCommandsInput{
		Prepare: clean(in.Prepare),
		Check:   clean(in.Check),
		Post:    clean(in.Post),
	}
}

func flattenCommands(in d1bCommandsInput) []string {
	out := make([]string, 0, len(in.Prepare)+len(in.Check)+len(in.Post))
	out = append(out, in.Prepare...)
	out = append(out, in.Check...)
	out = append(out, in.Post...)
	return out
}

func toRolesConfig(in d1bRolesInput) roles.Config {
	convert := func(role domain.RoleName, list []d1bRoleCandidateInput) []domain.RoleCandidate {
		out := make([]domain.RoleCandidate, 0, len(list))
		for i, c := range list {
			id := strings.TrimSpace(c.AgentID)
			if id == "" {
				continue
			}
			out = append(out, domain.RoleCandidate{
				Role:     role,
				Ordinal:  i,
				AgentID:  id,
				Model:    strings.TrimSpace(c.Model),
				Thinking: strings.TrimSpace(c.Thinking),
			})
		}
		return out
	}
	return roles.Config{
		Worker:   convert(domain.RoleWorker, in.Worker),
		Reviewer: convert(domain.RoleReviewer, in.Reviewer),
		Manager:  convert(domain.RoleManager, in.Manager),
	}
}

func collectAuthorizedAgents(cfg roles.Config) []d1bAuthorizedAgent {
	order := make([]string, 0)
	roleMap := make(map[string][]string)
	add := func(roleName string, list []domain.RoleCandidate) {
		for _, c := range list {
			if _, exists := roleMap[c.AgentID]; !exists {
				order = append(order, c.AgentID)
			}
			already := false
			for _, r := range roleMap[c.AgentID] {
				if r == roleName {
					already = true
					break
				}
			}
			if !already {
				roleMap[c.AgentID] = append(roleMap[c.AgentID], roleName)
			}
		}
	}
	add("worker", cfg.Worker)
	add("reviewer", cfg.Reviewer)
	add("manager", cfg.Manager)

	out := make([]d1bAuthorizedAgent, 0, len(order))
	for _, id := range order {
		out = append(out, d1bAuthorizedAgent{
			AgentID: id,
			Roles:   roleMap[id],
		})
	}
	return out
}

func isAbsoluteDir(dir string) bool {
	if strings.HasPrefix(dir, "/") {
		return true
	}
	if len(dir) >= 3 && ((dir[0] >= 'A' && dir[0] <= 'Z') || (dir[0] >= 'a' && dir[0] <= 'z')) && dir[1] == ':' && (dir[2] == '\\' || dir[2] == '/') {
		return true
	}
	return false
}

func evaluateCreateDraft(in d1bCreateDraftInput) d1bPreviewResult {
	template := strings.TrimSpace(in.Template)
	if template == "" {
		template = d1bTemplateChecklist
	}
	title := strings.TrimSpace(in.Title)
	host := strings.TrimSpace(in.Host)
	if host == "" {
		host = "local"
	}
	dir := strings.TrimSpace(in.Directory)
	if dir != "" && strings.HasPrefix(dir, "/") {
		dir = path.Clean(dir)
	}
	wsMode := strings.TrimSpace(in.WorkspaceMode)
	if wsMode == "" {
		wsMode = d1bWorkspaceWorktree
	}
	branch := strings.TrimSpace(in.TargetBranch)
	maxConc := in.MaxConcurrency
	if maxConc <= 0 {
		maxConc = 2
	}
	verifyMode := domain.VerificationMode(strings.TrimSpace(in.VerificationMode))
	if verifyMode == "" {
		verifyMode = domain.VerifyAll
	}
	acceptMode := store.AcceptanceMode(strings.TrimSpace(in.AcceptanceMode))
	if acceptMode == "" {
		acceptMode = store.AcceptanceOnDemand
	}
	planMode := store.PlanReviewPolicy(strings.TrimSpace(in.PlanReviewMode))
	if planMode == "" {
		planMode = store.PlanReviewFirstReview
	}

	cmds := cleanCommands(in.Commands)
	parsed := parseChecklistText(in.ChecklistText)
	roleCfg := toRolesConfig(in.Roles)
	issues := make([]d1bValidationIssue, 0)

	if template != d1bTemplateChecklist {
		issues = append(issues, d1bValidationIssue{
			Field:     "template",
			Code:      "template_unavailable",
			Message:   "Only the checklist template is available right now.",
			MessageZh: "当前仅开放「清单」模板，其他模板将在后续版本开放。",
		})
	}
	if title == "" {
		issues = append(issues, d1bValidationIssue{
			Field:     "title",
			Code:      "title_required",
			Message:   "Enter a name for this iteration.",
			MessageZh: "请填写迭代名称。",
		})
	}
	if dir == "" {
		issues = append(issues, d1bValidationIssue{
			Field:     "directory",
			Code:      "directory_required",
			Message:   "Enter the project directory path.",
			MessageZh: "请填写项目目录路径。",
		})
	} else if !isAbsoluteDir(dir) {
		issues = append(issues, d1bValidationIssue{
			Field:     "directory",
			Code:      "directory_not_absolute",
			Message:   "Project directory must be an absolute path.",
			MessageZh: "项目目录请填写绝对路径（如 /workspace/app）。",
		})
	}
	if wsMode != d1bWorkspaceWorktree && wsMode != d1bWorkspaceShared && wsMode != d1bWorkspaceIsolated {
		issues = append(issues, d1bValidationIssue{
			Field:     "workspaceMode",
			Code:      "invalid_workspace_mode",
			Message:   "Choose a valid workspace mode.",
			MessageZh: "请选择有效的工作目录方式。",
		})
	}
	if wsMode == d1bWorkspaceWorktree && branch == "" {
		issues = append(issues, d1bValidationIssue{
			Field:     "targetBranch",
			Code:      "branch_required",
			Message:   "Enter the target branch for Git worktrees.",
			MessageZh: "使用工作树时请填写目标分支（如 main）。",
		})
	}
	if len(parsed.Tasks) == 0 && len(parsed.Errors) == 0 {
		issues = append(issues, d1bValidationIssue{
			Field:     "checklistText",
			Code:      "checklist_empty",
			Message:   "Add at least one task to the checklist.",
			MessageZh: "请至少填写一件任务。",
		})
	}
	if len(parsed.Errors) > 0 {
		issues = append(issues, d1bValidationIssue{
			Field:     "checklistText",
			Code:      "checklist_invalid",
			Message:   fmt.Sprintf("Fix %d error(s) in the checklist before starting.", len(parsed.Errors)),
			MessageZh: fmt.Sprintf("清单中有 %d 处格式或依赖错误，请先修正。", len(parsed.Errors)),
		})
	}
	if maxConc > 32 {
		issues = append(issues, d1bValidationIssue{
			Field:     "maxConcurrency",
			Code:      "concurrency_too_high",
			Message:   "Concurrency must be between 1 and 32.",
			MessageZh: "同时执行件数请设在 1 到 32 之间。",
		})
	}
	if !verifyMode.Valid() {
		issues = append(issues, d1bValidationIssue{
			Field:     "verificationMode",
			Code:      "invalid_verification_mode",
			Message:   "Choose a valid verification mode.",
			MessageZh: "请选择有效的验收方式。",
		})
	}
	if !acceptMode.Valid() {
		issues = append(issues, d1bValidationIssue{
			Field:     "acceptanceMode",
			Code:      "invalid_acceptance_mode",
			Message:   "Choose a valid acceptance mode.",
			MessageZh: "请选择有效的接收方式。",
		})
	}
	if !planMode.Valid() {
		issues = append(issues, d1bValidationIssue{
			Field:     "planReviewMode",
			Code:      "invalid_plan_review_mode",
			Message:   "Choose a valid plan review mode.",
			MessageZh: "请选择有效的计划审核方式。",
		})
	}
	if in.WorkerDailyTokenLimit < 0 || in.ManagerDailyTokenLimit < 0 {
		issues = append(issues, d1bValidationIssue{
			Field:     "limits",
			Code:      "negative_limit",
			Message:   "Daily limits cannot be negative.",
			MessageZh: "每日上限不能为负数。",
		})
	}

	if err := roles.ValidateConfig(roleCfg, roles.Requirements{
		VerificationMode: verifyMode,
		NeedsManager:     false,
	}); err != nil {
		if len(roleCfg.Worker) == 0 {
			issues = append(issues, d1bValidationIssue{
				Field:     "roles.worker",
				Code:      "worker_required",
				Message:   "Select at least one worker agent.",
				MessageZh: "请至少选择 1 个干活的智能体。",
			})
		} else if verifyMode != domain.VerifyNone && len(roleCfg.Reviewer) == 0 {
			issues = append(issues, d1bValidationIssue{
				Field:     "roles.reviewer",
				Code:      "reviewer_required",
				Message:   "Select at least one reviewer agent, or switch verification to None.",
				MessageZh: "当前需要验收，请至少选择 1 个验收智能体，或把验收方式改为「不验」。",
			})
		} else {
			issues = append(issues, d1bValidationIssue{
				Field:     "roles",
				Code:      "roles_invalid",
				Message:   err.Error(),
				MessageZh: fmt.Sprintf("角色配置有误：%v", err),
			})
		}
	}

	authorizedAgents := collectAuthorizedAgents(roleCfg)
	purposes := domain.StartupGrantPurposes(verifyMode != domain.VerifyNone, len(roleCfg.Manager) > 0)

	summary := d1bPreviewSummary{
		Title:                  title,
		Template:               template,
		TaskCount:              len(parsed.Tasks),
		EdgeCount:              len(parsed.Edges),
		Host:                   host,
		Directory:              dir,
		WorkspaceMode:          wsMode,
		TargetBranch:           branch,
		Agents:                 authorizedAgents,
		Purposes:               purposes,
		Commands:               cmds,
		MaxConcurrency:         maxConc,
		WorkerDailyTokenLimit:  in.WorkerDailyTokenLimit,
		ManagerDailyTokenLimit: in.ManagerDailyTokenLimit,
		VerificationMode:       string(verifyMode),
		AcceptanceMode:         string(acceptMode),
		PlanReviewMode:         string(planMode),
	}

	var impact *d1bReauthImpact
	if in.PreviousScope != nil {
		impact = computeReauthImpact(*in.PreviousScope, summary)
	}

	return d1bPreviewResult{
		Valid:          len(issues) == 0,
		Issues:         issues,
		Parsed:         parsed,
		Summary:        summary,
		RequiresReauth: []string{"agents", "directory", "targetBranch", "commands"},
		NoReauthNeeded: []string{"maxConcurrency", "dailyLimits", "policies", "title"},
		BaselineImpact: impact,
	}
}

func computeReauthImpact(prev d1bScopeBaseline, next d1bPreviewSummary) *d1bReauthImpact {
	changed := make([]string, 0)
	if strings.TrimSpace(prev.Host) != "" && strings.TrimSpace(prev.Host) != next.Host {
		changed = append(changed, "host")
	}
	if strings.TrimSpace(prev.Directory) != next.Directory {
		changed = append(changed, "directory")
	}
	if strings.TrimSpace(prev.TargetBranch) != next.TargetBranch {
		changed = append(changed, "targetBranch")
	}

	prevAgents := sortedUnique(prev.Agents)
	nextAgents := make([]string, 0, len(next.Agents))
	for _, a := range next.Agents {
		nextAgents = append(nextAgents, a.AgentID)
	}
	nextAgents = sortedUnique(nextAgents)
	if !equalStringSlices(prevAgents, nextAgents) {
		changed = append(changed, "agents")
	}

	prevCmds := cleanCommands(prev.Commands)
	if !equalStringSlices(prevCmds.Prepare, next.Commands.Prepare) ||
		!equalStringSlices(prevCmds.Check, next.Commands.Check) ||
		!equalStringSlices(prevCmds.Post, next.Commands.Post) {
		changed = append(changed, "commands")
	}

	return &d1bReauthImpact{
		NeedsReauth:   len(changed) > 0,
		ChangedFields: changed,
	}
}

func sortedUnique(in []string) []string {
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, len(in))
	for _, s := range in {
		v := strings.TrimSpace(s)
		if v == "" {
			continue
		}
		if _, dup := seen[v]; dup {
			continue
		}
		seen[v] = struct{}{}
		out = append(out, v)
	}
	sort.Strings(out)
	return out
}

func equalStringSlices(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}
