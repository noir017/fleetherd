package gitops

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"path"
	"unicode/utf8"

	sdk "github.com/noir017/fleetherd/sdk/go"
)

// Files is the part of the gateway's workspace methods that reads and writes plain files.
type Files interface {
	WorkspaceStat(ctx context.Context, params sdk.WorkspaceStatParams, opts ...sdk.CallOptions) (sdk.WorkspaceStatResult, error)
	WorkspaceReadFile(ctx context.Context, params sdk.WorkspaceReadFileParams, opts ...sdk.CallOptions) (sdk.WorkspaceReadFileResult, error)
	WorkspaceWriteFile(ctx context.Context, params sdk.WorkspaceWriteFileParams, opts ...sdk.CallOptions) (sdk.WorkspaceWriteFileResult, error)
	WorkspaceMkdirp(ctx context.Context, params sdk.WorkspacePathParams, opts ...sdk.CallOptions) (sdk.WorkspaceMkdirpResult, error)
}

// MaxWrite is the most the gateway writes in one call.
const MaxWrite = 512 * 1024

func (h *Handle) files() (Files, bool) {
	f, ok := h.r.WS.(Files)
	return f, ok
}

// Exists tells whether something is at rel.
func (h *Handle) Exists(ctx context.Context, rel string) (bool, error) {
	f, ok := h.files()
	if !ok {
		return false, errNoFiles
	}
	st, err := f.WorkspaceStat(ctx, sdk.WorkspaceStatParams{WorkspaceRef: h.ref, Host: h.r.Host, Path: rel})
	return st.Exists, err
}

// ReadText reads up to max bytes of a file.
func (h *Handle) ReadText(ctx context.Context, rel string, max int) (string, error) {
	f, ok := h.files()
	if !ok {
		return "", errNoFiles
	}
	res, err := f.WorkspaceReadFile(ctx, sdk.WorkspaceReadFileParams{WorkspaceRef: h.ref, Host: h.r.Host, Path: rel, MaxBytes: max})
	return res.Content, err
}

// WriteNote writes text to rel, making its directory. The note is the plugin's own: one already there with the same
// text is left, one with other text is replaced only as the version that was read. It writes at most MaxWrite bytes
// and says how many it wrote.
func (h *Handle) WriteNote(ctx context.Context, rel, text string) (int, error) {
	f, ok := h.files()
	if !ok {
		return 0, errNoFiles
	}
	text = clipBytes(text, MaxWrite)
	if _, err := f.WorkspaceMkdirp(ctx, sdk.WorkspacePathParams{WorkspaceRef: h.ref, Host: h.r.Host, Path: path.Dir(rel), NoLinks: true}); err != nil {
		return 0, err
	}
	sum := sha256.Sum256([]byte(text))
	want := hex.EncodeToString(sum[:])
	expect := sdk.WorkspaceWriteExpect{Missing: true}
	st, err := f.WorkspaceStat(ctx, sdk.WorkspaceStatParams{WorkspaceRef: h.ref, Host: h.r.Host, Path: rel, IncludeSHA256: true})
	if err != nil {
		return 0, err
	}
	if st.Exists {
		if st.SHA256 == want {
			return len(text), nil
		}
		expect = sdk.WorkspaceWriteExpect{SHA256: st.SHA256}
	}
	_, err = f.WorkspaceWriteFile(ctx, sdk.WorkspaceWriteFileParams{WorkspaceRef: h.ref, Host: h.r.Host, Path: rel, Content: text, Expect: expect, NoLinks: true})
	return len(text), err
}

func clipBytes(s string, n int) string {
	if len(s) <= n {
		return s
	}
	s = s[:n]
	for i := 0; i < utf8.UTFMax && len(s) > 0 && !utf8.FullRuneInString(s[lastStart(s):]); i++ {
		s = s[:lastStart(s)]
	}
	return s
}

// lastStart is where the last rune of s starts, or would start had it all its bytes.
func lastStart(s string) int {
	i := len(s) - 1
	for i > 0 && !utf8.RuneStart(s[i]) {
		i--
	}
	return i
}

type noFiles struct{}

func (noFiles) Error() string { return "the gateway gave this plugin no file access" }

var errNoFiles error = noFiles{}
