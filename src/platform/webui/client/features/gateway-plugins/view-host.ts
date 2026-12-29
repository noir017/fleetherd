import { unsafeHTML } from 'lit-html/directives/unsafe-html.js';
import { icon } from '../../../icons.js';
import { html, nothing, render, type TemplateResult } from '../../base/html.js';
import { type Disposable, DisposableStore, toDisposable } from '../../base/lifecycle.js';
import { renderNotice } from '../../components/index.js';
import { getLocale, onLocaleChange, t as tr } from '../../i18n/index.js';
import type { PluginContext } from '../../plugins/api.js';
import { onThemeChange } from '../../theme.js';
import type { GatewayPluginsStore } from './store.js';
import {
  GATEWAY_PLUGIN_EDITOR_KIND,
  parseGatewayPluginViewEditorInput,
  type GatewayPluginPanelComponent,
  type GatewayPluginPanelInitContext,
  type GatewayPluginViewEditorInput,
  type GatewayPluginsPluginDeps,
} from './types.js';
import type { LivePluginViewHostHandle, PluginViewPlacementController } from './view-placement.js';
import { getPluginViewPortalLayer, type PortalAttachment } from './view-portal.js';
import {
  appendThemeQuery,
  collectThemeSnapshot,
  resolveDocTheme,
  type PluginViewThemeSnapshot,
} from './view-theme.js';
import { PluginViewStreamBridge } from './view-streams.js';

export type PluginViewHostState =
  | 'loading'
  | 'ready'
  | 'plugin-stopped'
  | 'rejected'
  | 'disconnected'
  | 'navigated'
  | 'topic-missing';

export const DEFAULT_PLUGIN_VIEW_HEARTBEAT_MS = 60_000;
export const MAX_VIEW_IN_FLIGHT_CALLS = 32;
export const MAX_VIEW_BRIDGE_PAYLOAD_BYTES = (1 << 20) - 4096;

const VALID_INBOUND_MESSAGE_TYPES = new Set([
  'call',
  'cancel',
  'ready',
  'close',
  'openSettings',
  'openTopic',
  'exitFullscreen',
  'streamOpen',
  'streamSend',
  'streamClose',
]);

export type PluginViewOutboundMessage =
  | {
      readonly type: 'init';
      readonly plugin: string;
      readonly view: string;
      readonly instance: string;
      readonly topic?: string;
      readonly params?: Record<string, unknown>;
      readonly locale?: string;
      readonly theme?: PluginViewThemeSnapshot;
      readonly visible?: boolean;
    }
  | {
      readonly type: 'callResult';
      readonly id: string | number;
      readonly ok: true;
      readonly result?: unknown;
    }
  | {
      readonly type: 'callResult';
      readonly id: string | number;
      readonly ok: false;
      readonly error: {
        readonly code: string;
        readonly status?: number;
        readonly message: string;
        readonly rpcCode?: number;
        readonly data?: unknown;
      };
    }
  | {
      readonly type: 'event';
      readonly event: string;
      readonly data?: unknown;
    }
  | {
      readonly type: 'missedEvents';
    }
  | {
      readonly type: 'theme';
      readonly resolved: 'dark' | 'light';
      readonly tokens: Readonly<Record<string, string>>;
    }
  | {
      readonly type: 'locale';
      readonly locale: string;
    }
  | {
      readonly type: 'visibility';
      readonly visible: boolean;
    }
  | {
      readonly type: 'dispose';
      readonly reason?: string;
    };

export interface PluginViewHostOptions {
  readonly plugin: string;
  readonly view: string;
  readonly title?: string;
  readonly topic?: string;
  readonly params?: Record<string, unknown>;
  readonly ctx?: PluginContext;
  readonly store?: GatewayPluginsStore;
  readonly deps?: GatewayPluginsPluginDeps;
  readonly onTitleChange?: (title: string) => void;
  readonly onClose?: () => void;
  readonly onExitFullscreen?: () => void;
  readonly onWarn?: (message: string) => void;
  readonly usePortal?: boolean;
}

interface OpenApiResponse {
  readonly ok?: boolean;
  readonly instance?: string;
  readonly url?: string;
  readonly title?: string;
  readonly code?: string;
  readonly error?: string;
}

interface CallApiResponse {
  readonly ok?: boolean;
  readonly result?: unknown;
  readonly code?: string;
  readonly error?: string;
  readonly rpcCode?: number;
  readonly data?: unknown;
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function isCallId(value: unknown): value is string | number {
  return (typeof value === 'string' && value.length > 0 && value.length <= 128) ||
    (typeof value === 'number' && Number.isFinite(value));
}

function classifyOpenFailure(status: number, body: OpenApiResponse | null): {
  state: PluginViewHostState;
  detail: string;
} {
  const detail = typeof body?.error === 'string' && body.error ? body.error : `HTTP ${status}`;
  if (body?.code === 'unknown_topic') {
    return { state: 'topic-missing', detail };
  }
  if (status === 503 || body?.code === 'plugin_not_running') {
    return { state: 'plugin-stopped', detail };
  }
  return { state: 'rejected', detail };
}

export class PluginViewHost implements Disposable, LivePluginViewHostHandle {
  readonly element: HTMLElement;
  private readonly _doc: Document;
  private readonly _win: Window;
  private readonly _fetchFn: typeof fetch;
  private readonly _heartbeatMs: number;
  private readonly _opts: PluginViewHostOptions;
  private readonly _usePortal: boolean;
  private readonly _frameSlot: HTMLElement;
  private readonly _overlaySlot: HTMLElement;
  private readonly _disposables = new DisposableStore();
  private readonly _inFlight = new Map<string, AbortController>();
  private readonly _warnedUnknownTypes = new Set<string>();
  private readonly _streams: PluginViewStreamBridge;
  private _iframe: HTMLIFrameElement | null = null;
  private _portalAttachment: PortalAttachment | null = null;
  private _port: MessagePort | null = null;
  private _instance: string | null = null;
  private _state: PluginViewHostState = 'loading';
  private _detail = '';
  private _loadCount = 0;
  private _openSeq = 0;
  private _wasDisconnected = false;
  private _autoReopened = false;
  private _heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private _disposed = false;
  private _hostVisible = true;
  private _lastSentVisible = true;
  private _lastSentTheme: 'dark' | 'light' | null = null;
  private _mobileFullscreen = false;
  private _onTitleChange: ((title: string) => void) | undefined;
  private _onClose: (() => void) | undefined;
  private _onExitFullscreen: (() => void) | undefined;

  constructor(opts: PluginViewHostOptions) {
    this._opts = opts;
    this._usePortal = opts.usePortal ?? false;
    this._onTitleChange = opts.onTitleChange;
    this._onClose = opts.onClose;
    this._onExitFullscreen = opts.onExitFullscreen;
    this._doc = opts.deps?.doc ?? document;
    this._win = opts.deps?.win ?? window;
    this._fetchFn =
      opts.deps?.fetchFn ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
    this._heartbeatMs = opts.deps?.heartbeatMs ?? DEFAULT_PLUGIN_VIEW_HEARTBEAT_MS;

    this.element = this._doc.createElement('div');
    this.element.className = 'fh-gwp-view-host';
    this.element.dataset.gwpViewPlugin = opts.plugin;
    this.element.dataset.gwpViewId = opts.view;

    this._frameSlot = this._doc.createElement('div');
    this._frameSlot.className = 'fh-gwp-view-frame-slot';
    this._overlaySlot = this._doc.createElement('div');
    this._overlaySlot.className = 'fh-gwp-view-overlay-slot';
    this.element.appendChild(this._frameSlot);
    this.element.appendChild(this._overlaySlot);

    this._disposables.add(
      toDisposable(
        onLocaleChange((locale) => {
          this._paintOverlay();
          if (this._port) {
            this._postToPort(this._port, { type: 'locale', locale });
          }
        }),
      ),
    );
    this._wireEvents();
    this._streams = new PluginViewStreamBridge(
      (port, instance) => !this._disposed && this._port === port && this._instance === instance
    );
    this._paintOverlay();
  }

  state(): PluginViewHostState {
    return this._state;
  }

  instanceId(): string | null {
    return this._instance;
  }

  iframeElement(): HTMLIFrameElement | null {
    return this._iframe;
  }

  setVisible(visible: boolean): void {
    if (this._disposed) return;
    this._hostVisible = visible;
    this._syncVisibility();
    this._syncPortalVisibility();
  }

  setMobileFullscreen(active: boolean): void {
    if (this._disposed || this._mobileFullscreen === active) return;
    this._mobileFullscreen = active;
    this._portalAttachment?.setMobileFullscreen(active);
  }

  syncPortal(): void {
    if (this._disposed) return;
    this._portalAttachment?.sync();
  }

  detachToPark(): void {
    if (this._disposed) return;
    this._portalAttachment?.setVisible(false);
    this.element.remove();
  }

  reattachTo(container: HTMLElement): void {
    if (this._disposed) return;
    container.appendChild(this.element);
    this._portalAttachment?.setSlot(this._frameSlot);
    this._syncPortalVisibility();
    this._portalAttachment?.sync();
    if (typeof this._win.requestAnimationFrame === 'function') {
      this._win.requestAnimationFrame(() => {
        if (!this._disposed) this._portalAttachment?.sync();
      });
    }
  }

  updateCallbacks(cbs: {
    readonly onTitleChange?: (title: string) => void;
    readonly onClose?: () => void;
    readonly onExitFullscreen?: () => void;
  }): void {
    this._onTitleChange = cbs.onTitleChange;
    this._onClose = cbs.onClose;
    this._onExitFullscreen = cbs.onExitFullscreen;
  }

  async open(): Promise<void> {
    this._autoReopened = false;
    await this._openInternal();
  }

  private async _openInternal(): Promise<void> {
    if (this._disposed) return;
    const seq = ++this._openSeq;
    this._teardownInstance(true);
    this._setState('loading', '');

    const fetched = await this._requestOpen();
    if (this._disposed || seq !== this._openSeq) return;
    if (!fetched.ok) {
      this._setState(fetched.state, fetched.detail);
      return;
    }

    this._instance = fetched.instance;
    if (fetched.title) {
      this._onTitleChange?.(fetched.title);
    }
    this._mountIframe(fetched.instance, fetched.url, fetched.title ?? this._opts.title ?? this._opts.view);
    this._startHeartbeat();
  }

  private async _requestOpen(): Promise<
    | { readonly ok: true; readonly instance: string; readonly url: string; readonly title?: string }
    | { readonly ok: false; readonly state: PluginViewHostState; readonly detail: string }
  > {
    const payload: Record<string, unknown> = { plugin: this._opts.plugin, view: this._opts.view };
    if (this._opts.topic) payload.topic = this._opts.topic;
    if (this._opts.params) payload.params = this._opts.params;

    let res: Response;
    try {
      res = await this._fetchFn('/api/gateway-plugins/views/open', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      const detail = err instanceof Error && err.message ? err.message : '';
      return { ok: false, state: 'disconnected', detail };
    }

    const body = await parseOpenResponse(res);
    if (!res.ok || !body?.ok || typeof body.instance !== 'string' || typeof body.url !== 'string') {
      const failure = classifyOpenFailure(res.status, body);
      return { ok: false, state: failure.state, detail: failure.detail };
    }
    const title = typeof body.title === 'string' && body.title ? body.title : undefined;
    return { ok: true, instance: body.instance, url: body.url, ...(title ? { title } : {}) };
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this._openSeq += 1;
    this._teardownInstance(true);
    this._disposables.dispose();
    render(nothing, this._overlaySlot);
    this.element.remove();
  }

  private _wireEvents(): void {
    const ctx = this._opts.ctx;
    if (ctx) {
      this._disposables.add(
        ctx.events.on('stream.state', ({ state }) => {
          if (this._disposed) return;
          if (state === 'closed' || state === 'reconnecting') {
            this._wasDisconnected = true;
            if (this._state === 'loading' || this._state === 'ready') {
              this._setState('disconnected', '');
            }
          } else if (state === 'open') {
            const hadGap = this._wasDisconnected;
            this._wasDisconnected = false;
            if (this._state === 'disconnected' && this._iframe && this._instance) {
              this._setState('ready', '');
            }
            if (hadGap && this._port && this._instance) {
              this._postToPort(this._port, { type: 'missedEvents' });
            }
          }
        }),
      );
      this._disposables.add(
        ctx.events.on('gatewayPlugins.viewEvent', (ev) => {
          if (this._disposed || !this._port || !this._instance) return;
          if (ev.instance !== this._instance) return;
          this._postToPort(this._port, {
            type: 'event',
            event: ev.event,
            ...(ev.data !== undefined ? { data: ev.data } : {}),
          });
        }),
      );
    }

    const store = this._opts.store;
    if (store) {
      this._disposables.add(
        store.onDidChange(() => {
          if (this._disposed) return;
          const plugin = store.plugins().find((p) => p.id === this._opts.plugin);
          if (!plugin) return;
          if (this._instance && plugin.state !== 'running') {
            this._teardownInstance(false);
            this._setState('plugin-stopped', plugin.reason ?? '');
            return;
          }
          if (
            !this._instance &&
            this._state === 'plugin-stopped' &&
            plugin.state === 'running' &&
            !this._autoReopened
          ) {
            this._autoReopened = true;
            void this._openInternal();
          }
        }),
      );
    }

    const onWindowMessage = (ev: MessageEvent): void => {
      if (this._disposed || !this._iframe || !this._instance) return;
      // Verify event.source strictly against the active iframe's contentWindow.
      if (ev.source !== this._iframe.contentWindow) return;
      if (!this._port && this._isHandshakeRequest(ev.data)) {
        this._attachBridge(this._iframe, this._instance);
      }
    };
    this._win.addEventListener('message', onWindowMessage);
    this._disposables.add(toDisposable(() => this._win.removeEventListener('message', onWindowMessage)));
    this._wireEnvironmentSync();
  }

  private _wireEnvironmentSync(): void {
    const pushTheme = (): void => {
      if (this._disposed || !this._port) return;
      const snap = collectThemeSnapshot(this._doc, this._win);
      if (this._lastSentTheme === snap.resolved) return;
      this._lastSentTheme = snap.resolved;
      this._postToPort(this._port, { type: 'theme', resolved: snap.resolved, tokens: snap.tokens });
    };
    this._disposables.add(toDisposable(onThemeChange(pushTheme)));
    if (typeof MutationObserver !== 'undefined' && this._doc.documentElement) {
      const observer = new MutationObserver(pushTheme);
      observer.observe(this._doc.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme'],
      });
      this._disposables.add(toDisposable(() => observer.disconnect()));
    }

    const onVisibility = (): void => this._syncVisibility();
    this._doc.addEventListener('visibilitychange', onVisibility);
    this._disposables.add(toDisposable(() => this._doc.removeEventListener('visibilitychange', onVisibility)));
  }

  private _effectiveVisible(): boolean {
    return this._hostVisible && this._doc.visibilityState !== 'hidden';
  }

  private _syncVisibility(): void {
    const visible = this._effectiveVisible();
    if (visible === this._lastSentVisible) return;
    this._lastSentVisible = visible;
    if (this._port) {
      this._postToPort(this._port, { type: 'visibility', visible });
    }
  }

  private _mountIframe(instance: string, url: string, title: string): void {
    this._clearIframe();
    const iframe = this._doc.createElement('iframe');
    iframe.className = 'fh-gwp-view-iframe';
    iframe.setAttribute('sandbox', 'allow-scripts allow-forms');
    iframe.setAttribute('referrerpolicy', 'no-referrer');
    iframe.title = title;
    iframe.dataset.gwpViewInstance = instance;
    this._loadCount = 0;

    iframe.addEventListener('load', () => {
      if (this._disposed || this._iframe !== iframe) return;
      this._loadCount += 1;
      if (this._loadCount === 1) {
        this._attachBridge(iframe, instance);
        if (this._state === 'loading') {
          this._setState('ready', '');
        }
        return;
      }
      // Second load event indicates navigation away from the isolated view document.
      this._teardownInstance(true);
      this._setState('navigated', '');
    });

    this._iframe = iframe;
    iframe.src = appendThemeQuery(url, resolveDocTheme(this._doc));
    if (this._usePortal) {
      const layer = getPluginViewPortalLayer(this._doc, this._win, this._opts.deps?.overlays);
      this._portalAttachment = layer.attach(this._frameSlot, iframe, {
        visible: this._shouldShowIframe(),
        mobileFullscreen: this._mobileFullscreen,
      });
    } else {
      this._frameSlot.appendChild(iframe);
    }
  }

  private _isHandshakeRequest(data: unknown): boolean {
    return Boolean(
      data &&
        typeof data === 'object' &&
        (data as Record<string, unknown>).type === 'bridge-init',
    );
  }

  private _attachBridge(iframe: HTMLIFrameElement, instance: string): void {
    if (this._disposed || this._iframe !== iframe || this._instance !== instance) return;
    if (this._port) return;
    const targetWindow = iframe.contentWindow;
    if (!targetWindow || typeof MessageChannel === 'undefined') return;

    const channel = new MessageChannel();
    const port = channel.port1;
    this._port = port;
    port.onmessage = (ev: MessageEvent) => {
      if (this._disposed || this._port !== port || this._instance !== instance) return;
      this._handlePortMessage(port, instance, ev.data);
    };

    const theme = collectThemeSnapshot(this._doc, this._win);
    const visible = this._effectiveVisible();
    this._lastSentTheme = theme.resolved;
    this._lastSentVisible = visible;
    const initMsg: PluginViewOutboundMessage = {
      type: 'init',
      plugin: this._opts.plugin,
      view: this._opts.view,
      instance,
      ...(this._opts.topic ? { topic: this._opts.topic } : {}),
      ...(this._opts.params ? { params: this._opts.params } : {}),
      locale: getLocale(),
      theme,
      visible,
    };
    try {
      targetWindow.postMessage(initMsg, '*', [channel.port2]);
    } catch {
      this._closeBridge('handshake_failed');
    }
  }

  private _closeBridge(reason = 'closed'): void {
    this._streams.closeAll();
    if (this._port) {
      const port = this._port;
      this._port = null;
      port.onmessage = null;
      try {
        port.postMessage({ type: 'dispose', reason } satisfies PluginViewOutboundMessage);
      } catch {
        // ignore postMessage errors on detached port
      }
      try {
        port.close();
      } catch {
        // ignore close errors on detached port
      }
    }
    this._lastSentTheme = null;
    if (this._inFlight.size > 0) {
      const controllers = [...this._inFlight.values()];
      this._inFlight.clear();
      for (const ac of controllers) {
        if (!ac.signal.aborted) ac.abort();
      }
    }
  }

  private _postToPort(port: MessagePort, msg: PluginViewOutboundMessage): void {
    if (this._disposed || this._port !== port) return;
    try {
      port.postMessage(msg);
    } catch {
      // port closed concurrently
    }
  }

  private _handlePortMessage(port: MessagePort, instance: string, raw: unknown): void {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      this._warnUnknownType('<non-object>');
      return;
    }
    const msg = raw as Record<string, unknown>;
    const type = typeof msg.type === 'string' ? msg.type : '<missing>';
    if (!VALID_INBOUND_MESSAGE_TYPES.has(type)) {
      this._warnUnknownType(type);
      return;
    }

    switch (type) {
      case 'ready':
        if (this._state === 'loading') this._setState('ready', '');
        return;
      case 'close':
        this._teardownInstance(true);
        this._onClose?.();
        return;
      case 'exitFullscreen':
        this._onExitFullscreen?.();
        return;
      case 'openSettings':
        void this._opts.ctx?.editors.open(GATEWAY_PLUGIN_EDITOR_KIND, { id: this._opts.plugin });
        return;
      case 'cancel':
        this._handleCancelMessage(msg);
        return;
      case 'call':
        void this._handleCallMessage(port, instance, msg);
        return;
      default:
        this._dispatchStreamMessage(type, port, instance, msg);
    }
  }

  private _dispatchStreamMessage(
    type: string,
    port: MessagePort,
    instance: string,
    msg: Record<string, unknown>,
  ): void {
    if (type === 'streamOpen') {
      void this._streams.handleOpen(port, instance, msg);
    } else if (type === 'streamSend') {
      this._streams.handleSend(port, instance, msg);
    } else if (type === 'streamClose') {
      this._streams.handleClose(msg);
    } else if (type === 'openTopic') {
      const rawTopicId = typeof msg.topicId === 'string' ? msg.topicId.trim() : '';
      const slashIdx = rawTopicId.lastIndexOf('/');
      const topicId = slashIdx >= 0 ? rawTopicId.slice(slashIdx + 1).trim() : rawTopicId;
      if (topicId) {
        this._onExitFullscreen?.();
        void this._opts.ctx?.topics.open(topicId);
      }
    }
  }

  private _warnUnknownType(type: string): void {
    if (this._warnedUnknownTypes.has(type)) return;
    this._warnedUnknownTypes.add(type);
    const text = `[gateway-plugins] Dropped unknown view bridge message type "${type}" for ${this._opts.plugin}/${this._opts.view}`;
    if (this._opts.onWarn) {
      this._opts.onWarn(text);
    } else {
      console.warn(text);
    }
  }

  private _handleCancelMessage(msg: Record<string, unknown>): void {
    if (!isCallId(msg.id)) return;
    const key = String(msg.id);
    const ac = this._inFlight.get(key);
    if (!ac) return;
    this._inFlight.delete(key);
    if (!ac.signal.aborted) ac.abort();
  }

  private async _handleCallMessage(
    port: MessagePort,
    instance: string,
    msg: Record<string, unknown>,
  ): Promise<void> {
    const id = msg.id;
    if (!isCallId(id)) return;
    const method = msg.method;
    if (typeof method !== 'string' || method.length === 0 || method.length > 128) {
      this._postCallError(port, id, 'invalid_request', 400, 'Invalid call method.');
      return;
    }
    const key = String(id);
    if (this._inFlight.has(key)) {
      this._postCallError(port, id, 'invalid_request', 400, 'Duplicate in-flight call id.');
      return;
    }
    if (this._inFlight.size >= MAX_VIEW_IN_FLIGHT_CALLS) {
      this._postCallError(
        port,
        id,
        'too_many_requests',
        429,
        `Too many in-flight view calls (max ${MAX_VIEW_IN_FLIGHT_CALLS}).`,
      );
      return;
    }

    const payload: Record<string, unknown> = { instance, method };
    if (msg.params !== undefined) payload.params = msg.params;
    if (typeof msg.timeoutMs === 'number' && Number.isFinite(msg.timeoutMs) && msg.timeoutMs > 0) {
      payload.timeoutMs = Math.min(30_000, Math.floor(msg.timeoutMs));
    }
    let encoded: string;
    try {
      encoded = JSON.stringify(payload);
    } catch {
      this._postCallError(port, id, 'invalid_request', 400, 'Call parameters are not JSON-serializable.');
      return;
    }
    if (utf8ByteLength(encoded) > MAX_VIEW_BRIDGE_PAYLOAD_BYTES) {
      this._postCallError(port, id, 'payload_too_large', 413, 'View call payload exceeds the 1 MiB limit.');
      return;
    }

    await this._dispatchViewCall(port, instance, id, key, encoded);
  }

  private async _dispatchViewCall(
    port: MessagePort,
    instance: string,
    id: string | number,
    key: string,
    encodedBody: string,
  ): Promise<void> {
    const ac = new AbortController();
    this._inFlight.set(key, ac);
    try {
      const res = await this._fetchFn('/api/gateway-plugins/views/call', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: encodedBody,
        signal: ac.signal,
      });
      const body = await parseCallResponse(res);
      if (!this._isCallStillActive(port, instance, ac)) return;
      this._deliverCallResponse(port, id, res.status, res.ok, body);
    } catch (err) {
      if (!this._isCallStillActive(port, instance, ac)) return;
      const message = err instanceof Error && err.message ? err.message : 'Network error';
      this._postCallError(port, id, 'network_error', 0, message);
    } finally {
      if (this._inFlight.get(key) === ac) {
        this._inFlight.delete(key);
      }
    }
  }

  private _isCallStillActive(port: MessagePort, instance: string, ac: AbortController): boolean {
    return !this._disposed && this._port === port && this._instance === instance && !ac.signal.aborted;
  }

  private _deliverCallResponse(
    port: MessagePort,
    id: string | number,
    status: number,
    ok: boolean,
    body: CallApiResponse | null,
  ): void {
    if (ok && body?.ok) {
      this._postToPort(port, {
        type: 'callResult',
        id,
        ok: true,
        ...(body.result !== undefined ? { result: body.result } : {}),
      });
      return;
    }
    const code = typeof body?.code === 'string' ? body.code : 'plugin_error';
    const message = typeof body?.error === 'string' && body.error ? body.error : `HTTP ${status}`;
    this._postCallError(port, id, code, status, message, body?.rpcCode, body?.data);
  }

  private _postCallError(
    port: MessagePort,
    id: string | number,
    code: string,
    status: number,
    message: string,
    rpcCode?: number,
    data?: unknown,
  ): void {
    this._postToPort(port, {
      type: 'callResult',
      id,
      ok: false,
      error: {
        code,
        status,
        message,
        ...(rpcCode !== undefined ? { rpcCode } : {}),
        ...(data !== undefined ? { data } : {}),
      },
    });
  }

  private _clearIframe(): void {
    if (this._portalAttachment) {
      this._portalAttachment.dispose();
      this._portalAttachment = null;
      this._iframe = null;
      return;
    }
    if (this._iframe) {
      this._iframe.remove();
      this._iframe = null;
    }
  }

  private _shouldShowIframe(): boolean {
    return this._hostVisible && this._state === 'ready';
  }

  private _syncPortalVisibility(): void {
    if (!this._portalAttachment) return;
    this._portalAttachment.setVisible(this._shouldShowIframe());
    if (this._shouldShowIframe()) {
      this._portalAttachment.sync();
    }
  }

  private _startHeartbeat(): void {
    this._stopHeartbeat();
    if (this._heartbeatMs <= 0) return;
    this._heartbeatTimer = setInterval(() => {
      void this._sendHeartbeat();
    }, this._heartbeatMs);
  }

  private _stopHeartbeat(): void {
    if (this._heartbeatTimer !== null) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
  }

  private async _sendHeartbeat(): Promise<void> {
    const instance = this._instance;
    if (this._disposed || !instance) return;
    try {
      const res = await this._fetchFn('/api/gateway-plugins/views/heartbeat', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instance }),
      });
      if (this._disposed || this._instance !== instance) return;
      if (res.status === 404) {
        this._teardownInstance(false);
        this._setState('plugin-stopped', '');
      }
    } catch {
      // Transient heartbeat failure; stream.state tracks connection health.
    }
  }

  private _teardownInstance(notifyServer: boolean): void {
    this._stopHeartbeat();
    this._closeBridge();
    this._clearIframe();
    const prev = this._instance;
    this._instance = null;
    if (notifyServer && prev) {
      void this._fetchFn('/api/gateway-plugins/views/close', {
        method: 'POST',
        credentials: 'same-origin',
        keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instance: prev }),
      }).catch(() => undefined);
    }
  }

  private _setState(next: PluginViewHostState, detail: string): void {
    this._state = next;
    this._detail = detail;
    this.element.dataset.gwpViewState = next;
    this._paintOverlay();
    this._syncPortalVisibility();
  }

  private _paintOverlay(): void {
    if (this._disposed) return;
    this._overlaySlot.hidden = this._state === 'ready';
    if (this._state === 'ready') {
      render(nothing, this._overlaySlot);
      return;
    }
    render(this._renderOverlayContent(), this._overlaySlot);
  }

  private _renderOverlayContent(): TemplateResult {
    if (this._state === 'loading') {
      return html`<div class="fh-gwp-view-state" data-gwp-view-overlay="loading">
        <div class="fh-gwp-muted">${tr('gwPlugins.viewLoading')}</div>
      </div>`;
    }

    const meta = this._stateMeta();
    const actionLabel = this._state === 'navigated' ? tr('gwPlugins.viewReopen') : tr('gwPlugins.viewRetry');
    return html`<div class="fh-gwp-view-state" data-gwp-view-overlay=${this._state}>
      ${renderNotice({
        tone: meta.tone,
        title: meta.title,
        message: html`<div class="fh-gwp-view-state-body">
          ${meta.body ? html`<div>${meta.body}</div>` : nothing}
          <div class="fh-gwp-view-state-actions">
            <button
              type="button"
              class="fh-btn fh-btn--primary"
              data-gwp-view-retry
              @click=${() => void this.open()}
            >${actionLabel}</button>
          </div>
        </div>`,
      })}
    </div>`;
  }

  private _stateMeta(): { tone: 'warn' | 'err'; title: string; body: string } {
    switch (this._state) {
      case 'plugin-stopped':
        return {
          tone: 'warn',
          title: tr('gwPlugins.viewPluginStoppedTitle'),
          body: this._detail || tr('gwPlugins.viewPluginStoppedBody'),
        };
      case 'disconnected':
        return {
          tone: 'warn',
          title: tr('gwPlugins.viewDisconnectedTitle'),
          body: this._detail || tr('gwPlugins.viewDisconnectedBody'),
        };
      case 'navigated':
        return {
          tone: 'err',
          title: tr('gwPlugins.viewNavigatedTitle'),
          body: tr('gwPlugins.viewNavigatedBody'),
        };
      case 'topic-missing':
        return {
          tone: 'warn',
          title: tr('gwPlugins.viewTopicMissingTitle'),
          body: tr('gwPlugins.viewTopicMissingBody'),
        };
      default:
        return {
          tone: 'err',
          title: tr('gwPlugins.viewRejectedTitle'),
          body: this._detail,
        };
    }
  }
}

async function parseOpenResponse(res: Response): Promise<OpenApiResponse | null> {
  try {
    const raw: unknown = await res.json();
    return raw && typeof raw === 'object' ? (raw as OpenApiResponse) : null;
  } catch {
    return null;
  }
}

async function parseCallResponse(res: Response): Promise<CallApiResponse | null> {
  try {
    const raw: unknown = await res.json();
    return raw && typeof raw === 'object' ? (raw as CallApiResponse) : null;
  } catch {
    return null;
  }
}

export class GatewayPluginViewEditor implements GatewayPluginPanelComponent {
  readonly element: HTMLElement;
  private readonly _ctx: PluginContext;
  private readonly _store: GatewayPluginsStore;
  private readonly _deps: GatewayPluginsPluginDeps;
  private readonly _mobileBar: HTMLElement;
  private readonly _bodySlot: HTMLElement;
  private readonly _disposables = new DisposableStore();
  private _panelCtx: GatewayPluginPanelInitContext | null = null;
  private _host: PluginViewHost | null = null;
  private _input: GatewayPluginViewEditorInput | null = null;
  private _title = '';
  private _visible = true;
  private _disposed = false;

  constructor(ctx: PluginContext, store: GatewayPluginsStore, deps: GatewayPluginsPluginDeps = {}) {
    this._ctx = ctx;
    this._store = store;
    this._deps = deps;
    const doc = deps.doc ?? document;
    this.element = doc.createElement('div');
    this.element.className = 'fh-gwp-view-editor';
    this._mobileBar = doc.createElement('div');
    this._mobileBar.className = 'fh-gwp-view-mobile-bar';
    this._mobileBar.hidden = true;
    this._bodySlot = doc.createElement('div');
    this._bodySlot.className = 'fh-gwp-view-editor-body';
    this.element.appendChild(this._mobileBar);
    this.element.appendChild(this._bodySlot);
  }

  init(params: unknown, initCtx: GatewayPluginPanelInitContext): void {
    this._panelCtx = initCtx;
    this._visible = initCtx.api.isVisible ?? true;
    this._disposables.add(
      initCtx.api.onDidVisibilityChange((visible) => {
        this._visible = visible;
        this._host?.setVisible(visible);
        this._syncChrome();
      }),
    );
    this._disposables.add(
      initCtx.api.onDidDimensionsChange(() => {
        this._host?.syncPortal();
        this._syncChrome();
      }),
    );
    const placement = this._placement();
    if (placement) {
      this._disposables.add(
        placement.onDidLayoutChange(() => {
          this._syncChrome();
          this._host?.syncPortal();
        }),
      );
    }
    this._disposables.add(toDisposable(onLocaleChange(() => this._syncChrome())));
    const parsed = parseGatewayPluginViewEditorInput(params);
    if (!parsed) return;
    this._mount(parsed);
  }

  update(params: unknown): void {
    const parsed = parseGatewayPluginViewEditorInput(params);
    if (!parsed) return;
    if (
      this._input &&
      this._input.plugin === parsed.plugin &&
      this._input.view === parsed.view &&
      this._input.topic === parsed.topic &&
      JSON.stringify(this._input.params ?? null) === JSON.stringify(parsed.params ?? null)
    ) {
      this._host?.syncPortal();
      return;
    }
    this._mount(parsed);
  }

  focus(): void {
    const retry = this.element.querySelector<HTMLElement>('[data-gwp-view-retry]');
    if (retry) {
      retry.focus();
      return;
    }
    this._host?.iframeElement()?.focus();
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    const panelId = this._panelCtx?.id;
    const placement = this._placement();
    if (panelId && placement?.isParking(panelId) && this._host) {
      this._host.detachToPark();
    } else if (this._host) {
      if (panelId && placement) placement.unregisterLiveHost(panelId, this._host);
      this._host.dispose();
    }
    this._host = null;
    this._disposables.dispose();
    render(nothing, this._mobileBar);
    this.element.remove();
  }

  private _placement(): PluginViewPlacementController | undefined {
    return this._deps.placement;
  }

  private _mount(input: GatewayPluginViewEditorInput): void {
    const panelId = this._panelCtx?.id;
    const placement = this._placement();
    if (this._host) {
      if (panelId && placement) placement.unregisterLiveHost(panelId, this._host);
      this._host.dispose();
    }
    this._host = null;
    this._input = input;
    this._title = input.title ?? input.view;
    this._panelCtx?.api.setTitle(this._title);

    const callbacks = {
      onTitleChange: (title: string) => {
        if (this._disposed) return;
        this._title = title;
        this._panelCtx?.api.setTitle(title);
        this._syncChrome();
      },
      onClose: () => {
        if (this._disposed) return;
        if (panelId && placement) {
          placement.closeView(panelId);
        } else {
          this._panelCtx?.api.close();
        }
      },
      onExitFullscreen: () => {
        if (this._disposed) return;
        placement?.exitFullscreen();
      },
    };

    const adopted = panelId ? placement?.adoptParkedHost(panelId) : null;
    if (adopted instanceof PluginViewHost) {
      this._host = adopted;
      adopted.updateCallbacks(callbacks);
      adopted.reattachTo(this._bodySlot);
      adopted.setVisible(this._visible);
      if (panelId && placement) placement.registerLiveHost(panelId, input, adopted);
      this._syncChrome();
      return;
    }

    const host = new PluginViewHost({
      plugin: input.plugin,
      view: input.view,
      title: input.title,
      topic: input.topic,
      params: input.params,
      ctx: this._ctx,
      store: this._store,
      deps: this._deps,
      usePortal: true,
      ...callbacks,
    });
    this._host = host;
    this._bodySlot.appendChild(host.element);
    host.setVisible(this._visible);
    if (panelId && placement) placement.registerLiveHost(panelId, input, host);
    this._syncChrome();
    void host.open();
  }

  private _syncChrome(): void {
    if (this._disposed || !this._panelCtx) return;
    const placement = this._placement();
    const panelId = this._panelCtx.id;
    const isMobile = placement?.isMobile() ?? false;
    const isSolo = placement?.isSolo() ?? false;
    const mobileFullscreen = isMobile && !isSolo && this._visible;

    this.element.classList.toggle('is-mobile-fullscreen', mobileFullscreen);
    this._host?.setMobileFullscreen(mobileFullscreen);
    this._mobileBar.hidden = !mobileFullscreen;

    if (mobileFullscreen) {
      render(this._renderMobileBar(panelId), this._mobileBar);
    } else {
      render(nothing, this._mobileBar);
    }

    if (isMobile || isSolo || !placement || !this._input) {
      this._panelCtx.api.setActions?.([]);
      return;
    }

    const maximized = placement.isFullscreen(panelId);
    const actions: Array<{
      readonly id: string;
      readonly title: string;
      readonly icon: string;
      readonly active?: boolean;
      readonly run: () => void;
    }> = [
      {
        id: 'gwp-view-fullscreen',
        title: maximized ? tr('gwPlugins.viewExitFullscreen') : tr('gwPlugins.viewFullscreen'),
        icon: icon('expand'),
        active: maximized,
        run: () => {
          placement.toggleFullscreen(panelId);
          this._syncChrome();
          this._host?.syncPortal();
        },
      },
      {
        id: 'gwp-view-new-tab',
        title: tr('gwPlugins.viewOpenNewTab'),
        icon: icon('popOut'),
        run: () => {
          if (this._input) placement.openInNewTab(this._input);
        },
      },
      {
        id: 'gwp-view-close',
        title: tr('gwPlugins.viewClose'),
        icon: icon('cross'),
        run: () => placement.closeView(panelId),
      },
    ];
    this._panelCtx.api.setActions?.(actions);
  }

  private _renderMobileBar(panelId: string): TemplateResult {
    const placement = this._placement();
    return html`
      <button
        type="button"
        class="fh-btn fh-btn--ghost fh-gwp-mobile-back"
        data-gwp-view-back
        aria-label=${tr('gwPlugins.viewBack')}
        @click=${() => placement?.closeView(panelId)}
      >
        <span class="fh-gwp-mobile-back-icon">${unsafeHTML(icon('chevronLeft'))}</span>
        <span>${tr('gwPlugins.viewBack')}</span>
      </button>
      <span class="fh-gwp-mobile-title">${this._title}</span>
      <div class="fh-gwp-mobile-actions">
        <button
          type="button"
          class="fh-btn fh-btn--ghost fh-btn--icon"
          data-gwp-view-new-tab
          title=${tr('gwPlugins.viewOpenNewTab')}
          aria-label=${tr('gwPlugins.viewOpenNewTab')}
          @click=${() => {
            if (this._input) placement?.openInNewTab(this._input);
          }}
        >${unsafeHTML(icon('popOut'))}</button>
        <button
          type="button"
          class="fh-btn fh-btn--ghost fh-btn--icon"
          data-gwp-view-close
          title=${tr('gwPlugins.viewClose')}
          aria-label=${tr('gwPlugins.viewClose')}
          @click=${() => placement?.closeView(panelId)}
        >${unsafeHTML(icon('cross'))}</button>
      </div>
    `;
  }
}

export function createGatewayPluginViewEditor(
  ctx: PluginContext,
  store: GatewayPluginsStore,
  deps: GatewayPluginsPluginDeps = {},
): GatewayPluginPanelComponent {
  return new GatewayPluginViewEditor(ctx, store, deps);
}
