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

export interface ConnectOptions {
  /** Max time to wait for host MessageChannel port handoff. Defaults to 10_000 ms. */
  readonly timeoutMs?: number;
  /** Apply theme tokens, data-theme, color-scheme, and lang to documentElement automatically. Defaults to true. */
  readonly autoApplyTheme?: boolean;
  /** Override global window (primarily for testing). */
  readonly targetWindow?: WindowLike;
  /** Override document root (primarily for testing). */
  readonly rootDocument?: DocumentLike;
}

export interface MessagePortLike {
  onmessage: ((ev: MessageEvent) => unknown) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
  close(): void;
  start?(): void;
}

export interface WindowLike {
  readonly parent?: { postMessage(message: unknown, targetOrigin: string): void } | null;
  addEventListener(type: string, listener: (ev: Event) => void): void;
  removeEventListener(type: string, listener: (ev: Event) => void): void;
}

export interface RootElementLike {
  lang?: string;
  dataset?: Record<string, string | undefined>;
  style?: {
    colorScheme?: string;
    setProperty(name: string, value: string): void;
  };
  setAttribute?(name: string, value: string): void;
}

export interface DocumentLike {
  readonly documentElement?: RootElementLike | null;
}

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

  openStream(purpose: string, options?: WebviewStreamOpenOptions): Promise<WebviewStream>;
  downloadFile(purpose: string, options?: WebviewDownloadOptions): Promise<WebviewDownloadResult>;

  close(): void;
  openSettings(): void;
  openTopic(topicId: string): void;
  dispose(): void;
}
