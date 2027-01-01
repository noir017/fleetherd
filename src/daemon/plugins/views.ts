import crypto from 'node:crypto';
import { z } from 'zod';
import type { LocalizedText } from '../../core/localized-text.js';
import type { PluginCapabilityRegistry } from './capabilities.js';
import type { GatewayPluginManifest, GatewayPluginView } from './manifest.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';
import type { PluginSession } from './session.js';
import { confineGlobalSelectors, viewScope } from './view-css.js';

export const UI_VIEWS_CAPABILITY = 'ui.views';
export const UI_EMIT_METHOD = 'ui.emit';

export const VIEWS_METHODS = {
  asset: 'views.asset',
  open: 'views.open',
  close: 'views.close',
  call: 'views.call',
} as const;

export const VIEW_ASSET_PARTS = ['html', 'js', 'css', 'file'] as const;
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
/** One file of a view's code beside its entry: a chunk its script imports, by the name the plugin's build gave it. */
export const VIEW_ASSET_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(?:js|css)$/;
const VIEW_ASSET_DIR_RE = /^[A-Za-z0-9_-]{22}$/;
export const VIEW_ASSET_PATH_PREFIX = 'api/gateway-plugins/views/assets/';
const ENTRY_JS = 'index.js';
const ENTRY_CSS = 'index.css';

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
  | 'ui_unsupported'
  | 'plugin_rejected'
  | 'asset_too_large'
  | 'asset_invalid'
  | 'plugin_error';

export type ViewPlace = GatewayPluginView['place'];

/** What the page loads to run a view: its markup inline, its script and stylesheet by content-hashed address. */
export interface ViewAssetsDescriptor {
  readonly html: string;
  readonly js?: string;
  readonly css?: string;
}

export interface ViewAssetFile {
  readonly name: string;
  readonly type: 'js' | 'css';
  readonly body: Buffer;
}

export type ViewOpenResult =
  | {
      readonly ok: true;
      readonly instance: string;
      readonly plugin: string;
      readonly view: string;
      readonly title: LocalizedText;
      readonly place: ViewPlace;
      readonly assets: ViewAssetsDescriptor;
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

export interface ViewInstanceSnapshot {
  readonly instance: string;
  readonly pluginId: string;
  readonly viewId: string;
  readonly title: LocalizedText;
  readonly place: ViewPlace;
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

/** A view's code as served: entry, stylesheet and the chunks fetched so far, under one content-hashed directory. */
interface ViewAssetDir {
  readonly viewId: string;
  readonly files: Map<string, ViewAssetFile>;
  readonly pending: Map<string, Promise<ViewAssetFile | undefined>>;
}

interface CachedViewAssets {
  readonly version: string;
  readonly generation: number;
  readonly descriptor: ViewAssetsDescriptor;
}

interface ViewInstanceRecord {
  readonly instance: string;
  readonly pluginId: string;
  readonly viewId: string;
  readonly title: LocalizedText;
  readonly place: ViewPlace;
  readonly sessionKey: string;
  readonly topic?: string;
  readonly params?: Record<string, unknown>;
  readonly pluginGeneration: number;
  lastSeenAt: number;
  readonly inFlight: Set<AbortController>;
}

export class ViewAssetError extends Error {
  readonly code: 'asset_too_large' | 'asset_invalid';
  constructor(code: 'asset_too_large' | 'asset_invalid', message: string) {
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

function sameSessionKey(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function unsupportedUiVersionMessage(required: number, supported: number = SUPPORTED_PLUGIN_UI_VERSION): string {
  return `这个插件要的界面版本比网关新，请升级网关（需要 v${required}，当前最高 v${supported}）。This plugin requires UI v${required}, newer than this gateway supports (v${supported}); please upgrade the gateway.`;
}

function findDeclaredView(
  manifest: GatewayPluginManifest,
  viewId: string
): GatewayPluginView | undefined {
  return manifest.contributes?.views?.find((v) => v.id === viewId);
}

export class PluginViewManager {
  private readonly getPlugin: (pluginId: string) => PluginViewRuntime | undefined;
  private readonly now: () => number;
  private readonly rpcTimeoutMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly onLog: ((message: string) => void) | undefined;
  private readonly cache = new Map<string, CachedViewAssets>();
  private readonly bundles = new Map<string, { readonly generation: number; readonly dirs: Map<string, ViewAssetDir> }>();
  private readonly instances = new Map<string, ViewInstanceRecord>();
  private readonly eventListeners = new Set<ViewEventListener>();
  private readonly activeApprovalTokens = new Map<string, { readonly pluginId: string; readonly instance: string }>();
  private readonly removedListeners = new Set<ViewInstanceRemovedListener>();
  private sweepTimer: ReturnType<typeof setInterval> | undefined;

  constructor(options: PluginViewManagerOptions) {
    this.getPlugin = options.getPlugin;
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
    this.bundles.clear();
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

    if (decl.ui !== undefined && decl.ui > SUPPORTED_PLUGIN_UI_VERSION) {
      return { ok: false, status: 422, code: 'ui_unsupported', error: unsupportedUiVersionMessage(decl.ui) };
    }
    const instance = crypto.randomBytes(32).toString('hex');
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

    const loaded = await this.loadAssets(runtime, decl);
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
      plugin: runtime.id,
      view: decl.id,
      title: decl.title,
      place: decl.place,
      assets: loaded.assets.descriptor,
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

  /**
   * A file of a running plugin's view code, by the path `open` gave out: `<dir>/index.js`, `<dir>/index.css`,
   * or a chunk beside them, fetched from the plugin the first time it is asked for. `<dir>` hashes the
   * entry and stylesheet, and a chunk's name is in the entry's text, so a changed chunk is a new directory.
   */
  async asset(pluginId: string, path: string): Promise<ViewAssetFile | undefined> {
    const slash = path.indexOf('/');
    const dirName = path.slice(0, slash);
    const name = path.slice(slash + 1);
    if (slash <= 0 || !VIEW_ASSET_DIR_RE.test(dirName) || !VIEW_ASSET_FILE_RE.test(name)) return undefined;
    const runtime = this.getPlugin(pluginId);
    if (!runtime || runtime.state !== 'running' || !runtime.session) return undefined;
    const bundle = this.bundles.get(pluginId);
    const dir = bundle && bundle.generation === runtime.generation ? bundle.dirs.get(dirName) : undefined;
    if (!dir) return undefined;
    const kept = dir.files.get(name);
    if (kept) return kept;
    let pending = dir.pending.get(name);
    if (!pending) {
      pending = this.fetchChunk(runtime.session, pluginId, dir.viewId, name).finally(() => dir.pending.delete(name));
      dir.pending.set(name, pending);
    }
    const file = await pending;
    if (file && this.bundles.get(pluginId) === bundle) dir.files.set(name, file);
    return file;
  }

  private async fetchChunk(session: PluginSession, pluginId: string, viewId: string, name: string): Promise<ViewAssetFile | undefined> {
    try {
      const text = await this.fetchPart(session, viewId, 'file', { remaining: MAX_VIEW_TOTAL_BYTES }, name);
      if (text.length === 0) return undefined;
      const type = name.endsWith('.css') ? 'css' : 'js';
      const body = type === 'css' ? confineGlobalSelectors(text, viewScope(pluginId)) : text;
      return { name, type, body: Buffer.from(body, 'utf8') };
    } catch (err) {
      this.onLog?.(`[plugins] views.asset file ${name} for ${viewId} failed: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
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
    this.bundles.delete(pluginId);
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

  private async loadAssets(
    runtime: PluginViewRuntime,
    decl: GatewayPluginView
  ): Promise<{ readonly ok: true; readonly assets: CachedViewAssets } | Extract<ViewOpenResult, { ok: false }>> {
    const cacheKey = `${runtime.id}\0${decl.id}`;
    const existing = this.cache.get(cacheKey);
    if (existing && existing.generation === runtime.generation && existing.version === runtime.version) {
      return { ok: true, assets: existing };
    }
    const session = runtime.session;
    if (!session) {
      return { ok: false, status: 409, code: 'plugin_not_running', error: 'Plugin is not running.' };
    }

    try {
      const budget = { remaining: MAX_VIEW_TOTAL_BYTES };
      const html = await this.fetchPart(session, decl.id, 'html', budget);
      const js = await this.fetchPart(session, decl.id, 'js', budget);
      const css = await this.fetchPart(session, decl.id, 'css', budget);
      const descriptor = this.keepBundle(runtime, decl.id, html, js, css);
      const cached: CachedViewAssets = { version: runtime.version, generation: runtime.generation, descriptor };
      this.cache.set(cacheKey, cached);
      return { ok: true, assets: cached };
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

  /** Keep a view's entry and stylesheet under a directory named by their hash; views with equal code share it. */
  private keepBundle(runtime: PluginViewRuntime, viewId: string, html: string, js: string, css: string): ViewAssetsDescriptor {
    let bundle = this.bundles.get(runtime.id);
    if (!bundle || bundle.generation !== runtime.generation) {
      bundle = { generation: runtime.generation, dirs: new Map() };
      this.bundles.set(runtime.id, bundle);
    }
    const dirName = crypto.createHash('sha256').update(js).update('\0').update(css).digest('base64url').slice(0, 22);
    let dir = bundle.dirs.get(dirName);
    if (!dir) {
      dir = { viewId, files: new Map(), pending: new Map() };
      if (js.length > 0) dir.files.set(ENTRY_JS, { name: ENTRY_JS, type: 'js', body: Buffer.from(js, 'utf8') });
      if (css.length > 0) {
        const confined = confineGlobalSelectors(css, viewScope(runtime.id));
        dir.files.set(ENTRY_CSS, { name: ENTRY_CSS, type: 'css', body: Buffer.from(confined, 'utf8') });
      }
      bundle.dirs.set(dirName, dir);
    }
    const base = `${VIEW_ASSET_PATH_PREFIX}${encodeURIComponent(runtime.id)}/${dirName}/`;
    return {
      html,
      ...(js.length > 0 ? { js: `${base}${ENTRY_JS}` } : {}),
      ...(css.length > 0 ? { css: `${base}${ENTRY_CSS}` } : {}),
    };
  }

  private async fetchPart(
    session: PluginSession,
    view: string,
    part: ViewAssetPart,
    budget: { remaining: number },
    name?: string
  ): Promise<string> {
    const chunks: string[] = [];
    let offset = 0;

    for (;;) {
      const raw = await session.request(
        VIEWS_METHODS.asset,
        { view, part, offset, ...(name !== undefined ? { name } : {}) },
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
