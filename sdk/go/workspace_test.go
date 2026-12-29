package gatewayplugin

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestWorkspaceProtocolPayloads(t *testing.T) {
	filesFixture, err := os.ReadFile(filepath.Join("..", "..", "protocol", "gateway-plugins", "v1", "payloads", "workspace-files.json"))
	if err != nil {
		t.Fatalf("read workspace-files.json: %v", err)
	}
	var wf struct {
		OpenRequest      WorkspaceOpenParams      `json:"openRequest"`
		OpenResult       WorkspaceOpenResult      `json:"openResult"`
		StatRequest      WorkspaceStatParams      `json:"statRequest"`
		StatResult       WorkspaceStatResult      `json:"statResult"`
		ReadFileRequest  WorkspaceReadFileParams  `json:"readFileRequest"`
		ReadFileResult   WorkspaceReadFileResult  `json:"readFileResult"`
		WriteFileRequest WorkspaceWriteFileParams `json:"writeFileRequest"`
		WriteFileResult  WorkspaceWriteFileResult `json:"writeFileResult"`
	}
	if err := json.Unmarshal(filesFixture, &wf); err != nil {
		t.Fatalf("unmarshal workspace-files.json: %v", err)
	}
	if wf.OpenResult.WorkspaceRef == "" || !wf.StatResult.Exists || wf.WriteFileResult.SHA256 == "" {
		t.Fatalf("unexpected decoded workspace-files payload: %+v", wf)
	}
	if wf.ReadFileRequest.Offset == nil || *wf.ReadFileRequest.Offset != 262144 || !wf.ReadFileResult.EOF || wf.ReadFileResult.TotalSize != 262149 {
		t.Fatalf("unexpected decoded readFile payload: %+v", wf)
	}

	execFixture, err := os.ReadFile(filepath.Join("..", "..", "protocol", "gateway-plugins", "v1", "payloads", "workspace-exec.json"))
	if err != nil {
		t.Fatalf("read workspace-exec.json: %v", err)
	}
	var we struct {
		ExecRequest       WorkspaceExecParams       `json:"execRequest"`
		ExecReceipt       WorkspaceExecReceipt      `json:"execReceipt"`
		ExecCancelRequest WorkspaceExecCancelParams `json:"execCancelRequest"`
		ExecCancelResult  WorkspaceExecCancelResult `json:"execCancelResult"`
		GitRequest        WorkspaceGitParams        `json:"gitRequest"`
		GitResult         WorkspaceGitResult        `json:"gitResult"`
	}
	if err := json.Unmarshal(execFixture, &we); err != nil {
		t.Fatalf("unmarshal workspace-exec.json: %v", err)
	}
	if we.ExecRequest.Kind != WorkspaceExecCheck || we.ExecReceipt.Status != WorkspaceExecStatusCancelled || !we.ExecCancelResult.Cancelled {
		t.Fatalf("unexpected decoded workspace-exec payload: %+v", we)
	}
	if we.GitResult.ExitCode == nil || *we.GitResult.ExitCode != 0 {
		t.Fatalf("unexpected git result: %+v", we.GitResult)
	}
}
