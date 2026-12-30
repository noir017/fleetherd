package planner

import (
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/worktree"
)

type promptBuildInput struct {
	RunKind            string
	Iteration          domain.Iteration
	Config             store.ManagerConfig
	Session            store.ManagerSession
	WorkspaceMode      store.WorkspaceMode
	Tasks              []domain.Task
	Edges              []domain.TaskEdge
	Artifacts          []store.TaskArtifact
	InboundMessages    []store.ManagerInboundMessage
	MemoryContext      string
	ExplorationHistory []store.ExplorationHistoryRecord
	ReadyCount         int
	Rehydrated         bool
	Again              *askAgain
}

func buildManagerPrompt(in promptBuildInput) string {
	var b strings.Builder

	fmt.Fprintf(&b, "# Iteration Manager Turn (%s)\n", in.RunKind)
	fmt.Fprintf(&b, "Iteration: %s (%s)\n", in.Iteration.ID, in.Iteration.Title)
	fmt.Fprintf(&b, "Direction: %s\n", strings.TrimSpace(in.Iteration.Direction))
	if strings.TrimSpace(in.Config.GoalCriteria) != "" {
		fmt.Fprintf(&b, "Goal Criteria: %s\n", strings.TrimSpace(in.Config.GoalCriteria))
	}
	if in.WorkspaceMode != "" {
		fmt.Fprintf(&b, "Workspace Mode: %s\n", in.WorkspaceMode)
		switch in.WorkspaceMode {
		case store.WorkspaceModeIsolatedDir:
			b.WriteString("Workspace Rule: Each task executes in its own isolated working directory (NOT the project root). Task descriptions and acceptance criteria MUST specify relative output paths inside the task's working directory and NEVER use absolute paths to the project directory. What a task before it made is put read-only under " + worktree.StagedInputsRel + "/<task>/.\n")
		case store.WorkspaceModeGitWorktree:
			b.WriteString("Workspace Rule: Each task executes in its own git worktree. Task descriptions and acceptance criteria MUST use repository-relative paths and NEVER use absolute filesystem paths.\n")
		case store.WorkspaceModeSharedDir:
			b.WriteString("Workspace Rule: Tasks execute in the shared working directory; use relative paths inside the workspace.\n")
		}
	}

	if in.Rehydrated {
		b.WriteString("\n## Fresh Session Handoff\n")
		b.WriteString("This primary topic was reset to a fresh session at a turn boundary. Continue seamlessly using the plan, task state, and memory below.\n")
	}

	if len(in.InboundMessages) > 0 {
		b.WriteString("\n## Human Messages in Primary Topic\n")
		for _, m := range in.InboundMessages {
			sender := m.Sender
			if sender == "" {
				sender = "human"
			}
			fmt.Fprintf(&b, "- [%s] %s\n", sender, strings.TrimSpace(m.Text))
		}
	}

	if in.Again != nil {
		b.WriteString(in.Again.about)
	}

	b.WriteString("\n## Current Plan & Tasks\n")
	if len(in.Tasks) == 0 {
		b.WriteString("(no tasks yet)\n")
	} else {
		for _, t := range in.Tasks {
			fmt.Fprintf(&b, "- %s [%s] (priority=%d, source=%s): %s", t.ID, t.Status, t.Priority, t.Source, t.Title)
			if strings.TrimSpace(t.AcceptanceCriteria) != "" {
				fmt.Fprintf(&b, " | criteria: %s", strings.TrimSpace(t.AcceptanceCriteria))
			}
			b.WriteByte('\n')
		}
	}
	if len(in.Edges) > 0 {
		b.WriteString("Dependencies:\n")
		for _, e := range in.Edges {
			fmt.Fprintf(&b, "- %s -> %s\n", e.DependsOnTaskID, e.TaskID)
		}
	}

	if len(in.Artifacts) > 0 {
		b.WriteString("\n## Recorded Artifacts\n")
		limit := len(in.Artifacts)
		if limit > 20 {
			limit = 20
		}
		for _, a := range in.Artifacts[:limit] {
			fmt.Fprintf(&b, "- %s (task=%s, kind=%s, title=%s)\n", a.RefID, a.TaskID, a.Kind, a.Title)
		}
	}

	if strings.TrimSpace(in.MemoryContext) != "" {
		b.WriteString("\n## Iteration Long-Term Memory\n")
		b.WriteString(strings.TrimSpace(in.MemoryContext))
		b.WriteByte('\n')
	}

	if in.RunKind == RunKindExplore {
		dir := strings.TrimSpace(in.Config.ExploreDirection)
		if dir == "" {
			dir = strings.TrimSpace(in.Iteration.Direction)
		}
		fmt.Fprintf(&b, "\n## Exploration Scope & Limits\n")
		fmt.Fprintf(&b, "- Direction: %s\n", dir)
		fmt.Fprintf(&b, "- Ready tasks: %d (threshold: %d)\n", in.ReadyCount, in.Config.ExploreMinReadyTasks)
		fmt.Fprintf(&b, "- Propose up to %d concrete tasks in a single call.\n", in.Config.ExploreBatchSize)
		if len(in.Config.ExploreAllowedScopes) > 0 {
			fmt.Fprintf(&b, "- Allowed scopes: %s\n", strings.Join(in.Config.ExploreAllowedScopes, ", "))
		}
		if len(in.Config.ExploreForbiddenScopes) > 0 {
			fmt.Fprintf(&b, "- Forbidden scopes: %s\n", strings.Join(in.Config.ExploreForbiddenScopes, ", "))
		}
		if len(in.ExplorationHistory) > 0 {
			b.WriteString("- Previously proposed/rejected items (do not duplicate):\n")
			limit := len(in.ExplorationHistory)
			if limit > 25 {
				limit = 25
			}
			for _, h := range in.ExplorationHistory[:limit] {
				fmt.Fprintf(&b, "  - [%s] %s (scope=%s)\n", h.Outcome, h.Title, h.Scope)
			}
		}
	}

	footer := buildToolInstructions(in.RunKind, in.Config.ExploreBatchSize)
	if in.Again != nil {
		footer = in.Again.instructions
	}
	maxRunes := in.Config.MaxPromptRunes
	if maxRunes <= 0 {
		maxRunes = store.DefaultManagerMaxPromptRunes
	}

	body := b.String()
	totalRunes := utf8.RuneCountInString(body) + utf8.RuneCountInString(footer)
	if totalRunes <= maxRunes {
		return body + footer
	}

	notice := "\n[truncated: context trimmed to fit maxPromptRunes]\n"
	budget := maxRunes - utf8.RuneCountInString(footer) - utf8.RuneCountInString(notice)
	if budget < 200 {
		budget = 200
	}
	trimmed := trimRunes(body, budget)
	return trimmed + notice + footer
}

func buildToolInstructions(runKind string, exploreBatchSize int) string {
	switch runKind {
	case RunKindInbound:
		return "\n## Instructions\nAddress the human's request. Use `iteration_propose_plan` to add/update tasks, dependencies, acceptance criteria, or direction (all changes go through plan review). Reply concisely.\n"
	case RunKindDecompose:
		return "\n## Instructions\nDecompose the full goal into a complete set of tasks with explicit dependencies and concrete acceptance criteria in ONE `iteration_propose_plan` call. Do not trickle tasks one by one.\n"
	case RunKindGoalCheck:
		return "\n## Instructions\nVerify whether the iteration goal is achieved using concrete accepted tasks and recorded artifacts, then call `iteration_assess_goal` with verifiable evidence. If evidence is missing, report `achieved: false`.\n"
	case RunKindExplore:
		return fmt.Sprintf("\n## Instructions\nFind up to %d valuable, non-duplicate tasks strictly within the allowed direction and scope, and submit them in ONE `iteration_propose_exploration` call. If nothing worthwhile remains, call with `noMoreWork: true`.\n", exploreBatchSize)
	default:
		return "\n## Instructions\nUse the bound iteration manager tools (`iteration_propose_plan`, `iteration_assess_goal`, `iteration_propose_exploration`) as appropriate.\n"
	}
}

func trimRunes(s string, max int) string {
	if max <= 0 {
		return ""
	}
	i := 0
	for idx := range s {
		if i == max {
			return s[:idx]
		}
		i++
	}
	return s
}
