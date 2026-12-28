package gatewayplugin

import "time"

type timer interface {
	C() <-chan time.Time
	Stop() bool
}

type clock interface {
	NewTimer(d time.Duration) timer
}

type realClock struct{}

func (realClock) NewTimer(d time.Duration) timer {
	return realTimer{t: time.NewTimer(d)}
}

type realTimer struct {
	t *time.Timer
}

func (r realTimer) C() <-chan time.Time {
	return r.t.C
}

func (r realTimer) Stop() bool {
	return r.t.Stop()
}
