package workspaceclient

import (
	"context"
	"errors"
	"fmt"
	"path"
	"slices"
	"sort"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/topicsclient"
)

var (
	// ErrLeadsOut is a link that leads out of the directory it has to stay in.
	ErrLeadsOut = errors.New("a link leads out of the directory")
	// ErrTooMany is a directory with more in it than is looked at.
	ErrTooMany = errors.New("too many entries")
)

// WalkOptions says how far a walk goes.
type WalkOptions struct {
	Within string // where links have to stay, from the root of the workspace; the workspace itself when empty
	Limit  int    // of entries, directories included
}

// Walk calls visit for every file in dir, in order, with its path from dir and where that is once links are followed.
// A link back to a directory it lies in is left out: there would be no end to it.
func Walk(ctx context.Context, c Client, ws gatewayplugin.WorkspaceOpenResult, dir string, o WalkOptions, visit func(rel, real string) error) error {
	_, real, err := StatReal(ctx, c, ws, dir, o.Within)
	if err != nil {
		return err
	}
	seen := 0
	var walk func(rel, real string, above []string) error
	walk = func(rel, real string, above []string) error {
		listed, err := c.ListDir(ctx, gatewayplugin.WorkspaceListDirParams{WorkspaceRef: ws.WorkspaceRef, Host: ws.Host, Path: real})
		if err != nil {
			return fmt.Errorf("list dir %q: %w", real, err)
		}
		entries := slices.Clone(listed.Entries)
		sort.Slice(entries, func(i, j int) bool { return entries[i].Name < entries[j].Name })
		above = append(slices.Clone(above), real)
		for _, e := range entries {
			if seen++; seen > o.Limit {
				return fmt.Errorf("%w: over %d", ErrTooMany, o.Limit)
			}
			to, at := path.Join(rel, e.Name), path.Join(real, e.Name)
			if e.Link {
				var st gatewayplugin.WorkspaceStatResult
				if st, at, err = StatReal(ctx, c, ws, at, o.Within); err != nil {
					return err
				}
				if !st.Exists || slices.Contains(above, at) {
					continue
				}
			}
			if e.Dir {
				err = walk(to, at, above)
			} else {
				err = visit(to, at)
			}
			if err != nil {
				return err
			}
		}
		return nil
	}
	return walk("", real, nil)
}

// StatReal looks at a path, and tells where it is once links are followed.
func StatReal(ctx context.Context, c Client, ws gatewayplugin.WorkspaceOpenResult, rel, within string) (st gatewayplugin.WorkspaceStatResult, real string, err error) {
	st, err = c.Stat(ctx, gatewayplugin.WorkspaceStatParams{WorkspaceRef: ws.WorkspaceRef, Host: ws.Host, Path: rel})
	if topicsclient.Reason(err) == "path_outside_workspace" {
		err = fmt.Errorf("%w: %w", ErrLeadsOut, err)
	}
	if err != nil {
		return st, "", fmt.Errorf("stat %q: %w", rel, err)
	}
	real = path.Clean(rel)
	if st.LeadsTo != "" {
		real = path.Clean(st.LeadsTo)
	}
	if _, inside := RelWithin(within, real); within != "" && !inside {
		return st, "", fmt.Errorf("%w: %s leads to %s", ErrLeadsOut, rel, real)
	}
	return st, real, nil
}

// RelWithin returns where p lies in dir, "." for dir itself; false when it is outside.
func RelWithin(dir, p string) (string, bool) {
	dir, p = path.Clean(dir), path.Clean(p)
	if dir == p {
		return ".", true
	}
	if dir == "." && !path.IsAbs(p) && p != ".." && !strings.HasPrefix(p, "../") {
		return p, true
	}
	return strings.CutPrefix(p, strings.TrimSuffix(dir, "/")+"/")
}
