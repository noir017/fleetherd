package gatewayplugin

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestExitCode(t *testing.T) {
	cases := []struct {
		name string
		res  RunResult
		want int
	}{
		{"exit_without_shutdown", RunResult{Reason: StopExit, ShutdownAcknowledged: false}, 0},
		{"exit_after_shutdown", RunResult{Reason: StopExit, ShutdownAcknowledged: true}, 0},
		{"eof_after_shutdown", RunResult{Reason: StopEOF, ShutdownAcknowledged: true}, 0},
		{"eof_without_shutdown", RunResult{Reason: StopEOF, ShutdownAcknowledged: false}, 1},
		{"incomplete_frame_after_shutdown", RunResult{Reason: StopIncompleteFrame, ShutdownAcknowledged: true}, 1},
		{"frame_too_large", RunResult{Reason: StopFrameTooLarge, ShutdownAcknowledged: true}, 1},
		{"parse_error", RunResult{Reason: StopParseError, ShutdownAcknowledged: true}, 1},
		{"read_error", RunResult{Reason: StopReadError, ShutdownAcknowledged: true}, 1},
		{"writer_broken", RunResult{Reason: StopWriterBroken, ShutdownAcknowledged: true}, 1},
		{"unsupported_api_version", RunResult{Reason: StopUnsupportedAPIVersion}, 1},
		{"already_started", RunResult{Reason: StopNone, Err: ErrAlreadyStarted}, 1},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := ExitCode(tc.res); got != tc.want {
				t.Fatalf("ExitCode(%+v) = %d, want %d", tc.res, got, tc.want)
			}
		})
	}
}

func TestOnInitialized_FiresOnceCanCallAndRecoversPanic(t *testing.T) {
	t.Run("fires_once_and_can_call_gateway", func(t *testing.T) {
		inR, inW := io.Pipe()
		out := newFrameCaptureWriter()
		logBuf := &syncBuffer{}

		var initCalls atomic.Int32
		pingResCh := make(chan string, 1)
		pingErrCh := make(chan error, 1)

		p, err := NewPlugin(Options{
			Reader:        inR,
			Writer:        out,
			PluginID:      "demo-plugin",
			PluginVersion: "0.2.0",
			Logger:        logBuf,
			OnInitialized: func(ctx context.Context, plug *Plugin) {
				initCalls.Add(1)
				if PluginFromContext(ctx) != plug {
					pingErrCh <- errors.New("PluginFromContext mismatch")
					return
				}
				raw, callErr := plug.Call(ctx, MethodPing, map[string]any{"payload": "ready"})
				if callErr != nil {
					pingErrCh <- callErr
					return
				}
				pingResCh <- string(raw)
			},
		})
		if err != nil {
			t.Fatalf("NewPlugin: %v", err)
		}

		runDone := make(chan RunResult, 1)
		go func() { runDone <- p.Run() }()
		var exited bool
		defer func() {
			_ = inW.Close()
			if !exited {
				<-runDone
			}
		}()

		// Complete handshake.
		_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","id":1,"method":"protocol.initialize","params":{"apiVersion":1,"pluginId":"demo-plugin","gatewayVersion":"4.2.0","capabilities":{"available":[]},"config":{}}}`+"\n")
		select {
		case <-out.lineCh:
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for initialize response")
		}

		// Send protocol.initialized twice.
		_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","method":"protocol.initialized","params":{"grantedCapabilities":[]}}`+"\n")
		_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","method":"protocol.initialized","params":{"grantedCapabilities":[]}}`+"\n")

		// Receive the outgoing ping triggered inside OnInitialized.
		var pingReq Message
		select {
		case line := <-out.lineCh:
			if err := json.Unmarshal([]byte(line), &pingReq); err != nil {
				t.Fatalf("unmarshal ping req: %v", err)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for outgoing ping from OnInitialized")
		}
		if pingReq.Method != MethodPing {
			t.Fatalf("outgoing method = %q, want %q", pingReq.Method, MethodPing)
		}

		// Reply to the plugin's ping.
		_, _ = fmt.Fprintf(inW, `{"jsonrpc":"2.0","id":%s,"result":{"ok":true,"echo":"ready"}}`+"\n", string(pingReq.ID))

		select {
		case err := <-pingErrCh:
			t.Fatalf("OnInitialized Call failed: %v", err)
		case got := <-pingResCh:
			if !strings.Contains(got, `"echo":"ready"`) {
				t.Fatalf("OnInitialized ping result = %s, want echo ready", got)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for OnInitialized ping result")
		}

		// Exit cleanly and verify OnInitialized ran exactly once.
		_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","method":"protocol.exit","params":{}}`+"\n")
		select {
		case res := <-runDone:
			exited = true
			if res.Reason != StopExit {
				t.Fatalf("Reason = %v, want StopExit", res.Reason)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for exit")
		}
		if got := initCalls.Load(); got != 1 {
			t.Fatalf("OnInitialized called %d times, want 1", got)
		}
	})

	t.Run("panic_in_OnInitialized_is_logged_and_contained", func(t *testing.T) {
		inR, inW := io.Pipe()
		out := newFrameCaptureWriter()
		logBuf := &syncBuffer{}
		panicked := make(chan struct{})

		p, err := NewPlugin(Options{
			Reader:        inR,
			Writer:        out,
			PluginID:      "demo-plugin",
			PluginVersion: "0.2.0",
			Logger:        logBuf,
			OnInitialized: func(ctx context.Context, plug *Plugin) {
				defer close(panicked)
				panic("boom-on-init")
			},
		})
		if err != nil {
			t.Fatalf("NewPlugin: %v", err)
		}

		runDone := make(chan RunResult, 1)
		go func() { runDone <- p.Run() }()
		defer func() {
			_ = inW.Close()
			<-runDone
		}()

		_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","id":1,"method":"protocol.initialize","params":{"apiVersion":1,"pluginId":"demo-plugin","gatewayVersion":"4.2.0","capabilities":{"available":[]},"config":{}}}`+"\n")
		<-out.lineCh
		_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","method":"protocol.initialized","params":{"grantedCapabilities":[]}}`+"\n")

		select {
		case <-panicked:
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for OnInitialized panic")
		}

		// Plugin must remain alive and answer protocol.ping.
		_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","id":2,"method":"protocol.ping","params":{"payload":"still-alive"}}`+"\n")
		select {
		case line := <-out.lineCh:
			if !strings.Contains(line, `"still-alive"`) {
				t.Fatalf("unexpected ping reply: %s", line)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for ping reply after OnInitialized panic")
		}

		if !strings.Contains(logBuf.String(), "boom-on-init") {
			t.Fatalf("log missing panic detail: %q", logBuf.String())
		}
	})
}

func TestOnShutdown_AsyncCallConcurrentPingAndDuplicateOrCancel(t *testing.T) {
	t.Run("runs_before_ack_can_call_gateway_and_answers_ping", func(t *testing.T) {
		inR, inW := io.Pipe()
		out := newFrameCaptureWriter()
		logBuf := &syncBuffer{}

		var hookRuns atomic.Int32
		hookDone := make(chan struct{})
		callResultCh := make(chan string, 1)

		p, err := NewPlugin(Options{
			Reader:        inR,
			Writer:        out,
			PluginID:      "demo-plugin",
			PluginVersion: "0.2.0",
			Logger:        logBuf,
			OnShutdown: func(ctx context.Context) error {
				hookRuns.Add(1)
				plug := PluginFromContext(ctx)
				raw, callErr := plug.Call(ctx, MethodPing, map[string]any{"payload": "save-state"})
				if callErr != nil {
					return callErr
				}
				callResultCh <- string(raw)
				close(hookDone)
				return nil
			},
		})
		if err != nil {
			t.Fatalf("NewPlugin: %v", err)
		}
		p.setInitializedForTest(nil)

		runDone := make(chan RunResult, 1)
		go func() { runDone <- p.Run() }()
		var exited bool
		defer func() {
			_ = inW.Close()
			if !exited {
				<-runDone
			}
		}()

		// Send protocol.shutdown.
		_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","id":10,"method":"protocol.shutdown","params":{"reason":"stop"}}`+"\n")

		// Expect plugin's outgoing ping BEFORE any shutdown ack.
		var outReq Message
		select {
		case line := <-out.lineCh:
			if err := json.Unmarshal([]byte(line), &outReq); err != nil {
				t.Fatalf("unmarshal outgoing req: %v", err)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for outgoing call from OnShutdown")
		}
		if outReq.Method != MethodPing {
			t.Fatalf("expected outgoing protocol.ping before shutdown ack, got %s", outReq.Method)
		}

		// While OnShutdown is still waiting, gateway sends a ping and must get a reply.
		_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","id":11,"method":"protocol.ping","params":{"payload":"mid-shutdown"}}`+"\n")
		select {
		case line := <-out.lineCh:
			if !strings.Contains(line, `"id":11`) || !strings.Contains(line, `"mid-shutdown"`) {
				t.Fatalf("unexpected mid-shutdown ping reply: %s", line)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for mid-shutdown ping reply")
		}

		// Now answer the plugin's outgoing ping so OnShutdown finishes.
		_, _ = fmt.Fprintf(inW, `{"jsonrpc":"2.0","id":%s,"result":{"ok":true,"echo":"save-state"}}`+"\n", string(outReq.ID))

		// Shutdown ack {} must arrive AFTER hookDone.
		select {
		case line := <-out.lineCh:
			select {
			case <-hookDone:
			default:
				t.Fatalf("received shutdown ack before OnShutdown completed: %s", line)
			}
			if !strings.Contains(line, `"id":10`) || !strings.Contains(line, `"result":{}`) {
				t.Fatalf("unexpected shutdown ack: %s", line)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for shutdown ack")
		}

		if got := <-callResultCh; !strings.Contains(got, `"save-state"`) {
			t.Fatalf("OnShutdown Call result = %s", got)
		}

		// Close stdin -> EOF after acknowledged shutdown => ExitCode 0.
		_ = inW.Close()
		res := <-runDone
		exited = true
		if res.Reason != StopEOF || !res.ShutdownAcknowledged || ExitCode(res) != 0 {
			t.Fatalf("RunResult = %+v (exit=%d), want StopEOF+ack (exit=0)", res, ExitCode(res))
		}
		if hookRuns.Load() != 1 {
			t.Fatalf("OnShutdown ran %d times, want 1", hookRuns.Load())
		}
	})

	t.Run("exit_during_shutdown_waits_for_ack_before_exiting", func(t *testing.T) {
		inR, inW := io.Pipe()
		out := newFrameCaptureWriter()
		releaseHook := make(chan struct{})
		hookStarted := make(chan struct{})

		p, err := NewPlugin(Options{
			Reader:        inR,
			Writer:        out,
			PluginID:      "demo-plugin",
			PluginVersion: "0.2.0",
			Logger:        io.Discard,
			OnShutdown: func(ctx context.Context) error {
				close(hookStarted)
				<-releaseHook
				return nil
			},
		})
		if err != nil {
			t.Fatalf("NewPlugin: %v", err)
		}
		p.setInitializedForTest(nil)

		runDone := make(chan RunResult, 1)
		go func() { runDone <- p.Run() }()
		var exited bool
		defer func() {
			_ = inW.Close()
			if !exited {
				<-runDone
			}
		}()

		_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","id":20,"method":"protocol.shutdown","params":{}}`+"\n")
		<-hookStarted
		// Send protocol.exit BEFORE OnShutdown finishes.
		_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","method":"protocol.exit","params":{}}`+"\n")

		// Release hook; plugin must send {} first, then exit with StopExit.
		close(releaseHook)

		select {
		case line := <-out.lineCh:
			if !strings.Contains(line, `"id":20`) || !strings.Contains(line, `"result":{}`) {
				t.Fatalf("unexpected frame: %s", line)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for shutdown ack before exit")
		}

		select {
		case res := <-runDone:
			exited = true
			if res.Reason != StopExit || !res.ShutdownAcknowledged || ExitCode(res) != 0 {
				t.Fatalf("RunResult = %+v, want StopExit + ShutdownAcknowledged", res)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for Run to finish")
		}
	})

	t.Run("duplicate_shutdown_and_cancel_behavior", func(t *testing.T) {
		inR, inW := io.Pipe()
		out := newFrameCaptureWriter()
		var hookRuns atomic.Int32
		hookStarted := make(chan struct{})
		releaseHook := make(chan struct{})

		p, err := NewPlugin(Options{
			Reader:        inR,
			Writer:        out,
			PluginID:      "demo-plugin",
			PluginVersion: "0.2.0",
			Logger:        io.Discard,
			OnShutdown: func(ctx context.Context) error {
				hookRuns.Add(1)
				close(hookStarted)
				<-releaseHook
				return nil
			},
		})
		if err != nil {
			t.Fatalf("NewPlugin: %v", err)
		}
		p.setInitializedForTest(nil)

		runDone := make(chan RunResult, 1)
		go func() { runDone <- p.Run() }()
		var exited bool
		defer func() {
			_ = inW.Close()
			if !exited {
				<-runDone
			}
		}()

		// First shutdown (id=30), then second shutdown (id=31), then cancel id=30.
		_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","id":30,"method":"protocol.shutdown","params":{}}`+"\n")
		<-hookStarted
		_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","id":31,"method":"protocol.shutdown","params":{}}`+"\n")
		_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","method":"protocol.cancel","params":{"id":30,"reason":"timeout"}}`+"\n")

		// Expect -32800 for id=30 while OnShutdown continues running.
		select {
		case line := <-out.lineCh:
			if !strings.Contains(line, `"id":30`) || !strings.Contains(line, `-32800`) {
				t.Fatalf("expected -32800 for id 30, got: %s", line)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for cancel response on id 30")
		}

		// Release hook; id=31 gets {}.
		close(releaseHook)
		select {
		case line := <-out.lineCh:
			if !strings.Contains(line, `"id":31`) || !strings.Contains(line, `"result":{}`) {
				t.Fatalf("expected {} for id 31, got: %s", line)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for ack on id 31")
		}

		_ = inW.Close()
		res := <-runDone
		exited = true
		if !res.ShutdownAcknowledged || ExitCode(res) != 0 {
			t.Fatalf("RunResult = %+v, want ShutdownAcknowledged=true", res)
		}
		if hookRuns.Load() != 1 {
			t.Fatalf("OnShutdown ran %d times, want 1", hookRuns.Load())
		}
	})

	t.Run("cancelled_only_shutdown_does_not_acknowledge", func(t *testing.T) {
		inR, inW := io.Pipe()
		out := newFrameCaptureWriter()
		hookStarted := make(chan struct{})
		releaseHook := make(chan struct{})
		hookFinished := make(chan struct{})

		p, err := NewPlugin(Options{
			Reader:        inR,
			Writer:        out,
			PluginID:      "demo-plugin",
			PluginVersion: "0.2.0",
			Logger:        io.Discard,
			OnShutdown: func(ctx context.Context) error {
				close(hookStarted)
				<-releaseHook
				close(hookFinished)
				return nil
			},
		})
		if err != nil {
			t.Fatalf("NewPlugin: %v", err)
		}
		p.setInitializedForTest(nil)

		runDone := make(chan RunResult, 1)
		go func() { runDone <- p.Run() }()

		_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","id":40,"method":"protocol.shutdown","params":{}}`+"\n")
		<-hookStarted
		_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","method":"protocol.cancel","params":{"id":40}}`+"\n")
		line := <-out.lineCh
		if !strings.Contains(line, `-32800`) {
			t.Fatalf("expected -32800, got %s", line)
		}
		close(releaseHook)
		<-hookFinished
		_ = inW.Close()

		res := <-runDone
		if res.ShutdownAcknowledged || ExitCode(res) != 1 {
			t.Fatalf("RunResult = %+v, want ShutdownAcknowledged=false and exit 1", res)
		}
	})
}

func TestOnShutdown_ErrorPanicGoexit(t *testing.T) {
	modes := []struct {
		name      string
		hook      func(context.Context) error
		wantInLog string
	}{
		{
			name:      "error",
			hook:      func(context.Context) error { return errors.New("flush-disk-failed") },
			wantInLog: "flush-disk-failed",
		},
		{
			name:      "panic",
			hook:      func(context.Context) error { panic("shutdown-kaboom") },
			wantInLog: "shutdown-kaboom",
		},
		{
			name:      "goexit",
			hook:      func(context.Context) error { runtime.Goexit(); return nil },
			wantInLog: "runtime.Goexit",
		},
	}

	for _, tc := range modes {
		for _, sendExit := range []bool{true, false} {
			suffix := "eof"
			if sendExit {
				suffix = "exit"
			}
			t.Run(tc.name+"_"+suffix, func(t *testing.T) {
				inR, inW := io.Pipe()
				out := newFrameCaptureWriter()
				logBuf := &syncBuffer{}

				p, err := NewPlugin(Options{
					Reader:        inR,
					Writer:        out,
					PluginID:      "demo-plugin",
					PluginVersion: "0.2.0",
					Logger:        logBuf,
					OnShutdown:    tc.hook,
				})
				if err != nil {
					t.Fatalf("NewPlugin: %v", err)
				}
				p.setInitializedForTest(nil)

				runDone := make(chan RunResult, 1)
				go func() { runDone <- p.Run() }()

				_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","id":50,"method":"protocol.shutdown","params":{}}`+"\n")
				select {
				case line := <-out.lineCh:
					if !strings.Contains(line, `"id":50`) || !strings.Contains(line, `-32603`) {
						t.Fatalf("expected -32603 for failed shutdown, got: %s", line)
					}
				case <-time.After(5 * time.Second):
					t.Fatalf("timed out waiting for -32603")
				}

				if !strings.Contains(logBuf.String(), tc.wantInLog) {
					t.Fatalf("log missing %q: %q", tc.wantInLog, logBuf.String())
				}

				if sendExit {
					_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","method":"protocol.exit","params":{}}`+"\n")
				}
				_ = inW.Close()

				res := <-runDone
				if res.ShutdownAcknowledged {
					t.Fatalf("ShutdownAcknowledged = true, want false")
				}
				wantExit := 1
				if sendExit {
					wantExit = 0
				}
				if got := ExitCode(res); got != wantExit {
					t.Fatalf("ExitCode(%+v) = %d, want %d", res, got, wantExit)
				}
			})
		}
	}
}

func TestOnShutdown_RunsOnceBeforeHandshakeDisconnect(t *testing.T) {
	inR, inW := io.Pipe()
	out := newFrameCaptureWriter()
	var runs atomic.Int32

	p, err := NewPlugin(Options{
		Reader:        inR,
		Writer:        out,
		PluginID:      "demo-plugin",
		PluginVersion: "0.2.0",
		Logger:        io.Discard,
		OnShutdown: func(ctx context.Context) error {
			runs.Add(1)
			return nil
		},
	})
	if err != nil {
		t.Fatalf("NewPlugin: %v", err)
	}

	runDone := make(chan RunResult, 1)
	go func() { runDone <- p.Run() }()

	_ = inW.Close()
	res := <-runDone
	if res.Reason != StopEOF || ExitCode(res) != 1 {
		t.Fatalf("RunResult = %+v, want StopEOF (exit 1)", res)
	}
	if runs.Load() != 1 {
		t.Fatalf("OnShutdown ran %d times on pre-handshake EOF, want 1", runs.Load())
	}
}

func TestShutdownGraceTimeout_FakeClock(t *testing.T) {
	for _, reason := range []string{"eof", "exit"} {
		t.Run("hanging_shutdown_hook_"+reason, func(t *testing.T) {
			inR, inW := io.Pipe()
			out := newFrameCaptureWriter()
			logBuf := &syncBuffer{}
			clk := newFakeClock()

			hookStarted := make(chan struct{})
			ctxCancelled := make(chan error, 1)
			releaseHook := make(chan struct{})

			p, err := NewPlugin(Options{
				Reader:        inR,
				Writer:        out,
				PluginID:      "demo-plugin",
				PluginVersion: "0.2.0",
				Logger:        logBuf,
				OnShutdown: func(ctx context.Context) error {
					close(hookStarted)
					<-ctx.Done()
					ctxCancelled <- ctx.Err()
					// Deliberately keep blocking even after cancellation!
					<-releaseHook
					return nil
				},
			})
			if err != nil {
				t.Fatalf("NewPlugin: %v", err)
			}
			p.setInitializedForTest(nil)
			p.setClockForTest(clk)

			runDone := make(chan RunResult, 1)
			go func() { runDone <- p.Run() }()
			defer close(releaseHook)

			if reason == "exit" {
				_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","method":"protocol.exit","params":{}}`+"\n")
			} else {
				_ = inW.Close()
			}

			<-hookStarted
			clk.waitActiveTimers(t, 1)

			// Advance just short of timeout: Run must still be waiting.
			clk.Advance(DefaultShutdownGraceTimeout - 10*time.Millisecond)
			select {
			case res := <-runDone:
				t.Fatalf("Run returned early before grace timeout: %+v", res)
			default:
			}

			// Advance past grace timeout: ctx must cancel and Run must return promptly.
			clk.Advance(10 * time.Millisecond)
			select {
			case err := <-ctxCancelled:
				if !errors.Is(err, context.Canceled) {
					t.Fatalf("shutdown ctx err = %v, want context.Canceled", err)
				}
			case <-time.After(5 * time.Second):
				t.Fatalf("shutdown ctx was not cancelled at grace timeout")
			}
			select {
			case res := <-runDone:
				if reason == "exit" && res.Reason != StopExit {
					t.Fatalf("Reason = %v, want StopExit", res.Reason)
				}
				if reason == "eof" && res.Reason != StopEOF {
					t.Fatalf("Reason = %v, want StopEOF", res.Reason)
				}
			case <-time.After(5 * time.Second):
				t.Fatalf("Run did not return after grace timeout")
			}
			_ = inW.Close()
		})
	}
}

func TestPingShutdownExitBurst_200Iterations(t *testing.T) {
	const iterations = 200
	for i := 0; i < iterations; i++ {
		inR, inW := io.Pipe()
		out := newFrameCaptureWriter()

		p, err := NewPlugin(Options{
			Reader:        inR,
			Writer:        out,
			PluginID:      "demo-plugin",
			PluginVersion: "0.2.0",
			Logger:        io.Discard,
		})
		if err != nil {
			t.Fatalf("iter %d: NewPlugin: %v", i, err)
		}
		p.setInitializedForTest(nil)

		runDone := make(chan RunResult, 1)
		go func() { runDone <- p.Run() }()

		burst := `{"jsonrpc":"2.0","id":1,"method":"protocol.ping","params":{"payload":"hi"}}` + "\n" +
			`{"jsonrpc":"2.0","id":2,"method":"protocol.shutdown","params":{}}` + "\n" +
			`{"jsonrpc":"2.0","method":"protocol.exit","params":{}}` + "\n"
		if _, err := io.WriteString(inW, burst); err != nil {
			t.Fatalf("iter %d: write burst: %v", i, err)
		}
		_ = inW.Close()

		select {
		case res := <-runDone:
			if res.Reason != StopExit || !res.ShutdownAcknowledged || ExitCode(res) != 0 {
				t.Fatalf("iter %d: RunResult = %+v, want StopExit+ack", i, res)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("iter %d: timed out waiting for Run", i)
		}

		lines := out.snapshot()
		if len(lines) != 2 {
			t.Fatalf("iter %d: got %d frames (%v), want 2 (ping + shutdown)", i, len(lines), lines)
		}
		var sawPing, sawShutdown bool
		for _, line := range lines {
			if strings.Contains(line, `"id":1`) && strings.Contains(line, `"echo":"hi"`) {
				sawPing = true
			}
			if strings.Contains(line, `"id":2`) && strings.Contains(line, `"result":{}`) {
				sawShutdown = true
			}
		}
		if !sawPing || !sawShutdown {
			t.Fatalf("iter %d: missing reply (ping=%v shutdown=%v): %v", i, sawPing, sawShutdown, lines)
		}
	}
}

// TestHelperPluginProcess is invoked as a subprocess by real-process tests below.
func TestHelperPluginProcess(t *testing.T) {
	mode := os.Getenv("GATEWAYPLUGIN_TEST_HELPER")
	if mode == "" {
		return
	}

	markerPath := os.Getenv("GATEWAYPLUGIN_MARKER_FILE")
	var markerMu sync.Mutex
	recordShutdown := func() {
		if markerPath == "" {
			return
		}
		markerMu.Lock()
		defer markerMu.Unlock()
		f, err := os.OpenFile(markerPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
		if err != nil {
			return
		}
		_, _ = f.WriteString("shutdown\n")
		_ = f.Close()
	}

	opts := Options{
		PluginID:      "helper-plugin",
		PluginVersion: "0.1.0",
		OnShutdown: func(ctx context.Context) error {
			recordShutdown()
			if mode == "hang-shutdown" {
				select {}
			}
			return nil
		},
		Handlers: map[string]Handler{
			"demo.hang": func(ctx context.Context, params json.RawMessage) (any, error) {
				// Deliberately ignore ctx.Done().
				select {}
			},
			"demo.big": func(ctx context.Context, params json.RawMessage) (any, error) {
				// Return ~500 KB payload to fill the stdout pipe buffer when peer does not read.
				_, _ = fmt.Fprintln(os.Stderr, "big-started")
				return map[string]any{"blob": strings.Repeat("x", 500_000)}, nil
			},
		},
	}

	if mode == "invalid-options" {
		opts.PluginID = "INVALID_ID"
	}

	os.Exit(RunStdio(opts))
}

type helperProc struct {
	cmd        *exec.Cmd
	stdin      io.WriteCloser
	stdout     io.ReadCloser
	stderr     io.ReadCloser
	markerFile string
}

func startHelperProc(t *testing.T, mode string) *helperProc {
	t.Helper()
	markerFile := filepath.Join(t.TempDir(), "shutdown.marker")
	cmd := exec.Command(os.Args[0], "-test.run=^TestHelperPluginProcess$")
	cmd.Env = append(os.Environ(),
		"GATEWAYPLUGIN_TEST_HELPER="+mode,
		"GATEWAYPLUGIN_MARKER_FILE="+markerFile,
	)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatalf("StdinPipe: %v", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatalf("StdoutPipe: %v", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		t.Fatalf("StderrPipe: %v", err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatalf("cmd.Start: %v", err)
	}
	return &helperProc{
		cmd:        cmd,
		stdin:      stdin,
		stdout:     stdout,
		stderr:     stderr,
		markerFile: markerFile,
	}
}

func (hp *helperProc) waitExitCode(t *testing.T, limit time.Duration) int {
	t.Helper()
	errCh := make(chan error, 1)
	go func() {
		errCh <- hp.cmd.Wait()
	}()
	select {
	case err := <-errCh:
		if err == nil {
			return 0
		}
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			return exitErr.ExitCode()
		}
		t.Fatalf("unexpected Wait error: %v", err)
		return -1
	case <-time.After(limit):
		_ = hp.cmd.Process.Kill()
		<-errCh
		t.Fatalf("helper process did not exit within %s", limit)
		return -1
	}
}

func (hp *helperProc) shutdownCount(t *testing.T) int {
	t.Helper()
	b, err := os.ReadFile(hp.markerFile)
	if os.IsNotExist(err) {
		return 0
	}
	if err != nil {
		t.Fatalf("ReadFile marker: %v", err)
	}
	trimmed := strings.TrimSpace(string(b))
	if trimmed == "" {
		return 0
	}
	return len(strings.Split(trimmed, "\n"))
}

func doHelperHandshake(t *testing.T, stdin io.Writer, stdout *bufio.Reader) {
	t.Helper()
	_, err := io.WriteString(stdin, `{"jsonrpc":"2.0","id":1,"method":"protocol.initialize","params":{"apiVersion":1,"pluginId":"helper-plugin","gatewayVersion":"4.2.0","capabilities":{"available":[]},"config":{}}}`+"\n")
	if err != nil {
		t.Fatalf("write initialize: %v", err)
	}
	line, err := readLineWithTimeout(stdout, 5*time.Second)
	if err != nil {
		t.Fatalf("read initialize reply: %v", err)
	}
	if !strings.Contains(line, `"pluginId":"helper-plugin"`) {
		t.Fatalf("unexpected initialize reply: %s", line)
	}
	_, err = io.WriteString(stdin, `{"jsonrpc":"2.0","method":"protocol.initialized","params":{"grantedCapabilities":[]}}`+"\n")
	if err != nil {
		t.Fatalf("write initialized: %v", err)
	}
}

func readLineWithTimeout(r *bufio.Reader, timeout time.Duration) (string, error) {
	type res struct {
		line string
		err  error
	}
	ch := make(chan res, 1)
	go func() {
		line, err := r.ReadString('\n')
		ch <- res{line: line, err: err}
	}()
	select {
	case out := <-ch:
		return out.line, out.err
	case <-time.After(timeout):
		return "", errors.New("timed out waiting for line")
	}
}

func TestRealProcess_ExitCodes(t *testing.T) {
	t.Run("exit_notification_returns_0", func(t *testing.T) {
		hp := startHelperProc(t, "normal")
		br := bufio.NewReader(hp.stdout)
		doHelperHandshake(t, hp.stdin, br)
		_, _ = io.WriteString(hp.stdin, `{"jsonrpc":"2.0","method":"protocol.exit","params":{}}`+"\n")
		_ = hp.stdin.Close()
		if code := hp.waitExitCode(t, 2*time.Second); code != 0 {
			t.Fatalf("exit code = %d, want 0", code)
		}
		if got := hp.shutdownCount(t); got != 1 {
			t.Fatalf("shutdown count = %d, want 1", got)
		}
	})

	t.Run("shutdown_ack_then_eof_returns_0", func(t *testing.T) {
		hp := startHelperProc(t, "normal")
		br := bufio.NewReader(hp.stdout)
		doHelperHandshake(t, hp.stdin, br)
		_, _ = io.WriteString(hp.stdin, `{"jsonrpc":"2.0","id":2,"method":"protocol.shutdown","params":{}}`+"\n")
		line, err := readLineWithTimeout(br, 5*time.Second)
		if err != nil || !strings.Contains(line, `"result":{}`) {
			t.Fatalf("shutdown reply = %q, err = %v", line, err)
		}
		_ = hp.stdin.Close()
		if code := hp.waitExitCode(t, 2*time.Second); code != 0 {
			t.Fatalf("exit code = %d, want 0", code)
		}
		if got := hp.shutdownCount(t); got != 1 {
			t.Fatalf("shutdown count = %d, want 1", got)
		}
	})

	t.Run("eof_without_shutdown_returns_1", func(t *testing.T) {
		hp := startHelperProc(t, "normal")
		br := bufio.NewReader(hp.stdout)
		doHelperHandshake(t, hp.stdin, br)
		_ = hp.stdin.Close()
		if code := hp.waitExitCode(t, 2*time.Second); code != 1 {
			t.Fatalf("exit code = %d, want 1", code)
		}
		if got := hp.shutdownCount(t); got != 1 {
			t.Fatalf("shutdown count = %d, want 1", got)
		}
	})

	t.Run("incomplete_frame_returns_1", func(t *testing.T) {
		hp := startHelperProc(t, "normal")
		br := bufio.NewReader(hp.stdout)
		doHelperHandshake(t, hp.stdin, br)
		_, _ = io.WriteString(hp.stdin, `{"jsonrpc":"2.0","method":"protocol.exit"`)
		_ = hp.stdin.Close()
		if code := hp.waitExitCode(t, 2*time.Second); code != 1 {
			t.Fatalf("exit code = %d, want 1", code)
		}
		if got := hp.shutdownCount(t); got != 1 {
			t.Fatalf("shutdown count = %d, want 1", got)
		}
	})

	t.Run("bad_json_returns_1", func(t *testing.T) {
		hp := startHelperProc(t, "normal")
		br := bufio.NewReader(hp.stdout)
		_, _ = io.WriteString(hp.stdin, "{not-json\n")
		line, err := readLineWithTimeout(br, 5*time.Second)
		if err != nil || !strings.Contains(line, `-32700`) {
			t.Fatalf("parse error reply = %q, err = %v", line, err)
		}
		_ = hp.stdin.Close()
		if code := hp.waitExitCode(t, 2*time.Second); code != 1 {
			t.Fatalf("exit code = %d, want 1", code)
		}
		if got := hp.shutdownCount(t); got != 1 {
			t.Fatalf("shutdown count = %d, want 1", got)
		}
	})

	t.Run("oversized_frame_returns_1", func(t *testing.T) {
		hp := startHelperProc(t, "normal")
		big := `{"jsonrpc":"2.0","id":1,"method":"protocol.ping","params":{"payload":"` + strings.Repeat("a", MaxFrameBytes+100) + `"}}` + "\n"
		_, _ = io.WriteString(hp.stdin, big)
		_ = hp.stdin.Close()
		if code := hp.waitExitCode(t, 2*time.Second); code != 1 {
			t.Fatalf("exit code = %d, want 1", code)
		}
		if got := hp.shutdownCount(t); got != 1 {
			t.Fatalf("shutdown count = %d, want 1", got)
		}
	})

	t.Run("unsupported_api_version_replies_32006_and_returns_1", func(t *testing.T) {
		hp := startHelperProc(t, "normal")
		br := bufio.NewReader(hp.stdout)
		_, _ = io.WriteString(hp.stdin, `{"jsonrpc":"2.0","id":1,"method":"protocol.initialize","params":{"apiVersion":99,"pluginId":"helper-plugin","gatewayVersion":"4.2.0","capabilities":{"available":[]},"config":{}}}`+"\n")
		line, err := readLineWithTimeout(br, 5*time.Second)
		if err != nil || !strings.Contains(line, strconv.Itoa(ErrCodeUnsupportedAPIVersion)) {
			t.Fatalf("reply = %q, err = %v, want -32006", line, err)
		}
		_ = hp.stdin.Close()
		if code := hp.waitExitCode(t, 2*time.Second); code != 1 {
			t.Fatalf("exit code = %d, want 1", code)
		}
		if got := hp.shutdownCount(t); got != 1 {
			t.Fatalf("shutdown count = %d, want 1", got)
		}
	})

	t.Run("invalid_options_returns_1", func(t *testing.T) {
		hp := startHelperProc(t, "invalid-options")
		_ = hp.stdin.Close()
		if code := hp.waitExitCode(t, 2*time.Second); code != 1 {
			t.Fatalf("exit code = %d, want 1", code)
		}
	})

	t.Run("stdout_closed_survives_sigpipe_runs_shutdown_returns_1", func(t *testing.T) {
		hp := startHelperProc(t, "normal")
		br := bufio.NewReader(hp.stdout)
		doHelperHandshake(t, hp.stdin, br)
		// Close stdout read end before asking plugin to write a reply.
		_ = hp.stdout.Close()
		_, _ = io.WriteString(hp.stdin, `{"jsonrpc":"2.0","id":2,"method":"protocol.ping","params":{"payload":"pipe-closed"}}`+"\n")
		if code := hp.waitExitCode(t, 2*time.Second); code != 1 {
			t.Fatalf("exit code = %d, want 1 (not killed by SIGPIPE)", code)
		}
		if got := hp.shutdownCount(t); got != 1 {
			t.Fatalf("shutdown count = %d, want 1", got)
		}
	})

	t.Run("stderr_closed_survives_sigpipe_runs_shutdown_returns_1", func(t *testing.T) {
		hp := startHelperProc(t, "normal")
		br := bufio.NewReader(hp.stdout)
		// Close stderr read end before triggering a log write via bad JSON / error.
		_ = hp.stderr.Close()
		_, _ = io.WriteString(hp.stdin, "{bad-json\n")
		_, _ = readLineWithTimeout(br, 5*time.Second)
		_ = hp.stdin.Close()
		if code := hp.waitExitCode(t, 2*time.Second); code != 1 {
			t.Fatalf("exit code = %d, want 1 (not killed by SIGPIPE)", code)
		}
		if got := hp.shutdownCount(t); got != 1 {
			t.Fatalf("shutdown count = %d, want 1", got)
		}
	})
}

func TestRealProcess_ExitsWithin2SecondsUnderStuckConditions(t *testing.T) {
	t.Run("handler_ignores_cancel", func(t *testing.T) {
		hp := startHelperProc(t, "normal")
		br := bufio.NewReader(hp.stdout)
		doHelperHandshake(t, hp.stdin, br)
		_, _ = io.WriteString(hp.stdin, `{"jsonrpc":"2.0","id":2,"method":"demo.hang","params":{}}`+"\n")
		_, _ = io.WriteString(hp.stdin, `{"jsonrpc":"2.0","method":"protocol.exit","params":{}}`+"\n")
		_ = hp.stdin.Close()
		if code := hp.waitExitCode(t, realProcessExitLimit); code != 0 {
			t.Fatalf("exit code = %d, want 0", code)
		}
		if got := hp.shutdownCount(t); got != 1 {
			t.Fatalf("shutdown count = %d, want 1", got)
		}
	})

	t.Run("shutdown_hook_never_returns", func(t *testing.T) {
		hp := startHelperProc(t, "hang-shutdown")
		br := bufio.NewReader(hp.stdout)
		doHelperHandshake(t, hp.stdin, br)
		_, _ = io.WriteString(hp.stdin, `{"jsonrpc":"2.0","method":"protocol.exit","params":{}}`+"\n")
		_ = hp.stdin.Close()
		if code := hp.waitExitCode(t, realProcessExitLimit); code != 0 {
			t.Fatalf("exit code = %d, want 0", code)
		}
		if got := hp.shutdownCount(t); got != 1 {
			t.Fatalf("shutdown count = %d, want 1", got)
		}
	})

	t.Run("unread_stdout_blocked_custom_handler_500kb", func(t *testing.T) {
		hp := startHelperProc(t, "normal")
		br := bufio.NewReader(hp.stdout)
		errBr := bufio.NewReader(hp.stderr)
		doHelperHandshake(t, hp.stdin, br)
		// Stop reading hp.stdout and ask custom handler to return 500 KB.
		_, _ = io.WriteString(hp.stdin, `{"jsonrpc":"2.0","id":2,"method":"demo.big","params":{}}`+"\n")
		if line, err := readLineWithTimeout(errBr, 5*time.Second); err != nil || !strings.Contains(line, "big-started") {
			t.Fatalf("expected big-started on stderr, got %q (err=%v)", line, err)
		}
		_ = hp.stdin.Close()
		if code := hp.waitExitCode(t, realProcessExitLimit); code != 1 {
			t.Fatalf("exit code = %d, want 1", code)
		}
		if got := hp.shutdownCount(t); got != 1 {
			t.Fatalf("shutdown count = %d, want 1", got)
		}
	})

	t.Run("unread_stdout_blocked_builtin_ping_500kb", func(t *testing.T) {
		hp := startHelperProc(t, "normal")
		br := bufio.NewReader(hp.stdout)
		doHelperHandshake(t, hp.stdin, br)
		// Stop reading hp.stdout and send a ~500 KB builtin ping echo, followed by protocol.exit.
		bigPing := `{"jsonrpc":"2.0","id":2,"method":"protocol.ping","params":{"payload":"` + strings.Repeat("p", 500_000) + `"}}` + "\n"
		_, _ = io.WriteString(hp.stdin, bigPing)
		_, _ = io.WriteString(hp.stdin, `{"jsonrpc":"2.0","method":"protocol.exit","params":{}}`+"\n")
		_ = hp.stdin.Close()
		if code := hp.waitExitCode(t, realProcessExitLimit); code != 0 {
			t.Fatalf("exit code = %d, want 0", code)
		}
		if got := hp.shutdownCount(t); got != 1 {
			t.Fatalf("shutdown count = %d, want 1", got)
		}
	})
}
