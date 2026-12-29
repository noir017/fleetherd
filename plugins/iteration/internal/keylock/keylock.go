// Package keylock gives each key a lock of its own, so that slow work on one task keeps nobody else waiting.
package keylock

import (
	"context"
	"fmt"
	"sync"

	"github.com/noir017/fleetherd/plugins/iteration/internal/progress"
)

type Locks struct {
	mu sync.Mutex
	m  map[string]*entry
}

type entry struct {
	held  chan struct{} // has room for one: whoever put it there holds the lock
	users int
}

func (l *Locks) join(key string) *entry {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.m == nil {
		l.m = map[string]*entry{}
	}
	e := l.m[key]
	if e == nil {
		e = &entry{held: make(chan struct{}, 1)}
		l.m[key] = e
	}
	e.users++
	return e
}

func (l *Locks) leave(key string, e *entry) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if e.users--; e.users == 0 {
		delete(l.m, key)
	}
}

func (l *Locks) unlock(key string, e *entry) func() {
	return func() {
		<-e.held
		l.leave(key, e)
	}
}

// Lock waits for the key and returns its unlock.
func (l *Locks) Lock(key string) func() {
	e := l.join(key)
	e.held <- struct{}{}
	return l.unlock(key, e)
}

// LockCtx is Lock for work that may be let go of: it stops waiting when ctx ends, and then holds nothing.
func (l *Locks) LockCtx(ctx context.Context, key string) (unlock func(), err error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	e := l.join(key)
	select {
	case e.held <- struct{}{}:
		return l.unlock(key, e), nil
	default:
	}
	defer progress.At(ctx, 0, "waiting for the lock of "+key)()
	select {
	case e.held <- struct{}{}:
		return l.unlock(key, e), nil
	case <-ctx.Done():
		l.leave(key, e)
		return nil, fmt.Errorf("waiting for the lock of %s: %w", key, ctx.Err())
	}
}

// TryLock takes the key only when nobody holds it.
func (l *Locks) TryLock(key string) (unlock func(), ok bool) {
	e := l.join(key)
	select {
	case e.held <- struct{}{}:
		return l.unlock(key, e), true
	default:
		l.leave(key, e)
		return nil, false
	}
}
