package workspaceclient

import (
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
)

// What is in this file does as the gateway does, for the stand-ins tests use in its place
// (src/daemon/plugins/workspace.ts).

// LocalLeadsTo is leadsTo of workspace.stat, and an error for a path that leads out of root.
func LocalLeadsTo(root, rel string) (string, error) {
	at := filepath.Join(root, filepath.FromSlash(rel))
	real, err := filepath.EvalSymlinks(at)
	if err != nil {
		return "", nil // not there
	}
	if root, err = filepath.EvalSymlinks(root); err != nil {
		return "", err
	}
	to, inside := RelWithin(filepath.ToSlash(root), filepath.ToSlash(real))
	if !inside {
		return "", gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, "path resolves outside workspace root", []byte(`{"reason":"path_outside_workspace"}`))
	}
	if to == path.Clean(filepath.ToSlash(rel)) {
		return "", nil
	}
	return to, nil
}

// LocalNoLinks is noLinks of workspace.write-file and workspace.mkdirp.
func LocalNoLinks(root, rel string) error {
	for ; ; rel = path.Dir(rel) {
		if _, err := os.Lstat(filepath.Join(root, filepath.FromSlash(rel))); err == nil || rel == "." {
			break
		}
	}
	if to, err := LocalLeadsTo(root, rel); err != nil || to != "" {
		return errors.Join(err, fmt.Errorf("the way to %q goes through a link", rel))
	}
	return nil
}

// LocalRemoveTree is workspace.remove-tree.
func LocalRemoveTree(root string, p gatewayplugin.WorkspacePathParams) (gatewayplugin.WorkspaceRemoveTreeResult, error) {
	if err := LocalNoLinks(root, path.Dir(p.Path)); err != nil {
		return gatewayplugin.WorkspaceRemoveTreeResult{}, err
	}
	at := filepath.Join(root, filepath.FromSlash(p.Path))
	if _, err := os.Lstat(at); err != nil {
		return gatewayplugin.WorkspaceRemoveTreeResult{}, nil
	}
	return gatewayplugin.WorkspaceRemoveTreeResult{Removed: true, Files: 1, Dirs: 1}, os.RemoveAll(at)
}

// LocalLinkFile is workspace.link-file.
func LocalLinkFile(root string, p gatewayplugin.WorkspaceLinkFileParams) (gatewayplugin.WorkspaceLinkFileResult, error) {
	if err := errors.Join(LocalNoLinks(root, path.Dir(p.From)), LocalNoLinks(root, path.Dir(p.To))); err != nil {
		return gatewayplugin.WorkspaceLinkFileResult{}, err
	}
	to := filepath.Join(root, filepath.FromSlash(p.To))
	_ = os.Remove(to)
	return gatewayplugin.WorkspaceLinkFileResult{Linked: true}, os.Link(filepath.Join(root, filepath.FromSlash(p.From)), to)
}

func CheckRead(p gatewayplugin.WorkspaceReadFileParams, size int) error {
	if p.MaxBytes < 0 || p.MaxBytes > MaxFileBytes {
		return fmt.Errorf(`invalid field "maxBytes": %d`, p.MaxBytes)
	}
	limit := p.MaxBytes
	if limit == 0 {
		limit = MaxFileBytes
	}
	if p.Offset == nil && size > limit {
		return fmt.Errorf("%s is too large: %d bytes, at most %d", p.Path, size, limit)
	}
	return nil
}

func CheckWrite(p gatewayplugin.WorkspaceWriteFileParams) error {
	if p.Expect == (gatewayplugin.WorkspaceWriteExpect{}) {
		return errors.New("writeFile requires an explicit version expectation (mtimeMs, size, sha256, missing, or force)")
	}
	if e := p.Expect; !e.Force && !e.Missing && (e.Size == nil || e.MtimeMs == nil) {
		return fmt.Errorf("%s changed since it was read", p.Path) // whatever the digest says
	}
	n := len(p.Content)
	if p.Encoding == "base64" {
		n = n / 4 * 3
	}
	if n > MaxFileBytes+2 {
		return fmt.Errorf("write payload exceeds %d bytes", MaxFileBytes)
	}
	return nil
}
