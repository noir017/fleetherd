package gatewayplugin

import (
	"bytes"
	"errors"
	"net"
	"testing"
)

func TestViewStreamConnRoundTripAndLimit(t *testing.T) {
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()

	a := NewViewStreamConn(c1, 64)
	b := NewViewStreamConn(c2, 64)

	if err := a.WriteFrame(make([]byte, 65)); !errors.Is(err, ErrViewStreamFrameTooLarge) {
		t.Fatalf("expected ErrViewStreamFrameTooLarge, got %v", err)
	}

	done := make(chan error, 1)
	go func() {
		if err := a.WriteFrame([]byte("frame-alpha")); err != nil {
			done <- err
			return
		}
		done <- a.WriteFrame([]byte{})
	}()

	got1, err := b.ReadFrame()
	if err != nil {
		t.Fatalf("ReadFrame 1: %v", err)
	}
	if !bytes.Equal(got1, []byte("frame-alpha")) {
		t.Fatalf("unexpected frame 1: %q", got1)
	}
	got2, err := b.ReadFrame()
	if err != nil {
		t.Fatalf("ReadFrame 2: %v", err)
	}
	if len(got2) != 0 {
		t.Fatalf("expected empty frame 2, got %d bytes", len(got2))
	}
	if err := <-done; err != nil {
		t.Fatalf("writer error: %v", err)
	}
}

func TestViewStreamConnRejectsOversizePeerFrame(t *testing.T) {
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()

	reader := NewViewStreamConn(c2, 32)
	go func() {
		// Write header claiming 100 bytes
		_, _ = c1.Write([]byte{0, 0, 0, 100})
	}()
	_, err := reader.ReadFrame()
	if !errors.Is(err, ErrViewStreamFrameTooLarge) {
		t.Fatalf("expected ErrViewStreamFrameTooLarge, got %v", err)
	}
}
