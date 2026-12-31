package engine

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"
	"github.com/noir017/fleetherd/sdk/go/memory"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// Why the main agent is woken.
const (
	WakeStart      = "start"
	WakeDone       = "done"
	WakeStuck      = "stuck"
	WakeRetroTasks = "retro_tasks"
	WakeInterval   = "interval"
)

const (
	managerBriefMemoryBytes = 4 * 1024
	managerBriefMemoryItems = 10
	managerBriefOutcomesCap = 10
	managerBriefSummaryCap  = 1000
)

func mainTopicKey(iid string) string                  { return "iter:" + iid + ":main" }
func legacyManagerTopicKey(iid string) string         { return "iter:" + iid + ":manager" }
func managerRunTopicKey(iid, runID string) string     { return "iter:" + iid + ":manager:" + runID }

func mainSyncSig(topicID string, m *store.Manager) string {
	if m == nil {
		return ""
	}
	return topicID + "\x00" + m.Agent + "\x00" + m.Model + "\x00" + m.Effort
}

// stepMainTopic ensures the persistent primary chat session for an iteration with a main agent,
// keeping it separate from temporary background management runs.
func (e *Engine) stepMainTopic(_ context.Context, it store.Iteration) {
	m := it.Config.Manager
	if m == nil || e.gw == nil || it.State == store.StateCreating || it.State == store.StateTerminated {
		return
	}
	if it.State == store.StateCompleted && it.MainTopicID == "" {
		return
	}
	want := mainSyncSig(it.MainTopicID, m)
	e.mu.Lock()
	synced := e.mainSync[it.ID]
	e.mu.Unlock()
	if it.MainTopicID != "" && synced == want {
		return
	}
	e.spawn(it.ID, "main-topic:"+it.ID, func(ctx context.Context) error { return e.ensureMainTopic(ctx, it.ID) })
}

func (e *Engine) ensureMainTopic(ctx context.Context, iid string) error {
	it, err := e.st.Iteration(ctx, iid)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return nil
		}
		return err
	}
	m := it.Config.Manager
	if m == nil || it.State == store.StateCreating || it.State == store.StateTerminated {
		return nil
	}
	if it.State == store.StateCompleted && it.MainTopicID == "" {
		return nil
	}
	key := mainTopicKey(it.ID)
	res, err := e.gw.EnsureTopic(ctx, sdk.EnsureTopicParams{
		OperationID: fmt.Sprintf("main:%s:r%d", it.ID, it.Revision),
		Key:         key,
		Role:        sdk.ManagedTopicRolePrimary,
		AgentID:     m.Agent,
		Title:       clip(it.Config.Title+" · main chat", 120),
		Cwd:         it.Config.Root,
		Model:       m.Model,
		Effort:      m.Effort,
		Tools:       boundTools,
		ScopeID:     it.ID,
	})
	if err != nil && rpcReason(err) == "operation_conflict" {
		got, gerr := e.gw.GetTopic(ctx, sdk.GetTopicParams{Key: key})
		if gerr != nil {
			return errors.Join(err, gerr)
		}
		res.Topic = got.Topic
	} else if err != nil {
		if permanent(err) {
			e.logf("iteration %s: ensure main topic: %v", it.ID, err)
			e.mu.Lock()
			e.mainSync[it.ID] = mainSyncSig(it.MainTopicID, m)
			e.mu.Unlock()
			return nil
		}
		return err
	}
	topicID := res.Topic.TopicID
	if topicID != "" && it.MainTopicID != topicID {
		if err := e.st.SetMainTopicID(ctx, it.ID, topicID); err != nil {
			return err
		}
		_ = e.st.Tx(ctx, func(tx *store.Tx) error {
			_, err := tx.Record(ctx, store.HistoryEntry{
				IID:      it.ID,
				EventKey: "main-topic:" + topicID,
				Actor:    "plugin",
				Kind:     "main_topic",
				Detail:   mustJSON(map[string]any{"topicId": topicID, "agent": m.Agent, "created": res.Created}),
			})
			return err
		})
	}
	e.mu.Lock()
	e.mainSync[it.ID] = mainSyncSig(topicID, m)
	e.mu.Unlock()
	if topicID != "" {
		if got, err := e.gw.GetTopic(ctx, sdk.GetTopicParams{TopicID: topicID}); err == nil {
			for _, inb := range got.PendingInbound {
				if !inb.Consumed {
					_ = e.TopicInbound(ctx, "recover:"+inb.InboundID, inb)
				}
			}
		}
	}
	return nil
}

// TopicInbound dispatches a user message sent to an iteration's persistent main chat topic.
// It runs directly on the persistent topic without waiting for any background management run.
func (e *Engine) TopicInbound(ctx context.Context, eventID string, inb sdk.TopicInboundMessage) error {
	if inb.Consumed || inb.TopicID == "" || inb.InboundID == "" || e.gw == nil {
		return nil
	}
	it, err := e.st.IterationByMainTopic(ctx, inb.TopicID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return nil
		}
		return err
	}
	if it.Config.Manager == nil || it.State == store.StateTerminated {
		return nil
	}
	var fresh bool
	if err := e.st.Tx(ctx, func(tx *store.Tx) error {
		var err error
		fresh, err = tx.Record(ctx, store.HistoryEntry{
			IID:      it.ID,
			EventKey: "inbound:" + inb.InboundID,
			Actor:    firstNonEmpty(inb.Sender, "person"),
			Kind:     "main_inbound",
			Detail:   mustJSON(map[string]any{"inboundId": inb.InboundID, "topicId": inb.TopicID}),
		})
		return err
	}); err != nil {
		return err
	}
	if !fresh && !strings.HasPrefix(eventID, "recover:") {
		return nil
	}
	m := *it.Config.Manager
	e.spawn(it.ID, "inbound:"+inb.InboundID, func(ctx context.Context) error {
		_, err := e.gw.SendTopicMessage(ctx, sdk.SendTopicMessageParams{
			OperationID: "inbound:" + inb.InboundID,
			TopicID:     inb.TopicID,
			InboundID:   inb.InboundID,
			AgentID:     m.Agent,
			Model:       m.Model,
			Effort:      m.Effort,
			Queue:       true,
		})
		if err != nil && permanent(err) {
			e.logf("iteration %s: main inbound %s: %v", it.ID, inb.InboundID, err)
			return nil
		}
		return err
	})
	return nil
}

func finished(tasks []store.Task) bool {
	for _, t := range tasks {
		if t.Phase != store.PhaseDone && t.Phase != store.PhaseSkipped && t.Phase != store.PhaseCancelled {
			return false
		}
	}
	return true
}

// listMark is the task list as it stands: it changes whenever a task is added or changes.
func listMark(tasks []store.Task) string {
	sum := 0
	for _, t := range tasks {
		sum += t.Revision
	}
	return fmt.Sprintf("%d:%d", len(tasks), sum)
}

func countDone(tasks []store.Task) int {
	n := 0
	for _, t := range tasks {
		if t.Phase == store.PhaseDone {
			n++
		}
	}
	return n
}

func stuckMark(t store.Task) string {
	return fmt.Sprintf("%s@o%d:w%d", t.ID, t.OutputRev, t.Reworks)
}

// runSettled reports whether a manager run actually finished (collected or failed), as opposed to still running
// or cancelled before starting (e.g. pause-now during opening).
func runSettled(r store.Run) bool {
	return r.EndedAt != 0 && r.State != store.RunCancelled
}

func effectiveWakeReasons(in store.RunInput) []string {
	if len(in.WakeReasons) > 0 {
		return in.WakeReasons
	}
	if in.Wake != "" {
		return []string{in.Wake}
	}
	return nil
}

func isRetroRun(r store.Run) bool {
	for _, w := range effectiveWakeReasons(r.Input) {
		if w == WakeRetroTasks || w == WakeInterval {
			return true
		}
	}
	return false
}

func isRetroAnchor(r store.Run) bool {
	for _, w := range effectiveWakeReasons(r.Input) {
		switch w {
		case WakeStart, WakeDone, WakeRetroTasks, WakeInterval:
			return true
		}
	}
	return false
}

// wakeManager records one temporary management run coalescing all currently due reasons; returns nil when a
// management run is already in flight.
func wakeManager(ctx context.Context, tx *store.Tx, it store.Iteration, reasons []string, mark string, stuck []string, doneCount int) (*store.Run, error) {
	if len(reasons) == 0 {
		return nil, nil
	}
	m := it.Config.Manager
	runs, err := tx.RoleRuns(ctx, it.ID, store.RoleManager)
	if err != nil {
		return nil, err
	}
	for _, r := range runs {
		if r.EndedAt == 0 {
			return nil, nil
		}
	}
	runID := fmt.Sprintf("%s.m%d", it.ID, len(runs)+1)
	primary := reasons[0]
	run := store.Run{ID: runID, IID: it.ID, Role: store.RoleManager, Agent: m.Agent, TopicKey: managerRunTopicKey(it.ID, runID),
		State: store.RunOpening, StartedAt: tx.Now(),
		Input: store.RunInput{Purpose: store.RoleManager, Candidate: m.Candidate, Host: it.Config.Host, Tools: boundTools,
			Wake: primary, WakeReasons: slices.Clone(reasons), Mark: mark, Stuck: slices.Clone(stuck), DoneCount: doneCount,
			GrantID: it.GrantID}}
	if err := tx.InsertRun(ctx, run); err != nil {
		return nil, err
	}
	detail := map[string]any{"run": run.ID, "wake": primary, "reasons": reasons}
	if len(stuck) > 0 {
		detail["stuck"] = stuck
	}
	if isRetroRun(run) {
		detail["retrospective"] = true
	}
	_, err = tx.Record(ctx, store.HistoryEntry{IID: it.ID, EventKey: "run:" + run.ID, Actor: "plugin", Kind: "manager_woken",
		Detail: mustJSON(detail)})
	return &run, err
}

// stepManager evaluates all on-demand and retrospective wake conditions from durable state, coalesces any
// simultaneous reasons into a single temporary management run, and enforces at most one in-flight manager run.
func (e *Engine) stepManager(ctx context.Context, it store.Iteration) error {
	m := it.Config.Manager
	if m == nil {
		return nil
	}
	var pendingLand int
	if it.Config.Stop == "list" {
		if n, _, err := e.pendingLanding(ctx, it); err == nil {
			pendingLand = n
		}
	}
	var started *store.Run
	var due time.Time
	err := e.st.Tx(ctx, func(tx *store.Tx) error {
		cur, err := tx.Iteration(ctx, it.ID)
		if err != nil || cur.State != store.StateRunning || cur.Config.Manager == nil {
			return err
		}
		cfg := cur.Config.Manager
		runs, err := tx.RoleRuns(ctx, it.ID, store.RoleManager)
		if err != nil {
			return err
		}
		for _, r := range runs {
			if r.EndedAt == 0 {
				return nil
			}
		}
		tasks, err := tx.Tasks(ctx, it.ID)
		if err != nil {
			return err
		}
		activeRuns, err := tx.ActiveRuns(ctx, it.ID)
		if err != nil {
			return err
		}
		reasons, mark, stuck, doneCount, nextDue := e.managerReasons(cur, cfg, tasks, runs, activeRuns, pendingLand)
		due = nextDue
		if len(reasons) == 0 {
			return nil
		}
		started, err = wakeManager(ctx, tx, cur, reasons, mark, stuck, doneCount)
		return err
	})
	if err != nil {
		return err
	}
	if started != nil {
		e.changed(it.ID)
		e.spawnRun(it, *started)
	}
	if !due.IsZero() {
		e.alarm(it.ID, due)
	}
	return nil
}

func (e *Engine) managerReasons(it store.Iteration, m *store.Manager, tasks []store.Task, runs, activeRuns []store.Run, pendingLand int) (reasons []string, mark string, stuck []string, doneCount int, due time.Time) {
	doneCount = countDone(tasks)
	var settled []store.Run
	handledMark := map[string]bool{}
	handledStuck := map[string]bool{}
	var lastRetroAt int64
	lastRetroDone := 0
	for _, r := range runs {
		if !runSettled(r) {
			continue
		}
		settled = append(settled, r)
		if r.Input.Mark != "" {
			handledMark[r.Input.Mark] = true
		}
		for _, s := range r.Input.Stuck {
			handledStuck[s] = true
		}
		if isRetroAnchor(r) {
			lastRetroAt = r.EndedAt
			lastRetroDone = r.Input.DoneCount
		}
	}

	collectStuck := func() []string {
		if !m.WakesOnStuck() {
			return nil
		}
		var out []string
		for _, t := range tasks {
			if t.WaitReason == WaitReworkLimit {
				sm := stuckMark(t)
				if !handledStuck[sm] {
					out = append(out, sm)
				}
			}
		}
		return out
	}

	if len(settled) == 0 {
		reasons = append(reasons, WakeStart)
		if it.Config.Stop == "list" && finished(tasks) && len(activeRuns) == 0 && pendingLand == 0 {
			mark = listMark(tasks)
		}
		if s := collectStuck(); len(s) > 0 {
			reasons = append(reasons, WakeStuck)
			stuck = s
		}
		return reasons, mark, stuck, doneCount, due
	}

	if it.Config.Stop == "list" && finished(tasks) && len(activeRuns) == 0 && pendingLand == 0 {
		lm := listMark(tasks)
		if !handledMark[lm] {
			reasons = append(reasons, WakeDone)
			mark = lm
		}
	}
	if s := collectStuck(); len(s) > 0 {
		reasons = append(reasons, WakeStuck)
		stuck = s
	}
	if m.ReviewEveryTasks > 0 && doneCount-lastRetroDone >= m.ReviewEveryTasks {
		reasons = append(reasons, WakeRetroTasks)
	}
	if m.WakeEveryMinutes > 0 {
		anchor := lastRetroAt
		if anchor == 0 {
			anchor = settled[len(settled)-1].EndedAt
		}
		at := time.UnixMilli(anchor).Add(time.Duration(m.WakeEveryMinutes) * e.minute)
		if !e.now().Before(at) {
			reasons = append(reasons, WakeInterval)
		} else if len(reasons) == 0 {
			due = at
		}
	}
	return reasons, mark, stuck, doneCount, due
}

// alarm wakes an iteration at a time, once however often it is asked for.
func (e *Engine) alarm(iid string, at time.Time) {
	e.mu.Lock()
	if old, ok := e.alarms[iid]; ok && !old.After(at) {
		e.mu.Unlock()
		return
	}
	e.alarms[iid] = at
	e.wg.Add(1)
	e.mu.Unlock()
	go func() {
		defer e.wg.Done()
		t := time.NewTimer(max(at.Sub(e.now()), 0))
		defer t.Stop()
		select {
		case <-e.ctx.Done():
		case <-t.C:
			e.mu.Lock()
			if e.alarms[iid].Equal(at) {
				delete(e.alarms, iid)
			}
			e.mu.Unlock()
			e.Wake(iid)
		}
	}()
}

// listDone decides what a finished list comes to, in finishIfDone's transaction: with no main agent, the iteration
// is finished; with one, it is finished once a turn the agent was woken for on this very list has ended, and until
// then the agent is woken for it.
func listDone(ctx context.Context, tx *store.Tx, it store.Iteration, tasks []store.Task) (bool, *store.Run, error) {
	if it.Config.Manager == nil {
		return true, nil, nil
	}
	mark := listMark(tasks)
	runs, err := tx.RoleRuns(ctx, it.ID, store.RoleManager)
	if err != nil {
		return false, nil, err
	}
	for _, r := range runs {
		if runSettled(r) && r.Input.Mark == mark {
			return true, nil, nil
		}
	}
	if it.State != store.StateRunning {
		return false, nil, nil
	}
	run, err := wakeManager(ctx, tx, it, []string{WakeDone}, mark, nil, countDone(tasks))
	return false, run, err
}

// collectManager ends the main agent's turn and records its reply summary and basis in iteration history without
// automatically mutating direction, settings, or tasks from prose suggestions.
func (e *Engine) collectManager(ctx context.Context, it store.Iteration, run store.Run) error {
	var reply string
	var facts store.ReplyFacts
	if run.Result.Last != nil {
		var err error
		reply, facts, err = e.readReply(ctx, run, run.Result.Last)
		if err != nil {
			e.logf("iteration %s: read manager reply for %s: %v", it.ID, run.ID, err)
			facts = store.ReplyFacts{Status: string(sdk.TopicFullReplyStatusUnavailable), TopicID: run.TopicID, TurnSeq: run.Result.Last.TurnSeq}
		}
	}
	summary := clip(strings.TrimSpace(reply), managerBriefSummaryCap)
	reasons := effectiveWakeReasons(run.Input)
	detail := map[string]any{
		"run":           run.ID,
		"topicId":       run.TopicID,
		"wake":          run.Input.Wake,
		"reasons":       reasons,
		"retrospective": isRetroRun(run),
		"replyStatus":   facts.Status,
		"replyChars":    facts.Chars,
	}
	if facts.TurnSeq > 0 {
		detail["turnSeq"] = facts.TurnSeq
	}
	if len(run.Input.Stuck) > 0 {
		detail["stuck"] = run.Input.Stuck
	}
	if summary != "" {
		detail["summary"] = summary
	}
	actor := Actor{Kind: ActorAgent, ID: firstNonEmpty(run.TopicID, run.Agent), Agent: run.Agent}.label()
	return e.update(ctx, run.ID, store.RunCollecting, func(tx *store.Tx, r *store.Run) error {
		r.State, r.EndedAt = store.RunCollected, tx.Now()
		if _, err := tx.Record(ctx, store.HistoryEntry{
			IID:      it.ID,
			EventKey: "manager_done:" + run.ID,
			Actor:    actor,
			Kind:     "manager_completed",
			Detail:   mustJSON(detail),
		}); err != nil {
			return err
		}
		cur, err := tx.Iteration(ctx, it.ID)
		if err != nil || !cur.StateReason.Set() || cur.StateReason.Code != "manager_failed" {
			return err
		}
		return tx.UpdateIteration(ctx, it.ID, store.IterationUpdate{Reason: unsaid()})
	})
}

// StuckContext holds concrete evidence for a task that reached the rework limit.
type StuckContext struct {
	Task          store.Task
	Output        *store.Output
	WorkTopicID   string
	ReviewTopicID string
	ReturnReason  string
}

// ManagerContext bundles the on-demand context sent to a fresh temporary management session.
type ManagerContext struct {
	Summary   IterationSummary
	Decisions []Decision
	Stuck     []StuckContext
	Memory    []memory.Note
	Outcomes  []OutcomeRef
}

func (e *Engine) managerMessage(ctx context.Context, it store.Iteration, run store.Run) (string, error) {
	f, err := e.facts(ctx, it)
	if err != nil {
		return "", err
	}
	s, err := e.summary(ctx, it, f)
	if err != nil {
		return "", err
	}
	mc := ManagerContext{
		Summary:   s,
		Decisions: f.decisions(),
	}
	for _, t := range f.tasks {
		if t.WaitReason == WaitReworkLimit {
			mc.Stuck = append(mc.Stuck, stuckContextOf(f, t))
		}
		if o, ok := f.current(t); ok {
			ref := OutcomeRef{
				Task:       t.ID,
				Rev:        o.Rev,
				Phase:      t.Phase,
				Accepted:   o.Acceptance != nil && o.Acceptance.Decision == store.Accepted,
				ReplyChars: o.Manifest.Reply.Chars,
				CreatedAt:  o.CreatedAt,
			}
			if o.Review != nil {
				ref.Review = o.Review.Decision
			}
			if o.Delivery != nil {
				ref.Delivery = o.Delivery.Kind
			}
			if o.Manifest.Git != nil {
				ref.GitHead = o.Manifest.Git.Head
				ref.GitBranch = o.Manifest.Git.Branch
			}
			mc.Outcomes = append(mc.Outcomes, ref)
		}
	}
	if len(mc.Outcomes) > managerBriefOutcomesCap {
		mc.Outcomes = mc.Outcomes[len(mc.Outcomes)-managerBriefOutcomesCap:]
	}
	if e.mem != nil {
		if sel, merr := e.mem.SelectForContext(ctx, memory.ContextOptions{
			Space:    memorySpace(it.ID),
			MaxBytes: managerBriefMemoryBytes,
			MaxItems: managerBriefMemoryItems,
		}); merr == nil && sel != nil {
			mc.Memory = sel.Notes
		}
	}
	return ManagerBrief(it, run, mc), nil
}

func stuckContextOf(f *facts, t store.Task) StuckContext {
	sc := StuckContext{Task: t}
	if o, ok := f.current(t); ok {
		cp := o
		sc.Output = &cp
		if o.Acceptance != nil && o.Acceptance.Decision == store.Rejected && strings.TrimSpace(o.Acceptance.Reason) != "" {
			sc.ReturnReason = strings.TrimSpace(o.Acceptance.Reason)
		} else if o.Review != nil && o.Review.Decision == verdictReject && strings.TrimSpace(o.Review.Basis) != "" {
			sc.ReturnReason = strings.TrimSpace(o.Review.Basis)
		}
	}
	for _, r := range f.runs {
		if r.Task != t.ID || r.TopicID == "" {
			continue
		}
		switch r.Role {
		case store.RoleWork:
			sc.WorkTopicID = r.TopicID
		case store.RoleReview:
			sc.ReviewTopicID = r.TopicID
		}
	}
	return sc
}

// ManagerBrief is what a fresh temporary management session is sent: the person's instructions, latest confirmed
// requirements, coalesced wake reasons, stuck-task context, relevant memory, progress, and evidence entry points.
func ManagerBrief(it store.Iteration, run store.Run, mc ManagerContext) string {
	var b strings.Builder
	if m := it.Config.Manager; m != nil && strings.TrimSpace(m.Instructions) != "" {
		b.WriteString(strings.TrimSpace(m.Instructions) + "\n\n")
	}
	fmt.Fprintf(&b, "Iteration %q (%s, settings revision %d) now:", it.Config.Title, it.ID, it.Revision)
	if d := strings.TrimSpace(it.Config.Direction); d != "" {
		b.WriteString("\n- Its direction:\n" + indent(d))
	}
	if method := strings.TrimSpace(it.Config.Method); method != "" {
		b.WriteString("\n- Its method:\n" + indent(method))
	}
	for _, w := range effectiveWakeReasons(run.Input) {
		switch w {
		case WakeStart:
			b.WriteString("\n- It has just started.")
		case WakeDone:
			b.WriteString("\n- Every task on its list is done. If no task is added before this turn ends, the iteration is finished.")
		case WakeStuck:
			b.WriteString("\n- One or more tasks reached the rework limit and still need judgement.")
		case WakeRetroTasks:
			fmt.Fprintf(&b, "\n- Stage retrospective is due: %d task(s) completed (configured every %d completed task(s)).", run.Input.DoneCount, it.Config.Manager.ReviewEveryTasks)
		case WakeInterval:
			fmt.Fprintf(&b, "\n- You are woken every %d minute(s); this is one of those times (stage retrospective).", it.Config.Manager.WakeEveryMinutes)
		}
	}
	c := mc.Summary.Counts
	fmt.Fprintf(&b, "\n- Tasks: %d in all, %d being worked on, %d queued, %d waiting, %d done.", c.Total, c.Working, c.Queued, c.Waiting, c.Done)
	fmt.Fprintf(&b, "\n- This is a fresh temporary management session; when updating settings pass expectedRevision=%d so newer user changes are not overwritten.", it.Revision)
	b.WriteString("\n- Your reply is saved as a record only and will not automatically change user direction or add tasks; use the management tools (view, requirements, memory_list, memory_put, add_tasks, edit_task, retry, etc.) for any action or memory you decide to take.")
	if len(mc.Stuck) > 0 {
		b.WriteString("\n- Tasks at rework limit (context and evidence):")
		for _, sc := range mc.Stuck {
			t := sc.Task
			fmt.Fprintf(&b, "\n  - task %s %q (rev %d, specRev %d, outputRev %d, reworks %d/%d)", t.ID, t.Spec.Title, t.Revision, t.SpecRev, t.OutputRev, t.Reworks, it.Config.ReworkLimit)
			if sc.ReturnReason != "" {
				fmt.Fprintf(&b, "; last return: %s", clip(sc.ReturnReason, 300))
			}
			if sc.WorkTopicID != "" {
				fmt.Fprintf(&b, "; workTopic=%s", sc.WorkTopicID)
			}
			if sc.ReviewTopicID != "" {
				fmt.Fprintf(&b, "; reviewTopic=%s", sc.ReviewTopicID)
			}
			if sc.Output != nil && sc.Output.Manifest.Git != nil {
				fmt.Fprintf(&b, "; branch=%s head=%s", sc.Output.Manifest.Git.Branch, short(sc.Output.Manifest.Git.Head))
			}
		}
	}
	if len(mc.Memory) > 0 {
		fmt.Fprintf(&b, "\n- Iteration memory (%d note(s); read full notes via memory_list or requirements):", len(mc.Memory))
		for _, n := range mc.Memory {
			line := fmt.Sprintf("[%s]", n.Key)
			if n.Title != "" {
				line += " " + n.Title
			}
			if n.Source.Kind != "" || n.Source.Ref != "" {
				line += fmt.Sprintf(" (source: %s:%s)", n.Source.Kind, n.Source.Ref)
			}
			if text := strings.TrimSpace(n.Content); text != "" {
				line += ": " + clip(text, 240)
			}
			b.WriteString("\n  - " + line)
		}
	}
	if len(mc.Outcomes) > 0 {
		fmt.Fprintf(&b, "\n- Recent outcomes (inspect details/diff via view or requirements):")
		for _, o := range mc.Outcomes {
			fmt.Fprintf(&b, "\n  - task %s v%d (%s", o.Task, o.Rev, o.Phase)
			if o.Review != "" {
				fmt.Fprintf(&b, ", review=%s", o.Review)
			}
			if o.Accepted {
				b.WriteString(", accepted")
			}
			if o.GitHead != "" {
				fmt.Fprintf(&b, ", head=%s", short(o.GitHead))
			}
			b.WriteString(")")
		}
	}
	if len(mc.Decisions) > 0 {
		b.WriteString("\n- Waiting for a person to decide or do something:")
		for i, d := range mc.Decisions {
			if i == 30 {
				fmt.Fprintf(&b, "\n  - and %d more", len(mc.Decisions)-i)
				break
			}
			if d.Row != nil {
				fmt.Fprintf(&b, "\n  - task %s %q: %s", d.Row.ID, d.Row.Title, d.Kind)
			} else {
				fmt.Fprintf(&b, "\n  - %s", d.Kind)
			}
		}
	}
	return b.String()
}
