// Package progress keeps where a long piece of work is and how long it may stay there, so that one that gets nowhere can
// be let go of, and the log says where it was. A context without a tracker costs nothing.
package progress

import (
	"context"
	"sync"
	"time"
)

// Ordinary is how long work may stay in a place that names no limit of its own. No single call to the gateway, wait for
// the database or look at a directory takes that long.
const Ordinary = 2 * time.Minute

var epoch = time.Now()

// Clock is time as it passes on this machine. It does not jump when the time of day is set.
func Clock() time.Duration { return time.Since(epoch) }

type key struct{}

// Tracker is one piece of work.
type Tracker struct {
	mu     sync.Mutex
	places []place // the innermost last
}

type place struct {
	what  string
	since time.Duration // by Clock
	limit time.Duration
}

// Track returns a context whose places are kept in the Tracker.
func Track(ctx context.Context, what string, limit time.Duration) (context.Context, *Tracker) {
	t := &Tracker{places: []place{{what: what, since: Clock(), limit: limit}}}
	return context.WithValue(ctx, key{}, t), t
}

// At says that the work is at what from here on, until the returned function is called. limit 0 is Ordinary.
func At(ctx context.Context, limit time.Duration, what string) (left func()) {
	t, _ := ctx.Value(key{}).(*Tracker)
	if t == nil {
		return func() {}
	}
	if limit <= 0 {
		limit = Ordinary
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	depth := len(t.places)
	t.places = append(t.places, place{what: what, since: Clock(), limit: limit})
	return func() {
		t.mu.Lock()
		defer t.mu.Unlock()
		if len(t.places) > depth {
			t.places = t.places[:depth]
			t.places[depth-1].since = Clock() // back there, and getting on
		}
	}
}

// Overdue returns where the work is and since when, and whether it has been there for too long.
func (t *Tracker) Overdue() (where string, stayed time.Duration, overdue bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	for i, p := range t.places {
		if i > 0 {
			where += " > "
		}
		where += p.what
	}
	last := t.places[len(t.places)-1]
	stayed = Clock() - last.since
	return where, stayed, stayed > last.limit
}
