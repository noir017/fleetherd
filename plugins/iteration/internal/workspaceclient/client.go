package workspaceclient

import (
	"context"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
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

// FileOpsClient extends Client with mutating workspace.files operations (mkdirp, write, rename, remove).
// Existing read/git-only mocks continue implementing Client without breaking.
type FileOpsClient interface {
	Client
	WriteFile(ctx context.Context, params gatewayplugin.WorkspaceWriteFileParams) (gatewayplugin.WorkspaceWriteFileResult, error)
	Mkdirp(ctx context.Context, params gatewayplugin.WorkspacePathParams) (gatewayplugin.WorkspaceMkdirpResult, error)
	Rename(ctx context.Context, params gatewayplugin.WorkspaceRenameParams) (gatewayplugin.WorkspaceRenameResult, error)
	Remove(ctx context.Context, params gatewayplugin.WorkspacePathParams) (gatewayplugin.WorkspaceRemoveResult, error)
}

type pluginAdapter struct {
	plugin *gatewayplugin.Plugin
}

// NewPluginClient adapts a gatewayplugin.Plugin to Client.
func NewPluginClient(p *gatewayplugin.Plugin) Client {
	return &pluginAdapter{plugin: p}
}

func (a *pluginAdapter) Open(ctx context.Context, params gatewayplugin.WorkspaceOpenParams) (gatewayplugin.WorkspaceOpenResult, error) {
	return a.plugin.WorkspaceOpen(ctx, params)
}

func (a *pluginAdapter) Close(ctx context.Context, params gatewayplugin.WorkspaceCloseParams) (gatewayplugin.WorkspaceCloseResult, error) {
	return a.plugin.WorkspaceClose(ctx, params)
}

func (a *pluginAdapter) Stat(ctx context.Context, params gatewayplugin.WorkspaceStatParams) (gatewayplugin.WorkspaceStatResult, error) {
	return a.plugin.WorkspaceStat(ctx, params)
}

func (a *pluginAdapter) ListDir(ctx context.Context, params gatewayplugin.WorkspaceListDirParams) (gatewayplugin.WorkspaceListDirResult, error) {
	return a.plugin.WorkspaceListDir(ctx, params)
}

func (a *pluginAdapter) ReadFile(ctx context.Context, params gatewayplugin.WorkspaceReadFileParams) (gatewayplugin.WorkspaceReadFileResult, error) {
	return a.plugin.WorkspaceReadFile(ctx, params)
}

func (a *pluginAdapter) Git(ctx context.Context, params gatewayplugin.WorkspaceGitParams) (gatewayplugin.WorkspaceGitResult, error) {
	return a.plugin.WorkspaceGit(ctx, params)
}

func (a *pluginAdapter) WriteFile(ctx context.Context, params gatewayplugin.WorkspaceWriteFileParams) (gatewayplugin.WorkspaceWriteFileResult, error) {
	return a.plugin.WorkspaceWriteFile(ctx, params)
}

func (a *pluginAdapter) Mkdirp(ctx context.Context, params gatewayplugin.WorkspacePathParams) (gatewayplugin.WorkspaceMkdirpResult, error) {
	return a.plugin.WorkspaceMkdirp(ctx, params)
}

func (a *pluginAdapter) Rename(ctx context.Context, params gatewayplugin.WorkspaceRenameParams) (gatewayplugin.WorkspaceRenameResult, error) {
	return a.plugin.WorkspaceRename(ctx, params)
}

func (a *pluginAdapter) Remove(ctx context.Context, params gatewayplugin.WorkspacePathParams) (gatewayplugin.WorkspaceRemoveResult, error) {
	return a.plugin.WorkspaceRemove(ctx, params)
}
