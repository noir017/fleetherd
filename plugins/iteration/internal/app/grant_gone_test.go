package app

import (
	"context"
	"encoding/json"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
)

// Only the gateway can say that a grant is gone; when it does not answer, access is not asked for again.
func TestGrantGone(t *testing.T) {
	for name, c := range map[string]struct {
		revokedAt int
		err       error
		gone      bool
	}{
		"in force":    {0, nil, false},
		"revoked":     {1, nil, true},
		"not known":   {0, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "not found", json.RawMessage(`{"reason":"grant_not_found"}`)), true},
		"other error": {0, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "busy", nil), false},
		"no answer":   {0, context.DeadlineExceeded, false},
	} {
		var res gatewayplugin.GetScopeGrantResult
		if c.revokedAt > 0 {
			if err := json.Unmarshal([]byte(`{"grant":{"revokedAt":1}}`), &res); err != nil {
				t.Fatal(err)
			}
		}
		if got := grantGone(res, c.err); got != c.gone {
			t.Errorf("%s: gone = %v", name, got)
		}
	}
}
