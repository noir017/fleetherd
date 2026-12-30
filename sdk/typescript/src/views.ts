import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ERROR_CODES } from './constants.js';
import { ProtocolError } from './error.js';
import type { Plugin, RequestContext, RequestOptions } from './plugin.js';

/** Capability name required for plugin views in the web UI. */
export const UI_VIEWS_CAPABILITY = 'ui.views' as const;

/** JSON-RPC method name for loading view assets in chunks. */
export const VIEWS_ASSET_METHOD = 'views.asset' as const;

/** JSON-RPC method name sent by the gateway when opening a view instance. */
export const VIEWS_OPEN_METHOD = 'views.open' as const;

/** JSON-RPC notification name sent by the gateway when closing a view instance. */
export const VIEWS_CLOSE_METHOD = 'views.close' as const;

/** JSON-RPC method name forwarded by the gateway when a view invokes a plugin method. */
export const VIEWS_CALL_METHOD = 'views.call' as const;

/** JSON-RPC method name sent by a plugin to push an event to open view instances. */
export const UI_EMIT_METHOD = 'ui.emit' as const;

/** Maximum UTF-8 byte length of one `views.asset` chunk (256 KiB). */
export const VIEW_ASSET_CHUNK_BYTES = 256 * 1024;

/** Asset part name of a declared view; `file` is a chunk beside `index.js`, named by `name`. */
export type ViewAssetPart = 'html' | 'js' | 'css' | 'file';

/** Request parameters sent by the gateway for `views.asset`. */
export interface ViewAssetRequest {
  readonly view: string;
  readonly part: ViewAssetPart;
  readonly offset: number;
  readonly name?: string;
}

/** Response returned by a plugin for `views.asset`. */
export interface ViewAssetResponse {
  readonly text: string;
  readonly next?: number;
}

/** Gateway-minted context supplied on `views.open`. */
export interface ViewContext {
  readonly operator: string;
  readonly actor?: string;
  readonly pluginId?: string;
  readonly topic?: string;
  readonly view: string;
  readonly approvalToken?: string;
}

/** Request parameters sent by the gateway for `views.open`. */
export interface ViewOpenRequest {
  readonly instance: string;
  readonly view: string;
  readonly params?: Record<string, unknown>;
  readonly context: ViewContext;
}

/** Notification parameters sent by the gateway for `views.close`. */
export interface ViewCloseNotification {
  readonly instance: string;
  readonly view: string;
  readonly reason: string;
}

/** Request parameters sent by the gateway for `views.call`. */
export interface ViewCallRequest {
  readonly instance: string;
  readonly view: string;
  readonly method: string;
  readonly params?: unknown;
  readonly context: ViewContext;
}

/** Handler signature for {@link handleViewCall}. */
export type ViewCallHandler = (
  req: ViewCallRequest,
  ctx: RequestContext,
) => unknown | Promise<unknown>;

/** Request parameters sent by a plugin for `ui.emit`. */
export interface UiEmitParams {
  readonly instance?: string;
  readonly view?: string;
  readonly event: string;
  readonly data?: unknown;
}

/** Response returned by the gateway for `ui.emit`. */
export interface UiEmitResult {
  readonly delivered: number;
}

/** Options for {@link serveViewsDir}. */
export interface ServeViewsOptions {
  readonly chunkBytes?: number;
  /** The directory a view's files are in, for views that share one bundle; a view not listed uses its own id. */
  readonly dirs?: Readonly<Record<string, string>>;
}

const VIEW_ID_RE = /^[a-z][a-z0-9-]{0,40}$/;
/** One file name, no directory: what a bundler names a chunk. */
const VIEW_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(?:js|css)$/;

function partFileName(req: ViewAssetRequest): string {
  if (req.part === 'html') return 'index.html';
  if (req.part === 'js') return 'index.js';
  if (req.part === 'css') return 'index.css';
  return req.name ?? '';
}

function isViewAssetPart(value: unknown): value is ViewAssetPart {
  return value === 'html' || value === 'js' || value === 'css' || value === 'file';
}

/** Slices a UTF-8 buffer at a byte offset without splitting multi-byte characters. */
export function sliceUtf8AssetChunk(buf: Buffer, offset: number, chunkBytes = VIEW_ASSET_CHUNK_BYTES): ViewAssetResponse {
  const limit = Math.max(4, Math.min(VIEW_ASSET_CHUNK_BYTES, Math.floor(chunkBytes)));
  if (offset >= buf.length) {
    return { text: '' };
  }
  let end = offset + limit;
  if (end >= buf.length) {
    return { text: buf.subarray(offset).toString('utf8') };
  }
  while (end > offset && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  if (end === offset) {
    end = Math.min(buf.length, offset + 4);
  }
  return {
    text: buf.subarray(offset, end).toString('utf8'),
    next: end,
  };
}

/** Parses and validates a `views.asset` request payload. */
export function parseViewAssetRequest(raw: unknown): ViewAssetRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, 'views.asset params must be an object');
  }
  const rec = raw as Record<string, unknown>;
  if (typeof rec.view !== 'string' || !VIEW_ID_RE.test(rec.view)) {
    throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, 'invalid view id');
  }
  if (!isViewAssetPart(rec.part)) {
    throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, 'invalid view part');
  }
  if (typeof rec.offset !== 'number' || !Number.isInteger(rec.offset) || rec.offset < 0) {
    throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, 'offset must be a non-negative integer');
  }
  if (rec.part === 'file') {
    if (typeof rec.name !== 'string' || !VIEW_FILE_RE.test(rec.name)) {
      throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, 'invalid view file name');
    }
    return { view: rec.view, part: rec.part, offset: rec.offset, name: rec.name };
  }
  return { view: rec.view, part: rec.part, offset: rec.offset };
}

/**
 * Registers a `views.asset` handler on `plugin` that serves `<viewId>/index.{html,js,css}` and the
 * chunks beside them from `dir`, automatically chunking responses to <= 256 KiB UTF-8 boundaries.
 */
export function serveViewsDir(plugin: Plugin, dir: string, options: ServeViewsOptions = {}): void {
  const chunkBytes = options.chunkBytes ?? VIEW_ASSET_CHUNK_BYTES;
  plugin.handle(VIEWS_ASSET_METHOD, async (rawParams) => {
    const req = parseViewAssetRequest(rawParams);
    const filePath = join(dir, options.dirs?.[req.view] ?? req.view, partFileName(req));
    try {
      const buf = await readFile(filePath);
      return sliceUtf8AssetChunk(buf, req.offset, chunkBytes);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') {
        if (req.part !== 'file') return { text: '' };
        throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, `view "${req.view}" has no file ${req.name}`);
      }
      throw new ProtocolError(
        ERROR_CODES.INTERNAL_ERROR,
        `failed to read view asset: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  });
}

/** Parses and validates a `views.call` request payload. */
export function parseViewCallRequest(raw: unknown): ViewCallRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, 'views.call params must be an object');
  }
  const rec = raw as Record<string, unknown>;
  if (typeof rec.instance !== 'string' || !rec.instance) {
    throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, 'views.call requires instance');
  }
  if (typeof rec.view !== 'string' || !rec.view) {
    throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, 'views.call requires view');
  }
  if (typeof rec.method !== 'string' || !rec.method) {
    throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, 'views.call requires method');
  }
  if (!rec.context || typeof rec.context !== 'object' || Array.isArray(rec.context)) {
    throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, 'views.call requires context');
  }
  return {
    instance: rec.instance,
    view: rec.view,
    method: rec.method,
    ...(rec.params !== undefined ? { params: rec.params } : {}),
    context: rec.context as ViewContext,
  };
}

/** Registers a `views.call` handler on `plugin` receiving parsed request and gateway-minted context. */
export function handleViewCall(plugin: Plugin, handler: ViewCallHandler): void {
  plugin.handle(VIEWS_CALL_METHOD, (rawParams, ctx) => handler(parseViewCallRequest(rawParams), ctx));
}

/** Pushes an event (`ui.emit`) from the plugin to one view instance or all open instances of a view. */
export async function emitViewEvent(
  plugin: Plugin,
  params: UiEmitParams,
  options?: RequestOptions,
): Promise<UiEmitResult> {
  if (!params.instance && !params.view) {
    throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, 'ui.emit requires either instance or view');
  }
  if (!params.event) {
    throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, 'ui.emit requires event');
  }
  const payload: Record<string, unknown> = { event: params.event };
  if (params.instance !== undefined) payload.instance = params.instance;
  if (params.view !== undefined) payload.view = params.view;
  if (params.data !== undefined) payload.data = params.data;
  const raw = (await plugin.request(UI_EMIT_METHOD, payload, options)) as
    | { readonly delivered?: unknown }
    | undefined;
  return { delivered: typeof raw?.delivered === 'number' ? raw.delivered : 0 };
}
