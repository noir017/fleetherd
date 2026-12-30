package workspacemode

import (
	"context"
	"errors"
	"fmt"
	"path"
	"slices"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspaceclient"
)

// carrier copies files from one directory of a workspace to another, and reads each copy back. What is over
// workspaceclient.MaxFileBytes cannot be written there and goes to large. A file that is only at its destination was
// brought there before. Links are followed where they are read, as far as within goes, and never where anything is written.
type carrier struct {
	fc       workspaceclient.FileOpsClient
	src, dst gatewayplugin.WorkspaceOpenResult
	within   string
	large    func(srcReal, dstRel string) error
}

// maxKeptEntries is more than an artifact may have in it, directories included.
const maxKeptEntries = 20000

func (c carrier) artifact(ctx context.Context, kind, srcRel, dstRel, digest string) error {
	if kind == store.ArtifactKindDirectory {
		return c.dir(ctx, srcRel, dstRel)
	}
	return c.file(ctx, srcRel, dstRel, digest)
}

func (c carrier) dir(ctx context.Context, srcRel, dstRel string) error {
	if err := c.mkdirp(ctx, dstRel); err != nil {
		return err
	}
	return tampered(workspaceclient.Walk(ctx, c.fc, c.src, srcRel, workspaceclient.WalkOptions{Within: c.within, Limit: maxKeptEntries}, func(rel, real string) error {
		return c.file(ctx, real, path.Join(dstRel, rel), "")
	}))
}

func (c carrier) file(ctx context.Context, srcRel, dstRel, digest string) error {
	st, real, err := workspaceclient.StatReal(ctx, c.fc, c.src, srcRel, c.within)
	if err != nil {
		return tampered(err)
	}
	if !st.Exists {
		return c.same(ctx, c.dst, dstRel, digest)
	}
	if parent := path.Dir(dstRel); parent != "." {
		if err := c.mkdirp(ctx, parent); err != nil {
			return err
		}
	}
	if st.Size != nil && *st.Size > workspaceclient.MaxFileBytes {
		if err := c.same(ctx, c.src, real, digest); err != nil {
			return err
		}
		return c.large(real, dstRel)
	}
	read, err := c.fc.ReadFile(ctx, gatewayplugin.WorkspaceReadFileParams{
		WorkspaceRef: c.src.WorkspaceRef, Host: c.src.Host, Path: real, Encoding: "base64",
	})
	if err != nil {
		return fmt.Errorf("read %q: %w", srcRel, err)
	}
	if digest != "" && read.SHA256 != digest {
		return fmt.Errorf("%w: %s expected=%s actual=%s", ErrDeliverableTampered, srcRel, digest, read.SHA256)
	}
	if _, err := c.fc.WriteFile(ctx, gatewayplugin.WorkspaceWriteFileParams{
		WorkspaceRef: c.dst.WorkspaceRef, Host: c.dst.Host, Path: dstRel,
		Content: read.Content, Encoding: "base64", NoLinks: true,
		Expect: gatewayplugin.WorkspaceWriteExpect{Force: true},
	}); err != nil {
		return fmt.Errorf("write %q: %w", dstRel, err)
	}
	return readsBack(ctx, c.fc, c.dst, dstRel, read.SHA256, read.Size)
}

// readsBack makes sure a copy is there and reads as its original: that a write returned does not say so. Where the gateway
// gives no digest, the size is compared.
func readsBack(ctx context.Context, fc workspaceclient.Client, in gatewayplugin.WorkspaceOpenResult, rel, digest string, size int64) error {
	st, err := fc.Stat(ctx, gatewayplugin.WorkspaceStatParams{WorkspaceRef: in.WorkspaceRef, Host: in.Host, Path: rel, IncludeSHA256: digest != ""})
	if err != nil {
		return fmt.Errorf("%w: stat %q: %w", ErrCopyUnverified, rel, err)
	}
	switch {
	case !st.Exists:
		return fmt.Errorf("%w: %s is not there", ErrCopyUnverified, rel)
	case digest != "" && st.SHA256 != "":
		if st.SHA256 != digest {
			return fmt.Errorf("%w: %s reads %s, not %s", ErrCopyUnverified, rel, st.SHA256, digest)
		}
	case st.Size == nil || *st.Size != size:
		return fmt.Errorf("%w: %s is not the size of its original", ErrCopyUnverified, rel)
	}
	return nil
}

// tampered says so of a link that leads out of where the work was done: none did when it was handed in.
func tampered(err error) error {
	if errors.Is(err, workspaceclient.ErrLeadsOut) {
		return fmt.Errorf("%w: %w", ErrDeliverableTampered, err)
	}
	return err
}

// same makes sure a file is there and is what was handed in. The gateway gives no digest of a very large one.
func (c carrier) same(ctx context.Context, in gatewayplugin.WorkspaceOpenResult, rel, digest string) error {
	st, err := c.stat(ctx, in, rel, digest != "")
	if err != nil {
		return err
	}
	if !st.Exists {
		return fmt.Errorf("%w: %s is gone", ErrDeliverableTampered, rel)
	}
	if digest != "" && st.SHA256 != "" && st.SHA256 != digest {
		return fmt.Errorf("%w: %s expected=%s actual=%s", ErrDeliverableTampered, rel, digest, st.SHA256)
	}
	return nil
}

func (c carrier) stat(ctx context.Context, in gatewayplugin.WorkspaceOpenResult, rel string, digest bool) (gatewayplugin.WorkspaceStatResult, error) {
	st, err := c.fc.Stat(ctx, gatewayplugin.WorkspaceStatParams{WorkspaceRef: in.WorkspaceRef, Host: in.Host, Path: rel, IncludeSHA256: digest})
	if err != nil {
		return st, fmt.Errorf("stat %q: %w", rel, err)
	}
	return st, nil
}

func (c carrier) mkdirp(ctx context.Context, rel string) error {
	if _, err := c.fc.Mkdirp(ctx, gatewayplugin.WorkspacePathParams{WorkspaceRef: c.dst.WorkspaceRef, Host: c.dst.Host, Path: rel, NoLinks: true}); err != nil {
		return fmt.Errorf("mkdirp %q: %w", rel, err)
	}
	return nil
}

// keepDeliverables brings what an attempt handed in to keptRel, and says where each piece is now. Files too large to be
// written there get a second name there when they are in the task's own directory, which is about to go; outside of it
// they stay where they are. Nothing is moved.
func (m *Manager) keepDeliverables(
	ctx context.Context, fc workspaceclient.FileOpsClient, ws store.TaskWorkspace, base gatewayplugin.WorkspaceOpenResult, keptRel string, arts []store.TaskArtifact,
) ([]PreservedArtifact, error) {
	arts = slices.Clone(arts)
	slices.SortStableFunc(arts, func(a, b store.TaskArtifact) int {
		return rank(a) - rank(b)
	})
	var kept []PreservedArtifact
	for _, art := range arts {
		root := store.NormalizeWorkspaceRoot(art.WorkspaceRoot)
		if root == "" {
			root = ws.WorkDirAbs
		}
		out := PreservedArtifact{
			RefID: art.RefID, Kind: art.Kind, Title: art.Title, Digest: art.Digest, SizeBytes: art.SizeBytes, FileCount: art.FileCount,
			OrigWorkspace: root, OrigRelPath: art.RelPath, PreservedRelPath: art.RelPath,
		}
		if _, done := workspaceclient.RelWithin(path.Join(base.Root, keptRel), root); done { // by a try before this one, that was cut off
			out.OrigWorkspace, out.PreservedRoot = ws.WorkDirAbs, root
			kept = append(kept, out)
			continue
		}
		if in := slices.IndexFunc(kept, func(k PreservedArtifact) bool { return holds(k, root, art) }); in >= 0 {
			out.PreservedRoot = kept[in].PreservedRoot
			kept = append(kept, out)
			continue
		}

		artRel := path.Join(keptRel, art.RefID)
		out.PreservedRoot = path.Join(base.Root, artRel)
		c := carrier{fc: fc, src: base, dst: base}
		srcRel, inBase := workspaceclient.RelWithin(base.Root, path.Join(root, art.RelPath))
		if inBase {
			c.within, _ = workspaceclient.RelWithin(base.Root, root)
		} else {
			opened, err := fc.Open(ctx, gatewayplugin.WorkspaceOpenParams{Host: ws.Host, Root: root, GrantID: ws.GrantID})
			if err != nil {
				return nil, fmt.Errorf("open source workspace: %w", err)
			}
			defer func() {
				_, _ = fc.Close(ctx, gatewayplugin.WorkspaceCloseParams{WorkspaceRef: opened.WorkspaceRef, Host: opened.Host})
			}()
			c.src, srcRel = opened, art.RelPath
		}
		var stays bool
		c.large = func(from, to string) error {
			if _, own := workspaceclient.RelWithin(ws.WorkDirRel, from); !own || !inBase {
				stays = true
				return nil
			}
			if _, err := fc.LinkFile(ctx, gatewayplugin.WorkspaceLinkFileParams{WorkspaceRef: base.WorkspaceRef, Host: base.Host, From: from, To: to}); err != nil {
				return fmt.Errorf("keep %q as %q: %w", from, to, err)
			}
			orig, err := fc.Stat(ctx, gatewayplugin.WorkspaceStatParams{WorkspaceRef: base.WorkspaceRef, Host: base.Host, Path: from})
			if err != nil || orig.Size == nil {
				return fmt.Errorf("%w: stat %q: %v", ErrCopyUnverified, from, err)
			}
			return readsBack(ctx, fc, base, to, "", *orig.Size)
		}
		if err := c.artifact(ctx, art.Kind, srcRel, path.Join(artRel, art.RelPath), art.Digest); err != nil {
			return nil, fmt.Errorf("preserve %s artifact %s: %w", art.Kind, art.RefID, err)
		}
		if stays {
			out.PreservedRoot = root
		}
		kept = append(kept, out)
	}
	return kept, nil
}

// rank puts directories before files and an outer one before those inside it: what lies in one is kept with it.
func rank(a store.TaskArtifact) int {
	if a.Kind == store.ArtifactKindDirectory {
		return len(path.Clean(a.RelPath))
	}
	return 1 << 20
}

func holds(k PreservedArtifact, root string, art store.TaskArtifact) bool {
	if k.OrigWorkspace != root {
		return false
	}
	rel, inside := workspaceclient.RelWithin(path.Clean(k.OrigRelPath), path.Clean(art.RelPath))
	return inside && (rel == "." && k.Digest == art.Digest || rel != "." && k.Kind == store.ArtifactKindDirectory)
}
