// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { downloadViewFile, openViewStream, type ViewStreamDeps } from './view-streams.js';

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  readonly url: string;
  binaryType = '';
  readyState: number = WebSocket.CONNECTING;
  bufferedAmount = 0;
  sent: Uint8Array[] = [];
  closedWith: Array<{ code: number; reason: string }> = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(data: Uint8Array): void {
    this.sent.push(new Uint8Array(data));
  }

  close(code = 1000, reason = ''): void {
    this.readyState = WebSocket.CLOSED;
    this.closedWith.push({ code, reason });
  }

  open(): void {
    this.readyState = WebSocket.OPEN;
    this.onopen?.();
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function deps(fetchFn: typeof fetch): ViewStreamDeps {
  return { fetchFn, doc: document, win: window, createSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket };
}

describe('view streams', () => {
  afterEach(() => {
    FakeWebSocket.instances = [];
    vi.restoreAllMocks();
  });

  it('opens a two-way stream once its socket is open, relays frames both ways, and refuses an oversize frame', async () => {
    const streamId = 'c'.repeat(64);
    const fetchFn = vi.fn(async () =>
      jsonResponse({ ok: true, streamId, url: `/api/gateway-plugins/views/stream/${streamId}`, maxFrameBytes: 4 }),
    );
    const pending = openViewStream(deps(fetchFn as unknown as typeof fetch), 'i'.repeat(64), 'pty', { params: { cols: 80 } });
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = FakeWebSocket.instances[0]!;
    expect(ws.url).toBe(`ws://${location.host}/api/gateway-plugins/views/stream/${streamId}`);
    expect(JSON.parse(String((fetchFn.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toEqual({
      instance: 'i'.repeat(64),
      purpose: 'pty',
      mode: 'duplex',
      params: { cols: 80 },
    });
    ws.open();
    const stream = await pending;
    expect(stream.id).toBe(streamId);
    const got: number[][] = [];
    stream.onData((d) => got.push([...d]));
    ws.onmessage?.({ data: new Uint8Array([1, 2]).buffer } as MessageEvent);
    expect(got).toEqual([[1, 2]]);
    stream.send(new Uint8Array([9]));
    expect(ws.sent.map((d) => [...d])).toEqual([[9]]);
    const reasons: string[] = [];
    stream.onClose((r) => reasons.push(r));
    stream.send(new Uint8Array([1, 2, 3, 4, 5]));
    expect(reasons).toEqual(['frame_too_large']);
    expect(ws.closedWith[0]?.code).toBe(1009);
  });

  it('fails the open with the gateway answer, or when the socket closes first', async () => {
    const refused = vi.fn(async () => jsonResponse({ ok: false, code: 'not_found', error: 'no such purpose' }, 404));
    await expect(openViewStream(deps(refused as unknown as typeof fetch), 'i', 'pty', {})).rejects.toMatchObject({
      code: 'not_found',
      status: 404,
      message: 'no such purpose',
    });
    await expect(openViewStream(deps(refused as unknown as typeof fetch), 'i', '', {})).rejects.toMatchObject({ code: 'invalid_request' });
    expect(refused).toHaveBeenCalledTimes(1);

    const ok = vi.fn(async () => jsonResponse({ ok: true, streamId: 's', url: '/api/gateway-plugins/views/stream/s' }));
    const pending = openViewStream(deps(ok as unknown as typeof fetch), 'i', 'pty', {});
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    FakeWebSocket.instances[0]!.onclose?.({ reason: 'gone' } as CloseEvent);
    await expect(pending).rejects.toMatchObject({ code: 'ws_closed', message: 'gone' });
  });

  it('downloads through a link to the stream address, named as the plugin says', async () => {
    const clicked: Array<{ href: string; download: string }> = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push({ href: this.getAttribute('href') ?? '', download: this.download });
    });
    const fetchFn = vi.fn(async () =>
      jsonResponse({ ok: true, streamId: 'd', url: '/api/gateway-plugins/views/stream/d', filename: 'report.csv', maxBytes: 10 }),
    );
    await expect(downloadViewFile(deps(fetchFn as unknown as typeof fetch), 'i', 'export', {})).resolves.toEqual({
      streamId: 'd',
      filename: 'report.csv',
      maxBytes: 10,
    });
    expect(clicked).toEqual([{ href: '/api/gateway-plugins/views/stream/d', download: 'report.csv' }]);
    expect(document.querySelector('a[download]')).toBeNull();
  });
});
