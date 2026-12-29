package gatewayplugin

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"
)

// Capabilities declares the required and optional capabilities a plugin reports during handshake.
type Capabilities struct {
	Required []string
	Optional []string
}

// Handler processes an incoming JSON-RPC request from the gateway and returns a JSON-encodable result or an error.
// Returning a *RPCError sends its code, message, and data verbatim; any other error sends -32603 with a generic wire message and logs the detail.
type Handler func(ctx context.Context, params json.RawMessage) (any, error)

// Options configures a Plugin constructed by NewPlugin.
type Options struct {
	// Reader supplies incoming NDJSON frames from the gateway (required).
	Reader io.Reader
	// Writer receives outgoing NDJSON frames to the gateway (required).
	Writer io.Writer
	// PluginID identifies the plugin and must match PluginIDRegexp (required).
	PluginID string
	// PluginVersion is the non-empty UTF-8 version string reported during handshake (required).
	PluginVersion string
	// Capabilities declares the required and optional capabilities requested during handshake.
	Capabilities Capabilities
	// Logger receives diagnostic logs for handler errors, panics, and abnormal exits; defaults to os.Stderr when nil.
	Logger io.Writer
	// Handlers optionally registers initial request handlers keyed by method name.
	Handlers map[string]Handler
	// OnInitialized is called once in its own goroutine after protocol.initialized completes the handshake.
	// It does not block the read loop; panics are recovered and logged.
	OnInitialized func(ctx context.Context, p *Plugin)
	// OnShutdown is called at most once before Run returns, on protocol.shutdown or when the connection closes
	// (including disconnects before handshake). Returning an error or panicking is logged and causes
	// protocol.shutdown to reply with -32603 instead of {}.
	OnShutdown func(ctx context.Context) error
}

type pluginContextKey struct{}

// PluginFromContext returns the *Plugin associated with ctx inside handlers, OnInitialized, or OnShutdown, or nil.
func PluginFromContext(ctx context.Context) *Plugin {
	if ctx == nil {
		return nil
	}
	p, _ := ctx.Value(pluginContextKey{}).(*Plugin)
	return p
}

// CallOptions configures an individual outgoing request made via Plugin.Call.
type CallOptions struct {
	// Timeout overrides DefaultRequestTimeout when positive; zero uses DefaultRequestTimeout.
	Timeout time.Duration
}

type incomingCall struct {
	id          json.RawMessage
	key         string
	cancel      context.CancelFunc
	settled     bool
	drainOnExit bool
}

type outgoingResult struct {
	result json.RawMessage
	err    error
}

type outgoingCall struct {
	id   json.RawMessage
	key  string
	done chan outgoingResult
}

var errWriteGateClosed = errors.New("gatewayplugin: write gate closed")

type stopWriter struct {
	out     io.Writer
	closed  atomic.Bool
	onBreak func(error)
	broken  sync.Once
}

func (w *stopWriter) Write(p []byte) (int, error) {
	if w.closed.Load() {
		return 0, errWriteGateClosed
	}
	n, err := w.out.Write(p)
	if err != nil {
		w.broken.Do(func() {
			if w.onBreak != nil {
				w.onBreak(err)
			}
		})
	}
	return n, err
}

func (w *stopWriter) Close() {
	w.closed.Store(true)
}

// Plugin manages the plugin side of a Fleetherd Gateway Plugin v1 JSON-RPC connection.
// Handle must be called before Run; Call, GrantedCapabilities, HasCapability, Config, GatewayVersion, and Initialized are safe for concurrent use.
type Plugin struct {
	pluginID      string
	pluginVersion string
	requiredCaps  []string
	optionalCaps  []string

	gate   *stopWriter
	writer *FrameWriter
	reader *FrameReader

	logMu  sync.Mutex
	logger io.Writer

	clk clock

	onInitialized        func(context.Context, *Plugin)
	onShutdown           func(context.Context) error
	shutdownGraceTimeout time.Duration

	mu                 sync.Mutex
	started            bool
	draining           bool
	closed             bool
	initializeAnswered bool
	initialized        bool
	shutdownAck        bool
	shutdownStarted    bool
	shutdownErr        error
	stopReason         StopReason
	gatewayVersion     string
	config             json.RawMessage
	dataDir            string
	hasDataDir         bool
	dataSocket         string
	hasDataSocket      bool
	grantedCaps        []string
	grantedSet         map[string]bool
	handlers           map[string]Handler
	serviceActions     map[string]ServiceActionHandler
	sessionActions     map[string]SessionActionHandler
	serviceAuthorizers map[string]ServiceAuthorizeHandler
	serviceSnapshots   map[string]ServiceSnapshotHandler
	eventSubs          map[string]*ServiceEventSubscription
	pendingSubCount    int
	earlyDelivers      map[string][]EventsDeliverRequest
	pingHandler        Handler
	incoming           map[string]*incomingCall
	outgoing           map[string]*outgoingCall
	nextID             int64

	connCtx    context.Context
	connCancel context.CancelFunc
	stopCh     chan struct{}
	stopOnce   sync.Once

	shutdownCtx    context.Context
	shutdownCancel context.CancelFunc
	shutdownDone   chan struct{}
	pingWG         sync.WaitGroup
	shutdownRespWG sync.WaitGroup

	writeBrokenCh  chan struct{}
	writeBrokenMu  sync.Mutex
	writeBrokenErr error

	// Unexported test hooks.
	nextIDFunc       func() (json.RawMessage, error)
	onMessageHandled func(Message)
}

// NewPlugin validates opts and constructs a Plugin ready for handler registration and Run; it is safe for concurrent calls with distinct Options.
func NewPlugin(opts Options) (*Plugin, error) {
	if opts.Reader == nil {
		return nil, fmt.Errorf("%w: Reader is required", ErrInvalidConfig)
	}
	if opts.Writer == nil {
		return nil, fmt.Errorf("%w: Writer is required", ErrInvalidConfig)
	}
	if !utf8.ValidString(opts.PluginID) || !PluginIDRegexp.MatchString(opts.PluginID) {
		return nil, fmt.Errorf("%w: invalid PluginID %q", ErrInvalidConfig, opts.PluginID)
	}
	if len(opts.PluginVersion) == 0 || !utf8.ValidString(opts.PluginVersion) {
		return nil, fmt.Errorf("%w: PluginVersion must be a non-empty valid UTF-8 string", ErrInvalidConfig)
	}

	reqCaps, err := validateCapabilities(opts.Capabilities.Required, "required")
	if err != nil {
		return nil, err
	}
	optCaps, err := validateCapabilities(opts.Capabilities.Optional, "optional")
	if err != nil {
		return nil, err
	}

	logger := opts.Logger
	if logger == nil {
		logger = os.Stderr
	}

	p := &Plugin{
		pluginID:             opts.PluginID,
		pluginVersion:        opts.PluginVersion,
		requiredCaps:         reqCaps,
		optionalCaps:         optCaps,
		logger:               logger,
		clk:                  realClock{},
		onInitialized:        opts.OnInitialized,
		onShutdown:           opts.OnShutdown,
		shutdownGraceTimeout: DefaultShutdownGraceTimeout,
		handlers:             make(map[string]Handler),
		serviceActions:       make(map[string]ServiceActionHandler),
		sessionActions:       make(map[string]SessionActionHandler),
		serviceAuthorizers:   make(map[string]ServiceAuthorizeHandler),
		serviceSnapshots:     make(map[string]ServiceSnapshotHandler),
		eventSubs:            make(map[string]*ServiceEventSubscription),
		earlyDelivers:        make(map[string][]EventsDeliverRequest),
		pingHandler:          defaultPingHandler,
		incoming:             make(map[string]*incomingCall),
		outgoing:             make(map[string]*outgoingCall),
		stopCh:               make(chan struct{}),
		shutdownDone:         make(chan struct{}),
		writeBrokenCh:        make(chan struct{}),
	}
	baseCtx := context.WithValue(context.Background(), pluginContextKey{}, p)
	p.connCtx, p.connCancel = context.WithCancel(baseCtx)
	p.shutdownCtx, p.shutdownCancel = context.WithCancel(baseCtx)

	p.gate = &stopWriter{
		out: opts.Writer,
		onBreak: func(writeErr error) {
			p.writeBrokenMu.Lock()
			if p.writeBrokenErr == nil {
				p.writeBrokenErr = writeErr
			}
			p.writeBrokenMu.Unlock()
			close(p.writeBrokenCh)
		},
	}
	p.writer = NewFrameWriter(p.gate)
	p.reader = NewFrameReader(opts.Reader, p.writer)

	if len(opts.Handlers) > 0 {
		methods := make([]string, 0, len(opts.Handlers))
		for m := range opts.Handlers {
			methods = append(methods, m)
		}
		sort.Strings(methods)
		for _, m := range methods {
			if err := p.Handle(m, opts.Handlers[m]); err != nil {
				p.connCancel()
				p.shutdownCancel()
				return nil, err
			}
		}
	}

	return p, nil
}

func validateCapabilities(caps []string, group string) ([]string, error) {
	out := make([]string, len(caps))
	for i, c := range caps {
		if !utf8.ValidString(c) || !CapabilityRegexp.MatchString(c) {
			return nil, fmt.Errorf("%w: invalid %s capability %q", ErrInvalidConfig, group, c)
		}
		out[i] = c
	}
	return out, nil
}

// Handle registers a request handler for method before Run starts; it is safe for concurrent calls before Run.
func (p *Plugin) Handle(method string, h Handler) error {
	if h == nil {
		return fmt.Errorf("%w: handler must not be nil", ErrInvalidHandler)
	}
	if strings.HasPrefix(method, "protocol.") {
		return fmt.Errorf("%w: %q", ErrReservedMethod, method)
	}
	if !utf8.ValidString(method) || !MethodRegexp.MatchString(method) {
		return fmt.Errorf("%w: invalid method name %q", ErrInvalidHandler, method)
	}

	p.mu.Lock()
	defer p.mu.Unlock()
	if p.started {
		return ErrAlreadyStarted
	}
	if _, exists := p.handlers[method]; exists {
		return fmt.Errorf("%w: %q", ErrDuplicateHandler, method)
	}
	p.handlers[method] = h
	return nil
}

// Initialized reports whether the plugin handshake has completed; it is safe for concurrent calls.
func (p *Plugin) Initialized() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.initialized
}

// GrantedCapabilities returns a sorted copy of the capabilities granted by the gateway; it is safe for concurrent calls.
func (p *Plugin) GrantedCapabilities() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	out := make([]string, len(p.grantedCaps))
	copy(out, p.grantedCaps)
	return out
}

// HasCapability reports whether capability was granted during handshake; it is safe for concurrent calls.
func (p *Plugin) HasCapability(capability string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.grantedSet[capability]
}

// Config returns a copy of the raw JSON config object supplied in protocol.initialize; it is safe for concurrent calls.
func (p *Plugin) Config() json.RawMessage {
	p.mu.Lock()
	defer p.mu.Unlock()
	return cloneBytes(p.config)
}

// GatewayVersion returns the gatewayVersion supplied in protocol.initialize; it is safe for concurrent calls.
func (p *Plugin) GatewayVersion() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.gatewayVersion
}

// DataDir returns the per-plugin data directory supplied in protocol.initialize.
// It returns ("", false) when an older gateway did not provide dataDir or before handshake completes.
func (p *Plugin) DataDir() (string, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.hasDataDir {
		return "", false
	}
	return p.dataDir, true
}

// DataSocket returns the per-plugin Unix domain socket path supplied in protocol.initialize
// for out-of-band binary data channels (e.g. hosts.forward, views.stream).
// It returns ("", false) when an older gateway did not provide dataSocket or before handshake completes.
func (p *Plugin) DataSocket() (string, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.hasDataSocket {
		return "", false
	}
	return p.dataSocket, true
}

type readEvent struct {
	msg Message
	err error
}

// Run processes incoming frames until the connection closes and returns the terminal RunResult; it may be called at most once per Plugin.
func (p *Plugin) Run() RunResult {
	p.mu.Lock()
	if p.started {
		res := RunResult{
			Reason:               p.stopReason,
			ShutdownAcknowledged: p.shutdownAck,
			Err:                  ErrAlreadyStarted,
		}
		p.mu.Unlock()
		return res
	}
	p.started = true
	p.mu.Unlock()

	readCh := make(chan readEvent)
	readNext := make(chan struct{})

	go func() {
		for {
			select {
			case <-readNext:
			case <-p.stopCh:
				return
			}
			msg, err := p.reader.ReadMessage()
			select {
			case readCh <- readEvent{msg: msg, err: err}:
			case <-p.stopCh:
				return
			}
			if err != nil {
				return
			}
		}
	}()

	for {
		select {
		case <-p.writeBrokenCh:
			return p.closeConnection(StopWriterBroken, p.getWriteBrokenErr())
		case readNext <- struct{}{}:
		}

		select {
		case <-p.writeBrokenCh:
			return p.closeConnection(StopWriterBroken, p.getWriteBrokenErr())
		case ev := <-readCh:
			if ev.err != nil {
				reason := mapCloseReason(p.reader.CloseReason())
				return p.closeConnection(reason, ev.err)
			}

			stopReason, stopErr := p.dispatchMessage(ev.msg)
			if p.onMessageHandled != nil {
				p.onMessageHandled(ev.msg)
			}
			if stopReason != StopNone {
				return p.closeConnection(stopReason, stopErr)
			}

			select {
			case <-p.writeBrokenCh:
				return p.closeConnection(StopWriterBroken, p.getWriteBrokenErr())
			default:
			}
		}
	}
}

func mapCloseReason(r CloseReason) StopReason {
	switch r {
	case CloseEOF:
		return StopEOF
	case CloseIncompleteFrame:
		return StopIncompleteFrame
	case CloseFrameTooLarge:
		return StopFrameTooLarge
	case CloseParseError:
		return StopParseError
	case CloseReadError:
		return StopReadError
	default:
		return StopReadError
	}
}

func (p *Plugin) getWriteBrokenErr() error {
	p.writeBrokenMu.Lock()
	defer p.writeBrokenMu.Unlock()
	if p.writeBrokenErr != nil {
		return fmt.Errorf("%w: %w", ErrWriterBroken, p.writeBrokenErr)
	}
	return ErrWriterBroken
}

func (p *Plugin) closeConnection(reason StopReason, err error) RunResult {
	p.stopOnce.Do(func() {
		close(p.stopCh)
	})

	if reason == StopExit {
		return p.closeOnExit(err)
	}

	p.gate.Close()

	p.mu.Lock()
	if p.closed {
		res := RunResult{
			Reason:               p.stopReason,
			ShutdownAcknowledged: p.shutdownAck,
			Err:                  err,
		}
		p.mu.Unlock()
		return res
	}
	p.closed = true
	p.stopReason = reason

	pendingOut := make([]*outgoingCall, 0, len(p.outgoing))
	for _, call := range p.outgoing {
		pendingOut = append(pendingOut, call)
	}
	clear(p.outgoing)

	pendingIn := make([]*incomingCall, 0, len(p.incoming))
	for _, call := range p.incoming {
		call.settled = true
		pendingIn = append(pendingIn, call)
	}
	clear(p.incoming)
	p.mu.Unlock()

	p.connCancel()
	for _, call := range pendingIn {
		call.cancel()
	}

	closedErr := &RPCError{Code: ErrCodeConnectionClosed, Message: "Connection closed"}
	for _, call := range pendingOut {
		call.done <- outgoingResult{err: closedErr}
	}

	p.startShutdownHook()
	p.waitShutdownBounded()
	p.shutdownCancel()

	p.mu.Lock()
	shutdownAck := p.shutdownAck
	p.mu.Unlock()

	return RunResult{
		Reason:               reason,
		ShutdownAcknowledged: shutdownAck,
		Err:                  err,
	}
}

func (p *Plugin) closeOnExit(err error) RunResult {
	p.mu.Lock()
	if p.closed {
		res := RunResult{
			Reason:               p.stopReason,
			ShutdownAcknowledged: p.shutdownAck,
			Err:                  err,
		}
		p.mu.Unlock()
		return res
	}
	p.draining = true

	pendingOut := make([]*outgoingCall, 0, len(p.outgoing))
	for _, call := range p.outgoing {
		pendingOut = append(pendingOut, call)
	}
	clear(p.outgoing)

	var nonDrainIn []*incomingCall
	for key, call := range p.incoming {
		if call.drainOnExit {
			continue
		}
		call.settled = true
		delete(p.incoming, key)
		nonDrainIn = append(nonDrainIn, call)
	}
	p.mu.Unlock()

	p.connCancel()
	for _, call := range nonDrainIn {
		call.cancel()
	}

	closedErr := &RPCError{Code: ErrCodeConnectionClosed, Message: "Connection closed"}
	for _, call := range pendingOut {
		call.done <- outgoingResult{err: closedErr}
	}

	p.startShutdownHook()

	drainDone := make(chan struct{})
	go func() {
		p.pingWG.Wait()
		<-p.shutdownDone
		p.shutdownRespWG.Wait()
		close(drainDone)
	}()

	select {
	case <-drainDone:
	default:
		graceTimer := p.clk.NewTimer(p.shutdownGraceTimeout)
		defer graceTimer.Stop()
		select {
		case <-drainDone:
		case <-graceTimer.C():
			p.shutdownCancel()
			p.logfOnExit("shutdown grace timeout (%s) exceeded; exiting", p.shutdownGraceTimeout)
		}
	}

	p.gate.Close()

	p.mu.Lock()
	p.closed = true
	p.stopReason = StopExit
	shutdownAck := p.shutdownAck

	remainingIn := make([]*incomingCall, 0, len(p.incoming))
	for _, call := range p.incoming {
		call.settled = true
		remainingIn = append(remainingIn, call)
	}
	clear(p.incoming)
	p.mu.Unlock()

	for _, call := range remainingIn {
		call.cancel()
	}
	p.shutdownCancel()

	return RunResult{
		Reason:               StopExit,
		ShutdownAcknowledged: shutdownAck,
		Err:                  err,
	}
}

func (p *Plugin) startShutdownHook() {
	p.mu.Lock()
	if p.shutdownStarted {
		p.mu.Unlock()
		return
	}
	p.shutdownStarted = true
	hook := p.onShutdown
	p.mu.Unlock()

	if hook == nil {
		close(p.shutdownDone)
		return
	}
	go p.runShutdownHook(hook)
}

func (p *Plugin) runShutdownHook(hook func(context.Context) error) {
	completedNormally := false
	var err error

	defer func() {
		if r := recover(); r != nil {
			p.logf("shutdown hook panic: %v", r)
			err = fmt.Errorf("shutdown hook panic: %v", r)
		} else if !completedNormally {
			// runtime.Goexit runs defers with recover() == nil.
			p.logf("shutdown hook exited abnormally (runtime.Goexit)")
			err = errors.New("shutdown hook exited abnormally (runtime.Goexit)")
		} else if err != nil {
			p.logf("shutdown hook error: %v", err)
		}
		p.mu.Lock()
		p.shutdownErr = err
		p.mu.Unlock()
		close(p.shutdownDone)
	}()

	err = hook(p.shutdownCtx)
	completedNormally = true
}

func (p *Plugin) waitShutdownBounded() {
	done := make(chan struct{})
	go func() {
		<-p.shutdownDone
		p.shutdownRespWG.Wait()
		close(done)
	}()
	select {
	case <-done:
		return
	default:
	}
	graceTimer := p.clk.NewTimer(p.shutdownGraceTimeout)
	defer graceTimer.Stop()
	select {
	case <-done:
	case <-graceTimer.C():
		p.shutdownCancel()
		p.logfOnExit("shutdown hook grace timeout (%s) exceeded; exiting", p.shutdownGraceTimeout)
	}
}

func (p *Plugin) finishShutdownRequest(ctx context.Context, call *incomingCall) {
	defer p.shutdownRespWG.Done()
	defer call.cancel()

	select {
	case <-p.shutdownDone:
	case <-ctx.Done():
		return
	}

	p.mu.Lock()
	shutdownErr := p.shutdownErr
	p.mu.Unlock()

	if shutdownErr != nil {
		p.settleIncomingError(call, ErrCodeInternalError, "Internal error", nil)
		return
	}

	if !p.claimIncoming(call) {
		return
	}
	if err := p.writeMessage(NewSuccessResponse(call.id, json.RawMessage("{}"))); err == nil {
		p.mu.Lock()
		p.shutdownAck = true
		p.mu.Unlock()
	}
}

func (p *Plugin) runOnInitialized(fn func(context.Context, *Plugin)) {
	defer func() {
		if r := recover(); r != nil {
			p.logf("OnInitialized panic: %v", r)
		}
	}()
	fn(p.connCtx, p)
}

func (p *Plugin) dispatchMessage(msg Message) (StopReason, error) {
	switch msg.Kind {
	case KindRequest:
		return p.handleRequest(msg)
	case KindNotification:
		return p.handleNotification(msg)
	case KindSuccess:
		p.handleSuccessResponse(msg)
		return StopNone, nil
	case KindError:
		p.handleErrorResponse(msg)
		return StopNone, nil
	default:
		return StopNone, nil
	}
}

func (p *Plugin) handleRequest(msg Message) (StopReason, error) {
	key, err := RequestIDKey(msg.ID)
	if err != nil {
		return StopNone, nil
	}

	p.mu.Lock()
	if _, dup := p.incoming[key]; dup {
		p.mu.Unlock()
		_ = p.writeMessage(NewErrorResponse(msg.ID, ErrCodeInvalidRequest, "Duplicate in-flight request id", nil))
		return StopNone, nil
	}
	initialized := p.initialized
	initAnswered := p.initializeAnswered
	p.mu.Unlock()

	if !initialized && msg.Method != MethodInitialize {
		_ = p.writeMessage(NewErrorResponse(msg.ID, ErrCodeNotInitialized, "Handshake not complete", nil))
		return StopNone, nil
	}

	if msg.Method == MethodInitialize {
		return p.handleInitialize(msg, initialized, initAnswered)
	}

	if msg.Method == MethodShutdown {
		if _, ok := parseShutdownParams(msg.Params); !ok {
			_ = p.writeMessage(NewErrorResponse(msg.ID, ErrCodeInvalidParams, "Invalid shutdown params", nil))
			return StopNone, nil
		}
		ctx, cancel := context.WithCancel(context.Background())
		call := &incomingCall{
			id:          cloneBytes(msg.ID),
			key:         key,
			cancel:      cancel,
			drainOnExit: true,
		}
		p.mu.Lock()
		if p.closed {
			p.mu.Unlock()
			cancel()
			return StopNone, nil
		}
		p.incoming[key] = call
		p.mu.Unlock()

		p.startShutdownHook()
		p.shutdownRespWG.Add(1)
		go p.finishShutdownRequest(ctx, call)
		return StopNone, nil
	}

	var handler Handler
	isBuiltinPing := false
	if msg.Method == MethodPing {
		p.mu.Lock()
		handler = p.pingHandler
		p.mu.Unlock()
		isBuiltinPing = true
	} else {
		p.mu.Lock()
		handler = p.handlers[msg.Method]
		p.mu.Unlock()
	}

	if handler == nil {
		_ = p.writeMessage(NewErrorResponse(msg.ID, ErrCodeMethodNotFound, "Method not found", nil))
		return StopNone, nil
	}

	var (
		ctx    context.Context
		cancel context.CancelFunc
	)
	if isBuiltinPing {
		ctx, cancel = context.WithCancel(context.WithValue(context.Background(), pluginContextKey{}, p))
	} else {
		ctx, cancel = context.WithCancel(p.connCtx)
	}
	call := &incomingCall{
		id:          cloneBytes(msg.ID),
		key:         key,
		cancel:      cancel,
		drainOnExit: isBuiltinPing,
	}

	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		cancel()
		return StopNone, nil
	}
	p.incoming[key] = call
	p.mu.Unlock()

	if isBuiltinPing {
		p.pingWG.Add(1)
		go func() {
			defer p.pingWG.Done()
			p.runHandler(ctx, call, handler, cloneBytes(msg.Params))
		}()
		return StopNone, nil
	}

	go p.runHandler(ctx, call, handler, cloneBytes(msg.Params))
	return StopNone, nil
}

func (p *Plugin) handleInitialize(msg Message, initialized, initAnswered bool) (StopReason, error) {
	if initialized || initAnswered {
		_ = p.writeMessage(NewErrorResponse(msg.ID, ErrCodeInvalidRequest, "Duplicate protocol.initialize", nil))
		return StopNone, nil
	}

	parsed, errCode, errMsg := parseInitializeParams(msg.Params)
	if errCode != 0 {
		writeErr := p.writeMessage(NewErrorResponse(msg.ID, errCode, errMsg, nil))
		if errCode == ErrCodeUnsupportedAPIVersion {
			if errors.Is(writeErr, ErrWriterBroken) {
				return StopWriterBroken, p.getWriteBrokenErr()
			}
			return StopUnsupportedAPIVersion, &RPCError{Code: ErrCodeUnsupportedAPIVersion, Message: errMsg}
		}
		return StopNone, nil
	}

	p.mu.Lock()
	p.initializeAnswered = true
	p.gatewayVersion = parsed.gatewayVersion
	p.config = parsed.config
	p.dataDir = parsed.dataDir
	p.hasDataDir = parsed.hasDataDir
	p.dataSocket = parsed.dataSocket
	p.hasDataSocket = parsed.hasDataSocket
	p.mu.Unlock()

	resultBytes, err := json.Marshal(struct {
		APIVersion    int    `json:"apiVersion"`
		PluginID      string `json:"pluginId"`
		PluginVersion string `json:"pluginVersion"`
		Capabilities  struct {
			Required []string `json:"required"`
			Optional []string `json:"optional"`
		} `json:"capabilities"`
	}{
		APIVersion:    APIVersion,
		PluginID:      p.pluginID,
		PluginVersion: p.pluginVersion,
		Capabilities: struct {
			Required []string `json:"required"`
			Optional []string `json:"optional"`
		}{
			Required: p.requiredCaps,
			Optional: p.optionalCaps,
		},
	})
	if err != nil {
		p.logf("failed to marshal protocol.initialize result: %v", err)
		_ = p.writeMessage(NewErrorResponse(msg.ID, ErrCodeInternalError, "Internal error", nil))
		return StopNone, nil
	}
	_ = p.writeMessage(NewSuccessResponse(msg.ID, resultBytes))
	return StopNone, nil
}

func (p *Plugin) handleNotification(msg Message) (StopReason, error) {
	if msg.Method == MethodCancel {
		rawID, _, ok := parseCancelParams(msg.Params)
		if !ok {
			return StopNone, nil
		}
		key, err := RequestIDKey(rawID)
		if err != nil {
			return StopNone, nil
		}
		p.mu.Lock()
		call, exists := p.incoming[key]
		if !exists || call.settled {
			p.mu.Unlock()
			return StopNone, nil
		}
		call.settled = true
		delete(p.incoming, key)
		cancel := call.cancel
		callID := call.id
		p.mu.Unlock()

		cancel()
		_ = p.writeMessage(NewErrorResponse(callID, ErrCodeRequestCancelled, "Request cancelled", nil))
		return StopNone, nil
	}

	if msg.Method == MethodInitialized {
		p.mu.Lock()
		canFinish := !p.initialized && p.initializeAnswered
		p.mu.Unlock()
		if !canFinish {
			return StopNone, nil
		}
		granted, ok := parseInitializedParams(msg.Params)
		if !ok {
			return StopNone, nil
		}
		sort.Strings(granted)
		grantedSet := make(map[string]bool, len(granted))
		for _, c := range granted {
			grantedSet[c] = true
		}
		var onInit func(context.Context, *Plugin)
		p.mu.Lock()
		if !p.initialized && p.initializeAnswered {
			p.initialized = true
			p.grantedCaps = granted
			p.grantedSet = grantedSet
			onInit = p.onInitialized
		}
		p.mu.Unlock()
		if onInit != nil {
			go p.runOnInitialized(onInit)
		}
		return StopNone, nil
	}

	if msg.Method == MethodExit {
		p.mu.Lock()
		initialized := p.initialized
		p.mu.Unlock()
		if !initialized {
			return StopNone, nil
		}
		return StopExit, nil
	}

	return StopNone, nil
}

func (p *Plugin) runHandler(ctx context.Context, call *incomingCall, h Handler, params json.RawMessage) {
	completedNormally := false
	var res any
	var err error

	defer func() {
		defer call.cancel()
		if r := recover(); r != nil {
			p.logf("handler panic for request %s: %v", string(call.id), r)
			p.settleIncomingError(call, ErrCodeInternalError, "Internal error", nil)
			return
		}
		if !completedNormally {
			// runtime.Goexit runs defers with recover() == nil; settle so the peer is never left waiting.
			p.logf("handler exited abnormally (runtime.Goexit) for request %s", string(call.id))
			p.settleIncomingError(call, ErrCodeInternalError, "Internal error", nil)
			return
		}
		p.settleIncomingResult(call, res, err)
	}()

	res, err = h(ctx, params)
	completedNormally = true
}

func (p *Plugin) claimIncoming(call *incomingCall) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed || call.settled {
		return false
	}
	call.settled = true
	if cur, ok := p.incoming[call.key]; ok && cur == call {
		delete(p.incoming, call.key)
	}
	return true
}

func (p *Plugin) settleIncomingError(call *incomingCall, code int, message string, data json.RawMessage) {
	if !p.claimIncoming(call) {
		return
	}
	err := p.writeMessage(NewErrorResponse(call.id, code, message, data))
	if errors.Is(err, ErrFrameTooLarge) || errors.Is(err, ErrInvalidMessage) {
		p.logf("failed to encode error response for request %s: %v", string(call.id), err)
		_ = p.writeMessage(NewErrorResponse(call.id, ErrCodeInternalError, "Internal error", nil))
	}
}

func (p *Plugin) settleIncomingResult(call *incomingCall, res any, handlerErr error) {
	if handlerErr != nil {
		var rpcErr *RPCError
		if errors.As(handlerErr, &rpcErr) && rpcErr != nil {
			p.settleIncomingError(call, rpcErr.Code, rpcErr.Message, rpcErr.Data)
			return
		}
		p.logf("handler error for request %s: %v", string(call.id), handlerErr)
		p.settleIncomingError(call, ErrCodeInternalError, "Internal error", nil)
		return
	}

	if !p.claimIncoming(call) {
		return
	}

	rawResult, err := encodeHandlerResult(res)
	if err != nil {
		p.logf("failed to encode result for request %s: %v", string(call.id), err)
		_ = p.writeMessage(NewErrorResponse(call.id, ErrCodeInternalError, "Internal error", nil))
		return
	}

	writeErr := p.writeMessage(NewSuccessResponse(call.id, rawResult))
	if errors.Is(writeErr, ErrFrameTooLarge) || errors.Is(writeErr, ErrInvalidMessage) {
		p.logf("failed to write result for request %s: %v", string(call.id), writeErr)
		_ = p.writeMessage(NewErrorResponse(call.id, ErrCodeInternalError, "Internal error", nil))
	}
}

func encodeHandlerResult(res any) (json.RawMessage, error) {
	if res == nil {
		return json.RawMessage("null"), nil
	}
	if raw, ok := res.(json.RawMessage); ok {
		trimmed := bytes.TrimSpace(raw)
		if len(trimmed) == 0 {
			return json.RawMessage("null"), nil
		}
		if !utf8.Valid(trimmed) || !json.Valid(trimmed) {
			return nil, ErrInvalidMessage
		}
		return cloneBytes(trimmed), nil
	}
	b, err := json.Marshal(res)
	if err != nil {
		return nil, err
	}
	trimmed := bytes.TrimSpace(b)
	if len(trimmed) == 0 {
		return json.RawMessage("null"), nil
	}
	return json.RawMessage(trimmed), nil
}

// Call sends a JSON-RPC request to the gateway and waits for the response, timeout, cancellation, or connection close.
// It is safe for concurrent calls from multiple goroutines, including from inside request handlers.
func (p *Plugin) Call(ctx context.Context, method string, params any, opts ...CallOptions) (json.RawMessage, error) {
	if ctx == nil {
		ctx = context.Background()
	}

	timeout := DefaultRequestTimeout
	if len(opts) > 0 && opts[0].Timeout != 0 {
		if opts[0].Timeout < 0 {
			return nil, fmt.Errorf("%w: timeout must be positive", ErrInvalidMessage)
		}
		timeout = opts[0].Timeout
	}

	if err := ctx.Err(); err != nil {
		return nil, contextCancelError(err)
	}

	if !utf8.ValidString(method) || !MethodRegexp.MatchString(method) {
		return nil, fmt.Errorf("%w: invalid method name %q", ErrInvalidMessage, method)
	}

	rawParams, err := encodeCallParams(params)
	if err != nil {
		return nil, err
	}

	p.mu.Lock()
	if p.closed || p.draining {
		p.mu.Unlock()
		return nil, &RPCError{Code: ErrCodeConnectionClosed, Message: "Connection closed"}
	}
	if !p.initialized {
		p.mu.Unlock()
		return nil, &RPCError{Code: ErrCodeNotInitialized, Message: "Handshake not complete"}
	}

	id, err := p.allocateOutgoingIDLocked()
	if err != nil {
		p.mu.Unlock()
		return nil, err
	}
	key, err := RequestIDKey(id)
	if err != nil {
		p.mu.Unlock()
		return nil, err
	}
	if _, exists := p.outgoing[key]; exists {
		p.mu.Unlock()
		return nil, fmt.Errorf("%w: duplicate outgoing request id %s", ErrInvalidMessage, string(id))
	}

	pending := &outgoingCall{
		id:   cloneBytes(id),
		key:  key,
		done: make(chan outgoingResult, 1),
	}
	p.outgoing[key] = pending
	p.mu.Unlock()

	if err := p.writeMessage(NewRequest(pending.id, method, rawParams)); err != nil {
		p.removeOutgoing(pending)
		if errors.Is(err, ErrWriterBroken) || errors.Is(err, errWriteGateClosed) {
			return nil, &RPCError{Code: ErrCodeConnectionClosed, Message: "Connection closed"}
		}
		return nil, err
	}

	t := p.clk.NewTimer(timeout)
	defer t.Stop()

	select {
	case res := <-pending.done:
		return res.result, res.err
	case <-t.C():
		if p.removeOutgoing(pending) {
			p.sendCancel(pending.id, "timeout")
			return nil, &RPCError{Code: ErrCodeRequestTimeout, Message: "Request timed out"}
		}
		res := <-pending.done
		return res.result, res.err
	case <-ctx.Done():
		if p.removeOutgoing(pending) {
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				p.sendCancel(pending.id, "timeout")
				return nil, &RPCError{Code: ErrCodeRequestTimeout, Message: "Request timed out"}
			}
			p.sendCancel(pending.id, "caller_cancelled")
			return nil, &RPCError{Code: ErrCodeRequestCancelled, Message: "Request cancelled"}
		}
		res := <-pending.done
		return res.result, res.err
	}
}

func contextCancelError(err error) *RPCError {
	if errors.Is(err, context.DeadlineExceeded) {
		return &RPCError{Code: ErrCodeRequestTimeout, Message: "Request timed out"}
	}
	return &RPCError{Code: ErrCodeRequestCancelled, Message: "Request cancelled"}
}

func encodeCallParams(params any) (json.RawMessage, error) {
	if params == nil {
		return nil, nil
	}
	if raw, ok := params.(json.RawMessage); ok {
		trimmed := bytes.TrimSpace(raw)
		if len(trimmed) == 0 {
			return nil, nil
		}
		if !utf8.Valid(trimmed) || !json.Valid(trimmed) || trimmed[0] != '{' {
			return nil, fmt.Errorf("%w: params must be a JSON object", ErrInvalidMessage)
		}
		return cloneBytes(trimmed), nil
	}
	b, err := json.Marshal(params)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrInvalidMessage, err)
	}
	trimmed := bytes.TrimSpace(b)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return nil, fmt.Errorf("%w: params must be a JSON object", ErrInvalidMessage)
	}
	return json.RawMessage(trimmed), nil
}

func (p *Plugin) allocateOutgoingIDLocked() (json.RawMessage, error) {
	if p.nextIDFunc != nil {
		return p.nextIDFunc()
	}
	p.nextID++
	return IntID(p.nextID)
}

func (p *Plugin) removeOutgoing(pending *outgoingCall) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if cur, ok := p.outgoing[pending.key]; ok && cur == pending {
		delete(p.outgoing, pending.key)
		return true
	}
	return false
}

func (p *Plugin) sendCancel(id json.RawMessage, reason string) {
	params, err := json.Marshal(struct {
		ID     json.RawMessage `json:"id"`
		Reason string          `json:"reason,omitempty"`
	}{
		ID:     id,
		Reason: reason,
	})
	if err != nil {
		return
	}
	_ = p.writeMessage(NewNotification(MethodCancel, params))
}

func (p *Plugin) handleSuccessResponse(msg Message) {
	key, err := RequestIDKey(msg.ID)
	if err != nil {
		return
	}
	p.mu.Lock()
	pending, ok := p.outgoing[key]
	if ok {
		delete(p.outgoing, key)
	}
	p.mu.Unlock()
	if !ok {
		return
	}
	pending.done <- outgoingResult{result: cloneBytes(msg.Result)}
}

func (p *Plugin) handleErrorResponse(msg Message) {
	if isJSONNull(msg.ID) {
		return
	}
	key, err := RequestIDKey(msg.ID)
	if err != nil {
		return
	}
	p.mu.Lock()
	pending, ok := p.outgoing[key]
	if ok {
		delete(p.outgoing, key)
	}
	p.mu.Unlock()
	if !ok {
		return
	}
	pending.done <- outgoingResult{
		err: &RPCError{
			Code:    msg.Error.Code,
			Message: msg.Error.Message,
			Data:    cloneBytes(msg.Error.Data),
		},
	}
}

func (p *Plugin) writeMessage(msg Message) error {
	return p.writer.WriteMessage(msg)
}

func (p *Plugin) logf(format string, args ...any) {
	p.logMu.Lock()
	defer p.logMu.Unlock()
	_, _ = fmt.Fprintf(p.logger, "[gatewayplugin] "+format+"\n", args...)
}

func (p *Plugin) logfOnExit(format string, args ...any) {
	if p.logger == nil || p.logger == io.Discard {
		return
	}
	if _, isReal := p.clk.(realClock); !isReal {
		p.logf(format, args...)
		return
	}
	done := make(chan struct{})
	go func() {
		p.logf(format, args...)
		close(done)
	}()
	t := time.NewTimer(200 * time.Millisecond)
	defer t.Stop()
	select {
	case <-done:
	case <-t.C:
	}
}

func defaultPingHandler(_ context.Context, params json.RawMessage) (any, error) {
	payload, hasPayload, ok := parsePingParams(params)
	if !ok {
		return nil, NewRPCError(ErrCodeInvalidParams, "Invalid ping params", nil)
	}
	if hasPayload {
		return struct {
			OK   bool   `json:"ok"`
			Echo string `json:"echo"`
		}{OK: true, Echo: payload}, nil
	}
	return struct {
		OK bool `json:"ok"`
	}{OK: true}, nil
}

// Unexported helpers for package-internal tests.

func (p *Plugin) setInitializedForTest(granted []string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.initializeAnswered = true
	p.initialized = true
	cp := make([]string, len(granted))
	copy(cp, granted)
	sort.Strings(cp)
	p.grantedCaps = cp
	p.grantedSet = make(map[string]bool, len(cp))
	for _, c := range cp {
		p.grantedSet[c] = true
	}
}

func (p *Plugin) setClockForTest(c clock) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.clk = c
}

func (p *Plugin) setNextIDForTest(fn func() (json.RawMessage, error)) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.nextIDFunc = fn
}

func (p *Plugin) setPingHandlerForTest(h Handler) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.pingHandler = h
}
