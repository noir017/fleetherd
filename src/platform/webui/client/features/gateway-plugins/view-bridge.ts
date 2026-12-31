/**
 * What the page hands a gateway plugin's view, and what the view module gives back. The plugin side
 * is `sdk/webview/src/types.ts` (`ViewHostBridge`, `ViewDefinition`); the two are kept in step by
 * hand, and `view-host.test.ts` mounts a module built with the SDK's `defineView` against this side.
 */
export const FLEETHERD_VIEW = 'fleetherd.view/1';

export interface ViewTheme {
  readonly resolved: 'dark' | 'light';
  readonly tokens: Readonly<Record<string, string>>;
}

export interface ViewContextInfo {
  readonly plugin: string;
  readonly view: string;
  readonly instance: string;
  readonly topic?: string;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly locale: string;
}

export type ViewOpenViewMode = 'right' | 'tab' | 'fullscreen' | 'new-tab';

export interface ViewOpenViewOptions {
  readonly params?: Readonly<Record<string, unknown>>;
  readonly key?: string;
  readonly title?: string;
  readonly mode?: ViewOpenViewMode;
}

export interface ViewStreamOptions {
  readonly params?: Readonly<Record<string, unknown>>;
  readonly maxBytes?: number;
  readonly dropPolicy?: 'none' | 'drop-oldest';
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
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
  onData(handler: (data: Uint8Array) => void): () => void;
  onClose(handler: (reason: string) => void): () => void;
  close(reason: string): void;
}

export interface ViewDownloadResult {
  readonly streamId: string;
  readonly filename?: string;
  readonly maxBytes?: number;
}

export type ViewHostEvent =
  | { readonly type: 'event'; readonly event: string; readonly data?: unknown }
  | { readonly type: 'theme'; readonly theme: ViewTheme }
  | { readonly type: 'locale'; readonly locale: string }
  | { readonly type: 'visibility'; readonly visible: boolean }
  | { readonly type: 'missedEvents' }
  | { readonly type: 'params'; readonly params: Readonly<Record<string, unknown>> }
  | { readonly type: 'dispose'; readonly reason: string };

export interface ViewHostBridge {
  readonly version: 1;
  readonly context: ViewContextInfo;
  theme(): ViewTheme;
  locale(): string;
  visible(): boolean;
  call(method: string, params: unknown, options: { readonly signal?: AbortSignal; readonly timeoutMs?: number }): Promise<unknown>;
  openStream(purpose: string, options: ViewStreamOptions): Promise<ViewHostStream>;
  downloadFile(purpose: string, options: ViewStreamOptions): Promise<ViewDownloadResult>;
  openTopic(topicId: string): void;
  openSettings(): void;
  openView(view: string, options: ViewOpenViewOptions): void;
  setTitle(title: string): void;
  close(): void;
  listen(listener: (event: ViewHostEvent) => void): () => void;
}

export type ViewCleanup = () => void;

export interface ViewDefinition {
  readonly kind: typeof FLEETHERD_VIEW;
  mount(bridge: ViewHostBridge, root: HTMLElement): void | ViewCleanup | Promise<void | ViewCleanup>;
}

export function asViewDefinition(mod: unknown): ViewDefinition | null {
  const candidate = mod && typeof mod === 'object' ? (mod as { default?: unknown }).default : undefined;
  if (
    candidate &&
    typeof candidate === 'object' &&
    (candidate as { kind?: unknown }).kind === FLEETHERD_VIEW &&
    typeof (candidate as { mount?: unknown }).mount === 'function'
  ) {
    return candidate as ViewDefinition;
  }
  return null;
}
