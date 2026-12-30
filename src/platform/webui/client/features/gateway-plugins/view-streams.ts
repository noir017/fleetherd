import type { ViewDownloadResult, ViewHostFailure, ViewHostStream, ViewStreamOptions } from './view-bridge.js';

const MAX_HOST_WS_BUFFER_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024;

interface StreamOpenApiResponse {
  readonly ok?: boolean;
  readonly streamId?: string;
  readonly url?: string;
  readonly maxBytes?: number;
  readonly maxFrameBytes?: number;
  readonly filename?: string;
  readonly code?: string;
  readonly error?: string;
  readonly rpcCode?: number;
  readonly data?: unknown;
}

export interface ViewStreamDeps {
  readonly fetchFn: typeof fetch;
  readonly doc: Document;
  readonly win: Window;
  readonly createSocket?: (url: string) => WebSocket;
}

function failure(status: number, body: StreamOpenApiResponse | null): ViewHostFailure {
  return {
    code: typeof body?.code === 'string' ? body.code : 'stream_error',
    status,
    message: typeof body?.error === 'string' && body.error ? body.error : `HTTP ${status}`,
    ...(typeof body?.rpcCode === 'number' ? { rpcCode: body.rpcCode } : {}),
    ...(body?.data !== undefined ? { data: body.data } : {}),
  };
}

function toWsUrl(win: Window, httpPath: string): string {
  const loc = win.location;
  const proto = loc.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${loc.host}${httpPath}`;
}

function triggerBrowserDownload(doc: Document, url: string, filename?: string): void {
  if (!doc.body) return;
  const a = doc.createElement('a');
  a.href = url;
  a.download = filename ?? 'download';
  a.rel = 'noopener';
  a.style.display = 'none';
  doc.body.appendChild(a);
  try {
    a.click();
  } finally {
    a.remove();
  }
}

async function requestStream(
  deps: ViewStreamDeps,
  instance: string,
  purpose: string,
  mode: 'duplex' | 'download',
  options: ViewStreamOptions,
): Promise<StreamOpenApiResponse & { readonly streamId: string; readonly url: string }> {
  if (!purpose) throw { code: 'invalid_request', status: 400, message: 'Invalid stream open request.' } satisfies ViewHostFailure;
  const payload: Record<string, unknown> = { instance, purpose, mode };
  if (options.params && typeof options.params === 'object' && !Array.isArray(options.params)) payload.params = options.params;
  if (typeof options.maxBytes === 'number' && Number.isFinite(options.maxBytes) && options.maxBytes > 0) {
    payload.maxBytes = Math.floor(options.maxBytes);
  }
  if (options.dropPolicy === 'none' || options.dropPolicy === 'drop-oldest') payload.dropPolicy = options.dropPolicy;
  let res: Response;
  try {
    res = await deps.fetchFn('/api/gateway-plugins/views/stream', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (err) {
    throw { code: 'network_error', message: err instanceof Error ? err.message : String(err) } satisfies ViewHostFailure;
  }
  const body = await res.json().then((v) => v as StreamOpenApiResponse).catch(() => null);
  if (!res.ok || !body?.ok || !body.streamId || !body.url) throw failure(res.status, body);
  return body as StreamOpenApiResponse & { readonly streamId: string; readonly url: string };
}

/** A plugin download: the gateway opens the stream, the browser saves what it sends as a file. */
export async function downloadViewFile(
  deps: ViewStreamDeps,
  instance: string,
  purpose: string,
  options: ViewStreamOptions,
): Promise<ViewDownloadResult> {
  const body = await requestStream(deps, instance, purpose, 'download', options);
  triggerBrowserDownload(deps.doc, body.url, body.filename);
  return {
    streamId: body.streamId,
    ...(body.filename !== undefined ? { filename: body.filename } : {}),
    ...(body.maxBytes !== undefined ? { maxBytes: body.maxBytes } : {}),
  };
}

/** A two-way plugin stream over a WebSocket of its own, resolved once the socket is open. */
export async function openViewStream(
  deps: ViewStreamDeps,
  instance: string,
  purpose: string,
  options: ViewStreamOptions,
): Promise<ViewHostStream> {
  const body = await requestStream(deps, instance, purpose, 'duplex', options);
  const maxFrameBytes = body.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  const url = toWsUrl(deps.win, body.url);
  const ws = deps.createSocket ? deps.createSocket(url) : new WebSocket(url);
  ws.binaryType = 'arraybuffer';
  const dataListeners = new Set<(data: Uint8Array) => void>();
  const closeListeners = new Set<(reason: string) => void>();
  let closed = false;
  const end = (reason: string, code?: number): void => {
    if (closed) return;
    closed = true;
    try {
      ws.close(code ?? 1000, reason.slice(0, 64));
    } catch {
      // already closing
    }
    for (const cb of [...closeListeners]) cb(reason);
  };
  const stream: ViewHostStream = {
    id: body.streamId,
    ...(body.maxBytes !== undefined ? { maxBytes: body.maxBytes } : {}),
    maxFrameBytes,
    send(data) {
      if (closed || ws.readyState !== WebSocket.OPEN) return;
      if (data.byteLength > maxFrameBytes) return end('frame_too_large', 1009);
      if (ws.bufferedAmount + data.byteLength > MAX_HOST_WS_BUFFER_BYTES) return end('slow_consumer', 1008);
      try {
        ws.send(data);
      } catch {
        end('send_failed', 1011);
      }
    },
    onData(handler) {
      dataListeners.add(handler);
      return () => dataListeners.delete(handler);
    },
    onClose(handler) {
      closeListeners.add(handler);
      return () => closeListeners.delete(handler);
    },
    close(reason) {
      end(reason || 'closed');
    },
  };
  return new Promise<ViewHostStream>((resolve, reject) => {
    let opened = false;
    ws.onopen = () => {
      opened = true;
      resolve(stream);
    };
    ws.onmessage = (ev: MessageEvent) => {
      if (closed || !(ev.data instanceof ArrayBuffer)) return;
      const bytes = new Uint8Array(ev.data);
      for (const cb of [...dataListeners]) cb(bytes);
    };
    ws.onerror = () => {
      if (opened || closed) return;
      closed = true;
      reject({ code: 'ws_error', message: 'Stream WebSocket connection failed.' } satisfies ViewHostFailure);
    };
    ws.onclose = (ev: CloseEvent) => {
      if (!opened) {
        if (!closed) reject({ code: 'ws_closed', message: ev.reason || 'Stream closed before open.' } satisfies ViewHostFailure);
        closed = true;
        return;
      }
      if (closed) return;
      closed = true;
      for (const cb of [...closeListeners]) cb(ev.reason || 'closed');
    };
  });
}
