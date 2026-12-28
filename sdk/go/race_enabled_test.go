//go:build race

package gatewayplugin

import "time"

// Go's race detector adds ~1s of TSan finalization overhead inside os.Exit(0).
const realProcessExitLimit = 3500 * time.Millisecond
