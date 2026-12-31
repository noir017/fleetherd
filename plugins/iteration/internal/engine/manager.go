package engine

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// Why the main agent is woken.
const (
	WakeStart    = "start"
	WakeDone     = "done"
	WakeInterval = "interval"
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

// wakeManager records a run that wakes the main agent, in the transaction that saw it is due; nil when one is under
// way. mark is the finished list it is woken on, if it is.
func wakeManager(ctx context.Context, tx *store.Tx, it store.Iteration, reason, mark string) (*store.Run, error) {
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
	run := store.Run{ID: runID, IID: it.ID, Role: store.RoleManager, Agent: m.Agent, TopicKey: managerRunTopicKey(it.ID, runID),
		State: store.RunOpening, StartedAt: tx.Now(),
		Input: store.RunInput{Purpose: store.RoleManager, Candidate: m.Candidate, Host: it.Config.Host, Tools: boundTools, Wake: reason, Mark: mark,
			GrantID: it.GrantID}}
	if err := tx.InsertRun(ctx, run); err != nil {
		return nil, err
	}
	_, err = tx.Record(ctx, store.HistoryEntry{IID: it.ID, EventKey: "run:" + run.ID, Actor: "plugin", Kind: "manager_woken",
		Detail: mustJSON(map[string]string{"run": run.ID, "wake": reason})})
	return &run, err
}

// stepManager wakes the main agent when the iteration starts, and then every so often if the person said so.
// Waking it on a finished list is finishIfDone's.
func (e *Engine) stepManager(ctx context.Context, it store.Iteration) error {
	m := it.Config.Manager
	if m == nil {
		return nil
	}
	var started *store.Run
	var due time.Time
	err := e.st.Tx(ctx, func(tx *store.Tx) error {
		cur, err := tx.Iteration(ctx, it.ID)
		if err != nil || cur.State != store.StateRunning {
			return err
		}
		runs, err := tx.RoleRuns(ctx, it.ID, store.RoleManager)
		if err != nil {
			return err
		}
		if len(runs) == 0 {
			tasks, err := tx.Tasks(ctx, it.ID)
			if err != nil {
				return err
			}
			mark := ""
			if finished(tasks) {
				mark = listMark(tasks)
			}
			started, err = wakeManager(ctx, tx, cur, WakeStart, mark)
			return err
		}
		last := runs[len(runs)-1]
		if last.EndedAt == 0 || m.WakeEveryMinutes <= 0 {
			return nil
		}
		at := time.UnixMilli(last.EndedAt).Add(time.Duration(m.WakeEveryMinutes) * e.minute)
		if e.now().Before(at) {
			due = at
			return nil
		}
		started, err = wakeManager(ctx, tx, cur, WakeInterval, "")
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
		if r.Input.Mark == mark && r.EndedAt != 0 {
			return true, nil, nil
		}
	}
	run, err := wakeManager(ctx, tx, it, WakeDone, mark)
	return false, run, err
}

// collectManager ends the main agent's turn; what it did, it did through the operations.
func (e *Engine) collectManager(ctx context.Context, it store.Iteration, run store.Run) error {
	return e.update(ctx, run.ID, store.RunCollecting, func(tx *store.Tx, r *store.Run) error {
		r.State, r.EndedAt = store.RunCollected, tx.Now()
		cur, err := tx.Iteration(ctx, it.ID)
		if err != nil || !cur.StateReason.Set() || cur.StateReason.Code != "manager_failed" {
			return err
		}
		return tx.UpdateIteration(ctx, it.ID, store.IterationUpdate{Reason: unsaid()})
	})
}

// ManagerBrief is what the main agent is sent each time it is woken: the person's instructions, then where the
// iteration stands.
func ManagerBrief(it store.Iteration, run store.Run, s IterationSummary, items []Decision) string {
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
	switch run.Input.Wake {
	case WakeStart:
		b.WriteString("\n- It has just started.")
	case WakeDone:
		b.WriteString("\n- Every task on its list is done. If no task is added before this turn ends, the iteration is finished.")
	case WakeInterval:
		fmt.Fprintf(&b, "\n- You are woken every %d minute(s); this is one of those times.", it.Config.Manager.WakeEveryMinutes)
	}
	c := s.Counts
	fmt.Fprintf(&b, "\n- Tasks: %d in all, %d being worked on, %d queued, %d waiting, %d done.", c.Total, c.Working, c.Queued, c.Waiting, c.Done)
	fmt.Fprintf(&b, "\n- This is a fresh temporary management session; when updating settings pass expectedRevision=%d so newer user changes are not overwritten.", it.Revision)
	if len(items) == 0 {
		return b.String()
	}
	b.WriteString("\n- Waiting for a person to decide or do something:")
	for i, d := range items {
		if i == 30 {
			fmt.Fprintf(&b, "\n  - and %d more", len(items)-i)
			break
		}
		if d.Row != nil {
			fmt.Fprintf(&b, "\n  - task %s %q: %s", d.Row.ID, d.Row.Title, d.Kind)
		} else {
			fmt.Fprintf(&b, "\n  - %s", d.Kind)
		}
	}
	return b.String()
}
