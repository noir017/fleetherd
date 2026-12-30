package engine

import (
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// Brief is the message that hands a task to its executor: what the person asked for, in their words, and where
// the work is collected from. It names no tool and asks for no format.
func Brief(it store.Iteration, t store.Task, run store.Run) string {
	var b strings.Builder
	b.WriteString(strings.TrimSpace(t.Spec.Title))
	if body := strings.TrimSpace(t.Spec.Body); body != "" {
		b.WriteString("\n\n" + body)
	}
	if c := strings.TrimSpace(t.Spec.Criteria); c != "" {
		b.WriteString("\n\nDone when:\n" + c)
	}
	if d := strings.TrimSpace(it.Config.Direction); d != "" {
		b.WriteString("\n\nThe iteration's direction:\n" + d)
	}
	if m := strings.TrimSpace(it.Config.Method); m != "" {
		b.WriteString("\n\nHow the person wants it done:\n" + m)
	}
	if in := run.Input; in.Worktree != "" {
		fmt.Fprintf(&b, "\n\nYou are in %s, a git worktree on branch %s, started from %s at %s. "+
			"What is committed on this branch when you finish is what goes into %s.",
			in.Cwd, in.Branch, it.Config.TargetBranch, short(in.BaseOID), it.Config.TargetBranch)
	}
	return b.String()
}

func short(oid string) string {
	if len(oid) > 12 {
		return oid[:12]
	}
	return oid
}
