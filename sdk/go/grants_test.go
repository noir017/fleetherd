package gatewayplugin

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

type grantsFixture struct {
	Capability  string `json:"capability"`
	EventSource string `json:"eventSource"`
	Methods     struct {
		Request struct {
			Request  RequestScopeGrantParams `json:"request"`
			Response RequestScopeGrantResult `json:"response"`
		} `json:"grants.request"`
		Get struct {
			Request  GetScopeGrantParams `json:"request"`
			Response GetScopeGrantResult `json:"response"`
		} `json:"grants.get"`
		List struct {
			Request  ListScopeGrantsParams `json:"request"`
			Response ListScopeGrantsResult `json:"response"`
		} `json:"grants.list"`
		Revoke struct {
			Request  RevokeScopeGrantParams `json:"request"`
			Response RevokeScopeGrantResult `json:"response"`
		} `json:"grants.revoke"`
	} `json:"methods"`
}

func TestScopeGrantFixtureAndJSONRoundTrip(t *testing.T) {
	fixturePath := filepath.Join("..", "..", "protocol", "gateway-plugins", "v1", "payloads", "grants-scope.json")
	raw, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	var fix grantsFixture
	if err := json.Unmarshal(raw, &fix); err != nil {
		t.Fatalf("unmarshal fixture: %v", err)
	}
	if fix.Capability != CapabilityGrantsScope || fix.EventSource != EventSourceGatewayGrants {
		t.Fatalf("unexpected capability/eventSource: %+v", fix)
	}
	if fix.Methods.Request.Request.ScopeID != "workflow-42" || len(fix.Methods.Request.Request.Agents) != 2 {
		t.Fatalf("unexpected request params: %+v", fix.Methods.Request.Request)
	}
	if fix.Methods.Request.Response.Grant.ApprovedBy != "human" || fix.Methods.Request.Response.Grant.GrantID != "grant_01" {
		t.Fatalf("unexpected grant response: %+v", fix.Methods.Request.Response.Grant)
	}
	if fix.Methods.Request.Request.Git == nil || !fix.Methods.Request.Request.Git.AllowCheckoutFastForward {
		t.Fatalf("expected allowCheckoutFastForward=true in request fixture: %+v", fix.Methods.Request.Request.Git)
	}
	if fix.Methods.Request.Response.Grant.Git == nil || !fix.Methods.Request.Response.Grant.Git.AllowCheckoutFastForward {
		t.Fatalf("expected allowCheckoutFastForward=true in grant response fixture: %+v", fix.Methods.Request.Response.Grant.Git)
	}
	if !fix.Methods.Revoke.Response.Revoked || fix.Methods.Revoke.Request.GrantID != "grant_01" {
		t.Fatalf("unexpected revoke fixture: %+v", fix.Methods.Revoke)
	}
}
