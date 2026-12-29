import type { Duplex } from 'node:stream';
import { ERROR_CODES } from './constants.js';
import { ProtocolError } from './error.js';
import { dialDataChannel, type DataChannelDialOptions } from './hosts.js';
import type { Plugin, RequestContext } from './plugin.js';
import type { ViewContext } from './views.js';

/** JSON-RPC method name sent by the gateway to negotiate a bounded view data stream. */
export const VIEWS_STREAM_METHOD = 'views.stream' as const;

/** Hard ceiling for a single length-prefixed binary frame (16 MiB). */
export const MAX_VIEW_STREAM_FRAME_BYTES = 16 * 1024 * 1024;

export type ViewStreamMode = 'duplex' | 'download';
export type ViewStreamDropPolicy = 'none' | 'drop-oldest';

export interface ViewStreamRequest {
  readonly instance: string;
  readonly view: string;
  readonly streamId: string;
  readonly purpose: string;
  readonly mode: ViewStreamMode;
  readonly channel: string;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly context: ViewContext;
}

export interface ViewStreamResponse {
  readonly ok: boolean;
  readonly filename?: string;
  readonly contentType?: string;
  readonly maxBytes?: number;
  readonly maxFrameBytes?: number;
  readonly dropPolicy?: ViewStreamDropPolicy;
}

export type ViewStreamHandler = (
  req: ViewStreamRequest,
  ctx: RequestContext
) => Promise<ViewStreamResponse> | ViewStreamResponse;

export function encodeViewStreamFrame(
  payload: Uint8Array,
  maxFrameBytes = MAX_VIEW_STREAM_FRAME_BYTES
): Buffer {
  if (payload.byteLength > maxFrameBytes) {
    throw new RangeError(`view stream frame exceeds limit (${payload.byteLength} > ${maxFrameBytes})`);
  }
  const out = Buffer.allocUnsafe(4 + payload.byteLength);
  out.writeUInt32BE(payload.byteLength, 0);
  if (payload.byteLength > 0) {
    Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).copy(out, 4);
  }
  return out;
}

export class ViewStreamFrameDecoder {
  private readonly maxFrameBytes: number;
  private buf: Buffer = Buffer.alloc(0);

  constructor(maxFrameBytes = MAX_VIEW_STREAM_FRAME_BYTES) {
    this.maxFrameBytes = maxFrameBytes;
  }

  push(chunk: Buffer): Buffer[] {
    if (chunk.length > 0) {
      this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    }
    const frames: Buffer[] = [];
    let offset = 0;
    while (this.buf.length - offset >= 4) {
      const len = this.buf.readUInt32BE(offset);
      if (len > this.maxFrameBytes) {
        this.buf = Buffer.alloc(0);
        throw new RangeError(`view stream frame length ${len} exceeds cap ${this.maxFrameBytes}`);
      }
      if (this.buf.length - offset - 4 < len) break;
      frames.push(Buffer.from(this.buf.subarray(offset + 4, offset + 4 + len)));
      offset += 4 + len;
    }
    if (offset > 0) {
      this.buf = offset >= this.buf.length ? Buffer.alloc(0) : Buffer.from(this.buf.subarray(offset));
    }
    return frames;
  }
}

export interface FramedViewStream {
  readonly stream: Duplex;
  sendFrame(payload: Uint8Array): boolean;
  onFrame(handler: (frame: Buffer) => void): void;
  end(): void;
  destroy(): void;
}

export function wrapFramedViewStream(
  stream: Duplex,
  maxFrameBytes = MAX_VIEW_STREAM_FRAME_BYTES
): FramedViewStream {
  const decoder = new ViewStreamFrameDecoder(maxFrameBytes);
  let frameHandler: ((frame: Buffer) => void) | undefined;
  stream.on('data', (chunk: Buffer) => {
    try {
      const frames = decoder.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      for (const f of frames) {
        frameHandler?.(f);
      }
    } catch (err) {
      stream.destroy(err instanceof Error ? err : new Error(String(err)));
    }
  });
  return {
    stream,
    sendFrame(payload: Uint8Array): boolean {
      return stream.write(encodeViewStreamFrame(payload, maxFrameBytes));
    },
    onFrame(handler: (frame: Buffer) => void): void {
      frameHandler = handler;
    },
    end(): void {
      stream.end();
    },
    destroy(): void {
      stream.destroy();
    },
  };
}

export async function dialViewStream(
  socketPath: string,
  channel: string,
  options: DataChannelDialOptions & { readonly maxFrameBytes?: number } = {}
): Promise<FramedViewStream> {
  const duplex = await dialDataChannel(socketPath, channel, options);
  return wrapFramedViewStream(duplex, options.maxFrameBytes ?? MAX_VIEW_STREAM_FRAME_BYTES);
}

export function handleViewStream(plugin: Plugin, handler: ViewStreamHandler): void {
  plugin.handle(VIEWS_STREAM_METHOD, async (params, ctx) => {
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, 'invalid views.stream params');
    }
    const obj = params as Record<string, unknown>;
    const instance = typeof obj.instance === 'string' ? obj.instance : '';
    const view = typeof obj.view === 'string' ? obj.view : '';
    const streamId = typeof obj.streamId === 'string' ? obj.streamId : '';
    const purpose = typeof obj.purpose === 'string' ? obj.purpose : '';
    const mode = obj.mode === 'download' ? 'download' : 'duplex';
    const channel = typeof obj.channel === 'string' ? obj.channel : '';
    if (!instance || !view || !streamId || !purpose || !channel) {
      throw new ProtocolError(
        ERROR_CODES.INVALID_PARAMS,
        'views.stream requires instance, view, streamId, purpose, and channel'
      );
    }
    const rawCtx =
      obj.context && typeof obj.context === 'object' && !Array.isArray(obj.context)
        ? (obj.context as Record<string, unknown>)
        : {};
    const context: ViewContext = {
      operator: typeof rawCtx.operator === 'string' ? rawCtx.operator : 'owner',
      ...(typeof rawCtx.actor === 'string' ? { actor: rawCtx.actor } : {}),
      ...(typeof rawCtx.pluginId === 'string' ? { pluginId: rawCtx.pluginId } : {}),
      ...(typeof rawCtx.topic === 'string' ? { topic: rawCtx.topic } : {}),
      view: typeof rawCtx.view === 'string' ? rawCtx.view : view,
    };
    const req: ViewStreamRequest = {
      instance,
      view,
      streamId,
      purpose,
      mode,
      channel,
      ...(obj.params && typeof obj.params === 'object' && !Array.isArray(obj.params)
        ? { params: obj.params as Readonly<Record<string, unknown>> }
        : {}),
      context,
    };
    return handler(req, ctx);
  });
}
