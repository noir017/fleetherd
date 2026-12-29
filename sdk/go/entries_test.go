package gatewayplugin

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"testing"
)

func TestEntriesPayloadsUnmarshal(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "protocol", "gateway-plugins", "v1", "payloads", "entries.json"))
	if err != nil {
		t.Fatalf("read entries.json: %v", err)
	}
	var fixture struct {
		SetEntriesGlobalRequest       SetEntriesParams `json:"setEntriesGlobalRequest"`
		SetEntriesConversationRequest SetEntriesParams `json:"setEntriesConversationRequest"`
		SetEntriesResponse            SetEntriesResult `json:"setEntriesResponse"`
		UIActionRequest               UIActionRequest  `json:"uiActionRequest"`
		UIActionResponseMessage       UIActionResponse `json:"uiActionResponseMessage"`
		UIActionResponseOpenView      UIActionResponse `json:"uiActionResponseOpenView"`
	}
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatalf("unmarshal fixture: %v", err)
	}
	if len(fixture.SetEntriesGlobalRequest.Items) != 1 || fixture.SetEntriesGlobalRequest.Items[0].ID != "board" {
		t.Fatalf("unexpected global request: %+v", fixture.SetEntriesGlobalRequest)
	}
	if fixture.SetEntriesConversationRequest.Conversation != "web:main/demo" {
		t.Fatalf("unexpected conversation: %q", fixture.SetEntriesConversationRequest.Conversation)
	}
	if fixture.UIActionRequest.Entry != "msg-inspect" || fixture.UIActionRequest.Context.Message != "m-42" {
		t.Fatalf("unexpected action request: %+v", fixture.UIActionRequest)
	}
	if fixture.UIActionResponseOpenView.OpenView == nil || fixture.UIActionResponseOpenView.OpenView.View != "browser-pane" {
		t.Fatalf("unexpected openView response: %+v", fixture.UIActionResponseOpenView)
	}
}

func TestHandleUIActionNilRejected(t *testing.T) {
	p, err := NewPlugin(Options{
		Reader:   bytes.NewReader(nil),
		Writer:   io.Discard,
		PluginID:      "demo",
		PluginVersion: "1.0.0",
	})
	if err != nil {
		t.Fatalf("NewPlugin: %v", err)
	}
	if err := p.HandleUIAction(nil); err == nil {
		t.Fatal("expected error for nil handler")
	}
	if err := p.HandleUIAction(func(_ context.Context, req UIActionRequest) (UIActionResponse, error) {
		return UIActionResponse{Message: "ok:" + req.Entry}, nil
	}); err != nil {
		t.Fatalf("unexpected error registering handler: %v", err)
	}
}
