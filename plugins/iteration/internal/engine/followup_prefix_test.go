package engine

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func TestFollowUpPrefixMessageTypesAndEmptyIdentity(t *testing.T) {
	ctx := context.Background()
	r := newRig(t)

	const workerPrefix = "[followup-worker]"
	const reviewerPrefix = "[followup-reviewer]"

	it := store.Iteration{
		ID:        "i-prefix",
		CreateKey: "k-prefix",
		State:     store.StatePaused,
		Config: store.Config{
			Title:        "prefix matrix",
			Workspace:    WorkspaceWorktree,
			Host:         "local",
			Root:         r.root,
			TargetBranch: "main",
			Workers: []store.Candidate{
				{Agent: "worker", Host: "local", FollowUpPrefix: workerPrefix},
				{Agent: "plain", Host: "local"},
			},
			Reviewers: []store.Candidate{
				{Agent: "reviewer", Host: "local", FollowUpPrefix: reviewerPrefix},
			},
			Manager: &store.Manager{
				Candidate:    store.Candidate{Agent: "manager", Host: "local", FollowUpPrefix: "[should-never-apply]"},
				Instructions: "keep going",
			},
			Concurrency:  1,
			Verification: "all",
			Acceptance:   "auto",
			PlanReview:   "auto",
			ReworkLimit:  3,
			Stop:         StopList,
		},
	}
	err := r.st.Tx(ctx, func(tx *store.Tx) error {
		if _, _, err := tx.InsertIteration(ctx, it); err != nil {
			return err
		}
		if _, err := tx.AddTasks(ctx, it.ID, []store.NewTask{{
			SourceKey: "s1",
			Spec:      store.TaskSpec{Title: "task one", Body: "do thing"},
			Approved:  true,
		}}); err != nil {
			return err
		}
		// Seed one already-sent run on topic-work, topic-review, and topic-landing.
		for _, seeded := range []store.Run{
			{ID: "w1", IID: it.ID, Task: "t1", Role: store.RoleWork, Agent: "worker", TopicKey: "iter:i-prefix:t1:work", TopicID: "topic-work", State: store.RunCollected, StartedAt: 1, SentAt: 2, EndedAt: 3},
			{ID: "r1", IID: it.ID, Task: "t1", Role: store.RoleReview, Agent: "reviewer", TopicKey: "iter:i-prefix:t1:review:1", TopicID: "topic-review", State: store.RunFailed, StartedAt: 4, SentAt: 5, EndedAt: 6, Result: store.RunResult{Unavailable: true}},
			{ID: "l1", IID: it.ID, Role: store.RoleLanding, Agent: "worker", TopicKey: "iter:i-prefix:landing", TopicID: "topic-landing", State: store.RunCollected, StartedAt: 7, SentAt: 8, EndedAt: 9},
		} {
			if err := tx.InsertRun(ctx, seeded); err != nil {
				return err
			}
		}
		if err := tx.InsertOutput(ctx, store.Output{
			IID: it.ID, Task: "t1", Rev: 1, RunID: "w1", SpecRev: 1, Body: "done v1",
		}); err != nil {
			return err
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	task, err := r.st.Task(ctx, it.ID, "t1")
	if err != nil {
		t.Fatal(err)
	}
	out, err := r.st.Output(ctx, it.ID, "t1", 1)
	if err != nil {
		t.Fatal(err)
	}

	// 1. New sessions must NOT have the prefix.
	newWork := store.Run{
		ID: "w-new", IID: it.ID, Task: "t1", Role: store.RoleWork, Agent: "worker",
		TopicID: "topic-work-fresh",
		Input:   store.RunInput{Candidate: it.Config.Workers[0], Cwd: r.root, Branch: "iter/t1"},
	}
	got, err := r.eng.message(ctx, it, newWork)
	if err != nil {
		t.Fatal(err)
	}
	wantRawWork := Brief(it, task, newWork)
	if got != wantRawWork || strings.HasPrefix(got, workerPrefix) {
		t.Fatalf("new work session got prefix or mismatch:\ngot:  %q\nwant: %q", got, wantRawWork)
	}

	newReview := store.Run{
		ID: "r-new", IID: it.ID, Task: "t1", Role: store.RoleReview, Agent: "reviewer",
		TopicID: "topic-review-fresh",
		Input:   store.RunInput{Candidate: it.Config.Reviewers[0], OutputRev: 1},
	}
	got, err = r.eng.message(ctx, it, newReview)
	if err != nil {
		t.Fatal(err)
	}
	if strings.HasPrefix(got, reviewerPrefix) || got != ReviewBrief(it, task, newReview, out, "done v1") {
		t.Fatalf("new review session should not have prefix: %q", got)
	}

	newLanding := store.Run{
		ID: "l-new", IID: it.ID, Role: store.RoleLanding, Agent: "worker",
		TopicID: "topic-landing-fresh",
		Input: store.RunInput{
			Candidate: it.Config.Workers[0], Cwd: r.root, Branch: "iter/fallback",
			Conflict: &store.Conflict{Target: "main", Files: []string{"a.txt"}},
		},
	}
	got, err = r.eng.message(ctx, it, newLanding)
	if err != nil {
		t.Fatal(err)
	}
	if got != LandingConflictBrief(it, newLanding) {
		t.Fatalf("new landing session should not have prefix: %q", got)
	}

	// 2. Existing sessions MUST start with prefix at index 0 for every message type.
	exitOne := 1
	cases := []struct {
		name   string
		run    store.Run
		prefix string
		raw    string
	}{
		{
			name: "rework",
			run: store.Run{
				ID: "w2", IID: it.ID, Task: "t1", Role: store.RoleWork, Agent: "worker", TopicID: "topic-work",
				Input: store.RunInput{Candidate: it.Config.Workers[0], Cwd: r.root, Branch: "iter/t1", Return: &store.Return{Rev: 1, By: store.ActorRef{Kind: "agent", ID: "reviewer"}, Text: "fix edge case"}},
			},
			prefix: workerPrefix,
			raw:    ReworkBrief(it, task, store.Run{ID: "w2", IID: it.ID, Task: "t1", Role: store.RoleWork, Agent: "worker", TopicID: "topic-work", Input: store.RunInput{Candidate: it.Config.Workers[0], Cwd: r.root, Branch: "iter/t1", Return: &store.Return{Rev: 1, By: store.ActorRef{Kind: "agent", ID: "reviewer"}, Text: "fix edge case"}}}),
		},
		{
			name: "conflict",
			run: store.Run{
				ID: "w3", IID: it.ID, Task: "t1", Role: store.RoleWork, Agent: "worker", TopicID: "topic-work",
				Input: store.RunInput{Candidate: it.Config.Workers[0], Cwd: r.root, Branch: "iter/t1", Conflict: &store.Conflict{Target: "main", Files: []string{"a.txt"}}},
			},
			prefix: workerPrefix,
			raw:    ConflictBrief(it, task, store.Run{ID: "w3", IID: it.ID, Task: "t1", Role: store.RoleWork, Agent: "worker", TopicID: "topic-work", Input: store.RunInput{Candidate: it.Config.Workers[0], Cwd: r.root, Branch: "iter/t1", Conflict: &store.Conflict{Target: "main", Files: []string{"a.txt"}}}}),
		},
		{
			name: "check_failure",
			run: store.Run{
				ID: "w4", IID: it.ID, Task: "t1", Role: store.RoleWork, Agent: "worker", TopicID: "topic-work",
				Input: store.RunInput{Candidate: it.Config.Workers[0], Cwd: r.root, Branch: "iter/t1", CheckFailure: &store.CheckFailure{Command: "go test ./...", ExitCode: &exitOne, Output: "FAIL"}},
			},
			prefix: workerPrefix,
			raw:    CheckFailedBrief(it, task, store.Run{ID: "w4", IID: it.ID, Task: "t1", Role: store.RoleWork, Agent: "worker", TopicID: "topic-work", Input: store.RunInput{Candidate: it.Config.Workers[0], Cwd: r.root, Branch: "iter/t1", CheckFailure: &store.CheckFailure{Command: "go test ./...", ExitCode: &exitOne, Output: "FAIL"}}}),
		},
		{
			name: "retry_same_worker_session",
			run: store.Run{
				ID: "w5", IID: it.ID, Task: "t1", Role: store.RoleWork, Agent: "worker", TopicID: "topic-work",
				Input: store.RunInput{Candidate: it.Config.Workers[0], Cwd: r.root, Branch: "iter/t1"},
			},
			prefix: workerPrefix,
			raw:    Brief(it, task, store.Run{ID: "w5", IID: it.ID, Task: "t1", Role: store.RoleWork, Agent: "worker", TopicID: "topic-work", Input: store.RunInput{Candidate: it.Config.Workers[0], Cwd: r.root, Branch: "iter/t1"}}),
		},
		{
			name: "retry_same_reviewer_session",
			run: store.Run{
				ID: "r2", IID: it.ID, Task: "t1", Role: store.RoleReview, Agent: "reviewer", TopicID: "topic-review",
				Input: store.RunInput{Candidate: it.Config.Reviewers[0], OutputRev: 1},
			},
			prefix: reviewerPrefix,
			raw:    ReviewBrief(it, task, store.Run{ID: "r2", IID: it.ID, Task: "t1", Role: store.RoleReview, Agent: "reviewer", TopicID: "topic-review", Input: store.RunInput{Candidate: it.Config.Reviewers[0], OutputRev: 1}}, out, "done v1"),
		},
		{
			name: "landing_conflict_existing_session",
			run: store.Run{
				ID: "l2", IID: it.ID, Role: store.RoleLanding, Agent: "worker", TopicID: "topic-landing",
				Input: store.RunInput{Candidate: it.Config.Workers[0], Cwd: r.root, Branch: "iter/fallback", Conflict: &store.Conflict{Target: "main", Files: []string{"a.txt"}}},
			},
			prefix: workerPrefix,
			raw:    LandingConflictBrief(it, store.Run{ID: "l2", IID: it.ID, Role: store.RoleLanding, Agent: "worker", TopicID: "topic-landing", Input: store.RunInput{Candidate: it.Config.Workers[0], Cwd: r.root, Branch: "iter/fallback", Conflict: &store.Conflict{Target: "main", Files: []string{"a.txt"}}}}),
		},
		{
			name: "landing_check_failure_existing_session",
			run: store.Run{
				ID: "l3", IID: it.ID, Role: store.RoleLanding, Agent: "worker", TopicID: "topic-landing",
				Input: store.RunInput{Candidate: it.Config.Workers[0], Cwd: r.root, Branch: "iter/fallback", CheckFailure: &store.CheckFailure{Command: "go test ./...", ExitCode: &exitOne}},
			},
			prefix: workerPrefix,
			raw:    LandingCheckFailedBrief(it, store.Run{ID: "l3", IID: it.ID, Role: store.RoleLanding, Agent: "worker", TopicID: "topic-landing", Input: store.RunInput{Candidate: it.Config.Workers[0], Cwd: r.root, Branch: "iter/fallback", CheckFailure: &store.CheckFailure{Command: "go test ./...", ExitCode: &exitOne}}}),
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := r.eng.message(ctx, it, tc.run)
			if err != nil {
				t.Fatal(err)
			}
			want := tc.prefix + "\n\n" + tc.raw
			if got != want {
				t.Fatalf("mismatch for %s:\ngot prefix:  %q\nwant prefix: %q", tc.name, got[:min(len(got), 80)], want[:min(len(want), 80)])
			}
			// Empty prefix must produce byte-for-byte identical message to raw.
			plainRun := tc.run
			plainRun.Input.Candidate.FollowUpPrefix = ""
			gotPlain, err := r.eng.message(ctx, it, plainRun)
			if err != nil {
				t.Fatal(err)
			}
			if gotPlain != tc.raw {
				t.Fatalf("empty prefix for %s was not byte-for-byte identical", tc.name)
			}
		})
	}

	// 3. Long-message file pointer on an existing session must also start with the prefix.
	longBody := strings.Repeat("x", maxPromptUnits+1000)
	err = r.st.Tx(ctx, func(tx *store.Tx) error {
		if err := tx.UpdateTask(ctx, it.ID, "t1", store.TaskUpdate{Spec: &store.TaskSpec{Title: "huge task", Body: longBody}}); err != nil {
			return err
		}
		return tx.InsertRun(ctx, store.Run{
			ID: "w-long", IID: it.ID, Task: "t1", Role: store.RoleWork, Agent: "worker",
			TopicKey: "iter:i-prefix:t1:work", TopicID: "topic-work", State: store.RunSending, StartedAt: 10,
			Input: store.RunInput{Candidate: it.Config.Workers[0], Cwd: r.root, Branch: "iter/t1", Return: &store.Return{Rev: 1, Text: "fix all"}},
		})
	})
	if err != nil {
		t.Fatal(err)
	}
	longRun, err := r.st.Run(ctx, "w-long")
	if err != nil {
		t.Fatal(err)
	}
	gotLong, err := r.eng.message(ctx, it, longRun)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(gotLong, workerPrefix+"\n\n") || !strings.Contains(gotLong, "written in full in") {
		t.Fatalf("long-message file pointer on existing session missing prefix: %q", gotLong)
	}
	if err := r.st.Tx(ctx, func(tx *store.Tx) error {
		lr, err := tx.Run(ctx, "w-long")
		if err != nil {
			return err
		}
		lr.State, lr.EndedAt = store.RunCollected, 11
		return tx.SaveRun(ctx, lr, store.RunSending)
	}); err != nil {
		t.Fatal(err)
	}

	// 4. resumeRun (pause-now -> resume) prepends prefix for work/review/landing, never for manager.
	resumeCases := []struct {
		name       string
		role       string
		cand       store.Candidate
		wantPrefix string
	}{
		{"resume_work", store.RoleWork, it.Config.Workers[0], workerPrefix},
		{"resume_review", store.RoleReview, it.Config.Reviewers[0], reviewerPrefix},
		{"resume_landing", store.RoleLanding, it.Config.Workers[0], workerPrefix},
		{"resume_manager", store.RoleManager, it.Config.Manager.Candidate, ""},
	}
	for _, tc := range resumeCases {
		t.Run(tc.name, func(t *testing.T) {
			tp, err := r.gw.EnsureTopic(ctx, sdk.EnsureTopicParams{Key: "resume-key:" + tc.name, AgentID: tc.cand.Agent, Cwd: r.root})
			if err != nil {
				t.Fatal(err)
			}
			run := store.Run{
				ID: "res-" + tc.name, IID: it.ID, Task: "t1", Role: tc.role, Agent: tc.cand.Agent,
				TopicKey: "resume-key:" + tc.name, TopicID: tp.Topic.TopicID, State: store.RunPaused,
				StartedAt: 20, SentAt: 21,
				Input: store.RunInput{Candidate: tc.cand, Cwd: r.root, Branch: "iter/t1", OutputRev: 1},
			}
			if err := r.st.Tx(ctx, func(tx *store.Tx) error { return tx.InsertRun(ctx, run) }); err != nil {
				t.Fatal(err)
			}
			if err := r.eng.resumeRun(ctx, it, run); err != nil {
				t.Fatal(err)
			}
			r.drain()
			var sent string
			for _, pr := range r.gw.sent() {
				if pr.topic == tp.Topic.TopicID {
					sent = pr.text
				}
			}
			if sent == "" {
				t.Fatalf("expected resume prompt to be sent")
			}
			rawResume := resumeMessage(it, run)
			if tc.wantPrefix == "" {
				if sent != rawResume {
					t.Fatalf("%s should not have prefix:\ngot:  %q\nwant: %q", tc.name, sent, rawResume)
				}
			} else if sent != tc.wantPrefix+"\n\n"+rawResume {
				t.Fatalf("%s missing prefix:\ngot:  %q\nwant: %q", tc.name, sent, tc.wantPrefix+"\n\n"+rawResume)
			}
		})
	}
}

func TestFollowUpPrefixCandidateSwitchAndPinnedAgent(t *testing.T) {
	ctx := context.Background()
	r := newRig(t)

	const prefixA = "[worker-a-followup]"
	const prefixB = "[worker-b-followup]"

	var mu sync.Mutex
	seenByTopic := map[string]int{}
	r.gw.agent = func(topicID, place, text string) (string, error) {
		mu.Lock()
		seenByTopic[topicID]++
		n := seenByTopic[topicID]
		mu.Unlock()
		if strings.HasPrefix(text, "Review version") {
			// Reject first version of each task once, accept the rework.
			if strings.HasPrefix(text, "Review version 1 ") {
				r.toolVerdict(topicID, "reject", "please refine")
				return "rejected v1", nil
			}
			r.toolVerdict(topicID, "pass", "looks good")
			return "accepted", nil
		}
		// Simulate first candidate worker-a failing on t1 so t1 fails over to worker-b.
		if strings.Contains(text, "failover task") && r.gw.agentOf(topicID) == "worker-a" && n == 1 {
			return "", errors.New("temporary outage")
		}
		return committer(topicID, place, topicID+"-"+strings.SplitN(text, "\n", 2)[0])
	}

	p := r.plan("k-switch", "failover task", "pinned task")
	p.Config.Workers = []store.Candidate{
		{Agent: "worker-a", Host: "local", FollowUpPrefix: prefixA},
		{Agent: "worker-b", Host: "local", FollowUpPrefix: prefixB},
	}
	p.Config.Reviewers = []store.Candidate{
		{Agent: "reviewer", Host: "local", FollowUpPrefix: "[rev-followup]"},
	}
	p.Config.Verification = "all"
	p.Config.Concurrency = 1
	p.Config.ReworkLimit = 3
	p.Tasks[1].Spec.Agent = "worker-b"

	it, err := r.eng.Begin(ctx, p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)

	prompts := r.gw.sent()
	byTopic := map[string][]prompt{}
	for _, pr := range prompts {
		byTopic[pr.topic] = append(byTopic[pr.topic], pr)
	}

	var sawFailoverB, sawPinnedB bool
	for _, list := range byTopic {
		if len(list) == 0 {
			continue
		}
		// First message on ANY topic must NEVER have a prefix.
		if strings.HasPrefix(list[0].text, prefixA) || strings.HasPrefix(list[0].text, prefixB) || strings.HasPrefix(list[0].text, "[rev-followup]") {
			t.Fatalf("first message on topic %s (agent %s) unexpectedly had prefix: %q", list[0].topic, list[0].agent, list[0].text[:min(len(list[0].text), 80)])
		}
		if list[0].agent == "worker-b" && len(list) >= 2 {
			if !strings.HasPrefix(list[1].text, prefixB+"\n\n") {
				t.Fatalf("follow-up on worker-b topic %s missing prefix %q: %q", list[0].topic, prefixB, list[1].text[:min(len(list[1].text), 80)])
			}
			if strings.Contains(list[0].text, "failover task") {
				sawFailoverB = true
			}
			if strings.Contains(list[0].text, "pinned task") {
				sawPinnedB = true
			}
		}
	}
	if !sawFailoverB {
		t.Fatalf("expected failover task to run and rework on worker-b with %q", prefixB)
	}
	if !sawPinnedB {
		t.Fatalf("expected pinned task to run and rework on worker-b with %q", prefixB)
	}
}

func TestFollowUpPrefixReconfigureRestartAndLegacyDB(t *testing.T) {
	ctx := context.Background()
	r := newRig(t)

	// Insert a legacy iteration row whose config JSON has no followUpPrefix key at all.
	legacyCfg := map[string]any{
		"title":        "legacy",
		"workspace":    WorkspaceWorktree,
		"host":         "local",
		"root":         r.root,
		"targetBranch": "main",
		"workers":      []map[string]any{{"agent": "worker", "host": "local"}},
		"concurrency":  1,
		"verification": "none",
		"acceptance":   "auto",
		"planReview":   "auto",
		"reworkLimit":  3,
		"stop":         StopList,
	}
	rawCfg, _ := json.Marshal(legacyCfg)
	var parsed store.Config
	if err := json.Unmarshal(rawCfg, &parsed); err != nil {
		t.Fatal(err)
	}
	if parsed.Workers[0].FollowUpPrefix != "" {
		t.Fatalf("expected empty prefix on legacy config, got %q", parsed.Workers[0].FollowUpPrefix)
	}

	it := r.finished("one")

	// Set followUpPrefix via Reconfigure, then restart engine & reopen store.
	res, err := r.eng.Reconfigure(ctx, person, it.ID, Approval{ViewToken: "approval-token-0123456789"}, set(func(c *store.Config) {
		c.Workers[0].FollowUpPrefix = "[reconfigured-prefix]"
	}))
	if err != nil || !res.OK {
		t.Fatalf("reconfigure set failed: %+v %v", res, err)
	}
	r.restart()
	loaded, err := r.st.Iteration(ctx, it.ID)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.Config.Workers[0].FollowUpPrefix != "[reconfigured-prefix]" {
		t.Fatalf("after restart got %q, want %q", loaded.Config.Workers[0].FollowUpPrefix, "[reconfigured-prefix]")
	}

	// Clear followUpPrefix via Reconfigure, then restart engine & reopen store.
	res, err = r.eng.Reconfigure(ctx, person, it.ID, Approval{ViewToken: "approval-token-0123456789"}, set(func(c *store.Config) {
		c.Workers[0].FollowUpPrefix = ""
	}))
	if err != nil || !res.OK {
		t.Fatalf("reconfigure clear failed: %+v %v", res, err)
	}
	r.restart()
	loaded, err = r.st.Iteration(ctx, it.ID)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.Config.Workers[0].FollowUpPrefix != "" {
		t.Fatalf("after clearing and restart got %q, want empty", loaded.Config.Workers[0].FollowUpPrefix)
	}
}
