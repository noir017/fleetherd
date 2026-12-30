import { WebviewBridgeError } from './errors.js';
import {
  FLEETHERD_VIEW,
  type DefaultWebviewEventMap,
  type DefaultWebviewMethodMap,
  type Unsubscribe,
  type ViewCleanup,
  type ViewDefinition,
  type ViewHostBridge,
  type ViewHostEvent,
  type ViewHostFailure,
  type ViewMountResult,
  type WebviewCallArgs,
  type WebviewCallOptions,
  type WebviewClient,
  type WebviewContext,
  type WebviewDownloadOptions,
  type WebviewDownloadResult,
  type WebviewEventMap,
  type WebviewMethodMap,
  type WebviewOpenViewOptions,
  type WebviewStream,
  type WebviewStreamOpenOptions,
  type WebviewTheme,
} from './types.js';

export type ViewSetup<M extends WebviewMethodMap, E extends WebviewEventMap> = (
  client: WebviewClient<M, E>,
  root: HTMLElement,
) => ViewMountResult;

/**
 * A plugin view, as its module's default export. The page imports the module once and mounts it for
 * every open view: `setup` gets that view's client and the element to draw in, and may return a
 * function the page runs when the view goes away.
 */
export function defineView<
  M extends WebviewMethodMap = DefaultWebviewMethodMap,
  E extends WebviewEventMap = DefaultWebviewEventMap,
>(setup: ViewSetup<M, E>): ViewDefinition {
  return {
    kind: FLEETHERD_VIEW,
    mount(bridge, root) {
      const client = new ViewClient<M, E>(bridge);
      let result: ViewMountResult;
      try {
        result = setup(client, root);
      } catch (err) {
        client.dispose();
        throw err;
      }
      const finish = (cleanup: void | ViewCleanup): ViewCleanup => () => {
        try {
          if (typeof cleanup === 'function') cleanup();
        } finally {
          client.dispose();
        }
      };
      if (result && typeof (result as Promise<unknown>).then === 'function') {
        return (result as Promise<void | ViewCleanup>).then(finish, (err: unknown) => {
          client.dispose();
          throw err;
        });
      }
      return finish(result as void | ViewCleanup);
    },
  };
}

export function isViewDefinition(value: unknown): value is ViewDefinition {
  return Boolean(
    value &&
      typeof value === 'object' &&
      (value as { kind?: unknown }).kind === FLEETHERD_VIEW &&
      typeof (value as { mount?: unknown }).mount === 'function',
  );
}

function toError(raw: unknown): WebviewBridgeError {
  if (raw instanceof WebviewBridgeError) return raw;
  if (raw && typeof raw === 'object' && typeof (raw as ViewHostFailure).code === 'string') {
    const f = raw as ViewHostFailure;
    return new WebviewBridgeError(f.code, f.message || 'Plugin call failed.', {
      status: f.status,
      rpcCode: f.rpcCode,
      data: f.data,
    });
  }
  return new WebviewBridgeError('plugin_error', raw instanceof Error ? raw.message : String(raw));
}

class ViewClient<M extends WebviewMethodMap, E extends WebviewEventMap> implements WebviewClient<M, E> {
  private readonly _bridge: ViewHostBridge;
  private _context: WebviewContext;
  private _closed = false;
  private readonly _unlisten: Unsubscribe;
  private readonly _events = new Map<string, Set<(data: unknown) => void>>();
  private readonly _theme = new Set<(theme: WebviewTheme) => void>();
  private readonly _locale = new Set<(locale: string) => void>();
  private readonly _visibility = new Set<(visible: boolean) => void>();
  private readonly _missed = new Set<() => void>();
  private readonly _params = new Set<(params: Readonly<Record<string, unknown>>) => void>();
  private readonly _close = new Set<(reason: string) => void>();
  private readonly _inFlight = new Set<AbortController>();
  private readonly _streams = new Set<WebviewStream>();

  constructor(bridge: ViewHostBridge) {
    this._bridge = bridge;
    this._context = { ...bridge.context, locale: bridge.locale() };
    this._unlisten = bridge.listen((ev) => this._handle(ev));
  }

  get context(): WebviewContext {
    return this._context;
  }

  get theme(): WebviewTheme {
    return this._bridge.theme();
  }

  get locale(): string {
    return this._bridge.locale();
  }

  get visible(): boolean {
    return this._bridge.visible();
  }

  get closed(): boolean {
    return this._closed;
  }

  call<K extends keyof M & string>(method: K, ...args: WebviewCallArgs<M[K]>): Promise<M[K]['result']> {
    const params = args[0];
    const options = args[1] as WebviewCallOptions | undefined;
    if (this._closed) {
      return Promise.reject(new WebviewBridgeError('closed', `Cannot call "${method}": the view is closed.`));
    }
    if (options?.signal?.aborted) {
      return Promise.reject(new WebviewBridgeError('aborted', `Call "${method}" was aborted before dispatch.`));
    }
    const ac = new AbortController();
    this._inFlight.add(ac);
    const onAbort = (): void => ac.abort(new WebviewBridgeError('aborted', `Call "${method}" was aborted.`));
    options?.signal?.addEventListener('abort', onAbort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutMs = options?.timeoutMs;
    // Settles the call however the page answers: an abort, the timeout or the view closing ends it here.
    const ended = new Promise<never>((_, reject) => {
      ac.signal.addEventListener('abort', () => reject(ac.signal.reason), { once: true });
      if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return;
      timer = setTimeout(() => {
        ac.abort(new WebviewBridgeError('timeout', `Call "${method}" timed out after ${Math.floor(timeoutMs)}ms.`));
      }, Math.floor(timeoutMs));
    });
    const sent = this._bridge.call(method, params, {
      signal: ac.signal,
      ...(typeof timeoutMs === 'number' && timeoutMs > 0 ? { timeoutMs: Math.floor(timeoutMs) } : {}),
    });
    return Promise.race([sent, ended])
      .then((value) => value as M[K]['result'])
      .catch((err: unknown) => {
        if (this._closed) throw new WebviewBridgeError('closed', `Call "${method}" ended: the view is closed.`);
        if (options?.signal?.aborted) throw new WebviewBridgeError('aborted', `Call "${method}" was aborted.`);
        throw toError(err);
      })
      .finally(() => {
        if (timer !== undefined) clearTimeout(timer);
        options?.signal?.removeEventListener('abort', onAbort);
        this._inFlight.delete(ac);
      });
  }

  on<K extends keyof E & string>(event: K, handler: (data: E[K]) => void): Unsubscribe {
    let set = this._events.get(event);
    if (!set) {
      set = new Set();
      this._events.set(event, set);
    }
    const fn = handler as (data: unknown) => void;
    set.add(fn);
    return () => {
      set?.delete(fn);
      if (set?.size === 0) this._events.delete(event);
    };
  }

  onThemeChange(handler: (theme: WebviewTheme) => void): Unsubscribe {
    return add(this._theme, handler);
  }

  onLocaleChange(handler: (locale: string) => void): Unsubscribe {
    return add(this._locale, handler);
  }

  onVisibilityChange(handler: (visible: boolean) => void): Unsubscribe {
    return add(this._visibility, handler);
  }

  onMissedEvents(handler: () => void): Unsubscribe {
    return add(this._missed, handler);
  }

  onParamsChange(handler: (params: Readonly<Record<string, unknown>>) => void): Unsubscribe {
    return add(this._params, handler);
  }

  onClose(handler: (reason: string) => void): Unsubscribe {
    return add(this._close, handler);
  }

  async openStream(purpose: string, options: WebviewStreamOpenOptions = {}): Promise<WebviewStream> {
    if (this._closed) throw new WebviewBridgeError('closed', 'The view is closed.');
    let host;
    try {
      host = await this._bridge.openStream(purpose, options);
    } catch (err) {
      throw toError(err);
    }
    let closed = false;
    const closeListeners = new Set<(reason: string) => void>();
    const stream: WebviewStream = {
      get id() {
        return host.id;
      },
      get maxBytes() {
        return host.maxBytes;
      },
      get maxFrameBytes() {
        return host.maxFrameBytes;
      },
      get closed() {
        return closed;
      },
      send: (data) => {
        if (closed || this._closed) throw new WebviewBridgeError('closed', 'Stream is closed.');
        const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
        if (bytes.byteLength > host.maxFrameBytes) {
          throw new WebviewBridgeError(
            'invalid_request',
            `Frame exceeds maxFrameBytes (${bytes.byteLength} > ${host.maxFrameBytes}).`,
          );
        }
        host.send(bytes);
      },
      onData: (handler) => host.onData(handler),
      onClose: (handler) => add(closeListeners, handler),
      close: (reason = 'closed') => {
        if (closed) return;
        host.close(reason);
      },
    };
    host.onClose((reason) => {
      if (closed) return;
      closed = true;
      this._streams.delete(stream);
      for (const cb of [...closeListeners]) cb(reason);
    });
    this._streams.add(stream);
    return stream;
  }

  async downloadFile(purpose: string, options: WebviewDownloadOptions = {}): Promise<WebviewDownloadResult> {
    if (this._closed) throw new WebviewBridgeError('closed', 'The view is closed.');
    try {
      return await this._bridge.downloadFile(purpose, options);
    } catch (err) {
      throw toError(err);
    }
  }

  close(): void {
    if (this._closed) return;
    this._bridge.close();
  }

  openSettings(): void {
    if (!this._closed) this._bridge.openSettings();
  }

  openTopic(topicId: string): void {
    const id = typeof topicId === 'string' ? topicId.trim() : '';
    if (!this._closed && id) this._bridge.openTopic(id);
  }

  openView(view: string, options: WebviewOpenViewOptions = {}): void {
    if (!this._closed && view) this._bridge.openView(view, options);
  }

  setTitle(title: string): void {
    const text = typeof title === 'string' ? title.trim() : '';
    if (!this._closed && text) this._bridge.setTitle(text.slice(0, 200));
  }

  dispose(): void {
    this._terminate('disposed');
  }

  private _terminate(reason: string): void {
    if (this._closed) return;
    this._closed = true;
    this._unlisten();
    for (const ac of [...this._inFlight]) ac.abort();
    this._inFlight.clear();
    for (const stream of [...this._streams]) stream.close(reason);
    this._streams.clear();
    for (const cb of [...this._close]) cb(reason);
  }

  private _handle(ev: ViewHostEvent): void {
    if (this._closed) return;
    switch (ev.type) {
      case 'event':
        for (const cb of [...(this._events.get(ev.event) ?? [])]) cb(ev.data);
        return;
      case 'theme':
        for (const cb of [...this._theme]) cb(ev.theme);
        return;
      case 'locale':
        this._context = { ...this._context, locale: ev.locale };
        for (const cb of [...this._locale]) cb(ev.locale);
        return;
      case 'visibility':
        for (const cb of [...this._visibility]) cb(ev.visible);
        return;
      case 'missedEvents':
        for (const cb of [...this._missed]) cb();
        return;
      case 'params':
        this._context = { ...this._context, params: ev.params };
        for (const cb of [...this._params]) cb(ev.params);
        return;
      case 'dispose':
        this._terminate(ev.reason);
        return;
      default: {
        const _exhaustive: never = ev;
        return _exhaustive;
      }
    }
  }
}

function add<T>(set: Set<T>, value: T): Unsubscribe {
  set.add(value);
  return () => {
    set.delete(value);
  };
}
