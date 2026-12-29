package rework

import (
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
)

type FeedbackInput struct {
	TaskID               string
	TaskTitle            string
	ReworkRound          int
	MaxReworks           int
	Source               TriggerSource
	Reason               string
	Summary              string
	Findings             []string
	Evidence             []verification.EvidenceItem
	ArtifactManifestHash string
	RevisedApproach      string
	ManagerGuidance      string
}

// BuildReworkFeedback formats the rejection/failure reason, findings, evidence, and optional
// manager guidance handed to the worker for a rework attempt.
func BuildReworkFeedback(in FeedbackInput) string {
	var b strings.Builder
	if in.ReworkRound > 0 && in.MaxReworks > 0 {
		fmt.Fprintf(&b, "Rework round %d of %d for task %s (%s).\n", in.ReworkRound, in.MaxReworks, in.TaskID, strings.TrimSpace(in.TaskTitle))
	} else {
		fmt.Fprintf(&b, "Rework requested for task %s (%s).\n", in.TaskID, strings.TrimSpace(in.TaskTitle))
	}
	fmt.Fprintf(&b, "Trigger source: %s\n", in.Source)
	if s := strings.TrimSpace(in.Reason); s != "" {
		fmt.Fprintf(&b, "Rejection/failure reason: %s\n", s)
	}
	if s := strings.TrimSpace(in.Summary); s != "" && s != strings.TrimSpace(in.Reason) {
		fmt.Fprintf(&b, "Summary: %s\n", s)
	}
	if h := strings.TrimSpace(in.ArtifactManifestHash); h != "" {
		fmt.Fprintf(&b, "Rejected artifact manifest hash: %s (old verification conclusions are invalidated; you must produce updated artifacts for re-verification)\n", h)
	}
	if len(in.Findings) > 0 {
		b.WriteString("\nFindings to fix:\n")
		for i, f := range in.Findings {
			f = strings.TrimSpace(f)
			if f == "" {
				continue
			}
			fmt.Fprintf(&b, "%d. %s\n", i+1, f)
		}
	}
	if len(in.Evidence) > 0 {
		b.WriteString("\nEvidence from verification:\n")
		for i, ev := range in.Evidence {
			line := fmt.Sprintf("%d. [%s] %s", i+1, ev.Kind, strings.TrimSpace(ev.Summary))
			if ev.Command != "" {
				line += fmt.Sprintf(" (cmd: %s", ev.Command)
				if ev.ExitCode != nil {
					line += fmt.Sprintf(", exit=%d", *ev.ExitCode)
				}
				line += ")"
			}
			if ev.Location != "" {
				line += fmt.Sprintf(" @ %s", ev.Location)
			}
			b.WriteString(line + "\n")
		}
	}
	if s := strings.TrimSpace(in.RevisedApproach); s != "" {
		fmt.Fprintf(&b, "\nRevised approach from manager:\n%s\n", s)
	}
	if s := strings.TrimSpace(in.ManagerGuidance); s != "" && s != strings.TrimSpace(in.RevisedApproach) {
		fmt.Fprintf(&b, "\nManager guidance:\n%s\n", s)
	}
	fmt.Fprintf(&b, "\nAddress every issue above, verify your changes, and call `%s` with updated summary and artifactsJson.", execution.ExposedSubmitResultToolName)
	return strings.TrimSpace(b.String())
}

type ManagerBriefInput struct {
	Iteration      domain.Iteration
	Task           domain.Task
	State          store.TaskReworkState
	MaxReworks     int
	Triggers       []store.ReworkTrigger
	Workers        []domain.RoleCandidate
	ApprovedAgents map[string]struct{}
	LatestReason   string
	LatestFindings []string
	LatestEvidence []verification.EvidenceItem
}

// BuildManagerInterventionBrief builds the structured brief for a single manager intervention
// after automatic rework attempts have been exhausted.
func BuildManagerInterventionBrief(in ManagerBriefInput) string {
	var b strings.Builder
	fmt.Fprintf(&b, "# Manager Rework Intervention\n")
	fmt.Fprintf(&b, "Iteration: %s (%s)\n", in.Iteration.ID, strings.TrimSpace(in.Iteration.Title))
	if d := strings.TrimSpace(in.Iteration.Direction); d != "" {
		fmt.Fprintf(&b, "Direction: %s\n", d)
	}
	fmt.Fprintf(&b, "Task: %s — %s\n", in.Task.ID, strings.TrimSpace(in.Task.Title))
	if d := strings.TrimSpace(in.Task.Description); d != "" {
		fmt.Fprintf(&b, "Description: %s\n", d)
	}
	if ac := strings.TrimSpace(in.Task.AcceptanceCriteria); ac != "" {
		fmt.Fprintf(&b, "Acceptance criteria: %s\n", ac)
	}
	fmt.Fprintf(&b, "Automatic reworks exhausted: %d / %d\n", in.State.ReworkCount, in.MaxReworks)

	if s := strings.TrimSpace(in.LatestReason); s != "" {
		fmt.Fprintf(&b, "\n## Latest Failure / Rejection\n%s\n", s)
	}
	if len(in.LatestFindings) > 0 {
		b.WriteString("\nFindings:\n")
		for i, f := range in.LatestFindings {
			fmt.Fprintf(&b, "%d. %s\n", i+1, strings.TrimSpace(f))
		}
	}
	if len(in.LatestEvidence) > 0 {
		b.WriteString("\nEvidence:\n")
		for i, ev := range in.LatestEvidence {
			fmt.Fprintf(&b, "%d. [%s] %s\n", i+1, ev.Kind, strings.TrimSpace(ev.Summary))
		}
	}

	if len(in.Triggers) > 0 {
		b.WriteString("\n## Rework History\n")
		for i, tr := range in.Triggers {
			if !tr.Counted {
				continue
			}
			fmt.Fprintf(&b, "%d. [%s] action=%s attempt=#%d reason=%s\n", i+1, tr.Source, tr.ActionTaken, tr.AttemptNo, strings.TrimSpace(tr.Reason))
		}
	}

	if len(in.Workers) > 0 {
		b.WriteString("\n## Approved Worker Candidates\n")
		for _, w := range in.Workers {
			if len(in.ApprovedAgents) > 0 {
				if _, ok := in.ApprovedAgents[w.AgentID]; !ok {
					continue
				}
			}
			fmt.Fprintf(&b, "- %s (ordinal=%d", w.AgentID, w.Ordinal)
			if w.Model != "" {
				fmt.Fprintf(&b, ", model=%s", w.Model)
			}
			b.WriteString(")\n")
		}
	}

	fmt.Fprintf(&b, "\n## Required Decision\nYou MUST call `%s` with one of:\n", ExposedSubmitInterventionToolName)
	b.WriteString("- `action: \"reassign\"`: switch to another approved worker candidate (`targetAgentId`, optional `approach`, `summary`).\n")
	b.WriteString("- `action: \"split\"`: split this task into smaller subtasks (`subtasksJson`: JSON array of `{id, title, description, acceptanceCriteria, dependsOn}`, `summary`).\n")
	b.WriteString("- `action: \"change_approach\"`: revise the approach/instructions within existing scope (`approach`, `summary`).\n")
	b.WriteString("- `action: \"escalate\"`: if unsolvable within current scope/authorization, explain clearly (`cannotSolveReason`, `triedSummary`, `humanDecisionNeeded`, `summary`).\n")
	b.WriteString("Do not expand authorization, change user direction, or approve human-only gates.")
	return strings.TrimSpace(b.String())
}
