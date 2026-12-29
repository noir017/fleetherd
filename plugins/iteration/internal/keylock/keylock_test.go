package keylock

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"
)

func TestLocksAreByKeyAndLeaveNothingBehind(t *testing.T) {
	var l Locks
	unlockA := l.Lock("a")
	done := make(chan struct{})
	go func() { l.Lock("b")(); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("b waited for a")
	}
	unlockA()

	var wg sync.WaitGroup
	n := 0
	for i := 0; i < 50; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer l.Lock("a")()
			n++
		}()
	}
	wg.Wait()
	if n != 50 || len(l.m) != 0 {
		t.Fatalf("n = %d, keys left = %d", n, len(l.m))
	}
}

func TestWaitingEndsWithItsContext(t *testing.T) {
	var l Locks
	unlock := l.Lock("a")
	if _, ok := l.TryLock("a"); ok {
		t.Fatal("two hold a")
	}
	ctx, cancel := context.WithCancel(context.Background())
	got := make(chan error, 1)
	go func() { _, err := l.LockCtx(ctx, "a"); got <- err }()
	select {
	case err := <-got:
		t.Fatalf("it did not wait: %v", err)
	case <-time.After(30 * time.Millisecond):
	}
	cancel()
	select {
	case err := <-got:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("it waits on after its context has ended")
	}
	unlock()
	again, err := l.LockCtx(context.Background(), "a")
	if err != nil {
		t.Fatal(err)
	}
	again()
	if free, ok := l.TryLock("a"); !ok {
		t.Fatal("a is free and could not be taken")
	} else {
		free()
	}
	if len(l.m) != 0 {
		t.Fatalf("%d keys left", len(l.m))
	}
}
