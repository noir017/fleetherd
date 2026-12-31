package engine

import (
	"context"
	"errors"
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
	if got := len(r.gw.topic(mainTopicID).turns); got != 1 {
		t.Fatalf("main topic has %d turns, want 1 (user message only, no background wakes or duplicates)", got)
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
