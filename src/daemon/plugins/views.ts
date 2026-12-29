import crypto from 'node:crypto';
import { z } from 'zod';
import type { PluginCapabilityRegistry } from './capabilities.js';
import type { GatewayPluginManifest, GatewayPluginView } from './manifest.js';
import { PluginRpcError } from './rpc.js';
import type { PluginSession } from './session.js';

export const UI_VIEWS_CAPABILITY = 'ui.views';

export const VIEWS_METHODS = {
  asset: 'views.asset',
  open: 'views.open',
  close: 'views.close',
} as const;

export const VIEW_ASSET_PARTS = ['html', 'js', 'css'] as const;
export type ViewAssetPart = (typeof VIEW_ASSET_PARTS)[number];

export const MAX_VIEW_ASSET_CHUNK_BYTES = 256 * 1024;
export const MAX_VIEW_TOTAL_BYTES = 5 * 1024 * 1024;
export const VIEW_HEARTBEAT_TIMEOUT_MS = 10 * 60 * 1000;
export const VIEW_SWEEP_INTERVAL_MS = 30 * 1000;
export const VIEW_INSTANCE_ID_RE = /^[0-9a-f]{64}$/;
export const DEFAULT_VIEW_RPC_TIMEOUT_MS = 10_000;

const FORBIDDEN_SCRIPT_CLOSE_RE = /<\/script/i;
const FORBIDDEN_STYLE_CLOSE_RE = /<\/style/i;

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
}

export class ViewAssetError extends Error {
  readonly code: 'asset_too_large' | 'asset_unsafe' | 'asset_invalid';
  constructor(code: 'asset_too_large' | 'asset_unsafe' | 'asset_invalid', message: string) {
    super(message);
    this.name = 'ViewAssetError';
    this.code = code;
  }
}

export function registerUiViewsCapability(registry: PluginCapabilityRegistry): void {
  registry.register({
    name: UI_VIEWS_CAPABILITY,
    methods: {},
  });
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

export function buildViewDocument(input: {
  readonly title: string;
  readonly html: string;
  readonly css: string;
  readonly js: string;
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
  if (FORBIDDEN_SCRIPT_CLOSE_RE.test(input.js)) {
    throw new ViewAssetError('asset_unsafe', 'View script must not contain "</script".');
  }
  if (FORBIDDEN_STYLE_CLOSE_RE.test(input.css)) {
    throw new ViewAssetError('asset_unsafe', 'View stylesheet must not contain "</style".');
  }

  const jsHash =
    input.js.length > 0
      ? crypto.createHash('sha256').update(input.js, 'utf8').digest('base64')
      : null;
  const scriptSrc = jsHash ? `'sha256-${jsHash}'` : "'none'";
  const csp = [
    "default-src 'none'",
    `script-src ${scriptSrc}`,
    "style-src 'unsafe-inline'",
    'img-src data: blob:',
    'font-src data:',
    "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'self'",
    'sandbox allow-scripts allow-forms',
  ].join('; ');

  const styleTag = input.css.length > 0 ? `\n<style>${input.css}</style>` : '';
  const scriptTag = input.js.length > 0 ? `\n<script>${input.js}</script>` : '';
  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(input.title)}</title>${styleTag}
</head>
<body>
${input.html}${scriptTag}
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
  private readonly now: () => number;
  private readonly rpcTimeoutMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly onLog: ((message: string) => void) | undefined;
  private readonly cache = new Map<string, CachedViewDocument>();
  private readonly instances = new Map<string, ViewInstanceRecord>();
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
    this.instances.clear();
    this.cache.clear();
  }

  async open(input: ViewOpenInput): Promise<ViewOpenResult> {
    const target = this.resolveOpenTarget(input);
    if (!target.ok) return target;
    const { runtime, session, decl } = target;

    const instance = crypto.randomBytes(32).toString('hex');
    const context: Record<string, unknown> = {
      actor: 'operator',
      pluginId: runtime.id,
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

  close(instance: string, sessionKey: string, reason = 'closed'): boolean {
    if (!VIEW_INSTANCE_ID_RE.test(instance)) return false;
    const rec = this.instances.get(instance);
    if (!rec || !sameSessionKey(rec.sessionKey, sessionKey)) return false;
    this.instances.delete(instance);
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
      const budget = { remaining: MAX_VIEW_TOTAL_BYTES };
      const html = await this.fetchPart(session, decl.id, 'html', budget);
      const js = await this.fetchPart(session, decl.id, 'js', budget);
      const css = await this.fetchPart(session, decl.id, 'css', budget);
      const rendered = buildViewDocument({ title: decl.title, html, css, js });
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
