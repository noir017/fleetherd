package verification

import (
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// BriefInput provides the clean, isolated inputs for a verification reviewer session.
// By design, it NEVER accepts worker summaries, worker chat logs, or worker commentary.
type BriefInput struct {
	IterationID          string
	IterationTitle       string
	IterationDirection   string
	UnifiedRequirements  string
	TaskID               string
	TaskTitle            string
	TaskDescription      string
	RawRequest           string
	AcceptanceCriteria   string
	HumanHint            string
	AttemptNo            int
	VerificationNo       int
	WorkDir              string
	WorkspaceChanges     string
	BaseCommit           string
	RecheckNote          string
	Artifacts            []ArtifactSnapshotEntry
	ArtifactManifestHash string
	VerdictToolName      string
	MaxRunes             int
}

// BuiltPrompt is the assembled verification brief and truncation metadata.
type BuiltPrompt struct {
	Text              string   `json:"text"`
	Runes             int      `json:"runes"`
	OriginalRunes     int      `json:"originalRunes"`
	Truncated         bool     `json:"truncated"`
	TruncatedSections []string `json:"truncatedSections,omitempty"`
}

type briefSection struct {
	name      string
	heading   string
	body      string
	trimOrder int
}

// BuildVerificationBrief assembles a clean-session reviewer brief containing ONLY:
// requirements, acceptance criteria, unified standards, and the actual artifact manifest.
func BuildVerificationBrief(in BriefInput) BuiltPrompt {
	limit := in.MaxRunes
	if limit <= 0 {
		limit = DefaultMaxPromptRunes
	}
	if limit < MinPromptRunes {
		limit = MinPromptRunes
	}

	toolName := strings.TrimSpace(in.VerdictToolName)
	if toolName == "" {
		toolName = ExposedSubmitVerificationToolName
	}

	var header strings.Builder
	fmt.Fprintf(&header, "# Independent Verification Brief\nIteration: %s", in.IterationID)
	if strings.TrimSpace(in.IterationTitle) != "" {
		fmt.Fprintf(&header, " (%s)", strings.TrimSpace(in.IterationTitle))
	}
	fmt.Fprintf(&header, "\nTask: %s — %s (attempt #%d, verification #%d)", in.TaskID, strings.TrimSpace(in.TaskTitle), in.AttemptNo, in.VerificationNo)
	if strings.TrimSpace(in.WorkDir) != "" {
		fmt.Fprintf(&header, "\nWorking directory: %s", strings.TrimSpace(in.WorkDir))
		header.WriteString("\nIMPORTANT: Verify that all deliverables reside inside this working directory and do not write files outside this working directory.")
	}
	if strings.TrimSpace(in.ArtifactManifestHash) != "" {
		fmt.Fprintf(&header, "\nArtifact manifest version: %s", strings.TrimSpace(in.ArtifactManifestHash))
	}
	header.WriteString("\n\nYou are an independent reviewer in a clean session. Inspect the actual artifacts directly against the requirements and acceptance criteria.")

	footer := fmt.Sprintf(
		"## Verdict Submission\nWhen done, you MUST call `%s` with `verdict` (`pass` or `reject`), `summary`, and for `pass` a non-empty `evidenceJson` array of verifiable evidence (`kind`: `command|test_result|artifact_check|file_excerpt|link`, concrete anchor, and `summary`). A `pass` without verifiable evidence will be rejected. If you recommend human confirmation during acceptance, set `requestHumanAccept: true` with `humanAcceptReason`.",
		toolName,
	)

	var sections []briefSection
	if s := strings.TrimSpace(in.IterationDirection); s != "" {
		sections = append(sections, briefSection{name: "direction", heading: "## Iteration Direction", body: s, trimOrder: 1})
	}
	if s := strings.TrimSpace(in.UnifiedRequirements); s != "" {
		sections = append(sections, briefSection{name: "unified_requirements", heading: "## Unified Verification Requirements", body: s, trimOrder: 2})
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
		sections = append(sections, briefSection{name: "requirements", heading: "## Task Requirements", body: reqBody, trimOrder: 3})
	}
	if s := strings.TrimSpace(in.AcceptanceCriteria); s != "" {
		sections = append(sections, briefSection{name: "acceptance_criteria", heading: "## Acceptance Criteria", body: s, trimOrder: 5})
	}
	if s := strings.TrimSpace(in.RecheckNote); s != "" {
		sections = append(sections, briefSection{name: "recheck", heading: "## Why This Is Verified Again", body: s, trimOrder: 5})
	}
	if s := strings.TrimSpace(in.HumanHint); s != "" {
		sections = append(sections, briefSection{name: "human_hint", heading: store.HumanHintHeading, body: s, trimOrder: 6})
	}
	sections = append(sections, briefSection{name: "not_surplus", heading: "## What Was There Before", body: notSurplus(in.BaseCommit), trimOrder: 6})
	if s := strings.TrimSpace(in.WorkspaceChanges); s != "" {
		sections = append(sections, briefSection{name: "workspace_changes", heading: "## Shared-Directory File Changes", body: s, trimOrder: 4})
	}
	sections = append(sections, briefSection{
		name:      "artifacts",
		heading:   "## Actual Artifacts To Verify",
		body:      formatArtifactManifest(in.Artifacts),
		trimOrder: 4,
	})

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

// notSurplus keeps a reviewer from having the project's own files, or what other tasks made, deleted as surplus.
func notSurplus(baseCommit string) string {
	since := ""
	if base := strings.TrimSpace(baseCommit); base != "" {
		since = fmt.Sprintf("This task began from commit %s: `git ls-tree -r --name-only %s` lists what was there, `git diff %s` shows what changed since.\n", base, base, base)
	}
	return since + "Files that were there before this task began, and results of other tasks that were accepted, are not surplus output of this task, whatever the criteria say about the project as a whole. Do not reject because of them and do not ask for them to be deleted or undone, unless the task requirements themselves say that they are to be deleted."
}

func formatArtifactManifest(entries []ArtifactSnapshotEntry) string {
	if len(entries) == 0 {
		return "(no registered artifacts for this attempt; inspect the working directory directly)"
	}
	var b strings.Builder
	for _, e := range entries {
		fmt.Fprintf(&b, "- [%s] kind=%s", e.RefID, e.Kind)
		if e.Title != "" {
			fmt.Fprintf(&b, " title=%q", e.Title)
		}
		if e.RelPath != "" {
			fmt.Fprintf(&b, " path=%s", e.RelPath)
		}
		if e.CommitSHA != "" {
			fmt.Fprintf(&b, " commit=%s", e.CommitSHA)
		}
		if e.LinkURL != "" {
			fmt.Fprintf(&b, " url=%s", e.LinkURL)
		}
		if e.Digest != "" {
			short := e.Digest
			if len(short) > 16 {
				short = short[:16]
			}
			fmt.Fprintf(&b, " digest=%s", short)
		}
		if e.SizeBytes > 0 {
			fmt.Fprintf(&b, " size=%dB", e.SizeBytes)
		}
		b.WriteByte('\n')
	}
	return strings.TrimRight(b.String(), "\n")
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
