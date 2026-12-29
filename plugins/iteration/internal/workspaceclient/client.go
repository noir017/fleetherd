package workspaceclient

import (
	"context"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/progress"
)

// Client abstracts the gateway workspace.files and workspace.exec RPC methods
// so worktree and artifact managers can be tested without spawning a live gateway.
type Client interface {
	Open(ctx context.Context, params gatewayplugin.WorkspaceOpenParams) (gatewayplugin.WorkspaceOpenResult, error)
	Close(ctx context.Context, params gatewayplugin.WorkspaceCloseParams) (gatewayplugin.WorkspaceCloseResult, error)
	Stat(ctx context.Context, params gatewayplugin.WorkspaceStatParams) (gatewayplugin.WorkspaceStatResult, error)
	ListDir(ctx context.Context, params gatewayplugin.WorkspaceListDirParams) (gatewayplugin.WorkspaceListDirResult, error)
	ReadFile(ctx context.Context, params gatewayplugin.WorkspaceReadFileParams) (gatewayplugin.WorkspaceReadFileResult, error)
	Git(ctx context.Context, params gatewayplugin.WorkspaceGitParams) (gatewayplugin.WorkspaceGitResult, error)
}

// FileOpsClient extends Client with mutating workspace.files operations. RemoveTree is the only way anything with
// something in it is deleted: the gateway follows no link in there, nor one that is swapped in while it is at it.
// Existing read/git-only mocks continue implementing Client without breaking.
type FileOpsClient interface {
	Client
	WriteFile(ctx context.Context, params gatewayplugin.WorkspaceWriteFileParams) (gatewayplugin.WorkspaceWriteFileResult, error)
	Mkdirp(ctx context.Context, params gatewayplugin.WorkspacePathParams) (gatewayplugin.WorkspaceMkdirpResult, error)
	RemoveTree(ctx context.Context, params gatewayplugin.WorkspacePathParams) (gatewayplugin.WorkspaceRemoveTreeResult, error)
	LinkFile(ctx context.Context, params gatewayplugin.WorkspaceLinkFileParams) (gatewayplugin.WorkspaceLinkFileResult, error)
}

const (
	// MaxFileBytes is the most the gateway reads or writes of a file in one call; there is no writing in pieces.
	MaxFileBytes = 512 * 1024
	// MaxGitTimeoutMs and MaxExecTimeoutMs are the most the gateway lets one git call and one command run.
	MaxGitTimeoutMs  = 1_800_000
	MaxExecTimeoutMs = 1_800_000
)

// CallTimeout waits a little longer for the answer than the work itself may take.
func CallTimeout(workMs int) gatewayplugin.CallOptions {
	return gatewayplugin.CallOptions{Timeout: time.Duration(workMs)*time.Millisecond + 30*time.Second}
}

// Doing says in ctx's progress that the gateway is at work on what for at most workMs.
func Doing(ctx context.Context, workMs int, what string) func() {
	return progress.At(ctx, CallTimeout(workMs).Timeout+time.Minute, what)
}

type pluginAdapter struct {
	plugin *gatewayplugin.Plugin
}

// NewPluginClient adapts a gatewayplugin.Plugin to Client.
func NewPluginClient(p *gatewayplugin.Plugin) Client {
	return &pluginAdapter{plugin: p}
}

func (a *pluginAdapter) Open(ctx context.Context, params gatewayplugin.WorkspaceOpenParams) (gatewayplugin.WorkspaceOpenResult, error) {
	defer progress.At(ctx, 0, "workspace.open")()
	return a.plugin.WorkspaceOpen(ctx, params)
}

func (a *pluginAdapter) Close(ctx context.Context, params gatewayplugin.WorkspaceCloseParams) (gatewayplugin.WorkspaceCloseResult, error) {
	defer progress.At(ctx, 0, "workspace.close")()
	return a.plugin.WorkspaceClose(ctx, params)
}

func (a *pluginAdapter) Stat(ctx context.Context, params gatewayplugin.WorkspaceStatParams) (gatewayplugin.WorkspaceStatResult, error) {
	defer progress.At(ctx, 0, "workspace.stat")()
	return a.plugin.WorkspaceStat(ctx, params)
}

func (a *pluginAdapter) ListDir(ctx context.Context, params gatewayplugin.WorkspaceListDirParams) (gatewayplugin.WorkspaceListDirResult, error) {
	defer progress.At(ctx, 0, "workspace.list")()
	return a.plugin.WorkspaceListDir(ctx, params)
}

func (a *pluginAdapter) ReadFile(ctx context.Context, params gatewayplugin.WorkspaceReadFileParams) (gatewayplugin.WorkspaceReadFileResult, error) {
	defer progress.At(ctx, 0, "workspace.read")()
	return a.plugin.WorkspaceReadFile(ctx, params)
}

func (a *pluginAdapter) Git(ctx context.Context, params gatewayplugin.WorkspaceGitParams) (gatewayplugin.WorkspaceGitResult, error) {
	// A checkout of a big or git-lfs repository takes minutes; the defaults end it after 30 seconds.
	if params.TimeoutMs == 0 {
		params.TimeoutMs = MaxGitTimeoutMs
	}
	what := "git"
	if len(params.Args) > 0 {
		what += " " + params.Args[0]
	}
	defer Doing(ctx, params.TimeoutMs, what)()
	return a.plugin.WorkspaceGit(ctx, params, CallTimeout(params.TimeoutMs))
}

func (a *pluginAdapter) WriteFile(ctx context.Context, params gatewayplugin.WorkspaceWriteFileParams) (gatewayplugin.WorkspaceWriteFileResult, error) {
	defer progress.At(ctx, 0, "workspace.write")()
	return a.plugin.WorkspaceWriteFile(ctx, params)
}

func (a *pluginAdapter) Mkdirp(ctx context.Context, params gatewayplugin.WorkspacePathParams) (gatewayplugin.WorkspaceMkdirpResult, error) {
	defer progress.At(ctx, 0, "workspace.mkdirp")()
	return a.plugin.WorkspaceMkdirp(ctx, params)
}

func (a *pluginAdapter) RemoveTree(ctx context.Context, params gatewayplugin.WorkspacePathParams) (gatewayplugin.WorkspaceRemoveTreeResult, error) {
	defer Doing(ctx, MaxExecTimeoutMs, "workspace.remove-tree")()
	return a.plugin.WorkspaceRemoveTree(ctx, params, CallTimeout(MaxExecTimeoutMs))
}

func (a *pluginAdapter) LinkFile(ctx context.Context, params gatewayplugin.WorkspaceLinkFileParams) (gatewayplugin.WorkspaceLinkFileResult, error) {
	defer Doing(ctx, MaxExecTimeoutMs, "workspace.link-file")()
	return a.plugin.WorkspaceLinkFile(ctx, params, CallTimeout(MaxExecTimeoutMs))
}
