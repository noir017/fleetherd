package recovery

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// world plays a job that goes wrong the same way every time, and writes down what is done about it.
type world struct {
	t       *testing.T
	st      *store.Store
	mgr     *Manager
	now     time.Time
	no      int // of the last try
	steps   []string
	agent   string
	allowed bool
	stage   store.RecoveryStage
	refuse  error // what Dispatch answers instead of starting
	opIDs   []string
}

func newWorld(t *testing.T, stage store.RecoveryStage, workers, reviewers string) *world {
	t.Helper()
	ctx := context.Background()
	st, _ := openTestStore(t)
	seedIterationAndTasks(t, st, "it", "T1")
	var cands []domain.RoleCandidate
	for i, a := range strings.Fields(workers) {
		cands = append(cands, domain.RoleCandidate{Role: domain.RoleWorker, Ordinal: i, AgentID: a})
	}
	for i, a := range strings.Fields(reviewers) {
		cands = append(cands, domain.RoleCandidate{Role: domain.RoleReviewer, Ordinal: i, AgentID: a})
	}
	if err := st.SaveRoleCandidates(ctx, "it", cands); err != nil {
		t.Fatal(err)
	}
	w := &world{t: t, st: st, now: time.Date(2026, 12, 29, 1, 0, 0, 0, time.UTC), allowed: true, stage: stage, no: 1}
	w.agent = strings.Fields(workers)[0]
	if stage == store.RecoveryStageReview {
		w.agent = strings.Fields(reviewers)[0]
	}
	w.setTask(map[store.RecoveryStage]domain.TaskStatus{
		store.RecoveryStageWork: domain.TaskRunning, store.RecoveryStageReview: domain.TaskVerifying, store.RecoveryStageLand: domain.TaskPendingAccept,
	}[stage], "")
	w.restart()
	return w
}

// restart is a new process on the same database.
func (w *world) restart() {
	w.mgr = NewManager(Dependencies{
		Store: w.st, Dispatcher: w, Escalator: w, Now: func() time.Time { return w.now },
		Authorized: func(context.Context, string) bool { return w.allowed },
	})
}

func (w *world) setTask(status domain.TaskStatus, reason string) {
	w.t.Helper()
	task, err := w.st.GetTask(context.Background(), "it", "T1")
	if err == nil {
		_, err = w.st.UpdateTaskStatus(context.Background(), "it", "T1", task.Version, status, reason, "", "test")
	}
	if err != nil {
		w.t.Fatal(err)
	}
}

func (w *world) task() domain.Task {
	task, err := w.st.GetTask(context.Background(), "it", "T1")
	if err != nil {
		w.t.Fatal(err)
	}
	return task
}

func (w *world) Dispatch(_ context.Context, req DispatchRequest) (DispatchResult, error) {
	w.opIDs = append(w.opIDs, req.OperationID)
	if w.refuse != nil {
		return DispatchResult{}, w.refuse
	}
	if req.Stage != w.stage {
		w.t.Errorf("a failed %s starts %s", w.stage, req.Stage)
	}
	w.no++
	w.agent = req.Candidate.AgentID
	w.steps = append(w.steps, strings.TrimSpace("again "+w.agent))
	switch req.Stage {
	case store.RecoveryStageWork:
		w.setTask(domain.TaskRunning, "")
	case store.RecoveryStageReview:
		w.setTask(domain.TaskVerifying, "")
	}
	w.tick() // a sweep comes by while it is being started
	return DispatchResult{AttemptNo: w.no}, nil
}

func (w *world) Escalate(_ context.Context, e Escalation) (EscalationResult, error) {
	w.steps = append(w.steps, fmt.Sprintf("%s(%s)", e.To, e.Code))
	if e.Reason == "" {
		w.t.Error("handed on without a word about why")
	}
	w.setTask(domain.TaskBlocked, e.Code)
	return EscalationResult{}, nil
}

func (w *world) fail(sig FailureSignal) *HandleFailureResult {
	w.t.Helper()
	res, err := w.mgr.HandleFailure(context.Background(), HandleFailureRequest{
		IterationID: "it", TaskID: "T1", AttemptNo: w.no, AgentID: w.agent, Stage: w.stage, Role: roleOf(w.stage), Signal: sig,
	})
	if err != nil {
		w.t.Fatal(err)
	}
	return res
}

func (w *world) tick() *RecoveryTickResult {
	w.t.Helper()
	res, err := w.mgr.TickRecovery(context.Background(), "it", nil)
	if err != nil {
		w.t.Fatal(err)
	}
	return res
}

// play fails every try with sig until somebody else has the job or it waits for an agent.
func (w *world) play(sig FailureSignal) string {
	w.t.Helper()
	for i := 0; i < 40; i++ {
		had := len(w.steps)
		res := w.fail(sig)
		if res.Action == "waiting_all_candidates_unavailable" {
			w.steps = append(w.steps, "wait "+time.UnixMilli(res.NextCheckAt).Sub(w.now).String())
			return strings.Join(w.steps, ", ")
		}
		switch res.Recovery.State {
		case store.RecoveryStateBackoffWaiting:
			if w.now.UnixMilli() < res.NextRetryAt {
				w.steps = append(w.steps, "rest "+time.UnixMilli(res.NextRetryAt).Sub(w.now).String())
				w.now = time.UnixMilli(res.NextRetryAt).UTC()
				w.tick()
			}
		case store.RecoveryStateWaitingAuthorization:
			w.steps = append(w.steps, "wait for permission")
			return strings.Join(w.steps, ", ")
		}
		if len(w.steps) == had {
			w.t.Fatalf("nothing was done after: %s; %+v", strings.Join(w.steps, ", "), res)
		}
		if w.task().Status == domain.TaskBlocked {
			return strings.Join(w.steps, ", ")
		}
	}
	w.t.Fatalf("no end to it: %s", strings.Join(w.steps, ", "))
	return ""
}

// What every kind of failure leads to when it keeps happening. No row ends in `failed`, and none ends without either a
// time to go on at, a permission to wait for, or a person who is told why.
func TestWhereEveryFailureLeads(t *testing.T) {
	const retries = "rest 30s, again a, rest 1m0s, again a, rest 2m0s, again a"
	const retriesB = "rest 30s, again b, rest 1m0s, again b, rest 2m0s, again b"
	said := func(s string) FailureSignal { return FailureSignal{ErrorMessage: s} }
	for _, tc := range []struct {
		name string
		sig  FailureSignal
		work string // worked on by a, then b; then it waits for an hour, or until the time an agent named
	}{
		{"529", said(`API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}`), retries + ", again b, " + retriesB + ", wait 1h0m0s"},
		{"503", said("API Error: 503 no available channel for model"), retries + ", again b, " + retriesB + ", wait 1h0m0s"},
		{"socket hang up", said("socket hang up"), retries + ", again b, " + retriesB + ", wait 1h0m0s"},
		{"the gateway says service", FailureSignal{TurnFailureReason: "service", ErrorMessage: "whatever"}, retries + ", again b, " + retriesB + ", wait 1h0m0s"},
		{"hung", FailureSignal{TurnFailureReason: "hung", ErrorMessage: "no output for 10 minutes"}, "rest 30s, again a, again b, rest 30s, again b, wait 1h0m0s"},
		{"Internal error", said("Internal error"), retries + ", again b, " + retriesB + ", manager(waiting_human_failed)"},
		{"never heard of", said("flux capacitor misaligned"), retries + ", again b, " + retriesB + ", manager(waiting_human_failed)"},
		{"crash", said("Claude Code process exited with code 1"), retries + ", again b, " + retriesB + ", manager(waiting_human_failed)"},
		{"no words at all", FailureSignal{TurnFailureReason: "other"}, retries + ", again b, " + retriesB + ", manager(waiting_human_failed)"},
		{"too long", said("prompt is too long: 214000 tokens > 200000 maximum"), "again a, again a, again b, again b, again b, manager(waiting_human_failed)"},
		{"empty system block", said("API Error: 400 system content must contain at least one block"), "again a, again a, again b, again b, again b, manager(waiting_human_failed)"},
		{"session gone", said("Session not found"), "again a, again a, again b, again b, again b, manager(waiting_human_failed)"},
		{"session limit", said("You've hit your session limit · resets 3am"), "again b, wait 2h1m0s"},
		{"quota", said("You have hit your usage limit (429 quota_exhausted). Please try again later."), "again b, wait 1h0m0s"},
		{"signed out", said("API Error: 401 authentication_error invalid x-api-key"), "again b, wait 1h0m0s"},
		{"host offline", said("host offline"), "again b, wait 1h0m0s"},
		{"nothing handed in", FailureSignal{NoResult: true, ErrorMessage: "agent finished without calling iteration_submit_result after 2 reminder(s)"}, "again b, rework(waiting_human_failed)"},
		{"the agent gives up", FailureSignal{ReportedByAgent: true, ErrorMessage: "the API returns 503, connection refused"}, "rework(waiting_human_failed)"},
		{"no git identity", said("git merge failed: Committer identity unknown"), "person(waiting_human_environment)"},
		{"disk full", said("fatal: write error: No space left on device"), "person(waiting_human_environment)"},
		{"permission declined", FailureSignal{TurnFailureReason: "permission_denied"}, "person(permission_denied)"},
		{"permission taken back", FailureSignal{NotAuthorized: true}, "wait for permission"},
		{"taken back while it was at it, and given again since", said("git worktree add: workspace grant for git write has been revoked"), "wait for permission"},
		{"the same, in the session's words", said("open_failed: session: the iteration has no permission to work at the moment"), "wait for permission"},
		{"taken off the iteration", said("open work session: agent_not_granted: a is no longer among the agents this iteration may use"), "again b, wait 1h0m0s"},
		{"outside what was allowed", said("failed to post confirmation card"), "person(waiting_human_out_of_scope)"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := newWorld(t, store.RecoveryStageWork, "a b", "").play(tc.sig); got != tc.work {
				t.Errorf("work:\n got %s\nwant %s", got, tc.work)
			}
		})
	}

	// Every class there is, in every stage, with one agent and with two.
	signals := map[FailureClass]FailureSignal{
		ClassTransient: said("socket hang up"), ClassSilent: {TurnFailureReason: "hung"}, ClassAgentError: said("Internal error"), ClassSessionBroken: said("prompt is too long"),
		ClassNoResult: {NoResult: true}, ClassTaskFailed: {ReportedByAgent: true}, ClassAgentQuota: said("quota exceeded"),
		ClassAgentUnavailable: said("host offline"), ClassAgentSignedOut: said("not logged in"), ClassNotAuthorized: {NotAuthorized: true},
		ClassEnvironment: said("no space left on device"), ClassPermission: {TurnFailureReason: "permission_timeout"},
		ClassCancelled: {TurnFailureReason: "stopped"}, ClassUnknownOutcome: {DisconnectedAfterSubmit: true},
		ClassAgentRemoved: said("agent_not_granted: a is no longer among the agents this iteration may use"),
	}
	for class := range plans {
		sig, ok := signals[class]
		if !ok || Classify(sig).Class != class {
			t.Errorf("no signal here for %s", class)
			continue
		}
		for _, stage := range []store.RecoveryStage{store.RecoveryStageWork, store.RecoveryStageReview, store.RecoveryStageLand} {
			for _, agents := range []string{"a", "a b"} {
				t.Run(fmt.Sprintf("%s/%s/%s", class, stage, agents), func(t *testing.T) {
					t.Parallel()
					w := newWorld(t, stage, agents, agents)
					t.Log(w.play(sig))
					if s := w.task().Status; s == domain.TaskFailed {
						t.Errorf("the job is left in %s", s)
					}
				})
			}
		}
	}
}

func TestAReviewerWhoIsOutLeavesTheWorkAlone(t *testing.T) {
	w := newWorld(t, store.RecoveryStageReview, "worker", "rev")
	res := w.fail(FailureSignal{ErrorMessage: "quota exceeded"})
	if res.TaskStatus != domain.TaskVerifying || res.KeepSlot {
		t.Fatalf("while the reviewer is out: %+v", res)
	}
	w.now = w.now.Add(59 * time.Minute)
	if w.tick(); len(w.steps) != 0 {
		t.Fatalf("before its time: %v", w.steps)
	}
	w.restart()
	w.now = w.now.Add(2 * time.Minute)
	w.tick()
	w.tick()
	if got := strings.Join(w.steps, ", "); got != "again rev" {
		t.Fatalf("got %q", got)
	}
}

// The gateway's one-shot trigger may come early, late, twice or never. What counts is the time in the database.
func TestTheTimeInTheDatabaseCounts(t *testing.T) {
	due := 30 * time.Second
	for _, tc := range []struct {
		name  string
		ticks []time.Duration // since the failure
		want  int
	}{
		{"early by less than a second, then nothing but the sweep", []time.Duration{due - 350*time.Millisecond, due + 15*time.Second}, 1},
		{"early only", []time.Duration{due - 350*time.Millisecond}, 0},
		{"on time, twice", []time.Duration{due, due}, 1},
		{"hours late", []time.Duration{9 * time.Hour}, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := newWorld(t, store.RecoveryStageWork, "a", "")
			w.fail(FailureSignal{ErrorMessage: "fetch failed: ECONNRESET"})
			start := w.now
			for _, at := range tc.ticks {
				w.now = start.Add(at)
				w.restart()
				w.tick()
			}
			if len(w.steps) != tc.want {
				t.Fatalf("got %v", w.steps)
			}
		})
	}
}

func TestAskedAgainNothingIsDoneTwice(t *testing.T) {
	sig := FailureSignal{ErrorMessage: "quota exceeded"}
	w := newWorld(t, store.RecoveryStageWork, "a b", "")

	// Killed between the decision and the start: the same question starts what was decided, under the same operation id.
	w.refuse = ErrNotNow
	if res := w.fail(sig); res.Action != "handoff" || res.KeepSlot {
		t.Fatalf("not started yet: %+v", res)
	}
	w.refuse = nil
	w.restart()
	if res := w.fail(sig); !res.KeepSlot || res.Dispatched == nil {
		t.Fatalf("asked again: %+v", res)
	}
	if len(w.opIDs) != 2 || w.opIDs[0] != w.opIDs[1] {
		t.Fatalf("operation ids: %v", w.opIDs)
	}
	// And once it is under way, asking about the old try changes nothing.
	w.no, w.agent = 1, "a"
	if res := w.fail(sig); !res.KeepSlot || len(w.steps) != 1 || w.task().Status != domain.TaskRunning {
		t.Fatalf("asked a third time: %+v, %v", res, w.steps)
	}
}

func TestAStartThatFailsIsAFailureLikeAnyOther(t *testing.T) {
	w := newWorld(t, store.RecoveryStageWork, "a b", "")
	w.refuse = errors.New("prepare workspace: create worktree: fatal: not a git repository")
	res := w.fail(FailureSignal{ErrorMessage: "quota exceeded"})
	if res.KeepSlot || w.task().Status != domain.TaskBlocked || strings.Join(w.steps, ", ") != "person(waiting_human_environment)" {
		t.Fatalf("%+v, %v, %s(%s)", res, w.steps, w.task().Status, w.task().WaitReason)
	}
}

func TestAnErrorOnRecordIsReadLikeTheErrorItself(t *testing.T) {
	refused := gatewayplugin.NewRPCError(gatewayplugin.ErrCodeRateLimited, "slow down", nil)
	fromText := Classify(FailureSignal{ErrorMessage: "open work session: " + refused.Error()})
	if direct := Classify(SignalFromError(refused)); fromText.Class != direct.Class || direct.Class != ClassTransient {
		t.Fatalf("from its text %+v, from itself %+v", fromText, direct)
	}
	// What is wrong with the machine is no fault of the job, whoever tells.
	told := Classify(FailureSignal{ReportedByAgent: true, ErrorMessage: "git commit: Author identity unknown *** Please tell me who you are."})
	if told.Class != ClassEnvironment {
		t.Fatalf("told by the agent: %+v", told)
	}
}

func TestWithoutPermissionNothingStartsAndNobodyIsBlamed(t *testing.T) {
	w := newWorld(t, store.RecoveryStageReview, "worker", "rev")
	w.allowed = false
	res := w.fail(FailureSignal{ErrorMessage: "open_failed: scope grant g-1 has been revoked"})
	if res.Action != "waiting_authorization" || res.TaskStatus != domain.TaskVerifying {
		t.Fatalf("%+v", res)
	}
	if h, err := w.st.ListAgentHealth(context.Background()); err != nil || len(h) != 0 {
		t.Fatalf("the reviewer was blamed: %+v %v", h, err)
	}
	w.now = w.now.Add(4 * time.Hour)
	if w.tick(); len(w.steps) != 0 {
		t.Fatalf("started without permission: %v", w.steps)
	}
	w.allowed = true
	w.tick()
	if got := strings.Join(w.steps, ", "); got != "again rev" {
		t.Fatalf("allowed again: %q", got)
	}
}

// A person who reopens the job, or a rework that came to nothing much later, starts from a clean slate.
func TestCountsDoNotOutliveTheirOccasion(t *testing.T) {
	w := newWorld(t, store.RecoveryStageWork, "a", "")
	sig := FailureSignal{ErrorMessage: "Internal error"}
	w.play(sig)
	if _, err := w.mgr.PersonGoesOn(context.Background(), "it", "T1"); err != nil {
		t.Fatal(err)
	}
	w.no += 1
	w.setTask(domain.TaskRunning, "")
	if res := w.fail(sig); res.Action != "scheduled_backoff_retry" || res.Recovery.RetryCount != 1 {
		t.Fatalf("after the person sent it round again: %+v", res)
	}
	if reviewOnly, err := w.mgr.PersonGoesOn(context.Background(), "it", "T1"); err != nil || reviewOnly {
		t.Fatal(reviewOnly, err)
	}
	w.now = w.now.Add(time.Hour)
	if had := len(w.steps); true {
		if w.tick(); len(w.steps) != had {
			t.Fatalf("a dropped step was taken: %v", w.steps[had:])
		}
	}
}

// When to try again is on record a moment before the try that failed gives its slot back. One begun in that moment works
// in the same slot, loses it to the end of the one before, reads "queued", and is dispatched a second time.
func TestNothingIsStartedBeforeTheTryBeforeHasEnded(t *testing.T) {
	ctx := context.Background()
	for _, tc := range []struct{ name, workers, err string }{
		{"the same agent, right away", "a", "prompt is too long"},
		{"the same agent, when it is time", "a", "Internal error"},
		{"when an agent is back", "a", "quota exceeded"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := newWorld(t, store.RecoveryStageWork, tc.workers, "")
			claim, ok, err := w.st.TakeDispatchSlot(ctx, store.SlotRequest{IterationID: "it", TaskID: "T1", AgentID: "a", OperationID: "op-1", Limit: 1})
			if err != nil || !ok {
				t.Fatalf("slot: %v %v", ok, err)
			}
			if _, err := w.st.SyncDispatchClaimForRecovery(ctx, store.RecoveryClaimSyncInput{IterationID: "it", TaskID: "T1", AgentID: "a", AttemptNo: 1, TopicID: "t", OperationID: "op-1"}); err != nil {
				t.Fatal(err)
			}
			w.refuse = ErrNotNow // whoever settled the failure does not start it itself
			w.fail(FailureSignal{ErrorMessage: tc.err})
			w.refuse, w.opIDs = nil, nil
			w.now = w.now.Add(9 * time.Hour)
			if w.tick(); len(w.steps) != 0 {
				t.Fatalf("%v while the first try still has the slot", w.steps)
			}
			if _, _, err := w.st.ReleaseDispatchClaim(ctx, claim.ID, store.ClaimStateFailed, "turn_failed", "", domain.TaskQueued, "", "", "test"); err != nil {
				t.Fatal(err)
			}
			w.tick()
			w.tick()
			if got := strings.Join(w.steps, ", "); got != "again a" {
				t.Fatalf("after its end: %q, want one try", got)
			}
		})
	}
}

const mergeLocked = "another git is at work in the directory: '.git/index.lock': File exists"

// Whoever holds the lock lets go of it, in time. Nothing else is tried for as long as that.
func TestAMergeThatMeetsALockIsTriedForAnHour(t *testing.T) {
	locked, reset := FailureSignal{ErrorMessage: mergeLocked, Retryable: true}, FailureSignal{ErrorMessage: "socket hang up"}
	const person = "person(waiting_human_landing_failed)"

	w := newWorld(t, store.RecoveryStageLand, "a", "")
	began := w.now
	got := w.play(locked)
	if want := "rest 30s, again, rest 1m0s, again, rest 2m0s, again, rest 4m0s, again" + strings.Repeat(", rest 5m0s, again", 11) + ", " + person; got != want {
		t.Errorf("held for good:\n got %s\nwant %s", got, want)
	}
	if took := w.now.Sub(began); took < time.Hour || took > 65*time.Minute {
		t.Errorf("left to the person after %s", took)
	}

	const three = "rest 30s, again, rest 1m0s, again, rest 2m0s, again, " + person
	if got := newWorld(t, store.RecoveryStageLand, "a", "").play(reset); got != three {
		t.Errorf("the network: %s", got)
	}
	// The plugin goes away and comes back while it waits, the lock is gone, and then it is the network after all.
	w = newWorld(t, store.RecoveryStageLand, "a", "")
	for i := 0; i < 8; i++ {
		res := w.fail(locked)
		if res.Action != "scheduled_backoff_retry" || res.Recovery.LastError != mergeLocked {
			t.Fatalf("try %d: %+v", i, res)
		}
		w.restart()
		w.now = time.UnixMilli(res.NextRetryAt).UTC()
		w.tick()
	}
	w.steps = nil
	if got := w.play(reset); got != three {
		t.Errorf("the network after the lock: %s", got)
	}
}
