import { html, nothing, render, type TemplateResult } from '../../base/html.js';
import { type Disposable, DisposableStore, toDisposable } from '../../base/lifecycle.js';
import { renderNotice } from '../../components/index.js';
import { onLocaleChange, t as tr } from '../../i18n/index.js';
import type { PluginContext } from '../../plugins/api.js';
import type { GatewayPluginsStore } from './store.js';
import {
  parseGatewayPluginViewEditorInput,
  type GatewayPluginPanelComponent,
  type GatewayPluginPanelInitContext,
  type GatewayPluginViewEditorInput,
  type GatewayPluginsPluginDeps,
} from './types.js';

export type PluginViewHostState =
  | 'loading'
  | 'ready'
  | 'plugin-stopped'
  | 'rejected'
  | 'disconnected'
  | 'navigated';

export const DEFAULT_PLUGIN_VIEW_HEARTBEAT_MS = 60_000;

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
}

interface OpenApiResponse {
  readonly ok?: boolean;
  readonly instance?: string;
  readonly url?: string;
  readonly title?: string;
  readonly code?: string;
  readonly error?: string;
}

function classifyOpenFailure(status: number, body: OpenApiResponse | null): {
  state: PluginViewHostState;
  detail: string;
} {
  const detail = typeof body?.error === 'string' && body.error ? body.error : `HTTP ${status}`;
  if (status === 503 || body?.code === 'plugin_not_running') {
    return { state: 'plugin-stopped', detail };
  }
  return { state: 'rejected', detail };
}

export class PluginViewHost implements Disposable {
  readonly element: HTMLElement;
  private readonly _doc: Document;
  private readonly _fetchFn: typeof fetch;
  private readonly _heartbeatMs: number;
  private readonly _opts: PluginViewHostOptions;
  private readonly _frameSlot: HTMLElement;
  private readonly _overlaySlot: HTMLElement;
  private readonly _disposables = new DisposableStore();
  private _iframe: HTMLIFrameElement | null = null;
  private _instance: string | null = null;
  private _state: PluginViewHostState = 'loading';
  private _detail = '';
  private _loadCount = 0;
  private _openSeq = 0;
  private _heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private _disposed = false;

  constructor(opts: PluginViewHostOptions) {
    this._opts = opts;
    this._doc = opts.deps?.doc ?? document;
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

    this._disposables.add(toDisposable(onLocaleChange(() => this._paintOverlay())));
    this._wireEvents();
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

  async open(): Promise<void> {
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
      this._opts.onTitleChange?.(fetched.title);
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
            if (this._state === 'loading' || this._state === 'ready') {
              this._setState('disconnected', '');
            }
          } else if (state === 'open' && this._state === 'disconnected' && this._iframe && this._instance) {
            this._setState('ready', '');
          }
        }),
      );
    }

    const store = this._opts.store;
    if (store) {
      this._disposables.add(
        store.onDidChange(() => {
          if (this._disposed || !this._instance) return;
          const plugin = store.plugins().find((p) => p.id === this._opts.plugin);
          if (plugin && plugin.state !== 'running') {
            this._teardownInstance(false);
            this._setState('plugin-stopped', plugin.reason ?? '');
          }
        }),
      );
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
    this._frameSlot.appendChild(iframe);
    iframe.src = url;
  }

  private _clearIframe(): void {
    if (this._iframe) {
      this._iframe.remove();
      this._iframe = null;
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

export class GatewayPluginViewEditor implements GatewayPluginPanelComponent {
  readonly element: HTMLElement;
  private readonly _ctx: PluginContext;
  private readonly _store: GatewayPluginsStore;
  private readonly _deps: GatewayPluginsPluginDeps;
  private _panelCtx: GatewayPluginPanelInitContext | null = null;
  private _host: PluginViewHost | null = null;
  private _input: GatewayPluginViewEditorInput | null = null;
  private _disposed = false;

  constructor(ctx: PluginContext, store: GatewayPluginsStore, deps: GatewayPluginsPluginDeps = {}) {
    this._ctx = ctx;
    this._store = store;
    this._deps = deps;
    const doc = deps.doc ?? document;
    this.element = doc.createElement('div');
    this.element.className = 'fh-gwp-view-editor';
  }

  init(params: unknown, initCtx: GatewayPluginPanelInitContext): void {
    this._panelCtx = initCtx;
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
      this._input.topic === parsed.topic
    ) {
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
    this._host?.dispose();
    this._host = null;
    this.element.remove();
  }

  private _mount(input: GatewayPluginViewEditorInput): void {
    this._host?.dispose();
    this._host = null;
    this._input = input;
    const fallbackTitle = input.title ?? input.view;
    this._panelCtx?.api.setTitle(fallbackTitle);

    const host = new PluginViewHost({
      plugin: input.plugin,
      view: input.view,
      title: input.title,
      topic: input.topic,
      params: input.params,
      ctx: this._ctx,
      store: this._store,
      deps: this._deps,
      onTitleChange: (title) => {
        if (!this._disposed) this._panelCtx?.api.setTitle(title);
      },
    });
    this._host = host;
    this.element.appendChild(host.element);
    void host.open();
  }
}

export function createGatewayPluginViewEditor(
  ctx: PluginContext,
  store: GatewayPluginsStore,
  deps: GatewayPluginsPluginDeps = {},
): GatewayPluginPanelComponent {
  return new GatewayPluginViewEditor(ctx, store, deps);
}
