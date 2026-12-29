package gatewayplugin

import (
	"context"
	"encoding/json"
	"fmt"
)

const (
	// CapabilityWorkspaceFiles grants restricted local/remote workspace file access (I15).
	CapabilityWorkspaceFiles = "workspace.files"
	// CapabilityWorkspaceExec grants authorized command & structured git execution (I16).
	CapabilityWorkspaceExec = "workspace.exec"

	MethodWorkspaceOpen        = "workspace.open"
	MethodWorkspaceClose       = "workspace.close"
	MethodWorkspaceStat        = "workspace.stat"
	MethodWorkspaceListDir     = "workspace.list-dir"
	MethodWorkspaceReadFile    = "workspace.read-file"
	MethodWorkspaceWriteFile   = "workspace.write-file"
	MethodWorkspaceMkdirp      = "workspace.mkdirp"
	MethodWorkspaceRename      = "workspace.rename"
	MethodWorkspaceRemove      = "workspace.remove"
	MethodWorkspaceRemoveTree  = "workspace.remove-tree"
	MethodWorkspaceLinkFile    = "workspace.link-file"
	MethodWorkspaceExec        = "workspace.exec"
	MethodWorkspaceExecCancel  = "workspace.exec.cancel"
	MethodWorkspaceExecReceipt = "workspace.exec.receipt"
	MethodWorkspaceGit         = "workspace.git"
)

type WorkspaceExecKind string

const (
	WorkspaceExecPrepare WorkspaceExecKind = "prepare"
	WorkspaceExecCheck   WorkspaceExecKind = "check"
	WorkspaceExecPost    WorkspaceExecKind = "post"
	WorkspaceExecDeploy  WorkspaceExecKind = "deploy"
)

type WorkspaceExecStatus string

const (
	WorkspaceExecStatusRunning    WorkspaceExecStatus = "running"
	WorkspaceExecStatusCompleted  WorkspaceExecStatus = "completed"
	WorkspaceExecStatusFailed     WorkspaceExecStatus = "failed"
	WorkspaceExecStatusCancelled  WorkspaceExecStatus = "cancelled"
	WorkspaceExecStatusTimedOut   WorkspaceExecStatus = "timed_out"
	WorkspaceExecStatusSpawnError WorkspaceExecStatus = "spawn_error"
)

type WorkspaceOpenParams struct {
	Host    string `json:"host"`
	Root    string `json:"root"`
	GrantID string `json:"grantId,omitempty"`
}

type WorkspaceOpenResult struct {
	WorkspaceRef string `json:"workspaceRef"`
	Host         string `json:"host"`
	Root         string `json:"root"`
}

type WorkspaceCloseParams struct {
	WorkspaceRef string `json:"workspaceRef"`
	Host         string `json:"host,omitempty"`
}

type WorkspaceCloseResult struct {
	Closed bool `json:"closed"`
}

type WorkspaceStatParams struct {
	WorkspaceRef  string `json:"workspaceRef"`
	Host          string `json:"host,omitempty"`
	Path          string `json:"path"`
	IncludeSHA256 bool   `json:"includeSha256,omitempty"`
}

type WorkspaceStatResult struct {
	Exists  bool     `json:"exists"`
	Dir     *bool    `json:"dir,omitempty"`
	Size    *int64   `json:"size,omitempty"`
	MtimeMs *float64 `json:"mtimeMs,omitempty"`
	Mode    *int     `json:"mode,omitempty"`
	SHA256  string   `json:"sha256,omitempty"`
	// LeadsTo is set when the path goes through a link: where that leads, from the root of the workspace.
	LeadsTo string `json:"leadsTo,omitempty"`
}

type WorkspaceListDirParams struct {
	WorkspaceRef string `json:"workspaceRef"`
	Host         string `json:"host,omitempty"`
	Path         string `json:"path,omitempty"`
}

type WorkspaceDirEntry struct {
	Name string `json:"name"`
	// Dir is also set for a link to a directory.
	Dir  bool `json:"dir"`
	Link bool `json:"link,omitempty"`
}

type WorkspaceListDirResult struct {
	Entries []WorkspaceDirEntry `json:"entries"`
}

type WorkspaceReadFileParams struct {
	WorkspaceRef string `json:"workspaceRef"`
	Host         string `json:"host,omitempty"`
	Path         string `json:"path"`
	Offset       *int64 `json:"offset,omitempty"`
	MaxBytes     int    `json:"maxBytes,omitempty"`
	Encoding     string `json:"encoding,omitempty"`
}

type WorkspaceReadFileResult struct {
	Content   string  `json:"content"`
	Encoding  string  `json:"encoding"`
	Size      int64   `json:"size"`
	Offset    int64   `json:"offset,omitempty"`
	TotalSize int64   `json:"totalSize,omitempty"`
	EOF       bool    `json:"eof,omitempty"`
	MtimeMs   float64 `json:"mtimeMs"`
	SHA256    string  `json:"sha256"`
}

type WorkspaceWriteExpect struct {
	MtimeMs *float64 `json:"mtimeMs,omitempty"`
	Size    *int64   `json:"size,omitempty"`
	SHA256  string   `json:"sha256,omitempty"`
	Missing bool     `json:"missing,omitempty"`
	Force   bool     `json:"force,omitempty"`
}

type WorkspaceWriteFileParams struct {
	WorkspaceRef string               `json:"workspaceRef"`
	Host         string               `json:"host,omitempty"`
	Path         string               `json:"path"`
	Content      string               `json:"content"`
	Encoding     string               `json:"encoding,omitempty"`
	Expect       WorkspaceWriteExpect `json:"expect"`
	// NoLinks refuses the write when there is a link on the way.
	NoLinks bool `json:"noLinks,omitempty"`
}

type WorkspaceWriteFileResult struct {
	MtimeMs float64 `json:"mtimeMs"`
	Size    int64   `json:"size"`
	SHA256  string  `json:"sha256"`
}

type WorkspacePathParams struct {
	WorkspaceRef string `json:"workspaceRef"`
	Host         string `json:"host,omitempty"`
	Path         string `json:"path"`
	// NoLinks, for WorkspaceMkdirp alone, refuses when there is a link on the way.
	NoLinks bool `json:"noLinks,omitempty"`
	// Own, for WorkspaceMkdirp alone, makes the directory, when it is not there yet, one that WorkspaceRemoveTree
	// deletes whatever comes to be in it, git repositories included. It implies NoLinks.
	Own bool `json:"own,omitempty"`
}

type WorkspaceMkdirpResult struct {
	Created bool `json:"created"`
}

type WorkspaceRenameParams struct {
	WorkspaceRef string `json:"workspaceRef"`
	Host         string `json:"host,omitempty"`
	From         string `json:"from"`
	To           string `json:"to"`
}

// WorkspaceLinkFileParams names a file at From, which is to be at To as well.
type WorkspaceLinkFileParams struct {
	WorkspaceRef string `json:"workspaceRef"`
	Host         string `json:"host,omitempty"`
	From         string `json:"from"`
	To           string `json:"to"`
}

type WorkspaceLinkFileResult struct {
	Linked bool `json:"linked"`
}

type WorkspaceRenameResult struct {
	Renamed bool `json:"renamed"`
}

type WorkspaceRemoveResult struct {
	Removed  bool `json:"removed"`
	NotEmpty bool `json:"notEmpty,omitempty"`
}

type WorkspaceRemoveTreeResult struct {
	Removed bool `json:"removed"`
	Files   int  `json:"files"`
	Dirs    int  `json:"dirs"`
	// Left names some of what could not be deleted.
	Left string `json:"left,omitempty"`
}

type WorkspaceExecParams struct {
	WorkspaceRef string            `json:"workspaceRef"`
	Host         string            `json:"host,omitempty"`
	Cwd          string            `json:"cwd,omitempty"`
	Kind         WorkspaceExecKind `json:"kind"`
	Command      string            `json:"command"`
	Env          map[string]string `json:"env,omitempty"`
	TimeoutMs    int               `json:"timeoutMs,omitempty"`
	ExecID       string            `json:"execId,omitempty"`
	GrantID      string            `json:"grantId,omitempty"`
}

type WorkspaceExecReceipt struct {
	ExecID       string              `json:"execId"`
	PluginID     string              `json:"pluginId"`
	WorkspaceRef string              `json:"workspaceRef"`
	Host         string              `json:"host"`
	Root         string              `json:"root"`
	Cwd          string              `json:"cwd"`
	Kind         WorkspaceExecKind   `json:"kind"`
	CommandHash  string              `json:"commandHash"`
	Status       WorkspaceExecStatus `json:"status"`
	ExitCode     *int                `json:"exitCode"`
	TimedOut     bool                `json:"timedOut"`
	Cancelled    bool                `json:"cancelled"`
	Tail         string              `json:"tail"`
	Bytes        int64               `json:"bytes"`
	StartedAt    int64               `json:"startedAt"`
	FinishedAt   *int64              `json:"finishedAt,omitempty"`
	CancelReason string              `json:"cancelReason,omitempty"`
	SpawnError   string              `json:"spawnError,omitempty"`
}

type WorkspaceExecCancelParams struct {
	ExecID string `json:"execId"`
	Reason string `json:"reason,omitempty"`
}

type WorkspaceExecCancelResult struct {
	ExecID    string              `json:"execId"`
	Status    WorkspaceExecStatus `json:"status"`
	Cancelled bool                `json:"cancelled"`
}

type WorkspaceExecReceiptParams struct {
	ExecID string `json:"execId"`
}

type WorkspaceGitParams struct {
	WorkspaceRef string   `json:"workspaceRef"`
	Host         string   `json:"host,omitempty"`
	Cwd          string   `json:"cwd,omitempty"`
	Args         []string `json:"args"`
	TimeoutMs    int      `json:"timeoutMs,omitempty"`
	GrantID      string   `json:"grantId,omitempty"`
}

type WorkspaceGitResult struct {
	ExitCode   *int   `json:"exitCode"`
	Stdout     string `json:"stdout"`
	Stderr     string `json:"stderr"`
	Truncated  bool   `json:"truncated"`
	TimedOut   bool   `json:"timedOut"`
	SpawnError string `json:"spawnError,omitempty"`
}

func callWorkspaceJSON[T any](p *Plugin, ctx context.Context, method string, params any, opts ...CallOptions) (T, error) {
	var zero T
	raw, err := p.Call(ctx, method, params, opts...)
	if err != nil {
		return zero, err
	}
	var out T
	if err := json.Unmarshal(raw, &out); err != nil {
		return zero, fmt.Errorf("%w: invalid %s result: %v", ErrInvalidMessage, method, err)
	}
	return out, nil
}

func (p *Plugin) WorkspaceOpen(ctx context.Context, params WorkspaceOpenParams, opts ...CallOptions) (WorkspaceOpenResult, error) {
	return callWorkspaceJSON[WorkspaceOpenResult](p, ctx, MethodWorkspaceOpen, params, opts...)
}

func (p *Plugin) WorkspaceClose(ctx context.Context, params WorkspaceCloseParams, opts ...CallOptions) (WorkspaceCloseResult, error) {
	return callWorkspaceJSON[WorkspaceCloseResult](p, ctx, MethodWorkspaceClose, params, opts...)
}

func (p *Plugin) WorkspaceStat(ctx context.Context, params WorkspaceStatParams, opts ...CallOptions) (WorkspaceStatResult, error) {
	return callWorkspaceJSON[WorkspaceStatResult](p, ctx, MethodWorkspaceStat, params, opts...)
}

func (p *Plugin) WorkspaceListDir(ctx context.Context, params WorkspaceListDirParams, opts ...CallOptions) (WorkspaceListDirResult, error) {
	return callWorkspaceJSON[WorkspaceListDirResult](p, ctx, MethodWorkspaceListDir, params, opts...)
}

func (p *Plugin) WorkspaceReadFile(ctx context.Context, params WorkspaceReadFileParams, opts ...CallOptions) (WorkspaceReadFileResult, error) {
	return callWorkspaceJSON[WorkspaceReadFileResult](p, ctx, MethodWorkspaceReadFile, params, opts...)
}

func (p *Plugin) WorkspaceWriteFile(ctx context.Context, params WorkspaceWriteFileParams, opts ...CallOptions) (WorkspaceWriteFileResult, error) {
	return callWorkspaceJSON[WorkspaceWriteFileResult](p, ctx, MethodWorkspaceWriteFile, params, opts...)
}

func (p *Plugin) WorkspaceMkdirp(ctx context.Context, params WorkspacePathParams, opts ...CallOptions) (WorkspaceMkdirpResult, error) {
	return callWorkspaceJSON[WorkspaceMkdirpResult](p, ctx, MethodWorkspaceMkdirp, params, opts...)
}

func (p *Plugin) WorkspaceRename(ctx context.Context, params WorkspaceRenameParams, opts ...CallOptions) (WorkspaceRenameResult, error) {
	return callWorkspaceJSON[WorkspaceRenameResult](p, ctx, MethodWorkspaceRename, params, opts...)
}

func (p *Plugin) WorkspaceRemove(ctx context.Context, params WorkspacePathParams, opts ...CallOptions) (WorkspaceRemoveResult, error) {
	return callWorkspaceJSON[WorkspaceRemoveResult](p, ctx, MethodWorkspaceRemove, params, opts...)
}

// WorkspaceRemoveTree deletes a file, or a directory with all that is in it. It follows no link: one in there, or in its
// place, is deleted as the link it is. A directory with a git repository in it has to have been made with Own.
func (p *Plugin) WorkspaceRemoveTree(ctx context.Context, params WorkspacePathParams, opts ...CallOptions) (WorkspaceRemoveTreeResult, error) {
	return callWorkspaceJSON[WorkspaceRemoveTreeResult](p, ctx, MethodWorkspaceRemoveTree, params, opts...)
}

// WorkspaceLinkFile gives a file of any size a second place in the workspace: as another name for it where the file
// system has that, else as a copy. No link is followed on either way, and a file already at To is replaced.
func (p *Plugin) WorkspaceLinkFile(ctx context.Context, params WorkspaceLinkFileParams, opts ...CallOptions) (WorkspaceLinkFileResult, error) {
	return callWorkspaceJSON[WorkspaceLinkFileResult](p, ctx, MethodWorkspaceLinkFile, params, opts...)
}

func (p *Plugin) WorkspaceExec(ctx context.Context, params WorkspaceExecParams, opts ...CallOptions) (WorkspaceExecReceipt, error) {
	return callWorkspaceJSON[WorkspaceExecReceipt](p, ctx, MethodWorkspaceExec, params, opts...)
}

func (p *Plugin) WorkspaceExecCancel(ctx context.Context, params WorkspaceExecCancelParams, opts ...CallOptions) (WorkspaceExecCancelResult, error) {
	return callWorkspaceJSON[WorkspaceExecCancelResult](p, ctx, MethodWorkspaceExecCancel, params, opts...)
}

func (p *Plugin) WorkspaceExecReceipt(ctx context.Context, params WorkspaceExecReceiptParams, opts ...CallOptions) (WorkspaceExecReceipt, error) {
	return callWorkspaceJSON[WorkspaceExecReceipt](p, ctx, MethodWorkspaceExecReceipt, params, opts...)
}

func (p *Plugin) WorkspaceGit(ctx context.Context, params WorkspaceGitParams, opts ...CallOptions) (WorkspaceGitResult, error) {
	return callWorkspaceJSON[WorkspaceGitResult](p, ctx, MethodWorkspaceGit, params, opts...)
}
