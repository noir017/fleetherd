package keylock

import (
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
