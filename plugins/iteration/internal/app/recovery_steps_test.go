package app

import (
	"context"
	"encoding/json"
	"io"
	"strings"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/rework"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// failing is the whole plugin with one task, whose sessions end the way the test says.
type failing struct {
	t      *testing.T
	a      *App
	st     *store.Store
	topics *fakeC3cTopics
	now    time.Time
	ended  int // sessions that were given an end
}

func newFailing(t *testing.T, roles ...domain.RoleCandidate) *failing {
	t.Helper()
	ctx := context.Background()
	f := &failing{t: t, topics: &fakeC3cTopics{}, now: time.Date(2026, 12, 29, 22, 0, 0, 0, time.UTC)}
	f.a = New(Options{Logger: io.Discard, Now: func() time.Time { return f.now }})
	if err := f.a.initStorage(ctx, t.TempDir()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = f.a.closeStorage() })
	f.a.mu.Lock()
	f.a.topics = f.topics
	f.a.mu.Unlock()
	f.st, _ = f.a.Store()
	mode := domain.VerifyNone
	for _, r := range roles {
		if r.Role == domain.RoleReviewer {
			mode = domain.VerifyAll
		}
	}
	_, err := f.st.CreateIteration(ctx, domain.Iteration{ID: "it", Title: "it", Status: domain.IterationRunning, MaxConcurrency: 1, VerificationMode: mode}, "ev", "human")
	if err == nil {
		_, _, err = f.st.CreateTask(ctx, domain.Task{IterationID: "it", ID: "T1", Title: "T1", Source: domain.SourceManual, Status: domain.TaskQueued}, "ev1", "human")
	}
	if err == nil {
		err = f.st.SaveRoleCandidates(ctx, "it", roles)
	}
	if err == nil {
		_, err = f.st.SaveDispatchConfig(ctx, store.DispatchConfig{IterationID: "it", Host: "local", Cwd: "/tmp/w", GrantID: "g", ScopeID: "it"})
	}
	if err == nil {
		plan := planreview.NewManager(f.st)
		var prop planreview.ProposeResult
		if prop, err = plan.ProposeVersion(ctx, planreview.ProposeInput{IterationID: "it", CreatedBy: "human"}); err == nil {
			_, err = plan.ApproveVersion(ctx, planreview.DecideInput{IterationID: "it", VersionNo: prop.Version.VersionNo, HumanActor: "human:owner"})
		}
	}
	if err != nil {
		t.Fatal(err)
	}
	return f
}

// night lets the sweep run every quarter of an hour. end says how each session that is opened meanwhile ends.
func (f *failing) night(hours int, end func(p gatewayplugin.OpenWorkSessionParams) gatewayplugin.TopicTurnRecord) {
	f.t.Helper()
	ctx := context.Background()
	for range hours * 4 {
		f.a.nudge("it")
		for f.ended < len(f.topics.opened) {
			turn := end(f.topics.opened[f.ended])
			f.ended++
			turn.TopicID, turn.TurnID, turn.EndedAt = "web:main/c3c-"+itoa(f.ended), "turn-"+itoa(f.ended), f.now.UnixMilli()
			data, _ := json.Marshal(turn)
			turnEnded(f.a, data)
			ev := gatewayplugin.PluginEvent{Source: gatewayplugin.EventSourceGatewayTopics, Type: gatewayplugin.EventTopicTurnEnded, Object: turn.TopicID, Data: data}
			exec, _ := f.a.ExecutionManager()
			verify, _ := f.a.VerificationManager()
			for _, err := range []error{exec.HandleTopicEvent(ctx, ev), verify.HandleTopicEvent(ctx, ev)} {
				if err != nil {
					f.t.Fatal(err)
				}
			}
		}
		f.now = f.now.Add(15 * time.Minute)
	}
}

func itoa(n int) string { b, _ := json.Marshal(n); return string(b) }

func (f *failing) task() domain.Task {
	f.t.Helper()
	task, err := f.st.GetTask(context.Background(), "it", "T1")
	if err != nil {
		f.t.Fatal(err)
	}
	return task
}

func saying(text string) func(gatewayplugin.OpenWorkSessionParams) gatewayplugin.TopicTurnRecord {
	return func(gatewayplugin.OpenWorkSessionParams) gatewayplugin.TopicTurnRecord {
		return gatewayplugin.TopicTurnRecord{Status: gatewayplugin.TopicTurnStatusFailed, Error: text}
	}
}

func role(r domain.RoleName, id string) domain.RoleCandidate {
	return domain.RoleCandidate{Role: r, AgentID: id}
}

// Whatever an agent dies of, by the morning the job either waits for something that comes by itself or is in front of
// the person with the reason. It never just reads "failed".
func TestNoFailureIsLeftLyingOvernight(t *testing.T) {
	for text, want := range map[string]string{
		"Internal error": "waiting_human_failed",
		"prompt is too long: 214000 tokens > 200000":                             "waiting_human_failed",
		"fatal: unable to auto-detect email address\nCommitter identity unknown": "waiting_human_environment",
		"API Error: 529 overloaded_error":                                        "", // waits
		"You've hit your session limit · resets 3pm":                             "", // waits
		"API Error: 401 authentication_error invalid x-api-key":                  "waiting_human_agent_sign_in",
	} {
		t.Run(text[:12], func(t *testing.T) {
			t.Parallel()
			f := newFailing(t, role(domain.RoleWorker, "w"))
			f.night(8, saying(text))
			task := f.task()
			if want == "" {
				if task.Status != domain.TaskQueued || task.WaitReason == "" {
					t.Fatalf("%s(%s), want it waiting", task.Status, task.WaitReason)
				}
				return
			}
			if task.Status != domain.TaskBlocked || task.WaitReason != want {
				t.Fatalf("%s(%s), want blocked(%s)", task.Status, task.WaitReason, want)
			}
			if want == "waiting_human_agent_sign_in" {
				return
			}
			st, err := f.st.GetTaskReworkState(context.Background(), "it", "T1")
			var rep rework.BlockReport
			if err != nil || json.Unmarshal([]byte(st.BlockReportJSON), &rep) != nil || !strings.Contains(rep.Reason, text) || rep.DecisionNeeded == "" || st.ReworkCount != 0 {
				t.Fatalf("what the person reads: %+v, reworks %d, %v", rep, st.ReworkCount, err)
			}
		})
	}
}

// A reviewer that cannot is no reason to do the work again, not when the person sends it round again either.
func TestAPersonHasOnlyTheReviewDoneAgain(t *testing.T) {
	f := newFailing(t, role(domain.RoleWorker, "w"), role(domain.RoleReviewer, "r"))
	works, reviews := 0, 0
	end := func(p gatewayplugin.OpenWorkSessionParams) gatewayplugin.TopicTurnRecord {
		if p.AgentID == "r" {
			reviews++
			return saying("prompt is too long")(p)
		}
		works++
		exec, _ := f.a.ExecutionManager()
		if _, err := exec.HandleSubmitResult(context.Background(), json.RawMessage(`{"summary":"done"}`),
			gatewayplugin.SessionActionContext{Conversation: "web:main/c3c-" + itoa(f.ended+1), Agent: "w"}); err != nil {
			t.Fatal(err)
		}
		return gatewayplugin.TopicTurnRecord{Status: gatewayplugin.TopicTurnStatusDone}
	}
	f.night(3, end)
	if task := f.task(); task.WaitReason != "waiting_human_review_failed" || works != 1 || reviews < 2 {
		t.Fatalf("%s(%s) after %d works and %d reviews", task.Status, task.WaitReason, works, reviews)
	}
	reg := NewRegistry()
	registerModules(reg, f.a)
	before := reviews
	mustCallViewJSON(t, reg, "ui.iteration.task.reopen", map[string]any{"iterationId": "it", "taskId": "T1"})
	f.night(1, end)
	if works != 1 || reviews <= before {
		t.Fatalf("sent round again: %d works, %d more reviews", works, reviews-before)
	}
}
