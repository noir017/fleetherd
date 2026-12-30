import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  defineView,
  FLEETHERD_VIEW,
  getUI,
  isViewDefinition,
  requireUI,
  WebviewBridgeError,
  WEBVIEW_UI_GLOBAL,
  WEBVIEW_UI_VERSION,
  type ViewHostBridge,
  type ViewHostEvent,
  type WebviewClient,
} from '../src/index.js';

interface FakeHost {
  readonly bridge: ViewHostBridge;
  emit(ev: ViewHostEvent): void;
  readonly calls: Array<{ method: string; params: unknown; signal?: AbortSignal; timeoutMs?: number }>;
  readonly actions: string[];
  listeners(): number;
  answer: (method: string, params: unknown) => Promise<unknown>;
}

function fakeHost(): FakeHost {
  const listeners = new Set<(ev: ViewHostEvent) => void>();
  const calls: FakeHost['calls'] = [];
  const actions: string[] = [];
  const host: FakeHost = {
    calls,
    actions,
    answer: async (method, params) => ({ method, params }),
    emit: (ev) => {
      for (const l of [...listeners]) l(ev);
    },
    listeners: () => listeners.size,
    bridge: {
      version: 1,
      context: { plugin: 'demo', view: 'board', instance: 'i1', params: { a: 1 }, locale: 'en' },
      theme: () => ({ resolved: 'dark', tokens: { '--fh-bg': '#000' } }),
      locale: () => 'zh-CN',
      visible: () => true,
      call: (method, params, options) => {
        calls.push({ method, params, ...options });
        return host.answer(method, params);
      },
      openStream: async () => {
        throw { code: 'not_found', message: 'nope', status: 404 };
      },
      downloadFile: async (purpose) => ({ streamId: `s-${purpose}` }),
      openTopic: (id) => actions.push(`topic:${id}`),
      openSettings: () => actions.push('settings'),
      openView: (view, options) => actions.push(`view:${view}:${JSON.stringify(options)}`),
      setTitle: (title) => actions.push(`title:${title}`),
      close: () => actions.push('close'),
      listen: (l) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
    },
  };
  return host;
}

const root = {} as HTMLElement;

describe('defineView', () => {
  it('is what the page looks for, and mounts a client per view with that view context', async () => {
    let got: WebviewClient | null = null;
    let gotRoot: HTMLElement | null = null;
    const def = defineView((client, el) => {
      got = client;
      gotRoot = el;
    });
    assert.equal(def.kind, FLEETHERD_VIEW);
    assert.equal(isViewDefinition(def), true);
    assert.equal(isViewDefinition({ kind: 'other', mount() {} }), false);
    const host = fakeHost();
    const cleanup = await def.mount(host.bridge, root);
    assert.equal(gotRoot, root);
    const client = got as unknown as WebviewClient;
    assert.deepEqual(client.context, { plugin: 'demo', view: 'board', instance: 'i1', params: { a: 1 }, locale: 'zh-CN' });
    assert.equal(client.theme.resolved, 'dark');
    assert.equal(client.visible, true);
    assert.equal(typeof cleanup, 'function');
    assert.equal(host.listeners(), 1);
    (cleanup as () => void)();
    assert.equal(client.closed, true);
    assert.equal(host.listeners(), 0);
  });

  it('calls through the page, maps failures to WebviewBridgeError, and honours abort and timeout', async () => {
    let client!: WebviewClient;
    const def = defineView((c) => {
      client = c;
    });
    const host = fakeHost();
    await def.mount(host.bridge, root);
    assert.deepEqual(await client.call('echo', { x: 1 }), { method: 'echo', params: { x: 1 } });

    host.answer = async () => {
      throw { code: 'plugin_error', message: 'bad', status: 422, rpcCode: -32602, data: { why: 1 } };
    };
    await assert.rejects(client.call('boom'), (err: unknown) => {
      assert.ok(err instanceof WebviewBridgeError);
      assert.equal(err.code, 'plugin_error');
      assert.equal(err.status, 422);
      assert.equal(err.rpcCode, -32602);
      assert.deepEqual(err.data, { why: 1 });
      return true;
    });

    host.answer = () => new Promise(() => {});
    const ac = new AbortController();
    const pending = client.call('slow', undefined, { signal: ac.signal });
    ac.abort();
    await assert.rejects(pending, (err: unknown) => err instanceof WebviewBridgeError && err.code === 'aborted');
    assert.equal(host.calls.at(-1)?.signal?.aborted, true, 'the page is told to cancel');

    await assert.rejects(client.call('slow', undefined, { timeoutMs: 10 }), (err: unknown) => err instanceof WebviewBridgeError && err.code === 'timeout');
    assert.equal(host.calls.at(-1)?.timeoutMs, 10);
  });

  it('fans page events out by kind, and a dispose from the page ends the client and its pending calls', async () => {
    let client!: WebviewClient;
    const def = defineView((c) => {
      client = c;
    });
    const host = fakeHost();
    await def.mount(host.bridge, root);
    const seen: string[] = [];
    client.on('tick', (d) => seen.push(`tick:${JSON.stringify(d)}`));
    client.onThemeChange((t) => seen.push(`theme:${t.resolved}`));
    client.onLocaleChange((l) => seen.push(`locale:${l}`));
    client.onVisibilityChange((v) => seen.push(`visible:${v}`));
    client.onMissedEvents(() => seen.push('missed'));
    client.onParamsChange((p) => seen.push(`params:${JSON.stringify(p)}`));
    client.onClose((r) => seen.push(`close:${r}`));
    host.emit({ type: 'event', event: 'tick', data: 1 });
    host.emit({ type: 'event', event: 'other', data: 2 });
    host.emit({ type: 'theme', theme: { resolved: 'light', tokens: {} } });
    host.emit({ type: 'locale', locale: 'en' });
    host.emit({ type: 'visibility', visible: false });
    host.emit({ type: 'missedEvents' });
    host.emit({ type: 'params', params: { iterationId: 'x' } });
    assert.equal(client.context.locale, 'en');
    assert.deepEqual(client.context.params, { iterationId: 'x' });
    host.answer = () => new Promise(() => {});
    const pending = client.call('slow');
    host.emit({ type: 'dispose', reason: 'plugin_stopped' });
    await assert.rejects(pending, (err: unknown) => err instanceof WebviewBridgeError && err.code === 'closed');
    assert.deepEqual(seen, [
      'tick:1',
      'theme:light',
      'locale:en',
      'visible:false',
      'missed',
      'params:{"iterationId":"x"}',
      'close:plugin_stopped',
    ]);
    await assert.rejects(client.call('after'), (err: unknown) => err instanceof WebviewBridgeError && err.code === 'closed');
  });

  it('passes page actions through, and maps a stream failure', async () => {
    let client!: WebviewClient;
    const def = defineView((c) => {
      client = c;
    });
    const host = fakeHost();
    await def.mount(host.bridge, root);
    client.openTopic('  t1 ');
    client.openTopic('   ');
    client.openSettings();
    client.openView('iterations', { params: { iterationId: 'a' }, key: 'detail:a' });
    client.setTitle('  Iteration A ');
    assert.deepEqual(await client.downloadFile('report'), { streamId: 's-report' });
    await assert.rejects(client.openStream('pty'), (err: unknown) => err instanceof WebviewBridgeError && err.status === 404);
    client.close();
    assert.deepEqual(host.actions, ['topic:t1', 'settings', 'view:iterations:{"params":{"iterationId":"a"},"key":"detail:a"}', 'title:Iteration A', 'close']);
  });

  it('waits for an async setup and runs its cleanup when the page unmounts', async () => {
    const order: string[] = [];
    const def = defineView(async () => {
      await Promise.resolve();
      order.push('mounted');
      return () => order.push('cleanup');
    });
    const cleanup = await def.mount(fakeHost().bridge, root);
    (cleanup as () => void)();
    assert.deepEqual(order, ['mounted', 'cleanup']);
  });
});

describe('requireUI', () => {
  it('reads the runtime the page put on itself and checks its version', () => {
    const scope: Record<string, unknown> = {};
    assert.equal(getUI(scope), null);
    assert.throws(() => requireUI(1, scope), /not on this page/);
    scope[WEBVIEW_UI_GLOBAL] = { version: WEBVIEW_UI_VERSION };
    assert.equal(getUI(scope)?.version, WEBVIEW_UI_VERSION);
    assert.throws(() => requireUI(WEBVIEW_UI_VERSION + 1, scope), /older than required/);
  });
});
