package app

import (
	"context"
	"encoding/json"
	"sync"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
)

// "Pause all" of a main topic is the gateway's own switch and holds for every iteration: whatever runs is stopped, and
// anything new is refused. Until it is over nothing is begun here either, or each refusal would be put down as a failure
// of the job it was for.
type pauseAll struct {
	mu            sync.Mutex
	known, paused bool
}

func (a *App) pauseAllState() *pauseAll {
	if v, ok := a.service("w2.pause-all"); ok {
		return v.(*pauseAll)
	}
	return a.setService("w2.pause-all", &pauseAll{}).(*pauseAll)
}

func init() {
	registerModule("w2", func(r *Registry, a *App) {
		// Ahead of those who have the sessions go on: they ask whether work may begin.
		r.RegisterEventHandler("w2.pause-all", gatewayplugin.EventSourceGatewayTopics, OrderEventPrimary-60, a.handlePauseAllEvent)
		r.RegisterGapHandler("w2.pause-all", OrderStartupReconcile-10, func(context.Context) error {
			a.askAboutPauseAll()
			return nil
		})
	})
}

// askAboutPauseAll has the gateway asked again the next time somebody wants to know.
func (a *App) askAboutPauseAll() {
	s := a.pauseAllState()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.known = false
}

func (a *App) handlePauseAllEvent(_ context.Context, ev gatewayplugin.PluginEvent) (bool, error) {
	var data struct {
		PausedAll *bool `json:"pausedAll"`
	}
	if ev.Type != gatewayplugin.EventTopicControlChanged || json.Unmarshal(ev.Data, &data) != nil || data.PausedAll == nil {
		return false, nil
	}
	s := a.pauseAllState()
	s.mu.Lock()
	over := s.paused && !*data.PausedAll
	s.known, s.paused = true, *data.PausedAll
	s.mu.Unlock()
	if over {
		a.nudgeAll()
	}
	return false, nil
}

// pausedAll asks the gateway once, and hears of every change after that.
func (a *App) pausedAll(ctx context.Context) bool {
	s := a.pauseAllState()
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.known {
		return s.paused
	}
	topics, err := a.TopicsClient()
	if err != nil {
		return false
	}
	list, err := topics.ListTopics(ctx, gatewayplugin.ListTopicsParams{})
	if err != nil {
		return false
	}
	s.known, s.paused = true, false
	for _, t := range list.Topics {
		s.paused = s.paused || t.PausedAll
	}
	return s.paused
}
