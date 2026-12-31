export type ResolvedTheme = 'dark' | 'light';

export interface WebviewTheme {
  readonly resolved: ResolvedTheme;
  readonly tokens: Readonly<Record<string, string>>;
}

export interface WebviewContext {
  readonly plugin: string;
  readonly view: string;
  readonly instance: string;
  readonly topic?: string;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly locale: string;
}

export interface WebviewMethodSpec {
  readonly params?: unknown;
  readonly result: unknown;
}

export type WebviewMethodMap = {
  readonly [method: string]: WebviewMethodSpec;
};

export type DefaultWebviewMethodMap = {
  readonly [method: string]: { readonly params?: unknown; readonly result: unknown };
};

export type WebviewEventMap = {
  readonly [event: string]: unknown;
};

export type DefaultWebviewEventMap = {
  readonly [event: string]: unknown;
};

export interface WebviewCallOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export type WebviewCallArgs<Spec extends WebviewMethodSpec> = undefined extends Spec['params']
  ? [params?: Spec['params'], options?: WebviewCallOptions]
  : [params: Spec['params'], options?: WebviewCallOptions];

export type Unsubscribe = () => void;

export type WebviewStreamDropPolicy = 'none' | 'drop-oldest';

export interface WebviewStreamOpenOptions {
  readonly params?: Readonly<Record<string, unknown>>;
  readonly maxBytes?: number;
  readonly dropPolicy?: WebviewStreamDropPolicy;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface WebviewDownloadOptions {
  readonly params?: Readonly<Record<string, unknown>>;
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface WebviewDownloadResult {
  readonly streamId: string;
  readonly filename?: string;
  readonly maxBytes?: number;
}

export interface WebviewStream {
  readonly id: string;
  readonly maxBytes?: number;
  readonly maxFrameBytes: number;
  readonly closed: boolean;
  send(data: ArrayBuffer | Uint8Array): void;
  onData(handler: (data: Uint8Array) => void): Unsubscribe;
  onClose(handler: (reason: string) => void): Unsubscribe;
  close(reason?: string): void;
}

export interface WebviewClient<
  M extends WebviewMethodMap = DefaultWebviewMethodMap,
  E extends WebviewEventMap = DefaultWebviewEventMap,
> {
  readonly context: WebviewContext;
  readonly theme: WebviewTheme;
  readonly locale: string;
  readonly visible: boolean;
  readonly closed: boolean;

  call<K extends keyof M & string>(
    method: K,
    ...args: WebviewCallArgs<M[K]>
  ): Promise<M[K]['result']>;

  on<K extends keyof E & string>(event: K, handler: (data: E[K]) => void): Unsubscribe;
  onThemeChange(handler: (theme: WebviewTheme) => void): Unsubscribe;
  onLocaleChange(handler: (locale: string) => void): Unsubscribe;
  onVisibilityChange(handler: (visible: boolean) => void): Unsubscribe;
  onMissedEvents(handler: () => void): Unsubscribe;
  onClose(handler: (reason: string) => void): Unsubscribe;

  /** The view's params changed: an `openView` of this panel's key brought it forward with new ones. */
  onParamsChange(handler: (params: Readonly<Record<string, unknown>>) => void): Unsubscribe;

  openStream(purpose: string, options?: WebviewStreamOpenOptions): Promise<WebviewStream>;
  downloadFile(purpose: string, options?: WebviewDownloadOptions): Promise<WebviewDownloadResult>;

  /** Close this view (its tab, or its side bar). */
  close(): void;
  openSettings(): void;
  openTopic(topicId: string): void;
  /**
   * Open one of this plugin's page views in the editor area, or bring forward the one already open
   * under the same key (by default, the same params) and hand it these params. A side view is shown
   * in the side bar instead.
   */
  openView(view: string, options?: WebviewOpenViewOptions): void;
  /** The title of this view's tab. */
  setTitle(title: string): void;
  dispose(): void;
}

export type WebviewOpenViewMode = 'right' | 'tab' | 'fullscreen' | 'new-tab';

export interface WebviewOpenViewOptions {
  readonly params?: Readonly<Record<string, unknown>>;
  /** Names the panel: an open one with the same key is brought forward. Defaults to the params. */
  readonly key?: string;
  readonly title?: string;
  /** Optional placement mode: `'tab'` opens as a tab in the active editor group without splitting or maximizing, `'fullscreen'` maximizes without splitting, `'right'` splits beside the topic, `'new-tab'` opens in a new browser tab. */
  readonly mode?: WebviewOpenViewMode;
}

/** What the gateway's page hands a mounted view. `defineView` turns it into a `WebviewClient`. */
export interface ViewHostBridge {
  readonly version: 1;
  readonly context: WebviewContext;
  theme(): WebviewTheme;
  locale(): string;
  visible(): boolean;
  /** Rejects with a `ViewHostFailure`. */
  call(method: string, params: unknown, options: { readonly signal?: AbortSignal; readonly timeoutMs?: number }): Promise<unknown>;
  openStream(purpose: string, options: WebviewStreamOpenOptions): Promise<ViewHostStream>;
  downloadFile(purpose: string, options: WebviewDownloadOptions): Promise<WebviewDownloadResult>;
  openTopic(topicId: string): void;
  openSettings(): void;
  openView(view: string, options: WebviewOpenViewOptions): void;
  setTitle(title: string): void;
  close(): void;
  listen(listener: (event: ViewHostEvent) => void): Unsubscribe;
}

export interface ViewHostFailure {
  readonly code: string;
  readonly message: string;
  readonly status?: number;
  readonly rpcCode?: number;
  readonly data?: unknown;
}

export interface ViewHostStream {
  readonly id: string;
  readonly maxBytes?: number;
  readonly maxFrameBytes: number;
  send(data: Uint8Array): void;
  onData(handler: (data: Uint8Array) => void): Unsubscribe;
  onClose(handler: (reason: string) => void): Unsubscribe;
  close(reason: string): void;
}

export type ViewHostEvent =
  | { readonly type: 'event'; readonly event: string; readonly data?: unknown }
  | { readonly type: 'theme'; readonly theme: WebviewTheme }
  | { readonly type: 'locale'; readonly locale: string }
  | { readonly type: 'visibility'; readonly visible: boolean }
  | { readonly type: 'missedEvents' }
  | { readonly type: 'params'; readonly params: Readonly<Record<string, unknown>> }
  | { readonly type: 'dispose'; readonly reason: string };

export type ViewCleanup = () => void;
export type ViewMountResult = void | ViewCleanup | Promise<void | ViewCleanup>;

export const FLEETHERD_VIEW = 'fleetherd.view/1' as const;

/** A plugin's view module's default export: the page mounts it once per open view. */
export interface ViewDefinition {
  readonly kind: typeof FLEETHERD_VIEW;
  mount(bridge: ViewHostBridge, root: HTMLElement): ViewMountResult;
}
