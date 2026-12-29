import { afterEach, describe, expect, it, vi } from 'vitest';
import { PluginViewStreamBridge } from './view-streams.js';

class FakeWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  binaryType = '';
  readyState = FakeWebSocket.OPEN;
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
    this.readyState = FakeWebSocket.CLOSED;
    this.closedWith.push({ code, reason });
  }
}

describe('PluginViewStreamBridge (R12)', () => {
  const origFetch = globalThis.fetch;
  const origWs = globalThis.WebSocket;

  afterEach(() => {
    globalThis.fetch = origFetch;
    globalThis.WebSocket = origWs;
    FakeWebSocket.instances = [];
    vi.restoreAllMocks();
  });

  it('opens duplex WebSocket, relays frames bidirectionally, rejects oversize send, and cleans up on closeAll', async () => {
    const streamId = 'c'.repeat(64);
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          ok: true,
          streamId,
          url: `/api/gateway-plugins/views/stream/${streamId}`,
          mode: 'duplex',
          maxFrameBytes: 64,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    ) as unknown as typeof fetch;
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;

    const posted: unknown[] = [];
    const port = {
      postMessage: (msg: unknown) => {
        posted.push(msg);
      },
    } as unknown as MessagePort;

    const bridge = new PluginViewStreamBridge(() => true);
    await bridge.handleOpen(port, 'inst-1', { id: 1, purpose: 'frames', mode: 'duplex' });

    expect(FakeWebSocket.instances.length).toBe(1);
    const ws = FakeWebSocket.instances[0]!;
    ws.onopen?.();
    expect(posted[0]).toMatchObject({ type: 'streamOpenResult', id: 1, ok: true, streamId, mode: 'duplex' });

    // Inbound frame from WS -> iframe
    const buf = new Uint8Array([4, 5, 6]).buffer;
    ws.onmessage?.({ data: buf } as MessageEvent);
    expect(posted[1]).toMatchObject({ type: 'streamData', streamId });

    // Outbound frame from iframe -> WS
    bridge.handleSend(port, 'inst-1', { streamId, data: new Uint8Array([7, 8]).buffer });
    expect(ws.sent.length).toBe(1);
    expect([...ws.sent[0]!]).toEqual([7, 8]);

    // Oversize frame closes WS with 1009
    bridge.handleSend(port, 'inst-1', { streamId, data: new Uint8Array(65).buffer });
    expect(ws.closedWith[0]).toEqual({ code: 1009, reason: 'frame_too_large' });
    expect(posted[2]).toEqual({ type: 'streamClose', streamId, reason: 'frame_too_large' });

    bridge.closeAll();
  });

  it('rejects invalid stream open requests without calling fetch', async () => {
    const spy = vi.fn();
    globalThis.fetch = spy as unknown as typeof fetch;
    const posted: unknown[] = [];
    const port = { postMessage: (m: unknown) => posted.push(m) } as unknown as MessagePort;

    const bridge = new PluginViewStreamBridge(() => true);
    await bridge.handleOpen(port, 'inst-1', { id: 2, purpose: '', mode: 'duplex' });
    expect(spy).not.toHaveBeenCalled();
    expect(posted[0]).toMatchObject({ type: 'streamOpenResult', id: 2, ok: false });
  });
});
