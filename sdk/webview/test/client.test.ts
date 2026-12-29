import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  connect,
  getUI,
  requireUI,
  syncUiLocale,
  WebviewBridgeError,
  WEBVIEW_UI_GLOBAL,
  WEBVIEW_UI_VERSION,
  type DocumentLike,
  type MessagePortLike,
  type WindowLike,
} from '../src/index.js';

interface FakeHarness {
  readonly win: WindowLike;
  readonly doc: DocumentLike;
  readonly rootProps: Map<string, string>;
  readonly rootDataset: Record<string, string | undefined>;
  readonly rootStyle: { colorScheme: string; setProperty(name: string, value: string): void };
  readonly parentMessages: unknown[];
  sendInit(overrides?: Record<string, unknown>): {
    hostPort: MessagePort;
    hostReceived: unknown[];
  };
  dispatchPageHide(): void;
}

function createFakeHarness(): FakeHarness {
  const listeners = new Map<string, Set<(ev: Event) => void>>();
  const parentMessages: unknown[] = [];
  const rootProps = new Map<string, string>();
  const rootDataset: Record<string, string | undefined> = {};
  const rootStyle = {
    colorScheme: '',
    setProperty(name: string, value: string) {
      rootProps.set(name, value);
    },
  };
  const rootEl = {
    lang: '',
    dataset: rootDataset,
    style: rootStyle,
    setAttribute(name: string, value: string) {
      if (name === 'lang') this.lang = value;
      if (name === 'data-theme') rootDataset.theme = value;
    },
  };
  const doc: DocumentLike = { documentElement: rootEl };
  const win: WindowLike = {
    parent: {
      postMessage(msg: unknown) {
        parentMessages.push(msg);
      },
    },
    addEventListener(type: string, listener: (ev: Event) => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: (ev: Event) => void) {
      listeners.get(type)?.delete(listener);
    },
  };

  return {
    win,
    doc,
    rootProps,
    rootDataset,
    rootStyle,
    parentMessages,
    sendInit(overrides = {}) {
      const channel = new MessageChannel();
      const hostReceived: unknown[] = [];
      channel.port1.onmessage = (ev: MessageEvent) => {
        hostReceived.push(ev.data);
      };
      const initMsg = {
        type: 'init',
        plugin: 'demo',
        view: 'board',
        instance: 'inst-1',
        topic: 'web:main/t1',
        params: { filter: 'open' },
        locale: 'en',
        theme: {
          resolved: 'dark',
          tokens: { '--fh-bg': '#1f1f1f', '--fh-fg': '#cccccc', '--ignored': 'nope' },
        },
        visible: true,
        ...overrides,
      };
      const fakeEvent = { data: initMsg, ports: [channel.port2] } as unknown as Event;
      for (const fn of [...(listeners.get('message') ?? [])]) {
        fn(fakeEvent);
      }
      return { hostPort: channel.port1, hostReceived };
    },
    dispatchPageHide() {
      for (const fn of [...(listeners.get('pagehide') ?? [])]) {
        fn({} as Event);
      }
    },
  };
}

async function waitUntil(pred: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('waitUntil timed out');
}

describe('sdk/webview connect & bridge', () => {
  it('connects, applies initial theme/locale, sends ready, and handles call/events/updates', async () => {
    const h = createFakeHarness();
    const pending = connect({ targetWindow: h.win, rootDocument: h.doc, timeoutMs: 2000 });
    assert.deepEqual(h.parentMessages, [{ type: 'bridge-init' }]);

    const { hostPort, hostReceived } = h.sendInit();
    const sdk = await pending;

    assert.equal(sdk.context.plugin, 'demo');
    assert.equal(sdk.context.view, 'board');
    assert.equal(sdk.context.topic, 'web:main/t1');
    assert.deepEqual(sdk.context.params, { filter: 'open' });
    assert.equal(sdk.locale, 'en');
    assert.equal(sdk.visible, true);
    assert.equal(h.rootDataset.theme, 'dark');
    assert.equal(h.rootStyle.colorScheme, 'dark');
    assert.equal(h.rootProps.get('--fh-bg'), '#1f1f1f');
    assert.equal(h.rootProps.has('--ignored'), false);

    await waitUntil(() => hostReceived.some((m) => (m as { type?: string }).type === 'ready'));

    // RPC call round-trip
    const callPromise = sdk.call('items.list', { limit: 5 });
    await waitUntil(() => hostReceived.some((m) => (m as { type?: string }).type === 'call'));
    const callMsg = hostReceived.find((m) => (m as { type?: string }).type === 'call') as {
      id: number;
      method: string;
      params: unknown;
    };
    assert.equal(callMsg.method, 'items.list');
    assert.deepEqual(callMsg.params, { limit: 5 });
    hostPort.postMessage({ type: 'callResult', id: callMsg.id, ok: true, result: ['a', 'b'] });
    assert.deepEqual(await callPromise, ['a', 'b']);

    // Event subscription + unsubscribe
    const receivedEvents: unknown[] = [];
    const off = sdk.on('tick', (data) => receivedEvents.push(data));
    hostPort.postMessage({ type: 'event', event: 'tick', data: { count: 1 } });
    await waitUntil(() => receivedEvents.length === 1);
    off();
    hostPort.postMessage({ type: 'event', event: 'tick', data: { count: 2 } });
    await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(receivedEvents, [{ count: 1 }]);

    // Theme, locale, visibility, missedEvents
    const themeUpdates: string[] = [];
    const localeUpdates: string[] = [];
    const visUpdates: boolean[] = [];
    let missedCount = 0;
    sdk.onThemeChange((t) => themeUpdates.push(t.resolved));
    sdk.onLocaleChange((l) => localeUpdates.push(l));
    sdk.onVisibilityChange((v) => visUpdates.push(v));
    sdk.onMissedEvents(() => {
      missedCount += 1;
    });

    hostPort.postMessage({ type: 'theme', resolved: 'light', tokens: { '--fh-bg': '#ffffff' } });
    hostPort.postMessage({ type: 'locale', locale: 'zh-CN' });
    hostPort.postMessage({ type: 'visibility', visible: false });
    hostPort.postMessage({ type: 'missedEvents' });

    await waitUntil(() => missedCount === 1);
    assert.deepEqual(themeUpdates, ['light']);
    assert.equal(h.rootDataset.theme, 'light');
    assert.equal(h.rootProps.get('--fh-bg'), '#ffffff');
    assert.deepEqual(localeUpdates, ['zh-CN']);
    assert.equal(sdk.context.locale, 'zh-CN');
    assert.deepEqual(visUpdates, [false]);
    assert.equal(sdk.visible, false);

    // openSettings
    sdk.openSettings();
    await waitUntil(() => hostReceived.some((m) => (m as { type?: string }).type === 'openSettings'));

    sdk.dispose();
    hostPort.close();
  });

  it('rejects connect() with connect_timeout when host port never arrives', async () => {
    const h = createFakeHarness();
    await assert.rejects(
      () => connect({ targetWindow: h.win, rootDocument: h.doc, timeoutMs: 40 }),
      (err: unknown) => err instanceof WebviewBridgeError && err.code === 'connect_timeout',
    );
  });

  it('cancels in-flight call on AbortSignal and timeoutMs', async () => {
    const h = createFakeHarness();
    const pending = connect({ targetWindow: h.win, rootDocument: h.doc });
    const { hostPort, hostReceived } = h.sendInit();
    const sdk = await pending;

    const ac = new AbortController();
    const abortedCall = sdk.call('slow.op', undefined, { signal: ac.signal });
    await waitUntil(() => hostReceived.some((m) => (m as { type?: string }).type === 'call'));
    ac.abort();
    await assert.rejects(
      () => abortedCall,
      (err: unknown) => err instanceof WebviewBridgeError && err.code === 'aborted',
    );
    await waitUntil(() => hostReceived.some((m) => (m as { type?: string }).type === 'cancel'));

    const timedOutCall = sdk.call('slow.timeout', undefined, { timeoutMs: 30 });
    await assert.rejects(
      () => timedOutCall,
      (err: unknown) => err instanceof WebviewBridgeError && err.code === 'timeout',
    );

    sdk.dispose();
    hostPort.close();
  });

  it('immediately rejects in-flight and subsequent calls once port is closed or disposed', async () => {
    const h = createFakeHarness();
    const pending = connect({ targetWindow: h.win, rootDocument: h.doc });
    const { hostPort } = h.sendInit();
    const sdk = await pending;

    let closeReason = '';
    sdk.onClose((r) => {
      closeReason = r;
    });

    const inFlight = sdk.call('long.task');
    hostPort.postMessage({ type: 'dispose', reason: 'host_teardown' });

    await assert.rejects(
      () => inFlight,
      (err: unknown) => err instanceof WebviewBridgeError && err.code === 'closed',
    );
    assert.equal(sdk.closed, true);
    assert.equal(closeReason, 'host_teardown');

    // Subsequent call after close fails immediately without hanging
    const started = Date.now();
    await assert.rejects(
      () => sdk.call('after.close'),
      (err: unknown) => err instanceof WebviewBridgeError && err.code === 'closed',
    );
    assert.ok(Date.now() - started < 100);

    hostPort.close();
  });

  it('rejects immediately when close() is called or port.postMessage throws', async () => {
    const h = createFakeHarness();
    const pending = connect({ targetWindow: h.win, rootDocument: h.doc });
    const { hostPort, hostReceived } = h.sendInit();
    const sdk = await pending;

    const inFlight = sdk.call('pending.before.close');
    sdk.close();
    await assert.rejects(
      () => inFlight,
      (err: unknown) => err instanceof WebviewBridgeError && err.code === 'closed',
    );
    await waitUntil(() => hostReceived.some((m) => (m as { type?: string }).type === 'close'));
    await assert.rejects(
      () => sdk.call('after.sdk.close'),
      (err: unknown) => err instanceof WebviewBridgeError && err.code === 'closed',
    );
    hostPort.close();

    // Throwing port
    const h2 = createFakeHarness();
    const p2 = connect({ targetWindow: h2.win, rootDocument: h2.doc });
    const brokenPort: MessagePortLike = {
      onmessage: null,
      postMessage(msg: unknown) {
        if ((msg as { type?: string }).type === 'call') {
          throw new Error('port detached');
        }
      },
      close() {},
    };
    const listeners = (h2.win as unknown as { addEventListener: unknown });
    void listeners;
    // Dispatch init directly with brokenPort
    const h3Listeners: Array<(ev: Event) => void> = [];
    const win3: WindowLike = {
      addEventListener(type, fn) {
        if (type === 'message') h3Listeners.push(fn);
      },
      removeEventListener() {},
    };
    const p3 = connect({ targetWindow: win3, rootDocument: h2.doc });
    for (const fn of h3Listeners) {
      fn({
        data: { type: 'init', plugin: 'p', view: 'v', instance: 'i', locale: 'en' },
        ports: [brokenPort],
      } as unknown as Event);
    }
    const sdk3 = await p3;
    await assert.rejects(
      () => sdk3.call('boom'),
      (err: unknown) => err instanceof WebviewBridgeError && err.code === 'closed',
    );
    // Clean up p2
    const { hostPort: hp2 } = h2.sendInit();
    (await p2).dispose();
    hp2.close();
  });

  it('opens duplex binary streams, exchanges frames, triggers file downloads, and closes on dispose', async () => {
    const h = createFakeHarness();
    const p = connect({ targetWindow: h.win, rootDocument: h.doc });
    const { hostPort } = h.sendInit();
    const sdk = await p;

    const receivedByHost: Array<{ msg: unknown }> = [];
    hostPort.onmessage = (ev) => {
      const msg = ev.data as Record<string, unknown>;
      receivedByHost.push({ msg });
      if (msg.type === 'streamOpen' && msg.mode === 'duplex') {
        hostPort.postMessage({
          type: 'streamOpenResult',
          id: msg.id,
          ok: true,
          streamId: 'a'.repeat(64),
          mode: 'duplex',
          maxFrameBytes: 128,
        });
      } else if (msg.type === 'streamOpen' && msg.mode === 'download') {
        hostPort.postMessage({
          type: 'streamOpenResult',
          id: msg.id,
          ok: true,
          streamId: 'b'.repeat(64),
          mode: 'download',
          filename: 'artifact.bin',
          maxBytes: 1024,
          maxFrameBytes: 128,
        });
      }
    };

    const stream = await sdk.openStream('frames', { dropPolicy: 'drop-oldest' });
    assert.equal(stream.id, 'a'.repeat(64));
    assert.equal(stream.maxFrameBytes, 128);

    const chunks: Uint8Array[] = [];
    const closes: string[] = [];
    stream.onData((b) => chunks.push(b));
    stream.onClose((r) => closes.push(r));

    // Oversized send throws synchronously
    assert.throws(
      () => stream.send(new Uint8Array(200)),
      (err: unknown) => err instanceof WebviewBridgeError && err.code === 'invalid_request',
    );

    // Valid send reaches host
    stream.send(new Uint8Array([1, 2, 3]));
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(receivedByHost.some((r) => (r.msg as { type?: string }).type === 'streamSend'));

    // Incoming data from host
    const incoming = new Uint8Array([9, 8, 7]).buffer;
    hostPort.postMessage({ type: 'streamData', streamId: stream.id, data: incoming }, [incoming]);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(chunks.length, 1);
    assert.deepEqual([...chunks[0]!], [9, 8, 7]);

    // Download request
    const dl = await sdk.downloadFile('artifact-download', { params: { id: '1' } });
    assert.equal(dl.streamId, 'b'.repeat(64));
    assert.equal(dl.filename, 'artifact.bin');

    // Dispose closes open streams
    sdk.dispose();
    assert.equal(stream.closed, true);
    assert.deepEqual(closes, ['disposed']);
    hostPort.close();
  });

  it('accesses gateway UI via getUI/requireUI and syncs locale on init and locale change', async () => {
    const h = createFakeHarness();
    assert.equal(getUI(h.win), null);
    assert.throws(() => requireUI(WEBVIEW_UI_VERSION, h.win), /ui/);

    const localeCalls: string[] = [];
    const fakeUi = {
      version: WEBVIEW_UI_VERSION,
      setLocale(loc: string) {
        localeCalls.push(loc);
      },
    };
    (h.win as unknown as Record<string, unknown>)[WEBVIEW_UI_GLOBAL] = fakeUi;

    assert.equal(getUI(h.win), fakeUi);
    assert.equal(requireUI(WEBVIEW_UI_VERSION, h.win), fakeUi);
    assert.throws(() => requireUI(WEBVIEW_UI_VERSION + 1, h.win), /older than required/);

    syncUiLocale('zh-CN', h.win);
    assert.deepEqual(localeCalls, ['zh-CN']);
    localeCalls.length = 0;

    const pending = connect({ targetWindow: h.win, rootDocument: h.doc, timeoutMs: 2000 });
    const { hostPort } = h.sendInit({ locale: 'zh-CN' });
    const sdk = await pending;
    assert.deepEqual(localeCalls, ['zh-CN']);

    hostPort.postMessage({ type: 'locale', locale: 'en' });
    await waitUntil(() => localeCalls.length === 2);
    assert.deepEqual(localeCalls, ['zh-CN', 'en']);

    sdk.dispose();
    hostPort.close();
  });
});
