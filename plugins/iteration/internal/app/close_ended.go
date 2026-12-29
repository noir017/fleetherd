package app

import (
	"context"

	"github.com/noir017/fleetherd/plugins/iteration/internal/topicsclient"
)

func init() {
	registerHousekeeping("w1.close", closeEnded)
}

// closesAtOnce is how many sessions one round looks at.
const closesAtOnce = 20

// closeEnded ends the processes of sessions that are over and whose end nobody heard of: the plugin was away, or the
// gateway did not answer just then. The main agent's goes with its iteration.
func closeEnded(ctx context.Context, a *App) error {
	st, err := a.Store()
	if err != nil {
		return err
	}
	topics, err := a.TopicsClient()
	if err != nil {
		return nil
	}
	ids, err := st.ListTopicsToClose(ctx, closesAtOnce)
	if err != nil {
		return err
	}
	for _, id := range ids {
		if topicsclient.CloseEnded(ctx, topics, id, "", "iter-close-late:"+id) {
			if err := st.MarkTopicClosed(ctx, id); err != nil {
				return err
			}
		}
	}
	return nil
}
