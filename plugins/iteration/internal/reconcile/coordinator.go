package reconcile

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/acceptance"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/lifecycle"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planner"
	"github.com/noir017/fleetherd/plugins/iteration/internal/rework"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
)

// Coordinator orchestrates cross-package restart & event-gap reconciliation,
// cursor persistence, and the C4d landing reconciliation seam.
type Coordinator struct {
	mu           sync.Mutex
	store        *store.Store
	execution    *execution.Manager
	verification *verification.Manager
	acceptance   *acceptance.Manager
	rework       *rework.Manager
	planner      *planner.Manager
	lifecycle    *lifecycle.Manager
	scheduler    *scheduler.Manager
	landing      LandingReconciler
	limits       LimitsReconciler
	runProfile   RunProfileReconciler
	now          func() time.Time
}

// NewCoordinator creates a reconciliation Coordinator.
func NewCoordinator(deps Dependencies) *Coordinator {
	nowFn := deps.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	return &Coordinator{
		store:        deps.Store,
		execution:    deps.Execution,
		verification: deps.Verification,
		acceptance:   deps.Acceptance,
		rework:       deps.Rework,
		planner:      deps.Planner,
		lifecycle:    deps.Lifecycle,
		scheduler:    deps.Scheduler,
		landing:      deps.Landing,
		limits:       deps.Limits,
		runProfile:   deps.RunProfile,
		now:          nowFn,
	}
}

// SetLandingReconciler attaches a C4d landing reconciler dynamically.
func (c *Coordinator) SetLandingReconciler(lr LandingReconciler) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.landing = lr
}

// SetLimitsReconciler attaches a C7a limits reconciler dynamically.
func (c *Coordinator) SetLimitsReconciler(lr LimitsReconciler) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.limits = lr
}

// SetRunProfileReconciler attaches a C7b run-profile reconciler dynamically.
func (c *Coordinator) SetRunProfileReconciler(rp RunProfileReconciler) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.runProfile = rp
}

// RecordEventCursor persists the latest processed cursor for ev.Source.
func (c *Coordinator) RecordEventCursor(ctx context.Context, ev gatewayplugin.PluginEvent) error {
	if c.store == nil {
		return nil
	}
	src := strings.TrimSpace(ev.Source)
	cur := strings.TrimSpace(ev.Cursor)
	if src == "" || cur == "" {
		return nil
	}
	_, err := c.store.SaveEventCursor(ctx, src, cur, ev.ID)
	return err
}

// ResumeSubscriptions subscribes to each source that has a saved cursor using `after: cursor`
// so in-buffer missed events are replayed before falling back to gap reconciliation.
func (c *Coordinator) ResumeSubscriptions(ctx context.Context, sources []string, sub SubscribeFunc) (ResumeReport, error) {
	var rep ResumeReport
	if c.store == nil || sub == nil {
		return rep, nil
	}
	cursors, err := c.store.ListEventCursors(ctx)
	if err != nil {
		return rep, err
	}
	bySource := make(map[string]store.EventCursor, len(cursors))
	for _, cur := range cursors {
		bySource[cur.Source] = cur
	}
	for _, src := range sources {
		saved, ok := bySource[src]
		if !ok || strings.TrimSpace(saved.Cursor) == "" {
			rep.Skipped++
			continue
		}
		newCur, sErr := sub(ctx, src, saved.Cursor)
		if sErr != nil {
			rep.Errors++
			continue
		}
		if strings.TrimSpace(newCur) != "" && newCur != saved.Cursor {
			_, _ = c.store.SaveEventCursor(ctx, src, newCur, "")
		}
		rep.Resumed++
	}
	return rep, nil
}

// ReconcilePipeline reconciles planner sessions, stitches any cross-stage pipeline gaps
// (e.g. crash between submit_result -> verification, verification -> acceptance, rejection -> rework),
// runs the optional C4d landing reconciler, and records a reconcile_runs audit entry.
func (c *Coordinator) ReconcilePipeline(ctx context.Context, triggerKind, reason string) (Report, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.reconcilePipelineLocked(ctx, triggerKind, reason, false)
}

// ReconcileAll executes the complete cross-package reconciliation sequence in deterministic order:
// execution -> verification -> lifecycle -> rework -> planner -> pipeline stitch -> C4d landing -> C7a limits -> scheduler recover -> C7b runprofile.
func (c *Coordinator) ReconcileAll(ctx context.Context, triggerKind, reason string) (Report, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.reconcilePipelineLocked(ctx, triggerKind, reason, true)
}

func (c *Coordinator) reconcilePipelineLocked(ctx context.Context, triggerKind, reason string, includeSubmodules bool) (Report, error) {
	startedAt := c.now().UnixMilli()
	rep := Report{
		TriggerKind: triggerKind,
		Reason:      reason,
	}
	if rep.TriggerKind == "" {
		rep.TriggerKind = "manual"
	}

	if includeSubmodules {
		if c.execution != nil {
			er, err := c.execution.Reconcile(ctx)
			if err != nil {
				rep.Errors++
			} else {
				rep.Execution = er
			}
		}
		if c.verification != nil {
			vr, err := c.verification.Reconcile(ctx)
			if err != nil {
				rep.Errors++
			} else {
				rep.Verification = &vr
			}
		}
		if c.lifecycle != nil {
			lr, err := c.lifecycle.ReconcileStartup(ctx)
			if err != nil {
				rep.Errors++
			} else {
				rep.Lifecycle = lr
			}
		}
		if c.rework != nil {
			rr, err := c.rework.Reconcile(ctx)
			if err != nil {
				rep.Errors++
			} else {
				rep.Rework = &rr
			}
		}
	}

	if c.planner != nil {
		pr, err := c.planner.Reconcile(ctx)
		if err != nil {
			rep.Errors++
		} else {
			rep.Planner = &pr
		}
	}

	if c.store != nil {
		runningIDs, err := c.store.ListIterationIDsByStatus(ctx, domain.IterationRunning)
		if err != nil {
			rep.Errors++
		} else {
			runningSet := make(map[string]struct{}, len(runningIDs))
			for _, iterID := range runningIDs {
				runningSet[iterID] = struct{}{}
				c.stitchIterationLocked(ctx, iterID, &rep)
			}
			// Also converge any interrupted landing runs belonging to non-running
			// (e.g. paused/terminated) iterations without waking or dispatching them.
			if c.landing != nil {
				if incomplete, lErr := c.store.ListIncompleteLandingRuns(ctx); lErr == nil && len(incomplete) > 0 {
					seen := make(map[string]struct{})
					for _, run := range incomplete {
						if _, isRunning := runningSet[run.IterationID]; isRunning {
							continue
						}
						if _, done := seen[run.IterationID]; done {
							continue
						}
						seen[run.IterationID] = struct{}{}
						lStats, rErr := c.landing.ReconcileLanding(ctx, run.IterationID)
						if rErr != nil {
							rep.Errors++
						} else {
							rep.Landing.Checked += lStats.Checked
							rep.Landing.Resumed += lStats.Resumed
							rep.Landing.Finished += lStats.Finished
							rep.Landing.Errors += lStats.Errors
						}
					}
				}
			}
		}
	}

	if includeSubmodules && c.limits != nil {
		if err := c.limits.ReconcileTriggers(ctx); err != nil {
			rep.Errors++
		} else {
			rep.LimitsReconciled = true
		}
	}

	if includeSubmodules && c.scheduler != nil {
		sr, err := c.scheduler.Recover(ctx)
		if err != nil {
			rep.Errors++
		} else {
			rep.Scheduler = &sr
		}
	}

	if includeSubmodules && c.runProfile != nil {
		if err := c.runProfile.ReconcileStartup(ctx); err != nil {
			rep.Errors++
		} else {
			rep.RunProfileReconciled = true
		}
	}

	if c.store != nil {
		statsJSON, _ := json.Marshal(rep)
		_, _ = c.store.RecordReconcileRun(ctx, store.ReconcileRunRecord{
			TriggerKind: rep.TriggerKind,
			Reason:      rep.Reason,
			StatsJSON:   string(statsJSON),
			StartedAt:   startedAt,
			FinishedAt:  c.now().UnixMilli(),
		})
	}
	return rep, nil
}

func (c *Coordinator) stitchIterationLocked(ctx context.Context, iterID string, rep *Report) {
	tasks, err := c.store.ListTasks(ctx, iterID)
	if err != nil {
		rep.Errors++
		return
	}
	cfg, _, _ := c.store.GetDispatchConfig(ctx, iterID)

	// 0. Reconcile interrupted landing runs BEFORE stitching acceptance so leftover
	// merge worktrees are cleaned and already-landed commits are confirmed first.
	if c.landing != nil {
		lStats, lErr := c.landing.ReconcileLanding(ctx, iterID)
		if lErr != nil {
			rep.Errors++
		} else {
			rep.Landing.Checked += lStats.Checked
			rep.Landing.Resumed += lStats.Resumed
			rep.Landing.Finished += lStats.Finished
			rep.Landing.Errors += lStats.Errors
		}
	}

	for _, task := range tasks {
		if task.Status == domain.TaskAccepted || task.Status == domain.TaskCancelled || task.Status == domain.TaskBlocked {
			continue
		}
		sessions, sErr := c.store.ListAttemptSessions(ctx, iterID, task.ID)
		if sErr != nil || len(sessions) == 0 {
			continue
		}
		latestSess := sessions[len(sessions)-1]

		// 1. Check unhandled verification rejection (crash between verification.reject and rework.HandleTrigger).
		if c.stitchUnhandledVerificationRejection(ctx, iterID, task, latestSess, rep) {
			continue
		}

		// 2. Check unhandled acceptance rejection / landing_failed (crash between acceptance and rework.HandleTrigger).
		if c.stitchUnhandledAcceptanceRejection(ctx, iterID, task, latestSess, rep) {
			continue
		}

		// 3. Task stuck in `verifying` with a succeeded attempt and no verification run yet.
		if task.Status == domain.TaskVerifying && latestSess.State == store.SessionStateSucceeded && c.verification != nil {
			c.stitchMissingVerification(ctx, iterID, task, latestSess, cfg, rep)
		}

		// Re-fetch task in case verification waived it into pending_accept.
		curTask, tErr := c.store.GetTask(ctx, iterID, task.ID)
		if tErr != nil {
			continue
		}

		// 4. Task stuck in `pending_accept` without an acceptance record for the current attempt.
		if curTask.Status == domain.TaskPendingAccept && latestSess.State == store.SessionStateSucceeded && c.acceptance != nil {
			c.stitchMissingAcceptance(ctx, iterID, curTask, latestSess, rep)
		}
	}
}

func (c *Coordinator) stitchMissingVerification(
	ctx context.Context,
	iterID string,
	task domain.Task,
	latestSess store.AttemptSession,
	cfg store.DispatchConfig,
	rep *Report,
) {
	runs, err := c.store.ListVerificationRuns(ctx, iterID, task.ID)
	if err != nil {
		rep.Errors++
		return
	}
	for _, r := range runs {
		if r.AttemptNo != latestSess.AttemptNo {
			continue
		}
		switch r.Outcome {
		case store.VerificationOpening, store.VerificationRunning, store.VerificationPaused, store.VerificationTakenOver,
			store.VerificationPassed, store.VerificationWaived, store.VerificationRejected:
			return
		}
	}
	if _, err := c.verification.StartVerification(ctx, verification.StartVerificationRequest{
		IterationID:   iterID,
		TaskID:        task.ID,
		AttemptNo:     latestSess.AttemptNo,
		Host:          cfg.Host,
		Cwd:           latestSess.Cwd,
		GrantID:       cfg.GrantID,
		ScopeID:       cfg.ScopeID,
		ParentTopicID: cfg.ParentTopicID,
		Platform:      cfg.Platform,
		Channel:       cfg.Channel,
	}); err != nil {
		rep.Errors++
		return
	}
	rep.VerificationsStarted++
}

func (c *Coordinator) stitchMissingAcceptance(
	ctx context.Context,
	iterID string,
	task domain.Task,
	latestSess store.AttemptSession,
	rep *Report,
) {
	recs, err := c.store.ListAcceptanceRecords(ctx, iterID, task.ID, "")
	if err != nil {
		rep.Errors++
		return
	}
	for _, r := range recs {
		if r.AttemptNo == latestSess.AttemptNo {
			return
		}
	}
	if _, err := c.acceptance.ProcessTask(ctx, acceptance.ProcessRequest{
		IterationID: iterID,
		TaskID:      task.ID,
		EventID:     fmt.Sprintf("reconcile-accept:%s:%s:a%d", iterID, task.ID, latestSess.AttemptNo),
	}); err != nil {
		rep.Errors++
		return
	}
	rep.AcceptancesProcessed++
}

func (c *Coordinator) stitchUnhandledVerificationRejection(
	ctx context.Context,
	iterID string,
	task domain.Task,
	latestSess store.AttemptSession,
	rep *Report,
) bool {
	if c.rework == nil || !latestSess.State.IsTerminal() {
		return false
	}
	runs, err := c.store.ListVerificationRuns(ctx, iterID, task.ID)
	if err != nil || len(runs) == 0 {
		return false
	}
	latestRun := runs[len(runs)-1]
	if latestRun.AttemptNo != latestSess.AttemptNo || latestRun.Outcome != store.VerificationRejected {
		return false
	}
	triggerKey := fmt.Sprintf("verify:%s:%s:v%d", iterID, task.ID, latestRun.VerificationNo)
	if _, exists, _ := c.store.GetReworkTrigger(ctx, iterID, task.ID, triggerKey); exists {
		return false
	}
	var findings []string
	_ = json.Unmarshal([]byte(latestRun.FindingsJSON), &findings)
	var evidence []verification.EvidenceItem
	_ = json.Unmarshal([]byte(latestRun.EvidenceJSON), &evidence)
	reason := latestRun.VerdictSummary
	if reason == "" {
		reason = latestRun.OutcomeReason
	}
	res, err := c.rework.HandleTrigger(ctx, rework.TriggerInput{
		IterationID:          iterID,
		TaskID:               task.ID,
		TriggerKey:           triggerKey,
		Source:               rework.SourceVerificationRejected,
		AttemptNo:            latestRun.AttemptNo,
		VerificationNo:       latestRun.VerificationNo,
		Summary:              latestRun.VerdictSummary,
		Reason:               reason,
		Findings:             findings,
		Evidence:             evidence,
		ArtifactManifestHash: latestRun.ArtifactManifestHash,
		Actor:                "system:reconcile",
	})
	if err != nil {
		rep.Errors++
		return false
	}
	if res != nil && !res.Deduplicated && res.Action != rework.ActionIterationPaused && res.Action != rework.ActionIterationEnded {
		rep.ReworksTriggered++
	}
	return true
}

func (c *Coordinator) stitchUnhandledAcceptanceRejection(
	ctx context.Context,
	iterID string,
	task domain.Task,
	latestSess store.AttemptSession,
	rep *Report,
) bool {
	if c.rework == nil || !latestSess.State.IsTerminal() {
		return false
	}
	recs, err := c.store.ListAcceptanceRecords(ctx, iterID, task.ID, "")
	if err != nil || len(recs) == 0 {
		return false
	}
	latestRec := recs[len(recs)-1]
	if latestRec.AttemptNo != latestSess.AttemptNo {
		return false
	}
	var source rework.TriggerSource
	switch latestRec.Status {
	case store.AcceptanceStatusRejected:
		source = rework.SourceHumanRejected
	case store.AcceptanceStatusLandingFailed:
		source = rework.SourceLandingFailed
	default:
		return false
	}
	triggerKey := fmt.Sprintf("acceptance:%s:%s:a%d:%s", iterID, task.ID, latestRec.AcceptanceNo, latestRec.Status)
	if _, exists, _ := c.store.GetReworkTrigger(ctx, iterID, task.ID, triggerKey); exists {
		return false
	}
	res, err := c.rework.HandleTrigger(ctx, rework.TriggerInput{
		IterationID:          iterID,
		TaskID:               task.ID,
		TriggerKey:           triggerKey,
		Source:               source,
		AttemptNo:            latestRec.AttemptNo,
		VerificationNo:       latestRec.VerificationNo,
		Summary:              latestRec.Reason,
		Reason:               latestRec.Reason,
		ArtifactManifestHash: latestRec.ArtifactManifestHash,
		Actor:                "system:reconcile",
	})
	if err != nil {
		rep.Errors++
		return false
	}
	if res != nil && !res.Deduplicated && res.Action != rework.ActionIterationPaused && res.Action != rework.ActionIterationEnded {
		rep.ReworksTriggered++
	}
	return true
}
