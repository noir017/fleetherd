package gatewayplugin

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestNotificationsPayloadsUnmarshal(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "protocol", "gateway-plugins", "v1", "payloads", "ui-notifications.json"))
	if err != nil {
		t.Fatalf("read ui-notifications.json: %v", err)
	}
	var fixture struct {
		NotifyRequest  NotifyParams `json:"notifyRequest"`
		NotifyResponse NotifyResult `json:"notifyResponse"`
	}
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatalf("unmarshal fixture: %v", err)
	}
	req := fixture.NotifyRequest
	if req.OperationID != "notify-demo-1" || req.ID != "job:demo:r2" {
		t.Fatalf("unexpected notify request ids: %+v", req)
	}
	if req.Group == nil || req.Group.ID != "jobs" || req.Group.Title == nil || req.Group.Title.Resolve("zh-CN") != "任务" {
		t.Fatalf("unexpected group: %+v", req.Group)
	}
	if req.Title.Resolve("en") != "Job completed: Build" || req.Title.Resolve("zh-CN") != "任务已完成：Build" {
		t.Fatalf("unexpected title: %+v", req.Title)
	}
	if req.Body == nil || req.Body.Resolve("en") != "3/3 steps completed" {
		t.Fatalf("unexpected body: %+v", req.Body)
	}
	if req.OpenView == nil || req.OpenView.View != "dashboard" || req.OpenView.Mode != "tab" {
		t.Fatalf("unexpected openView: %+v", req.OpenView)
	}
	if !fixture.NotifyResponse.OK || fixture.NotifyResponse.ID != "job:demo:r2" || !fixture.NotifyResponse.Pushed {
		t.Fatalf("unexpected notify response: %+v", fixture.NotifyResponse)
	}
}
