package collab

import (
	"encoding/json"
	"errors"
	"testing"
)

func TestR4UnmarshalParamsRejectsUnknownFields(t *testing.T) {
	var in UpdateDependenciesInput
	raw := json.RawMessage(`{"iterationId":"iter-1","taskId":"T2","dependsOnTaskIds":["T1"]}`)
	err := unmarshalParams(raw, &in)
	if !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for unknown field dependsOnTaskIds, got %v", err)
	}
}
