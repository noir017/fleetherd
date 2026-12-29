const MAX_HOST_WS_BUFFER_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024;

interface StreamOpenApiResponse {
  readonly ok?: boolean;
  readonly streamId?: string;
  readonly url?: string;
  readonly mode?: 'duplex' | 'download';
  readonly expiresAt?: number;
  readonly maxBytes?: number;
  readonly maxFrameBytes?: number;
  readonly filename?: string;
  readonly code?: string;
  readonly error?: string;
  readonly rpcCode?: number;
  readonly data?: unknown;
}

interface ActiveWsStream {
  readonly streamId: string;
  readonly ws: WebSocket;
  readonly maxFrameBytes: number;
  closed: boolean;
}

export type PluginViewStreamOutboundMessage =
  | {
      readonly type: 'streamOpenResult';
      readonly id: string | number;
      readonly ok: true;
      readonly streamId: string;
      readonly mode: 'duplex' | 'download';
      readonly maxBytes?: number;
      readonly maxFrameBytes: number;
      readonly filename?: string;
    }
  | {
      readonly type: 'streamOpenResult';
      readonly id: string | number;
      readonly ok: false;
      readonly error: {
        readonly code: string;
        readonly status?: number;
        readonly message: string;
        readonly rpcCode?: number;
        readonly data?: unknown;
      };
    }
  | {
      readonly type: 'streamData';
      readonly streamId: string;
      readonly data: ArrayBuffer;
    }
  | {
      readonly type: 'streamClose';
      readonly streamId: string;
      readonly reason: string;
    };

function isCallId(value: unknown): value is string | number {
  return (
    (typeof value === 'string' && value.length > 0 && value.length <= 128) ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

function toWsUrl(httpPath: string): string {
  const loc = globalThis.location;
  if (!loc) return httpPath;
  const proto = loc.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${loc.host}${httpPath}`;
}

function triggerBrowserDownload(url: string, filename?: string): void {
  const doc = globalThis.document;
  if (!doc?.body) return;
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

function parseOpenRequest(
  instance: string,
  msg: Record<string, unknown>
): { mode: 'duplex' | 'download'; payload: Record<string, unknown> } | null {
  const purpose = typeof msg.purpose === 'string' ? msg.purpose : '';
  const mode =
    msg.mode === 'download' ? 'download' : msg.mode === undefined || msg.mode === 'duplex' ? 'duplex' : '';
  if (!purpose || !mode) return null;
  const payload: Record<string, unknown> = { instance, purpose, mode };
  if (msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)) {
    payload.params = msg.params;
  }
  if (typeof msg.maxBytes === 'number' && Number.isFinite(msg.maxBytes) && msg.maxBytes > 0) {
    payload.maxBytes = Math.floor(msg.maxBytes);
  }
  if (msg.dropPolicy === 'none' || msg.dropPolicy === 'drop-oldest') {
    payload.dropPolicy = msg.dropPolicy;
  }
  return { mode, payload };
}

function formatOpenError(status: number, body: StreamOpenApiResponse | null): Extract<
  PluginViewStreamOutboundMessage,
  { type: 'streamOpenResult'; ok: false }
>['error'] {
  return {
    code: typeof body?.code === 'string' ? body.code : 'stream_error',
    status,
    message: typeof body?.error === 'string' && body.error ? body.error : `HTTP ${status}`,
    ...(typeof body?.rpcCode === 'number' ? { rpcCode: body.rpcCode } : {}),
    ...(body?.data !== undefined ? { data: body.data } : {}),
  };
}

export class PluginViewStreamBridge {
  private readonly isActivePort: (port: MessagePort, instance: string) => boolean;
  private readonly pendingOpens = new Set<AbortController>();
  private readonly streams = new Map<string, ActiveWsStream>();

  constructor(isActivePort: (port: MessagePort, instance: string) => boolean) {
    this.isActivePort = isActivePort;
  }

  async handleOpen(port: MessagePort, instance: string, msg: Record<string, unknown>): Promise<void> {
    if (!isCallId(msg.id)) return;
    const id = msg.id;
    const parsed = parseOpenRequest(instance, msg);
    if (!parsed) {
      this._post(port, instance, {
        type: 'streamOpenResult',
        id,
        ok: false,
        error: { code: 'invalid_request', status: 400, message: 'Invalid stream open request.' },
      });
      return;
    }
    const { mode, payload } = parsed;

    const ac = new AbortController();
    this.pendingOpens.add(ac);
    try {
      const res = await fetch('/api/gateway-plugins/views/stream', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: ac.signal,
      });
      const body = await res.json().then((v) => v as StreamOpenApiResponse).catch(() => null);
      if (ac.signal.aborted || !this.isActivePort(port, instance)) return;
      this._finishOpen(port, instance, id, mode, res, body);
    } catch (err) {
      if (ac.signal.aborted || !this.isActivePort(port, instance)) return;
      this._post(port, instance, {
        type: 'streamOpenResult',
        id,
        ok: false,
        error: {
          code: 'network_error',
          message: err instanceof Error ? err.message : String(err),
        },
      });
    } finally {
      this.pendingOpens.delete(ac);
    }
  }

  private _finishOpen(
    port: MessagePort,
    instance: string,
    id: string | number,
    mode: 'duplex' | 'download',
    res: Response,
    body: StreamOpenApiResponse | null
  ): void {
    if (!res.ok || !body?.ok || !body.streamId || !body.url) {
      this._post(port, instance, {
        type: 'streamOpenResult',
        id,
        ok: false,
        error: formatOpenError(res.status, body),
      });
      return;
    }

    const maxFrameBytes = body.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
    if (mode === 'download') {
      triggerBrowserDownload(body.url, body.filename);
      this._post(port, instance, {
        type: 'streamOpenResult',
        id,
        ok: true,
        streamId: body.streamId,
        mode: 'download',
        ...(body.maxBytes !== undefined ? { maxBytes: body.maxBytes } : {}),
        maxFrameBytes,
        ...(body.filename !== undefined ? { filename: body.filename } : {}),
      });
      return;
    }

    this._attachWebSocket(port, instance, id, {
      streamId: body.streamId,
      url: body.url,
      ...(body.maxBytes !== undefined ? { maxBytes: body.maxBytes } : {}),
      maxFrameBytes,
    });
  }

  handleSend(port: MessagePort, instance: string, msg: Record<string, unknown>): void {
    const streamId = typeof msg.streamId === 'string' ? msg.streamId : '';
    const entry = this.streams.get(streamId);
    if (!entry || entry.closed) return;
    let buf: Uint8Array | null = null;
    if (msg.data instanceof ArrayBuffer) {
      buf = new Uint8Array(msg.data);
    } else if (ArrayBuffer.isView(msg.data)) {
      buf = new Uint8Array(msg.data.buffer, msg.data.byteOffset, msg.data.byteLength);
    }
    if (!buf) return;
    if (buf.byteLength > entry.maxFrameBytes) {
      this._closeEntry(port, instance, entry, 'frame_too_large', 1009);
      return;
    }
    if (entry.ws.readyState !== WebSocket.OPEN) return;
    if (entry.ws.bufferedAmount + buf.byteLength > MAX_HOST_WS_BUFFER_BYTES) {
      this._closeEntry(port, instance, entry, 'slow_consumer', 1008);
      return;
    }
    try {
      entry.ws.send(buf);
    } catch {
      this._closeEntry(port, instance, entry, 'send_failed', 1011);
    }
  }

  handleClose(msg: Record<string, unknown>): void {
    const streamId = typeof msg.streamId === 'string' ? msg.streamId : '';
    const entry = this.streams.get(streamId);
    if (!entry || entry.closed) return;
    entry.closed = true;
    this.streams.delete(streamId);
    try {
      entry.ws.close(1000, typeof msg.reason === 'string' ? msg.reason.slice(0, 64) : 'closed');
    } catch {
      // ignore
    }
  }

  closeAll(): void {
    for (const ac of this.pendingOpens) {
      if (!ac.signal.aborted) ac.abort();
    }
    this.pendingOpens.clear();
    for (const entry of this.streams.values()) {
      entry.closed = true;
      try {
        entry.ws.close(1000, 'view_closed');
      } catch {
        // ignore
      }
    }
    this.streams.clear();
  }

  private _attachWebSocket(
    port: MessagePort,
    instance: string,
    id: string | number,
    info: { streamId: string; url: string; maxBytes?: number; maxFrameBytes: number }
  ): void {
    const ws = new WebSocket(toWsUrl(info.url));
    ws.binaryType = 'arraybuffer';
    const entry: ActiveWsStream = {
      streamId: info.streamId,
      ws,
      maxFrameBytes: info.maxFrameBytes,
      closed: false,
    };
    let opened = false;

    ws.onopen = () => {
      if (entry.closed || !this.isActivePort(port, instance)) {
        try {
          ws.close(1000, 'view_closed');
        } catch {
          // ignore
        }
        return;
      }
      opened = true;
      this.streams.set(info.streamId, entry);
      this._post(port, instance, {
        type: 'streamOpenResult',
        id,
        ok: true,
        streamId: info.streamId,
        mode: 'duplex',
        ...(info.maxBytes !== undefined ? { maxBytes: info.maxBytes } : {}),
        maxFrameBytes: info.maxFrameBytes,
      });
    };

    ws.onmessage = (ev: MessageEvent) => {
      if (entry.closed || !this.isActivePort(port, instance)) return;
      if (ev.data instanceof ArrayBuffer) {
        try {
          port.postMessage(
            { type: 'streamData', streamId: info.streamId, data: ev.data } satisfies PluginViewStreamOutboundMessage,
            [ev.data]
          );
        } catch {
          this._closeEntry(port, instance, entry, 'port_closed', 1000);
        }
      }
    };

    ws.onerror = () => {
      if (!opened && !entry.closed) {
        entry.closed = true;
        this._post(port, instance, {
          type: 'streamOpenResult',
          id,
          ok: false,
          error: { code: 'ws_error', message: 'Stream WebSocket connection failed.' },
        });
      }
    };

    ws.onclose = (ev: CloseEvent) => {
      this.streams.delete(info.streamId);
      if (entry.closed) return;
      entry.closed = true;
      if (!opened) {
        this._post(port, instance, {
          type: 'streamOpenResult',
          id,
          ok: false,
          error: { code: 'ws_closed', message: ev.reason || 'Stream closed before open.' },
        });
        return;
      }
      this._post(port, instance, {
        type: 'streamClose',
        streamId: info.streamId,
        reason: ev.reason || 'closed',
      });
    };
  }

  private _closeEntry(
    port: MessagePort,
    instance: string,
    entry: ActiveWsStream,
    reason: string,
    code: number
  ): void {
    if (entry.closed) return;
    entry.closed = true;
    this.streams.delete(entry.streamId);
    try {
      entry.ws.close(code, reason);
    } catch {
      // ignore
    }
    this._post(port, instance, { type: 'streamClose', streamId: entry.streamId, reason });
  }

  private _post(port: MessagePort, instance: string, msg: PluginViewStreamOutboundMessage): void {
    if (!this.isActivePort(port, instance)) return;
    try {
      port.postMessage(msg);
    } catch {
      // port closed concurrently
    }
  }
}
