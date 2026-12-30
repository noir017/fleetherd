package verification

import (
	"context"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

const keyLimit = "KEY LIMIT: never touch the billing module."

func TestALongRequirementReachesTheReviewerWhole(t *testing.T) {
	req := strings.Repeat("Rewrite the import step so that every row is checked. ", 320) + keyLimit
	criteria := strings.Repeat("All rows load. ", 100) + "CRITERIA END: the old importer is gone."
	brief := BuildVerificationBrief(BriefInput{
		IterationID:         "iter-1",
		IterationDirection:  strings.Repeat("direction ", 400),
		UnifiedRequirements: "Run the tests. UNIFIED END.",
		TaskID:              "T1",
		TaskTitle:           "Import",
		TaskDescription:     req,
		AcceptanceCriteria:  criteria,
		HumanHint:           "HINT: keep the CLI flags.",
		WorkspaceChanges:    strings.Repeat("M src/import.go\n", 50),
	})
	for _, want := range []string{req, criteria, "Run the tests. UNIFIED END.", "HINT: keep the CLI flags.", ExposedSubmitVerificationToolName} {
		if !strings.Contains(brief.Text, want) {
			t.Fatalf("the brief lost %q", want[max(0, len(want)-60):])
		}
	}
	if !brief.Truncated || strings.Join(brief.TruncatedSections, ",") != "direction" || brief.Runes <= DefaultMaxPromptRunes {
		t.Fatalf("truncated=%v sections=%v runes=%d", brief.Truncated, brief.TruncatedSections, brief.Runes)
	}
}

func TestTheReviewerIsSentTheWholeLongRequirement(t *testing.T) {
	ctx := context.Background()
	st, topics, _, _, mgr, _ := setupTestEnv(t)
	req := strings.Repeat("Rewrite the import step so that every row is checked. ", 320) + keyLimit
	if _, _, err := st.CreateTask(ctx, domain.Task{
		IterationID: "iter-1", ID: "T9", Title: "Import", Description: req, AcceptanceCriteria: "rows load; " + keyLimit,
		Kind: domain.TaskKindComplete, Source: domain.SourceManual, Status: domain.TaskRunning,
	}, "evt-t9", "human:me"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.CreateAttempt(ctx, domain.TaskAttempt{IterationID: "iter-1", TaskID: "T9", Role: domain.RoleWorker, AgentID: "worker-a", OperationID: "op-work-9"}, "evt-a9", "system"); err != nil {
		t.Fatal(err)
	}
	res, err := mgr.StartVerification(ctx, StartVerificationRequest{
		IterationID: "iter-1", TaskID: "T9", AttemptNo: 1, ApprovedAgents: []string{"worker-a", "reviewer-a"},
		Host: "local", Cwd: "/repo", GrantID: "grant-startup-1", OperationID: "op-verify-9",
	})
	if err != nil || res.Run == nil {
		t.Fatalf("start verification: %+v %v", res, err)
	}
	if len(topics.openCalls) != 1 {
		t.Fatalf("sessions opened: %d", len(topics.openCalls))
	}
	p := topics.openCalls[0].Prompt
	if !strings.Contains(p, req) || !strings.Contains(p, "rows load; "+keyLimit) {
		t.Fatalf("the reviewer's brief lost the end of the requirement (%d runes)", utf8.RuneCountInString(p))
	}
}
