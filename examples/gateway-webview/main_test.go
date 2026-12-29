package main

import (
	"context"
	"encoding/json"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
)

func TestBoardStoreAndHandlers(t *testing.T) {
	store := newBoardStore()
	ctx := context.Background()

	res, err := handleBoardCall(ctx, nil, store, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     boardViewID,
		Method:   "board.state",
	})
	if err != nil {
		t.Fatalf("board.state failed: %v", err)
	}
	st, ok := res.(boardState)
	if !ok || len(st.Items) != 3 {
		t.Fatalf("unexpected initial state: %#v", res)
	}

	// Add item
	addParams, _ := json.Marshal(map[string]string{"title": "Verify offline bundle"})
	addRes, err := handleBoardCall(ctx, nil, store, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     boardViewID,
		Method:   "items.add",
		Params:   addParams,
	})
	if err != nil {
		t.Fatalf("items.add failed: %v", err)
	}
	addedMap := addRes.(map[string]any)
	addedItem := addedMap["item"].(boardItem)
	if addedItem.Title != "Verify offline bundle" || addedItem.Done {
		t.Fatalf("unexpected added item: %#v", addedItem)
	}

	// Toggle item
	toggleParams, _ := json.Marshal(map[string]string{"id": addedItem.ID})
	toggleRes, err := handleBoardCall(ctx, nil, store, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     boardViewID,
		Method:   "items.toggle",
		Params:   toggleParams,
	})
	if err != nil {
		t.Fatalf("items.toggle failed: %v", err)
	}
	toggledItem := toggleRes.(map[string]any)["item"].(boardItem)
	if !toggledItem.Done {
		t.Fatalf("expected item to be done after toggle")
	}

	// Reject empty title
	emptyParams, _ := json.Marshal(map[string]string{"title": "   "})
	if _, err := handleBoardCall(ctx, nil, store, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     boardViewID,
		Method:   "items.add",
		Params:   emptyParams,
	}); err == nil {
		t.Fatalf("expected error for empty title")
	}

	// Reject unknown method
	if _, err := handleBoardCall(ctx, nil, store, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     boardViewID,
		Method:   "unknown.op",
	}); err == nil {
		t.Fatalf("expected error for unknown method")
	}
}
