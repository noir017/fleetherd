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

// inlineRejections is the rune budget for carrying earlier rejection reasons inline; the latest rejection is always
// given in full, and older ones that exceed this budget are omitted with a pointer to where they can be read.
const inlineRejections = 4000

// effectiveMethod returns the task's method override when set, otherwise the iteration's default method.
func effectiveMethod(c store.Config, t store.Task) string {
	if m := strings.TrimSpace(t.Spec.Method); m != "" {
		return m
	}
	return strings.TrimSpace(c.Method)
}

// runMethod returns the method frozen on a planned run, falling back to effectiveMethod for unplanned/legacy runs.
func runMethod(it store.Iteration, t store.Task, run store.Run) string {
	if run.ID != "" {
		return strings.TrimSpace(run.Input.Method)
	}
	return effectiveMethod(it.Config, t)
}

// Brief is the message that hands a task to its executor: what the person asked for, in their words, what its
// prerequisites delivered, and where the work is collected from. It names no tool and asks for no format.
func Brief(it store.Iteration, t store.Task, run store.Run) string {
	var b strings.Builder
	writeTask(&b, t)
	if d := strings.TrimSpace(it.Config.Direction); d != "" {
		b.WriteString("\n\nThe iteration's direction:\n" + d)
	}
	if m := runMethod(it, t, run); m != "" {
		b.WriteString("\n\nHow the person wants it done:\n" + m)
	}
	writeInputs(&b, run.Input.Inputs)
	writePlace(&b, it, run)
	if f := run.Input.Failed; f != nil {
		if f.Unavailable {
			fmt.Fprintf(&b, "\n\nAn earlier session of agent %s on this task was interrupted because the agent was temporarily unavailable (%s). Continue from where it left off.", f.Agent, f.Error)
		} else {
			fmt.Fprintf(&b, "\n\nAn earlier session of agent %s on this task ended with an error: %s.", f.Agent, f.Error)
		}
		if run.Input.Cwd != "" {
			fmt.Fprintf(&b, " What it did is still in %s.", run.Input.Cwd)
		}
	}
	return b.String()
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
	if s := placeLine(it, run); s != "" {
		b.WriteString("\n\n" + s)
	}
}

// placeLine says where a session is to work, or to look: it runs in the project's root, so every message to it,
// a pointer to a message written to a file included, names the place.
func placeLine(it store.Iteration, run store.Run) string {
	in := run.Input
	switch {
	case in.Cwd == "":
		return ""
	case run.Role == store.RoleReview:
		return fmt.Sprintf("The version to review is checked out, detached, at %s to look at; what you change there goes nowhere.", in.Cwd)
	case in.Worktree == "":
		return ""
	case in.Conflict != nil:
		return fmt.Sprintf("Resolve the merge conflict in %s on branch %s and commit the result so it merges cleanly into %s.",
			in.Cwd, in.Branch, in.Conflict.Target)
	case in.Return != nil:
		return fmt.Sprintf("Your work is still in %s on branch %s: make the changes there and commit them. What is committed there when you finish is what goes into %s.",
			in.Cwd, in.Branch, it.Config.TargetBranch)
	}
	from := it.Config.TargetBranch
	if in.BaseFrom != "" && in.BaseFrom != from {
		from = fmt.Sprintf("%s (work taken in that %s does not have yet)", in.BaseFrom, it.Config.TargetBranch)
	}
	return fmt.Sprintf("Make your changes in %s and commit them there: it is a git worktree on branch %s, started from %s at %s. "+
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
	if m := runMethod(it, t, run); m != "" {
		b.WriteString("\n\nHow the person wants it done:\n" + m)
	}
	writePlace(&b, it, run)
	return b.String()
}

// ConflictBrief tells an executor that its accepted version hit a merge conflict and gives it the branches,
// commits, worktree, conflicting files and delivery target so it can resolve the conflict as it sees fit.
func ConflictBrief(it store.Iteration, t store.Task, run store.Run) string {
	c := run.Input.Conflict
	var b strings.Builder
	if c.Fallback {
		fmt.Fprintf(&b, "Version %d of this task could not be merged onto the iteration's fallback branch %s (at %s) because of a merge conflict.",
			t.OutputRev, c.Target, short(c.TargetAt))
	} else {
		fmt.Fprintf(&b, "Version %d of this task could not be merged into %s (at %s) because of a merge conflict.",
			t.OutputRev, c.Target, short(c.TargetAt))
	}
	writeConflictDetails(&b, c, run)
	wt := firstNonEmpty(c.Worktree, run.Input.Cwd)
	br := firstNonEmpty(c.Source, run.Input.Branch)
	fmt.Fprintf(&b, "\n\nResolve the conflict in %s on branch %s and commit the result so it merges cleanly into %s.", wt, br, c.Target)
	if f := run.Input.Failed; f != nil {
		fmt.Fprintf(&b, "\n\nAn earlier session of agent %s on this task ended with an error: %s.", f.Agent, f.Error)
	}
	b.WriteString("\n\nThe task:\n")
	writeTask(&b, t)
	return b.String()
}

// LandingConflictBrief asks an executor to resolve a merge conflict when bringing the iteration's fallback branch
// back into the target branch.
func LandingConflictBrief(it store.Iteration, run store.Run) string {
	c := run.Input.Conflict
	var b strings.Builder
	fmt.Fprintf(&b, "The iteration's fallback branch %s (at %s) could not be merged back into %s (at %s) because of a merge conflict.",
		c.Source, short(c.SourceAt), c.Target, short(c.TargetAt))
	writeConflictDetails(&b, c, run)
	wt := firstNonEmpty(c.Worktree, run.Input.Cwd)
	fmt.Fprintf(&b, "\n\nResolve the conflict in %s on branch %s and commit the result so %s can merge cleanly into %s. Leave the repository's main checkout untouched.",
		wt, c.Source, c.Source, c.Target)
	if f := run.Input.Failed; f != nil {
		fmt.Fprintf(&b, "\n\nAn earlier session of agent %s ended with an error: %s.", f.Agent, f.Error)
	}
	return b.String()
}

func writeConflictDetails(b *strings.Builder, c *store.Conflict, run store.Run) {
	b.WriteString("\n\nMerge conflict details:")
	fmt.Fprintf(b, "\n- Source branch: %s (commit %s)", firstNonEmpty(c.Source, run.Input.Branch), short(c.SourceAt))
	fmt.Fprintf(b, "\n- Target branch: %s (commit %s)", c.Target, short(c.TargetAt))
	if c.Goal != "" && c.Goal != c.Target {
		fmt.Fprintf(b, "\n- Delivery goal: %s", c.Goal)
	}
	if wt := firstNonEmpty(c.Worktree, run.Input.Cwd); wt != "" {
		fmt.Fprintf(b, "\n- Worktree: %s", wt)
	}
	if len(c.Files) > 0 {
		fmt.Fprintf(b, "\n- Conflicting files: %s", strings.Join(c.Files, ", "))
	}
	if strings.TrimSpace(c.Error) != "" {
		fmt.Fprintf(b, "\n- Git output:\n%s", indent(c.Error))
	}
}

// CheckFailedBrief tells an executor that its accepted version failed a pre-merge check command on the actual
// candidate commit and gives it the command, exit code, output, branches and worktree to fix it.
func CheckFailedBrief(it store.Iteration, t store.Task, run store.Run) string {
	cf := run.Input.CheckFailure
	var b strings.Builder
	if cf.Fallback {
		fmt.Fprintf(&b, "Version %d of this task failed a pre-merge check when merging onto the iteration's fallback branch %s (at %s).",
			t.OutputRev, cf.Target, short(cf.TargetAt))
	} else {
		fmt.Fprintf(&b, "Version %d of this task failed a pre-merge check on the candidate commit for %s (at %s).",
			t.OutputRev, cf.Target, short(cf.TargetAt))
	}
	writeCheckFailureDetails(&b, cf, run)
	wt := firstNonEmpty(cf.Worktree, run.Input.Cwd)
	br := firstNonEmpty(cf.Source, run.Input.Branch)
	fmt.Fprintf(&b, "\n\nFix the issue in %s on branch %s (syncing with %s if needed) and commit the fix so the pre-merge check passes on the merged result.", wt, br, cf.Target)
	if f := run.Input.Failed; f != nil {
		fmt.Fprintf(&b, "\n\nAn earlier session of agent %s on this task ended with an error: %s.", f.Agent, f.Error)
	}
	b.WriteString("\n\nThe task:\n")
	writeTask(&b, t)
	return b.String()
}

// LandingCheckFailedBrief asks an executor to fix a pre-merge check failure when bringing the iteration's fallback
// branch back into the target branch.
func LandingCheckFailedBrief(it store.Iteration, run store.Run) string {
	cf := run.Input.CheckFailure
	var b strings.Builder
	fmt.Fprintf(&b, "The iteration's fallback branch %s (at %s) failed a pre-merge check when merging back into %s (at %s).",
		cf.Source, short(cf.SourceAt), cf.Target, short(cf.TargetAt))
	writeCheckFailureDetails(&b, cf, run)
	wt := firstNonEmpty(cf.Worktree, run.Input.Cwd)
	fmt.Fprintf(&b, "\n\nFix the issue in %s on branch %s and commit the result so %s passes the pre-merge check when merged into %s. Leave the repository's main checkout untouched.",
		wt, cf.Source, cf.Source, cf.Target)
	if f := run.Input.Failed; f != nil {
		fmt.Fprintf(&b, "\n\nAn earlier session of agent %s ended with an error: %s.", f.Agent, f.Error)
	}
	return b.String()
}

func writeCheckFailureDetails(b *strings.Builder, cf *store.CheckFailure, run store.Run) {
	b.WriteString("\n\nPre-merge check failure details:")
	fmt.Fprintf(b, "\n- Command: %s", cf.Command)
	if cf.ExitCode != nil {
		fmt.Fprintf(b, "\n- Exit code: %d", *cf.ExitCode)
	}
	if cf.Candidate != "" {
		fmt.Fprintf(b, "\n- Candidate commit: %s", short(cf.Candidate))
	}
	fmt.Fprintf(b, "\n- Source branch: %s (commit %s)", firstNonEmpty(cf.Source, run.Input.Branch), short(cf.SourceAt))
	fmt.Fprintf(b, "\n- Target branch: %s (commit %s)", cf.Target, short(cf.TargetAt))
	if cf.Goal != "" && cf.Goal != cf.Target {
		fmt.Fprintf(b, "\n- Delivery goal: %s", cf.Goal)
	}
	if wt := firstNonEmpty(cf.Worktree, run.Input.Cwd); wt != "" {
		fmt.Fprintf(b, "\n- Worktree: %s", wt)
	}
	if strings.TrimSpace(cf.Output) != "" {
		note := ""
		if cf.Truncated {
			note = " (truncated)"
		}
		fmt.Fprintf(b, "\n- Check output%s:\n%s", note, indent(cf.Output))
	}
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
}

// ReviewContext carries optional task history for ReviewBrief when reviewing version 2 or later.
type ReviewContext struct {
	Prior          []store.Output
	RejectionsNote string
}

type priorRejection struct {
	Rev     int
	SpecRev int
	By      store.ActorRef
	Source  string
	Text    string
}

// ReviewBrief asks a reviewer for a verdict on one version: the person's requirements, what the version is and
// where to look at it, the executor's reply, what is known to be missing, and (from version 2 on) prior rejection
// reasons and whether there are new commits since the previous version.
func ReviewBrief(it store.Iteration, t store.Task, run store.Run, out store.Output, body string, extra ...ReviewContext) string {
	var rc ReviewContext
	if len(extra) > 0 {
		rc = extra[0]
	}
	var b strings.Builder
	fmt.Fprintf(&b, "Review version %d of a task of the iteration %q, and give your verdict.\n\nThe task:\n", out.Rev, it.Config.Title)
	writeTask(&b, t)
	if d := strings.TrimSpace(it.Config.Direction); d != "" {
		b.WriteString("\n\nThe iteration's direction:\n" + d)
	}
	if out.Rev > 1 {
		writePriorRejections(&b, it, t, out, rc)
	}
	b.WriteString("\n\nWhat there is to look at:")
	g := out.Manifest.Git
	hasCommits := g != nil && g.Commits > 0
	switch {
	case hasCommits:
		fmt.Fprintf(&b, "\n%d commit(s) on branch %s, from %s to %s, changing %d file(s): %s.", g.Commits, g.Branch, short(g.Base), short(g.Head),
			g.FilesTotal, list(g.Files, g.FilesTotal, 50))
		if run.Input.Cwd != "" {
			fmt.Fprintf(&b, "\nThat commit is checked out, detached, at %s to look at; what you change there goes nowhere.", run.Input.Cwd)
		}
	default:
		if g != nil && run.Input.Cwd != "" {
			fmt.Fprintf(&b, "\nNo commit: the branch is where it started, %s, checked out at %s to look at.", short(g.Base), run.Input.Cwd)
		}
	}
	if out.Rev > 1 {
		writeCommitDelta(&b, out, rc.Prior)
	}
	if g != nil && g.DirtyTotal > 0 {
		fmt.Fprintf(&b, "\nNot committed in the executor's worktree: %s.", list(g.Dirty, g.DirtyTotal, 20))
	}
	for _, gap := range out.Manifest.Gaps {
		if w, ok := gapWords[gap]; ok {
			b.WriteString("\nMissing: " + w + ".")
		}
	}
	writeReply(&b, out, body, hasCommits)
	fmt.Fprintf(&b, "\n\nGive your verdict with the verify tool: pass or reject, with its basis: what you checked and what it showed, "+
		"or for a reject what is wrong. It is for version %d only.", out.Rev)
	return b.String()
}

func collectPriorRejections(prior []store.Output) []priorRejection {
	var out []priorRejection
	for _, o := range prior {
		if v := o.Review; v != nil && v.Decision == verdictReject {
			out = append(out, priorRejection{Rev: o.Rev, SpecRev: o.SpecRev, By: v.By, Source: "review", Text: strings.TrimSpace(v.Basis)})
		}
		if a := o.Acceptance; a != nil && a.Decision == store.Rejected {
			out = append(out, priorRejection{Rev: o.Rev, SpecRev: o.SpecRev, By: a.By, Source: "acceptance", Text: strings.TrimSpace(a.Reason)})
		}
	}
	return out
}

func selectRejections(all []priorRejection, budget int) (included, omitted []priorRejection) {
	if len(all) == 0 {
		return nil, nil
	}
	used := len([]rune(all[len(all)-1].Text))
	start := len(all) - 1
	for i := len(all) - 2; i >= 0; i-- {
		n := len([]rune(all[i].Text))
		if used+n > budget {
			break
		}
		used += n
		start = i
	}
	return all[start:], all[:start]
}

func writeRejectionEntry(b *strings.Builder, t store.Task, r priorRejection) {
	action := "sent back by"
	if r.Source == "review" {
		action = "rejected in review by"
	}
	note := ""
	if r.SpecRev > 0 && t.SpecRev > 0 && r.SpecRev != t.SpecRev {
		note = " (task requirements changed since this version)"
	}
	text := r.Text
	if text == "" {
		text = "(no reason given)"
	}
	fmt.Fprintf(b, "\n- Version %d, %s %s%s:\n%s", r.Rev, action, who(r.By), note, indent(text))
}

func formatRejectionsDoc(t store.Task, all []priorRejection) string {
	var b strings.Builder
	fmt.Fprintf(&b, "Prior rejections for task %s (%s):", t.ID, strings.TrimSpace(t.Spec.Title))
	for _, r := range all {
		writeRejectionEntry(&b, t, r)
	}
	return b.String()
}

func writePriorRejections(b *strings.Builder, it store.Iteration, t store.Task, out store.Output, rc ReviewContext) {
	all := collectPriorRejections(rc.Prior)
	if len(all) == 0 {
		if out.SpecRev > 0 && t.SpecRev > 0 && out.SpecRev != t.SpecRev {
			fmt.Fprintf(b, "\n\nNote: the task requirements changed after version %d was started.", out.Rev)
		}
		return
	}
	included, omitted := selectRejections(all, inlineRejections)
	b.WriteString("\n\nWhy earlier version(s) were sent back:")
	if len(omitted) > 0 {
		revs := make([]string, 0, len(omitted))
		for _, r := range omitted {
			revs = append(revs, fmt.Sprintf("version %d", r.Rev))
		}
		if rc.RejectionsNote != "" {
			fmt.Fprintf(b, "\nEarlier rejection(s) (%s) are omitted for length; read them in %s or via `iterations view %s %s`.",
				strings.Join(revs, ", "), rc.RejectionsNote, it.ID, t.ID)
		} else {
			fmt.Fprintf(b, "\nEarlier rejection(s) (%s) are omitted for length; check them via `iterations view %s %s`.",
				strings.Join(revs, ", "), it.ID, t.ID)
		}
	}
	for _, r := range included {
		writeRejectionEntry(b, t, r)
	}
	if out.SpecRev > 0 && t.SpecRev > 0 && out.SpecRev != t.SpecRev {
		fmt.Fprintf(b, "\nNote: the task requirements changed after version %d was started.", out.Rev)
	}
}

func writeCommitDelta(b *strings.Builder, out store.Output, prior []store.Output) {
	if len(prior) == 0 || out.Manifest.Git == nil || out.Manifest.Git.Head == "" {
		return
	}
	prev := prior[len(prior)-1]
	if prev.Manifest.Git == nil || prev.Manifest.Git.Head == "" {
		return
	}
	if out.Manifest.Git.Head == prev.Manifest.Git.Head {
		fmt.Fprintf(b, "\nNo new commits since version %d (still at %s).", prev.Rev, short(out.Manifest.Git.Head))
		return
	}
	fmt.Fprintf(b, "\nNew commits since version %d: from %s to %s.", prev.Rev, short(prev.Manifest.Git.Head), short(out.Manifest.Git.Head))
}

func writeReply(b *strings.Builder, out store.Output, body string, hasCommits bool) {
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
	trimmed := strings.TrimSpace(body)
	if trimmed == "" {
		if !hasCommits {
			b.WriteString("\nThe executor's reply is empty.")
		}
		return
	}
	if hasCommits {
		b.WriteString("\nThe executor's reply")
	} else {
		b.WriteString("\nThe work is the executor's reply")
	}
	if out.Manifest.Reply.Status == "truncated" {
		fmt.Fprintf(b, " (the gateway gave its first %d characters only)", out.Manifest.Reply.Chars)
	}
	b.WriteString(":\n\n" + trimmed)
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
