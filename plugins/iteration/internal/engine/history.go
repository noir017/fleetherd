package engine

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/gitops"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

type HistoryInput struct {
	Iteration string `json:"iteration"`
	Before    int64  `json:"before,omitempty"`
	Limit     int    `json:"limit,omitempty"`
}

type HistoryItem struct {
	Seq   int64           `json:"seq"`
	At    int64           `json:"at"`
	Kind  string          `json:"kind"`
	Task  string          `json:"task,omitempty"`
	Actor store.ActorRef  `json:"actor"`
	Data  json.RawMessage `json:"data,omitempty"`
}

// History pages back through what happened in an iteration, newest first.
func (e *Engine) History(ctx context.Context, a Actor, in HistoryInput) (map[string]any, error) {
	it, err := e.iteration(ctx, a, in.Iteration, OpView)
	if err != nil {
		return nil, err
	}
	limit := in.Limit
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	entries, err := e.st.HistoryBefore(ctx, it.ID, in.Before, limit)
	if err != nil {
		return nil, err
	}
	items := make([]HistoryItem, 0, len(entries))
	for _, h := range entries {
		if h.Kind == "request" {
			continue
		}
		items = append(items, HistoryItem{Seq: h.Seq, At: h.At, Kind: h.Kind, Task: h.Task, Actor: actorRef(h.Actor), Data: h.Detail})
	}
	out := map[string]any{"items": items}
	if len(entries) == limit {
		out["next"] = entries[len(entries)-1].Seq
	}
	return out, nil
}

type DiffInput struct {
	Iteration string `json:"iteration"`
	Task      string `json:"task"`
	Rev       int    `json:"rev"`
	File      string `json:"file,omitempty"`
	Offset    int    `json:"offset,omitempty"`
}

type DiffFile struct {
	Path    string `json:"path"`
	Status  string `json:"status"`
	Added   int    `json:"added"`
	Removed int    `json:"removed"`
}

const (
	diffFiles = 500
	diffChunk = 200 * 1024
)

// Diff shows what one version of a task changes from where it started: the files, or one file's patch a piece at
// a time.
func (e *Engine) Diff(ctx context.Context, a Actor, in DiffInput) (map[string]any, error) {
	it, err := e.iteration(ctx, a, in.Iteration, OpView)
	if err != nil {
		return nil, err
	}
	o, err := e.st.Output(ctx, it.ID, in.Task, in.Rev)
	if errors.Is(err, store.ErrNotFound) {
		return nil, refuse(RefusedNotFound, say("no_version", "task", in.Task, "iteration", it.ID, "rev", in.Rev), "task %q of iteration %s has no version %d", in.Task, it.ID, in.Rev)
	} else if err != nil {
		return nil, err
	}
	g := o.Manifest.Git
	if g == nil || g.Head == g.Base {
		return map[string]any{"files": []DiffFile{}, "truncated": false}, nil
	}
	h, err := gitops.Repo{WS: e.gw, Host: it.Config.Host, Root: it.Config.Root, GrantID: it.GrantID}.Open(ctx)
	if err != nil {
		return nil, err
	}
	defer h.Close()
	if in.File != "" {
		patch, err := h.Run(ctx, "", "diff", "--no-color", "--no-ext-diff", "--no-renames", g.Base, g.Head, "--", in.File)
		if err != nil {
			return nil, err
		}
		start := min(max(in.Offset, 0), len(patch))
		end := min(start+diffChunk, len(patch))
		res := map[string]any{"path": in.File, "patch": patch[start:end]}
		if end < len(patch) {
			res["next"] = end
		}
		return res, nil
	}
	files, err := diffFilesOf(ctx, h, g.Base, g.Head)
	if err != nil {
		return nil, err
	}
	truncated := len(files) > diffFiles
	if truncated {
		files = files[:diffFiles]
	}
	return map[string]any{"base": g.Base, "head": g.Head, "files": files, "truncated": truncated}, nil
}

func diffFilesOf(ctx context.Context, h *gitops.Handle, base, head string) ([]DiffFile, error) {
	status, err := h.Run(ctx, "", "diff", "--no-renames", "--name-status", "-z", base, head)
	if err != nil {
		return nil, err
	}
	nums, err := h.Run(ctx, "", "diff", "--no-renames", "--numstat", "-z", base, head)
	if err != nil {
		return nil, err
	}
	counts := map[string][2]int{}
	for _, rec := range strings.Split(nums, "\x00") {
		parts := strings.SplitN(rec, "\t", 3)
		if len(parts) != 3 {
			continue
		}
		add, _ := strconv.Atoi(parts[0])
		del, _ := strconv.Atoi(parts[1])
		counts[parts[2]] = [2]int{add, del}
	}
	var out []DiffFile
	fields := strings.Split(status, "\x00")
	for i := 0; i+1 < len(fields); i += 2 {
		p := fields[i+1]
		c := counts[p]
		out = append(out, DiffFile{Path: p, Status: fields[i], Added: c[0], Removed: c[1]})
	}
	return out, nil
}
