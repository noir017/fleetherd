package engine

import (
	"context"
	"strings"
	"testing"
	"time"
	"unicode"
	"unicode/utf16"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func TestTopicLine(t *testing.T) {
	now := time.Date(2027, 1, 1, 10, 0, 0, 0, time.UTC)
	done := store.Task{ID: "d", Phase: store.PhaseDone, Approved: true}
	task := func(id, phase, wait string) store.Task {
		return store.Task{ID: id, Phase: phase, WaitReason: wait, Approved: true, Spec: store.TaskSpec{Title: "Task " + id}}
	}
	busy := func(id string, at int64) store.Run { return store.Run{ID: "r" + id, Task: id, StartedAt: at} }
	tz := store.Config{Limits: &store.Limits{Timezone: "Asia/Shanghai"}}
	withMgr := store.Config{Manager: &store.Manager{Candidate: store.Candidate{Agent: "boss"}}}
	window := &store.Msg{Code: "limit_window"}
	plan := task("p", store.PhaseWork, "")
	plan.Approved = false

	cases := []struct {
		name   string
		it     store.Iteration
		tasks  []store.Task
		runs   []store.Run
		en, zh string
		warn   bool
	}{
		{name: "one under way names its phase", it: store.Iteration{State: store.StateRunning},
			tasks: []store.Task{done, task("a", store.PhaseReview, "")}, runs: []store.Run{busy("a", 5)},
			en: "1/2 · Reviewing: Task a", zh: "1/2 · 验收中：Task a"},
		{name: "several name the one started first", it: store.Iteration{State: store.StateRunning},
			tasks: []store.Task{done, task("a", store.PhaseWork, ""), task("b", store.PhaseWork, "")}, runs: []store.Run{busy("a", 9), busy("b", 5)},
			en: "1/3 · 2 in progress: Task b", zh: "1/3 · 2 件在做：Task b"},
		{name: "past its work with no session yet", it: store.Iteration{State: store.StateRunning},
			tasks: []store.Task{task("a", store.PhaseDeliver, "")}, en: "0/1 · Landing: Task a", zh: "0/1 · 合回中：Task a"},
		{name: "the person comes before everything", it: store.Iteration{State: store.StateRunning, Config: withMgr},
			tasks: []store.Task{task("a", store.PhaseWork, ""), task("b", store.PhaseWork, WaitRunFailed), task("c", store.PhaseAccept, WaitHumanAccept), plan},
			runs:  []store.Run{busy("a", 5)}, en: "0/4 · 2 waiting for you", zh: "0/4 · 等你处理 2 件", warn: true},
		{name: "manager-handled stuck says why, before what is under way", it: store.Iteration{State: store.StateRunning, Config: withMgr},
			tasks: []store.Task{task("a", store.PhaseWork, ""), task("b", store.PhaseDeliver, WaitMergeConflict)},
			runs:  []store.Run{busy("a", 5)}, en: "0/2 · Main agent handling: landing hit a conflict", zh: "0/2 · 主 Agent 处理中：合入有冲突"},
		{name: "stuck without manager waits for person", it: store.Iteration{State: store.StateRunning},
			tasks: []store.Task{task("a", store.PhaseWork, ""), task("b", store.PhaseDeliver, WaitMergeConflict)},
			runs:  []store.Run{busy("a", 5)}, en: "0/2 · 1 waiting for you", zh: "0/2 · 等你处理 1 件", warn: true},
		{name: "an unknown reason waits for person", it: store.Iteration{State: store.StateRunning},
			tasks: []store.Task{task("a", store.PhaseWork, "new_reason"), task("b", store.PhaseWork, "new_reason")},
			en: "0/2 · 2 waiting for you", zh: "0/2 · 等你处理 2 件", warn: true},
		{name: "asleep until today", it: store.Iteration{State: store.StateRunning, Config: tz, StateReason: window, WakeAt: now.Add(2 * time.Hour).UnixMilli()},
			tasks: []store.Task{task("a", store.PhaseWork, "")}, en: "0/1 · Asleep until 20:00", zh: "0/1 · 休眠到 20:00"},
		{name: "asleep until tomorrow, no tasks: no count", it: store.Iteration{State: store.StateRunning, Config: tz, StateReason: window, WakeAt: now.Add(15 * time.Hour).UnixMilli()},
			en: "Asleep until Jan 2 09:00", zh: "休眠到 1月2日 09:00"},
		{name: "no zone chosen: no clock", it: store.Iteration{State: store.StateRunning, StateReason: window, WakeAt: now.Add(time.Hour).UnixMilli()},
			en: "Asleep", zh: "休眠中"},
		{name: "quota is nobody's to settle", it: store.Iteration{State: store.StateRunning},
			tasks: []store.Task{task("a", store.PhaseWork, WaitQuota)}, en: "0/1 · Waiting for quota", zh: "0/1 · 等额度"},
		{name: "queued", it: store.Iteration{State: store.StateRunning},
			tasks: []store.Task{task("a", store.PhaseWork, ""), task("b", store.PhaseWork, "")}, en: "0/2 · 2 queued", zh: "0/2 · 2 件排队"},
		{name: "paused", it: store.Iteration{State: store.StatePaused},
			tasks: []store.Task{done, task("a", store.PhaseWork, "")}, en: "1/2 · Paused", zh: "1/2 · 已暂停"},
		{name: "completed puts the state first", it: store.Iteration{State: store.StateCompleted},
			tasks: []store.Task{done}, en: "Completed · 1/1", zh: "已完成 · 1/1"},
		{name: "ended by a limit", it: store.Iteration{State: store.StateCompleted, StateReason: &store.Msg{Code: "limit_max_tasks"}},
			tasks: []store.Task{done}, en: "Limit reached · 1/1", zh: "已到限 · 1/1"},
		{name: "ended with something left waiting", it: store.Iteration{State: store.StateTerminated},
			tasks: []store.Task{done, task("a", store.PhaseAccept, WaitHumanAccept)}, en: "Ended · 1/2", zh: "已终止 · 1/2"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := &facts{it: c.it, tasks: c.tasks, runs: c.runs, outputs: map[string]store.Output{}, byID: map[string]store.Task{}}
			for _, tk := range c.tasks {
				f.byID[tk.ID] = tk
			}
			got := f.topicLine(now)
			if got.en != c.en || got.zh != c.zh || got.warn != c.warn {
				t.Fatalf("got %q / %q warn=%v, want %q / %q warn=%v", got.en, got.zh, got.warn, c.en, c.zh, c.warn)
			}
		})
	}
}

// The gateway refuses a status over 160 UTF-16 units or with a control character in it.
func TestTopicLineFitsTheGateway(t *testing.T) {
	long := store.Task{ID: "a", Phase: store.PhaseWork, Approved: true, Spec: store.TaskSpec{Title: "one\ntwo\x07 " + strings.Repeat("😀", 300)}}
	f := &facts{it: store.Iteration{State: store.StateRunning}, tasks: []store.Task{long}, byID: map[string]store.Task{"a": long},
		runs: []store.Run{{ID: "r", Task: "a", StartedAt: 1}}, outputs: map[string]store.Output{}}
	got := f.topicLine(time.Now())
	for _, s := range []string{got.en, got.zh} {
		if n := len(utf16.Encode([]rune(s))); n > 160 {
			t.Fatalf("%d units: %q", n, s)
		}
		if strings.ContainsFunc(s, unicode.IsControl) || !strings.Contains(s, "one two ") || !strings.HasSuffix(s, "…") {
			t.Fatalf("got %q", s)
		}
	}
}

func TestStepTopicStatusDeduplicatesAndUpdatesOnChanges(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()

	it := store.Iteration{
		ID:          "it-status",
		CreateKey:   "k-status",
		State:       store.StatePaused,
		MainTopicID: "tp-main",
		Config: store.Config{
			Title:        "Status Test",
			Workspace:    WorkspaceDir,
			Host:         "local",
			Root:         r.root,
			Workers:      []store.Candidate{{Agent: "fake", Host: "local"}},
		},
	}
	if err := r.st.Tx(ctx, func(tx *store.Tx) error {
		if _, _, err := tx.InsertIteration(ctx, it); err != nil {
			return err
		}
		_, err := tx.AddTasks(ctx, it.ID, []store.NewTask{
			{SourceKey: "a", Spec: store.TaskSpec{Title: "A"}, Approved: true},
			{SourceKey: "b", Spec: store.TaskSpec{Title: "B"}, Approved: true},
		})
		return err
	}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	r.gw.mu.Lock()
	r.gw.topics["tp-main"] = &fakeTopic{id: "tp-main", key: mainTopicKey(it.ID), role: sdk.ManagedTopicRolePrimary}
	r.gw.mu.Unlock()

	if err := r.eng.stepTopicStatus(ctx, it); err != nil {
		t.Fatalf("step 1: %v", err)
	}
	waitUntil(t, "initial status synced", func() bool {
		r.gw.mu.Lock()
		defer r.gw.mu.Unlock()
		tp := r.gw.topics["tp-main"]
		return tp != nil && tp.status != nil && tp.status.Text.Default() == "0/2 · Paused"
	})

	// Second pass with unchanged state must not resend
	if err := r.eng.stepTopicStatus(ctx, it); err != nil {
		t.Fatalf("step 2: %v", err)
	}
	r.gw.mu.Lock()
	callsAfterDup := len(r.gw.statusCalls)
	r.gw.mu.Unlock()
	if callsAfterDup != 1 {
		t.Fatalf("expected 1 SetTopicStatus call when unchanged, got %d", callsAfterDup)
	}

	// Mark t1 done, t2 cancelled -> 2/2 settled
	if err := r.st.Tx(ctx, func(tx *store.Tx) error {
		if err := tx.UpdateTask(ctx, it.ID, "t1", store.TaskUpdate{Phase: store.PhaseDone}); err != nil {
			return err
		}
		return tx.UpdateTask(ctx, it.ID, "t2", store.TaskUpdate{Phase: store.PhaseCancelled})
	}); err != nil {
		t.Fatalf("update tasks: %v", err)
	}

	if err := r.eng.stepTopicStatus(ctx, it); err != nil {
		t.Fatalf("step 3: %v", err)
	}
	waitUntil(t, "updated status synced", func() bool {
		r.gw.mu.Lock()
		defer r.gw.mu.Unlock()
		tp := r.gw.topics["tp-main"]
		return tp != nil && tp.status != nil && tp.status.Text.Default() == "2/2 · Paused"
	})

	// Rework t1 back to work -> 1/2
	if err := r.st.Tx(ctx, func(tx *store.Tx) error {
		return tx.UpdateTask(ctx, it.ID, "t1", store.TaskUpdate{Phase: store.PhaseWork, Reworks: intp(1)})
	}); err != nil {
		t.Fatalf("rework task: %v", err)
	}

	if err := r.eng.stepTopicStatus(ctx, it); err != nil {
		t.Fatalf("step 4: %v", err)
	}
	waitUntil(t, "reworked status synced", func() bool {
		r.gw.mu.Lock()
		defer r.gw.mu.Unlock()
		tp := r.gw.topics["tp-main"]
		return tp != nil && tp.status != nil && tp.status.Text.Default() == "1/2 · Paused"
	})
}

func TestExistingCompletedPausedAndLegacyIterationsSyncOnWakeAll(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()

	// 1) Existing completed iteration with persistent MainTopicID
	completed := store.Iteration{
		ID:          "it-done",
		CreateKey:   "k-done",
		State:       store.StateCompleted,
		MainTopicID: "tp-done-main",
		Config: store.Config{
			Title:     "Done Iter",
			Workspace: WorkspaceDir,
			Host:      "local",
			Root:      r.root,
			Workers:   []store.Candidate{{Agent: "fake", Host: "local"}},
		},
	}
	// 2) Legacy iteration without MainTopicID (only a work run topic)
	legacy := store.Iteration{
		ID:          "it-legacy",
		CreateKey:   "k-legacy",
		State:       store.StatePaused,
		MainTopicID: "",
		Config: store.Config{
			Title:     "Legacy Iter",
			Workspace: WorkspaceDir,
			Host:      "local",
			Root:      r.root,
			Workers:   []store.Candidate{{Agent: "fake", Host: "local"}},
		},
	}

	if err := r.st.Tx(ctx, func(tx *store.Tx) error {
		if _, _, err := tx.InsertIteration(ctx, completed); err != nil {
			return err
		}
		if _, err := tx.AddTasks(ctx, completed.ID, []store.NewTask{
			{SourceKey: "d1", Spec: store.TaskSpec{Title: "D1"}, Approved: true},
		}); err != nil {
			return err
		}
		if err := tx.UpdateTask(ctx, completed.ID, "t1", store.TaskUpdate{Phase: store.PhaseDone}); err != nil {
			return err
		}

		if _, _, err := tx.InsertIteration(ctx, legacy); err != nil {
			return err
		}
		if _, err := tx.AddTasks(ctx, legacy.ID, []store.NewTask{
			{SourceKey: "l1", Spec: store.TaskSpec{Title: "L1"}, Approved: true},
			{SourceKey: "l2", Spec: store.TaskSpec{Title: "L2"}, Approved: true},
		}); err != nil {
			return err
		}
		if err := tx.UpdateTask(ctx, legacy.ID, "t1", store.TaskUpdate{Phase: store.PhaseDone}); err != nil {
			return err
		}
		return tx.InsertRun(ctx, store.Run{
			ID:        "run-legacy-1",
			IID:       legacy.ID,
			Task:      "t1",
			Role:      store.RoleWork,
			TopicKey:  "iter:it-legacy:t1:work",
			TopicID:   "tp-legacy-top",
			State:     store.RunCollected,
			StartedAt: 1000,
			EndedAt:   2000,
		})
	}); err != nil {
		t.Fatalf("seed: %v", err)
	}

	r.gw.mu.Lock()
	r.gw.topics["tp-done-main"] = &fakeTopic{id: "tp-done-main", key: mainTopicKey(completed.ID), role: sdk.ManagedTopicRolePrimary}
	r.gw.topics["tp-legacy-top"] = &fakeTopic{id: "tp-legacy-top", key: "iter:it-legacy:t1:work", role: sdk.ManagedTopicRoleWork}
	r.gw.mu.Unlock()

	r.eng.WakeAll()

	waitUntil(t, "completed & legacy iterations synced on WakeAll", func() bool {
		r.gw.mu.Lock()
		defer r.gw.mu.Unlock()
		d := r.gw.topics["tp-done-main"]
		l := r.gw.topics["tp-legacy-top"]
		return d != nil && d.status != nil && d.status.Text.Default() == "Completed · 1/1" &&
			l != nil && l.status != nil && l.status.Text.Default() == "1/2 · Paused"
	})

	// Check tooltips have localized Completed / Paused labels
	r.gw.mu.Lock()
	doneTip := r.gw.topics["tp-done-main"].status.Tooltip
	legacyTip := r.gw.topics["tp-legacy-top"].status.Tooltip
	r.gw.mu.Unlock()
	if doneTip == nil || !strings.Contains(doneTip.Resolve("en"), "State: Completed") || !strings.Contains(doneTip.Resolve("zh-CN"), "状态：已完成") {
		t.Fatalf("unexpected completed tooltip: %+v", doneTip)
	}
	if legacyTip == nil || !strings.Contains(legacyTip.Resolve("en"), "State: Paused") || !strings.Contains(legacyTip.Resolve("zh-CN"), "状态：已暂停") {
		t.Fatalf("unexpected legacy tooltip: %+v", legacyTip)
	}
}
