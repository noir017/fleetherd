import { isLocalizedText, resolveLocalizedText, type LocalizedText } from '../../../../../core/localized-text.js';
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
import type {
  ViewCleanup,
  ViewHostBridge,
  ViewHostEvent,
  ViewHostFailure,
  ViewHostStream,
  ViewOpenViewOptions,
  ViewTheme,
} from './view-bridge.js';
import {
  parsePluginViewPlacementMode,
  type LivePluginViewHostHandle,
  type PluginViewPlacementController,
} from './view-placement.js';
import type { PluginViewRuntime } from './view-runtime.js';
import { downloadViewFile, openViewStream } from './view-streams.js';
import { collectThemeSnapshot } from './view-theme.js';

export type PluginViewHostState = 'loading' | 'ready' | 'plugin-stopped' | 'rejected' | 'disconnected' | 'topic-missing';

export const DEFAULT_PLUGIN_VIEW_HEARTBEAT_MS = 60_000;
export const MAX_VIEW_IN_FLIGHT_CALLS = 32;
export const MAX_VIEW_BRIDGE_PAYLOAD_BYTES = (1 << 20) - 4096;

const HINT_PREFIX = 'fh-gwp-view-assets:';

export interface PluginViewHostOptions {
  readonly plugin: string;
  readonly view: string;
  readonly title?: LocalizedText;
  readonly topic?: string;
  readonly params?: Record<string, unknown>;
  readonly runtime: PluginViewRuntime;
  readonly ctx?: PluginContext;
  readonly store?: GatewayPluginsStore;
  readonly deps?: GatewayPluginsPluginDeps;
  readonly onTitleChange?: (title: string) => void;
  readonly onClose?: () => void;
  readonly onOpenView?: (view: string, options: ViewOpenViewOptions) => void;
}

interface OpenApiResponse {
  readonly ok?: boolean;
  readonly instance?: string;
  readonly title?: LocalizedText;
  readonly assets?: { readonly html?: string; readonly js?: string; readonly css?: string };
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

interface ViewAssetsHint {
  readonly js?: string;
  readonly css?: string;
}

function classifyOpenFailure(status: number, body: OpenApiResponse | null): { state: PluginViewHostState; detail: string } {
  const detail = typeof body?.error === 'string' && body.error ? body.error : `HTTP ${status}`;
  if (body?.code === 'unknown_topic') return { state: 'topic-missing', detail };
  if (status === 503 || body?.code === 'plugin_not_running') return { state: 'plugin-stopped', detail };
  return { state: 'rejected', detail };
}

function callFailure(status: number, body: CallApiResponse | null): ViewHostFailure {
  return {
    code: typeof body?.code === 'string' ? body.code : 'plugin_error',
    status,
    message: typeof body?.error === 'string' && body.error ? body.error : `HTTP ${status}`,
    ...(body?.rpcCode !== undefined ? { rpcCode: body.rpcCode } : {}),
    ...(body?.data !== undefined ? { data: body.data } : {}),
  };
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

async function readJson<T>(res: Response): Promise<T | null> {
  try {
    const raw: unknown = await res.json();
    return raw && typeof raw === 'object' ? (raw as T) : null;
  } catch {
    return null;
  }
}

/** Where a view scrolled to, kept while it is off screen: a box that is not drawn forgets its scroll. */
function captureScroll(root: HTMLElement): Array<readonly [Element, number, number]> {
  const out: Array<readonly [Element, number, number]> = [];
  const visit = (el: Element): void => {
    if (el.scrollTop > 0 || el.scrollLeft > 0) out.push([el, el.scrollTop, el.scrollLeft]);
  };
  visit(root);
  for (const el of root.querySelectorAll('*')) visit(el);
  return out;
}

/**
 * One open gateway plugin view, run on this page: the gateway opens an instance, the page imports the
 * plugin's module (once per address, kept by the browser for good) and mounts it into `root` with a
 * bridge for its calls, events and the page's theme, language and visibility. Hidden or parked, the
 * view stays mounted and keeps its state; only `dispose` ends it.
 */
export class PluginViewHost implements Disposable, LivePluginViewHostHandle {
  readonly element: HTMLElement;
  private readonly _root: HTMLElement;
  private readonly _overlaySlot: HTMLElement;
  private readonly _doc: Document;
  private readonly _win: Window;
  private readonly _fetchFn: typeof fetch;
  private readonly _heartbeatMs: number;
  private readonly _opts: PluginViewHostOptions;
  private readonly _disposables = new DisposableStore();
  private readonly _listeners = new Set<(ev: ViewHostEvent) => void>();
  private readonly _inFlight = new Set<AbortController>();
  private readonly _streams = new Set<ViewHostStream>();
  private _params: Record<string, unknown> | undefined;
  private _instance: string | null = null;
  private _cleanup: ViewCleanup | null = null;
  private _state: PluginViewHostState = 'loading';
  private _detail = '';
  private _openSeq = 0;
  private _wasDisconnected = false;
  private _autoReopened = false;
  private _heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private _disposed = false;
  private _hostVisible = true;
  private _lastVisible = true;
  private _theme: ViewTheme | null = null;
  private _scroll: Array<readonly [Element, number, number]> = [];
  private _manifestTitle: LocalizedText | undefined;
  private _pluginTitleOverride: string | undefined;

  constructor(opts: PluginViewHostOptions) {
    this._opts = opts;
    this._params = opts.params;
    this._manifestTitle = opts.title;
    this._doc = opts.deps?.doc ?? document;
    this._win = opts.deps?.win ?? window;
    this._fetchFn = opts.deps?.fetchFn ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
    this._heartbeatMs = opts.deps?.heartbeatMs ?? DEFAULT_PLUGIN_VIEW_HEARTBEAT_MS;

    this.element = this._doc.createElement('div');
    this.element.className = 'fh-gwp-view-host';
    this.element.dataset.gwpViewPlugin = opts.plugin;
    this.element.dataset.gwpViewId = opts.view;
    this._root = this._doc.createElement('div');
    this._root.className = 'fh-gwp-view-root';
    this._overlaySlot = this._doc.createElement('div');
    this._overlaySlot.className = 'fh-gwp-view-overlay-slot';
    this.element.append(this._root, this._overlaySlot);

    this._wireEvents();
    this._paintOverlay();
  }

  state(): PluginViewHostState {
    return this._state;
  }

  instanceId(): string | null {
    return this._instance;
  }

  root(): HTMLElement {
    return this._root;
  }

  params(): Record<string, unknown> | undefined {
    return this._params;
  }

  setVisible(visible: boolean): void {
    if (this._disposed || this._hostVisible === visible) return;
    if (!visible) this._scroll = captureScroll(this._root);
    this._hostVisible = visible;
    if (visible) this._restoreScroll();
    this._syncVisibility();
  }

  /** New params for the same panel: the view is told rather than opened again. */
  setParams(params: Record<string, unknown> | undefined): void {
    if (this._disposed) return;
    this._params = params;
    this._emit({ type: 'params', params: params ?? {} });
  }

  detachToPark(): void {
    if (this._disposed) return;
    if (this.element.isConnected) this._scroll = captureScroll(this._root);
    this.setVisible(false);
    this.element.remove();
  }

  reattachTo(container: HTMLElement): void {
    if (this._disposed) return;
    container.appendChild(this.element);
    this._restoreScroll();
  }

  updateCallbacks(cbs: Pick<PluginViewHostOptions, 'onTitleChange' | 'onClose' | 'onOpenView'>): void {
    const opts = this._opts as { -readonly [K in keyof PluginViewHostOptions]: PluginViewHostOptions[K] };
    opts.onTitleChange = cbs.onTitleChange;
    opts.onClose = cbs.onClose;
    opts.onOpenView = cbs.onOpenView;
  }

  async open(): Promise<void> {
    this._autoReopened = false;
    await this._openInternal();
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this._openSeq += 1;
    this._teardownInstance(true, 'disposed');
    this._disposables.dispose();
    render(nothing, this._overlaySlot);
    this.element.remove();
  }

  private _hintKey(): string {
    return `${HINT_PREFIX}${this._opts.plugin}/${this._opts.view}`;
  }

  /** Start loading the code the last open used while the gateway opens this one: from the browser's cache. */
  private _prefetch(): void {
    let hint: ViewAssetsHint | null = null;
    try {
      const raw = this._win.localStorage?.getItem(this._hintKey());
      hint = raw ? (JSON.parse(raw) as ViewAssetsHint) : null;
    } catch {
      hint = null;
    }
    if (hint?.css) void this._opts.runtime.style(this._opts.plugin, hint.css);
    if (hint?.js) this._opts.runtime.module(hint.js).catch(() => undefined);
  }

  private _remember(assets: ViewAssetsHint): void {
    try {
      this._win.localStorage?.setItem(this._hintKey(), JSON.stringify({ js: assets.js, css: assets.css }));
    } catch {
      // A browser without storage only loses the head start.
    }
  }

  private async _openInternal(): Promise<void> {
    if (this._disposed) return;
    const seq = ++this._openSeq;
    this._teardownInstance(true, 'reopened');
    this._setState('loading', '');
    this._prefetch();

    const opened = await this._requestOpen();
    if (this._disposed || seq !== this._openSeq) return;
    if (!opened.ok) {
      this._setState(opened.state, opened.detail);
      return;
    }
    this._instance = opened.instance;
    this._startHeartbeat();
    if (opened.title) {
      this._manifestTitle = opened.title;
      if (!this._pluginTitleOverride) {
        this._opts.onTitleChange?.(resolveLocalizedText(opened.title, getLocale()));
      }
    }
    const { assets } = opened;
    this._remember(assets);
    try {
      const [def] = await Promise.all([
        assets.js ? this._opts.runtime.module(assets.js) : Promise.resolve(null),
        assets.css ? this._opts.runtime.style(this._opts.plugin, assets.css) : Promise.resolve(),
      ]);
      if (this._disposed || seq !== this._openSeq) return;
      this._mount(seq, opened.instance, assets.html ?? '', def);
    } catch (err) {
      if (this._disposed || seq !== this._openSeq) return;
      this._teardownInstance(true, 'load_failed');
      this._setState('rejected', err instanceof Error ? err.message : String(err));
    }
  }

  private _mount(seq: number, instance: string, markup: string, def: Awaited<ReturnType<PluginViewRuntime['module']>> | null): void {
    // The plugin's own markup: plugins are trusted code on this page, as their script is.
    this._root.innerHTML = markup;
    this._root.dataset.gwpViewInstance = instance;
    this._setState('ready', '');
    if (!def) return;
    let result: ReturnType<typeof def.mount>;
    try {
      result = def.mount(this._bridge(instance), this._root);
    } catch (err) {
      this._failMount(err);
      return;
    }
    const keep = (cleanup: void | ViewCleanup): void => {
      if (typeof cleanup !== 'function') return;
      if (this._disposed || seq !== this._openSeq || this._instance !== instance) cleanup();
      else this._cleanup = cleanup;
    };
    if (result && typeof (result as Promise<unknown>).then === 'function') {
      (result as Promise<void | ViewCleanup>).then(keep, (err: unknown) => {
        if (!this._disposed && seq === this._openSeq) this._failMount(err);
      });
    } else {
      keep(result as void | ViewCleanup);
    }
  }

  private _failMount(err: unknown): void {
    this._teardownInstance(true, 'mount_failed');
    this._setState('rejected', err instanceof Error ? err.message : String(err));
  }

  private async _requestOpen(): Promise<
    | { readonly ok: true; readonly instance: string; readonly title?: LocalizedText; readonly assets: NonNullable<OpenApiResponse['assets']> }
    | { readonly ok: false; readonly state: PluginViewHostState; readonly detail: string }
  > {
    const payload: Record<string, unknown> = { plugin: this._opts.plugin, view: this._opts.view };
    if (this._opts.topic) payload.topic = this._opts.topic;
    if (this._params) payload.params = this._params;
    let res: Response;
    try {
      res = await this._fetchFn('/api/gateway-plugins/views/open', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      return { ok: false, state: 'disconnected', detail: err instanceof Error && err.message ? err.message : '' };
    }
    const body = await readJson<OpenApiResponse>(res);
    if (!res.ok || !body?.ok || typeof body.instance !== 'string' || !body.assets) {
      const f = classifyOpenFailure(res.status, body);
      return { ok: false, state: f.state, detail: f.detail };
    }
    const title =
      typeof body.title === 'string' && body.title
        ? body.title
        : isLocalizedText(body.title)
          ? body.title
          : undefined;
    return { ok: true, instance: body.instance, assets: body.assets, ...(title ? { title } : {}) };
  }

  private _bridge(instance: string): ViewHostBridge {
    const live = (): boolean => !this._disposed && this._instance === instance;
    const streamDeps = { fetchFn: this._fetchFn, doc: this._doc, win: this._win };
    return {
      version: 1,
      context: {
        plugin: this._opts.plugin,
        view: this._opts.view,
        instance,
        ...(this._opts.topic ? { topic: this._opts.topic } : {}),
        ...(this._params ? { params: this._params } : {}),
        locale: getLocale(),
      },
      theme: () => this._currentTheme(),
      locale: () => getLocale(),
      visible: () => this._effectiveVisible(),
      call: (method, params, options) => this._call(instance, method, params, options),
      openStream: async (purpose, options) => {
        if (!live()) throw { code: 'closed', message: 'The view is closed.' } satisfies ViewHostFailure;
        const stream = await openViewStream(streamDeps, instance, purpose, options);
        if (!live()) {
          stream.close('view_closed');
          throw { code: 'closed', message: 'The view is closed.' } satisfies ViewHostFailure;
        }
        this._streams.add(stream);
        stream.onClose(() => this._streams.delete(stream));
        return stream;
      },
      downloadFile: (purpose, options) => downloadViewFile(streamDeps, instance, purpose, options),
      openTopic: (raw) => {
        const sep = Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('#'));
        const topicId = (sep >= 0 ? raw.slice(sep + 1) : raw).trim();
        if (live() && topicId) void this._opts.ctx?.topics.open(topicId);
      },
      openSettings: () => {
        if (live()) void this._opts.ctx?.editors.open(GATEWAY_PLUGIN_EDITOR_KIND, { id: this._opts.plugin });
      },
      openView: (view, options) => {
        if (live()) this._opts.onOpenView?.(view, options);
      },
      setTitle: (title) => {
        if (live() && title) {
          this._pluginTitleOverride = title;
          this._opts.onTitleChange?.(title);
        }
      },
      close: () => {
        if (live()) this._opts.onClose?.();
      },
      listen: (listener) => {
        this._listeners.add(listener);
        return () => {
          this._listeners.delete(listener);
        };
      },
    };
  }

  /** The request body of a call, or the failure it ends with before anything is sent. */
  private _encodeCall(instance: string, method: string, params: unknown, timeoutMs: number | undefined): string {
    if (this._disposed || this._instance !== instance) throw { code: 'closed', message: 'The view is closed.' } satisfies ViewHostFailure;
    if (typeof method !== 'string' || method.length === 0 || method.length > 128) {
      throw { code: 'invalid_request', status: 400, message: 'Invalid call method.' } satisfies ViewHostFailure;
    }
    if (this._inFlight.size >= MAX_VIEW_IN_FLIGHT_CALLS) {
      throw {
        code: 'too_many_requests',
        status: 429,
        message: `Too many in-flight view calls (max ${MAX_VIEW_IN_FLIGHT_CALLS}).`,
      } satisfies ViewHostFailure;
    }
    const payload: Record<string, unknown> = { instance, method };
    if (params !== undefined) payload.params = params;
    if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) payload.timeoutMs = Math.min(30_000, Math.floor(timeoutMs));
    let encoded: string;
    try {
      encoded = JSON.stringify(payload);
    } catch {
      throw { code: 'invalid_request', status: 400, message: 'Call parameters are not JSON-serializable.' } satisfies ViewHostFailure;
    }
    if (utf8ByteLength(encoded) > MAX_VIEW_BRIDGE_PAYLOAD_BYTES) {
      throw { code: 'payload_too_large', status: 413, message: 'View call payload exceeds the 1 MiB limit.' } satisfies ViewHostFailure;
    }
    return encoded;
  }

  private async _call(
    instance: string,
    method: string,
    params: unknown,
    options: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<unknown> {
    const encoded = this._encodeCall(instance, method, params, options.timeoutMs);
    const ac = new AbortController();
    const onAbort = (): void => ac.abort();
    if (options.signal?.aborted) ac.abort();
    options.signal?.addEventListener('abort', onAbort, { once: true });
    this._inFlight.add(ac);
    try {
      let res: Response;
      try {
        res = await this._fetchFn('/api/gateway-plugins/views/call', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: encoded,
          signal: ac.signal,
        });
      } catch (err) {
        throw {
          code: ac.signal.aborted ? 'aborted' : 'network_error',
          status: 0,
          message: err instanceof Error && err.message ? err.message : 'Network error',
        } satisfies ViewHostFailure;
      }
      const body = await readJson<CallApiResponse>(res);
      if (res.ok && body?.ok) return body.result;
      throw callFailure(res.status, body);
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
      this._inFlight.delete(ac);
    }
  }

  private _emit(ev: ViewHostEvent): void {
    for (const listener of [...this._listeners]) {
      try {
        listener(ev);
      } catch (err) {
        console.warn(`[gateway-plugins] ${this._opts.plugin}/${this._opts.view} view listener failed`, err);
      }
    }
  }

  private _currentTheme(): ViewTheme {
    this._theme ??= collectThemeSnapshot(this._doc, this._win);
    return this._theme;
  }

  private _wireEvents(): void {
    const ctx = this._opts.ctx;
    if (ctx) {
      this._disposables.add(
        ctx.events.on('stream.state', ({ state }) => {
          if (this._disposed) return;
          if (state === 'closed' || state === 'reconnecting') {
            this._wasDisconnected = true;
            if (this._state === 'loading' && !this._instance) this._setState('disconnected', '');
          } else if (state === 'open') {
            const hadGap = this._wasDisconnected;
            this._wasDisconnected = false;
            if (hadGap && this._instance) this._emit({ type: 'missedEvents' });
            if (this._state === 'disconnected') void this._openInternal();
          }
        }),
      );
      this._disposables.add(
        ctx.events.on('gatewayPlugins.viewEvent', (ev) => {
          if (this._disposed || !this._instance || ev.instance !== this._instance) return;
          this._emit({ type: 'event', event: ev.event, ...(ev.data !== undefined ? { data: ev.data } : {}) });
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
            this._teardownInstance(false, 'plugin_stopped');
            this._setState('plugin-stopped', plugin.reason ?? '');
            return;
          }
          if (!this._instance && this._state === 'plugin-stopped' && plugin.state === 'running' && !this._autoReopened) {
            this._autoReopened = true;
            void this._openInternal();
          }
        }),
      );
    }
    const pushTheme = (): void => {
      if (this._disposed) return;
      const next = collectThemeSnapshot(this._doc, this._win);
      if (this._theme?.resolved === next.resolved) return;
      this._theme = next;
      this._emit({ type: 'theme', theme: next });
    };
    this._disposables.add(toDisposable(onThemeChange(pushTheme)));
    if (typeof MutationObserver !== 'undefined' && this._doc.documentElement) {
      const observer = new MutationObserver(pushTheme);
      observer.observe(this._doc.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
      this._disposables.add(toDisposable(() => observer.disconnect()));
    }
    this._disposables.add(
      toDisposable(
        onLocaleChange((locale) => {
          this._paintOverlay();
          if (!this._pluginTitleOverride && this._manifestTitle !== undefined) {
            this._opts.onTitleChange?.(resolveLocalizedText(this._manifestTitle, locale));
          }
          this._emit({ type: 'locale', locale });
        }),
      ),
    );
    const onVisibility = (): void => this._syncVisibility();
    this._doc.addEventListener('visibilitychange', onVisibility);
    this._disposables.add(toDisposable(() => this._doc.removeEventListener('visibilitychange', onVisibility)));
  }

  private _effectiveVisible(): boolean {
    return this._hostVisible && this._doc.visibilityState !== 'hidden';
  }

  private _syncVisibility(): void {
    const visible = this._effectiveVisible();
    if (visible === this._lastVisible) return;
    this._lastVisible = visible;
    this._emit({ type: 'visibility', visible });
  }

  private _restoreScroll(): void {
    const saved = this._scroll;
    if (saved.length === 0) return;
    const apply = (): void => {
      for (const [el, top, left] of saved) {
        if (!this._root.contains(el)) continue;
        el.scrollTop = top;
        el.scrollLeft = left;
      }
    };
    apply();
    if (typeof this._win.requestAnimationFrame === 'function') this._win.requestAnimationFrame(apply);
  }

  private _startHeartbeat(): void {
    this._stopHeartbeat();
    if (this._heartbeatMs <= 0) return;
    this._heartbeatTimer = setInterval(() => void this._sendHeartbeat(), this._heartbeatMs);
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
        // The gateway lost the instance (restart, expiry): open a new one in place.
        this._teardownInstance(false, 'expired');
        void this._openInternal();
      }
    } catch {
      // Transient; stream.state tracks the connection.
    }
  }

  private _teardownInstance(notifyServer: boolean, reason: string): void {
    this._stopHeartbeat();
    for (const ac of this._inFlight) ac.abort();
    this._inFlight.clear();
    for (const stream of [...this._streams]) stream.close('view_closed');
    this._streams.clear();
    if (this._instance) this._emit({ type: 'dispose', reason });
    this._listeners.clear();
    const cleanup = this._cleanup;
    this._cleanup = null;
    if (cleanup) {
      try {
        cleanup();
      } catch (err) {
        console.warn(`[gateway-plugins] ${this._opts.plugin}/${this._opts.view} view cleanup failed`, err);
      }
    }
    this._root.replaceChildren();
    delete this._root.dataset.gwpViewInstance;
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
    return html`<div class="fh-gwp-view-state" data-gwp-view-overlay=${this._state}>
      ${renderNotice({
        tone: meta.tone,
        title: meta.title,
        message: html`<div class="fh-gwp-view-state-body">
          ${meta.body ? html`<div>${meta.body}</div>` : nothing}
          <div class="fh-gwp-view-state-actions">
            <button type="button" class="fh-btn fh-btn--primary" data-gwp-view-retry @click=${() => void this.open()}>
              ${tr('gwPlugins.viewRetry')}
            </button>
          </div>
        </div>`,
      })}
    </div>`;
  }

  private _stateMeta(): { tone: 'warn' | 'err'; title: string; body: string } {
    switch (this._state) {
      case 'plugin-stopped':
        return { tone: 'warn', title: tr('gwPlugins.viewPluginStoppedTitle'), body: this._detail || tr('gwPlugins.viewPluginStoppedBody') };
      case 'disconnected':
        return { tone: 'warn', title: tr('gwPlugins.viewDisconnectedTitle'), body: this._detail || tr('gwPlugins.viewDisconnectedBody') };
      case 'topic-missing':
        return { tone: 'warn', title: tr('gwPlugins.viewTopicMissingTitle'), body: tr('gwPlugins.viewTopicMissingBody') };
      case 'loading':
      case 'ready':
      case 'rejected':
        return { tone: 'err', title: tr('gwPlugins.viewRejectedTitle'), body: this._detail };
      default: {
        const _exhaustive: never = this._state;
        return _exhaustive;
      }
    }
  }
}

function sameParams(a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/** A plugin view as an editor tab. Closing it parks the view (`PluginViewPlacementController.release`), so it comes back as it was. */
export class GatewayPluginViewEditor implements GatewayPluginPanelComponent {
  readonly element: HTMLElement;
  private readonly _disposables = new DisposableStore();
  private _panelCtx: GatewayPluginPanelInitContext | null = null;
  private _host: PluginViewHost | null = null;
  private _input: GatewayPluginViewEditorInput | null = null;
  private _visible = true;
  private _disposed = false;

  constructor(
    private readonly _ctx: PluginContext,
    private readonly _store: GatewayPluginsStore,
    private readonly _runtime: PluginViewRuntime,
    private readonly _deps: GatewayPluginsPluginDeps = {},
  ) {
    this.element = (_deps.doc ?? document).createElement('div');
    this.element.className = 'fh-gwp-view-editor';
  }

  init(params: unknown, initCtx: GatewayPluginPanelInitContext): void {
    this._panelCtx = initCtx;
    this._visible = initCtx.api.isVisible ?? true;
    this._disposables.add(
      initCtx.api.onDidVisibilityChange((visible) => {
        this._visible = visible;
        this._host?.setVisible(visible);
        this._syncActions();
      }),
    );
    const placement = this._placement();
    if (placement) this._disposables.add(placement.onDidLayoutChange(() => this._syncActions()));
    this._disposables.add(toDisposable(onLocaleChange(() => this._syncActions())));
    const parsed = parseGatewayPluginViewEditorInput(params);
    if (parsed) this._mount(parsed);
  }

  update(params: unknown): void {
    const parsed = parseGatewayPluginViewEditorInput(params);
    if (!parsed) return;
    const cur = this._input;
    if (cur && this._host && cur.plugin === parsed.plugin && cur.view === parsed.view && cur.topic === parsed.topic) {
      this._input = parsed;
      if (!sameParams(this._host.params(), parsed.params)) this._host.setParams(parsed.params);
      return;
    }
    this._mount(parsed);
  }

  focus(): void {
    const retry = this.element.querySelector<HTMLElement>('[data-gwp-view-retry]');
    if (retry) return retry.focus();
    const root = this._host?.root();
    const first = root?.querySelector<HTMLElement>('[autofocus], input, textarea, select, button, [tabindex]');
    first?.focus({ preventScroll: true });
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    const panelId = this._panelCtx?.id;
    const placement = this._placement();
    if (this._host) {
      if (panelId && placement && this._input) placement.release(panelId, this._input, this._host);
      else this._host.dispose();
    }
    this._host = null;
    this._disposables.dispose();
    this.element.remove();
  }

  private _placement(): PluginViewPlacementController | undefined {
    return this._deps.placement;
  }

  private _callbacks(): Pick<PluginViewHostOptions, 'onTitleChange' | 'onClose' | 'onOpenView'> {
    const panelId = this._panelCtx?.id;
    return {
      onTitleChange: (title) => {
        if (!this._disposed) this._panelCtx?.api.setTitle(title);
      },
      onClose: () => {
        if (this._disposed) return;
        const placement = this._placement();
        if (panelId && placement) placement.closeView(panelId);
        else this._panelCtx?.api.close();
      },
      onOpenView: (view, options) => {
        if (this._disposed || !this._input) return;
        const mode = parsePluginViewPlacementMode(options.mode);
        void this._placement()?.openView({
          plugin: this._input.plugin,
          view,
          ...(options.title ? { title: options.title } : {}),
          ...(options.params ? { params: { ...options.params } } : {}),
          ...(options.key ? { key: options.key } : {}),
          ...(mode ? { mode } : {}),
        });
      },
    };
  }

  private _mount(input: GatewayPluginViewEditorInput): void {
    const panelId = this._panelCtx?.id;
    const placement = this._placement();
    this._host?.dispose();
    this._host = null;
    this._input = input;
    this._panelCtx?.api.setTitle(input.title ? resolveLocalizedText(input.title, getLocale()) : input.view);

    const adopted = panelId ? placement?.adoptParkedHost(panelId) : null;
    if (adopted instanceof PluginViewHost) {
      this._host = adopted;
      adopted.updateCallbacks(this._callbacks());
      adopted.reattachTo(this.element);
      adopted.setVisible(this._visible);
      if (!sameParams(adopted.params(), input.params)) adopted.setParams(input.params);
      if (panelId && placement) placement.registerLiveHost(panelId, input, adopted);
      this._syncActions();
      return;
    }

    const host = new PluginViewHost({
      plugin: input.plugin,
      view: input.view,
      ...(input.title ? { title: input.title } : {}),
      ...(input.topic ? { topic: input.topic } : {}),
      ...(input.params ? { params: input.params } : {}),
      runtime: this._runtime,
      ctx: this._ctx,
      store: this._store,
      deps: this._deps,
      ...this._callbacks(),
    });
    this._host = host;
    this.element.appendChild(host.element);
    host.setVisible(this._visible);
    if (panelId && placement) placement.registerLiveHost(panelId, input, host);
    this._syncActions();
    void host.open();
  }

  private _syncActions(): void {
    if (this._disposed || !this._panelCtx) return;
    const placement = this._placement();
    const panelId = this._panelCtx.id;
    if (!placement || placement.isMobile() || placement.isSolo() || !this._input) {
      this._panelCtx.api.setActions?.([]);
      return;
    }
    const maximized = placement.isFullscreen(panelId);
    this._panelCtx.api.setActions?.([
      {
        id: 'gwp-view-fullscreen',
        title: maximized ? tr('gwPlugins.viewExitFullscreen') : tr('gwPlugins.viewFullscreen'),
        icon: icon('expand'),
        active: maximized,
        run: () => {
          placement.toggleFullscreen(panelId);
          this._syncActions();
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
    ]);
  }
}

/** A plugin's `side` view in the right side bar: mounted once and kept while the bar is closed or shows another view. */
export class GatewayPluginSideView implements GatewayPluginPanelComponent {
  readonly element: HTMLElement;
  private readonly _host: PluginViewHost;
  private readonly _disposables = new DisposableStore();
  private _opened = false;

  constructor(
    input: GatewayPluginViewEditorInput,
    ctx: PluginContext,
    store: GatewayPluginsStore,
    runtime: PluginViewRuntime,
    deps: GatewayPluginsPluginDeps = {},
  ) {
    this.element = (deps.doc ?? document).createElement('div');
    this.element.className = 'fh-gwp-side-view';
    this._host = new PluginViewHost({
      plugin: input.plugin,
      view: input.view,
      ...(input.title ? { title: input.title } : {}),
      ...(input.params ? { params: input.params } : {}),
      runtime,
      ctx,
      store,
      deps,
      onOpenView: (view, options) => {
        const mode = parsePluginViewPlacementMode(options.mode);
        void deps.placement?.openView({
          plugin: input.plugin,
          view,
          ...(options.title ? { title: options.title } : {}),
          ...(options.params ? { params: { ...options.params } } : {}),
          ...(options.key ? { key: options.key } : {}),
          ...(mode ? { mode } : {}),
          fromSide: input.view,
        });
      },
      onClose: () => deps.closeSide?.(),
    });
    this.element.appendChild(this._host.element);
  }

  host(): PluginViewHost {
    return this._host;
  }

  init(_params: unknown, initCtx: GatewayPluginPanelInitContext): void {
    const visible = initCtx.api.isVisible ?? true;
    this._host.setVisible(visible);
    this._disposables.add(initCtx.api.onDidVisibilityChange((v) => this._show(v)));
    if (visible) this._show(true);
  }

  private _show(visible: boolean): void {
    this._host.setVisible(visible);
    if (visible && !this._opened) {
      this._opened = true;
      void this._host.open();
    }
  }

  focus(): void {
    this._host.root().querySelector<HTMLElement>('input, button, [tabindex]')?.focus({ preventScroll: true });
  }

  dispose(): void {
    this._disposables.dispose();
    this._host.dispose();
    this.element.remove();
  }
}

export function createGatewayPluginViewEditor(
  ctx: PluginContext,
  store: GatewayPluginsStore,
  runtime: PluginViewRuntime,
  deps: GatewayPluginsPluginDeps = {},
): GatewayPluginPanelComponent {
  return new GatewayPluginViewEditor(ctx, store, runtime, deps);
}
