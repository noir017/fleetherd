package gatewayplugin

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

type cardsFixture struct {
	PostRequest     PostCardParams         `json:"postRequest"`
	PostFormRequest PostCardParams         `json:"postFormRequest"`
	PostResult      PostCardResult         `json:"postResult"`
	UpdateRequest   UpdateCardParams       `json:"updateRequest"`
	CloseRequest    CloseCardParams        `json:"closeRequest"`
	PostOpenView    PostCardParams         `json:"postOpenViewRequest"`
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
