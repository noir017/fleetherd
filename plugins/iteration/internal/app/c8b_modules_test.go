package app_test

import (
	"testing"

	"github.com/noir017/fleetherd/plugins/iteration/internal/app"
)

func TestC8bHandoffHandlersRegistered(t *testing.T) {
	a := app.New(app.Options{})
	handlers := a.SDKOptions().Handlers
	for _, method := range []string{
		"iteration.handoff.inputs",
		"iteration.handoff.check",
		"iteration.handoff.read",
	} {
		if _, ok := handlers[method]; !ok {
			t.Fatalf("expected handler %q to be registered", method)
		}
	}
}
