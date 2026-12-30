package engine

import (
	"context"
	"fmt"
	"path"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/gitops"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// inputsFor says what each direct prerequisite of a task delivered: its version, its commits, and the start of its
// executor's reply. A reply longer than a message carries is written beside the worktrees on the task's host.
func (e *Engine) inputsFor(ctx context.Context, h *gitops.Handle, it store.Iteration, task string) ([]store.InputRef, error) {
	t, err := e.st.Task(ctx, it.ID, task)
	if err != nil {
		return nil, err
	}
	out := make([]store.InputRef, 0, len(t.Needs))
	for _, p := range t.Needs {
		pt, err := e.st.Task(ctx, it.ID, p)
		if err != nil {
			return nil, err
		}
		if pt.OutputRev == 0 {
			continue
		}
		o, err := e.st.Output(ctx, it.ID, p, pt.OutputRev)
		if err != nil {
			return nil, err
		}
		ref := store.InputRef{Task: p, Rev: o.Rev, Title: pt.Spec.Title}
		if g := o.Manifest.Git; g != nil && g.Commits > 0 {
			ref.Head, ref.Files = g.Head, fmt.Sprintf("%d file(s): %s", g.FilesTotal, list(g.Files, g.FilesTotal, 20))
		}
		if f := o.Manifest.Files; f != nil && f.Place != "" {
			paths := make([]string, len(f.Changed))
			for i, c := range f.Changed {
				paths[i] = c.Path
			}
			ref.Place, ref.Files = f.Place, fmt.Sprintf("%d file(s): %s", f.ChangedTotal, list(paths, f.ChangedTotal, 20))
		}
		body, err := e.st.OutputBody(ctx, it.ID, p, o.Rev)
		if err != nil {
			return nil, err
		}
		body = strings.TrimSpace(body)
		ref.Said = clip(body, inlineReply)
		if len([]rune(body)) > inlineReply {
			rel := notesRel(it.ID, fmt.Sprintf("%s-v%d-reply.md", p, o.Rev))
			if _, err := h.WriteNote(ctx, rel, body); err != nil {
				return nil, err
			}
			ref.Note = path.Join(h.Root(), rel)
		}
		out = append(out, ref)
	}
	return out, nil
}

// baseFor is where a new task starts: the target as it is now when it has every prerequisite's commits, else the
// fallback branch when that has them.
func (e *Engine) baseFor(ctx context.Context, h *gitops.Handle, it store.Iteration, inputs []store.InputRef) (string, string, error) {
	target, err := h.ResolveBranch(ctx, it.Config.TargetBranch)
	if err != nil {
		return "", "", err
	}
	if ok, err := hasAll(ctx, h, target, inputs); err != nil || ok {
		return target, it.Config.TargetBranch, err
	}
	fb, err := h.RefOID(ctx, "refs/heads/"+FallbackBranch(it.ID))
	if err != nil {
		return "", "", err
	}
	if fb != "" {
		if ok, err := hasAll(ctx, h, fb, inputs); err != nil || ok {
			return fb, FallbackBranch(it.ID), err
		}
	}
	var missing []string
	for _, in := range inputs {
		if in.Head != "" {
			missing = append(missing, fmt.Sprintf("%s at %s", in.Task, short(in.Head)))
		}
	}
	return "", "", &blocked{reason: WaitInputs, detail: fmt.Sprintf("neither %s nor %s has %s", it.Config.TargetBranch, FallbackBranch(it.ID),
		strings.Join(missing, ", "))}
}

func hasAll(ctx context.Context, h *gitops.Handle, at string, inputs []store.InputRef) (bool, error) {
	for _, in := range inputs {
		if in.Head == "" {
			continue
		}
		if ok, err := h.IsAncestor(ctx, in.Head, at); err != nil || !ok {
			return false, err
		}
	}
	return true, nil
}
