package reconcile_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/acceptance"
	"github.com/noir017/fleetherd/plugins/iteration/internal/dag"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/reconcile"
	"github.com/noir017/fleetherd/plugins/iteration/internal/rework"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
)

// deafNode is a plugin in which every callback is lost: whatever moves, moves because SettleTask found it.
type deafNode struct {
	t      *testing.T
	st     *store.Store
	gw     *chaosGateway
	exec   *execution.Manager
	verify *verification.Manager
	accept *acceptance.Manager
	sched  *scheduler.Manager
	coord  *reconcile.Coordinator

	asked []reconcile.FailedWork
	keep  bool // what recovery answers
}

func newDeafNode(t *testing.T, lanes int, tasks ...string) *deafNode {
	t.Helper()
	ctx := context.Background()
	at := time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC)
	now := func() time.Time { at = at.Add(time.Millisecond); return at }
	st, err := store.Open(ctx, t.TempDir(), store.Options{Now: now})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	n := &deafNode{t: t, st: st, gw: newChaosGateway()}
	n.exec = execution.NewManager(execution.Dependencies{Store: st, Topics: n.gw})
	n.verify = verification.NewManager(verification.Dependencies{Store: st, Topics: n.gw})
	n.accept = acceptance.NewManager(acceptance.Dependencies{Store: st, Verification: n.verify})
	n.sched = scheduler.NewManager(scheduler.Dependencies{Store: st, Starter: n.exec, KeepFailedClaims: true})
	n.coord = reconcile.NewCoordinator(reconcile.Dependencies{
		Store: st, Execution: n.exec, Verification: n.verify, Acceptance: n.accept, Scheduler: n.sched,
		Rework: rework.NewManager(rework.Dependencies{Store: st, Topics: n.gw, Starter: scheduler.SlotStarter{M: n.sched}, Verifier: n.verify, Now: now}),
		AskRecovery: func(_ context.Context, f reconcile.FailedWork) (bool, error) {
			n.asked = append(n.asked, f)
			return n.keep, nil
		},
		Now: now,
	})
	if _, err := st.CreateIteration(ctx, domain.Iteration{ID: "it", Title: "it", Status: domain.IterationRunning, VerificationMode: domain.VerifyAll, MaxConcurrency: lanes}, "ev", "human"); err != nil {
		t.Fatal(err)
	}
	if err := st.SaveRoleCandidates(ctx, "it", []domain.RoleCandidate{{Role: domain.RoleWorker, AgentID: "w"}, {Role: domain.RoleReviewer, AgentID: "r"}}); err != nil {
		t.Fatal(err)
	}
	if _, err := n.sched.SaveDispatchConfig(ctx, store.DispatchConfig{IterationID: "it", Cwd: "/tmp/w", GrantID: "g", ScopeID: "it", ApprovedAgents: []string{"w", "r"}}); err != nil {
		t.Fatal(err)
	}
	if _, err := n.accept.SetPolicy(ctx, store.AcceptancePolicy{IterationID: "it", Mode: store.AcceptanceAuto}, "human", ""); err != nil {
		t.Fatal(err)
	}
	for i, id := range tasks {
		if _, _, err := st.CreateTask(ctx, domain.Task{IterationID: "it", ID: id, Title: id, Kind: domain.TaskKindComplete, Source: domain.SourceManual, Status: domain.TaskQueued, Priority: 10 - i}, "ev-"+id, "human"); err != nil {
			t.Fatal(err)
		}
	}
	return n
}

func (n *deafNode) wake() {
	n.t.Helper()
	if _, err := n.sched.Wake(context.Background(), scheduler.WakeRequest{IterationID: "it"}); err != nil {
		n.t.Fatal(err)
	}
}

func (n *deafNode) settle(task string) bool {
	n.t.Helper()
	moved, err := n.coord.SettleTask(context.Background(), "it", task)
	if err != nil {
		n.t.Fatalf("settle %s: %v", task, err)
	}
	return moved
}

func (n *deafNode) handIn(task string) {
	n.t.Helper()
	ctx := context.Background()
	no, err := n.st.GetLatestAttemptNo(ctx, "it", task)
	if err != nil {
		n.t.Fatal(err)
	}
	sess, err := n.st.GetAttemptSession(ctx, "it", task, no)
	if err != nil {
		n.t.Fatal(err)
	}
	if _, err := n.exec.HandleSubmitResult(ctx, json.RawMessage(fmt.Sprintf(`{"summary":"done","receiptId":"%s-%d"}`, task, no)),
		gatewayplugin.SessionActionContext{Conversation: sess.TopicID, Agent: "w"}); err != nil {
		n.t.Fatalf("hand in %s: %v", task, err)
	}
}

func (n *deafNode) verdict(task, params string) {
	n.t.Helper()
	ctx := context.Background()
	run, err := n.st.GetLatestVerificationRun(ctx, "it", task)
	if err != nil {
		n.t.Fatal(err)
	}
	if _, err := n.verify.HandleSubmitVerdict(ctx, json.RawMessage(params), gatewayplugin.SessionActionContext{Conversation: run.TopicID, Agent: "r"}); err != nil {
		n.t.Fatalf("verdict on %s: %v", task, err)
	}
}

const passes = `{"verdict":"pass","summary":"ok","evidence":[{"kind":"command","command":"go test","exitCode":0,"summary":"ok"}]}`

func (n *deafNode) want(task string, status domain.TaskStatus) domain.Task {
	n.t.Helper()
	got, err := n.st.GetTask(context.Background(), "it", task)
	if err != nil || got.Status != status {
		n.t.Fatalf("%s is %s (%s), want %s; %v", task, got.Status, got.WaitReason, status, err)
	}
	return got
}

func (n *deafNode) slots() int {
	n.t.Helper()
	claims, err := n.st.ListActiveDispatchClaims(context.Background(), "it")
	if err != nil {
		n.t.Fatal(err)
	}
	return len(claims)
}

func TestSettleFindsWhatNobodyWasTold(t *testing.T) {
	n := newDeafNode(t, 1, "T1")
	n.wake()
	if n.settle("T1") {
		t.Fatal("something moved while its agent is still at work")
	}
	n.handIn("T1")
	n.want("T1", domain.TaskRunning) // the tool call wrote the receipt down and did nothing else
	n.settle("T1")
	n.want("T1", domain.TaskVerifying)
	if n.slots() != 0 {
		t.Fatal("the slot was not given back")
	}
	n.verdict("T1", passes)
	n.settle("T1")
	n.want("T1", domain.TaskAccepted)
	opened := n.gw.openCalls
	for i := 0; i < 3; i++ {
		if n.settle("T1") {
			t.Fatal("moved again")
		}
	}
	if opened != 2 || n.gw.openCalls != 2 {
		t.Fatalf("sessions opened = %d then %d, want 2: one worker, one reviewer", opened, n.gw.openCalls)
	}
}

func TestSettleLeavesAPausedIterationAloneAndCatchesUpAfterwards(t *testing.T) {
	ctx := context.Background()
	n := newDeafNode(t, 1, "T1")
	n.wake()
	setStatus := func(s domain.IterationStatus) {
		it, err := n.st.GetIteration(ctx, "it")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := n.st.UpdateIterationStatus(ctx, "it", it.Version, s, "", "human"); err != nil {
			t.Fatal(err)
		}
	}
	setStatus(domain.IterationPausedScheduling)
	n.handIn("T1")
	n.settle("T1")
	n.want("T1", domain.TaskVerifying)
	if n.settle("T1") || n.gw.openCalls != 1 || n.slots() != 0 {
		t.Fatalf("paused: the end of T1 is put down and nothing begins; sessions = %d, slots = %d", n.gw.openCalls, n.slots())
	}
	setStatus(domain.IterationRunning)
	n.settle("T1")
	n.want("T1", domain.TaskVerifying)
	if n.gw.openCalls != 2 {
		t.Fatalf("sessions = %d, want a reviewer after the resume", n.gw.openCalls)
	}
}

// As many reviewers at once as workers, and a rework waits for a slot without being counted meanwhile.
func TestSettleKeepsReviewersAndReworksWithinTheLimit(t *testing.T) {
	ctx := context.Background()
	n := newDeafNode(t, 1, "T1", "T2")
	n.wake()
	n.handIn("T1")
	n.settle("T1")
	n.wake()
	n.handIn("T2")
	n.settle("T2")
	n.want("T2", domain.TaskVerifying)
	if runs, _ := n.st.ListVerificationRuns(ctx, "it", "T2"); len(runs) != 0 {
		t.Fatal("a second reviewer was opened beside the first")
	}
	// T1 is turned down while somebody else works in the only slot.
	n.verdict("T1", `{"verdict":"reject","summary":"no"}`)
	if _, err := n.sched.StartInSlot(ctx, execution.StartAttemptRequest{IterationID: "it", TaskID: "T2", AgentID: "w", OperationID: "other"}); err != nil {
		t.Fatal(err)
	}
	if n.settle("T1") {
		t.Fatal("reworked without a slot")
	}
	st, err := n.st.GetTaskReworkState(ctx, "it", "T1")
	if err != nil || st.ReworkCount != 0 {
		t.Fatalf("counted %d reworks that did not start, %v", st.ReworkCount, err)
	}
	if ok, err := n.coord.Settled(ctx, "it", "T1"); err != nil || ok {
		t.Fatalf("settled = %v, %v; the rework is still to come", ok, err)
	}
	n.handIn("T2")
	n.settle("T2")
	n.settle("T1")
	n.want("T1", domain.TaskRunning)
	if st, _ := n.st.GetTaskReworkState(ctx, "it", "T1"); st.ReworkCount != 1 || n.slots() != 1 {
		t.Fatalf("reworks = %d, slots = %d, want 1 and 1", st.ReworkCount, n.slots())
	}
}

type landHook struct {
	calls int
	do    func(ctx context.Context) (acceptance.PreAcceptResult, error)
}

func (h *landHook) Name() string { return "land" }
func (h *landHook) BeforeAccept(ctx context.Context, _ acceptance.PreAcceptRequest) (acceptance.PreAcceptResult, error) {
	h.calls++
	return h.do(ctx)
}

// A landing cut off with the connection is no failed landing: nothing is on record, and the next look goes on.
func TestSettleTakesUpALandingThatWasCutOff(t *testing.T) {
	n := newDeafNode(t, 1, "T1")
	ctx, hangUp := context.WithCancel(context.Background())
	hook := &landHook{do: func(ctx context.Context) (acceptance.PreAcceptResult, error) {
		hangUp()
		return acceptance.PreAcceptResult{}, ctx.Err()
	}}
	n.accept.RegisterPreAcceptHook(hook)
	n.wake()
	n.handIn("T1")
	n.settle("T1")
	n.verdict("T1", passes)
	if _, err := n.coord.SettleTask(ctx, "it", "T1"); !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v", err)
	}
	n.want("T1", domain.TaskPendingAccept)
	if recs, _ := n.st.ListAcceptanceRecords(context.Background(), "it", "T1", ""); len(recs) != 0 {
		t.Fatalf("on record: %+v", recs[0])
	}
	hook.do = func(context.Context) (acceptance.PreAcceptResult, error) {
		return acceptance.PreAcceptResult{Allowed: true}, nil
	}
	n.settle("T1")
	n.want("T1", domain.TaskAccepted)
	if hook.calls != 2 {
		t.Fatalf("landed %d times, want the cut-off one and one more", hook.calls)
	}
}

// The person clicks once, also when the plugin is gone before the landing is over.
func TestSettleGoesOnWithAPersonsAccept(t *testing.T) {
	bg := context.Background()
	n := newDeafNode(t, 1, "T1")
	if _, err := n.accept.SetPolicy(bg, store.AcceptancePolicy{IterationID: "it", Mode: store.AcceptanceAllConfirm}, "human", ""); err != nil {
		t.Fatal(err)
	}
	ctx, hangUp := context.WithCancel(bg)
	hook := &landHook{do: func(ctx context.Context) (acceptance.PreAcceptResult, error) {
		hangUp()
		return acceptance.PreAcceptResult{}, ctx.Err()
	}}
	n.accept.RegisterPreAcceptHook(hook)
	n.wake()
	n.handIn("T1")
	n.settle("T1")
	n.verdict("T1", passes)
	n.settle("T1")
	if hook.calls != 0 || n.settle("T1") {
		t.Fatal("landed without the person")
	}
	if _, err := n.accept.HumanAccept(ctx, acceptance.HumanAcceptRequest{IterationID: "it", TaskID: "T1", Actor: "human:me"}); err == nil {
		t.Fatal("the landing was cut off, yet no error")
	}
	hook.do = func(context.Context) (acceptance.PreAcceptResult, error) {
		return acceptance.PreAcceptResult{Allowed: true}, nil
	}
	n.settle("T1")
	n.want("T1", domain.TaskAccepted)
	rec, err := n.st.GetLatestAcceptanceRecord(bg, "it", "T1")
	if err != nil || rec.DecidedBy != "human:me" {
		t.Fatalf("decided by %q, %v", rec.DecidedBy, err)
	}
	if _, open, _ := n.st.GetHumanAccept(bg, "it", "T1"); open {
		t.Fatal("the click is still waiting for an answer")
	}
}

// Recovery is asked while the slot is still held, and keeps it when somebody takes over.
func TestSettleAsksRecoveryBeforeTheSlotIsGivenBack(t *testing.T) {
	for _, keep := range []bool{true, false} {
		n := newDeafNode(t, 1, "T1", "T2")
		n.keep = keep
		n.wake()
		sess, err := n.st.GetAttemptSession(context.Background(), "it", "T1", 1)
		if err != nil {
			t.Fatal(err)
		}
		over := gatewayplugin.TopicTurnRecord{TopicID: sess.TopicID, TurnID: "turn-1", Status: gatewayplugin.TopicTurnStatusFailed, FailureReason: "limit", Error: "out of quota"}
		n.gw.ended(over)
		turn, _ := json.Marshal(over)
		if err := n.exec.HandleTopicEvent(context.Background(), gatewayplugin.PluginEvent{Source: gatewayplugin.EventSourceGatewayTopics, Type: gatewayplugin.EventTopicTurnEnded, Object: sess.TopicID, Data: turn}); err != nil {
			t.Fatal(err)
		}
		n.settle("T1")
		if len(n.asked) == 0 {
			t.Fatal("recovery was not asked")
		}
		if f := n.asked[0]; f.Stage != reconcile.StageWork || f.No != 1 || f.TurnFailureReason != "limit" || f.ErrorMessage != "out of quota" {
			t.Fatalf("asked about %+v", f)
		}
		if want := map[bool]int{true: 1, false: 0}[keep]; n.slots() != want {
			t.Fatalf("keep = %v: %d slots taken, want %d", keep, n.slots(), want)
		}
	}
}

// A person has an accepted task done over: it is, and what waits for it goes on once it is in again.
func TestSettleDoesAReopenedTaskOver(t *testing.T) {
	ctx := context.Background()
	n := newDeafNode(t, 1, "T1", "T2")
	if _, err := dag.ApplyUpdate(ctx, n.st, "it", dag.GraphUpdate{Add: []dag.EdgeInput{{TaskID: "T2", DependsOnTaskID: "T1"}}}, "", "human"); err != nil {
		t.Fatal(err)
	}
	through := func() {
		n.handIn("T1")
		n.settle("T1")
		n.verdict("T1", passes)
		n.settle("T1")
		n.want("T1", domain.TaskAccepted)
	}
	n.wake()
	through()
	t1 := n.want("T1", domain.TaskAccepted)
	if _, err := dag.ReopenTask(ctx, n.st, "it", "T1", t1.Version, "the numbers are off", "", "human"); err != nil {
		t.Fatal(err)
	}
	n.settle("T1")
	n.want("T1", domain.TaskRunning)
	through()
	n.wake()
	n.want("T2", domain.TaskRunning)
}

// Without verification a rework after a failed check, or after the person sent it back, hands in what is accepted: the
// waiver of the attempt before was taken back with that attempt, and must not stand in the way of this one.
func TestSettleAcceptsAReworkThatNeedsNoVerification(t *testing.T) {
	ctx := context.Background()
	for _, by := range []string{"check", "person"} {
		t.Run(by, func(t *testing.T) {
			n := newDeafNode(t, 1, "T1")
			if _, err := n.verify.SetPolicy(ctx, store.VerificationPolicy{IterationID: "it", Mode: domain.VerifyNone}, "human", ""); err != nil {
				t.Fatal(err)
			}
			if by == "person" {
				if _, err := n.accept.SetPolicy(ctx, store.AcceptancePolicy{IterationID: "it", Mode: store.AcceptanceAllConfirm}, "human", ""); err != nil {
					t.Fatal(err)
				}
			}
			fail := by == "check"
			hook := &landHook{do: func(context.Context) (acceptance.PreAcceptResult, error) {
				if fail {
					return acceptance.PreAcceptResult{NeedsRework: true, Detail: "the check failed"}, nil
				}
				return acceptance.PreAcceptResult{Allowed: true}, nil
			}}
			n.accept.RegisterPreAcceptHook(hook)
			n.wake()
			n.handIn("T1")
			n.settle("T1")
			if by == "person" {
				n.want("T1", domain.TaskPendingAccept)
				if _, err := n.accept.HumanReject(ctx, acceptance.HumanRejectRequest{IterationID: "it", TaskID: "T1", Actor: "human:me", Reason: "a line is missing"}); err != nil {
					t.Fatal(err)
				}
				n.settle("T1")
			}
			if got := n.want("T1", domain.TaskRunning); got.CurrentAttempt != 2 {
				t.Fatalf("attempt %d, want the rework", got.CurrentAttempt)
			}
			fail = false
			n.handIn("T1")
			n.settle("T1")
			if by == "person" {
				n.want("T1", domain.TaskPendingAccept)
				rec, err := n.st.GetLatestAcceptanceRecord(ctx, "it", "T1")
				if err != nil || rec.Status != store.AcceptanceStatusPendingHuman || rec.AttemptNo != 2 {
					t.Fatalf("record %s of attempt %d, want the rework put to the person; %v", rec.Status, rec.AttemptNo, err)
				}
				return
			}
			n.want("T1", domain.TaskAccepted)
		})
	}
}
