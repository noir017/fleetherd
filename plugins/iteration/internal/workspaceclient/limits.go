package workspaceclient

import (
	"errors"
	"fmt"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
)

// CheckRead and CheckWrite refuse what the gateway refuses, for the stand-ins tests use in its place
// (src/daemon/plugins/workspace.ts).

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
