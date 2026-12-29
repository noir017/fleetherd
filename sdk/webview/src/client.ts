import { WebviewBridgeError } from './errors.js';
import { applyLocaleToRoot, applyThemeToRoot, normalizeTheme } from './theme.js';
import { syncUiLocale } from './ui.js';
import type {
  ConnectOptions,
  DefaultWebviewEventMap,
  DefaultWebviewMethodMap,
  DocumentLike,
  MessagePortLike,
  Unsubscribe,
  WebviewCallArgs,
  WebviewCallOptions,
  WebviewClient,
  WebviewContext,
  WebviewEventMap,
  WebviewMethodMap,
  WebviewTheme,
  WindowLike,
} from './types.js';

export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

interface ParsedInit {
  readonly plugin: string;
  readonly view: string;
  readonly instance: string;
  readonly topic?: string;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly locale: string;
  readonly theme: WebviewTheme;
  readonly visible: boolean;
}

function parseInitMessage(raw: unknown): ParsedInit | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.type !== 'init') return null;
  if (typeof obj.plugin !== 'string' || typeof obj.view !== 'string' || typeof obj.instance !== 'string') {
    return null;
  }
  const topic = typeof obj.topic === 'string' && obj.topic.length > 0 ? obj.topic : undefined;
  const params =
    obj.params && typeof obj.params === 'object' && !Array.isArray(obj.params)
      ? (obj.params as Readonly<Record<string, unknown>>)
      : undefined;
  const locale = typeof obj.locale === 'string' && obj.locale.length > 0 ? obj.locale : 'en';
  const theme = normalizeTheme(obj.theme);
  const visible = typeof obj.visible === 'boolean' ? obj.visible : true;
  return {
    plugin: obj.plugin,
    view: obj.view,
    instance: obj.instance,
    ...(topic !== undefined ? { topic } : {}),
    ...(params !== undefined ? { params } : {}),
    locale,
    theme,
    visible,
  };
}

function defaultWindow(): WindowLike {
  if (typeof window === 'undefined') {
    throw new WebviewBridgeError('protocol', 'Webview SDK requires a browser window environment.');
  }
  return window as unknown as WindowLike;
}

function defaultDocument(): DocumentLike | undefined {
  return typeof document === 'undefined' ? undefined : (document as unknown as DocumentLike);
}

class BridgeClient<M extends WebviewMethodMap, E extends WebviewEventMap> implements WebviewClient<M, E> {
  private _port: MessagePortLike | null;
  private readonly _win: WindowLike;
  private readonly _doc: DocumentLike | undefined;
  private readonly _autoApplyTheme: boolean;
  private _context: WebviewContext;
  private _theme: WebviewTheme;
  private _locale: string;
  private _visible: boolean;
  private _closed = false;
  private _nextId = 1;
  private readonly _pending = new Map<number, PendingCall>();
  private readonly _eventListeners = new Map<string, Set<(data: unknown) => void>>();
  private readonly _themeListeners = new Set<(theme: WebviewTheme) => void>();
  private readonly _localeListeners = new Set<(locale: string) => void>();
  private readonly _visibilityListeners = new Set<(visible: boolean) => void>();
  private readonly _missedListeners = new Set<() => void>();
  private readonly _closeListeners = new Set<(reason: string) => void>();
  private readonly _onPageHide: () => void;
  private readonly _onKeyDown: (ev: Event) => void;

  constructor(
    port: MessagePortLike,
    init: ParsedInit,
    win: WindowLike,
    doc: DocumentLike | undefined,
    autoApplyTheme: boolean,
  ) {
    this._port = port;
    this._win = win;
    this._doc = doc;
    this._autoApplyTheme = autoApplyTheme;
    this._theme = init.theme;
    this._locale = init.locale;
    this._visible = init.visible;
    this._context = {
      plugin: init.plugin,
      view: init.view,
      instance: init.instance,
      ...(init.topic !== undefined ? { topic: init.topic } : {}),
      ...(init.params !== undefined ? { params: init.params } : {}),
      locale: init.locale,
    };

    if (this._autoApplyTheme) {
      applyThemeToRoot(this._doc, this._theme);
      applyLocaleToRoot(this._doc, this._locale);
      syncUiLocale(this._locale, this._win);
    }

    port.onmessage = (ev: MessageEvent) => {
      this._handleMessage(ev.data);
    };
    if (typeof port.start === 'function') {
      port.start();
    }

    this._onPageHide = () => {
      this._terminate('pagehide');
    };
    this._onKeyDown = (rawEv: Event) => {
      const ev = rawEv as { readonly key?: unknown; readonly defaultPrevented?: unknown; readonly isComposing?: unknown };
      if (ev.key !== 'Escape' || ev.defaultPrevented || ev.isComposing) return;
      this._safePost({ type: 'exitFullscreen' });
    };
    this._win.addEventListener('pagehide', this._onPageHide);
    this._win.addEventListener('keydown', this._onKeyDown);

    this._safePost({ type: 'ready' });
  }

  get context(): WebviewContext {
    return this._context;
  }

  get theme(): WebviewTheme {
    return this._theme;
  }

  get locale(): string {
    return this._locale;
  }

  get visible(): boolean {
    return this._visible;
  }

  get closed(): boolean {
    return this._closed;
  }

  call<K extends keyof M & string>(
    method: K,
    ...args: WebviewCallArgs<M[K]>
  ): Promise<M[K]['result']> {
    const params = args[0];
    const options = args[1] as WebviewCallOptions | undefined;

    if (this._closed || !this._port) {
      return Promise.reject(
        new WebviewBridgeError('closed', `Cannot call "${method}": webview bridge is closed.`),
      );
    }
    if (options?.signal?.aborted) {
      return Promise.reject(
        new WebviewBridgeError('aborted', `Call "${method}" was aborted before dispatch.`),
      );
    }

    const id = this._nextId++;
    const payload: Record<string, unknown> = { type: 'call', id, method };
    if (params !== undefined) payload.params = params;
    if (typeof options?.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) {
      payload.timeoutMs = Math.floor(options.timeoutMs);
    }

    return new Promise<M[K]['result']>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const signal = options?.signal;

      const cleanup = (): void => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const failAndCancel = (code: 'aborted' | 'timeout', message: string): void => {
        const entry = this._pending.get(id);
        if (!entry) return;
        this._pending.delete(id);
        entry.cleanup();
        this._safePost({ type: 'cancel', id });
        entry.reject(new WebviewBridgeError(code, message));
      };

      const onAbort = (): void => {
        failAndCancel('aborted', `Call "${method}" was aborted.`);
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      if (typeof options?.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) {
        timer = setTimeout(() => {
          failAndCancel('timeout', `Call "${method}" timed out after ${Math.floor(options.timeoutMs!)}ms.`);
        }, Math.floor(options.timeoutMs));
      }

      this._pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        cleanup,
      });

      try {
        this._port!.postMessage(payload);
      } catch (err) {
        const msg = err instanceof Error && err.message ? err.message : 'Bridge port is closed.';
        this._terminate('port_error', msg);
      }
    });
  }

  on<K extends keyof E & string>(event: K, handler: (data: E[K]) => void): Unsubscribe {
    let set = this._eventListeners.get(event);
    if (!set) {
      set = new Set();
      this._eventListeners.set(event, set);
    }
    const fn = handler as (data: unknown) => void;
    set.add(fn);
    return () => {
      set?.delete(fn);
      if (set && set.size === 0) {
        this._eventListeners.delete(event);
      }
    };
  }

  onThemeChange(handler: (theme: WebviewTheme) => void): Unsubscribe {
    this._themeListeners.add(handler);
    return () => {
      this._themeListeners.delete(handler);
    };
  }

  onLocaleChange(handler: (locale: string) => void): Unsubscribe {
    this._localeListeners.add(handler);
    return () => {
      this._localeListeners.delete(handler);
    };
  }

  onVisibilityChange(handler: (visible: boolean) => void): Unsubscribe {
    this._visibilityListeners.add(handler);
    return () => {
      this._visibilityListeners.delete(handler);
    };
  }

  onMissedEvents(handler: () => void): Unsubscribe {
    this._missedListeners.add(handler);
    return () => {
      this._missedListeners.delete(handler);
    };
  }

  onClose(handler: (reason: string) => void): Unsubscribe {
    this._closeListeners.add(handler);
    return () => {
      this._closeListeners.delete(handler);
    };
  }

  close(): void {
    if (this._closed) return;
    this._safePost({ type: 'close' });
    this._terminate('closed');
  }

  openSettings(): void {
    if (this._closed) return;
    this._safePost({ type: 'openSettings' });
  }

  dispose(): void {
    this._terminate('disposed');
  }

  private _safePost(msg: unknown): void {
    if (this._closed || !this._port) return;
    try {
      this._port.postMessage(msg);
    } catch {
      this._terminate('port_error');
    }
  }

  private _terminate(reason: string, detail?: string): void {
    if (this._closed) return;
    this._closed = true;
    this._win.removeEventListener('pagehide', this._onPageHide);
    this._win.removeEventListener('keydown', this._onKeyDown);
    const port = this._port;
    this._port = null;
    if (port) {
      port.onmessage = null;
      try {
        port.close();
      } catch {
        // ignore close errors on detached port
      }
    }
    const err = new WebviewBridgeError(
      'closed',
      detail ?? `Webview bridge closed (${reason}).`,
    );
    const pending = [...this._pending.values()];
    this._pending.clear();
    for (const entry of pending) {
      entry.cleanup();
      entry.reject(err);
    }
    for (const cb of [...this._closeListeners]) {
      cb(reason);
    }
  }

  private _handleMessage(raw: unknown): void {
    if (this._closed || !raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const msg = raw as Record<string, unknown>;
    switch (msg.type) {
      case 'callResult':
        this._handleCallResult(msg);
        return;
      case 'event':
        this._handleEvent(msg);
        return;
      case 'theme':
        this._handleTheme(msg);
        return;
      case 'locale':
        this._handleLocale(msg);
        return;
      case 'visibility':
        this._handleVisibility(msg);
        return;
      case 'missedEvents':
        for (const cb of [...this._missedListeners]) cb();
        return;
      case 'dispose':
        this._terminate(typeof msg.reason === 'string' && msg.reason ? msg.reason : 'host_closed');
        return;
    }
  }

  private _handleCallResult(msg: Record<string, unknown>): void {
    const id = typeof msg.id === 'number' ? msg.id : Number(msg.id);
    if (!Number.isFinite(id)) return;
    const pending = this._pending.get(id);
    if (!pending) return;
    this._pending.delete(id);
    pending.cleanup();
    if (msg.ok === true) {
      pending.resolve(msg.result);
      return;
    }
    const errObj =
      msg.error && typeof msg.error === 'object' ? (msg.error as Record<string, unknown>) : {};
    const code = typeof errObj.code === 'string' && errObj.code ? errObj.code : 'plugin_error';
    const message =
      typeof errObj.message === 'string' && errObj.message ? errObj.message : 'Plugin call failed.';
    pending.reject(
      new WebviewBridgeError(code, message, {
        status: typeof errObj.status === 'number' ? errObj.status : undefined,
        rpcCode: typeof errObj.rpcCode === 'number' ? errObj.rpcCode : undefined,
        data: errObj.data,
      }),
    );
  }

  private _handleEvent(msg: Record<string, unknown>): void {
    if (typeof msg.event !== 'string' || !msg.event) return;
    const listeners = this._eventListeners.get(msg.event);
    if (!listeners || listeners.size === 0) return;
    for (const cb of [...listeners]) {
      cb(msg.data);
    }
  }

  private _handleTheme(msg: Record<string, unknown>): void {
    const next = normalizeTheme(msg);
    this._theme = next;
    if (this._autoApplyTheme) {
      applyThemeToRoot(this._doc, next);
    }
    for (const cb of [...this._themeListeners]) {
      cb(next);
    }
  }

  private _handleLocale(msg: Record<string, unknown>): void {
    if (typeof msg.locale !== 'string' || !msg.locale) return;
    this._locale = msg.locale;
    this._context = { ...this._context, locale: msg.locale };
    if (this._autoApplyTheme) {
      applyLocaleToRoot(this._doc, msg.locale);
      syncUiLocale(msg.locale, this._win);
    }
    for (const cb of [...this._localeListeners]) {
      cb(msg.locale);
    }
  }

  private _handleVisibility(msg: Record<string, unknown>): void {
    if (typeof msg.visible !== 'boolean') return;
    if (this._visible === msg.visible) return;
    this._visible = msg.visible;
    for (const cb of [...this._visibilityListeners]) {
      cb(msg.visible);
    }
  }
}

export function connect<
  M extends WebviewMethodMap = DefaultWebviewMethodMap,
  E extends WebviewEventMap = DefaultWebviewEventMap,
>(options: ConnectOptions = {}): Promise<WebviewClient<M, E>> {
  const win = options.targetWindow ?? defaultWindow();
  const doc = options.rootDocument ?? defaultDocument();
  const autoApplyTheme = options.autoApplyTheme ?? true;
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : DEFAULT_CONNECT_TIMEOUT_MS;

  return new Promise<WebviewClient<M, E>>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      win.removeEventListener('message', onMessage);
      reject(
        new WebviewBridgeError(
          'connect_timeout',
          `Timed out waiting for Fleetherd host bridge after ${timeoutMs}ms.`,
        ),
      );
    }, timeoutMs);

    const onMessage = (rawEv: Event): void => {
      if (settled) return;
      const ev = rawEv as MessageEvent;
      const init = parseInitMessage(ev.data);
      const port = ev.ports?.[0] as unknown as MessagePortLike | undefined;
      if (!init || !port) return;
      settled = true;
      clearTimeout(timer);
      win.removeEventListener('message', onMessage);
      resolve(new BridgeClient<M, E>(port, init, win, doc, autoApplyTheme));
    };

    win.addEventListener('message', onMessage);

    try {
      if (win.parent && win.parent !== (win as unknown)) {
        win.parent.postMessage({ type: 'bridge-init' }, '*');
      }
    } catch {
      // Host may still initiate handshake on iframe load.
    }
  });
}
