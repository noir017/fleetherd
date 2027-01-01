package main

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// TestMain lets the test binary stand in for fleetherd-remote: attach and the env capture re-run
// "this binary" with a subcommand, and under `go test` this binary is the test binary.
func TestMain(m *testing.M) {
	if len(os.Args) > 1 && !strings.HasPrefix(os.Args[1], "-") {
		main()
		return
	}
	if os.Getenv("TCR_TEST_LOG") == "" {
		log.SetOutput(io.Discard) // the daemons under test log every connection; TCR_TEST_LOG=1 shows it
	}
	os.Exit(m.Run())
}

// patience bounds every wait for something that is going to happen. A test goes on the moment it
// has, so only a failure takes this long: raising it costs nothing, and a short one is a bet on how
// fast the machine is. What an agent under test sleeps for has to be far longer than this.
const patience = 30 * time.Second

// ── frame ─────────────────────────────────────────────────────────────────────────────────────

func TestFrameRoundTrip(t *testing.T) {
	var buf bytes.Buffer
	if err := writeFrame(&buf, &Header{T: "out", S: 7, A: 3, ID: "p1", Fd: 2, Code: intPtr(0)}, []byte("héllo\x00")); err != nil {
		t.Fatal(err)
	}
	if err := writeFrame(&buf, &Header{T: "ping", N: 9}, nil); err != nil {
		t.Fatal(err)
	}
	r := bufio.NewReader(&buf)
	h, body, err := readFrame(r)
	if err != nil || h.T != "out" || h.S != 7 || h.A != 3 || h.ID != "p1" || h.Fd != 2 || h.Code == nil || *h.Code != 0 || string(body) != "héllo\x00" {
		t.Fatalf("first frame: %+v %q %v", h, body, err)
	}
	h, body, err = readFrame(r)
	if err != nil || h.T != "ping" || h.N != 9 || body != nil {
		t.Fatalf("second frame: %+v %q %v", h, body, err)
	}
	if _, _, err := readFrame(r); err == nil {
		t.Fatal("expected EOF")
	}
}

func TestFrameRejectsGarbage(t *testing.T) {
	r := bufio.NewReader(bytes.NewReader([]byte{0, 0, 0, 0, 0, 0, 0, 0}))
	if _, _, err := readFrame(r); err == nil {
		t.Fatal("a zero-length header must be rejected")
	}
	r = bufio.NewReader(bytes.NewReader([]byte{0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0}))
	if _, _, err := readFrame(r); err == nil {
		t.Fatal("an oversized header must be rejected")
	}
}

// ── link ──────────────────────────────────────────────────────────────────────────────────────

type sink struct{ frames chan []byte }

func (s *sink) Write(p []byte) (int, error) {
	s.frames <- append([]byte(nil), p...)
	return len(p), nil
}

func decode(t *testing.T, b []byte) *Header {
	t.Helper()
	h, _, err := readFrame(bufio.NewReader(bytes.NewReader(b)))
	if err != nil {
		t.Fatal(err)
	}
	return h
}

func TestLinkResendsOnlyWhatThePeerMissed(t *testing.T) {
	l := newLink()
	l.reset("E")
	gen := l.currentGen()
	for i := 0; i < 3; i++ {
		l.send(gen, &Header{T: "out"}, []byte{byte('a' + i)}, false)
	}
	s := &sink{frames: make(chan []byte, 16)}
	w := newConnWriter(s, nil)
	if err := l.attach(w, 1, &Header{T: "welcome"}); err != nil {
		t.Fatal(err)
	}
	want := []string{"welcome", "out#2", "out#3"}
	for _, wnt := range want {
		h := decode(t, <-s.frames)
		got := h.T
		if h.S > 0 {
			got += "#" + itoa(h.S)
		}
		if got != wnt {
			t.Fatalf("got %s, want %s", got, wnt)
		}
	}
	l.onAck(3)
	if len(l.unacked) != 0 || l.unackedBytes != 0 {
		t.Fatalf("acked frames must be released: %d left, %d bytes", len(l.unacked), l.unackedBytes)
	}
}

func TestLinkDropsWorkOfAReplacedGateway(t *testing.T) {
	l := newLink()
	l.reset("E1")
	old := l.currentGen()
	l.reset("E2")
	if l.send(old, &Header{T: "out"}, nil, false) {
		t.Fatal("a frame from before the reset must not be sent")
	}
	if !l.send(l.currentGen(), &Header{T: "out"}, nil, false) {
		t.Fatal("a current frame must be sent")
	}
}

func TestLinkSequenceChecks(t *testing.T) {
	l := newLink()
	if ok, err := l.accept(&Header{S: 1}, 0); !ok || err != nil {
		t.Fatal("first frame must be delivered")
	}
	if ok, err := l.accept(&Header{S: 1}, 0); ok || err != nil {
		t.Fatal("a duplicate must be dropped quietly")
	}
	if _, err := l.accept(&Header{S: 3}, 0); err == nil {
		t.Fatal("a gap must be an error")
	}
}

// ── the daemon, end to end over its socket ────────────────────────────────────────────────────

func quickEnv(t *testing.T) {
	t.Helper()
	prev := captureEnv
	captureEnv = func() ([]string, string) { return cleanEnv(os.Environ()), "test" }
	t.Cleanup(func() { captureEnv = prev })
}

func testDaemon(t *testing.T, ns string) *daemon {
	t.Helper()
	// Not t.TempDir(): it carries the test's name, and the socket path under it
	// (~/.fleetherd/remote/run/<ns>/daemon.sock) has to fit a unix socket's 108 bytes.
	home, err := os.MkdirTemp("", "fhr")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(home) })
	t.Setenv("HOME", home)
	quickEnv(t)
	d, err := startDaemon(ns, "v1")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { d.shutdown("test over") })
	return d
}

type gateway struct {
	t     *testing.T
	conn  net.Conn
	r     *bufio.Reader
	seq   uint64
	recv  uint64
	hello *Header
}

func dialGateway(t *testing.T, sock, epoch string, seq, recv uint64) *gateway {
	t.Helper()
	conn, err := net.Dial("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	g := &gateway{t: t, conn: conn, r: bufio.NewReader(conn), seq: seq, recv: recv}
	if err := writeFrame(conn, &Header{T: "hello", Proto: protoVersion, Epoch: epoch, Recv: recv}, nil); err != nil {
		t.Fatal(err)
	}
	g.hello = g.raw()
	if g.hello.T != "welcome" {
		t.Fatalf("expected welcome, got %+v", g.hello)
	}
	return g
}

func (g *gateway) raw() *Header {
	g.t.Helper()
	_ = g.conn.SetReadDeadline(time.Now().Add(patience))
	h, _, err := readFrame(g.r)
	if err != nil {
		g.t.Fatal(err)
	}
	return h
}

func (g *gateway) send(h *Header, body []byte) {
	g.t.Helper()
	g.seq++
	h.S, h.A = g.seq, g.recv
	if err := writeFrame(g.conn, h, body); err != nil {
		g.t.Fatal(err)
	}
}

// next returns the next sequenced frame, skipping control frames and duplicates.
func (g *gateway) next() (*Header, []byte) {
	g.t.Helper()
	return g.nextBy(time.Now().Add(patience))
}

func (g *gateway) nextBy(deadline time.Time) (*Header, []byte) {
	g.t.Helper()
	for {
		_ = g.conn.SetReadDeadline(deadline)
		h, body, err := readFrame(g.r)
		if err != nil {
			g.t.Fatalf("reading: %v", err)
		}
		if h.S == 0 || h.S <= g.recv {
			continue
		}
		g.recv = h.S
		return h, body
	}
}

// until reads frames until one of type `typ` (optionally with id) arrives, collecting stdout.
func (g *gateway) until(typ, id string) (*Header, []byte, string) {
	g.t.Helper()
	var out strings.Builder
	deadline := time.Now().Add(patience)
	for {
		h, body := g.nextBy(deadline)
		if h.T == "out" && h.Fd == 1 {
			out.Write(body)
		}
		if h.T == typ && (id == "" || h.ID == id) {
			return h, body, out.String()
		}
	}
}

func (g *gateway) ack() {
	_ = writeFrame(g.conn, &Header{T: "ack", A: g.recv}, nil)
}

// hangUp closes the connection and returns once the daemon is through with it, every frame sent
// before the close handled. It watches linkConn, which is what the daemon itself goes by (whether a
// handover is late, whether it is idle): link.connected() says no a moment before linkConn is
// cleared, and a test that went on from there asked too early.
func (g *gateway) hangUp(d *daemon) {
	g.t.Helper()
	g.conn.Close()
	if !waitFor(func() bool { d.mu.Lock(); defer d.mu.Unlock(); return d.linkConn == nil }) {
		g.t.Fatal("the daemon did not notice that the connection ended")
	}
}

func handoverPending(d *daemon) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return !d.handoverUntil.IsZero()
}

func TestSpawnEchoAndExit(t *testing.T) {
	d := testDaemon(t, "spawn")
	g := dialGateway(t, d.sockPath, "E1", 0, 0)
	if g.hello.Resumed || g.hello.Home == "" || g.hello.Version != "v1" {
		t.Fatalf("welcome: %+v", g.hello)
	}
	g.send(&Header{T: "spawn", ID: "p1", Cmd: "cat", Cwd: "~"}, nil)
	g.send(&Header{T: "stdin", ID: "p1"}, []byte("hello\n"))
	g.send(&Header{T: "stdin-end", ID: "p1"}, nil)
	h, _, out := g.until("exit", "p1")
	if out != "hello\n" || h.Code == nil || *h.Code != 0 {
		t.Fatalf("exit %+v, out %q", h, out)
	}
}

func TestAgentGetsShimOnPathAndSocket(t *testing.T) {
	d := testDaemon(t, "env")
	g := dialGateway(t, d.sockPath, "E1", 0, 0)
	g.send(&Header{T: "spawn", ID: "p1", Cmd: "sh", Args: []string{"-c", `echo "$PATH|$FLEETHERD_REMOTE_SOCK|$FLEETHERD_REMOTE_CLI|$FOO"`}, Env: map[string]string{"FOO": "bar"}}, nil)
	_, _, out := g.until("exit", "p1")
	parts := strings.Split(strings.TrimSpace(out), "|")
	// FLEETHERD_REMOTE_CLI is the absolute path of the shim, for the Node CLI that a login shell's
	// PATH reset can land on instead (remote/README.md, "Agents").
	if len(parts) != 4 || !strings.HasPrefix(parts[0], binDirFor("v1")+":") || parts[1] != d.sockPath ||
		parts[2] != filepath.Join(binDirFor("v1"), "fleetherd") || parts[3] != "bar" {
		t.Fatalf("env seen by the agent: %q", out)
	}
}

func TestSpawnFailureIsAnExitWithAReason(t *testing.T) {
	d := testDaemon(t, "enoent")
	g := dialGateway(t, d.sockPath, "E1", 0, 0)
	g.send(&Header{T: "spawn", ID: "p1", Cmd: "definitely-not-a-command-xyz"}, nil)
	h, _, _ := g.until("exit", "p1")
	if !strings.Contains(h.Error, "not found") {
		t.Fatalf("exit: %+v", h)
	}
}

func TestOutputSurvivesADroppedConnection(t *testing.T) {
	d := testDaemon(t, "resume")
	g := dialGateway(t, d.sockPath, "E1", 0, 0)
	g.send(&Header{T: "spawn", ID: "p1", Cmd: "sh", Cwd: "~", Args: []string{"-c", "echo early; until [ -e dropped ]; do sleep 0.05; done; echo late"}}, nil)
	h, _, out := g.until("out", "p1")
	if h.T != "out" || out != "early\n" {
		t.Fatalf("before the drop: %q", out)
	}
	g.ack()
	p := d.lookupProc("p1")
	g.hangUp(d)
	// The process finishes while nobody is connected.
	if err := os.WriteFile(filepath.Join(homeDir(), "dropped"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	select {
	case <-p.exited:
	case <-time.After(patience):
		t.Fatal("the process did not finish")
	}
	g2 := dialGateway(t, d.sockPath, "E1", g.seq, g.recv)
	if !g2.hello.Resumed {
		t.Fatalf("same epoch must resume: %+v", g2.hello)
	}
	h, _, out = g2.until("exit", "p1")
	if out != "late\n" || h.Code == nil || *h.Code != 0 {
		t.Fatalf("after the reconnect: exit %+v, out %q", h, out)
	}
}

func TestUnackedOutputIsResentNotLost(t *testing.T) {
	d := testDaemon(t, "resend")
	g := dialGateway(t, d.sockPath, "E1", 0, 0)
	g.send(&Header{T: "spawn", ID: "p1", Cmd: "sh", Args: []string{"-c", "echo one"}}, nil)
	g.until("exit", "p1")
	// Read everything but never acknowledge it, then come back claiming to have seen nothing.
	g.conn.Close()
	g2 := dialGateway(t, d.sockPath, "E1", g.seq, 0)
	_, _, out := g2.until("exit", "p1")
	if out != "one\n" {
		t.Fatalf("resent output: %q", out)
	}
}

func TestGatewayFramesAreDeduplicated(t *testing.T) {
	d := testDaemon(t, "dedupe")
	g := dialGateway(t, d.sockPath, "E1", 0, 0)
	g.send(&Header{T: "spawn", ID: "p1", Cmd: "cat"}, nil)
	g.send(&Header{T: "stdin", ID: "p1"}, []byte("a"))
	// The same frame again, as a gateway resending after a reconnect would.
	_ = writeFrame(g.conn, &Header{T: "stdin", ID: "p1", S: g.seq}, []byte("a"))
	g.send(&Header{T: "stdin-end", ID: "p1"}, nil)
	_, _, out := g.until("exit", "p1")
	if out != "a" {
		t.Fatalf("a duplicate stdin frame must be ignored: %q", out)
	}
}

func TestANewGatewayStopsTheOldOnesAgents(t *testing.T) {
	d := testDaemon(t, "epoch")
	g := dialGateway(t, d.sockPath, "E1", 0, 0)
	g.send(&Header{T: "spawn", ID: "p1", Cmd: "sleep", Args: []string{"600"}}, nil)
	h, _ := g.next()
	if h.T != "spawned" {
		t.Fatalf("expected spawned, got %+v", h)
	}
	pid := h.Pid
	g.conn.Close()
	g2 := dialGateway(t, d.sockPath, "E2", 0, 0)
	if g2.hello.Resumed {
		t.Fatal("a different epoch must not resume")
	}
	if !waitFor(func() bool { return gone(pid) }) {
		t.Fatal("the old gateway's agent is still running")
	}
}

// A gateway restarting with `handover` comes back under the same epoch: its agent is still there.
func TestAGatewayBackFromAHandoverResumesItsAgents(t *testing.T) {
	d := testDaemon(t, "handover")
	g := dialGateway(t, d.sockPath, "E1", 0, 0)
	g.send(&Header{T: "spawn", ID: "p1", Cmd: "cat"}, nil)
	h, _ := g.next()
	if h.T != "spawned" {
		t.Fatalf("expected spawned, got %+v", h)
	}
	pid := h.Pid
	_ = writeFrame(g.conn, &Header{T: "handover", TimeoutMs: 600_000}, nil)
	g.ack()
	g.hangUp(d)
	if !handoverPending(d) {
		t.Fatal("the handover was not taken in")
	}
	if d.expireHandover(time.Now()) {
		t.Fatal("a handover inside its time must not stop anything")
	}
	g2 := dialGateway(t, d.sockPath, "E1", g.seq, g.recv)
	if !g2.hello.Resumed || gone(pid) {
		t.Fatalf("resumed %v, agent gone %v", g2.hello.Resumed, gone(pid))
	}
	g2.send(&Header{T: "stdin", ID: "p1"}, []byte("still here\n"))
	h, body := g2.next()
	if h.T != "out" || string(body) != "still here\n" {
		t.Fatalf("after the handover: %+v %q", h, body)
	}
	if handoverPending(d) {
		t.Fatal("a gateway that came back must clear the handover")
	}
}

// One that does not come back in time has its agents stopped, and its epoch is forgotten.
func TestALateHandoverStopsWhatTheGatewayLeft(t *testing.T) {
	d := testDaemon(t, "late")
	g := dialGateway(t, d.sockPath, "E1", 0, 0)
	g.send(&Header{T: "spawn", ID: "p1", Cmd: "sleep", Args: []string{"600"}}, nil)
	h, _ := g.next()
	pid := h.Pid
	// Long enough that the daemon's own tick (idleLoop) cannot find it late before this test does.
	_ = writeFrame(g.conn, &Header{T: "handover", TimeoutMs: 600_000}, nil)
	g.ack()
	g.hangUp(d)
	if !d.expireHandover(time.Now().Add(601 * time.Second)) {
		t.Fatal("a late handover must stop what was left")
	}
	if !waitFor(func() bool { return gone(pid) }) {
		t.Fatal("the agent is still running")
	}
	if g2 := dialGateway(t, d.sockPath, "E1", g.seq, g.recv); g2.hello.Resumed {
		t.Fatal("the late gateway's epoch must not resume")
	}
}

// A handover frame read from an old connection after a newer connection has already replaced it
// must be ignored; otherwise handoverUntil stays set and stops the new gateway's agents early on a
// later disconnect.
func TestStaleConnectionHandoverDoesNotStick(t *testing.T) {
	d := testDaemon(t, "staleho")
	g1 := dialGateway(t, d.sockPath, "E1", 0, 0)
	defer g1.conn.Close()
	g2 := dialGateway(t, d.sockPath, "E2", 0, 0)
	g2.send(&Header{T: "spawn", ID: "p1", Cmd: "sleep", Args: []string{"600"}}, nil)
	h, _ := g2.next()
	if h.T != "spawned" {
		t.Fatalf("expected spawned, got %+v", h)
	}
	pid := h.Pid

	buf, err := encodeFrame(&Header{T: "handover", TimeoutMs: 1000}, nil)
	if err != nil {
		t.Fatal(err)
	}
	_ = d.readLink(g1.conn, bufio.NewReader(bytes.NewReader(buf)))
	if handoverPending(d) {
		t.Fatal("a stale connection's handover must not set handoverUntil")
	}
	g2.hangUp(d)
	if d.expireHandover(time.Now().Add(10 * time.Second)) {
		t.Fatal("a normal disconnect after a stale handover must not expire early")
	}
	if gone(pid) {
		t.Fatal("the active gateway's agent was stopped")
	}
}

// A daemon retired with an agent still running stops listening at once, and its successor binds the
// same path while it waits for the agent to go. Its last step must not remove the successor's
// socket and pid file: that left every shim on the host with "cannot reach daemon" (2026-11-23).
func TestARetiredDaemonLeavesItsSuccessorsSocket(t *testing.T) {
	d := testDaemon(t, "succ")
	g := dialGateway(t, d.sockPath, "E1", 0, 0)
	// It outlives the SIGTERM, so the retired daemon waits killGrace for it before its last step.
	g.send(&Header{T: "spawn", ID: "p1", Cmd: "sh", Args: []string{"-c", "trap '' TERM; echo ready; while :; do sleep 0.1 || :; done"}}, nil)
	if _, _, out := g.until("out", "p1"); out != "ready\n" {
		t.Fatalf("expected ready, got %q", out)
	}
	go d.shutdown("a new version")
	// Its epoch goes when it begins to stop its agents, and it has stopped listening before that: no
	// second try here, a path still taken is the failure.
	if !waitFor(func() bool { return d.currentEpoch() == "" }) {
		t.Fatal("the daemon did not begin to stop")
	}
	ln, err := net.Listen("unix", d.sockPath)
	if err != nil {
		t.Fatalf("the retired daemon still listens: %v", err)
	}
	defer ln.Close()
	pidFile := filepath.Join(filepath.Dir(d.sockPath), "daemon.pid")
	if err := os.WriteFile(pidFile, []byte("424242\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	select {
	case <-d.quit:
	case <-time.After(patience):
		t.Fatal("the retired daemon did not finish")
	}
	if _, err := os.Lstat(d.sockPath); err != nil {
		t.Fatalf("the retired daemon removed its successor's socket: %v", err)
	}
	if b, _ := os.ReadFile(pidFile); string(b) != "424242\n" {
		t.Fatalf("the retired daemon removed its successor's pid file: %q", b)
	}
}

// The daemon being retired may still be finishing — waiting for its agents, and (an older one) then
// removing the socket path — after it stopped listening: its successor waits for the process.
func TestRetireWaitsForTheOldDaemonProcess(t *testing.T) {
	dir := t.TempDir()
	sh, err := exec.LookPath("sh")
	if err != nil {
		t.Skip("no sh")
	}
	b, err := os.ReadFile(sh)
	if err != nil {
		t.Fatal(err)
	}
	// A process isOurDaemon takes for one: `<dir>/fleetherd-remote daemon`, here a shell running the
	// script named `daemon` — not listening anywhere, and busy for a second.
	fake := filepath.Join(dir, "fleetherd-remote")
	if err := os.WriteFile(fake, b, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "daemon"), []byte("sleep 1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(fake, "daemon")
	cmd.Dir = dir
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	exited := make(chan struct{})
	go func() { _ = cmd.Wait(); close(exited) }()
	if !waitFor(func() bool { return isOurDaemon(cmd.Process.Pid) }) {
		t.Fatal("the stand-in does not look like a daemon")
	}
	if err := retire(filepath.Join(dir, "none.sock"), "ns", "new", &Header{Pid: cmd.Process.Pid}); err != nil {
		t.Fatal(err)
	}
	if isOurDaemon(cmd.Process.Pid) {
		t.Fatal("retire returned with the old daemon still running")
	}
	select {
	case <-exited:
	case <-time.After(patience):
		t.Fatal("the old daemon is still running")
	}
}

// With no successor, a daemon that stops leaves neither its socket nor its pid file behind.
func TestAStoppedDaemonLeavesNothingBehind(t *testing.T) {
	d := testDaemon(t, "gone")
	d.shutdown("test")
	<-d.quit
	for _, p := range []string{d.sockPath, filepath.Join(filepath.Dir(d.sockPath), "daemon.pid")} {
		if _, err := os.Stat(p); !os.IsNotExist(err) {
			t.Fatalf("%s is still there (%v)", p, err)
		}
	}
}

func TestSignalsReachTheProcess(t *testing.T) {
	d := testDaemon(t, "signal")
	g := dialGateway(t, d.sockPath, "E1", 0, 0)
	g.send(&Header{T: "spawn", ID: "p1", Cmd: "sleep", Args: []string{"600"}}, nil)
	g.send(&Header{T: "signal", ID: "p1", Sig: "SIGINT"}, nil) // may land before the start completes
	h, _, _ := g.until("exit", "p1")
	if h.Signal != "SIGINT" {
		t.Fatalf("exit: %+v", h)
	}
}

func TestConnectStandsInForAProcess(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	got := make(chan string, 1)
	go func() {
		c, aerr := ln.Accept()
		if aerr != nil {
			return
		}
		defer c.Close()
		_, _ = c.Write([]byte("hi from the agent\n"))
		// Everything the gateway queued before its SIGTERM arrives, then EOF: a half-close.
		b, _ := io.ReadAll(c)
		got <- string(b)
	}()

	d := testDaemon(t, "connect")
	g := dialGateway(t, d.sockPath, "E1", 0, 0)
	g.send(&Header{T: "spawn", ID: "p1", Connect: ln.Addr().String()}, nil)
	g.send(&Header{T: "stdin", ID: "p1"}, []byte("session/cancel\n"))
	g.send(&Header{T: "signal", ID: "p1", Sig: "SIGTERM"}, nil)
	h, _, out := g.until("exit", "p1")
	if out != "hi from the agent\n" || h.Code == nil || *h.Code != 0 || h.Error != "" {
		t.Fatalf("exit %+v, out %q", h, out)
	}
	if b := <-got; b != "session/cancel\n" {
		t.Fatalf("the agent read %q", b)
	}

	// Nothing there: the start fails with the reason, the way a command not on PATH does.
	free, _ := net.Listen("tcp", "127.0.0.1:0")
	addr := free.Addr().String()
	free.Close()
	g.send(&Header{T: "spawn", ID: "p2", Connect: addr}, nil)
	h, _, _ = g.until("exit", "p2")
	if !strings.Contains(h.Error, "connect "+addr) {
		t.Fatalf("exit: %+v", h)
	}
}

func TestReverseCommandRoundTrip(t *testing.T) {
	d := testDaemon(t, "cli")
	g := dialGateway(t, d.sockPath, "E1", 0, 0)

	shim, err := net.Dial("unix", d.sockPath)
	if err != nil {
		t.Fatal(err)
	}
	defer shim.Close()
	_ = writeFrame(shim, &Header{T: "cli", Argv: []string{"send-message", "hi"}, Cwd: "/w", Token: "tok", Env: map[string]string{"FLEETHERD_CWD": "/w"}}, nil)
	_ = writeFrame(shim, &Header{T: "in"}, []byte("stdin-bytes"))
	_ = writeFrame(shim, &Header{T: "in-end"}, nil)

	open, _ := g.next()
	if open.T != "cli-open" || open.Token != "tok" || strings.Join(open.Argv, " ") != "send-message hi" || open.Env["FLEETHERD_CWD"] != "/w" {
		t.Fatalf("cli-open: %+v", open)
	}
	in, body := g.next()
	if in.T != "cli-in" || in.Cid != open.Cid || string(body) != "stdin-bytes" {
		t.Fatalf("cli-in: %+v %q", in, body)
	}
	end, _ := g.next()
	if end.T != "cli-in-end" {
		t.Fatalf("cli-in-end: %+v", end)
	}
	g.send(&Header{T: "cli-out", Cid: open.Cid, Fd: 1}, []byte("sent\n"))
	g.send(&Header{T: "cli-exit", Cid: open.Cid, Code: intPtr(3)}, nil)

	r := bufio.NewReader(shim)
	_ = shim.SetReadDeadline(time.Now().Add(patience))
	h, b, err := readFrame(r)
	if err != nil || h.T != "out" || string(b) != "sent\n" {
		t.Fatalf("shim out: %+v %q %v", h, b, err)
	}
	h, _, err = readFrame(r)
	if err != nil || h.T != "exit" || h.Code == nil || *h.Code != 3 {
		t.Fatalf("shim exit: %+v %v", h, err)
	}
}

func rpc(t *testing.T, g *gateway, h *Header, body []byte) (*Header, map[string]any, []byte) {
	t.Helper()
	h.T = "rpc"
	h.Rid = "r" + itoa(g.seq+1)
	g.send(h, body)
	for {
		r, b := g.next()
		if r.Rid != h.Rid {
			continue
		}
		var res map[string]any
		if len(r.Res) > 0 {
			_ = json.Unmarshal(r.Res, &res)
		}
		return r, res, b
	}
}

func TestFileOperations(t *testing.T) {
	d := testDaemon(t, "ops")
	g := dialGateway(t, d.sockPath, "E1", 0, 0)

	r, _, _ := rpc(t, g, &Header{Op: "writeFile", Path: "~/a/b/file.txt"}, []byte("one\n"))
	if r.T != "rpc-ok" {
		t.Fatalf("writeFile: %+v", r)
	}
	rpc(t, g, &Header{Op: "writeFile", Path: "~/a/b/file.txt", Append: true}, []byte("two\n"))
	r, res, body := rpc(t, g, &Header{Op: "readFile", Path: "~/a/b/file.txt"}, nil)
	if r.T != "rpc-ok" || string(body) != "one\ntwo\n" || res["size"] != float64(8) {
		t.Fatalf("readFile: %+v %v %q", r, res, body)
	}
	_, _, body = rpc(t, g, &Header{Op: "readFile", Path: "~/a/b/file.txt", Offset: 4, Max: 2}, nil)
	if string(body) != "tw" {
		t.Fatalf("readFile chunk: %q", body)
	}
	st, err := os.Stat(filepath.Join(homeDir(), "a", "b", "file.txt"))
	if err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("an attachment must be owner-only: %v %v", st.Mode(), err)
	}

	_, res, _ = rpc(t, g, &Header{Op: "stat", Path: "~/a"}, nil)
	if res["exists"] != true || res["dir"] != true {
		t.Fatalf("stat: %v", res)
	}
	_, res, _ = rpc(t, g, &Header{Op: "stat", Path: "~/nope"}, nil)
	if res["exists"] != false {
		t.Fatalf("stat missing: %v", res)
	}
	r, _, _ = rpc(t, g, &Header{Op: "readFile", Path: "~/nope"}, nil)
	if r.T != "rpc-err" {
		t.Fatalf("reading a missing file must fail: %+v", r)
	}

	_ = os.MkdirAll(filepath.Join(homeDir(), "ws", "proj"), 0o755)
	_ = os.Symlink(filepath.Join(homeDir(), "a"), filepath.Join(homeDir(), "ws", "linked"))
	_ = os.WriteFile(filepath.Join(homeDir(), "ws", "file"), nil, 0o600)
	_, res, _ = rpc(t, g, &Header{Op: "listDir", Path: "~/ws"}, nil)
	var got []string
	for _, e := range res["entries"].([]any) {
		m := e.(map[string]any)
		got = append(got, m["name"].(string)+"="+map[bool]string{true: "dir", false: "file"}[m["dir"].(bool)])
	}
	if strings.Join(got, " ") != "file=file linked=dir proj=dir" {
		t.Fatalf("listDir must follow links: %v", got)
	}
}

func TestReadTailFiltersOnTheHost(t *testing.T) {
	d := testDaemon(t, "tail")
	g := dialGateway(t, d.sockPath, "E1", 0, 0)
	content := "first-partial usage\nkeep usage 1\nnoise\nkeep usage 2\n"
	_ = os.WriteFile(filepath.Join(homeDir(), "t.jsonl"), []byte("x"+content), 0o600)
	_, res, body := rpc(t, g, &Header{Op: "readTail", Path: "~/t.jsonl", Max: int64(len(content)), Grep: []string{"keep"}}, nil)
	if string(body) != "keep usage 1\nkeep usage 2" || res["truncated"] != true {
		t.Fatalf("readTail: %v %q", res, body)
	}
}

func TestReadTailProjectsJSONFields(t *testing.T) {
	d := testDaemon(t, "project")
	g := dialGateway(t, d.sockPath, "E1", 0, 0)
	lines := `{"type":"user","timestamp":"t1","message":{"content":"` + strings.Repeat("x", 5000) + `"}}` + "\n" +
		`not json` + "\n" +
		`{"type":"assistant","timestamp":"t2","message":{"id":"m1","usage":{"input_tokens":3},"content":"big"}}` + "\n"
	_ = os.WriteFile(filepath.Join(homeDir(), "s.jsonl"), []byte(lines), 0o600)
	_, _, body := rpc(t, g, &Header{Op: "readTail", Path: "~/s.jsonl", Max: 1 << 20, Fields: []string{"type", "timestamp", "message.id", "message.usage"}}, nil)
	want := `{"timestamp":"t1","type":"user"}` + "\n" + `{"message":{"id":"m1","usage":{"input_tokens":3}},"timestamp":"t2","type":"assistant"}`
	if string(body) != want {
		t.Fatalf("projected tail:\n%s\nwant\n%s", body, want)
	}
}

func TestEnsureLink(t *testing.T) {
	d := testDaemon(t, "link")
	g := dialGateway(t, d.sockPath, "E1", 0, 0)
	link := func() string {
		_, res, _ := rpc(t, g, &Header{Op: "ensureLink", Target: "~/skill", Path: "~/.claude/skills/fleetherd", Requires: "~/.claude"}, nil)
		return res["outcome"].(string)
	}
	if got := link(); got != "skipped" {
		t.Fatalf("without the harness's directory: %s", got)
	}
	_ = os.MkdirAll(filepath.Join(homeDir(), ".claude"), 0o755)
	if got := link(); got != "linked" {
		t.Fatalf("first link: %s", got)
	}
	if got := link(); got != "current" {
		t.Fatalf("second link: %s", got)
	}
	_ = os.Remove(filepath.Join(homeDir(), ".claude", "skills", "fleetherd"))
	_ = os.MkdirAll(filepath.Join(homeDir(), ".claude", "skills", "fleetherd"), 0o755)
	if got := link(); got != "occupied" {
		t.Fatalf("over a real directory: %s", got)
	}
}

// An instructions link sits at a harness's own global file, where a symlink may be the operator's:
// with `owned`, only a link into that directory is ours to repoint.
func TestEnsureLinkOwnedLeavesTheOperatorsLink(t *testing.T) {
	d := testDaemon(t, "owned")
	g := dialGateway(t, d.sockPath, "E1", 0, 0)
	home := homeDir()
	_ = os.MkdirAll(filepath.Join(home, ".codex"), 0o755)
	agents := filepath.Join(home, ".codex", "AGENTS.md")
	link := func(target string) map[string]any {
		_, res, _ := rpc(t, g, &Header{Op: "ensureLink", Target: target, Path: "~/.codex/AGENTS.md", Requires: "~/.codex", Owned: "~/.fleetherd/instructions"}, nil)
		return res
	}

	_ = os.Symlink(filepath.Join(home, "notes", "codex.md"), agents)
	if res := link("~/.fleetherd/instructions/codex.md"); res["outcome"] != "occupied" || !strings.Contains(res["detail"].(string), "notes") {
		t.Fatalf("over the operator's link: %v", res)
	}
	_ = os.Remove(agents)
	_ = os.Symlink(filepath.Join(home, ".fleetherd", "instructions", "old.md"), agents)
	if res := link("~/.fleetherd/instructions/codex.md"); res["outcome"] != "relinked" {
		t.Fatalf("over a link of ours: %v", res)
	}
	if dest, _ := os.Readlink(agents); dest != filepath.Join(home, ".fleetherd", "instructions", "codex.md") {
		t.Fatalf("points at %s", dest)
	}
}

func TestRemoveLinkTakesBackOnlyItsOwn(t *testing.T) {
	d := testDaemon(t, "unlink")
	g := dialGateway(t, d.sockPath, "E1", 0, 0)
	home := homeDir()
	_ = os.MkdirAll(filepath.Join(home, ".codex"), 0o755)
	agents := filepath.Join(home, ".codex", "AGENTS.md")
	remove := func() string {
		_, res, _ := rpc(t, g, &Header{Op: "removeLink", Path: "~/.codex/AGENTS.md", Owned: "~/.fleetherd/instructions"}, nil)
		return res["outcome"].(string)
	}

	if got := remove(); got != "absent" {
		t.Fatalf("nothing there: %s", got)
	}
	_ = os.WriteFile(agents, []byte("mine"), 0o644)
	if got := remove(); got != "kept" {
		t.Fatalf("a real file: %s", got)
	}
	_ = os.Remove(agents)
	_ = os.Symlink(filepath.Join(home, "notes", "codex.md"), agents)
	if got := remove(); got != "kept" {
		t.Fatalf("the operator's link: %s", got)
	}
	_ = os.Remove(agents)
	_ = os.Symlink(filepath.Join(home, ".fleetherd", "instructions", "codex.md"), agents)
	if got := remove(); got != "removed" {
		t.Fatalf("a link of ours: %s", got)
	}
	if _, err := os.Lstat(agents); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("still there: %v", err)
	}
	if r, _, _ := rpc(t, g, &Header{Op: "removeLink", Path: "~/.codex/AGENTS.md"}, nil); r.T != "rpc-err" {
		t.Fatalf("without `owned` it must refuse, not remove anything: %+v", r)
	}
}

// The instructions copy is replaced while agents may be starting and reading it, and is kept
// read-only: an atomic write lands whole, over a 0444 file, and leaves no temporary behind.
func TestWriteFileAtomicReplacesAReadOnlyFile(t *testing.T) {
	d := testDaemon(t, "atomic")
	g := dialGateway(t, d.sockPath, "E1", 0, 0)
	file := filepath.Join(homeDir(), ".fleetherd", "instructions", "codex.md")
	write := func(text string) *Header {
		r, _, _ := rpc(t, g, &Header{Op: "writeFile", Path: "~/.fleetherd/instructions/codex.md", Mode: 0o444, Atomic: true}, []byte(text))
		return r
	}

	for _, text := range []string{"first\n", "second\n"} {
		if r := write(text); r.T != "rpc-ok" {
			t.Fatalf("write %q: %+v", text, r)
		}
		got, _ := os.ReadFile(file)
		st, _ := os.Stat(file)
		if string(got) != text || st.Mode().Perm() != 0o444 {
			t.Fatalf("after writing %q: %q %v", text, got, st.Mode().Perm())
		}
	}
	entries, _ := os.ReadDir(filepath.Dir(file))
	if len(entries) != 1 {
		t.Fatalf("left something behind: %v", entries)
	}
	if r, _, _ := rpc(t, g, &Header{Op: "writeFile", Path: "~/.fleetherd/instructions/codex.md", Atomic: true, Append: true}, []byte("x")); r.T != "rpc-err" {
		t.Fatalf("an atomic append must be refused: %+v", r)
	}
}

// The editor's write: through a symlink, keeping the file's mode, fsynced and renamed. The three
// things opWriteFileAtomic gets deliberately wrong for someone else's file are pinned here.
func TestEditWriteKeepsModeAndFollowsASymlink(t *testing.T) {
	d := testDaemon(t, "editwrite")
	g := dialGateway(t, d.sockPath, "E1", 0, 0)
	home := homeDir()
	dir := filepath.Join(home, "ws")
	_ = os.MkdirAll(dir, 0o755)
	real := filepath.Join(dir, "real.txt")
	if err := os.WriteFile(real, []byte("first\n"), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(real, filepath.Join(dir, "link.txt")); err != nil {
		t.Fatal(err)
	}

	_, res, _ := rpc(t, g, &Header{Op: "stat", Path: "~/ws/real.txt"}, nil)
	if res["mode"] != float64(0o640) {
		t.Fatalf("stat must report the mode: %v", res)
	}

	write := func(path, want string) map[string]any {
		t.Helper()
		st, err := os.Stat(real)
		if err != nil {
			t.Fatal(err)
		}
		r, res, _ := rpc(t, g, &Header{
			Op: "editWrite", Path: path, Size: st.Size(), MtimeMs: st.ModTime().UnixMilli(),
		}, []byte(want))
		if r.T != "rpc-ok" {
			t.Fatalf("editWrite %s: %+v", path, r)
		}
		got, _ := os.ReadFile(real)
		if string(got) != want {
			t.Fatalf("after writing through %s: %q", path, got)
		}
		return res
	}

	res = write("~/ws/link.txt", "second\n")
	st, _ := os.Stat(real)
	if res["ok"] != true || res["size"] != float64(st.Size()) || res["mtimeMs"] != float64(st.ModTime().UnixMilli()) {
		t.Fatalf("the answer must carry the new size and mtime: %v", res)
	}
	if st.Mode().Perm() != 0o640 {
		t.Fatalf("the file's mode must be kept: %v", st.Mode().Perm())
	}
	if li, err := os.Lstat(filepath.Join(dir, "link.txt")); err != nil || li.Mode()&fs.ModeSymlink == 0 {
		t.Fatalf("the link must still be a link: %v %v", li, err)
	}

	// The temporary is gone, and no 0600 file was left beside the target.
	entries, _ := os.ReadDir(dir)
	names := []string{}
	for _, e := range entries {
		names = append(names, e.Name())
	}
	sort.Strings(names)
	if strings.Join(names, " ") != "link.txt real.txt" {
		t.Fatalf("left something behind: %v", names)
	}

	// A new file gets the umask's answer, not 0600.
	r, res, _ := rpc(t, g, &Header{Op: "editWrite", Path: "~/ws/new.txt", ExpectMissing: true}, []byte("x\n"))
	if r.T != "rpc-ok" || res["ok"] != true {
		t.Fatalf("creating a file: %+v %v", r, res)
	}
	st, _ = os.Stat(filepath.Join(dir, "new.txt"))
	umask := syscall.Umask(0)
	syscall.Umask(umask)
	if want := fs.FileMode(0o666 &^ umask); st.Mode().Perm() != want {
		t.Fatalf("a new file must get the umask default %o, got %o", want, st.Mode().Perm())
	}
}

// A stale size or mtime is a CONFLICT, not an error: the page has to tell "someone else changed
// it" (reload / overwrite / cancel) from "the write failed".
func TestEditWriteRefusesAFileThatChanged(t *testing.T) {
	d := testDaemon(t, "editconflict")
	g := dialGateway(t, d.sockPath, "E1", 0, 0)
	file := filepath.Join(homeDir(), "ws", "a.txt")
	_ = os.MkdirAll(filepath.Dir(file), 0o755)
	_ = os.WriteFile(file, []byte("old\n"), 0o644)
	st, _ := os.Stat(file)

	// Someone else writes; the page's size and mtime are now stale.
	_ = os.WriteFile(file, []byte("changed by someone else\n"), 0o644)
	r, res, _ := rpc(t, g, &Header{
		Op: "editWrite", Path: "~/ws/a.txt", Size: st.Size(), MtimeMs: st.ModTime().UnixMilli(),
	}, []byte("from the page\n"))
	if r.T != "rpc-ok" || res["ok"] != false || res["conflict"] != true {
		t.Fatalf("a stale write must be a conflict: %+v %v", r, res)
	}
	if got, _ := os.ReadFile(file); string(got) != "changed by someone else\n" {
		t.Fatalf("a conflicted write must change nothing: %q", got)
	}

	// Expected to exist, and it is gone.
	r, res, _ = rpc(t, g, &Header{Op: "editWrite", Path: "~/ws/gone.txt", Size: 1, MtimeMs: 1}, []byte("x"))
	if r.T != "rpc-ok" || res["conflict"] != true || res["exists"] != false {
		t.Fatalf("a vanished file must be a conflict: %+v %v", r, res)
	}
	// Expected to be new, and it is not.
	r, res, _ = rpc(t, g, &Header{Op: "editWrite", Path: "~/ws/a.txt", ExpectMissing: true}, []byte("x"))
	if r.T != "rpc-ok" || res["conflict"] != true || res["exists"] != true {
		t.Fatalf("an existing file where a new one was expected must conflict: %+v %v", r, res)
	}
}

// A replacement the stat cannot see — same size, same mtime — is caught by the content hash. That
// is the whole reason the version carries one: a second-granularity filesystem and a same-length
// edit would otherwise pass the size/mtime check.
func TestEditWriteRefusesASameSizeSameMtimeChangeByHash(t *testing.T) {
	d := testDaemon(t, "editsha")
	g := dialGateway(t, d.sockPath, "E1", 0, 0)
	file := filepath.Join(homeDir(), "ws", "a.txt")
	_ = os.MkdirAll(filepath.Dir(file), 0o755)
	_ = os.WriteFile(file, []byte("aaaa\n"), 0o644)
	st, _ := os.Stat(file)
	sum := sha256.Sum256([]byte("aaaa\n"))
	oldSha := hex.EncodeToString(sum[:])

	// Someone else writes a same-length body and puts the timestamp back.
	_ = os.WriteFile(file, []byte("bbbb\n"), 0o644)
	_ = os.Chtimes(file, st.ModTime(), st.ModTime())

	write := func(sha string) (*Header, map[string]any) {
		r, res, _ := rpc(t, g, &Header{
			Op: "editWrite", Path: "~/ws/a.txt", Size: st.Size(), MtimeMs: st.ModTime().UnixMilli(), Sha256: sha,
		}, []byte("mine\n"))
		return r, res
	}
	r, res := write(oldSha)
	if r.T != "rpc-ok" || res["conflict"] != true {
		t.Fatalf("a same-size, same-mtime change must conflict on the hash: %+v %v", r, res)
	}
	if got, _ := os.ReadFile(file); string(got) != "bbbb\n" {
		t.Fatalf("a conflicted write must change nothing: %q", got)
	}

	newSum := sha256.Sum256([]byte("bbbb\n"))
	r, res = write(hex.EncodeToString(newSum[:]))
	if r.T != "rpc-ok" || res["ok"] != true {
		t.Fatalf("the right hash must write: %+v %v", r, res)
	}
	if got, _ := os.ReadFile(file); string(got) != "mine\n" {
		t.Fatalf("after the accepted write: %q", got)
	}
}

func TestStageWriteCommitOverwriteAndCleanup(t *testing.T) {
	d := testDaemon(t, "stage")
	g := dialGateway(t, d.sockPath, "E1", 0, 0)
	dir := t.TempDir()

	// 1. Overwrite existing file with force=true, keeping its permission mode.
	existing := filepath.Join(dir, "existing.bin")
	if err := os.WriteFile(existing, []byte("old"), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(existing, 0o640); err != nil {
		t.Fatal(err)
	}
	// Without force (expectMissing=true), commit returns a conflict and deletes the temp file.
	_, _, _ = rpc(t, g, &Header{Op: "stageWrite", ID: "u-conflict", Path: existing, Offset: 0}, []byte("abc"))
	_, res, _ := rpc(t, g, &Header{Op: "stageCommit", ID: "u-conflict", Path: existing, Offset: 3, ExpectMissing: true}, nil)
	if res["ok"] != false || res["conflict"] != true {
		t.Fatalf("expected conflict, got %v", res)
	}
	// With force=true, commit overwrites and preserves 0o640.
	_, _, _ = rpc(t, g, &Header{Op: "stageWrite", ID: "u-force", Path: existing, Offset: 0}, []byte("hello "))
	_, _, _ = rpc(t, g, &Header{Op: "stageWrite", ID: "u-force", Path: existing, Offset: 6}, []byte("world"))
	_, res, _ = rpc(t, g, &Header{Op: "stageCommit", ID: "u-force", Path: existing, Offset: 11, Force: true}, nil)
	if res["ok"] != true || res["size"] != float64(11) {
		t.Fatalf("expected ok overwrite, got %v", res)
	}
	got, err := os.ReadFile(existing)
	if err != nil || string(got) != "hello world" {
		t.Fatalf("overwritten content: %q %v", got, err)
	}
	st, err := os.Stat(existing)
	if err != nil || st.Mode().Perm() != 0o640 {
		t.Fatalf("expected mode 0640 preserved, got %#o (%v)", st.Mode().Perm(), err)
	}

	// 2. Overwrite through a symlink: link stays a symlink, target content updated and mode kept.
	targetDir := t.TempDir()
	realTarget := filepath.Join(targetDir, "real.bin")
	if err := os.WriteFile(realTarget, []byte("before"), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(realTarget, 0o640); err != nil {
		t.Fatal(err)
	}
	linkPath := filepath.Join(dir, "link.bin")
	if err := os.Symlink(realTarget, linkPath); err != nil {
		t.Fatal(err)
	}
	_, _, _ = rpc(t, g, &Header{Op: "stageWrite", ID: "u-link", Path: linkPath, Offset: 0}, []byte("part1"))
	_, _, _ = rpc(t, g, &Header{Op: "stageWrite", ID: "u-link", Path: linkPath, Offset: 5}, []byte("part2"))
	_, res, _ = rpc(t, g, &Header{Op: "stageCommit", ID: "u-link", Path: linkPath, Offset: 10, Force: true}, nil)
	if res["ok"] != true {
		t.Fatalf("symlink overwrite: %v", res)
	}
	if lst, err := os.Lstat(linkPath); err != nil || lst.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("symlink was replaced: %v", err)
	}
	if got, err := os.ReadFile(realTarget); err != nil || string(got) != "part1part2" {
		t.Fatalf("symlink target content: %q %v", got, err)
	}
	if st, err := os.Stat(realTarget); err != nil || st.Mode().Perm() != 0o640 {
		t.Fatalf("symlink target mode: %#o (%v)", st.Mode().Perm(), err)
	}

	// 3. Dangling symlink is refused without replacing the link.
	dangling := filepath.Join(dir, "dangling")
	if err := os.Symlink(filepath.Join(dir, "nowhere"), dangling); err != nil {
		t.Fatal(err)
	}
	g.send(&Header{T: "rpc", Rid: "r-dang", Op: "stageWrite", ID: "u-dang", Path: dangling, Offset: 0}, []byte("x"))
	h, _ := g.next()
	if h.T != "rpc-err" {
		t.Fatalf("expected rpc-err on dangling symlink, got %+v", h)
	}
	if lst, err := os.Lstat(dangling); err != nil || lst.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("dangling symlink was touched: %v", err)
	}

	// 4. Idle expiry removes abandoned upload while keeping a concurrent active upload in the same dir.
	cleanDir := t.TempDir()
	_, _, _ = rpc(t, g, &Header{Op: "stageWrite", ID: "u-stale", Path: filepath.Join(cleanDir, "a.bin"), Offset: 0}, []byte("stale"))
	_, _, _ = rpc(t, g, &Header{Op: "stageWrite", ID: "u-active", Path: filepath.Join(cleanDir, "b.bin"), Offset: 0}, []byte("active"))
	d.mu.Lock()
	d.uploads["u-stale"].mu.Lock()
	d.uploads["u-stale"].lastTouch = time.Now().Add(-uploadIdleTTL - time.Second)
	d.uploads["u-stale"].mu.Unlock()
	d.mu.Unlock()
	if n := d.expireUploads(time.Now()); n != 1 {
		t.Fatalf("expected 1 expired upload, got %d", n)
	}
	entries, err := os.ReadDir(cleanDir)
	if err != nil || len(entries) != 1 {
		t.Fatalf("expected only active temp file remaining, got %v (%v)", entries, err)
	}
	// The active upload still commits cleanly.
	_, res, _ = rpc(t, g, &Header{Op: "stageCommit", ID: "u-active", Path: filepath.Join(cleanDir, "b.bin"), Offset: 6, ExpectMissing: true}, nil)
	if res["ok"] != true {
		t.Fatalf("active upload failed to commit after peer expired: %v", res)
	}

	// 5. Gateway crash / new epoch resets and removes in-flight staged uploads immediately.
	resetDir := t.TempDir()
	_, _, _ = rpc(t, g, &Header{Op: "stageWrite", ID: "u-crash", Path: filepath.Join(resetDir, "c.bin"), Offset: 0}, []byte("partial"))
	entries, _ = os.ReadDir(resetDir)
	if len(entries) != 1 {
		t.Fatalf("expected 1 staged temp file before crash, got %v", entries)
	}
	g.conn.Close()
	g2 := dialGateway(t, d.sockPath, "E2", 0, 0)
	defer g2.conn.Close()
	entries, _ = os.ReadDir(resetDir)
	if len(entries) != 0 {
		t.Fatalf("expected staged temp file removed on new gateway epoch, got %v", entries)
	}
}

func TestRenameAndRemoveEntryStayInRoot(t *testing.T) {
	d := testDaemon(t, "rename")
	g := dialGateway(t, d.sockPath, "E1", 0, 0)
	home := homeDir()
	root := filepath.Join(home, "ws")
	_ = os.MkdirAll(filepath.Join(root, "sub"), 0o755)
	_ = os.WriteFile(filepath.Join(root, "a.txt"), []byte("a"), 0o600)

	r, res, _ := rpc(t, g, &Header{Op: "rename", Path: "~/ws/a.txt", Target: "~/ws/b.txt", Owned: "~/ws"}, nil)
	if r.T != "rpc-ok" || res["path"] != filepath.Join(root, "b.txt") {
		t.Fatalf("rename: %+v %v", r, res)
	}
	if _, err := os.Stat(filepath.Join(root, "b.txt")); err != nil {
		t.Fatalf("renamed file is not there: %v", err)
	}
	if r, _, _ := rpc(t, g, &Header{Op: "rename", Path: "~/ws/b.txt", Target: "~/elsewhere.txt", Owned: "~/ws"}, nil); r.T != "rpc-err" {
		t.Fatalf("a rename out of the root must be refused: %+v", r)
	}
	_ = os.WriteFile(filepath.Join(root, "c.txt"), []byte("c"), 0o600)
	if r, _, _ := rpc(t, g, &Header{Op: "rename", Path: "~/ws/c.txt", Target: "~/ws/b.txt", Owned: "~/ws"}, nil); r.T != "rpc-err" {
		t.Fatalf("overwriting an existing entry must be refused: %+v", r)
	}

	// A file and an empty directory go; a directory with something in it does not.
	if r, res, _ := rpc(t, g, &Header{Op: "removeEntry", Path: "~/ws/b.txt", Owned: "~/ws"}, nil); r.T != "rpc-ok" || res["removed"] != true {
		t.Fatalf("remove a file: %+v %v", r, res)
	}
	if r, _, _ := rpc(t, g, &Header{Op: "removeEntry", Path: "~/ws/sub", Owned: "~/ws"}, nil); r.T != "rpc-ok" {
		t.Fatalf("remove an empty directory: %+v", r)
	}
	_ = os.MkdirAll(filepath.Join(root, "full"), 0o755)
	_ = os.WriteFile(filepath.Join(root, "full", "keep"), []byte("k"), 0o600)
	if r, res, _ := rpc(t, g, &Header{Op: "removeEntry", Path: "~/ws/full", Owned: "~/ws"}, nil); r.T != "rpc-ok" || res["notEmpty"] != true || res["removed"] != false {
		t.Fatalf("a non-empty directory must be an answer, by errno: %+v %v", r, res)
	}
	if _, err := os.Stat(filepath.Join(root, "full", "keep")); err != nil {
		t.Fatalf("a refused delete must leave the tree alone: %v", err)
	}
	if r, res, _ := rpc(t, g, &Header{Op: "removeEntry", Path: "~/ws/missing.txt", Owned: "~/ws"}, nil); r.T != "rpc-ok" || res["removed"] != false {
		t.Fatalf("deleting what is already gone must be an answer, not an error: %+v %v", r, res)
	}
	if r, _, _ := rpc(t, g, &Header{Op: "removeEntry", Path: "~/ws/../../x", Owned: "~/ws"}, nil); r.T != "rpc-err" {
		t.Fatalf("a path escaping the root must be refused: %+v", r)
	}
	if r, _, _ := rpc(t, g, &Header{Op: "removeEntry", Path: "~/ws/full", Owned: ""}, nil); r.T != "rpc-err" {
		t.Fatalf("an empty owned must be refused: %+v", r)
	}
}

// The managed-skill copy is pruned and, when archived, removed whole — but only inside the copy
// directory the gateway owns. A symlinked directory is not a way out of it.
func TestRemovePathStaysInRoot(t *testing.T) {
	d := testDaemon(t, "removepath")
	g := dialGateway(t, d.sockPath, "E1", 0, 0)
	home := homeDir()
	copyDir := filepath.Join(home, ".fleetherd", "skills", "foo")
	_ = os.MkdirAll(filepath.Join(copyDir, "references"), 0o755)
	_ = os.WriteFile(filepath.Join(copyDir, "SKILL.md"), []byte("x"), 0o600)
	_ = os.WriteFile(filepath.Join(copyDir, "references", "a.md"), []byte("a"), 0o600)
	remove := func(path, owned string) (*Header, map[string]any) {
		r, res, _ := rpc(t, g, &Header{Op: "removePath", Path: path, Owned: owned}, nil)
		return r, res
	}

	r, res := remove("~/.fleetherd/skills/foo/references/a.md", "~/.fleetherd/skills/foo")
	if r.T != "rpc-ok" || res["removed"] != true {
		t.Fatalf("remove a file: %+v %v", r, res)
	}
	if _, err := os.Lstat(filepath.Join(copyDir, "references", "a.md")); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("file still there: %v", err)
	}
	if r, res := remove("~/.fleetherd/skills/foo/references/missing.md", "~/.fleetherd/skills/foo"); res["removed"] != false {
		t.Fatalf("missing file: %+v %v", r, res)
	}
	if r, _ := remove("~/.fleetherd/skills/foo", "~/.fleetherd/skills/foo"); r.T != "rpc-err" {
		t.Fatalf("the root itself must be refused: %+v", r)
	}
	if r, _ := remove("~/.fleetherd/elsewhere", "~/.fleetherd/skills/foo"); r.T != "rpc-err" {
		t.Fatalf("outside the root must be refused: %+v", r)
	}

	// A symlinked subdirectory cannot carry the delete outside the copy.
	outside := filepath.Join(home, "outside")
	_ = os.MkdirAll(outside, 0o755)
	_ = os.WriteFile(filepath.Join(outside, "keep"), []byte("keep"), 0o600)
	_ = os.Symlink(outside, filepath.Join(copyDir, "sub"))
	if r, _ := remove("~/.fleetherd/skills/foo/sub/keep", "~/.fleetherd/skills/foo"); r.T != "rpc-err" {
		t.Fatalf("a symlinked parent must be refused: %+v", r)
	}
	if _, err := os.Stat(filepath.Join(outside, "keep")); err != nil {
		t.Fatalf("deleted outside the copy: %v", err)
	}

	// The copy itself goes when its parent is the root.
	if r, res := remove("~/.fleetherd/skills/foo", "~/.fleetherd/skills"); r.T != "rpc-ok" || res["removed"] != true {
		t.Fatalf("remove the copy: %+v %v", r, res)
	}
	if _, err := os.Lstat(copyDir); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("copy still there: %v", err)
	}
}

func TestListFilesRelative(t *testing.T) {
	d := testDaemon(t, "listfiles")
	g := dialGateway(t, d.sockPath, "E1", 0, 0)
	home := homeDir()
	dir := filepath.Join(home, ".fleetherd", "skills", "foo")
	_ = os.MkdirAll(filepath.Join(dir, "references"), 0o755)
	_ = os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte("x"), 0o600)
	_ = os.WriteFile(filepath.Join(dir, "references", "a.md"), []byte("a"), 0o600)
	_ = os.Symlink(filepath.Join(home, "outside"), filepath.Join(dir, "outside-link"))

	_, res, _ := rpc(t, g, &Header{Op: "listFiles", Path: "~/.fleetherd/skills/foo"}, nil)
	files, _ := res["files"].([]any)
	got := make([]string, 0, len(files))
	for _, f := range files {
		got = append(got, f.(string))
	}
	sort.Strings(got)
	want := []string{"SKILL.md", "outside-link", "references/a.md"}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("files %v, want %v", got, want)
	}
	if _, res, _ := rpc(t, g, &Header{Op: "listFiles", Path: "~/.fleetherd/skills/none"}, nil); len(res["files"].([]any)) != 0 {
		t.Fatalf("a missing directory: %v", res)
	}
}

func TestSweepSkillLinks(t *testing.T) {
	d := testDaemon(t, "sweep")
	g := dialGateway(t, d.sockPath, "E1", 0, 0)
	home := homeDir()
	skills := filepath.Join(home, ".codebuddy", "skills")
	_ = os.MkdirAll(skills, 0o755)
	_ = os.MkdirAll(filepath.Join(home, ".fleetherd", "remote", "2.22.0-live", "skill"), 0o755)

	// What an upgrade leaves behind: a link into a version directory that no longer exists. The
	// other two are the ones it must not touch — a link into the running version, and the
	// operator's own link somewhere else.
	dead := filepath.Join(skills, "fleetherd")
	live := filepath.Join(skills, "super")
	mine := filepath.Join(skills, "notes")
	_ = os.Symlink(filepath.Join(home, ".fleetherd", "remote", "2.17.0-gone", "skill"), dead)
	_ = os.Symlink(filepath.Join(home, ".fleetherd", "remote", "2.22.0-live", "skill"), live)
	_ = os.Symlink(filepath.Join(home, "elsewhere"), mine)

	_, res, _ := rpc(t, g, &Header{Op: "sweepSkillLinks", Path: "~/.codebuddy/skills"}, nil)
	removed, _ := res["removed"].([]any)
	if len(removed) != 1 || removed[0] != dead {
		t.Fatalf("removed %v, want only %s", removed, dead)
	}
	if _, err := os.Lstat(dead); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("dead link still there: %v", err)
	}
	for _, keep := range []string{live, mine} {
		if _, err := os.Lstat(keep); err != nil {
			t.Fatalf("removed a link it does not own: %s (%v)", keep, err)
		}
	}
}

func TestRunCollectsOutputAndKillsTheGroupOnTimeout(t *testing.T) {
	d := testDaemon(t, "run")
	g := dialGateway(t, d.sockPath, "E1", 0, 0)
	_, res, body := rpc(t, g, &Header{Op: "run", Argv: []string{"sh", "-c", "echo out; echo err >&2; exit 4"}}, nil)
	if string(body) != "out\n" || res["code"] != float64(4) || res["stderr"] != "err" {
		t.Fatalf("run: %v %q", res, body)
	}
	_, res, body = rpc(t, g, &Header{Op: "run", Bash: "echo a; echo b >&2", Merge: true}, nil)
	if string(body) != "a\nb\n" || res["code"] != float64(0) {
		t.Fatalf("merged run: %v %q", res, body)
	}
	// The request body is stdin: how a one-shot agy gets a prompt too long for one argv entry.
	_, res, body = rpc(t, g, &Header{Op: "run", Argv: []string{"cat"}}, []byte("from the gateway\n"))
	if string(body) != "from the gateway\n" || res["code"] != float64(0) {
		t.Fatalf("stdin: %v %q", res, body)
	}
	big := bytes.Repeat([]byte("x"), 200<<10)
	_, res, body = rpc(t, g, &Header{Op: "run", Argv: []string{"wc", "-c"}}, big)
	if strings.TrimSpace(string(body)) != "204800" || res["code"] != float64(0) {
		t.Fatalf("large stdin: %v %q", res, body)
	}
	// Both sleep far past patience, so only the timeout ends them. The output names the background
	// one; a machine so slow that the time was up before there was any gets more of it.
	child := 0
	for limit := int64(300); child == 0; limit *= 4 {
		_, res, body = rpc(t, g, &Header{Op: "run", Bash: "sleep 600 & echo $!; sleep 600", TimeoutMs: limit}, nil)
		if res["timedOut"] != true {
			t.Fatalf("timeout: %v %q", res, body)
		}
		child, _ = strconv.Atoi(strings.TrimSpace(string(body)))
	}
	if !waitFor(func() bool { return gone(child) }) {
		_ = syscall.Kill(child, syscall.SIGKILL)
		t.Fatal("the background child of a timed-out run survived")
	}
	_, res, _ = rpc(t, g, &Header{Op: "run", Argv: []string{"no-such-command-xyz"}}, nil)
	if res["spawnError"] == nil {
		t.Fatalf("spawn error: %v", res)
	}
}

// A child in the run's process group that ignores SIGTERM must still be gone before killGroupAndWait
// returns — on timeout, on rpc-cancel, and on a disconnect/reset that cancels in-flight RPCs.
func TestRunKillsTermIgnoringGroupMembers(t *testing.T) {
	d := testDaemon(t, "killgrp")
	dir := t.TempDir()

	waitPid := func(path string) int {
		t.Helper()
		var pid int
		if !waitFor(func() bool {
			raw, err := os.ReadFile(path)
			if err != nil {
				return false
			}
			n, err := strconv.Atoi(strings.TrimSpace(string(raw)))
			if err != nil || n <= 0 {
				return false
			}
			pid = n
			return true
		}) {
			t.Fatalf("child pid file %s was never written", path)
		}
		return pid
	}

	scriptFor := func(pidFile string) string {
		return `trap - TERM; (trap "" TERM; exec sleep 600 </dev/null >/dev/null 2>&1) & echo $! > "` + pidFile + `"; exec sleep 600`
	}

	// 1. Timeout
	g := dialGateway(t, d.sockPath, "E1", 0, 0)
	pidTimeout := filepath.Join(dir, "timeout.pid")
	_, res, _ := rpc(t, g, &Header{Op: "run", Bash: scriptFor(pidTimeout), TimeoutMs: 300}, nil)
	if res["timedOut"] != true {
		t.Fatalf("expected timedOut, got %v", res)
	}
	child := waitPid(pidTimeout)
	if !gone(child) {
		_ = syscall.Kill(child, syscall.SIGKILL)
		t.Fatalf("timeout: SIGTERM-ignoring child %d survived after run returned", child)
	}

	// 2. Cancel (rpc-cancel)
	pidCancel := filepath.Join(dir, "cancel.pid")
	g.send(&Header{T: "rpc", Rid: "cancel-1", Op: "run", Bash: scriptFor(pidCancel)}, nil)
	child = waitPid(pidCancel)
	g.send(&Header{T: "rpc-cancel", Rid: "cancel-1"}, nil)
	h, _ := g.next()
	if h.T != "rpc-ok" || h.Rid != "cancel-1" {
		t.Fatalf("cancel: unexpected reply %+v", h)
	}
	var cancelRes map[string]any
	if err := json.Unmarshal(h.Res, &cancelRes); err != nil {
		t.Fatal(err)
	}
	if cancelRes["cancelled"] != true {
		t.Fatalf("cancel: expected cancelled=true, got %v", cancelRes)
	}
	if !gone(child) {
		_ = syscall.Kill(child, syscall.SIGKILL)
		t.Fatalf("cancel: SIGTERM-ignoring child %d survived after rpc-cancel returned", child)
	}

	// 3. Disconnect / new gateway reset
	pidReset := filepath.Join(dir, "reset.pid")
	g.send(&Header{T: "rpc", Rid: "reset-1", Op: "run", Bash: scriptFor(pidReset)}, nil)
	child = waitPid(pidReset)
	g.conn.Close()
	g2 := dialGateway(t, d.sockPath, "E2", 0, 0)
	defer g2.conn.Close()
	if !waitFor(func() bool { return gone(child) }) {
		_ = syscall.Kill(child, syscall.SIGKILL)
		t.Fatalf("disconnect/reset: SIGTERM-ignoring child %d survived", child)
	}
}

// ── attach: versions ──────────────────────────────────────────────────────────────────────────

func TestANewVersionRetiresTheOldDaemonAndItsDirectory(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, v := range []string{"v1", "v2", "v0"} {
		_ = os.MkdirAll(versionDir(v), 0o700)
		_ = os.WriteFile(filepath.Join(versionDir(v), "fleetherd-remote"), nil, 0o700)
	}
	sock, err := ensureDaemon(self, "ns1", "v1")
	if err != nil {
		t.Fatal(err)
	}
	st1, err := daemonStatus(sock)
	if err != nil || st1.Version != "v1" {
		t.Fatalf("v1 status: %+v %v", st1, err)
	}
	if again, err := ensureDaemon(self, "ns1", "v1"); err != nil || again != sock {
		t.Fatalf("the same version must reuse the daemon: %v", err)
	}
	if st, _ := daemonStatus(sock); st == nil || st.Pid != st1.Pid {
		t.Fatal("the same version must not restart the daemon")
	}

	if _, err := ensureDaemon(self, "ns1", "v2"); err != nil {
		t.Fatal(err)
	}
	st2, err := daemonStatus(sock)
	if err != nil || st2.Version != "v2" || st2.Pid == st1.Pid {
		t.Fatalf("v2 status: %+v %v", st2, err)
	}
	if !waitFor(func() bool { return gone(st1.Pid) }) {
		t.Fatal("the v1 daemon is still running")
	}
	removeUnusedVersions("v2")
	for v, want := range map[string]bool{"v0": false, "v1": false, "v2": true} {
		if _, err := os.Stat(versionDir(v)); (err == nil) != want {
			t.Fatalf("version dir %s: exists=%v, want %v", v, err == nil, want)
		}
	}

	c, _ := net.Dial("unix", sock)
	_ = writeFrame(c, &Header{T: "ctl", Op: "shutdown"}, nil)
	c.Close()
	// Gone as a process, not only from its socket: the home it writes to is removed next.
	if !waitFor(func() bool { return gone(st2.Pid) }) {
		t.Fatal("the v2 daemon is still running")
	}
}

func TestParseDumpEnvIgnoresBanners(t *testing.T) {
	out := []byte("Welcome!\n" + envBegin + `["A=1","B=two words"]` + envEnd + "\nbye\n")
	env, ok := parseDumpEnv(out)
	if !ok || len(env) != 2 || env[1] != "B=two words" {
		t.Fatalf("parse: %v %v", env, ok)
	}
	if _, ok := parseDumpEnv([]byte("no markers")); ok {
		t.Fatal("output without markers must be rejected")
	}
}

func TestCaptureLoginEnvReadsTheShell(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("SHELL", "/bin/bash")
	// Whatever started the daemon must not decide where an agent's fleetherd is; agentEnv sets it.
	t.Setenv("FLEETHERD_REMOTE_CLI", "/opt/stale/bin/fleetherd")
	if _, err := os.Stat("/bin/bash"); err != nil {
		t.Skip("no bash")
	}
	_ = os.WriteFile(filepath.Join(home, ".bashrc"), []byte("export FROM_BASHRC=yes\n"), 0o600)
	_ = os.WriteFile(filepath.Join(home, ".bash_profile"), []byte(". ~/.bashrc\n"), 0o600)
	env, how := captureLoginEnv()
	if envGet(env, "FROM_BASHRC") != "yes" {
		t.Fatalf("the rc file's export is missing (%s)", how)
	}
	if envGet(env, "SSH_CONNECTION") != "" || envGet(env, "SHLVL") != "" {
		t.Fatal("connection and shell bookkeeping must be dropped")
	}
	if envGet(env, "FLEETHERD_REMOTE_CLI") != "" {
		t.Fatalf("a fleetherd variable inherited from the daemon must be dropped, got %q", envGet(env, "FLEETHERD_REMOTE_CLI"))
	}
}

func TestFhShimMatchesFleetherd(t *testing.T) {
	d := testDaemon(t, "fh-shim")
	g := dialGateway(t, d.sockPath, "E1", 0, 0)

	binPath := filepath.Join(versionDir("v1"), "fleetherd-remote")
	if err := os.MkdirAll(filepath.Dir(binPath), 0o700); err != nil {
		t.Fatal(err)
	}
	build := exec.Command("go", "build", "-o", binPath, ".")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("go build: %v\n%s", err, out)
	}
	if err := ensureShimLink("v1"); err != nil {
		t.Fatal(err)
	}

	go func() {
		for {
			h, _, err := readFrame(g.r)
			if err != nil {
				return
			}
			if h.T != "cli-open" {
				continue
			}
			if len(h.Argv) > 0 && h.Argv[0] == "start" {
				g.send(&Header{T: "cli-out", Cid: h.Cid, Fd: 2}, []byte("fleetherd: \"start\" is not a command an agent can run here\n"))
				g.send(&Header{T: "cli-exit", Cid: h.Cid, Code: intPtr(2)}, nil)
				continue
			}
			g.send(&Header{T: "cli-out", Cid: h.Cid, Fd: 1}, []byte("ok:"+strings.Join(h.Argv, " ")+"\n"))
			g.send(&Header{T: "cli-exit", Cid: h.Cid, Code: intPtr(0)}, nil)
		}
	}()

	run := func(name string, args ...string) (string, string, int) {
		cmd := exec.Command(filepath.Join(binDirFor("v1"), name), args...)
		cmd.Env = append(os.Environ(),
			"FLEETHERD_REMOTE_SOCK="+d.sockPath,
			"FLEETHERD_TURN_TOKEN=tok-fh",
		)
		var stdout, stderr bytes.Buffer
		cmd.Stdout = &stdout
		cmd.Stderr = &stderr
		err := cmd.Run()
		code := 0
		if err != nil {
			var ee *exec.ExitError
			if errors.As(err, &ee) {
				code = ee.ExitCode()
			} else {
				t.Fatalf("exec %s %v: %v", name, args, err)
			}
		}
		return stdout.String(), stderr.String(), code
	}

	cases := [][]string{
		{"send-file", "/tmp/report.txt"},
		{"sessions", "search", "deploy"},
		{"plugin-call", "demo", "ping", `{"x":1}`},
		{"start"},
	}
	for _, args := range cases {
		outA, errA, codeA := run("fleetherd", args...)
		outB, errB, codeB := run("fh", args...)
		if codeA != codeB || outA != outB || errA != errB {
			t.Fatalf("args %v mismatch:\n  fleetherd: code=%d out=%q err=%q\n  fh:        code=%d out=%q err=%q",
				args, codeA, outA, errA, codeB, outB, errB)
		}
		if args[0] == "start" && codeB != 2 {
			t.Fatalf("fh start expected exit 2, got %d", codeB)
		}
	}
}

// gone reports a pid that no longer runs — exited, or a zombie: under `go test` the daemons this
// test starts are this process's children, and nobody reaps them until the test binary exits.
func gone(pid int) bool {
	b, err := os.ReadFile("/proc/" + itoa(uint64(pid)) + "/stat")
	if err != nil {
		return syscall.Kill(pid, 0) != nil
	}
	fields := strings.Fields(string(b[bytes.LastIndexByte(b, ')')+1:]))
	return len(fields) > 0 && fields[0] == "Z"
}

func waitFor(f func() bool) bool {
	for deadline := time.Now().Add(patience); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
		if f() {
			return true
		}
	}
	return f()
}

func TestIsTerminalNonTTY(t *testing.T) {
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	defer w.Close()
	if isTerminal(r.Fd()) {
		t.Fatalf("expected pipe fd not to be reported as a terminal")
	}
	devNull, err := os.Open(os.DevNull)
	if err != nil {
		t.Fatal(err)
	}
	defer devNull.Close()
	if isTerminal(devNull.Fd()) {
		t.Fatalf("expected /dev/null not to be reported as a terminal")
	}
}
