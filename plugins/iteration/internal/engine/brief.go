package engine

import (
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

const (
	verdictPass   = "pass"
	verdictReject = "reject"
)

// inlineReply is how much of a reply a message carries itself; the rest is read from where it was written.
const inlineReply = 2000

// Brief is the message that hands a task to its executor: what the person asked for, in their words, what its
// prerequisites delivered, and where the work is collected from. It names no tool and asks for no format.
func Brief(it store.Iteration, t store.Task, run store.Run) string {
	var b strings.Builder
	writeTask(&b, t)
	if d := strings.TrimSpace(it.Config.Direction); d != "" {
		b.WriteString("\n\nThe iteration's direction:\n" + d)
	}
	if m := strings.TrimSpace(it.Config.Method); m != "" {
		b.WriteString("\n\nHow the person wants it done:\n" + m)
	}
	writeInputs(&b, run.Input.Inputs)
	writePlace(&b, it, run)
	writeBefore(&b, run)
	return b.String()
}

// writeBefore says what happened to the task before this run, when it is not the first: the last attempt ended in
// an error, or another agent had it.
func writeBefore(b *strings.Builder, run store.Run) {
	if p := run.Input.Prev; p != "" {
		fmt.Fprintf(b, "\n\nAgent %s worked on this task before you; what it did is still where you are.", p)
	}
	if a := run.Input.After; a != "" {
		fmt.Fprintf(b, "\n\nThe previous attempt at this task ended with an error: %s. What it did is still where you are.", clip(a, 500))
	}
}

// ResumeNote goes to a session that was stopped by a pause, once its iteration goes on.
func ResumeNote() string {
	return "This task was paused while you worked on it, and goes on now. Carry on where you left off."
}

func writeTask(b *strings.Builder, t store.Task) {
	b.WriteString(strings.TrimSpace(t.Spec.Title))
	if body := strings.TrimSpace(t.Spec.Body); body != "" {
		b.WriteString("\n\n" + body)
	}
	if c := strings.TrimSpace(t.Spec.Criteria); c != "" {
		b.WriteString("\n\nDone when:\n" + c)
	}
}

func writePlace(b *strings.Builder, it store.Iteration, run store.Run) {
	in := run.Input
	switch it.Config.Workspace {
	case WorkspaceDir:
		fmt.Fprintf(b, "\n\nWork in %s and leave your files there: it is a directory of this task's own, and what is in it when you finish is collected as this task's result.", in.Cwd)
		return
	case WorkspaceShared:
		fmt.Fprintf(b, "\n\nWork in %s: it is a directory the tasks of this iteration share, and the files you change there are collected as this task's result.", in.Cwd)
		return
	case WorkspaceText:
		return
	}
	if in.Worktree == "" {
		return
	}
	from := it.Config.TargetBranch
	if in.BaseFrom != "" && in.BaseFrom != from {
		from = fmt.Sprintf("%s (work taken in that %s does not have yet)", in.BaseFrom, it.Config.TargetBranch)
	}
	fmt.Fprintf(b, "\n\nMake your changes in %s and commit them there: it is a git worktree on branch %s, started from %s at %s. "+
		"What is committed on that branch when you finish is what goes into %s.",
		in.Cwd, in.Branch, from, short(in.BaseOID), it.Config.TargetBranch)
}

func writeInputs(b *strings.Builder, inputs []store.InputRef) {
	if len(inputs) == 0 {
		return
	}
	b.WriteString("\n\nThis task comes after:")
	for _, in := range inputs {
		fmt.Fprintf(b, "\n- %s %q, version %d", in.Task, in.Title, in.Rev)
		if in.Head != "" {
			fmt.Fprintf(b, ": its commits up to %s, changing %s, are in your starting point", short(in.Head), in.Files)
		}
		if in.Place != "" {
			fmt.Fprintf(b, ": its files, %s, are saved in %s", in.Files, in.Place)
		}
		if in.Said != "" {
			b.WriteString(". Its executor said:\n" + indent(in.Said))
			if in.Note != "" {
				b.WriteString("\n  … the whole of it is in " + in.Note)
			}
		}
	}
}

func indent(s string) string { return "  " + strings.ReplaceAll(strings.TrimSpace(s), "\n", "\n  ") }

// ReworkBrief goes to the session that made a version, when that version was sent back: who sent it, their words
// as they wrote them, and where the work goes on.
func ReworkBrief(it store.Iteration, t store.Task, run store.Run) string {
	r := run.Input.Return
	var b strings.Builder
	fmt.Fprintf(&b, "Version %d of this task was sent back by %s:\n\n%s\n\nThe task: ", r.Rev, who(r.By), strings.TrimSpace(r.Text))
	writeTask(&b, t)
	if in := run.Input; in.Worktree != "" && it.Config.Workspace == WorkspaceWorktree {
		fmt.Fprintf(&b, "\n\nYour work is still in %s on branch %s: make the changes there and commit them. What is committed there when you finish is what goes into %s.",
			in.Cwd, in.Branch, it.Config.TargetBranch)
	} else if in.Cwd != "" && it.Config.Workspace != WorkspaceText {
		fmt.Fprintf(&b, "\n\nYour work is still in %s: make the changes there.", in.Cwd)
	}
	return b.String()
}

func who(a store.ActorRef) string {
	switch a.Kind {
	case string(ActorHuman):
		return a.ID
	case string(ActorAgent):
		if a.Agent != "" {
			return "agent " + a.Agent
		}
		return "an agent"
	}
	return a.Kind + " " + a.ID
}

var gapWords = map[string]string{
	GapUncommitted:      "the executor's worktree had changes that were not committed; they are not part of this version",
	GapNothingDelivered: "there is neither a commit nor a reply",
	GapReplyUnavailable: "the gateway could not give the executor's reply",
	GapReplyTruncated:   "the gateway gave only the first part of the executor's reply",
	GapNoCommits:        "there is no commit, only the executor's reply",
	GapFilesIncomplete:  "the directory holds more files than were looked at, so not every change may be listed",
	GapSharedOverlap:    "another task's session worked in the shared directory at the same time; not every change listed is this task's",
}

// ReviewBrief asks a reviewer for a verdict on one version: the person's requirements, what the version is and
// where to look at it, and what is known to be missing. The executor's own account of its work is not in it; when
// the version is a reply and no commit, that reply is the work itself.
func ReviewBrief(it store.Iteration, t store.Task, run store.Run, out store.Output, body string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "Review version %d of a task of the iteration %q, and give your verdict.\n\nThe task:\n", out.Rev, it.Config.Title)
	writeTask(&b, t)
	if d := strings.TrimSpace(it.Config.Direction); d != "" {
		b.WriteString("\n\nThe iteration's direction:\n" + d)
	}
	b.WriteString("\n\nWhat there is to look at:")
	g := out.Manifest.Git
	f := out.Manifest.Files
	switch {
	case f != nil && f.ChangedTotal+f.RemovedTotal > 0:
		writeFiles(&b, f)
	case g != nil && g.Commits > 0:
		fmt.Fprintf(&b, "\n%d commit(s) on branch %s, from %s to %s, changing %d file(s): %s.", g.Commits, g.Branch, short(g.Base), short(g.Head),
			g.FilesTotal, list(g.Files, g.FilesTotal, 50))
		if run.Input.Cwd != "" {
			fmt.Fprintf(&b, "\nThat commit is checked out, detached, at %s to look at; what you change there goes nowhere.", run.Input.Cwd)
		}
	default:
		if g != nil && run.Input.Cwd != "" {
			fmt.Fprintf(&b, "\nNo commit: the branch is where it started, %s, checked out at %s to look at.", short(g.Base), run.Input.Cwd)
		}
		writeReply(&b, out, body)
	}
	if g != nil && g.DirtyTotal > 0 {
		fmt.Fprintf(&b, "\nNot committed in the executor's worktree: %s.", list(g.Dirty, g.DirtyTotal, 20))
	}
	for _, gap := range out.Manifest.Gaps {
		if w, ok := gapWords[gap]; ok {
			b.WriteString("\nMissing: " + w + ".")
		}
	}
	fmt.Fprintf(&b, "\n\nGive your verdict with the verify tool: pass or reject, with its basis: what you checked and what it showed, "+
		"or for a reject what is wrong. It is for version %d only.", out.Rev)
	return b.String()
}

func writeFiles(b *strings.Builder, f *store.FileFacts) {
	paths := make([]string, len(f.Changed))
	for i, c := range f.Changed {
		paths[i] = c.Path
	}
	if f.ChangedTotal > 0 {
		fmt.Fprintf(b, "\n%d file(s) new or changed in %s, saved as they were in %s: %s.", f.ChangedTotal, f.Dir, f.Place, list(paths, f.ChangedTotal, 50))
	}
	if f.RemovedTotal > 0 {
		fmt.Fprintf(b, "\nGone from %s: %s.", f.Dir, list(f.Removed, f.RemovedTotal, 20))
	}
	if f.Place != "" {
		fmt.Fprintf(b, "\nLook at them in %s; what you change there goes nowhere.", f.Place)
	}
}

func writeReply(b *strings.Builder, out store.Output, body string) {
	switch out.Manifest.Reply.Status {
	case "empty":
		b.WriteString("\nThe executor's reply is empty.")
		return
	case "unavailable":
		b.WriteString("\nThe gateway could not give the executor's reply.")
		return
	case "none":
		return
	}
	b.WriteString("\nThe work is the executor's reply")
	if out.Manifest.Reply.Status == "truncated" {
		fmt.Fprintf(b, " (the gateway gave its first %d characters only)", out.Manifest.Reply.Chars)
	}
	b.WriteString(":\n\n" + strings.TrimSpace(body))
}

func list(items []string, total, n int) string {
	if len(items) > n {
		items = items[:n]
	}
	s := strings.Join(items, ", ")
	if total > len(items) {
		s += fmt.Sprintf(" and %d more", total-len(items))
	}
	return s
}

func short(oid string) string {
	if len(oid) > 12 {
		return oid[:12]
	}
	return oid
}
