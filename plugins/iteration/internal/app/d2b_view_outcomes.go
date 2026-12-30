package app

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"path"
	"sort"
	"strings"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/acceptance"
	"github.com/noir017/fleetherd/plugins/iteration/internal/artifacts"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/runprofile"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspaceclient"
)

const (
	d2bMaxPreviewTextBytes  = 256 * 1024
	d2bMaxPreviewImageBytes = 512 * 1024
	d2bMaxDownloadBytes     = 50 * 1024 * 1024
	d2bMaxDiffBytes         = 256 * 1024
	d2bReadChunkBytes       = 256 * 1024
	d2bStreamChunkBytes     = 64 * 1024
	d2bStreamWriteTimeout   = 5 * time.Minute
)

func init() {
	registerModule("d2b_view_outcomes", registerD2bViewOutcomes)
}

func registerD2bViewOutcomes(r *Registry, a *App) {
	r.Register(gatewayplugin.MethodViewsStream, a.handleViewsStream)
	r.RegisterViewMethod("ui.iteration.outcomes", a.handleViewIterationOutcomes)
	r.RegisterViewMethod("ui.iteration.outcomes.accept-batch", a.handleViewOutcomesAcceptBatch)
	r.RegisterViewMethod("ui.iteration.outcomes.diff", a.handleViewOutcomesDiff)
	r.RegisterViewMethod("ui.iteration.outcomes.preview", a.handleViewOutcomesPreview)
}

type outcomesIterationMeta struct {
	ID               string                  `json:"id"`
	Title            string                  `json:"title"`
	Status           domain.IterationStatus  `json:"status"`
	VerificationMode domain.VerificationMode `json:"verificationMode"`
	AcceptanceMode   store.AcceptanceMode    `json:"acceptanceMode"`
}

type outcomesCounts struct {
	TotalTasks         int `json:"totalTasks"`
	AcceptedCount      int `json:"acceptedCount"`
	PendingAcceptCount int `json:"pendingAcceptCount"`
	WaivedCount        int `json:"waivedCount"`
	UndeliveredCount   int `json:"undeliveredCount"`
	StaleCount         int `json:"staleCount"`
	ArtifactCount      int `json:"artifactCount"`
}

type outcomesCompletionSummary struct {
	ID                      int64    `json:"id"`
	Active                  bool     `json:"active"`
	StopReason              string   `json:"stopReason"`
	StopDetail              string   `json:"stopDetail,omitempty"`
	SucceededCount          int      `json:"succeededCount"`
	PendingAcceptCount      int      `json:"pendingAcceptCount"`
	BlockedCount            int      `json:"blockedCount"`
	FailedCount             int      `json:"failedCount"`
	WaitingHumanCount       int      `json:"waitingHumanCount"`
	SkippedOrCancelledCount int      `json:"skippedOrCancelledCount"`
	TotalTasks              int      `json:"totalTasks"`
	NextWakeAt              int64    `json:"nextWakeAt,omitempty"`
	NextStep                string   `json:"nextStep,omitempty"`
	WaitingHumanItems       []string `json:"waitingHumanItems,omitempty"`
	AcceptedAnyway          []string `json:"acceptedAnyway,omitempty"`
	TotalTokens             int64    `json:"totalTokens"`
	ManagerTokens           int64    `json:"managerTokens"`
	WorkerTokens            int64    `json:"workerTokens"`
	ReviewerTokens          int64    `json:"reviewerTokens"`
	UnknownTurnCount        int      `json:"unknownTurnCount"`
	OnNewTaskAfterStop      string   `json:"onNewTaskAfterStop,omitempty"`
	SummaryText             string   `json:"summaryText"`
	CompletedAt             int64    `json:"completedAt"`

	// Done, but on a branch of its own: the target branch does not have these yet. Empty once it is merged back.
	FallbackBranch    string   `json:"fallbackBranch,omitempty"`
	FallbackTargetRef string   `json:"fallbackTargetRef,omitempty"`
	FallbackTaskIDs   []string `json:"fallbackTaskIds,omitempty"`
}

type outcomesArtifactItem struct {
	RefID               string `json:"refId"`
	AttemptNo           int    `json:"attemptNo"`
	Kind                string `json:"kind"`
	Title               string `json:"title,omitempty"`
	Host                string `json:"host,omitempty"`
	WorkspaceRoot       string `json:"workspaceRoot,omitempty"`
	RelPath             string `json:"relPath,omitempty"`
	CommitSHA           string `json:"commitSha,omitempty"`
	LinkURL             string `json:"linkUrl,omitempty"`
	Digest              string `json:"digest"`
	SizeBytes           int64  `json:"sizeBytes"`
	FileCount           int    `json:"fileCount"`
	Status              string `json:"status"`
	LastCheckNote       string `json:"lastCheckNote,omitempty"`
	PreviewKind         string `json:"previewKind"` // text | markdown | image | download_only | directory | git_commit | link
	TooLargeForPreview  bool   `json:"tooLargeForPreview,omitempty"`
	TooLargeForDownload bool   `json:"tooLargeForDownload,omitempty"`
	MaxPreviewBytes     int64  `json:"maxPreviewBytes,omitempty"`
	MaxDownloadBytes    int64  `json:"maxDownloadBytes,omitempty"`
	IsRemote            bool   `json:"isRemote,omitempty"`
	CreatedAt           int64  `json:"createdAt"`
	VerifiedAt          int64  `json:"verifiedAt,omitempty"`
}

type outcomesCodeDelivery struct {
	Branch          string   `json:"branch,omitempty"`
	TargetRef       string   `json:"targetRef,omitempty"`
	BaseCommit      string   `json:"baseCommit,omitempty"`
	HeadCommit      string   `json:"headCommit,omitempty"`
	LandedCommit    string   `json:"landedCommit,omitempty"`
	ChangedFiles    []string `json:"changedFiles"`
	OutOfScopeFiles []string `json:"outOfScopeFiles,omitempty"`
	Violations      []string `json:"violations,omitempty"`
	LandingState    string   `json:"landingState,omitempty"`
	ConflictFiles   []string `json:"conflictFiles,omitempty"`
	FailedCommand   string   `json:"failedCommand,omitempty"`
	FailureOutput   string   `json:"failureOutput,omitempty"`
	FailureReason   string   `json:"failureReason,omitempty"`
	PushAttempted   bool     `json:"pushAttempted,omitempty"`
	PushSucceeded   bool     `json:"pushSucceeded,omitempty"`
	PushError       string   `json:"pushError,omitempty"`
	FallbackBranch  string   `json:"fallbackBranch,omitempty"`
	CanLoadDiff     bool     `json:"canLoadDiff"`
}

type outcomesNonGitDiffSummary struct {
	Added    []string `json:"added,omitempty"`
	Modified []string `json:"modified,omitempty"`
	Deleted  []string `json:"deleted,omitempty"`
}

type outcomesNonGitDelivery struct {
	WorkspaceMode   string                     `json:"workspaceMode,omitempty"`
	Status          string                     `json:"status,omitempty"`
	Reason          string                     `json:"reason,omitempty"`
	Detail          string                     `json:"detail,omitempty"`
	PreservedDirRel string                     `json:"preservedDirRel,omitempty"`
	PreservedCount  int                        `json:"preservedCount,omitempty"`
	CleanedIsolated bool                       `json:"cleanedIsolated,omitempty"`
	DiffSummary     *outcomesNonGitDiffSummary `json:"diffSummary,omitempty"`
}

type outcomesVerificationView struct {
	State                string                      `json:"state"` // passed | waived | rejected | invalidated | running | failed | none
	VerificationNo       int                         `json:"verificationNo,omitempty"`
	AttemptNo            int                         `json:"attemptNo,omitempty"`
	PolicyMode           domain.VerificationMode     `json:"policyMode,omitempty"`
	DecisionSource       string                      `json:"decisionSource,omitempty"`
	DecisionReason       string                      `json:"decisionReason,omitempty"`
	VerdictSummary       string                      `json:"verdictSummary,omitempty"`
	Evidence             []verification.EvidenceItem `json:"evidence,omitempty"`
	Findings             []string                    `json:"findings,omitempty"`
	ArtifactManifestHash string                      `json:"artifactManifestHash,omitempty"`
	CurrentManifestHash  string                      `json:"currentManifestHash,omitempty"`
	Stale                bool                        `json:"stale"`
	StaleReason          string                      `json:"staleReason,omitempty"`
	RequestHumanAccept   bool                        `json:"requestHumanAccept,omitempty"`
	HumanAcceptReason    string                      `json:"humanAcceptReason,omitempty"`
	VerdictAt            int64                       `json:"verdictAt,omitempty"`
	InvalidatedAt        int64                       `json:"invalidatedAt,omitempty"`
	InvalidatedReason    string                      `json:"invalidatedReason,omitempty"`
	TopicID              string                      `json:"topicId,omitempty"`
}

type outcomesAcceptanceView struct {
	Status               string   `json:"status"` // pending_human | accepted | rejected | landing_failed | invalidated | none
	DecidedBy            string   `json:"decidedBy,omitempty"`
	DecidedAt            int64    `json:"decidedAt,omitempty"`
	Reason               string   `json:"reason,omitempty"`
	AcceptedAnyway       bool     `json:"acceptedAnyway,omitempty"`
	Triggers             []string `json:"triggers,omitempty"`
	CanAccept            bool     `json:"canAccept"`
	CanReject            bool     `json:"canReject"`
	ExpectedManifestHash string   `json:"expectedManifestHash,omitempty"`
}

type outcomesTaskItem struct {
	TaskID          string                   `json:"taskId"`
	Title           string                   `json:"title"`
	Status          domain.TaskStatus        `json:"status"`
	Kind            domain.TaskKind          `json:"kind"`
	CurrentAttempt  int                      `json:"currentAttempt"`
	NeedsRecheck    bool                     `json:"needsRecheck,omitempty"`
	RecheckReason   string                   `json:"recheckReason,omitempty"`
	DeliveryState   string                   `json:"deliveryState"` // undelivered | delivered | pending_accept | accepted | rejected | failed
	DeliverySummary string                   `json:"deliverySummary,omitempty"`
	WaitingForHuman bool                     `json:"waitingForHuman,omitempty"`
	WaitReason      string                   `json:"waitReason,omitempty"`
	WaitDetail      string                   `json:"waitDetail,omitempty"`
	CanReopen       bool                     `json:"canReopen,omitempty"`
	Artifacts       []outcomesArtifactItem   `json:"artifacts"`
	CodeDelivery    *outcomesCodeDelivery    `json:"codeDelivery,omitempty"`
	NonGitDelivery  *outcomesNonGitDelivery  `json:"nonGitDelivery,omitempty"`
	Verification    outcomesVerificationView `json:"verification"`
	Acceptance      outcomesAcceptanceView   `json:"acceptance"`
}

type outcomesBatchArtifactBrief struct {
	RefID    string `json:"refId"`
	Kind     string `json:"kind"`
	Title    string `json:"title,omitempty"`
	Location string `json:"location,omitempty"`
}

type outcomesBatchItem struct {
	TaskID               string                       `json:"taskId"`
	Title                string                       `json:"title"`
	ArtifactCount        int                          `json:"artifactCount"`
	VerificationState    string                       `json:"verificationState"`
	ExpectedManifestHash string                       `json:"expectedManifestHash,omitempty"`
	Summary              string                       `json:"summary,omitempty"`
	Artifacts            []outcomesBatchArtifactBrief `json:"artifacts"`
}

func (a *App) handleViewIterationOutcomes(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	if _, err := RequireHumanViewActor(req); err != nil {
		return nil, err
	}
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if err := json.Unmarshal(req.Params, &in); err != nil || strings.TrimSpace(in.IterationID) == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	iterID := strings.TrimSpace(in.IterationID)
	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	iter, err := st.GetIteration(ctx, iterID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
		}
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}

	acceptMode := store.AcceptanceOnDemand
	if pol, polErr := st.GetAcceptancePolicy(ctx, iterID); polErr == nil && pol.Mode.Valid() {
		acceptMode = pol.Mode
	}

	tasks, err := st.ListTasks(ctx, iterID)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	allArtifacts, err := st.ListArtifacts(ctx, iterID, "")
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	artifactsByTask := make(map[string][]store.TaskArtifact)
	for _, art := range allArtifacts {
		artifactsByTask[art.TaskID] = append(artifactsByTask[art.TaskID], art)
	}

	held, err := st.HeldWork(ctx, iterID)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	var completionSummary *outcomesCompletionSummary
	if rec, ok, sumErr := st.GetActiveCompletionSummary(ctx, iterID); sumErr == nil && ok {
		rec, _ = runprofile.AsOfNow(rec, held[iterID])
		completionSummary = buildOutcomesCompletionSummary(rec)
	} else if recs, listErr := st.ListCompletionSummaries(ctx, iterID); listErr == nil && len(recs) > 0 {
		rec, _ := runprofile.AsOfNow(recs[0], held[iterID])
		completionSummary = buildOutcomesCompletionSummary(rec)
	}

	counts := outcomesCounts{
		TotalTasks: len(tasks),
	}
	hold := activeLandingHold(ctx, st, iterID)
	waitingDecisions, _ := a.listPendingDecisions(ctx, st, iterID)
	if waitingDecisions == nil {
		waitingDecisions = []store.PendingDecisionRow{}
	}
	waitingByTask := make(map[string]store.PendingDecisionRow, len(waitingDecisions))
	for _, wd := range waitingDecisions {
		if wd.TaskID != "" && wd.Kind != "landing_hold" {
			if _, exists := waitingByTask[wd.TaskID]; !exists {
				waitingByTask[wd.TaskID] = wd
			}
		}
	}
	taskViews := make([]outcomesTaskItem, 0, len(tasks))
	batchItems := make([]outcomesBatchItem, 0)

	for _, t := range tasks {
		wd, hasWD := waitingByTask[t.ID]
		var wdPtr *store.PendingDecisionRow
		if hasWD {
			wdPtr = &wd
		}
		tv := buildOutcomesTaskItem(ctx, st, iterID, iter.Status, t, artifactsByTask[t.ID], hold, wdPtr)
		counts.ArtifactCount += len(tv.Artifacts)
		switch tv.DeliveryState {
		case "accepted":
			counts.AcceptedCount++
		case "pending_accept":
			counts.PendingAcceptCount++
		case "undelivered":
			counts.UndeliveredCount++
		}
		if tv.Verification.State == "waived" {
			counts.WaivedCount++
		}
		if tv.Verification.Stale {
			counts.StaleCount++
		}
		if tv.Acceptance.CanAccept {
			briefs := make([]outcomesBatchArtifactBrief, 0, len(tv.Artifacts))
			for _, art := range tv.Artifacts {
				briefs = append(briefs, outcomesBatchArtifactBrief{
					RefID:    art.RefID,
					Kind:     art.Kind,
					Title:    art.Title,
					Location: artifactDisplayLocation(art),
				})
			}
			batchItems = append(batchItems, outcomesBatchItem{
				TaskID:               tv.TaskID,
				Title:                tv.Title,
				ArtifactCount:        len(tv.Artifacts),
				VerificationState:    tv.Verification.State,
				ExpectedManifestHash: tv.Acceptance.ExpectedManifestHash,
				Summary:              tv.DeliverySummary,
				Artifacts:            briefs,
			})
		}
		taskViews = append(taskViews, tv)
	}

	sort.SliceStable(taskViews, func(i, j int) bool {
		pi := outcomesTaskSortRank(taskViews[i])
		pj := outcomesTaskSortRank(taskViews[j])
		if pi != pj {
			return pi < pj
		}
		return taskViews[i].TaskID < taskViews[j].TaskID
	})

	latestSeq, _ := st.LatestEventSeq(ctx)
	return map[string]any{
		"iteration": outcomesIterationMeta{
			ID:               iter.ID,
			Title:            iter.Title,
			Status:           iter.Status,
			VerificationMode: iter.VerificationMode,
			AcceptanceMode:   acceptMode,
		},
		"completionSummary": completionSummary,
		"waitingDecisions":  waitingDecisions,
		"landingHold":       hold,
		"counts":            counts,
		"batchAcceptable":   batchItems,
		"tasks":             taskViews,
		"revision":          a.viewHub().Revision(),
		"latestSeq":         latestSeq,
	}, nil
}

func buildOutcomesCompletionSummary(rec store.CompletionSummaryRecord) *outcomesCompletionSummary {
	out := &outcomesCompletionSummary{
		ID:                      rec.ID,
		Active:                  rec.Active,
		StopReason:              rec.StopReason,
		StopDetail:              rec.StopDetail,
		SucceededCount:          rec.SucceededCount,
		FailedCount:             rec.FailedCount,
		WaitingHumanCount:       rec.WaitingHumanCount,
		SkippedOrCancelledCount: rec.SkippedOrCancelledCount,
		TotalTasks:              rec.TotalTasks,
		TotalTokens:             rec.TotalTokens,
		ManagerTokens:           rec.ManagerTokens,
		WorkerTokens:            rec.WorkerTokens,
		ReviewerTokens:          rec.ReviewerTokens,
		UnknownTurnCount:        rec.UnknownTurnCount,
		OnNewTaskAfterStop:      rec.OnNewTaskAfterStop,
		SummaryText:             rec.SummaryText,
		CompletedAt:             rec.CompletedAt,
	}
	if strings.TrimSpace(rec.PayloadJSON) != "" && strings.TrimSpace(rec.PayloadJSON) != "{}" {
		var extra struct {
			PendingAcceptCount int      `json:"pendingAcceptCount"`
			BlockedCount       int      `json:"blockedCount"`
			NextWakeAt         int64    `json:"nextWakeAt"`
			NextStep           string   `json:"nextStep"`
			FallbackBranch     string   `json:"fallbackBranch"`
			FallbackTargetRef  string   `json:"fallbackTargetRef"`
			FallbackTaskIDs    []string `json:"fallbackTaskIds"`
			AcceptedAnyway     []string `json:"acceptedAnyway"`
			WaitingHumanTasks  []struct {
				TaskID string `json:"taskId"`
				Title  string `json:"title"`
			} `json:"waitingHumanTasks"`
		}
		if json.Unmarshal([]byte(rec.PayloadJSON), &extra) == nil {
			out.PendingAcceptCount = extra.PendingAcceptCount
			out.BlockedCount = extra.BlockedCount
			out.NextWakeAt = extra.NextWakeAt
			out.NextStep = extra.NextStep
			out.AcceptedAnyway = extra.AcceptedAnyway
			out.FallbackBranch, out.FallbackTargetRef, out.FallbackTaskIDs = extra.FallbackBranch, extra.FallbackTargetRef, extra.FallbackTaskIDs
			for _, item := range extra.WaitingHumanTasks {
				label := strings.TrimSpace(item.Title)
				if label == "" {
					label = item.TaskID
				}
				if label != "" {
					out.WaitingHumanItems = append(out.WaitingHumanItems, label)
				}
			}
		}
	}
	return out
}

func outcomesTaskSortRank(t outcomesTaskItem) int {
	switch {
	case t.Acceptance.CanAccept || t.DeliveryState == "pending_accept":
		return 0
	case t.WaitingForHuman:
		return 1
	case t.Verification.Stale || t.Acceptance.Status == string(store.AcceptanceStatusLandingFailed):
		return 2
	case len(t.Artifacts) > 0 && t.DeliveryState != "accepted":
		return 3
	case t.DeliveryState == "accepted":
		return 4
	default:
		return 5
	}
}

func artifactLogicalKey(a store.TaskArtifact) string {
	switch a.Kind {
	case "file", "directory":
		if rel := strings.TrimSpace(a.RelPath); rel != "" {
			return a.Kind + "\x00" + path.Clean(rel)
		}
	case "link":
		if u := strings.TrimSpace(a.LinkURL); u != "" {
			return a.Kind + "\x00" + u
		}
	case "git_commit":
		if title := strings.TrimSpace(a.Title); title != "" {
			return a.Kind + "\x00" + title
		}
	}
	return a.RefID
}

func dedupeLatestArtifacts(raw []store.TaskArtifact) []store.TaskArtifact {
	if len(raw) <= 1 {
		return raw
	}
	bestIdx := make(map[string]int, len(raw))
	for i, a := range raw {
		key := artifactLogicalKey(a)
		prev, ok := bestIdx[key]
		if !ok {
			bestIdx[key] = i
			continue
		}
		p := raw[prev]
		if a.AttemptNo > p.AttemptNo ||
			(a.AttemptNo == p.AttemptNo && a.CreatedAt > p.CreatedAt) ||
			(a.AttemptNo == p.AttemptNo && a.CreatedAt == p.CreatedAt && a.RefID > p.RefID) {
			bestIdx[key] = i
		}
	}
	keep := make(map[int]struct{}, len(bestIdx))
	for _, idx := range bestIdx {
		keep[idx] = struct{}{}
	}
	out := make([]store.TaskArtifact, 0, len(bestIdx))
	for i, a := range raw {
		if _, ok := keep[i]; ok {
			out = append(out, a)
		}
	}
	return out
}

func buildOutcomesTaskItem(
	ctx context.Context,
	st *store.Store,
	iterID string,
	iterStatus domain.IterationStatus,
	t domain.Task,
	rawArtifacts []store.TaskArtifact,
	hold *landingHoldView,
	waitingDec *store.PendingDecisionRow,
) outcomesTaskItem {
	displayArtifacts := dedupeLatestArtifacts(rawArtifacts)
	arts := make([]outcomesArtifactItem, 0, len(displayArtifacts))
	hasBrokenArtifact := false
	for _, a := range displayArtifacts {
		item := toOutcomesArtifactItem(a)
		if a.Status == store.ArtifactStatusMissing || a.Status == store.ArtifactStatusReplaced || a.Status == store.ArtifactStatusNeedsRepair {
			hasBrokenArtifact = true
		}
		arts = append(arts, item)
	}

	_, _, currentManifestHash := verification.BuildArtifactSnapshot(rawArtifacts)

	var deliverySummary string
	if attempts, err := st.ListAttempts(ctx, iterID, t.ID); err == nil && len(attempts) > 0 {
		for i := len(attempts) - 1; i >= 0; i-- {
			if s := strings.TrimSpace(attempts[i].Summary); s != "" {
				deliverySummary = s
				break
			}
		}
	}

	verifView := buildOutcomesVerificationView(ctx, st, iterID, t.ID, currentManifestHash, hasBrokenArtifact)
	acceptView := buildOutcomesAcceptanceView(ctx, st, iterID, t, verifView, currentManifestHash)
	codeView := buildOutcomesCodeDelivery(ctx, st, iterID, t.ID, hold)
	nonGitView := buildOutcomesNonGitDelivery(ctx, st, iterID, t.ID)

	deliveryState := classifyDeliveryState(t.Status, len(arts) > 0, deliverySummary != "", codeView != nil)
	_, _, _, _, _, canReopen := computeTaskCapabilities(iterStatus, t)
	waitingForHuman := waitingDec != nil
	waitReason := strings.TrimSpace(t.WaitReason)
	waitDetail := ""
	if waitingDec != nil {
		if strings.TrimSpace(waitingDec.WaitCode) != "" {
			waitReason = strings.TrimSpace(waitingDec.WaitCode)
		}
		if strings.TrimSpace(waitingDec.Detail) != "" {
			waitDetail = strings.TrimSpace(waitingDec.Detail)
		} else if strings.TrimSpace(waitingDec.Summary) != "" && strings.TrimSpace(waitingDec.Summary) != waitReason {
			waitDetail = strings.TrimSpace(waitingDec.Summary)
		}
	} else if t.Status == domain.TaskBlocked || t.Status == domain.TaskFailed {
		if rs, rErr := st.GetTaskReworkState(ctx, iterID, t.ID); rErr == nil {
			waitDetail = formatBlockReportDetail(rs.BlockReportJSON, waitReason)
		}
	}

	return outcomesTaskItem{
		TaskID:          t.ID,
		Title:           t.Title,
		Status:          t.Status,
		Kind:            t.Kind,
		CurrentAttempt:  t.CurrentAttempt,
		NeedsRecheck:    t.NeedsRecheck,
		RecheckReason:   t.RecheckReason,
		DeliveryState:   deliveryState,
		DeliverySummary: deliverySummary,
		WaitingForHuman: waitingForHuman,
		WaitReason:      waitReason,
		WaitDetail:      waitDetail,
		CanReopen:       canReopen,
		Artifacts:       arts,
		CodeDelivery:    codeView,
		NonGitDelivery:  nonGitView,
		Verification:    verifView,
		Acceptance:      acceptView,
	}
}

func classifyDeliveryState(status domain.TaskStatus, hasArtifacts, hasSummary, hasCode bool) string {
	switch status {
	case domain.TaskAccepted:
		return "accepted"
	case domain.TaskPendingAccept:
		return "pending_accept"
	case domain.TaskReopened:
		return "rejected"
	case domain.TaskFailed, domain.TaskBlocked:
		return "failed"
	default:
		if hasArtifacts || hasSummary || hasCode {
			return "delivered"
		}
		return "undelivered"
	}
}

func buildOutcomesVerificationView(
	ctx context.Context,
	st *store.Store,
	iterID, taskID, currentManifestHash string,
	hasBrokenArtifact bool,
) outcomesVerificationView {
	run, err := st.GetLatestVerificationRun(ctx, iterID, taskID)
	if err != nil {
		return outcomesVerificationView{
			State:               "none",
			CurrentManifestHash: currentManifestHash,
		}
	}
	var evidence []verification.EvidenceItem
	if strings.TrimSpace(run.EvidenceJSON) != "" {
		_ = json.Unmarshal([]byte(run.EvidenceJSON), &evidence)
	}
	var findings []string
	if strings.TrimSpace(run.FindingsJSON) != "" {
		_ = json.Unmarshal([]byte(run.FindingsJSON), &findings)
	}

	state := mapVerificationOutcomeState(run.Outcome)
	stale := false
	staleReason := ""
	if run.Outcome == store.VerificationInvalidated {
		stale = true
		staleReason = run.InvalidatedReason
		if staleReason == "" {
			staleReason = run.OutcomeReason
		}
	} else if (run.Outcome == store.VerificationPassed || run.Outcome == store.VerificationWaived) &&
		run.ArtifactManifestHash != "" && currentManifestHash != "" && run.ArtifactManifestHash != currentManifestHash {
		stale = true
		staleReason = "artifact_manifest_changed"
	} else if (run.Outcome == store.VerificationPassed || run.Outcome == store.VerificationWaived) && hasBrokenArtifact {
		stale = true
		staleReason = "artifact_changed_or_missing"
	}

	return outcomesVerificationView{
		State:                state,
		VerificationNo:       run.VerificationNo,
		AttemptNo:            run.AttemptNo,
		PolicyMode:           run.PolicyMode,
		DecisionSource:       run.DecisionSource,
		DecisionReason:       run.DecisionReason,
		VerdictSummary:       run.VerdictSummary,
		Evidence:             evidence,
		Findings:             findings,
		ArtifactManifestHash: run.ArtifactManifestHash,
		CurrentManifestHash:  currentManifestHash,
		Stale:                stale,
		StaleReason:          staleReason,
		RequestHumanAccept:   run.RequestHumanAccept,
		HumanAcceptReason:    run.HumanAcceptReason,
		VerdictAt:            run.VerdictAt,
		InvalidatedAt:        run.InvalidatedAt,
		InvalidatedReason:    run.InvalidatedReason,
		TopicID:              run.TopicID,
	}
}

func mapVerificationOutcomeState(o store.VerificationOutcome) string {
	switch o {
	case store.VerificationPassed:
		return "passed"
	case store.VerificationWaived:
		return "waived"
	case store.VerificationRejected:
		return "rejected"
	case store.VerificationInvalidated:
		return "invalidated"
	case store.VerificationFailed:
		return "failed"
	case store.VerificationOpening, store.VerificationRunning, store.VerificationPaused, store.VerificationTakenOver:
		return "running"
	default:
		return "none"
	}
}

func buildOutcomesAcceptanceView(
	ctx context.Context,
	st *store.Store,
	iterID string,
	t domain.Task,
	verif outcomesVerificationView,
	currentManifestHash string,
) outcomesAcceptanceView {
	rec, err := st.GetLatestAcceptanceRecord(ctx, iterID, t.ID)
	view := outcomesAcceptanceView{
		Status:               "none",
		ExpectedManifestHash: currentManifestHash,
	}
	if err == nil {
		view.Status = string(rec.Status)
		view.DecidedBy = rec.DecidedBy
		view.DecidedAt = rec.DecidedAt
		view.Reason = rec.Reason
		view.AcceptedAnyway = rec.AcceptedAnyway()
		if strings.TrimSpace(rec.TriggersJSON) != "" {
			_ = json.Unmarshal([]byte(rec.TriggersJSON), &view.Triggers)
		}
		if rec.ArtifactManifestHash != "" {
			view.ExpectedManifestHash = rec.ArtifactManifestHash
		}
	}

	if t.Status == domain.TaskPendingAccept {
		view.CanReject = true
		if !verif.Stale && (verif.State == "passed" || verif.State == "waived") {
			view.CanAccept = true
		}
		if view.Status == "none" {
			view.Status = string(store.AcceptanceStatusPendingHuman)
		}
	}
	return view
}

func buildOutcomesCodeDelivery(ctx context.Context, st *store.Store, iterID, taskID string, hold *landingHoldView) *outcomesCodeDelivery {
	gitRecs, gitErr := st.ListTaskGitRecords(ctx, iterID, taskID)
	landingRuns, landErr := st.ListLandingRuns(ctx, iterID, taskID, 1)
	hasGit := gitErr == nil && len(gitRecs) > 0
	hasLand := landErr == nil && len(landingRuns) > 0
	if !hasGit && !hasLand {
		return nil
	}
	out := &outcomesCodeDelivery{
		ChangedFiles: []string{},
	}
	if hasGit {
		latest := gitRecs[len(gitRecs)-1]
		out.Branch = latest.Branch
		out.TargetRef = latest.TargetRef
		out.BaseCommit = latest.BaseCommit
		out.HeadCommit = latest.HeadCommit
		_ = json.Unmarshal([]byte(latest.ChangedFilesJSON), &out.ChangedFiles)
		_ = json.Unmarshal([]byte(latest.OutOfScopeFilesJSON), &out.OutOfScopeFiles)
		_ = json.Unmarshal([]byte(latest.ViolationsJSON), &out.Violations)
		if latest.RepoRoot != "" && (latest.HeadCommit != "" || latest.BaseCommit != "") {
			out.CanLoadDiff = true
		}
	}
	if hasLand {
		lr := landingRuns[0]
		if out.Branch == "" {
			out.Branch = lr.TaskBranch
		}
		if out.TargetRef == "" {
			out.TargetRef = lr.TargetRef
		}
		if out.BaseCommit == "" {
			out.BaseCommit = lr.BaseTargetCommit
		}
		if out.HeadCommit == "" {
			out.HeadCommit = lr.TaskHeadCommit
		}
		out.LandedCommit = lr.LandedCommit
		out.LandingState = string(lr.State)
		_ = json.Unmarshal([]byte(lr.ConflictFilesJSON), &out.ConflictFiles)
		out.FailedCommand = lr.FailedCommand
		out.FailureOutput = lr.FailureOutput
		out.FailureReason = lr.FailureReason
		out.PushAttempted = lr.PushAttempted
		out.PushSucceeded = lr.PushSucceeded
		out.PushError = lr.PushError
		if lr.RepoRoot != "" && (lr.TaskHeadCommit != "" || lr.LandedCommit != "") {
			out.CanLoadDiff = true
		}
		if out.LandingState == string(store.LandingStateLanded) && hold != nil {
			if co, ok, cErr := st.GetLandingCheckoutAttempt(ctx, lr.ID); cErr == nil && ok && co.FallbackBranch == hold.Branch {
				out.FallbackBranch = hold.Branch
				out.LandingState = "landed_fallback"
			}
		}
	}
	return out
}

func buildOutcomesNonGitDelivery(ctx context.Context, st *store.Store, iterID, taskID string) *outcomesNonGitDelivery {
	runs, err := st.ListNonGitLandingRuns(ctx, iterID, taskID, 1)
	if err != nil || len(runs) == 0 {
		return nil
	}
	r := runs[0]
	out := &outcomesNonGitDelivery{
		WorkspaceMode:   string(r.WorkspaceMode),
		Status:          r.Status,
		Reason:          r.Reason,
		Detail:          r.Detail,
		PreservedDirRel: r.PreservedDirRel,
		PreservedCount:  r.PreservedCount,
		CleanedIsolated: r.CleanedIsolated,
	}
	if strings.TrimSpace(r.DiffSummaryJSON) != "" {
		var diff outcomesNonGitDiffSummary
		if err := json.Unmarshal([]byte(r.DiffSummaryJSON), &diff); err == nil {
			if len(diff.Added) > 0 || len(diff.Modified) > 0 || len(diff.Deleted) > 0 {
				out.DiffSummary = &diff
			}
		}
	}
	return out
}

func toOutcomesArtifactItem(a store.TaskArtifact) outcomesArtifactItem {
	previewKind, maxPreview := classifyArtifactPreview(a.Kind, a.RelPath)
	host := strings.TrimSpace(a.Host)
	isRemote := host != "" && host != "local"
	tooLargePreview := a.Kind == store.ArtifactKindFile && maxPreview > 0 && a.SizeBytes > maxPreview
	tooLargeDownload := a.Kind == store.ArtifactKindFile && a.SizeBytes > d2bMaxDownloadBytes
	return outcomesArtifactItem{
		RefID:               a.RefID,
		AttemptNo:           a.AttemptNo,
		Kind:                a.Kind,
		Title:               a.Title,
		Host:                host,
		WorkspaceRoot:       a.WorkspaceRoot,
		RelPath:             a.RelPath,
		CommitSHA:           a.CommitSHA,
		LinkURL:             a.LinkURL,
		Digest:              a.Digest,
		SizeBytes:           a.SizeBytes,
		FileCount:           a.FileCount,
		Status:              a.Status,
		LastCheckNote:       a.LastCheckNote,
		PreviewKind:         previewKind,
		TooLargeForPreview:  tooLargePreview,
		TooLargeForDownload: tooLargeDownload,
		MaxPreviewBytes:     maxPreview,
		MaxDownloadBytes:    d2bMaxDownloadBytes,
		IsRemote:            isRemote,
		CreatedAt:           a.CreatedAt,
		VerifiedAt:          a.VerifiedAt,
	}
}

func artifactDisplayLocation(a outcomesArtifactItem) string {
	switch a.Kind {
	case store.ArtifactKindGitCommit:
		if len(a.CommitSHA) > 12 {
			return a.CommitSHA[:12]
		}
		return a.CommitSHA
	case store.ArtifactKindLink:
		return a.LinkURL
	default:
		return a.RelPath
	}
}

// classifyArtifactPreview decides how an artifact can be viewed safely.
// SVG and HTML are never rendered as live images or HTML because untrusted files must never run scripts.
func classifyArtifactPreview(kind, relPath string) (string, int64) {
	switch kind {
	case store.ArtifactKindDirectory:
		return "directory", 0
	case store.ArtifactKindGitCommit:
		return "git_commit", d2bMaxDiffBytes
	case store.ArtifactKindLink:
		return "link", 0
	}
	ext := strings.ToLower(path.Ext(strings.TrimSpace(relPath)))
	base := strings.ToLower(path.Base(strings.TrimSpace(relPath)))
	switch ext {
	case ".md", ".markdown", ".mdx":
		return "markdown", d2bMaxPreviewTextBytes
	case ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp":
		return "image", d2bMaxPreviewImageBytes
	case ".txt", ".log", ".json", ".yaml", ".yml", ".toml", ".xml", ".csv", ".tsv",
		".go", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".rs", ".sh",
		".bash", ".zsh", ".css", ".scss", ".html", ".htm", ".svg", ".sql", ".diff",
		".patch", ".ini", ".conf", ".cfg", ".env", ".properties", ".java", ".kt",
		".c", ".h", ".cpp", ".hpp", ".rb", ".php", ".swift", ".tf", ".hcl":
		return "text", d2bMaxPreviewTextBytes
	}
	switch base {
	case "readme", "license", "makefile", "dockerfile", "changelog", ".gitignore":
		return "text", d2bMaxPreviewTextBytes
	}
	return "download_only", 0
}

func previewMimeType(relPath string) string {
	switch strings.ToLower(path.Ext(strings.TrimSpace(relPath))) {
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".gif":
		return "image/gif"
	case ".webp":
		return "image/webp"
	case ".bmp":
		return "image/bmp"
	case ".md", ".markdown", ".mdx":
		return "text/markdown; charset=utf-8"
	case ".json":
		return "application/json; charset=utf-8"
	default:
		return "application/octet-stream"
	}
}

func cleanSafeSubPath(sub string) (string, error) {
	trimmed := strings.TrimSpace(sub)
	if trimmed == "" {
		return "", nil
	}
	if strings.ContainsRune(trimmed, 0) {
		return "", errors.New("invalid subPath")
	}
	norm := strings.ReplaceAll(trimmed, "\\", "/")
	if strings.HasPrefix(norm, "/") {
		return "", errors.New("subPath must be relative")
	}
	cleaned := path.Clean(norm)
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return "", errors.New("subPath escapes artifact directory")
	}
	return cleaned, nil
}

func (a *App) resolveArtifactGrantID(ctx context.Context, st *store.Store, iterID, taskID string, attemptNo int) string {
	if cfg, err := st.GetLandingConfig(ctx, iterID); err == nil && strings.TrimSpace(cfg.GrantID) != "" {
		return strings.TrimSpace(cfg.GrantID)
	}
	if attemptNo > 0 {
		if wsRec, err := st.GetTaskWorkspace(ctx, iterID, taskID, attemptNo); err == nil && strings.TrimSpace(wsRec.GrantID) != "" {
			return strings.TrimSpace(wsRec.GrantID)
		}
	}
	if vr, err := st.GetLatestVerificationRun(ctx, iterID, taskID); err == nil && strings.TrimSpace(vr.GrantID) != "" {
		return strings.TrimSpace(vr.GrantID)
	}
	return ""
}

func (a *App) handleViewOutcomesPreview(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	if _, err := RequireHumanViewActor(req); err != nil {
		return nil, err
	}
	var in struct {
		IterationID string `json:"iterationId"`
		RefID       string `json:"refId"`
		SubPath     string `json:"subPath,omitempty"`
	}
	if err := json.Unmarshal(req.Params, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid ui.iteration.outcomes.preview params", nil)
	}
	iterID := strings.TrimSpace(in.IterationID)
	refID := strings.TrimSpace(in.RefID)
	if iterID == "" || refID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId and refId are required", nil)
	}
	subPath, err := cleanSafeSubPath(in.SubPath)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	}

	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	art, err := st.GetArtifact(ctx, refID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "artifact not found", nil)
		}
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	if art.IterationID != iterID {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, "artifact does not belong to iteration", nil)
	}

	if art.Kind == store.ArtifactKindLink {
		safe := strings.HasPrefix(art.LinkURL, "https://") || strings.HasPrefix(art.LinkURL, "http://")
		return map[string]any{
			"refId":       art.RefID,
			"kind":        art.Kind,
			"previewKind": "link",
			"title":       art.Title,
			"linkUrl":     art.LinkURL,
			"safe":        safe,
			"stale":       art.Status != store.ArtifactStatusVerified,
		}, nil
	}

	ws, err := a.WorkspaceClient()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	if art.LandedCommit == "" && art.Status == store.ArtifactStatusMissing {
		if backfilled, ok := a.tryBackfillArtifact(ctx, st, ws, art); ok {
			art = backfilled
		}
	}
	host := strings.TrimSpace(art.Host)
	if host == "" {
		host = "local"
	}
	grantID := a.resolveArtifactGrantID(ctx, st, iterID, art.TaskID, art.AttemptNo)
	opened, err := ws.Open(ctx, gatewayplugin.WorkspaceOpenParams{
		Host:    host,
		Root:    art.WorkspaceRoot,
		GrantID: grantID,
	})
	if err != nil && art.LandedCommit == "" {
		if backfilled, ok := a.tryBackfillArtifact(ctx, st, ws, art); ok {
			art = backfilled
			if h := strings.TrimSpace(art.Host); h != "" {
				host = h
			}
			opened, err = ws.Open(ctx, gatewayplugin.WorkspaceOpenParams{
				Host:    host,
				Root:    art.WorkspaceRoot,
				GrantID: grantID,
			})
		}
	}
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("open artifact workspace: %v", err), nil)
	}
	defer func() {
		_, _ = ws.Close(ctx, gatewayplugin.WorkspaceCloseParams{WorkspaceRef: opened.WorkspaceRef, Host: host})
	}()

	if art.Kind == store.ArtifactKindGitCommit {
		return a.previewGitCommitArtifact(ctx, ws, opened.WorkspaceRef, host, grantID, art)
	}

	targetRel := art.RelPath
	if art.Kind == store.ArtifactKindDirectory && subPath != "" {
		targetRel = path.Join(art.RelPath, subPath)
	}

	if art.LandedCommit != "" {
		if entries, isDir, listErr := artifacts.ListGitDir(ctx, ws, opened.WorkspaceRef, host, grantID, art.LandedCommit, targetRel); listErr != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("list git directory: %v", listErr), nil)
		} else if isDir {
			return buildDirectoryPreviewResponse(art, host, targetRel, subPath, entries), nil
		}
		snap, snapErr := artifacts.OpenGitSnapshot(ctx, st, ws, opened.WorkspaceRef, host, grantID, art.LandedCommit)
		if snapErr != nil {
			return map[string]any{
				"refId":    art.RefID,
				"kind":     art.Kind,
				"relPath":  targetRel,
				"host":     host,
				"missing":  true,
				"stale":    true,
				"filename": path.Base(targetRel),
			}, nil
		}
		defer snap.Close(ctx)
		return a.previewFileFromPath(ctx, ws, opened.WorkspaceRef, host, art, targetRel, subPath, snap.Path(targetRel))
	}

	stat, err := ws.Stat(ctx, gatewayplugin.WorkspaceStatParams{
		WorkspaceRef:  opened.WorkspaceRef,
		Host:          host,
		Path:          targetRel,
		IncludeSHA256: true,
	})
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("stat artifact: %v", err), nil)
	}
	if !stat.Exists {
		return map[string]any{
			"refId":    art.RefID,
			"kind":     art.Kind,
			"relPath":  targetRel,
			"host":     host,
			"missing":  true,
			"stale":    true,
			"filename": path.Base(targetRel),
		}, nil
	}

	if stat.Dir != nil && *stat.Dir {
		listRes, listErr := ws.ListDir(ctx, gatewayplugin.WorkspaceListDirParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         host,
			Path:         targetRel,
		})
		if listErr != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("list directory: %v", listErr), nil)
		}
		return buildDirectoryPreviewResponse(art, host, targetRel, subPath, listRes.Entries), nil
	}
	return a.previewFileFromStat(ctx, ws, opened.WorkspaceRef, host, art, targetRel, subPath, targetRel, stat)
}

func buildDirectoryPreviewResponse(
	art store.TaskArtifact,
	host, targetRel, subPath string,
	rawEntries []gatewayplugin.WorkspaceDirEntry,
) map[string]any {
	type dirEntryView struct {
		Name        string `json:"name"`
		SubPath     string `json:"subPath"`
		Dir         bool   `json:"dir"`
		PreviewKind string `json:"previewKind"`
	}
	entries := make([]dirEntryView, 0, len(rawEntries))
	for _, e := range rawEntries {
		childSub := e.Name
		if subPath != "" {
			childSub = path.Join(subPath, e.Name)
		}
		pk := "directory"
		if !e.Dir {
			pk, _ = classifyArtifactPreview(store.ArtifactKindFile, e.Name)
		}
		entries = append(entries, dirEntryView{
			Name:        e.Name,
			SubPath:     childSub,
			Dir:         e.Dir,
			PreviewKind: pk,
		})
	}
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].Dir != entries[j].Dir {
			return entries[i].Dir
		}
		return entries[i].Name < entries[j].Name
	})
	return map[string]any{
		"refId":       art.RefID,
		"kind":        store.ArtifactKindDirectory,
		"previewKind": "directory",
		"host":        host,
		"relPath":     targetRel,
		"subPath":     subPath,
		"filename":    path.Base(targetRel),
		"entries":     entries,
		"stale":       art.Status != store.ArtifactStatusVerified,
	}
}

func (a *App) previewFileFromPath(
	ctx context.Context,
	ws workspaceclient.Client,
	wsRef, host string,
	art store.TaskArtifact,
	targetRel, subPath, readPath string,
) (any, error) {
	stat, err := ws.Stat(ctx, gatewayplugin.WorkspaceStatParams{
		WorkspaceRef:  wsRef,
		Host:          host,
		Path:          readPath,
		IncludeSHA256: true,
	})
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("stat artifact: %v", err), nil)
	}
	if !stat.Exists || (stat.Dir != nil && *stat.Dir) {
		return map[string]any{
			"refId":    art.RefID,
			"kind":     art.Kind,
			"relPath":  targetRel,
			"host":     host,
			"missing":  true,
			"stale":    true,
			"filename": path.Base(targetRel),
		}, nil
	}
	return a.previewFileFromStat(ctx, ws, wsRef, host, art, targetRel, subPath, readPath, stat)
}

func (a *App) previewFileFromStat(
	ctx context.Context,
	ws workspaceclient.Client,
	wsRef, host string,
	art store.TaskArtifact,
	targetRel, subPath, readPath string,
	stat gatewayplugin.WorkspaceStatResult,
) (any, error) {
	var sizeBytes int64
	if stat.Size != nil {
		sizeBytes = *stat.Size
	}
	stale := art.Status != store.ArtifactStatusVerified
	if subPath == "" && art.Kind == store.ArtifactKindFile && art.Digest != "" && stat.SHA256 != "" && stat.SHA256 != art.Digest {
		stale = true
	}

	previewKind, maxPreview := classifyArtifactPreview(store.ArtifactKindFile, targetRel)
	baseResp := map[string]any{
		"refId":            art.RefID,
		"kind":             store.ArtifactKindFile,
		"previewKind":      previewKind,
		"host":             host,
		"workspaceRoot":    art.WorkspaceRoot,
		"relPath":          targetRel,
		"subPath":          subPath,
		"filename":         path.Base(targetRel),
		"sizeBytes":        sizeBytes,
		"digest":           art.Digest,
		"liveDigest":       stat.SHA256,
		"stale":            stale,
		"mimeType":         previewMimeType(targetRel),
		"maxPreviewBytes":  maxPreview,
		"maxDownloadBytes": d2bMaxDownloadBytes,
		"canDownload":      !stale && sizeBytes <= d2bMaxDownloadBytes,
	}

	if previewKind == "download_only" {
		baseResp["tooLarge"] = sizeBytes > d2bMaxDownloadBytes
		return baseResp, nil
	}
	if maxPreview > 0 && sizeBytes > maxPreview {
		baseResp["tooLarge"] = true
		return baseResp, nil
	}

	encoding := "utf8"
	if previewKind == "image" {
		encoding = "base64"
	}
	readRes, err := ws.ReadFile(ctx, gatewayplugin.WorkspaceReadFileParams{
		WorkspaceRef: wsRef,
		Host:         host,
		Path:         readPath,
		MaxBytes:     int(maxPreview),
		Encoding:     encoding,
	})
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("read artifact file: %v", err), nil)
	}
	if subPath == "" && art.Kind == store.ArtifactKindFile && art.Digest != "" && readRes.SHA256 != "" && readRes.SHA256 != art.Digest {
		baseResp["stale"] = true
		baseResp["liveDigest"] = readRes.SHA256
		baseResp["canDownload"] = false
	}
	baseResp["content"] = readRes.Content
	baseResp["encoding"] = readRes.Encoding
	baseResp["tooLarge"] = false
	return baseResp, nil
}

func (a *App) previewGitCommitArtifact(
	ctx context.Context,
	ws interface {
		Git(ctx context.Context, params gatewayplugin.WorkspaceGitParams) (gatewayplugin.WorkspaceGitResult, error)
	},
	wsRef, host, grantID string,
	art store.TaskArtifact,
) (any, error) {
	res, err := ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
		WorkspaceRef: wsRef,
		Host:         host,
		GrantID:      grantID,
		Args:         []string{"show", "--stat", "--no-color", art.CommitSHA},
	})
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("inspect git commit: %v", err), nil)
	}
	content := res.Stdout
	truncated := false
	if len(content) > d2bMaxDiffBytes {
		content = content[:d2bMaxDiffBytes]
		truncated = true
	}
	return map[string]any{
		"refId":       art.RefID,
		"kind":        store.ArtifactKindGitCommit,
		"previewKind": "git_commit",
		"host":        host,
		"commitSha":   art.CommitSHA,
		"title":       art.Title,
		"content":     content,
		"truncated":   truncated,
		"stale":       art.Status != store.ArtifactStatusVerified,
	}, nil
}

func (a *App) handleViewOutcomesDiff(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	if _, err := RequireHumanViewActor(req); err != nil {
		return nil, err
	}
	var in struct {
		IterationID string `json:"iterationId"`
		TaskID      string `json:"taskId"`
	}
	if err := json.Unmarshal(req.Params, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid ui.iteration.outcomes.diff params", nil)
	}
	iterID := strings.TrimSpace(in.IterationID)
	taskID := strings.TrimSpace(in.TaskID)
	if iterID == "" || taskID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId and taskId are required", nil)
	}

	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	gitRecs, _ := st.ListTaskGitRecords(ctx, iterID, taskID)
	landingRuns, _ := st.ListLandingRuns(ctx, iterID, taskID, 1)
	if len(gitRecs) == 0 && len(landingRuns) == 0 {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "no git delivery record for task", nil)
	}

	var host, repoRoot, branch, targetRef, baseCommit, headCommit, landedCommit, landingState, failedCmd, failOut, failReason, grantID string
	var changedFiles, conflictFiles []string
	var attemptNo int
	if len(gitRecs) > 0 {
		g := gitRecs[len(gitRecs)-1]
		host = g.Host
		repoRoot = g.RepoRoot
		branch = g.Branch
		targetRef = g.TargetRef
		baseCommit = g.BaseCommit
		headCommit = g.HeadCommit
		attemptNo = g.AttemptNo
		_ = json.Unmarshal([]byte(g.ChangedFilesJSON), &changedFiles)
	}
	if len(landingRuns) > 0 {
		lr := landingRuns[0]
		if host == "" {
			host = lr.Host
		}
		if repoRoot == "" {
			repoRoot = lr.RepoRoot
		}
		if branch == "" {
			branch = lr.TaskBranch
		}
		if targetRef == "" {
			targetRef = lr.TargetRef
		}
		if baseCommit == "" {
			baseCommit = lr.BaseTargetCommit
		}
		if headCommit == "" {
			headCommit = lr.TaskHeadCommit
		}
		if attemptNo == 0 {
			attemptNo = lr.AttemptNo
		}
		grantID = lr.GrantID
		landedCommit = lr.LandedCommit
		landingState = string(lr.State)
		_ = json.Unmarshal([]byte(lr.ConflictFilesJSON), &conflictFiles)
		failedCmd = lr.FailedCommand
		failOut = lr.FailureOutput
		failReason = lr.FailureReason
	}
	if host == "" {
		host = "local"
	}
	if grantID == "" {
		grantID = a.resolveArtifactGrantID(ctx, st, iterID, taskID, attemptNo)
	}

	diffText := ""
	truncated := false
	diffError := ""
	if repoRoot != "" && (headCommit != "" || landedCommit != "") {
		ws, wsErr := a.WorkspaceClient()
		if wsErr == nil {
			opened, openErr := ws.Open(ctx, gatewayplugin.WorkspaceOpenParams{
				Host:    host,
				Root:    repoRoot,
				GrantID: grantID,
			})
			if openErr != nil {
				diffError = openErr.Error()
			} else {
				defer func() {
					_, _ = ws.Close(ctx, gatewayplugin.WorkspaceCloseParams{WorkspaceRef: opened.WorkspaceRef, Host: host})
				}()
				targetSHA := headCommit
				if targetSHA == "" {
					targetSHA = landedCommit
				}
				var gitRes gatewayplugin.WorkspaceGitResult
				var gitErr error
				if baseCommit != "" && targetSHA != "" {
					gitRes, gitErr = ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
						WorkspaceRef: opened.WorkspaceRef,
						Host:         host,
						GrantID:      grantID,
						Args:         []string{"diff", "--no-color", baseCommit + ".." + targetSHA},
					})
				} else {
					gitRes, gitErr = ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
						WorkspaceRef: opened.WorkspaceRef,
						Host:         host,
						GrantID:      grantID,
						Args:         []string{"show", "--no-color", targetSHA},
					})
				}
				if gitErr != nil {
					diffError = gitErr.Error()
				} else {
					diffText = gitRes.Stdout
					if len(diffText) > d2bMaxDiffBytes {
						diffText = diffText[:d2bMaxDiffBytes]
						truncated = true
					}
				}
			}
		}
	}

	return map[string]any{
		"taskId":        taskID,
		"attemptNo":     attemptNo,
		"host":          host,
		"branch":        branch,
		"targetRef":     targetRef,
		"baseCommit":    baseCommit,
		"headCommit":    headCommit,
		"landedCommit":  landedCommit,
		"changedFiles":  changedFiles,
		"diff":          diffText,
		"truncated":     truncated,
		"diffError":     diffError,
		"landingState":  landingState,
		"conflictFiles": conflictFiles,
		"failedCommand": failedCmd,
		"failureOutput": failOut,
		"failureReason": failReason,
	}, nil
}

func (a *App) handleViewOutcomesAcceptBatch(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	actor, err := RequireHumanViewActor(req)
	if err != nil {
		return nil, err
	}
	var in struct {
		IterationID string `json:"iterationId"`
		Items       []struct {
			TaskID               string `json:"taskId"`
			ExpectedManifestHash string `json:"expectedManifestHash,omitempty"`
		} `json:"items"`
		Reason string `json:"reason,omitempty"`
	}
	if err := json.Unmarshal(req.Params, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid ui.iteration.outcomes.accept-batch params", nil)
	}
	iterID := strings.TrimSpace(in.IterationID)
	if iterID == "" || len(in.Items) == 0 {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId and at least one item are required", nil)
	}
	type batchItemResult struct {
		TaskID string `json:"taskId"`
		OK     bool   `json:"ok"`
		Status string `json:"status,omitempty"`
		Error  string `json:"error,omitempty"`
	}
	var reqs []acceptance.HumanAcceptRequest
	seen := make(map[string]struct{}, len(in.Items))
	for _, item := range in.Items {
		tid := strings.TrimSpace(item.TaskID)
		if _, dup := seen[tid]; dup || tid == "" {
			continue
		}
		seen[tid] = struct{}{}
		reqs = append(reqs, acceptance.HumanAcceptRequest{
			IterationID:          iterID,
			TaskID:               tid,
			Actor:                actor,
			Reason:               strings.TrimSpace(in.Reason),
			ExpectedManifestHash: strings.TrimSpace(item.ExpectedManifestHash),
		})
	}
	done, err := a.acceptByHuman(ctx, reqs)
	if err != nil {
		return nil, err
	}
	results := make([]batchItemResult, 0, len(done))
	acceptedCount := 0
	failedCount := 0
	for i, d := range done {
		r := batchItemResult{TaskID: reqs[i].TaskID}
		switch {
		case d.err != nil:
			r.Error = d.err.Error()
		case d.res.Landing:
			r.OK, r.Status = true, "landing"
		case d.res.Accepted:
			r.OK, r.Status = true, string(d.res.Record.Status)
		default:
			r.Status = string(d.res.Record.Status)
			if r.Error = d.res.LandingError; r.Error == "" {
				r.Error = r.Status
			}
		}
		if r.OK {
			acceptedCount++
		} else {
			failedCount++
		}
		results = append(results, r)
	}

	st, _ := a.Store()
	var latestSeq int64
	if st != nil {
		latestSeq, _ = st.LatestEventSeq(ctx)
	}
	return map[string]any{
		"results":       results,
		"acceptedCount": acceptedCount,
		"failedCount":   failedCount,
		"revision":      a.viewHub().Revision(),
		"latestSeq":     latestSeq,
	}, nil
}

// handleViewsStream negotiates bounded artifact download / preview streams via gateway views.stream (A4b).
func (a *App) handleViewsStream(ctx context.Context, raw json.RawMessage) (any, error) {
	var req gatewayplugin.ViewStreamRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid views.stream params", nil)
	}
	if req.Instance == "" || req.View != IterationsViewID || req.StreamID == "" || req.Purpose == "" || req.Channel == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "views.stream requires instance, view, streamId, purpose, and channel", nil)
	}
	if req.Context.Actor != "operator" || strings.TrimSpace(req.Context.Operator) == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, "verified human operator context is required", nil)
	}
	if req.Purpose != "artifact-download" && req.Purpose != "artifact-preview" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, fmt.Sprintf("unsupported stream purpose %q", req.Purpose), nil)
	}

	var params struct {
		IterationID    string `json:"iterationId"`
		RefID          string `json:"refId"`
		SubPath        string `json:"subPath,omitempty"`
		ExpectedDigest string `json:"expectedDigest,omitempty"`
	}
	if err := json.Unmarshal(req.Params, &params); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid artifact stream params", nil)
	}
	iterID := strings.TrimSpace(params.IterationID)
	refID := strings.TrimSpace(params.RefID)
	if iterID == "" || refID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId and refId are required", nil)
	}
	subPath, err := cleanSafeSubPath(params.SubPath)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	}

	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	art, err := st.GetArtifact(ctx, refID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "artifact not found", nil)
		}
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	if art.IterationID != iterID {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, "artifact does not belong to iteration", nil)
	}
	if art.Kind != store.ArtifactKindFile && art.Kind != store.ArtifactKindDirectory {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "only file artifacts can be streamed", nil)
	}
	if art.Kind == store.ArtifactKindDirectory && subPath == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "subPath is required to download a file inside a directory artifact", nil)
	}
	ws, err := a.WorkspaceClient()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	if art.LandedCommit == "" && art.Status == store.ArtifactStatusMissing {
		if backfilled, ok := a.tryBackfillArtifact(ctx, st, ws, art); ok {
			art = backfilled
		}
	}
	if art.Status == store.ArtifactStatusMissing || art.Status == store.ArtifactStatusReplaced || art.Status == store.ArtifactStatusNeedsRepair {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "artifact_stale: artifact version is expired or changed", nil)
	}
	if exp := strings.TrimSpace(params.ExpectedDigest); exp != "" && art.Digest != "" && exp != art.Digest {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "artifact_stale: requested artifact version is outdated", nil)
	}

	host := strings.TrimSpace(art.Host)
	if host == "" {
		host = "local"
	}
	grantID := a.resolveArtifactGrantID(ctx, st, iterID, art.TaskID, art.AttemptNo)
	opened, err := ws.Open(ctx, gatewayplugin.WorkspaceOpenParams{
		Host:    host,
		Root:    art.WorkspaceRoot,
		GrantID: grantID,
	})
	if err != nil && art.LandedCommit == "" {
		if backfilled, ok := a.tryBackfillArtifact(ctx, st, ws, art); ok {
			art = backfilled
			if h := strings.TrimSpace(art.Host); h != "" {
				host = h
			}
			opened, err = ws.Open(ctx, gatewayplugin.WorkspaceOpenParams{
				Host:    host,
				Root:    art.WorkspaceRoot,
				GrantID: grantID,
			})
		}
	}
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("open artifact workspace: %v", err), nil)
	}
	keepOpen := false
	var snap *artifacts.GitSnapshot
	defer func() {
		if !keepOpen {
			if snap != nil {
				snap.Close(ctx)
			}
			_, _ = ws.Close(ctx, gatewayplugin.WorkspaceCloseParams{WorkspaceRef: opened.WorkspaceRef, Host: host})
		}
	}()

	targetRel := art.RelPath
	if art.Kind == store.ArtifactKindDirectory {
		targetRel = path.Join(art.RelPath, subPath)
	}
	readPath := targetRel
	if art.LandedCommit != "" {
		var snapErr error
		snap, snapErr = artifacts.OpenGitSnapshot(ctx, st, ws, opened.WorkspaceRef, host, grantID, art.LandedCommit)
		if snapErr != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, fmt.Sprintf("artifact_missing: %v", snapErr), nil)
		}
		readPath = snap.Path(targetRel)
	}
	stat, err := ws.Stat(ctx, gatewayplugin.WorkspaceStatParams{
		WorkspaceRef:  opened.WorkspaceRef,
		Host:          host,
		Path:          readPath,
		IncludeSHA256: true,
	})
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("stat artifact: %v", err), nil)
	}
	if !stat.Exists || (stat.Dir != nil && *stat.Dir) {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "artifact_missing: artifact file no longer exists", nil)
	}
	if subPath == "" && art.Kind == store.ArtifactKindFile && art.Digest != "" && stat.SHA256 != "" && stat.SHA256 != art.Digest {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "artifact_stale: file changed after delivery", nil)
	}
	if stat.Size != nil && *stat.Size > d2bMaxDownloadBytes {
		sizeBytes := *stat.Size
		loc := art.WorkspaceRoot
		if host != "" && host != "local" {
			loc = fmt.Sprintf("%s:%s", host, art.WorkspaceRoot)
		}
		errData, _ := json.Marshal(map[string]any{
			"reason":           "artifact_too_large",
			"sizeBytes":        sizeBytes,
			"maxDownloadBytes": d2bMaxDownloadBytes,
			"host":             host,
			"workspaceRoot":    art.WorkspaceRoot,
			"relPath":          targetRel,
		})
		return nil, gatewayplugin.NewRPCError(
			gatewayplugin.ErrCodeInvalidParams,
			fmt.Sprintf("artifact_too_large: file is %d bytes (limit %d bytes); fetch it directly from %s (%s)", sizeBytes, d2bMaxDownloadBytes, loc, targetRel),
			errData,
		)
	}

	var expectedSize int64
	if stat.Size != nil {
		expectedSize = *stat.Size
	}
	expectedSHA256 := stat.SHA256
	if subPath == "" && art.Kind == store.ArtifactKindFile && art.Digest != "" {
		expectedSHA256 = art.Digest
	}
	var expectedMtimeMs float64
	hasExpectedMtime := false
	if stat.MtimeMs != nil {
		expectedMtimeMs = *stat.MtimeMs
		hasExpectedMtime = true
	}

	if p := a.Plugin(); p != nil {
		keepOpen = true
		channel := req.Channel
		wsRef := opened.WorkspaceRef
		streamSnap := snap
		streamPath := readPath
		go func() {
			defer func() {
				closeCtx, closeCancel := context.WithTimeout(context.Background(), 15*time.Second)
				defer closeCancel()
				if streamSnap != nil {
					streamSnap.Close(closeCtx)
				}
				_, _ = ws.Close(closeCtx, gatewayplugin.WorkspaceCloseParams{WorkspaceRef: wsRef, Host: host})
			}()
			streamCtx, cancel := context.WithTimeout(context.Background(), d2bStreamWriteTimeout)
			defer cancel()
			conn, dialErr := p.DialViewStream(streamCtx, channel, d2bStreamChunkBytes)
			if dialErr != nil {
				return
			}
			defer conn.Close()

			streamErr := streamArtifactChunks(
				streamCtx, ws, wsRef, host, streamPath,
				expectedSize, expectedSHA256, hasExpectedMtime, expectedMtimeMs, conn,
			)
			if streamErr != nil {
				log.Printf("[iteration] artifact download aborted ref=%s host=%s path=%s: %v", refID, host, targetRel, streamErr)
				_ = conn.Abort()
				return
			}
			_ = conn.CloseWrite()
		}()
	}

	filename := path.Base(targetRel)
	if filename == "" || filename == "." || filename == "/" {
		filename = "artifact.bin"
	}
	return gatewayplugin.ViewStreamResponse{
		OK:          true,
		Filename:    filename,
		ContentType: previewMimeType(targetRel),
		MaxBytes:    expectedSize,
	}, nil
}

func streamArtifactChunks(
	ctx context.Context,
	ws workspaceclient.Client,
	wsRef, host, targetRel string,
	expectedSize int64,
	expectedSHA256 string,
	hasExpectedMtime bool,
	expectedMtimeMs float64,
	conn *gatewayplugin.ViewStreamConn,
) error {
	hasher := sha256.New()
	var offset int64
	for offset < expectedSize {
		remaining := expectedSize - offset
		want := int64(d2bReadChunkBytes)
		if remaining < want {
			want = remaining
		}
		curOffset := offset
		readRes, err := ws.ReadFile(ctx, gatewayplugin.WorkspaceReadFileParams{
			WorkspaceRef: wsRef,
			Host:         host,
			Path:         targetRel,
			Offset:       &curOffset,
			MaxBytes:     int(want),
			Encoding:     "base64",
		})
		if err != nil {
			return fmt.Errorf("read chunk at offset %d: %w", curOffset, err)
		}
		if hasExpectedMtime && readRes.MtimeMs != 0 && readRes.MtimeMs != expectedMtimeMs {
			return fmt.Errorf("artifact changed mid-stream (mtime changed at offset %d)", curOffset)
		}
		if readRes.TotalSize > 0 && readRes.TotalSize != expectedSize {
			return fmt.Errorf("artifact changed mid-stream (size changed from %d to %d)", expectedSize, readRes.TotalSize)
		}
		chunk, err := base64.StdEncoding.DecodeString(readRes.Content)
		if err != nil {
			return fmt.Errorf("decode chunk at offset %d: %w", curOffset, err)
		}
		if len(chunk) == 0 {
			return fmt.Errorf("artifact changed mid-stream (unexpected EOF at %d/%d bytes)", curOffset, expectedSize)
		}
		if int64(len(chunk)) > remaining {
			return fmt.Errorf("artifact changed mid-stream (read exceeded expected size %d)", expectedSize)
		}
		_, _ = hasher.Write(chunk)
		for pos := 0; pos < len(chunk); pos += d2bStreamChunkBytes {
			end := pos + d2bStreamChunkBytes
			if end > len(chunk) {
				end = len(chunk)
			}
			if writeErr := conn.WriteFrame(chunk[pos:end]); writeErr != nil {
				return fmt.Errorf("write stream frame: %w", writeErr)
			}
		}
		offset += int64(len(chunk))
	}
	if offset != expectedSize {
		return fmt.Errorf("artifact changed mid-stream (sent %d of %d bytes)", offset, expectedSize)
	}
	actualSHA256 := hex.EncodeToString(hasher.Sum(nil))
	if expectedSHA256 != "" && actualSHA256 != expectedSHA256 {
		return fmt.Errorf("artifact changed mid-stream (sha256 mismatch: expected %s, got %s)", expectedSHA256, actualSHA256)
	}
	return nil
}
