//go:build !unix

package gatewayplugin

func notifySIGPIPE() func() {
	return func() {}
}
