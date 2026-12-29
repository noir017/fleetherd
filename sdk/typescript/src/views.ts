import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ERROR_CODES } from './constants.js';
import { ProtocolError } from './error.js';
import type { Plugin } from './plugin.js';

/** Capability name required for isolated plugin views. */
export const UI_VIEWS_CAPABILITY = 'ui.views' as const;

/** JSON-RPC method name for loading view assets in chunks. */
export const VIEWS_ASSET_METHOD = 'views.asset' as const;

/** JSON-RPC method name sent by the gateway when opening a view instance. */
export const VIEWS_OPEN_METHOD = 'views.open' as const;

/** JSON-RPC notification name sent by the gateway when closing a view instance. */
export const VIEWS_CLOSE_METHOD = 'views.close' as const;

/** Maximum UTF-8 byte length of one `views.asset` chunk (256 KiB). */
export const VIEW_ASSET_CHUNK_BYTES = 256 * 1024;

/** Asset part name of a declared view. */
export type ViewAssetPart = 'html' | 'js' | 'css';

/** Request parameters sent by the gateway for `views.asset`. */
export interface ViewAssetRequest {
  readonly view: string;
  readonly part: ViewAssetPart;
  readonly offset: number;
}

/** Response returned by a plugin for `views.asset`. */
export interface ViewAssetResponse {
  readonly text: string;
  readonly next?: number;
}

/** Gateway-minted context supplied on `views.open`. */
export interface ViewContext {
  readonly operator: string;
  readonly topic?: string;
  readonly view: string;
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

/** Options for {@link serveViewsDir}. */
export interface ServeViewsOptions {
  readonly chunkBytes?: number;
}

const VIEW_ID_RE = /^[a-z][a-z0-9-]{0,40}$/;

function partFileName(part: ViewAssetPart): string {
  if (part === 'html') return 'index.html';
  if (part === 'js') return 'index.js';
  return 'index.css';
}

function isViewAssetPart(value: unknown): value is ViewAssetPart {
  return value === 'html' || value === 'js' || value === 'css';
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
  return { view: rec.view, part: rec.part, offset: rec.offset };
}

/**
 * Registers a `views.asset` handler on `plugin` that serves `<viewId>/index.{html,js,css}`
 * from `dir`, automatically chunking responses to <= 256 KiB UTF-8 boundaries.
 */
export function serveViewsDir(plugin: Plugin, dir: string, options: ServeViewsOptions = {}): void {
  const chunkBytes = options.chunkBytes ?? VIEW_ASSET_CHUNK_BYTES;
  plugin.handle(VIEWS_ASSET_METHOD, async (rawParams) => {
    const req = parseViewAssetRequest(rawParams);
    const filePath = join(dir, req.view, partFileName(req.part));
    try {
      const buf = await readFile(filePath);
      return sliceUtf8AssetChunk(buf, req.offset, chunkBytes);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') {
        if (req.part !== 'html') return { text: '' };
        throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, `view "${req.view}" is missing index.html`);
      }
      throw new ProtocolError(
        ERROR_CODES.INTERNAL_ERROR,
        `failed to read view asset: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  });
}
