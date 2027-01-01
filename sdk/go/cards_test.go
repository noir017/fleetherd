package gatewayplugin

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

type cardsFixture struct {
	PostRequest     PostCardParams         `json:"postRequest"`
	PostFormRequest PostCardParams         `json:"postFormRequest"`
	PostResult      PostCardResult         `json:"postResult"`
	UpdateRequest   UpdateCardParams       `json:"updateRequest"`
	CloseRequest    CloseCardParams        `json:"closeRequest"`
	PostOpenView    PostCardParams         `json:"postOpenViewRequest"`
	PostLocalized   PostCardParams         `json:"postLocalizedRequest"`
	ActionEvent     CardActionEventData    `json:"actionEvent"`
	SubmittedEvent  CardSubmittedEventData `json:"submittedEvent"`
	CancelledEvent  CardCancelledEventData `json:"cancelledEvent"`
}

func TestUiCardsFixture(t *testing.T) {
	fixturePath := filepath.Join("..", "..", "protocol", "gateway-plugins", "v1", "payloads", "ui-cards.json")
	raw, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	var fix cardsFixture
	if err := json.Unmarshal(raw, &fix); err != nil {
		t.Fatalf("unmarshal fixture: %v", err)
	}
	if fix.PostRequest.CardKey != "release-approval-42" || len(fix.PostRequest.Actions) != 2 {
		t.Fatalf("unexpected postRequest: %+v", fix.PostRequest)
	}
	if fix.PostFormRequest.Form == nil || len(fix.PostFormRequest.Form.Fields) != 4 {
		t.Fatalf("unexpected postFormRequest: %+v", fix.PostFormRequest)
	}
	if v := fix.PostOpenView.Actions[0].OpenView; v == nil || v.View != "viewer" || v.Key != "page-7" || v.Params["page"] != "page-7" {
		t.Fatalf("unexpected postOpenViewRequest: %+v", fix.PostOpenView)
	}
	if p := fix.PostLocalized; p.Title != "Sign-in needed" || p.TitleLocalized.Resolve("zh-CN") != "需要登录" ||
		p.Actions[0].LabelLocalized.Resolve("zh-CN") != "打开" || p.StatusTextLocalized.Resolve("zh-CN") != "等待中" {
		t.Fatalf("unexpected postLocalizedRequest: %+v", fix.PostLocalized)
	}
	if !fix.PostResult.Created || fix.PostResult.Card.State != CardStateOpen {
		t.Fatalf("unexpected postResult: %+v", fix.PostResult)
	}
	if fix.ActionEvent.ActionID != "approve" || fix.ActionEvent.Actor.UserID != "operator" {
		t.Fatalf("unexpected actionEvent: %+v", fix.ActionEvent)
	}
	if fix.SubmittedEvent.Values["version"] != "2.1.0" {
		t.Fatalf("unexpected submittedEvent: %+v", fix.SubmittedEvent)
	}
	if fix.CancelledEvent.CardKey != "release-params-42" {
		t.Fatalf("unexpected cancelledEvent: %+v", fix.CancelledEvent)
	}
}

// What the SDK sends is what the fixture holds, whichever way a text was given.
func TestUiCardsRequestsRoundTrip(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "protocol", "gateway-plugins", "v1", "payloads", "ui-cards.json"))
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	var wire map[string]json.RawMessage
	if err := json.Unmarshal(raw, &wire); err != nil {
		t.Fatalf("unmarshal fixture: %v", err)
	}
	for name, into := range map[string]any{
		"postRequest":          &PostCardParams{},
		"postOpenViewRequest":  &PostCardParams{},
		"postLocalizedRequest": &PostCardParams{},
		"updateRequest":        &UpdateCardParams{},
		"closeRequest":         &CloseCardParams{},
	} {
		if err := json.Unmarshal(wire[name], into); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		sent, err := json.Marshal(into)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		var got, want any
		_ = json.Unmarshal(sent, &got)
		_ = json.Unmarshal(wire[name], &want)
		if !reflect.DeepEqual(got, want) {
			t.Errorf("%s: sent %s, want %s", name, sent, wire[name])
		}
	}
	if sent, _ := json.Marshal(UpdateCardParams{OperationID: "op", CardID: "c"}); string(sent) != `{"operationId":"op","cardId":"c"}` {
		t.Errorf("an unset title or status must stay out of the request, sent %s", sent)
	}
}
