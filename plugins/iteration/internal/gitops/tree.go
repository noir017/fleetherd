package gitops

import (
	"context"
	"fmt"
	"path"
	"sort"
	"strings"

	sdk "github.com/noir017/fleetherd/sdk/go"
)

// Tree is the part of the gateway's workspace methods that walks, copies and deletes directories.
type Tree interface {
	Files
	WorkspaceListDir(ctx context.Context, params sdk.WorkspaceListDirParams, opts ...sdk.CallOptions) (sdk.WorkspaceListDirResult, error)
	WorkspaceLinkFile(ctx context.Context, params sdk.WorkspaceLinkFileParams, opts ...sdk.CallOptions) (sdk.WorkspaceLinkFileResult, error)
	WorkspaceRemoveTree(ctx context.Context, params sdk.WorkspacePathParams, opts ...sdk.CallOptions) (sdk.WorkspaceRemoveTreeResult, error)
}

func (h *Handle) tree() (Tree, error) {
	t, ok := h.r.WS.(Tree)
	if !ok {
		return nil, errNoFiles
	}
	return t, nil
}

// Entry is one file found under a directory, its path relative to that directory.
type Entry struct {
	Path  string
	Size  int64
	Mtime float64
}

// Walk lists the files under rel with their sizes and modification times, leaving out links and the top-level entries
// named in skip. It stops after limit files and says whether it saw everything.
func (h *Handle) Walk(ctx context.Context, rel string, skip map[string]bool, limit int) ([]Entry, bool, error) {
	t, err := h.tree()
	if err != nil {
		return nil, false, err
	}
	var out []Entry
	queue := []string{""}
	for len(queue) > 0 {
		dir := queue[0]
		queue = queue[1:]
		list, err := t.WorkspaceListDir(ctx, sdk.WorkspaceListDirParams{WorkspaceRef: h.ref, Host: h.r.Host, Path: path.Join(rel, dir)})
		if err != nil {
			return out, false, err
		}
		sort.Slice(list.Entries, func(i, j int) bool { return list.Entries[i].Name < list.Entries[j].Name })
		for _, e := range list.Entries {
			p := path.Join(dir, e.Name)
			if (dir == "" && skip[e.Name]) || e.Link {
				continue
			}
			if e.Dir {
				queue = append(queue, p)
				continue
			}
			if len(out) >= limit {
				return out, false, nil
			}
			st, err := t.WorkspaceStat(ctx, sdk.WorkspaceStatParams{WorkspaceRef: h.ref, Host: h.r.Host, Path: path.Join(rel, p)})
			if err != nil {
				return out, false, err
			}
			if !st.Exists {
				continue
			}
			ent := Entry{Path: p}
			if st.Size != nil {
				ent.Size = *st.Size
			}
			if st.MtimeMs != nil {
				ent.Mtime = *st.MtimeMs
			}
			out = append(out, ent)
		}
	}
	return out, true, nil
}

// ReadPart reads up to max bytes of a file from offset on, as text, and says how big the whole file is.
func (h *Handle) ReadPart(ctx context.Context, rel string, offset int64, max int) (string, int64, error) {
	t, err := h.tree()
	if err != nil {
		return "", 0, err
	}
	res, err := t.WorkspaceReadFile(ctx, sdk.WorkspaceReadFileParams{WorkspaceRef: h.ref, Host: h.r.Host, Path: rel, Offset: &offset, MaxBytes: max})
	total := res.TotalSize
	if total == 0 {
		total = res.Size
	}
	return res.Content, total, err
}

// Digest is the sha256 of the file at rel, "" when there is none.
func (h *Handle) Digest(ctx context.Context, rel string) (string, error) {
	t, err := h.tree()
	if err != nil {
		return "", err
	}
	st, err := t.WorkspaceStat(ctx, sdk.WorkspaceStatParams{WorkspaceRef: h.ref, Host: h.r.Host, Path: rel, IncludeSHA256: true})
	if err != nil || !st.Exists {
		return "", err
	}
	return strings.ToLower(st.SHA256), nil
}

// MakeOwnDir makes rel, when it is not there, as a directory of the plugin's own that RemoveTree may delete whole.
func (h *Handle) MakeOwnDir(ctx context.Context, rel string) error {
	t, err := h.tree()
	if err != nil {
		return err
	}
	_, err = t.WorkspaceMkdirp(ctx, sdk.WorkspacePathParams{WorkspaceRef: h.ref, Host: h.r.Host, Path: rel, Own: true})
	return err
}

// RemoveTree deletes a directory of the plugin's own with what is in it; left names what could not be deleted.
func (h *Handle) RemoveTree(ctx context.Context, rel string) (string, error) {
	t, err := h.tree()
	if err != nil {
		return "", err
	}
	res, err := t.WorkspaceRemoveTree(ctx, sdk.WorkspacePathParams{WorkspaceRef: h.ref, Host: h.r.Host, Path: rel})
	return res.Left, err
}

// CopyFile puts the file at from also at to, and checks the copy reads back as sum. A file of up to MaxWrite bytes is
// copied byte for byte; a bigger one is given a second name, which shares its bytes with the original. A copy already
// there with the same digest is left as it is.
func (h *Handle) CopyFile(ctx context.Context, from, to, sum string, size int64) (linked bool, err error) {
	t, err := h.tree()
	if err != nil {
		return false, err
	}
	if have, err := h.Digest(ctx, to); err != nil {
		return false, err
	} else if have != "" && have == sum {
		return size > MaxWrite, nil
	}
	if _, err := t.WorkspaceMkdirp(ctx, sdk.WorkspacePathParams{WorkspaceRef: h.ref, Host: h.r.Host, Path: path.Dir(to), NoLinks: true}); err != nil {
		return false, err
	}
	if size <= MaxWrite {
		got, err := t.WorkspaceReadFile(ctx, sdk.WorkspaceReadFileParams{WorkspaceRef: h.ref, Host: h.r.Host, Path: from, MaxBytes: MaxWrite, Encoding: "base64"})
		if err != nil {
			return false, err
		}
		expect := sdk.WorkspaceWriteExpect{Missing: true}
		if st, err := t.WorkspaceStat(ctx, sdk.WorkspaceStatParams{WorkspaceRef: h.ref, Host: h.r.Host, Path: to, IncludeSHA256: true}); err != nil {
			return false, err
		} else if st.Exists {
			expect = sdk.WorkspaceWriteExpect{SHA256: st.SHA256}
		}
		if _, err := t.WorkspaceWriteFile(ctx, sdk.WorkspaceWriteFileParams{WorkspaceRef: h.ref, Host: h.r.Host, Path: to, Content: got.Content,
			Encoding: "base64", Expect: expect, NoLinks: true}); err != nil {
			return false, err
		}
	} else {
		if _, err := t.WorkspaceLinkFile(ctx, sdk.WorkspaceLinkFileParams{WorkspaceRef: h.ref, Host: h.r.Host, From: from, To: to}); err != nil {
			return false, err
		}
		linked = true
	}
	back, err := h.Digest(ctx, to)
	if err != nil {
		return linked, err
	}
	if back != sum {
		return linked, &CopyMismatch{From: from, To: to, Want: sum, Got: back}
	}
	return linked, nil
}

// CopyMismatch is a copy that does not read back as the file it was made from: the original changed meanwhile, or
// the copy went wrong.
type CopyMismatch struct{ From, To, Want, Got string }

func (c *CopyMismatch) Error() string {
	return fmt.Sprintf("the copy of %s at %s reads back as %s, not %s", c.From, c.To, c.Got, c.Want)
}
