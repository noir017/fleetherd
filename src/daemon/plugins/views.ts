import crypto from 'node:crypto';
import { z } from 'zod';
import { loadPluginUiAssets, type PluginUiAssetBundle } from '../../platform/webui/assets.js';
import type { PluginCapabilityRegistry } from './capabilities.js';
import type { GatewayPluginManifest, GatewayPluginView } from './manifest.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';
import type { PluginSession } from './session.js';

export const UI_VIEWS_CAPABILITY = 'ui.views';
export const UI_EMIT_METHOD = 'ui.emit';

export const VIEWS_METHODS = {
  asset: 'views.asset',
  open: 'views.open',
  close: 'views.close',
  call: 'views.call',
} as const;

export const VIEW_ASSET_PARTS = ['html', 'js', 'css'] as const;
export type ViewAssetPart = (typeof VIEW_ASSET_PARTS)[number];

export const MAX_VIEW_ASSET_CHUNK_BYTES = 256 * 1024;
export const MAX_VIEW_TOTAL_BYTES = 5 * 1024 * 1024;
export const VIEW_HEARTBEAT_TIMEOUT_MS = 10 * 60 * 1000;
export const VIEW_SWEEP_INTERVAL_MS = 30 * 1000;
export const VIEW_INSTANCE_ID_RE = /^[0-9a-f]{64}$/;
export const DEFAULT_VIEW_RPC_TIMEOUT_MS = 10_000;
export const DEFAULT_VIEW_CALL_TIMEOUT_MS = 30_000;
export const MAX_VIEW_CALL_TIMEOUT_MS = 30_000;
export const MAX_VIEW_IN_FLIGHT_CALLS = 32;
export const MAX_VIEW_MESSAGE_BYTES = (1 << 20) - 4096;
export const SUPPORTED_PLUGIN_UI_VERSION = 1 as const;

export type PluginViewUiAssets = PluginUiAssetBundle;

const FORBIDDEN_SCRIPT_CLOSE_RE = /<\/script/i;
const FORBIDDEN_STYLE_CLOSE_RE = /<\/style/i;

const UiEmitParamsSchema = z
  .object({
    instance: z.string().regex(VIEW_INSTANCE_ID_RE).optional(),
    view: z.string().min(1).max(128).optional(),
    event: z.string().min(1).max(128),
    data: z.unknown().optional(),
  })
  .strict();

const ViewAssetResponseSchema = z
  .object({
    text: z.string(),
    next: z.number().int().positive().optional(),
  })
  .strict();

export interface PluginViewRuntime {
  readonly id: string;
  readonly state: string;
  readonly version: string;
  readonly generation: number;
  readonly manifest: GatewayPluginManifest;
  readonly capabilities: readonly string[];
  readonly session?: PluginSession;
}

export interface PluginViewManagerOptions {
  readonly getPlugin: (pluginId: string) => PluginViewRuntime | undefined;
  readonly getUiAssets?: (version: number) => PluginViewUiAssets | null;
  readonly now?: () => number;
  readonly rpcTimeoutMs?: number;
  readonly heartbeatTimeoutMs?: number;
  readonly sweepIntervalMs?: number;
  readonly onLog?: (message: string) => void;
}

export interface ViewOpenInput {
  readonly plugin: string;
  readonly view: string;
  readonly sessionKey: string;
  readonly params?: Record<string, unknown>;
  readonly topic?: string;
}

export type ViewOpenErrorCode =
  | 'unknown_plugin'
  | 'plugin_not_running'
  | 'capability_unavailable'
  | 'unknown_view'
  | 'topic_required'
  | 'plugin_rejected'
  | 'asset_too_large'
  | 'asset_unsafe'
  | 'asset_invalid'
  | 'plugin_error';

export type ViewOpenResult =
  | {
      readonly ok: true;
      readonly instance: string;
      readonly url: string;
      readonly plugin: string;
      readonly view: string;
      readonly title: string;
      readonly place: 'page' | 'topic';
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: ViewOpenErrorCode;
      readonly error: string;
    };

export interface ViewCallInput {
  readonly instance: string;
  readonly sessionKey: string;
  readonly method: string;
  readonly params?: unknown;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export type ViewCallErrorCode =
  | 'not_found'
  | 'plugin_not_running'
  | 'invalid_request'
  | 'too_many_requests'
  | 'payload_too_large'
  | 'cancelled'
  | 'timeout'
  | 'plugin_error';

export type ViewCallResult =
  | {
      readonly ok: true;
      readonly result?: unknown;
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: ViewCallErrorCode;
      readonly error: string;
      readonly rpcCode?: number;
      readonly data?: unknown;
    };

export interface ViewEventMessage {
  readonly sessionKey: string;
  readonly instance: string;
  readonly plugin: string;
  readonly view: string;
  readonly event: string;
  readonly data?: unknown;
}

export type ViewEventListener = (event: ViewEventMessage) => void;

export interface RenderedViewDocument {
  readonly html: string;
  readonly csp: string;
}

export interface ViewInstanceSnapshot {
  readonly instance: string;
  readonly pluginId: string;
  readonly viewId: string;
  readonly title: string;
  readonly place: 'page' | 'topic';
  readonly sessionKey: string;
  readonly topic?: string;
  readonly params?: Record<string, unknown>;
  readonly pluginGeneration: number;
  readonly lastSeenAt: number;
}

export interface ResolvedViewInstance {
  readonly instance: string;
  readonly pluginId: string;
  readonly viewId: string;
  readonly sessionKey: string;
  readonly topic?: string;
  readonly pluginGeneration: number;
  readonly runtime: PluginViewRuntime;
}

export interface ViewInstanceRemovedInfo {
  readonly instance: string;
  readonly pluginId: string;
  readonly sessionKey: string;
  readonly reason: string;
}

export type ViewInstanceRemovedListener = (info: ViewInstanceRemovedInfo) => void;

interface CachedViewDocument {
  readonly version: string;
  readonly generation: number;
  readonly html: string;
  readonly csp: string;
}

interface ViewInstanceRecord {
  readonly instance: string;
  readonly pluginId: string;
  readonly viewId: string;
  readonly title: string;
  readonly place: 'page' | 'topic';
  readonly sessionKey: string;
  readonly topic?: string;
  readonly params?: Record<string, unknown>;
  readonly pluginGeneration: number;
  lastSeenAt: number;
  readonly inFlight: Set<AbortController>;
}

export class ViewAssetError extends Error {
  readonly code: 'asset_too_large' | 'asset_unsafe' | 'asset_invalid';
  constructor(code: 'asset_too_large' | 'asset_unsafe' | 'asset_invalid', message: string) {
    super(message);
    this.name = 'ViewAssetError';
    this.code = code;
  }
}

export function registerUiViewsCapability(
  registry: PluginCapabilityRegistry,
  viewManager?: PluginViewManager
): void {
  registry.register({
    name: UI_VIEWS_CAPABILITY,
    methods: viewManager
      ? {
          [UI_EMIT_METHOD]: {
            paramsSchema: UiEmitParamsSchema,
            handler: (params, ctx) =>
              viewManager.emitFromPlugin(ctx.pluginId, params as Record<string, unknown>),
          },
        }
      : {},
  });
}

function jsonByteLength(value: unknown): number {
  if (value === undefined) return 0;
  const encoded = JSON.stringify(value);
  return encoded === undefined ? 0 : Buffer.byteLength(encoded, 'utf8');
}

function abortInstanceCalls(rec: ViewInstanceRecord, reason: string): void {
  if (rec.inFlight.size === 0) return;
  const controllers = [...rec.inFlight];
  rec.inFlight.clear();
  for (const ac of controllers) {
    if (!ac.signal.aborted) ac.abort(new Error(reason));
  }
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function sameSessionKey(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

const VIEW_BASE_CSP_DIRECTIVES: readonly string[] = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'font-src data:',
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
  'sandbox allow-scripts allow-forms',
];

function buildViewCsp(scriptSrc: string): string {
  return [VIEW_BASE_CSP_DIRECTIVES[0], `script-src ${scriptSrc}`, ...VIEW_BASE_CSP_DIRECTIVES.slice(1)].join('; ');
}

export function buildUnsupportedUiVersionDocument(input: {
  readonly title: string;
  readonly requiredVersion: number;
  readonly supportedVersion?: number;
}): RenderedViewDocument {
  const supported = input.supportedVersion ?? SUPPORTED_PLUGIN_UI_VERSION;
  const required = input.requiredVersion;
  const css = [
    'body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;font-family:system-ui,-apple-system,sans-serif;}',
    '.fh-upgrade-card{max-width:460px;width:100%;padding:20px 22px;border-radius:8px;border:1px solid rgba(128,128,128,.35);background:rgba(128,128,128,.08);line-height:1.55;}',
    '.fh-upgrade-title{margin:0 0 8px;font-size:16px;font-weight:600;}',
    '.fh-upgrade-desc{margin:0 0 6px;font-size:13px;opacity:.85;}',
    '.fh-upgrade-en{margin:0;font-size:12px;opacity:.7;}',
  ].join('');
  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(input.title)}</title>
<style>${css}</style>
</head>
<body>
<main class="fh-upgrade-card" role="alert">
<h1 class="fh-upgrade-title">这个插件要的界面版本比网关新，请升级网关</h1>
<p class="fh-upgrade-desc">需要界面版本 v${required}，当前网关最高支持 v${supported}。</p>
<p class="fh-upgrade-en">This plugin requires UI v${required}, which is newer than this gateway (v${supported}). Please upgrade the gateway.</p>
</main>
</body>
</html>`;
  return { html, csp: buildViewCsp("'none'") };
}

export function buildViewDocument(input: {
  readonly title: string;
  readonly html: string;
  readonly css: string;
  readonly js: string;
  readonly uiCss?: string;
  readonly uiJs?: string;
}): RenderedViewDocument {
  const totalBytes =
    Buffer.byteLength(input.html, 'utf8') +
    Buffer.byteLength(input.css, 'utf8') +
    Buffer.byteLength(input.js, 'utf8');
  if (totalBytes > MAX_VIEW_TOTAL_BYTES) {
    throw new ViewAssetError(
      'asset_too_large',
      `View assets exceed the ${MAX_VIEW_TOTAL_BYTES} byte (5 MiB) limit.`
    );
  }
  const uiCss = input.uiCss ?? '';
  const uiJs = input.uiJs ?? '';
  if (FORBIDDEN_SCRIPT_CLOSE_RE.test(input.js) || FORBIDDEN_SCRIPT_CLOSE_RE.test(uiJs)) {
    throw new ViewAssetError('asset_unsafe', 'View script must not contain "</script".');
  }
  if (FORBIDDEN_STYLE_CLOSE_RE.test(input.css) || FORBIDDEN_STYLE_CLOSE_RE.test(uiCss)) {
    throw new ViewAssetError('asset_unsafe', 'View stylesheet must not contain "</style".');
  }

  const scriptHashes: string[] = [];
  if (uiJs.length > 0) {
    scriptHashes.push(`'sha256-${crypto.createHash('sha256').update(uiJs, 'utf8').digest('base64')}'`);
  }
  if (input.js.length > 0) {
    scriptHashes.push(`'sha256-${crypto.createHash('sha256').update(input.js, 'utf8').digest('base64')}'`);
  }
  const scriptSrc = scriptHashes.length > 0 ? scriptHashes.join(' ') : "'none'";
  const csp = buildViewCsp(scriptSrc);

  const uiStyleTag = uiCss.length > 0 ? `\n<style>${uiCss}</style>` : '';
  const styleTag = input.css.length > 0 ? `\n<style>${input.css}</style>` : '';
  const uiScriptTag = uiJs.length > 0 ? `\n<script>${uiJs}</script>` : '';
  const scriptTag = input.js.length > 0 ? `\n<script>${input.js}</script>` : '';
  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(input.title)}</title>${uiStyleTag}${styleTag}
</head>
<body>
${input.html}${uiScriptTag}${scriptTag}
</body>
</html>`;

  return { html, csp };
}

function findDeclaredView(
  manifest: GatewayPluginManifest,
  viewId: string
): GatewayPluginView | undefined {
  return manifest.contributes?.views?.find((v) => v.id === viewId);
}

export class PluginViewManager {
  private readonly getPlugin: (pluginId: string) => PluginViewRuntime | undefined;
  private readonly getUiAssets: (version: number) => PluginViewUiAssets | null;
  private readonly now: () => number;
  private readonly rpcTimeoutMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly onLog: ((message: string) => void) | undefined;
  private readonly cache = new Map<string, CachedViewDocument>();
  private readonly instances = new Map<string, ViewInstanceRecord>();
  private readonly eventListeners = new Set<ViewEventListener>();
  private readonly activeApprovalTokens = new Map<string, { readonly pluginId: string; readonly instance: string }>();
  private readonly removedListeners = new Set<ViewInstanceRemovedListener>();
  private sweepTimer: ReturnType<typeof setInterval> | undefined;

  constructor(options: PluginViewManagerOptions) {
    this.getPlugin = options.getPlugin;
    this.getUiAssets =
      options.getUiAssets ??
      ((version: number) => (version === SUPPORTED_PLUGIN_UI_VERSION ? loadPluginUiAssets() : null));
    this.now = options.now ?? Date.now;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_VIEW_RPC_TIMEOUT_MS;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? VIEW_HEARTBEAT_TIMEOUT_MS;
    this.onLog = options.onLog;

    const sweepMs = options.sweepIntervalMs ?? VIEW_SWEEP_INTERVAL_MS;
    if (sweepMs > 0) {
      this.sweepTimer = setInterval(() => this.sweepExpired(), sweepMs);
      this.sweepTimer.unref?.();
    }
  }

  dispose(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    this.activeApprovalTokens.clear();
    for (const rec of this.instances.values()) {
      abortInstanceCalls(rec, 'view manager disposed');
      this.notifyInstanceRemoved(rec, 'disposed');
    }
    this.instances.clear();
    this.cache.clear();
    this.eventListeners.clear();
    this.removedListeners.clear();
  }

  subscribeEvents(listener: ViewEventListener): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  onInstanceRemoved(listener: ViewInstanceRemovedListener): () => void {
    this.removedListeners.add(listener);
    return () => {
      this.removedListeners.delete(listener);
    };
  }

  resolveValidInstance(instance: string, sessionKey: string): ResolvedViewInstance | undefined {
    const rec = this.getValidInstance(instance, sessionKey);
    if (!rec) return undefined;
    const runtime = this.getPlugin(rec.pluginId);
    if (!runtime) return undefined;
    return {
      instance: rec.instance,
      pluginId: rec.pluginId,
      viewId: rec.viewId,
      sessionKey: rec.sessionKey,
      ...(rec.topic !== undefined ? { topic: rec.topic } : {}),
      pluginGeneration: rec.pluginGeneration,
      runtime,
    };
  }

  async open(input: ViewOpenInput): Promise<ViewOpenResult> {
    const target = this.resolveOpenTarget(input);
    if (!target.ok) return target;
    const { runtime, session, decl } = target;

    const instance = crypto.randomBytes(32).toString('hex');
    if (decl.ui !== undefined && decl.ui > SUPPORTED_PLUGIN_UI_VERSION) {
      const cacheKey = `${runtime.id}\0${decl.id}`;
      const rendered = buildUnsupportedUiVersionDocument({
        title: decl.title,
        requiredVersion: decl.ui,
      });
      this.cache.set(cacheKey, {
        version: runtime.version,
        generation: runtime.generation,
        html: rendered.html,
        csp: rendered.csp,
      });
      this.instances.set(instance, {
        instance,
        pluginId: runtime.id,
        viewId: decl.id,
        title: decl.title,
        place: decl.place,
        sessionKey: input.sessionKey,
        ...(input.topic !== undefined ? { topic: input.topic } : {}),
        ...(input.params !== undefined ? { params: input.params } : {}),
        pluginGeneration: runtime.generation,
        lastSeenAt: this.now(),
        inFlight: new Set(),
      });
      return {
        ok: true,
        instance,
        url: `plugin-view/${instance}`,
        plugin: runtime.id,
        view: decl.id,
        title: decl.title,
        place: decl.place,
      };
    }

    const context: Record<string, unknown> = {
      operator: 'owner',
      actor: 'operator',
      pluginId: runtime.id,
      view: decl.id,
      viewId: decl.id,
      ...(input.topic !== undefined ? { topic: input.topic } : {}),
    };

    const opened = await this.invokePluginOpen(session, instance, decl.id, input.params, context);
    if (!opened.ok) return opened;

    const loaded = await this.loadDocument(runtime, decl);
    if (!loaded.ok) {
      this.notifyClose(session, instance, decl.id, 'asset_error');
      return loaded;
    }

    const current = this.getPlugin(input.plugin);
    if (!current || current.state !== 'running' || current.generation !== runtime.generation) {
      return { ok: false, status: 409, code: 'plugin_not_running', error: 'Plugin is no longer running.' };
    }

    this.instances.set(instance, {
      instance,
      pluginId: runtime.id,
      viewId: decl.id,
      title: decl.title,
      place: decl.place,
      sessionKey: input.sessionKey,
      ...(input.topic !== undefined ? { topic: input.topic } : {}),
      ...(input.params !== undefined ? { params: input.params } : {}),
      pluginGeneration: runtime.generation,
      lastSeenAt: this.now(),
      inFlight: new Set(),
    });

    return {
      ok: true,
      instance,
      url: `plugin-view/${instance}`,
      plugin: runtime.id,
      view: decl.id,
      title: decl.title,
      place: decl.place,
    };
  }

  private resolveOpenTarget(
    input: ViewOpenInput
  ):
    | { readonly ok: true; readonly runtime: PluginViewRuntime; readonly session: PluginSession; readonly decl: GatewayPluginView }
    | Extract<ViewOpenResult, { ok: false }> {
    const runtime = this.getPlugin(input.plugin);
    if (!runtime) {
      return { ok: false, status: 404, code: 'unknown_plugin', error: 'Plugin not found.' };
    }
    if (runtime.state !== 'running' || !runtime.session) {
      return { ok: false, status: 409, code: 'plugin_not_running', error: 'Plugin is not running.' };
    }
    if (!runtime.capabilities.includes(UI_VIEWS_CAPABILITY)) {
      return {
        ok: false,
        status: 403,
        code: 'capability_unavailable',
        error: 'Plugin does not have the ui.views capability.',
      };
    }
    const decl = findDeclaredView(runtime.manifest, input.view);
    if (!decl) {
      return { ok: false, status: 404, code: 'unknown_view', error: 'View not found.' };
    }
    if (decl.place === 'topic' && !input.topic) {
      return { ok: false, status: 400, code: 'topic_required', error: 'Topic is required for this view.' };
    }
    return { ok: true, runtime, session: runtime.session, decl };
  }

  private async invokePluginOpen(
    session: PluginSession,
    instance: string,
    viewId: string,
    params: Record<string, unknown> | undefined,
    context: Record<string, unknown>
  ): Promise<{ readonly ok: true } | Extract<ViewOpenResult, { ok: false }>> {
    try {
      await session.request(
        VIEWS_METHODS.open,
        {
          instance,
          view: viewId,
          ...(params !== undefined ? { params } : {}),
          context,
        },
        { timeoutMs: this.rpcTimeoutMs }
      );
      return { ok: true };
    } catch (err) {
      if (err instanceof PluginRpcError) {
        return {
          ok: false,
          status: 422,
          code: 'plugin_rejected',
          error: err.message || 'Plugin rejected opening the view.',
        };
      }
      return {
        ok: false,
        status: 502,
        code: 'plugin_error',
        error: err instanceof Error ? err.message : 'Failed to open view.',
      };
    }
  }

  render(instance: string, sessionKey: string): RenderedViewDocument | undefined {
    const rec = this.getValidInstance(instance, sessionKey);
    if (!rec) return undefined;
    const cached = this.cache.get(`${rec.pluginId}\0${rec.viewId}`);
    if (!cached || cached.generation !== rec.pluginGeneration) return undefined;
    return { html: cached.html, csp: cached.csp };
  }

  heartbeat(instance: string, sessionKey: string): boolean {
    const rec = this.getValidInstance(instance, sessionKey);
    if (!rec) return false;
    rec.lastSeenAt = this.now();
    return true;
  }

  async call(input: ViewCallInput): Promise<ViewCallResult> {
    if (typeof input.method !== 'string' || input.method.length === 0 || input.method.length > 128) {
      return { ok: false, status: 400, code: 'invalid_request', error: 'Invalid view call method.' };
    }
    const rec = this.getValidInstance(input.instance, input.sessionKey);
    if (!rec) {
      return { ok: false, status: 404, code: 'not_found', error: 'View instance not found.' };
    }
    const runtime = this.getPlugin(rec.pluginId);
    if (!runtime || runtime.state !== 'running' || !runtime.session || runtime.generation !== rec.pluginGeneration) {
      return { ok: false, status: 409, code: 'plugin_not_running', error: 'Plugin is not running.' };
    }
    if (rec.inFlight.size >= MAX_VIEW_IN_FLIGHT_CALLS) {
      return {
        ok: false,
        status: 429,
        code: 'too_many_requests',
        error: `Too many in-flight view calls (max ${MAX_VIEW_IN_FLIGHT_CALLS}).`,
      };
    }
    const approvalToken = crypto.randomUUID();
    const context: Record<string, unknown> = {
      operator: 'owner',
      actor: 'operator',
      pluginId: rec.pluginId,
      view: rec.viewId,
      viewId: rec.viewId,
      approvalToken,
      ...(rec.topic !== undefined ? { topic: rec.topic } : {}),
    };
    const rpcParams: Record<string, unknown> = {
      instance: rec.instance,
      view: rec.viewId,
      method: input.method,
      ...(input.params !== undefined ? { params: input.params } : {}),
      context,
    };
    if (jsonByteLength(rpcParams) > MAX_VIEW_MESSAGE_BYTES) {
      return {
        ok: false,
        status: 413,
        code: 'payload_too_large',
        error: `View call payload exceeds the ${MAX_VIEW_MESSAGE_BYTES} byte limit.`,
      };
    }
    const timeoutMs =
      input.timeoutMs !== undefined && Number.isFinite(input.timeoutMs)
        ? Math.max(1, Math.min(MAX_VIEW_CALL_TIMEOUT_MS, Math.floor(input.timeoutMs)))
        : DEFAULT_VIEW_CALL_TIMEOUT_MS;

    this.activeApprovalTokens.set(approvalToken, { pluginId: rec.pluginId, instance: rec.instance });
    try {
      return await this.executeViewCall(runtime.session, rec, input.method, rpcParams, timeoutMs, input.signal);
    } finally {
      this.activeApprovalTokens.delete(approvalToken);
    }
  }

  /** Atomically verifies and consumes a single-use human approval token minted for an in-flight views.call. */
  consumeApprovalToken(pluginId: string, token: string): boolean {
    const entry = this.activeApprovalTokens.get(token);
    if (!entry || entry.pluginId !== pluginId) return false;
    this.activeApprovalTokens.delete(token);
    return true;
  }

  private async executeViewCall(
    session: PluginSession,
    rec: ViewInstanceRecord,
    method: string,
    rpcParams: Record<string, unknown>,
    timeoutMs: number,
    externalSignal: AbortSignal | undefined
  ): Promise<ViewCallResult> {
    const ac = new AbortController();
    rec.inFlight.add(ac);
    rec.lastSeenAt = this.now();
    const onExternalAbort = (): void => {
      if (!ac.signal.aborted) ac.abort(externalSignal?.reason ?? new Error('cancelled'));
    };
    if (externalSignal?.aborted) {
      onExternalAbort();
    } else {
      externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
    }

    const startedAt = this.now();
    try {
      const result = await session.request(VIEWS_METHODS.call, rpcParams, {
        timeoutMs,
        signal: ac.signal,
      });
      if (jsonByteLength(result) > MAX_VIEW_MESSAGE_BYTES) {
        this.auditCall(rec.pluginId, rec.viewId, method, 'payload_too_large', startedAt);
        return {
          ok: false,
          status: 413,
          code: 'payload_too_large',
          error: `View call response exceeds the ${MAX_VIEW_MESSAGE_BYTES} byte limit.`,
        };
      }
      this.auditCall(rec.pluginId, rec.viewId, method, 'ok', startedAt);
      return result !== undefined ? { ok: true, result } : { ok: true };
    } catch (err) {
      return this.mapViewCallError(rec, method, startedAt, ac.signal.aborted, err);
    } finally {
      rec.inFlight.delete(ac);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  }

  private mapViewCallError(
    rec: ViewInstanceRecord,
    method: string,
    startedAt: number,
    aborted: boolean,
    err: unknown
  ): Extract<ViewCallResult, { ok: false }> {
    if (aborted) {
      this.auditCall(rec.pluginId, rec.viewId, method, 'cancelled', startedAt);
      return { ok: false, status: 499, code: 'cancelled', error: 'View call cancelled.' };
    }
    if (err instanceof PluginRpcError) {
      if (err.code === PROTOCOL_ERROR_CODES.REQUEST_TIMEOUT) {
        this.auditCall(rec.pluginId, rec.viewId, method, 'timeout', startedAt);
        return {
          ok: false,
          status: 504,
          code: 'timeout',
          error: err.message || 'View call timed out.',
          rpcCode: err.code,
        };
      }
      if (err.code === PROTOCOL_ERROR_CODES.REQUEST_CANCELLED) {
        this.auditCall(rec.pluginId, rec.viewId, method, 'cancelled', startedAt);
        return {
          ok: false,
          status: 499,
          code: 'cancelled',
          error: err.message || 'View call cancelled.',
          rpcCode: err.code,
        };
      }
      this.auditCall(rec.pluginId, rec.viewId, method, `rpc_error:${err.code}`, startedAt);
      const includeData = err.data !== undefined && jsonByteLength(err.data) <= MAX_VIEW_MESSAGE_BYTES;
      return {
        ok: false,
        status: 422,
        code: 'plugin_error',
        error: err.message || 'Plugin view call failed.',
        rpcCode: err.code,
        ...(includeData ? { data: err.data } : {}),
      };
    }
    this.auditCall(rec.pluginId, rec.viewId, method, 'error', startedAt);
    return {
      ok: false,
      status: 502,
      code: 'plugin_error',
      error: err instanceof Error ? err.message : 'View call failed.',
    };
  }

  private auditCall(pluginId: string, viewId: string, method: string, outcome: string, startedAt: number): void {
    const durationMs = Math.max(0, this.now() - startedAt);
    this.onLog?.(
      `[plugins] views.call plugin=${pluginId} view=${viewId} method=${method} outcome=${outcome} durationMs=${durationMs}`
    );
  }

  emitFromPlugin(pluginId: string, params: Record<string, unknown>): { readonly delivered: number } {
    const parsed = UiEmitParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw new PluginRpcError(PROTOCOL_ERROR_CODES.INVALID_PARAMS, 'Invalid ui.emit parameters.');
    }
    const { instance, view, event, data } = parsed.data;
    if (!instance && !view) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        'ui.emit requires either instance or view.'
      );
    }
    const payloadBytes = jsonByteLength({ event, ...(data !== undefined ? { data } : {}) });
    if (payloadBytes > MAX_VIEW_MESSAGE_BYTES) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        `ui.emit payload exceeds the ${MAX_VIEW_MESSAGE_BYTES} byte limit.`
      );
    }

    this.sweepExpired();
    const targets = this.resolveEmitTargets(pluginId, instance, view);
    for (const rec of targets) {
      this.dispatchViewEvent(rec, event, data);
    }
    return { delivered: targets.length };
  }

  private resolveEmitTargets(
    pluginId: string,
    instance: string | undefined,
    view: string | undefined
  ): ViewInstanceRecord[] {
    if (instance) {
      const rec = this.instances.get(instance);
      const matches = rec && rec.pluginId === pluginId && (!view || rec.viewId === view);
      return matches ? [rec] : [];
    }
    if (!view) return [];
    const targets: ViewInstanceRecord[] = [];
    for (const rec of this.instances.values()) {
      if (rec.pluginId === pluginId && rec.viewId === view) targets.push(rec);
    }
    return targets;
  }

  private dispatchViewEvent(rec: ViewInstanceRecord, event: string, data: unknown): void {
    const message: ViewEventMessage = {
      sessionKey: rec.sessionKey,
      instance: rec.instance,
      plugin: rec.pluginId,
      view: rec.viewId,
      event,
      ...(data !== undefined ? { data } : {}),
    };
    for (const listener of this.eventListeners) {
      try {
        listener(message);
      } catch (err) {
        this.onLog?.(
          `[plugins] ui.emit listener failed for ${rec.viewId}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }

  close(instance: string, sessionKey: string, reason = 'closed'): boolean {
    if (!VIEW_INSTANCE_ID_RE.test(instance)) return false;
    const rec = this.instances.get(instance);
    if (!rec || !sameSessionKey(rec.sessionKey, sessionKey)) return false;
    this.instances.delete(instance);
    abortInstanceCalls(rec, `view closed (${reason})`);
    this.notifyInstanceRemoved(rec, reason);
    const runtime = this.getPlugin(rec.pluginId);
    if (runtime?.session && runtime.generation === rec.pluginGeneration) {
      this.notifyClose(runtime.session, rec.instance, rec.viewId, reason);
    }
    return true;
  }

  closeForSession(sessionKey: string, reason = 'logout'): number {
    let closed = 0;
    for (const [id, rec] of this.instances) {
      if (!sameSessionKey(rec.sessionKey, sessionKey)) continue;
      this.instances.delete(id);
      abortInstanceCalls(rec, `session closed (${reason})`);
      this.notifyInstanceRemoved(rec, reason);
      closed += 1;
      const runtime = this.getPlugin(rec.pluginId);
      if (runtime?.session && runtime.generation === rec.pluginGeneration) {
        this.notifyClose(runtime.session, rec.instance, rec.viewId, reason);
      }
    }
    return closed;
  }

  invalidatePlugin(pluginId: string, reason = 'plugin_stopped'): number {
    for (const key of [...this.cache.keys()]) {
      if (key.startsWith(`${pluginId}\0`)) this.cache.delete(key);
    }
    let closed = 0;
    const runtime = this.getPlugin(pluginId);
    for (const [id, rec] of this.instances) {
      if (rec.pluginId !== pluginId) continue;
      this.instances.delete(id);
      abortInstanceCalls(rec, `plugin invalidated (${reason})`);
      this.notifyInstanceRemoved(rec, reason);
      closed += 1;
      if (runtime?.session && runtime.generation === rec.pluginGeneration) {
        this.notifyClose(runtime.session, rec.instance, rec.viewId, reason);
      }
    }
    return closed;
  }

  sweepExpired(): number {
    const now = this.now();
    let expired = 0;
    for (const [id, rec] of this.instances) {
      if (now - rec.lastSeenAt <= this.heartbeatTimeoutMs) continue;
      this.instances.delete(id);
      abortInstanceCalls(rec, 'view expired');
      this.notifyInstanceRemoved(rec, 'expired');
      expired += 1;
      const runtime = this.getPlugin(rec.pluginId);
      if (runtime?.session && runtime.generation === rec.pluginGeneration) {
        this.notifyClose(runtime.session, rec.instance, rec.viewId, 'expired');
      }
    }
    return expired;
  }

  getInstance(instance: string): ViewInstanceSnapshot | undefined {
    const rec = this.instances.get(instance);
    if (!rec) return undefined;
    if (this.now() - rec.lastSeenAt > this.heartbeatTimeoutMs) {
      this.sweepExpired();
      return undefined;
    }
    return { ...rec };
  }

  listInstances(pluginId?: string): ViewInstanceSnapshot[] {
    this.sweepExpired();
    const out: ViewInstanceSnapshot[] = [];
    for (const rec of this.instances.values()) {
      if (pluginId !== undefined && rec.pluginId !== pluginId) continue;
      out.push({ ...rec });
    }
    return out;
  }

  private getValidInstance(instance: string, sessionKey: string): ViewInstanceRecord | undefined {
    if (!VIEW_INSTANCE_ID_RE.test(instance)) return undefined;
    const rec = this.instances.get(instance);
    if (!rec) return undefined;
    if (this.now() - rec.lastSeenAt > this.heartbeatTimeoutMs) {
      this.instances.delete(instance);
      abortInstanceCalls(rec, 'view expired');
      this.notifyInstanceRemoved(rec, 'expired');
      const rt = this.getPlugin(rec.pluginId);
      if (rt?.session && rt.generation === rec.pluginGeneration) {
        this.notifyClose(rt.session, rec.instance, rec.viewId, 'expired');
      }
      return undefined;
    }
    if (!sameSessionKey(rec.sessionKey, sessionKey)) return undefined;
    const runtime = this.getPlugin(rec.pluginId);
    if (!runtime || runtime.state !== 'running' || runtime.generation !== rec.pluginGeneration) {
      return undefined;
    }
    return rec;
  }

  private notifyInstanceRemoved(rec: ViewInstanceRecord, reason: string): void {
    for (const listener of this.removedListeners) {
      try {
        listener({
          instance: rec.instance,
          pluginId: rec.pluginId,
          sessionKey: rec.sessionKey,
          reason,
        });
      } catch (err) {
        this.onLog?.(
          `[plugins] view removed listener error: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }

  private async loadDocument(
    runtime: PluginViewRuntime,
    decl: GatewayPluginView
  ): Promise<{ readonly ok: true; readonly doc: CachedViewDocument } | Extract<ViewOpenResult, { ok: false }>> {
    const cacheKey = `${runtime.id}\0${decl.id}`;
    const existing = this.cache.get(cacheKey);
    if (existing && existing.generation === runtime.generation && existing.version === runtime.version) {
      return { ok: true, doc: existing };
    }
    const session = runtime.session;
    if (!session) {
      return { ok: false, status: 409, code: 'plugin_not_running', error: 'Plugin is not running.' };
    }

    try {
      let uiCss = '';
      let uiJs = '';
      if (decl.ui !== undefined) {
        const uiAssets = this.getUiAssets(decl.ui);
        if (!uiAssets) {
          return {
            ok: false,
            status: 503,
            code: 'asset_invalid',
            error: 'Gateway web UI component assets are not built.',
          };
        }
        uiCss = uiAssets.css;
        uiJs = uiAssets.js;
      }
      const budget = { remaining: MAX_VIEW_TOTAL_BYTES };
      const html = await this.fetchPart(session, decl.id, 'html', budget);
      const js = await this.fetchPart(session, decl.id, 'js', budget);
      const css = await this.fetchPart(session, decl.id, 'css', budget);
      const rendered = buildViewDocument({ title: decl.title, html, css, js, uiCss, uiJs });
      const cached: CachedViewDocument = {
        version: runtime.version,
        generation: runtime.generation,
        html: rendered.html,
        csp: rendered.csp,
      };
      this.cache.set(cacheKey, cached);
      return { ok: true, doc: cached };
    } catch (err) {
      if (err instanceof ViewAssetError) {
        const status = err.code === 'asset_too_large' ? 413 : 422;
        return { ok: false, status, code: err.code, error: err.message };
      }
      return {
        ok: false,
        status: 502,
        code: 'plugin_error',
        error: err instanceof Error ? err.message : 'Failed to load view assets.',
      };
    }
  }

  private async fetchPart(
    session: PluginSession,
    view: string,
    part: ViewAssetPart,
    budget: { remaining: number }
  ): Promise<string> {
    const chunks: string[] = [];
    let offset = 0;

    for (;;) {
      const raw = await session.request(
        VIEWS_METHODS.asset,
        { view, part, offset },
        { timeoutMs: this.rpcTimeoutMs }
      );
      const parsed = ViewAssetResponseSchema.safeParse(raw);
      if (!parsed.success) {
        throw new ViewAssetError('asset_invalid', `Invalid views.asset response for ${part}.`);
      }
      const { text, next } = parsed.data;
      const chunkBytes = Buffer.byteLength(text, 'utf8');
      if (chunkBytes > MAX_VIEW_ASSET_CHUNK_BYTES) {
        throw new ViewAssetError(
          'asset_invalid',
          `View asset chunk for ${part} exceeds ${MAX_VIEW_ASSET_CHUNK_BYTES} bytes.`
        );
      }
      budget.remaining -= chunkBytes;
      if (budget.remaining < 0) {
        throw new ViewAssetError(
          'asset_too_large',
          `View assets exceed the ${MAX_VIEW_TOTAL_BYTES} byte (5 MiB) limit.`
        );
      }
      chunks.push(text);
      if (next === undefined) break;
      if (next <= offset) {
        throw new ViewAssetError('asset_invalid', `Invalid views.asset next offset for ${part}.`);
      }
      offset = next;
    }

    return chunks.join('');
  }

  private notifyClose(session: PluginSession, instance: string, view: string, reason: string): void {
    try {
      session.notify(VIEWS_METHODS.close, { instance, view, reason });
    } catch (err) {
      this.onLog?.(
        `[plugins] views.close notify failed for ${view}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
}
