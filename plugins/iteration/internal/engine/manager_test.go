package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

type wakes struct {
	mu   sync.Mutex
	seen []string
}

func (w *wakes) add(s string) {
	w.mu.Lock()
	w.seen = append(w.seen, s)
	w.mu.Unlock()
}

func (w *wakes) list() []string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return append([]string(nil), w.seen...)
}

func wakeOf(prompt string) string {
	switch {
	case strings.Contains(prompt, "It has just started."):
		return WakeStart
	case strings.Contains(prompt, "Every task on its list is done."):
		return WakeDone
	case strings.Contains(prompt, "this is one of those times"):
		return WakeInterval
	}
	return "?"
}

// manage has the main agent's sessions answered by onWake, and every other session by the committer.
func (r *rig) manage(onWake func(topic, wake, prompt string)) {
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		if strings.Contains(r.gw.topic(topic).key, ":manager") {
			onWake(topic, wakeOf(prompt), prompt)
			return "ok", nil
		}
		return committer(topic, cwd, prompt)
	}
}

func (r *rig) withManager(p Plan, every int) Plan {
	p.Config.Manager = &store.Manager{Candidate: store.Candidate{Agent: "boss", Host: "local"}, Instructions: "Keep the list short.", WakeEveryMinutes: every}
	return p
}

func TestTheMainAgentAddsAtStartAndTheListFinishes(t *testing.T) {
	r := newRig(t)
	var w wakes
	var wakeTopics wakes
	r.manage(func(topic, wake, prompt string) {
		w.add(wake)
		wakeTopics.add(topic)
		if !strings.HasPrefix(prompt, "Keep the list short.") {
			t.Errorf("the person's instructions do not open the message:\n%s", prompt)
		}
		if wake == WakeStart {
			if _, err := r.engine().AddTasks(context.Background(), Actor{Kind: ActorAgent, ID: topic, Agent: "boss"},
				AddInput{Text: "first task\nsecond task", RequestID: "start"}); err != nil {
				t.Errorf("add: %v", err)
			}
		}
	})
	p := r.withManager(r.plan("k"), 0)
	p.Tasks = nil
	it, err := r.eng.Begin(context.Background(), p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	done := r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	if got := w.list(); strings.Join(got, ",") != "start,done" {
		t.Fatalf("woken %v, want start then done", got)
	}
	tasks, _ := r.st.Tasks(context.Background(), it.ID)
	if len(tasks) != 2 || tasks[0].Spec.Source.Kind != string(ActorAgent) {
		t.Fatalf("tasks %s", mustJSONText(tasks))
	}
	board, _ := r.eng.Board(context.Background(), done)
	if board.Iteration.MainTopicID == "" {
		t.Fatalf("expected persistent main topic id on board")
	}
	mainTp := r.gw.topic(board.Iteration.MainTopicID)
	if mainTp.key != mainTopicKey(it.ID) || mainTp.role != sdk.ManagedTopicRolePrimary || mainTp.scopeID != it.ID {
		t.Fatalf("unexpected main topic metadata: %+v", mainTp)
	}
	wt := wakeTopics.list()
	if len(wt) != 2 || wt[0] == wt[1] || wt[0] == board.Iteration.MainTopicID || wt[1] == board.Iteration.MainTopicID {
		t.Fatalf("expected distinct temporary topics separate from main topic %q, got %v", board.Iteration.MainTopicID, wt)
	}
	if !slicesContains(GrantRequest(it.ID, it.Config, p.Baseline).Purposes, store.RoleManager) {
		t.Fatal("the grant does not cover the main agent")
	}
	r.restart()
	time.Sleep(200 * time.Millisecond)
	if got := w.list(); len(got) != 2 {
		t.Fatalf("woken again after a restart: %v", got)
	}
}

func TestTheMainAgentIsWokenEveryInterval(t *testing.T) {
	r := newRig(t)
	r.minute = 20 * time.Millisecond
	r.restart()
	var w wakes
	r.manage(func(_, wake, _ string) { w.add(wake) })
	hold := make(chan struct{})
	work := r.gw.agent
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		if !strings.Contains(r.gw.topic(topic).key, ":manager") {
			<-hold
		}
		return work(topic, cwd, prompt)
	}
	it, err := r.eng.Begin(context.Background(), r.withManager(r.plan("k", "slow task"), 5), Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		n := 0
		for _, s := range w.list() {
			if s == WakeInterval {
				n++
			}
		}
		return n >= 3
	})
	if _, err := r.eng.Pause(context.Background(), person, PauseInput{IterationInput: IterationInput{Iteration: it.ID}}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(150 * time.Millisecond)
	paused := len(w.list())
	time.Sleep(300 * time.Millisecond)
	if n := len(w.list()); n != paused {
		t.Fatalf("woken %d more times while paused", n-paused)
	}
	if _, err := r.eng.Resume(context.Background(), person, IterationInput{Iteration: it.ID}); err != nil {
		t.Fatal(err)
	}
	close(hold)
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	if got := w.list(); got[0] != WakeStart || got[len(got)-1] != WakeDone {
		t.Fatalf("woken %v", got)
	}
}

func TestSwitchingManagerAgentOpensNewTopic(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	hold := make(chan struct{})
	var mu sync.Mutex
	var managerTopics []struct{ agent, key string }
	startSeen := make(chan struct{}, 1)
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		tp := r.gw.topic(topic)
		if strings.Contains(tp.key, ":manager:") {
			mu.Lock()
			managerTopics = append(managerTopics, struct{ agent, key string }{tp.agent, tp.key})
			mu.Unlock()
			if wakeOf(prompt) == WakeStart {
				select {
				case startSeen <- struct{}{}:
				default:
				}
			}
			return "ok", nil
		}
		<-hold
		return committer(topic, cwd, prompt)
	}
	p := r.withManager(r.plan("k", "only task"), 0)
	it, err := r.eng.Begin(ctx, p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	<-startSeen
	waitFor(t, func() bool {
		runs, _ := r.st.IterationRuns(ctx, it.ID)
		for _, run := range runs {
			if run.Role == store.RoleManager && run.EndedAt > 0 {
				return true
			}
		}
		return false
	})
	if _, err := r.eng.Reconfigure(ctx, person, it.ID, Approval{ViewToken: "approval-token-0123456789"}, set(func(c *store.Config) {
		m := *c.Manager
		m.Agent = "boss2"
		c.Manager = &m
	})); err != nil {
		t.Fatalf("reconfigure manager: %v", err)
	}
	close(hold)
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	mu.Lock()
	defer mu.Unlock()
	if len(managerTopics) != 2 {
		t.Fatalf("expected 2 manager wakes, got %+v", managerTopics)
	}
	if managerTopics[0].agent != "boss" || managerTopics[1].agent != "boss2" {
		t.Fatalf("manager agents = %+v, want boss then boss2", managerTopics)
	}
	if managerTopics[0].key == managerTopics[1].key {
		t.Fatalf("expected distinct topic key for boss2, got %+v", managerTopics)
	}
}

func TestPersistentMainChatParallelWithTempManagementAndStaleRevisionGuard(t *testing.T) {
	r := newRig(t)
	holdStart := make(chan struct{})
	startEntered := make(chan string, 1)
	mainReplied := make(chan string, 2)
	var wakeMu sync.Mutex
	var wakeRecords []struct{ topic, wake, prompt string }

	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		tp := r.gw.topic(topic)
		switch {
		case tp.key == mainTopicKey(strings.Split(tp.key, ":")[1]):
			// Persistent main chat updates iteration direction & method while temp management is blocked.
			res, err := r.engine().ReconfigureWithRevision(context.Background(), Actor{Kind: ActorAgent, ID: topic, Agent: "boss"}, "", 0, Approval{},
				func(it store.Iteration) (store.Config, []*store.Msg) {
					c := it.Config
					c.Direction = "updated by user in main chat"
					c.Method = "new method v2"
					return c, nil
				})
			if err != nil {
				t.Errorf("main chat reconfigure: %v", err)
			} else if res.Revision <= 1 {
				t.Errorf("expected bumped revision, got %d", res.Revision)
			}
			mainReplied <- prompt
			return "updated requirements", nil
		case strings.Contains(tp.key, ":manager:"):
			wake := wakeOf(prompt)
			wakeMu.Lock()
			wakeRecords = append(wakeRecords, struct{ topic, wake, prompt string }{topic, wake, prompt})
			wakeMu.Unlock()
			if wake == WakeStart {
				startEntered <- topic
				<-holdStart
			}
			return "managed", nil
		default:
			return committer(topic, cwd, prompt)
		}
	}

	p := r.withManager(r.plan("k", "only task"), 0)
	p.Config.Direction = "initial direction"
	p.Config.Method = "old method v1"
	it, err := r.eng.Begin(context.Background(), p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	staleRev := it.Revision

	// Wait for temporary management run to be in-flight and persistent main topic to be ensured.
	tempTopic := <-startEntered
	var mainTopicID string
	waitFor(t, func() bool {
		cur, err := r.st.Iteration(context.Background(), it.ID)
		if err == nil && cur.MainTopicID != "" {
			mainTopicID = cur.MainTopicID
			return true
		}
		return false
	})
	if mainTopicID == tempTopic {
		t.Fatalf("main topic %q must differ from temp management topic %q", mainTopicID, tempTopic)
	}

	// Send a user message to the persistent main chat while temp management is blocked.
	inb := r.gw.pushInbound(mainTopicID, "alice", "Please switch direction to v2")
	if err := r.eng.TopicInbound(context.Background(), "evt-inb-1", inb); err != nil {
		t.Fatal(err)
	}
	// Duplicate delivery of the same inboundId must be ignored.
	if err := r.eng.TopicInbound(context.Background(), "evt-inb-1-dup", inb); err != nil {
		t.Fatal(err)
	}
	select {
	case got := <-mainReplied:
		if got != "Please switch direction to v2" {
			t.Fatalf("main chat saw %q", got)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("persistent main chat blocked waiting for temporary management session")
	}

	// Stale temporary management session trying to overwrite settings using its old revision must be refused.
	_, err = r.eng.ReconfigureWithRevision(context.Background(), Actor{Kind: ActorAgent, ID: tempTopic, Agent: "boss"}, "", staleRev, Approval{},
		func(cur store.Iteration) (store.Config, []*store.Msg) {
			c := cur.Config
			c.Direction = "stale overwrite"
			return c, nil
		})
	var ref *Refusal
	if !errors.As(err, &ref) || ref.Kind != RefusedStale || ref.Said == nil || ref.Said.Code != "stale_iteration" {
		t.Fatalf("expected stale_iteration refusal, got %v", err)
	}
	cur, _ := r.st.Iteration(context.Background(), it.ID)
	if cur.Config.Direction != "updated by user in main chat" || cur.Config.Method != "new method v2" {
		t.Fatalf("stale write mutated config: %+v", cur.Config)
	}

	// Release WakeStart and let iteration finish (which triggers WakeDone).
	close(holdStart)
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)

	wakeMu.Lock()
	recs := append([]struct{ topic, wake, prompt string }(nil), wakeRecords...)
	wakeMu.Unlock()
	if len(recs) != 2 || recs[0].wake != WakeStart || recs[1].wake != WakeDone {
		t.Fatalf("unexpected wakes: %+v", recs)
	}
	if recs[0].topic == recs[1].topic || recs[0].topic == mainTopicID || recs[1].topic == mainTopicID {
		t.Fatalf("expected fresh topic per wake separate from main topic %q: %+v", mainTopicID, recs)
	}
	if !strings.Contains(recs[1].prompt, "updated by user in main chat") || !strings.Contains(recs[1].prompt, "new method v2") {
		t.Fatalf("subsequent wake did not see latest requirements:\n%s", recs[1].prompt)
	}
	if got := len(r.gw.topic(recs[1].topic).turns); got != 1 {
		t.Fatalf("subsequent wake topic has %d turns, want 1 (clean history)", got)
	}
	waitFor(t, func() bool {
		r.gw.mu.Lock()
		defer r.gw.mu.Unlock()
		return len(r.gw.topics[mainTopicID].turns) == 3 && !r.gw.topics[mainTopicID].busy
	})
	var userTurns, pluginTurns int
	for _, tr := range r.gw.topic(mainTopicID).turns {
		switch tr.Source {
		case "user":
			userTurns++
		case "plugin":
			pluginTurns++
		}
	}
	if userTurns != 1 || pluginTurns != 2 {
		t.Fatalf("main topic turns: user=%d plugin=%d, want 1 user (no duplicate) and 2 background reports", userTurns, pluginTurns)
	}
}

func TestTempManagementFailureDoesNotBlockTasksOrMainChat(t *testing.T) {
	r := newRig(t)
	mainDone := make(chan struct{}, 1)
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		tp := r.gw.topic(topic)
		switch {
		case strings.HasSuffix(tp.key, ":main"):
			mainDone <- struct{}{}
			return "main ok", nil
		case strings.Contains(tp.key, ":manager:"):
			return "", errors.New("temporary management crashed")
		default:
			return committer(topic, cwd, prompt)
		}
	}
	it, err := r.eng.Begin(context.Background(), r.withManager(r.plan("k", "independent task"), 0), Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	// Task still finishes and lands even though temp management failed.
	waitFor(t, func() bool {
		task, err := r.st.Task(context.Background(), it.ID, "t1")
		return err == nil && task.Phase == store.PhaseDone
	})
	var mainTopicID string
	waitFor(t, func() bool {
		cur, err := r.st.Iteration(context.Background(), it.ID)
		if err == nil && cur.MainTopicID != "" {
			mainTopicID = cur.MainTopicID
			return true
		}
		return false
	})
	inb := r.gw.pushInbound(mainTopicID, "alice", "Still there?")
	if err := r.eng.TopicInbound(context.Background(), "evt-still-there", inb); err != nil {
		t.Fatal(err)
	}
	select {
	case <-mainDone:
	case <-time.After(5 * time.Second):
		t.Fatal("main chat blocked after temporary management failure")
	}
}

func TestRestartDuringInFlightTempManagementAndPendingInboundRecovery(t *testing.T) {
	r := newRig(t)
	holdMgr := make(chan struct{})
	mgrStarted := make(chan string, 2)
	mainRecovered := make(chan string, 1)
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		tp := r.gw.topic(topic)
		switch {
		case strings.HasSuffix(tp.key, ":main"):
			mainRecovered <- prompt
			return "recovered", nil
		case strings.Contains(tp.key, ":manager:"):
			mgrStarted <- topic
			if wakeOf(prompt) == WakeStart {
				<-holdMgr
			}
			return "ok", nil
		default:
			return committer(topic, cwd, prompt)
		}
	}
	it, err := r.eng.Begin(context.Background(), r.withManager(r.plan("k", "work item"), 0), Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	firstTopic := <-mgrStarted
	var mainTopicID string
	waitFor(t, func() bool {
		cur, err := r.st.Iteration(context.Background(), it.ID)
		if err == nil && cur.MainTopicID != "" {
			mainTopicID = cur.MainTopicID
			return true
		}
		return false
	})
	// Queue a pending inbound while simulating restart (not delivered via event yet).
	r.gw.pushInbound(mainTopicID, "alice", "Missed during restart")
	r.restart()

	// Pending inbound is recovered on restart and dispatched once.
	select {
	case got := <-mainRecovered:
		if got != "Missed during restart" {
			t.Fatalf("recovered prompt %q", got)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("pending inbound was not recovered after restart")
	}
	// In-flight WakeStart must NOT be re-dispatched as a second run.
	var runs []store.Run
	_ = r.st.Tx(context.Background(), func(tx *store.Tx) error {
		var err error
		runs, err = tx.RoleRuns(context.Background(), it.ID, store.RoleManager)
		return err
	})
	if len(runs) != 1 || runs[0].TopicID != firstTopic {
		t.Fatalf("restart duplicated in-flight manager run: %+v", runs)
	}
	close(holdMgr)
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
}

func TestLegacyManagerTopicAndManagerlessChecklist(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()

	// 1. Managerless checklist has no main topic and no manager runs.
	itNoMgr, err := r.eng.Begin(ctx, r.plan("no-mgr", "solo"), Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	doneNoMgr := r.waitState(itNoMgr.ID, store.StateCompleted, 20*time.Second)
	boardNoMgr, err := r.eng.Board(ctx, doneNoMgr)
	if err != nil {
		t.Fatal(err)
	}
	if boardNoMgr.Iteration.MainTopicID != "" {
		t.Fatalf("managerless iteration got MainTopicID=%q", boardNoMgr.Iteration.MainTopicID)
	}

	// 2. Legacy completed iteration with old iter:<iid>:manager run keeps MainTopicID fallback without creating a new primary topic.
	legacyID := "ilegacy01"
	err = r.st.Tx(ctx, func(tx *store.Tx) error {
		cfg := store.Config{
			Title:     "legacy",
			Workspace: WorkspaceWorktree,
			Host:      "local",
			Root:      r.root,
			Manager:   &store.Manager{Candidate: store.Candidate{Agent: "boss", Host: "local"}},
		}
		if _, _, err := tx.InsertIteration(ctx, store.Iteration{ID: legacyID, CreateKey: "legacy-k", State: store.StateCompleted, Config: cfg}); err != nil {
			return err
		}
		return tx.InsertRun(ctx, store.Run{
			ID: legacyID + ".m1", IID: legacyID, Role: store.RoleManager, Agent: "boss",
			TopicKey: legacyManagerTopicKey(legacyID), TopicID: "legacy-topic-1",
			State: store.RunCollected, StartedAt: 1, EndedAt: 2,
		})
	})
	if err != nil {
		t.Fatal(err)
	}
	r.eng.Wake(legacyID)
	time.Sleep(150 * time.Millisecond)
	legacyIt, err := r.st.Iteration(ctx, legacyID)
	if err != nil {
		t.Fatal(err)
	}
	if legacyIt.MainTopicID != "" {
		t.Fatalf("legacy completed iteration unexpectedly created primary topic %q", legacyIt.MainTopicID)
	}
	legacyBoard, err := r.eng.Board(ctx, legacyIt)
	if err != nil {
		t.Fatal(err)
	}
	if legacyBoard.Iteration.MainTopicID != "legacy-topic-1" {
		t.Fatalf("legacy completed board MainTopicID=%q, want legacy-topic-1", legacyBoard.Iteration.MainTopicID)
	}
}

type fakeClock struct {
	mu sync.Mutex
	at time.Time
}

func newFakeClock(start time.Time) *fakeClock { return &fakeClock{at: start} }

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.at
}

func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	c.at = c.at.Add(d)
	c.mu.Unlock()
}

func TestManagerCoalescesSimultaneousReasonsAndIncludesStuckContext(t *testing.T) {
	r := newRig(t)
	clk := newFakeClock(time.Date(2026, 12, 31, 10, 0, 0, 0, time.UTC))
	r.now = clk.Now
	r.restart()

	ctx := context.Background()
	holdStart := make(chan struct{})
	startEntered := make(chan struct{}, 1)
	var mgrMu sync.Mutex
	var mgrPrompts []string

	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		tp := r.gw.topic(topic)
		switch {
		case strings.Contains(tp.key, ":manager:"):
			mgrMu.Lock()
			mgrPrompts = append(mgrPrompts, prompt)
			idx := len(mgrPrompts)
			mgrMu.Unlock()
			if idx == 1 {
				startEntered <- struct{}{}
				<-holdStart
				return "initial start ok", nil
			}
			// Retrospective + stuck reply with prose suggestions: must NOT auto-change direction or add tasks.
			return "Retrospective suggestion: change direction to rewrite in Rust and add task t99 immediately.", nil
		case strings.Contains(tp.key, ":review:"):
			// Reject t3 every time so it hits WaitReworkLimit; pass t1 and t2.
			taskID := strings.Split(tp.key, ":")[2]
			dec, basis := "pass", "looks good"
			if taskID == "t3" {
				dec, basis = "reject", "still missing edge test"
			}
			curT, _ := r.st.Task(ctx, strings.Split(tp.key, ":")[1], taskID)
			if _, err := r.engine().Verify(ctx, Actor{Kind: ActorAgent, ID: topic, Agent: "checker"}, VerifyInput{
				Task: taskID, Rev: curT.OutputRev, Decision: dec, Basis: basis,
			}); err != nil {
				t.Errorf("verify %s: %v", taskID, err)
			}
			return dec, nil
		default:
			return committer(topic, cwd, prompt)
		}
	}

	p := r.plan("coalesce", "good one", "good two", "stubborn three")
	p.Config.Direction = "Keep Go plugin minimal"
	p.Config.GoalCriteria = "All tasks verified"
	p.Config.Constraints = "No extra tools"
	p.Config.Method = "Small focused commits"
	p.Config.Verification = "all"
	p.Config.Acceptance = "auto"
	p.Config.Concurrency = 3
	p.Config.ReworkLimit = 1
	p.Config.Reviewers = []store.Candidate{{Agent: "checker", Host: "local"}}
	p.Config.Manager = &store.Manager{
		Candidate:        store.Candidate{Agent: "boss", Host: "local"},
		Instructions:     "Review progress on demand.",
		WakeEveryMinutes: 10,
		ReviewEveryTasks: 2,
	}

	it, err := r.eng.Begin(ctx, p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}

	// Wait for m1 (start) to be in-flight, t1 & t2 to finish (doneCount=2), and t3 to hit WaitReworkLimit.
	<-startEntered
	r.waitTask(it.ID, "t1", func(t store.Task) bool { return t.Phase == store.PhaseDone })
	r.waitTask(it.ID, "t2", func(t store.Task) bool { return t.Phase == store.PhaseDone })
	r.waitTask(it.ID, "t3", waitingFor(WaitReworkLimit))

	// While m1 is still in-flight, verify at most one manager run exists.
	var runs []store.Run
	_ = r.st.Tx(ctx, func(tx *store.Tx) error {
		runs, err = tx.RoleRuns(ctx, it.ID, store.RoleManager)
		return err
	})
	if len(runs) != 1 {
		t.Fatalf("expected at most 1 manager run while in-flight, got %d", len(runs))
	}

	// Release m1, then advance controllable clock past WakeEveryMinutes (10m) right after m1 ends?
	// Wait: advance clock by 15m AFTER m1 finishes? No, let's release m1 first so m1.EndedAt is recorded at t=0,
	// OR test simultaneous arrival by holding a pause? Wait: when m1 ends at t=0, stuck + retro_tasks are ALREADY both due!
	// Let's pause before releasing m1 so we can advance clock past 10m and have ALL THREE (stuck + retro_tasks + interval) arrive together!
	if _, err := r.eng.Pause(ctx, person, PauseInput{IterationInput: IterationInput{Iteration: it.ID}}); err != nil {
		t.Fatal(err)
	}
	close(holdStart)
	waitFor(t, func() bool {
		var rs []store.Run
		_ = r.st.Tx(ctx, func(tx *store.Tx) error {
			rs, _ = tx.RoleRuns(ctx, it.ID, store.RoleManager)
			return nil
		})
		return len(rs) == 1 && rs[0].State == store.RunCollected
	})
	// Advance clock by 15 minutes while paused: state must stay paused and no manager run may start.
	clk.Advance(15 * time.Minute)
	r.eng.Wake(it.ID)
	time.Sleep(100 * time.Millisecond)
	curPaused, _ := r.st.Iteration(ctx, it.ID)
	if curPaused.State != store.StatePaused {
		t.Fatalf("paused state was lifted: %s", curPaused.State)
	}
	_ = r.st.Tx(ctx, func(tx *store.Tx) error {
		runs, _ = tx.RoleRuns(ctx, it.ID, store.RoleManager)
		return nil
	})
	if len(runs) != 1 {
		t.Fatalf("manager woke while paused: %d runs", len(runs))
	}

	// Resume: now stuck + retro_tasks + interval are all due simultaneously -> MUST coalesce into ONE run m2!
	if _, err := r.eng.Resume(ctx, person, IterationInput{Iteration: it.ID}); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		var rs []store.Run
		_ = r.st.Tx(ctx, func(tx *store.Tx) error {
			rs, _ = tx.RoleRuns(ctx, it.ID, store.RoleManager)
			return nil
		})
		return len(rs) == 2 && rs[1].State == store.RunCollected
	})
	time.Sleep(150 * time.Millisecond)
	_ = r.st.Tx(ctx, func(tx *store.Tx) error {
		runs, _ = tx.RoleRuns(ctx, it.ID, store.RoleManager)
		return nil
	})
	if len(runs) != 2 {
		t.Fatalf("simultaneous reasons should coalesce into 1 wake (2 runs total), got %d: %+v", len(runs), runs)
	}
	m2 := runs[1]
	for _, want := range []string{WakeStuck, WakeRetroTasks, WakeInterval} {
		if !slices.Contains(m2.Input.WakeReasons, want) {
			t.Fatalf("m2 reasons %v missing %q", m2.Input.WakeReasons, want)
		}
	}
	mgrMu.Lock()
	m2Prompt := mgrPrompts[1]
	mgrMu.Unlock()
	for _, want := range []string{
		"Keep Go plugin minimal",
		"All tasks verified",
		"No extra tools",
		"Small focused commits",
		"still missing edge test",
		"Recent outcomes",
		"will not automatically change user direction or add tasks",
	} {
		if !strings.Contains(m2Prompt, want) {
			t.Fatalf("m2 prompt missing %q:\n%s", want, m2Prompt)
		}
	}
	for _, forbidden := range []string{"memory_list", "memory_put", "Iteration memory", "requirements"} {
		if strings.Contains(strings.ToLower(m2Prompt), strings.ToLower(forbidden)) {
			t.Fatalf("m2 prompt should not mention %q:\n%s", forbidden, m2Prompt)
		}
	}

	// Verify retrospective prose suggestion did NOT mutate direction or add tasks, and was saved in history.
	afterIt, _ := r.st.Iteration(ctx, it.ID)
	if afterIt.Config.Direction != "Keep Go plugin minimal" {
		t.Fatalf("direction unexpectedly changed to %q", afterIt.Config.Direction)
	}
	tasksAfter, _ := r.st.Tasks(ctx, it.ID)
	if len(tasksAfter) != 3 {
		t.Fatalf("expected 3 tasks unchanged, got %d", len(tasksAfter))
	}
	entries, err := r.st.HistoryBefore(ctx, it.ID, 0, 50)
	if err != nil {
		t.Fatal(err)
	}
	foundCompleted := false
	for _, h := range entries {
		if h.Kind == "manager_completed" {
			var d map[string]any
			_ = json.Unmarshal(h.Detail, &d)
			if d["run"] == m2.ID {
				foundCompleted = true
				if d["retrospective"] != true {
					t.Fatalf("expected retrospective=true on %v", d)
				}
				if !strings.Contains(d["summary"].(string), "rewrite in Rust") {
					t.Fatalf("expected manager summary recorded, got %v", d["summary"])
				}
			}
		}
	}
	if !foundCompleted {
		t.Fatalf("missing manager_completed history entry for %s", m2.ID)
	}

	// Restart after m2 completed: must not duplicate m2 or lose state.
	r.restart()
	time.Sleep(150 * time.Millisecond)
	_ = r.st.Tx(ctx, func(tx *store.Tx) error {
		runs, _ = tx.RoleRuns(ctx, it.ID, store.RoleManager)
		return nil
	})
	if len(runs) != 2 {
		t.Fatalf("restart triggered duplicate manager run: %d", len(runs))
	}
}

func TestManagerRetroOffNormalTasks(t *testing.T) {
	r := newRig(t)
	clk := newFakeClock(time.Date(2026, 12, 31, 12, 0, 0, 0, time.UTC))
	r.now = clk.Now
	r.restart()

	ctx := context.Background()
	var w wakes
	r.manage(func(_, wake, _ string) {
		w.add(wake)
		clk.Advance(60 * time.Minute)
	})
	p := r.plan("retro-off", "first", "second", "third")
	p.Tasks[1].Needs = []string{"t1"}
	p.Config.Manager = &store.Manager{
		Candidate:        store.Candidate{Agent: "boss", Host: "local"},
		Instructions:     "No periodic retro.",
		WakeEveryMinutes: 0,
		ReviewEveryTasks: 0,
	}
	it, err := r.eng.Begin(ctx, p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)
	if got := w.list(); strings.Join(got, ",") != "start,done" {
		t.Fatalf("expected only start,done with retro disabled on normal tasks, got %v", got)
	}
}

func TestSessionBoundToolsByRole(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	r.gw.agent = func(topic, cwd, text string) (string, error) {
		switch {
		case strings.Contains(r.gw.topic(topic).key, ":manager:"):
			return "ok", nil
		case isReview(prompt{text: text}):
			r.toolVerdict(topic, "pass", "verified")
			return "ok", nil
		default:
			return committer(topic, cwd, text)
		}
	}

	p := r.plan("tools-by-role", "task one")
	p.Config.Verification = "all"
	p.Config.Acceptance = "auto"
	p.Config.Reviewers = []store.Candidate{{Agent: "checker", Host: "local"}}
	p.Config.Manager = &store.Manager{
		Candidate:    store.Candidate{Agent: "boss", Host: "local"},
		Instructions: "Oversee iteration.",
	}
	it, err := r.eng.Begin(ctx, p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)

	wantManager := "view,add_tasks,edit_task,verify,accept,reject"
	wantReview := "view,verify"

	updated, err := r.st.Iteration(ctx, it.ID)
	if err != nil {
		t.Fatal(err)
	}
	if updated.MainTopicID == "" {
		t.Fatal("expected persistent main topic to be created")
	}
	if got := strings.Join(r.gw.topic(updated.MainTopicID).tools, ","); got != wantManager {
		t.Fatalf("persistent main topic tools = %q, want %q", got, wantManager)
	}

	var sawManager, sawReview, sawWork bool
	for _, pr := range r.gw.sent() {
		tp := r.gw.topic(pr.topic)
		switch {
		case tp.id == updated.MainTopicID:
			if got := strings.Join(tp.tools, ","); got != wantManager {
				t.Fatalf("persistent main topic tools = %q, want %q", got, wantManager)
			}
		case strings.Contains(tp.key, ":manager:"):
			sawManager = true
			if got := strings.Join(tp.tools, ","); got != wantManager {
				t.Fatalf("temporary manager session tools = %q, want %q", got, wantManager)
			}
		case isReview(pr):
			sawReview = true
			if got := strings.Join(tp.tools, ","); got != wantReview {
				t.Fatalf("review session tools = %q, want %q", got, wantReview)
			}
		case isWork(pr):
			sawWork = true
			if len(tp.tools) != 0 {
				t.Fatalf("executor session should have no tools, got %v", tp.tools)
			}
		}
	}
	if !sawManager || !sawReview || !sawWork {
		t.Fatalf("expected all 3 session roles, saw manager=%v review=%v work=%v", sawManager, sawReview, sawWork)
	}
}

func TestManagerBriefDoesNotMentionUnboundTools(t *testing.T) {
	for _, stop := range []string{StopList, StopGoal, StopExplore} {
		for _, wake := range []string{WakeStart, WakeDone, WakeFacts, WakeStuck} {
			it := store.Iteration{
				ID:       "i1",
				Revision: 2,
				Config: store.Config{
					Title:        "demo",
					Stop:         stop,
					Direction:    "ship feature",
					GoalCriteria: "tests pass",
					Manager:      &store.Manager{Instructions: "manage"},
				},
			}
			run := store.Run{ID: "i1.m1", Role: store.RoleManager, Input: store.RunInput{Wake: wake, WakeReasons: []string{wake}}}
			brief := ManagerBrief(it, run, ManagerContext{})
			for _, forbidden := range []string{
				"complete tool",
				"move_task",
				"cancel_task",
				"set_verification",
				"retry_landing",
				"create_iteration",
				"(view, add_tasks, edit_task, complete, retry",
				"(view, add_tasks, edit_task, retry",
				"plugin-call iteration manage",
			} {
				if strings.Contains(brief, forbidden) {
					t.Errorf("ManagerBrief(%s, %s) mentions forbidden text %q:\n%s", stop, wake, forbidden, brief)
				}
			}
			if stop == StopGoal && (wake == WakeDone || wake == WakeFacts) {
				if !strings.Contains(brief, "iterations complete i1 --basis") {
					t.Errorf("ManagerBrief(goal, %s) should guide manager to iterations complete:\n%s", wake, brief)
				}
			}
		}
	}
}

func TestLegacyPreUpgradeRunAndMainTopicContinueWithoutError(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	legacyTools := []string{
		"view", "add_tasks", "edit_task", "move_task", "cancel_task", "verify", "accept", "reject",
		"approve", "set_verification", "retry", "retry_landing", "pause", "resume", "complete",
		"terminate", "create_iteration", "settings",
	}
	r.gw.agent = func(topic, cwd, text string) (string, error) {
		switch {
		case strings.Contains(r.gw.topic(topic).key, ":manager:"):
			return "ok", nil
		case isReview(prompt{text: text}):
			r.toolVerdict(topic, "pass", "legacy review ok")
			return "ok", nil
		default:
			return committer(topic, cwd, text)
		}
	}

	r.gw.allowedTools = map[string]bool{
		"view": true, "add_tasks": true, "edit_task": true,
		"verify": true, "accept": true, "reject": true,
	}

	it := r.begin(func(c *store.Config) {
		c.Verification = "all"
		c.Acceptance = "auto"
		c.Reviewers = []store.Candidate{{Agent: "checker", Host: "local"}}
		c.Manager = &store.Manager{Candidate: store.Candidate{Agent: "boss", Host: "local"}, Instructions: "manage"}
	}, titled("task one")...)
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)

	legacyRun := store.Run{
		ID:        it.ID + ".t1.r99",
		IID:       it.ID,
		Task:      "t1",
		Role:      store.RoleReview,
		Agent:     "checker",
		TopicKey:  fmt.Sprintf("iter:%s:t1:review:99", it.ID),
		State:     store.RunOpening,
		StartedAt: time.Now().UnixMilli(),
		Input: store.RunInput{
			Purpose:   store.RoleReview,
			Candidate: store.Candidate{Agent: "checker", Host: "local"},
			Host:      "local",
			OutputRev: 1,
			Tools:     legacyTools,
			GrantID:   it.GrantID,
		},
	}
	if err := r.st.Tx(ctx, func(tx *store.Tx) error {
		return tx.InsertRun(ctx, legacyRun)
	}); err != nil {
		t.Fatal(err)
	}
	if err := r.eng.open(ctx, it, legacyRun); err != nil {
		t.Fatalf("opening legacy pre-upgrade review run failed: %v", err)
	}
	opened, err := r.st.Run(ctx, legacyRun.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(r.gw.topic(opened.TopicID).tools, ","); got != "view,verify" {
		t.Fatalf("opened legacy review run tools = %q, want view,verify", got)
	}
}

func TestMainTopicTitleUsesIterationNameAndUpgradesWithoutConflict(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()

	var ensureCalls []sdk.EnsureTopicParams
	var mu sync.Mutex
	r.gw.ensureHook = func(p sdk.EnsureTopicParams) error {
		mu.Lock()
		defer mu.Unlock()
		ensureCalls = append(ensureCalls, p)
		return nil
	}
	r.gw.agent = func(topic, cwd, text string) (string, error) {
		if strings.Contains(r.gw.topic(topic).key, ":manager:") {
			return "ok", nil
		}
		return committer(topic, cwd, text)
	}

	it := r.begin(func(c *store.Config) {
		c.Title = "Gateway Fixes"
		c.Manager = &store.Manager{Candidate: store.Candidate{Agent: "boss", Host: "local"}, Instructions: "manage"}
	}, titled("task one")...)
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)

	cur, err := r.st.Iteration(ctx, it.ID)
	if err != nil {
		t.Fatal(err)
	}
	if cur.MainTopicID == "" {
		t.Fatal("expected MainTopicID")
	}
	if got := r.gw.topic(cur.MainTopicID).title; got != "Gateway Fixes" {
		t.Fatalf("main topic title = %q, want %q", got, "Gateway Fixes")
	}

	// Simulate an existing pre-upgrade iteration whose legacy operationId "main:<id>:r<rev>"
	// is already recorded in the gateway ledger with the old "· main chat" title.
	// Calling ensureMainTopic on the same revision must NOT reuse that old operationId.
	legacyOpID := fmt.Sprintf("main:%s:r%d", cur.ID, cur.Revision)
	r.gw.ensureHook = func(p sdk.EnsureTopicParams) error {
		mu.Lock()
		defer mu.Unlock()
		ensureCalls = append(ensureCalls, p)
		if p.OperationID == legacyOpID {
			return sdk.NewRPCError(sdk.ErrCodeInvalidParams, "operation conflict", mustJSON(map[string]any{"reason": "operation_conflict"}))
		}
		return nil
	}
	r.gw.mu.Lock()
	r.gw.topics[cur.MainTopicID].title = "Gateway Fixes · main chat"
	r.gw.mu.Unlock()
	r.eng.Recheck()
	waitFor(t, func() bool {
		return r.gw.topic(cur.MainTopicID).title == "Gateway Fixes"
	})

	// Changing the iteration title in settings syncs the main topic title immediately.
	if _, err := r.eng.Reconfigure(ctx, Actor{Kind: ActorHuman, ID: "owner"}, cur.ID, Approval{}, func(it store.Iteration) (store.Config, []*store.Msg) {
		c := it.Config
		c.Title = "Gateway Polish"
		return c, nil
	}); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		return r.gw.topic(cur.MainTopicID).title == "Gateway Polish"
	})
}
