package gatewayplugin

import (
	"fmt"
	"io"
	"os"
	"time"
)

// DefaultShutdownGraceTimeout is the maximum time Run waits after connection close
// for OnShutdown and in-flight shutdown/ping responses before cancelling and exiting.
// It leaves margin under ExitGraceTimeout (2s) so the process exits before SIGTERM.
const DefaultShutdownGraceTimeout = 1500 * time.Millisecond

// ExitCode maps a terminal RunResult to a process exit code per the Gateway Plugin v1 specification.
// It returns 0 only for StopExit or StopEOF after protocol.shutdown was acknowledged; all other outcomes return 1.
func ExitCode(res RunResult) int {
	if res.Reason == StopExit {
		return 0
	}
	if res.Reason == StopEOF && res.ShutdownAcknowledged {
		return 0
	}
	return 1
}

// RunStdio wires opts to os.Stdin, os.Stdout, and os.Stderr (when unset), handles SIGPIPE via signal.Notify
// so broken pipes return normal write errors without terminating the process or affecting child processes,
// runs the plugin to completion, and returns the process exit code suitable for os.Exit.
func RunStdio(opts Options) int {
	stopSig := notifySIGPIPE()
	defer stopSig()

	if opts.Reader == nil {
		opts.Reader = os.Stdin
	}
	if opts.Writer == nil {
		opts.Writer = os.Stdout
	}
	if opts.Logger == nil {
		opts.Logger = os.Stderr
	}

	p, err := NewPlugin(opts)
	if err != nil {
		logBounded(opts.Logger, fmt.Sprintf("[gatewayplugin] invalid options: %v\n", err), 200*time.Millisecond)
		return 1
	}

	return ExitCode(p.Run())
}

func logBounded(w io.Writer, msg string, timeout time.Duration) {
	if w == nil || w == io.Discard {
		return
	}
	done := make(chan struct{})
	go func() {
		_, _ = io.WriteString(w, msg)
		close(done)
	}()
	t := time.NewTimer(timeout)
	defer t.Stop()
	select {
	case <-done:
	case <-t.C:
	}
}
