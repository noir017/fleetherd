package engine

import (
	"context"
	"fmt"
	"strconv"
	"strings"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// ActorSchedule is a schedule of the iteration's, adding the task the person wrote for it.
const ActorSchedule ActorKind = "schedule"

func triggerKey(iid string, n int) string { return fmt.Sprintf("iteration/%s/schedule/%d", iid, n) }

// ParseTriggerKey reads back the iteration and the schedule a trigger is for.
func ParseTriggerKey(key string) (string, int, bool) {
	parts := strings.Split(key, "/")
	if len(parts) != 4 || parts[0] != "iteration" || parts[2] != "schedule" {
		return "", 0, false
	}
	n, err := strconv.Atoi(parts[3])
	return parts[1], n, err == nil && n >= 0
}

// scheduledKey and unscheduledKey are done once for each version of the schedules; the first has no suffix.
func scheduledKey(iid string, n, gen int) string {
	return genKey(fmt.Sprintf("scheduled:%s:%d", iid, n), gen)
}
func unscheduledKey(iid string, n, gen int) string {
	return genKey(fmt.Sprintf("unscheduled:%s:%d", iid, n), gen)
}

func genKey(key string, gen int) string {
	if gen == 0 {
		return key
	}
	return fmt.Sprintf("%s:g%d", key, gen)
}

// stepSchedules has the iteration's schedules registered with the gateway once, and taken away once it ended. The
// two share one step, so a registration under way is never overtaken by the taking away.
func (e *Engine) stepSchedules(ctx context.Context, it store.Iteration) error {
	if len(it.Config.Schedules) == 0 {
		return nil
	}
	ended := it.State == store.StateTerminated
	todo := false
	for n := range it.Config.Schedules {
		key := scheduledKey(it.ID, n, it.Config.ScheduleGen)
		if ended {
			key = unscheduledKey(it.ID, n, it.Config.ScheduleGen)
		}
		seen, err := e.st.Seen(ctx, key)
		if err != nil {
			return err
		}
		todo = todo || !seen
	}
	if todo {
		e.spawn(it.ID, "schedules:"+it.ID, func(ctx context.Context) error { return e.schedules(ctx, it.ID) })
	}
	return nil
}

func (e *Engine) schedules(ctx context.Context, iid string) error {
	it, err := e.st.Iteration(ctx, iid)
	if err != nil {
		return err
	}
	for n, s := range it.Config.Schedules {
		if it.State == store.StateTerminated {
			err = e.unschedule(ctx, it, n)
		} else {
			err = e.schedule(ctx, it, n, s)
		}
		if err != nil {
			return err
		}
	}
	return nil
}

func (e *Engine) schedule(ctx context.Context, it store.Iteration, n int, s store.Schedule) error {
	key := scheduledKey(it.ID, n, it.Config.ScheduleGen)
	if seen, err := e.st.Seen(ctx, key); err != nil || seen {
		return err
	}
	_, err := e.gw.UpsertTrigger(ctx, sdk.UpsertTriggerParams{OperationID: key, Key: triggerKey(it.ID, n), Cron: s.Cron,
		Payload: map[string]any{"iteration": it.ID, "schedule": n}})
	detail := map[string]any{"schedule": n, "cron": s.Cron}
	if err != nil && !permanent(err) {
		return err
	}
	return e.st.Tx(ctx, func(tx *store.Tx) error {
		if err != nil {
			detail["error"] = errText(err)
			if err := tx.UpdateIteration(ctx, it.ID, store.IterationUpdate{Reason: say("schedule_failed", "cron", s.Cron, "error", errText(err))}); err != nil {
				return err
			}
		}
		_, err := tx.Record(ctx, store.HistoryEntry{IID: it.ID, EventKey: key, Actor: "plugin", Kind: "scheduled", Detail: mustJSON(detail)})
		return err
	})
}

func (e *Engine) unschedule(ctx context.Context, it store.Iteration, n int) error {
	key := unscheduledKey(it.ID, n, it.Config.ScheduleGen)
	if seen, err := e.st.Seen(ctx, key); err != nil || seen {
		return err
	}
	res, err := e.gw.DeleteTrigger(ctx, sdk.MutateTriggerParams{OperationID: key, Key: triggerKey(it.ID, n)})
	if err != nil && !permanent(err) {
		return err
	}
	return e.st.Tx(ctx, func(tx *store.Tx) error {
		detail := map[string]any{"schedule": n, "deleted": res.Deleted}
		if err != nil {
			detail["error"] = errText(err)
		}
		_, err := tx.Record(ctx, store.HistoryEntry{IID: it.ID, EventKey: key, Actor: "plugin", Kind: "unscheduled", Detail: mustJSON(detail)})
		return err
	})
}

// scheduledTask is the task a schedule's text makes: its first line the title, the rest the body.
func scheduledTask(text string) TaskInput {
	title, body, _ := strings.Cut(strings.TrimSpace(text), "\n")
	title = strings.TrimSpace(title)
	if r := []rune(title); len(r) > maxTitle {
		title, body = string(r[:maxTitle]), string(r[maxTitle:])+"\n"+body
	}
	return TaskInput{Title: title, Body: strings.TrimSpace(body)}
}

// ScheduleFired adds the task of one schedule for one planned time, once however often that time is delivered. An
// iteration that was finished goes on with it; one that ended takes nothing.
func (e *Engine) ScheduleFired(ctx context.Context, iid string, n int, planned string) error {
	it, err := e.st.Iteration(ctx, iid)
	if err != nil {
		return err
	}
	if it.State == store.StateTerminated || n >= len(it.Config.Schedules) {
		e.logf("iteration %s: schedule %d fired at %s; not taken (%s)", iid, n, planned, it.State)
		return nil
	}
	a := Actor{Kind: ActorSchedule, ID: strconv.Itoa(n)}
	list := []TaskInput{scheduledTask(it.Config.Schedules[n].Text)}
	if err := CheckTasks(list, nil); err != nil {
		e.logf("iteration %s: schedule %d fired at %s; its task is not taken: %v", iid, n, planned, err)
		return nil
	}
	added, again := false, false
	err = e.st.Tx(ctx, func(tx *store.Tx) error {
		fired := fmt.Sprintf("fired:%s:%d:%s", it.ID, n, planned)
		if seen, err := tx.Seen(ctx, fired); err != nil || seen {
			again = seen
			return err
		}
		got, err := tx.AddTasks(ctx, it.ID, NewTasks(a, it.Config, planned, list))
		if err != nil {
			return err
		}
		if err := reopen(ctx, tx, it.ID); err != nil {
			return err
		}
		added = true
		_, err = tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: got[0].ID, EventKey: fired, Actor: a.label(), Kind: "tasks_added",
			Detail: mustJSON(map[string]any{"tasks": []string{got[0].ID}, "planned": planned})})
		return err
	})
	if err == nil && added {
		e.changed(it.ID)
		e.Wake(it.ID)
	}
	if again {
		e.logf("iteration %s: schedule %d at %s was delivered again; its task is there already", iid, n, planned)
	}
	return err
}
