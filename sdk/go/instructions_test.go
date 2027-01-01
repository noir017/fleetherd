package gatewayplugin

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestInstructionsManagePayloadFixtureRoundTrip(t *testing.T) {
	fixturePath := filepath.Join("..", "..", "protocol", "gateway-plugins", "v1", "payloads", "instructions-manage.json")
	raw, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	var doc struct {
		GetResult            ActiveInstructionsView         `json:"getResult"`
		ProposeRequest       ProposeInstructionsParams      `json:"proposeRequest"`
		ProposeResult        ProposeInstructionsResult      `json:"proposeResult"`
		ListProposalsRequest ListInstructionProposalsParams `json:"listProposalsRequest"`
		ListProposalsResult  ListInstructionProposalsResult `json:"listProposalsResult"`
		ListVersionsResult   ListInstructionVersionsResult  `json:"listVersionsResult"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("unmarshal fixture: %v", err)
	}
	if doc.GetResult.PluginID != "super-agent" || doc.GetResult.ActiveVersion != 2 {
		t.Fatalf("unexpected getResult: %+v", doc.GetResult)
	}
	if doc.ProposeRequest.BaseVersion == nil || *doc.ProposeRequest.BaseVersion != 2 {
		t.Fatalf("unexpected proposeRequest: %+v", doc.ProposeRequest)
	}
	if doc.ProposeResult.Proposal.Status != InstructionProposalPending {
		t.Fatalf("unexpected proposal status: %s", doc.ProposeResult.Proposal.Status)
	}
	if len(doc.ListProposalsResult.Proposals) != 1 || len(doc.ListVersionsResult.Versions) != 1 {
		t.Fatalf("unexpected list counts: proposals=%d versions=%d", len(doc.ListProposalsResult.Proposals), len(doc.ListVersionsResult.Versions))
	}
}
