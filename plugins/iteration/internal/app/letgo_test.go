package app

import (
	"bytes"
	"context"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/progress"
)

type lockedLog struct {
	mu sync.Mutex
	bytes.Buffer
}

func (l *lockedLog) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.Buffer.Write(p)
}

func (l *lockedLog) text() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.String()
}

// Work that gets nowhere is let go of, the log says where it was, and the same job can be done anew: also when the old
// one does not even stop when it is told to.
func TestStuckWorkIsLetGoOfAndTheLogSaysWhere(t *testing.T) {
	for _, deaf := range []bool{false, true} {
		b := newLiveBackground(t)
		b.start(context.Background())
		log := &lockedLog{}
		a := &App{logger: log}
		stuck, over := make(chan struct{}), make(chan struct{})
		release := make(chan struct{})
		b.do("task:it/T1", func(ctx context.Context) {
			defer progress.At(ctx, time.Nanosecond, "topics.open of T1")()
			close(stuck)
			if deaf {
				<-release
				return
			}
			<-ctx.Done()
			close(over)
		})
		within(t, "the job to begin", stuck)
		b.letGo(a.logLetGo)
		if got := log.text(); !strings.Contains(got, "task:it/T1") || !strings.Contains(got, "topics.open of T1") {
			t.Fatalf("the log does not say where: %q", got)
		}
		if deaf {
			b.letGo(a.logLetGo) // the next sweep: it is still there
		} else {
			within(t, "the job to stop", over)
		}
		for end := time.Now().Add(5 * time.Second); b.busy("task:it/T1"); time.Sleep(time.Millisecond) {
			if time.Now().After(end) {
				t.Fatal("the job is still held to be running")
			}
		}
		again := make(chan struct{})
		b.do("task:it/T1", func(context.Context) { close(again) })
		within(t, "the job done anew", again)
		close(release)
	}
}

// What is getting on is left alone, however long it takes in all.
func TestWorkThatGetsOnIsNotLetGoOf(t *testing.T) {
	b := newLiveBackground(t)
	b.start(context.Background())
	in, out := make(chan struct{}), make(chan struct{})
	var ended error
	done := make(chan struct{})
	b.do("task:it/T1", func(ctx context.Context) {
		defer progress.At(ctx, time.Hour, "git worktree")()
		close(in)
		<-out
		ended = ctx.Err()
		close(done)
	})
	within(t, "the job to begin", in)
	b.letGo(func(what, where string, _ time.Duration, _ bool) { t.Errorf("%s was let go of at %s", what, where) })
	b.letGo(func(string, string, time.Duration, bool) {})
	close(out)
	within(t, "the job to end", done)
	if ended != nil {
		t.Fatalf("its context ended: %v", ended)
	}
}
