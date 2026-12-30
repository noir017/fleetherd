package app

import (
	"strings"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planner"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func lifeWithMainAgent(t *testing.T) (*life, *gateTopic) {
	t.Helper()
	l := startLife(t, 1, domain.VerifyNone, 1, true, "T1: a")
	if _, err := l.store().UpsertManagerSession(l.ctx, store.ManagerSession{IterationID: "it", TopicID: "main", TopicKey: planner.PrimaryTopicKey("it"), AgentID: "boss", ControlStatus: "active", Generation: 1}); err != nil {
		t.Fatal(err)
	}
	main := &gateTopic{sum: gatewayplugin.TopicSummary{TopicID: "main", AgentID: "boss", ControlStatus: gatewayplugin.TopicControlStatusActive}}
	l.g.topics["main"] = main
	return l, main
}

func TestAPlanSentBackOnThePageReachesTheMainAgentAtOnce(t *testing.T) {
	l, main := lifeWithMainAgent(t)
	defer l.end()
	mgr := planreview.NewManager(l.store())
	if _, err := mgr.SetPolicy(l.ctx, "it", store.PlanReviewEveryChange, "human:owner", ""); err != nil {
		t.Fatal(err)
	}
	p, err := mgr.ProposeVersion(l.ctx, planreview.ProposeInput{IterationID: "it", CreatedBy: "agent:boss", Snapshot: &planreview.PlanSnapshot{Direction: "x", Tasks: []planreview.TaskSnapshot{{ID: "N1", Title: "n"}}}})
	if err != nil {
		t.Fatal(err)
	}
	if err := l.view("ui.iteration.plan.reject", map[string]any{"iterationId": "it", "versionNo": p.Version.VersionNo, "expectedFingerprint": p.Version.PlanFingerprint, "note": "make it two"}); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(main.text, "make it two") {
		t.Fatalf("the main agent was told %q", main.text)
	}
}

func TestAStuckIterationSaysWhatTheGoalLacks(t *testing.T) {
	l, _ := lifeWithMainAgent(t)
	defer l.end()
	st := l.store()
	if _, err := st.RecordManagerInvocation(l.ctx, store.ManagerInvocationRecord{IterationID: "it", DayKey: "2026-12-30", RunKind: planner.RunKindGoalCheck, ReasonCode: planner.RunKindGoalCheck, TurnID: "t", TopicID: "main", InvokedAt: st.NowMs()}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.RecordGoalAssessment(l.ctx, store.ManagerGoalAssessment{IterationID: "it", Summary: "not yet", EvidenceJSON: "[]", MissingCriteriaJSON: `["an index page"]`}); err != nil {
		t.Fatal(err)
	}
	it, err := st.GetIteration(l.ctx, "it")
	if err != nil {
		t.Fatal(err)
	}
	if err := st.MarkIterationPlanned(l.ctx, "it", it.PlanFingerprint); err != nil {
		t.Fatal(err)
	}
	l.a.standing().raised["it/"] = store.PendingDecisionRow{ID: "stuck:it", Kind: "blocked", IterationID: "it", Summary: stuckIteration, WaitCode: stuckIteration}
	rows := l.a.stuckIterations(l.ctx, st, "")
	if len(rows) != 1 || rows[0].WaitCode != stuckIteration || rows[0].Detail != "not yet / an index page" {
		t.Fatalf("%+v", rows)
	}
}
