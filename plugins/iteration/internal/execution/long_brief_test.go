package execution_test

import (
	"context"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
)

const keyLimit = "KEY LIMIT: never touch the billing module."

func longRequirement() string {
	return strings.Repeat("Rewrite the import step so that every row is checked. ", 320) + keyLimit
}

// What the person asked for and the criteria are never cut, however long; only background is, and past that the brief
// goes out longer than the limit.
func TestALongRequirementReachesTheWorkerWhole(t *testing.T) {
	req := longRequirement()
	criteria := strings.Repeat("All rows load. ", 100) + "CRITERIA END: the old importer is gone."
	hint := "HINT: keep the CLI flags as they are."
	brief := execution.BuildTaskBrief(execution.BriefInput{
		IterationID:        "iter-1",
		IterationDirection: strings.Repeat("direction ", 400),
		TaskID:             "t-1",
		TaskTitle:          "Import",
		TaskDescription:    req,
		RawRequest:         "the original words " + keyLimit,
		AcceptanceCriteria: criteria,
		HumanHint:          hint,
		PrereqBlock:        strings.Repeat("prereq ", 600),
		MemoryBlock:        strings.Repeat("memory ", 600),
	})
	if utf8.RuneCountInString(req) <= execution.DefaultMaxPromptRunes {
		t.Fatalf("the requirement is not over the limit: %d", utf8.RuneCountInString(req))
	}
	for _, want := range []string{req, "the original words " + keyLimit, criteria, hint, execution.ExposedSubmitResultToolName} {
		if !strings.Contains(brief.Text, want) {
			t.Fatalf("the brief lost %q", want[max(0, len(want)-60):])
		}
	}
	if !brief.Truncated || strings.Join(brief.TruncatedSections, ",") != "memory,prerequisites,direction" {
		t.Fatalf("background trimmed: %v %v", brief.Truncated, brief.TruncatedSections)
	}
	if brief.Runes <= execution.DefaultMaxPromptRunes || brief.Runes != utf8.RuneCountInString(brief.Text) {
		t.Fatalf("runes %d", brief.Runes)
	}
}

// Background alone over the limit is still trimmed to fit, and nothing else is.
func TestLongBackgroundIsStillTrimmedToFit(t *testing.T) {
	brief := execution.BuildTaskBrief(execution.BriefInput{
		IterationID:        "iter-1",
		TaskID:             "t-1",
		TaskTitle:          "Small",
		TaskDescription:    "Do the small thing. " + keyLimit,
		AcceptanceCriteria: "It is done.",
		MemoryBlock:        strings.Repeat("memory ", 3000),
		MaxRunes:           2000,
	})
	if !brief.Truncated || brief.Runes > 2000 || !strings.Contains(brief.Text, keyLimit) || !strings.Contains(brief.Text, "[truncated: memory") {
		t.Fatalf("truncated=%v runes=%d sections=%v", brief.Truncated, brief.Runes, brief.TruncatedSections)
	}
}

func TestTheWorkerIsSentTheWholeLongRequirement(t *testing.T) {
	ctx := context.Background()
	st, _, topics, mgr, _ := openTestEnv(t)
	req := longRequirement()
	seedIterationAndTasks(t, st, "iter-long", domain.Task{ID: "t-1", Title: "Import", Description: req, AcceptanceCriteria: "rows load; " + keyLimit})
	if _, err := mgr.StartAttempt(ctx, execution.StartAttemptRequest{IterationID: "iter-long", TaskID: "t-1", AgentID: "worker-a", OperationID: "op-long"}); err != nil {
		t.Fatalf("start: %v", err)
	}
	if len(topics.openCalls) != 1 {
		t.Fatalf("sessions opened: %d", len(topics.openCalls))
	}
	p := topics.openCalls[0].Prompt
	if !strings.Contains(p, req) || !strings.Contains(p, "rows load; "+keyLimit) {
		t.Fatalf("the worker's brief lost the end of the requirement (%d runes)", utf8.RuneCountInString(p))
	}
}
