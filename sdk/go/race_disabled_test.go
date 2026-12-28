//go:build !race

package gatewayplugin

import "time"

const realProcessExitLimit = 2 * time.Second
