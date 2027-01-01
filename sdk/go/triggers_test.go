package gatewayplugin

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

type triggersFixture struct {
	UpsertRequest UpsertTriggerParams   `json:"upsertRequest"`
	UpsertResult  UpsertTriggerResult   `json:"upsertResult"`
	FiredEvent    TriggerFiredEventData `json:"firedEvent"`
	ScheduleFail  ScheduleFailedEventData `json:"scheduleFailedEvent"`
	PauseRequest  MutateTriggerParams   `json:"pauseRequest"`
	ResumeRequest MutateTriggerParams   `json:"resumeRequest"`
	DeleteRequest MutateTriggerParams   `json:"deleteRequest"`
	DeleteResult  DeleteTriggerResult   `json:"deleteResult"`
}

func TestTriggersManageFixture(t *testing.T) {
	fixturePath := filepath.Join("..", "..", "protocol", "gateway-plugins", "v1", "payloads", "triggers-manage.json")
	raw, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	var fix triggersFixture
	if err := json.Unmarshal(raw, &fix); err != nil {
		t.Fatalf("unmarshal fixture: %v", err)
	}
	if fix.UpsertRequest.Key != "nightly-sweep" || fix.UpsertRequest.Cron != "0 3 * * *" {
		t.Fatalf("unexpected upsertRequest: %+v", fix.UpsertRequest)
	}
	if !fix.UpsertResult.Created || fix.UpsertResult.Trigger.State != TriggerStateActive {
		t.Fatalf("unexpected upsertResult: %+v", fix.UpsertResult)
	}
	if fix.FiredEvent.Key != "nightly-sweep" || fix.FiredEvent.OneShot {
		t.Fatalf("unexpected firedEvent: %+v", fix.FiredEvent)
	}
	if fix.ScheduleFail.TaskID != "sch_0123456789abcdef" || fix.ScheduleFail.Kind != "bash" {
		t.Fatalf("unexpected scheduleFailedEvent: %+v", fix.ScheduleFail)
	}
	if !fix.DeleteResult.Deleted {
		t.Fatalf("unexpected deleteResult: %+v", fix.DeleteResult)
	}
}
