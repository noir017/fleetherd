// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { setLocale } from '../../i18n/index.js';
import { setTheme } from '../../theme.js';
import { PluginViewHost } from './view-host.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('PluginViewHost (D01)', () => {
  it('mounts sandboxed iframe, transitions loading -> ready -> navigated on second load, and sends close', async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, body });
      if (url === '/api/gateway-plugins/views/open') {
        return jsonResponse({ ok: true, instance: 'a'.repeat(64), url: `/plugin-view/${'a'.repeat(64)}`, title: 'Board' });
      }
      return jsonResponse({ ok: true });
    });

    const host = new PluginViewHost({
      plugin: 'demo',
      view: 'board',
      deps: { doc: document, fetchFn, heartbeatMs: 0 },
    });
    document.body.appendChild(host.element);
    expect(host.state()).toBe('loading');

    await host.open();
    const iframe = host.iframeElement();
    expect(iframe).not.toBeNull();
    expect(iframe!.getAttribute('sandbox')).toBe('allow-scripts allow-forms');
    expect(iframe!.getAttribute('src')).toBe(`/plugin-view/${'a'.repeat(64)}?theme=dark`);

    // First load -> ready, iframe stays in place
    iframe!.dispatchEvent(new Event('load'));
    expect(host.state()).toBe('ready');
    expect(host.iframeElement()).toBe(iframe);

    // Second load -> navigated, iframe torn down and close sent
    iframe!.dispatchEvent(new Event('load'));
    expect(host.state()).toBe('navigated');
    expect(host.iframeElement()).toBeNull();
    expect(calls.some((c) => c.url === '/api/gateway-plugins/views/close')).toBe(true);

    host.dispose();
  });

  it('shows plugin-stopped on 503 and rejected on 403', async () => {
    let status = 503;
    const fetchFn = vi.fn(async () =>
      jsonResponse({ ok: false, code: status === 503 ? 'plugin_not_running' : 'capability_denied', error: 'err' }, status),
    );
    const host = new PluginViewHost({
      plugin: 'demo',
      view: 'board',
      deps: { doc: document, fetchFn, heartbeatMs: 0 },
    });

    await host.open();
    expect(host.state()).toBe('plugin-stopped');

    status = 403;
    await host.open();
    expect(host.state()).toBe('rejected');

    host.dispose();
  });

  it('transfers MessageChannel port, validates messages, drops late results after cancel/dispose, forwards events & missedEvents, and auto-reopens once (D02)', async () => {
    const events = new Map<string, Set<(payload: unknown) => void>>();
    const emitEvent = (name: string, payload: unknown) => {
      for (const fn of events.get(name) ?? []) fn(payload);
    };
    const openedEditors: Array<{ kind: string; input: unknown }> = [];
    const openedTopics: string[] = [];
    const fakeCtx = {
      events: {
        on: (name: string, fn: (payload: unknown) => void) => {
          if (!events.has(name)) events.set(name, new Set());
          events.get(name)!.add(fn);
          return { dispose: () => events.get(name)?.delete(fn) };
        },
      },
      editors: {
        open: (kind: string, input: unknown) => {
          openedEditors.push({ kind, input });
        },
      },
      topics: {
        open: (topicId: string) => {
          openedTopics.push(topicId);
        },
      },
    } as unknown as import('../../plugins/api.js').PluginContext;

    let pluginState = 'running';
    const storeListeners = new Set<() => void>();
    const fakeStore = {
      plugins: () => [{ id: 'demo', state: pluginState }],
      onDidChange: (fn: () => void) => {
        storeListeners.add(fn);
        return { dispose: () => storeListeners.delete(fn) };
      },
    } as unknown as import('./store.js').GatewayPluginsStore;

    let openCount = 0;
    let resolveSlow: ((res: Response) => void) | null = null;
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/gateway-plugins/views/open') {
        openCount += 1;
        const inst = String(openCount).padStart(64, '0');
        return jsonResponse({ ok: true, instance: inst, url: `plugin-view/${inst}`, title: 'Board' });
      }
      if (url === '/api/gateway-plugins/views/call') {
        const body = JSON.parse(String(init?.body)) as { method: string; params?: unknown };
        if (body.method === 'slow') {
          return await new Promise<Response>((resolve, reject) => {
            resolveSlow = resolve;
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        }
        return jsonResponse({ ok: true, result: { okMethod: body.method } });
      }
      return jsonResponse({ ok: true });
    });

    const warnings: string[] = [];
    const host = new PluginViewHost({
      plugin: 'demo',
      view: 'board',
      ctx: fakeCtx,
      store: fakeStore,
      deps: { doc: document, win: window, fetchFn, heartbeatMs: 0 },
      onWarn: (msg) => warnings.push(msg),
    });
    document.body.appendChild(host.element);

    // Capture port2 transferred via iframe.contentWindow.postMessage
    let receivedPort: MessagePort | null = null;
    let initPayload: unknown = null;
    await host.open();
    const iframe = host.iframeElement()!;
    const fakeWin = {
      postMessage: (data: unknown, _origin: string, transfer?: Transferable[]) => {
        initPayload = data;
        receivedPort = (transfer?.[0] as MessagePort | undefined) ?? null;
      },
    };
    Object.defineProperty(iframe, 'contentWindow', { value: fakeWin, configurable: true });
    iframe.dispatchEvent(new Event('load'));

    expect(initPayload).toMatchObject({ type: 'init', plugin: 'demo', view: 'board' });
    expect(receivedPort).not.toBeNull();

    const inbound: unknown[] = [];
    receivedPort!.onmessage = (ev) => inbound.push(ev.data);

    // Valid call -> callResult over MessagePort
    receivedPort!.postMessage({ type: 'call', id: 'c1', method: 'ping' });
    await vi.waitFor(() => expect(inbound.some((m) => (m as { id?: string }).id === 'c1')).toBe(true));
    expect(inbound.find((m) => (m as { id?: string }).id === 'c1')).toEqual({
      type: 'callResult',
      id: 'c1',
      ok: true,
      result: { okMethod: 'ping' },
    });

    // Unknown message type dropped & logged once
    receivedPort!.postMessage({ type: 'bogusType' });
    receivedPort!.postMessage({ type: 'bogusType' });
    await new Promise((r) => setTimeout(r, 20));
    expect(warnings).toHaveLength(1);

    // Cancel drops late result
    receivedPort!.postMessage({ type: 'call', id: 'c2', method: 'slow' });
    await vi.waitFor(() => expect(resolveSlow).not.toBeNull());
    receivedPort!.postMessage({ type: 'cancel', id: 'c2' });
    await new Promise((r) => setTimeout(r, 20));
    resolveSlow!(jsonResponse({ ok: true, result: { late: true } }));
    await new Promise((r) => setTimeout(r, 20));
    expect(inbound.some((m) => (m as { id?: string }).id === 'c2')).toBe(false);

    // openSettings opens plugin editor
    receivedPort!.postMessage({ type: 'openSettings' });
    await vi.waitFor(() => expect(openedEditors).toHaveLength(1));
    expect(openedEditors[0]).toEqual({ kind: 'gateway-plugin', input: { id: 'demo' } });

    // openTopic opens target topic in host workbench (normalizing canonical daemon topic IDs)
    receivedPort!.postMessage({ type: 'openTopic', topicId: 'topic-work-1' });
    receivedPort!.postMessage({ type: 'openTopic', topicId: 'web:main/ca000001' });
    await vi.waitFor(() => expect(openedTopics).toEqual(['topic-work-1', 'ca000001']));

    // Targeted view event forwarded only for matching instance
    emitEvent('gatewayPlugins.viewEvent', { instance: 'wrong', plugin: 'demo', view: 'board', event: 'ignored' });
    emitEvent('gatewayPlugins.viewEvent', { instance: host.instanceId(), plugin: 'demo', view: 'board', event: 'updated', data: { v: 1 } });
    await vi.waitFor(() => expect(inbound.some((m) => (m as { type?: string; event?: string }).event === 'updated')).toBe(true));
    expect(inbound.some((m) => (m as { event?: string }).event === 'ignored')).toBe(false);

    // SSE reconnect sends missedEvents
    emitEvent('stream.state', { state: 'reconnecting' });
    emitEvent('stream.state', { state: 'open' });
    await vi.waitFor(() => expect(inbound.some((m) => (m as { type?: string }).type === 'missedEvents')).toBe(true));

    // Plugin stops -> recovers -> auto-reopens ONCE
    pluginState = 'stopped';
    for (const fn of storeListeners) fn();
    expect(host.state()).toBe('plugin-stopped');
    expect(openCount).toBe(1);

    pluginState = 'running';
    for (const fn of storeListeners) fn();
    await vi.waitFor(() => expect(openCount).toBe(2));

    // Second stop/recover without manual retry does NOT auto-reopen again
    pluginState = 'stopped';
    for (const fn of storeListeners) fn();
    pluginState = 'running';
    for (const fn of storeListeners) fn();
    await new Promise((r) => setTimeout(r, 20));
    expect(openCount).toBe(2);

    host.dispose();
  });

  it('syncs theme, locale, visibility, and sends dispose on teardown (R03)', async () => {
    setTheme('dark');
    setLocale('en');
    document.documentElement.style.setProperty('--fh-bg', '#1f1f1f');
    document.documentElement.style.setProperty('--fh-fg', '#cccccc');

    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/gateway-plugins/views/open') {
        return jsonResponse({ ok: true, instance: 'c'.repeat(64), url: `/plugin-view/${'c'.repeat(64)}`, title: 'Board' });
      }
      return jsonResponse({ ok: true });
    });

    const host = new PluginViewHost({
      plugin: 'demo',
      view: 'board',
      deps: { doc: document, fetchFn, heartbeatMs: 0 },
    });
    document.body.appendChild(host.element);
    await host.open();

    const iframe = host.iframeElement()!;
    expect(iframe.getAttribute('src')).toBe(`/plugin-view/${'c'.repeat(64)}?theme=dark`);

    let initMsg: Record<string, unknown> | null = null;
    let receivedPort: MessagePort | null = null;
    const inbound: unknown[] = [];
    Object.defineProperty(iframe, 'contentWindow', {
      configurable: true,
      value: {
        postMessage: (msg: Record<string, unknown>, _origin: string, transfer?: Transferable[]) => {
          initMsg = msg;
          receivedPort = (transfer?.[0] as MessagePort | undefined) ?? null;
          if (receivedPort) {
            receivedPort.onmessage = (ev: MessageEvent) => inbound.push(ev.data);
          }
        },
      },
    });

    iframe.dispatchEvent(new Event('load'));
    expect(initMsg).not.toBeNull();
    expect(initMsg!['locale']).toBe('en');
    expect(initMsg!['visible']).toBe(true);
    const initTheme = initMsg!['theme'] as { resolved: string; tokens: Record<string, string> };
    expect(initTheme.resolved).toBe('dark');
    expect(initTheme.tokens['--fh-bg']).toBe('#1f1f1f');

    // Theme switch pushes theme update
    document.documentElement.style.setProperty('--fh-bg', '#ffffff');
    setTheme('light');
    await vi.waitFor(() =>
      expect(inbound.some((m) => (m as { type?: string; resolved?: string }).type === 'theme' && (m as { resolved?: string }).resolved === 'light')).toBe(true),
    );

    // Locale switch pushes locale update
    setLocale('zh-CN');
    await vi.waitFor(() =>
      expect(inbound.some((m) => (m as { type?: string; locale?: string }).type === 'locale' && (m as { locale?: string }).locale === 'zh-CN')).toBe(true),
    );

    // Visibility toggle pushes visibility update
    host.setVisible(false);
    host.setVisible(true);
    await vi.waitFor(() =>
      expect(inbound.filter((m) => (m as { type?: string }).type === 'visibility')).toEqual([
        { type: 'visibility', visible: false },
        { type: 'visibility', visible: true },
      ]),
    );

    // Dispose notifies port before closing
    host.dispose();
    await vi.waitFor(() =>
      expect(inbound.some((m) => (m as { type?: string }).type === 'dispose')).toBe(true),
    );

    // Reset globals for subsequent tests
    setTheme('dark');
    setLocale('en');
  });

  it('shows topic-missing state on unknown_topic 404 and forwards exitFullscreen from iframe (R02)', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse({ ok: false, code: 'unknown_topic', error: 'Topic not found.' }, 404),
    );
    const host = new PluginViewHost({
      plugin: 'demo',
      view: 'board',
      topic: 'deleted-topic',
      deps: { doc: document, fetchFn, heartbeatMs: 0 },
    });
    await host.open();
    expect(host.state()).toBe('topic-missing');
    host.dispose();

    let receivedPort: MessagePort | null = null;
    const onExitFullscreen = vi.fn();
    const okFetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/gateway-plugins/views/open') {
        return jsonResponse({ ok: true, instance: 'd'.repeat(64), url: `plugin-view/${'d'.repeat(64)}`, title: 'Board' });
      }
      return jsonResponse({ ok: true });
    });
    const host2 = new PluginViewHost({
      plugin: 'demo',
      view: 'board',
      onExitFullscreen,
      deps: { doc: document, fetchFn: okFetch, heartbeatMs: 0 },
    });
    document.body.appendChild(host2.element);
    await host2.open();
    const iframe = host2.iframeElement()!;
    Object.defineProperty(iframe, 'contentWindow', {
      configurable: true,
      value: {
        postMessage: (_msg: unknown, _origin: string, transfer?: Transferable[]) => {
          receivedPort = (transfer?.[0] as MessagePort | undefined) ?? null;
        },
      },
    });
    iframe.dispatchEvent(new Event('load'));
    receivedPort!.postMessage({ type: 'exitFullscreen' });
    await vi.waitFor(() => expect(onExitFullscreen).toHaveBeenCalledTimes(1));
    host2.dispose();
  });
});
