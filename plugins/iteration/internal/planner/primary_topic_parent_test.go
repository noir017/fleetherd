package planner

import (
	"context"
	"strings"
	"testing"
)

func TestEnsurePrimaryTopicPersistsParentTopicID(t *testing.T) {
	ctx := context.Background()
	env := newTestEnv(t)
	env.seedIteration(t, "it-parent", "Group child sessions under primary topic")

	res, err := env.mgr.EnsurePrimaryTopic(ctx, EnsureTopicRequest{
		IterationID: "it-parent",
	})
	if err != nil {
		t.Fatalf("EnsurePrimaryTopic: %v", err)
	}
	if strings.TrimSpace(res.Session.TopicID) == "" {
		t.Fatal("expected non-empty primary topic id")
	}

	cfg, ok, err := env.st.GetDispatchConfig(ctx, "it-parent")
	if err != nil || !ok {
		t.Fatalf("GetDispatchConfig: ok=%v err=%v", ok, err)
	}
	if cfg.ParentTopicID != res.Session.TopicID {
		t.Fatalf("expected dispatch ParentTopicID=%q, got %q", res.Session.TopicID, cfg.ParentTopicID)
	}
}
