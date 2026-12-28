//go:build unix

package gatewayplugin

import (
	"os"
	"os/signal"
	"syscall"
)

func notifySIGPIPE() func() {
	ch := make(chan os.Signal, 1)
	signal.Notify(ch, syscall.SIGPIPE)
	return func() {
		signal.Stop(ch)
	}
}
