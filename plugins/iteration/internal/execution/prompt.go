package execution

import (
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// BriefInput provides the structured sections assembled into a worker task brief.
type BriefInput struct {
	IterationID        string
	IterationTitle     string
	IterationDirection string
	TaskID             string
	TaskTitle          string
	TaskDescription    string
	RawRequest         string
	AcceptanceCriteria string
	AttemptNo          int
	WorkDir            string
	WorkspaceNotice    string
	PrereqBlock        string
	MemoryBlock        string
	ExtraBrief         string
	HumanHint          string
	ResultToolName     string
	MaxRunes           int
}

// BuiltPrompt is the assembled task brief and truncation metadata.
type BuiltPrompt struct {
	Text              string   `json:"text"`
	Runes             int      `json:"runes"`
	OriginalRunes     int      `json:"originalRunes"`
	Truncated         bool     `json:"truncated"`
	TruncatedSections []string `json:"truncatedSections,omitempty"`
}

type briefSection struct {
	name    string
	heading string
	body    string
	// trimOrder determines which sections are trimmed first when over budget (lower = trimmed first).
	trimOrder int
}

// BuildTaskBrief programmatically assembles a deterministic task brief within MaxRunes,
// marking any truncation explicitly and always preserving the result-submission contract.
func BuildTaskBrief(in BriefInput) BuiltPrompt {
	limit := in.MaxRunes
	if limit <= 0 {
		limit = DefaultMaxPromptRunes
	}
	if limit < MinPromptRunes {
		limit = MinPromptRunes
	}

	toolName := strings.TrimSpace(in.ResultToolName)
	if toolName == "" {
		toolName = ExposedSubmitResultToolName
	}

	var header strings.Builder
	fmt.Fprintf(&header, "# Task Brief\nIteration: %s", in.IterationID)
	if strings.TrimSpace(in.IterationTitle) != "" {
		fmt.Fprintf(&header, " (%s)", strings.TrimSpace(in.IterationTitle))
	}
	fmt.Fprintf(&header, "\nTask: %s — %s (attempt #%d)", in.TaskID, strings.TrimSpace(in.TaskTitle), in.AttemptNo)
	if strings.TrimSpace(in.WorkDir) != "" {
		fmt.Fprintf(&header, "\nWorking directory: %s", strings.TrimSpace(in.WorkDir))
		header.WriteString("\nIMPORTANT: Write all files and deliverables ONLY inside this working directory (never write to parent or external directories). Declare submitted artifacts using relative paths inside this working directory. Only files that are committed or declared as artifacts are kept: anything else may be deleted once the task is accepted.")
	}

	footer := fmt.Sprintf(
		"## Result Submission\nWhen finished, you MUST call the `%s` tool with `summary` and optional `artifactsJson` (JSON array of `{kind, relPath|commitSha|linkUrl, title}`) before ending your turn. Do not only reply in plain text without calling `%s`.",
		toolName, toolName,
	)

	var sections []briefSection
	if s := strings.TrimSpace(in.IterationDirection); s != "" {
		sections = append(sections, briefSection{name: "direction", heading: "## Iteration Direction", body: s, trimOrder: 3})
	}
	reqBody := strings.TrimSpace(in.TaskDescription)
	if raw := strings.TrimSpace(in.RawRequest); raw != "" && raw != reqBody {
		if reqBody == "" {
			reqBody = raw
		} else {
			reqBody = reqBody + "\n\nOriginal request:\n" + raw
		}
	}
	if reqBody != "" {
		sections = append(sections, briefSection{name: "requirements", heading: "## Task Requirements", body: reqBody, trimOrder: 4})
	}
	if s := strings.TrimSpace(in.AcceptanceCriteria); s != "" {
		sections = append(sections, briefSection{name: "acceptance_criteria", heading: "## Acceptance Criteria", body: s, trimOrder: 5})
	}
	if s := strings.TrimSpace(in.WorkspaceNotice); s != "" {
		sections = append(sections, briefSection{name: "workspace_rules", heading: "## Workspace Rules", body: s, trimOrder: 5})
	}
	if s := strings.TrimSpace(in.PrereqBlock); s != "" {
		sections = append(sections, briefSection{name: "prerequisites", heading: "## Prerequisite Outputs", body: s, trimOrder: 2})
	}
	if s := strings.TrimSpace(in.MemoryBlock); s != "" {
		sections = append(sections, briefSection{name: "memory", heading: "## Iteration Memory", body: s, trimOrder: 1})
	}
	if s := strings.TrimSpace(in.HumanHint); s != "" {
		sections = append(sections, briefSection{name: "human_hint", heading: store.HumanHintHeading, body: s, trimOrder: 6})
	}
	if s := strings.TrimSpace(in.ExtraBrief); s != "" {
		sections = append(sections, briefSection{name: "rework", heading: "## Rework Feedback & Guidance", body: s, trimOrder: 6})
	}

	render := func(secs []briefSection) string {
		parts := make([]string, 0, len(secs)+2)
		parts = append(parts, header.String())
		for _, sec := range secs {
			if sec.body == "" {
				continue
			}
			parts = append(parts, sec.heading+"\n"+sec.body)
		}
		parts = append(parts, footer)
		return strings.Join(parts, "\n\n")
	}

	full := render(sections)
	origRunes := utf8.RuneCountInString(full)
	if origRunes <= limit {
		return BuiltPrompt{
			Text:          full,
			Runes:         origRunes,
			OriginalRunes: origRunes,
			Truncated:     false,
		}
	}

	// Trim sections in ascending trimOrder until within budget.
	trimmed := make([]briefSection, len(sections))
	copy(trimmed, sections)
	var truncatedNames []string
	truncatedSet := make(map[string]bool)

	for order := 1; order <= 5; order++ {
		curText := render(trimmed)
		excess := utf8.RuneCountInString(curText) - limit
		if excess <= 0 {
			break
		}
		for i := range trimmed {
			if trimmed[i].trimOrder != order || trimmed[i].body == "" {
				continue
			}
			bodyRunes := utf8.RuneCountInString(trimmed[i].body)
			note := fmt.Sprintf("\n[truncated: %s original %d chars, prompt limit %d chars]", trimmed[i].name, bodyRunes, limit)
			noteRunes := utf8.RuneCountInString(note)
			keep := bodyRunes - excess - noteRunes
			if keep < 0 {
				keep = 0
			}
			if keep == 0 {
				trimmed[i].body = strings.TrimSpace(note)
			} else {
				trimmed[i].body = truncateRunes(trimmed[i].body, keep) + note
			}
			if !truncatedSet[trimmed[i].name] {
				truncatedSet[trimmed[i].name] = true
				truncatedNames = append(truncatedNames, trimmed[i].name)
			}
			curText = render(trimmed)
			excess = utf8.RuneCountInString(curText) - limit
			if excess <= 0 {
				break
			}
		}
	}

	finalText := render(trimmed)
	finalRunes := utf8.RuneCountInString(finalText)
	if finalRunes > limit {
		// Last-resort hard cap while keeping the footer visible.
		marker := fmt.Sprintf("\n\n[truncated: original %d chars, limit %d chars]\n\n", origRunes, limit)
		avail := limit - utf8.RuneCountInString(footer) - utf8.RuneCountInString(marker)
		if avail < 0 {
			avail = 0
		}
		finalText = truncateRunes(finalText, avail) + marker + footer
		finalRunes = utf8.RuneCountInString(finalText)
		if len(truncatedNames) == 0 {
			truncatedNames = append(truncatedNames, "brief")
		}
	}

	return BuiltPrompt{
		Text:              finalText,
		Runes:             finalRunes,
		OriginalRunes:     origRunes,
		Truncated:         true,
		TruncatedSections: truncatedNames,
	}
}

// WithNotSurplus adds to what a worker is told on rework that it does not delete what is not its own.
func WithNotSurplus(extraBrief, baseCommit string) string {
	if strings.TrimSpace(extraBrief) == "" {
		return extraBrief
	}
	since := ""
	if base := strings.TrimSpace(baseCommit); base != "" {
		since = fmt.Sprintf(" (this task began from commit %s; `git ls-tree -r --name-only %s` lists what was there)", base, base)
	}
	return strings.TrimSpace(extraBrief) + "\n\nFiles that were there before this task began" + since + ", and results of other tasks that were accepted, are not surplus output of this task. Do not delete or undo them, even if a finding above asks for it, unless the task requirements themselves say that they are to be deleted."
}

func truncateRunes(s string, maxRunes int) string {
	if maxRunes <= 0 {
		return ""
	}
	count := 0
	for idx := range s {
		if count == maxRunes {
			return s[:idx]
		}
		count++
	}
	return s
}
