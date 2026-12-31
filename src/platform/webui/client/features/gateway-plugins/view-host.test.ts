// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ViewDefinition } from './view-bridge.js';
import { setLocale } from '../../i18n/index.js';
import type { PluginContext } from '../../plugins/api.js';
import { setTheme } from '../../theme.js';
import { PluginViewHost } from './view-host.js';
import { PluginViewRuntime } from './view-runtime.js';

// The SDK a plugin builds with (sdk/webview), loaded at run time: it lives outside this package's sources.
const SDK_VIEW = '../../../../../../sdk/webview/src/view.js';
const { defineView } = (await import(/* @vite-ignore */ SDK_VIEW)) as {
  defineView: (setup: (client: WebviewClient, root: HTMLElement) => void | (() => void)) => ViewDefinition;
};

/** The part of the SDK's `WebviewClient` these tests use. */
interface WebviewClient {
  readonly context: { readonly plugin: string; readonly view: string; readonly instance: string; readonly params?: Readonly<Record<string, unknown>> };
  readonly closed: boolean;
  call(method: string, params?: unknown, options?: { readonly signal?: AbortSignal }): Promise<unknown>;
  on(event: string, handler: (data: unknown) => void): () => void;
  onMissedEvents(handler: () => void): () => void;
  onThemeChange(handler: (theme: { readonly resolved: string }) => void): () => void;
  onLocaleChange(handler: (locale: string) => void): () => void;
  onVisibilityChange(handler: (visible: boolean) => void): () => void;
  onParamsChange(handler: (params: unknown) => void): () => void;
  openTopic(topicId: string): void;
  openView(view: string, options?: unknown): void;
  setTitle(title: string): void;
}

const INSTANCE = 'a'.repeat(64);
const JS = 'api/gateway-plugins/views/assets/demo/AAAAAAAAAAAAAAAAAAAAAA/index.js';
const CSS = 'api/gateway-plugins/views/assets/demo/AAAAAAAAAAAAAAAAAAAAAA/index.css';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

interface Harness {
  readonly host: PluginViewHost;
  readonly calls: Array<{ url: string; body: Record<string, unknown> | undefined }>;
  readonly imports: string[];
  client(): WebviewClient;
  answer: (url: string, body: Record<string, unknown> | undefined) => Response | Promise<Response>;
  readonly cleanups: string[];
}

function harness(
  opts: {
    readonly topic?: string;
    readonly params?: Record<string, unknown>;
    readonly onTitleChange?: (title: string) => void;
    readonly onOpenView?: (view: string, o: unknown) => void;
    readonly ctx?: PluginContext;
  } = {},
): Harness {
  let client: WebviewClient | null = null;
  const cleanups: string[] = [];
  const view = defineView((c, root) => {
    client = c;
    root.querySelector('.slot')!.textContent = `mounted ${c.context.view}`;
    return () => cleanups.push(c.context.instance);
  });
  const imports: string[] = [];
  const runtime = new PluginViewRuntime({
    doc: document,
    win: window,
    importModule: async (url) => {
      imports.push(url);
      return { default: view };
    },
  });
  const calls: Harness['calls'] = [];
  const h: Harness = {
    calls,
    imports,
    cleanups,
    client: () => {
      if (!client) throw new Error('not mounted');
      return client;
    },
    answer: (url) => {
      if (url === '/api/gateway-plugins/views/open') {
        return jsonResponse({ ok: true, instance: INSTANCE, title: 'Board', assets: { html: '<div class="slot"></div>', js: JS, css: CSS } });
      }
      return jsonResponse({ ok: true });
    },
    host: undefined as unknown as PluginViewHost,
  };
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    calls.push({ url, body });
    return h.answer(url, body);
  });
  (h as { host: PluginViewHost }).host = new PluginViewHost({
    plugin: 'demo',
    view: 'board',
    ...(opts.topic ? { topic: opts.topic } : {}),
    ...(opts.params ? { params: opts.params } : {}),
    runtime,
    deps: { doc: document, win: window, fetchFn, heartbeatMs: 0 },
    ...(opts.onTitleChange ? { onTitleChange: opts.onTitleChange } : {}),
    ...(opts.onOpenView ? { onOpenView: opts.onOpenView } : {}),
    ...(opts.ctx ? { ctx: opts.ctx } : {}),
  });
  document.body.appendChild(h.host.element);
  return h;
}

/** The stylesheet link resolves when it loads; jsdom does not load it, so the test does. */
function loadStyles(): void {
  for (const link of document.querySelectorAll<HTMLLinkElement>('link[data-gwp-view-style]')) link.dispatchEvent(new Event('load'));
}

async function openAndMount(h: Harness): Promise<void> {
  const opening = h.host.open();
  await vi.waitFor(() => {
    loadStyles();
    expect(h.host.state()).toBe('ready');
  });
  await opening;
}

describe('PluginViewHost', () => {
  beforeEach(() => {
    document.head.querySelectorAll('link').forEach((l) => l.remove());
  });

  it("runs the plugin's module on the page: markup, stylesheet, and a client with that view's context", async () => {
    const h = harness({ params: { iterationId: 'x' } });
    expect(h.host.state()).toBe('loading');
    await openAndMount(h);
    expect(h.calls[0]).toEqual({ url: '/api/gateway-plugins/views/open', body: { plugin: 'demo', view: 'board', params: { iterationId: 'x' } } });
    expect(h.imports).toEqual([new URL(JS, document.baseURI).href]);
    const link = document.querySelector<HTMLLinkElement>('link[data-gwp-view-style="demo"]');
    expect(link?.href).toBe(new URL(CSS, document.baseURI).href);
    expect(h.host.element.dataset.gwpViewPlugin).toBe('demo');
    expect(h.host.root().querySelector('.slot')?.textContent).toBe('mounted board');
    expect(h.client().context).toMatchObject({ plugin: 'demo', view: 'board', instance: INSTANCE, params: { iterationId: 'x' } });
    expect(document.querySelector('iframe')).toBeNull();
    // The page's own component runtime is there for requireUI()
    expect((window as unknown as { __FLEETHERD_UI__?: { version: number } }).__FLEETHERD_UI__?.version).toBe(1);

    h.host.dispose();
    expect(h.cleanups).toEqual([INSTANCE]);
    expect(h.client().closed).toBe(true);
    expect(h.calls.some((c) => c.url === '/api/gateway-plugins/views/close' && c.body?.instance === INSTANCE)).toBe(true);
  });

  it('loads a module once per address however many views run it', async () => {
    const h1 = harness();
    await openAndMount(h1);
    const runtime = (h1.host as unknown as { _opts: { runtime: PluginViewRuntime } })._opts.runtime;
    const again = await runtime.module(JS);
    expect(h1.imports).toHaveLength(1);
    expect(again.kind).toBe('fleetherd.view/1');
    expect(document.querySelectorAll(`link[href="${new URL(CSS, document.baseURI).href}"]`)).toHaveLength(1);
    h1.host.dispose();
  });

  it('routes calls through the gateway with the instance, maps failures, and cancels on abort', async () => {
    const h = harness();
    await openAndMount(h);
    h.answer = (url, body) => {
      if (url !== '/api/gateway-plugins/views/call') return jsonResponse({ ok: true });
      if (body?.method === 'echo') return jsonResponse({ ok: true, result: { got: body.params } });
      if (body?.method === 'slow') return new Promise<Response>(() => {});
      return jsonResponse({ ok: false, code: 'plugin_error', error: 'nope', rpcCode: -32602 }, 422);
    };
    await expect(h.client().call('echo', { a: 1 })).resolves.toEqual({ got: { a: 1 } });
    expect(h.calls.at(-1)).toEqual({ url: '/api/gateway-plugins/views/call', body: { instance: INSTANCE, method: 'echo', params: { a: 1 } } });
    await expect(h.client().call('bad')).rejects.toMatchObject({ name: 'WebviewBridgeError', code: 'plugin_error', status: 422, rpcCode: -32602 });
    const ac = new AbortController();
    const slow = h.client().call('slow', undefined, { signal: ac.signal });
    ac.abort();
    await expect(slow).rejects.toMatchObject({ code: 'aborted' });
    h.host.dispose();
  });

  it("delivers the plugin's pushes for its instance only, a gap as missedEvents, and theme, language and visibility", async () => {
    const listeners = new Map<string, Set<(e: unknown) => void>>();
    const ctx = {
      events: {
        on: (k: string, cb: (e: unknown) => void) => {
          if (!listeners.has(k)) listeners.set(k, new Set());
          listeners.get(k)!.add(cb);
          return { dispose: () => listeners.get(k)!.delete(cb) };
        },
      },
    };
    const fire = (k: string, e: unknown): void => listeners.get(k)?.forEach((cb) => cb(e));
    const h = harness({ ctx: ctx as unknown as PluginContext });
    await openAndMount(h);
    const seen: string[] = [];
    const c = h.client();
    c.on('tick', (d) => seen.push(`tick:${JSON.stringify(d)}`));
    c.onMissedEvents(() => seen.push('missed'));
    c.onThemeChange((t) => seen.push(`theme:${t.resolved}`));
    c.onLocaleChange((l) => seen.push(`locale:${l}`));
    c.onVisibilityChange((v) => seen.push(`visible:${v}`));
    fire('gatewayPlugins.viewEvent', { instance: INSTANCE, plugin: 'demo', view: 'board', event: 'tick', data: 1 });
    fire('gatewayPlugins.viewEvent', { instance: 'b'.repeat(64), plugin: 'demo', view: 'board', event: 'tick', data: 2 });
    fire('stream.state', { state: 'reconnecting' });
    fire('stream.state', { state: 'open' });
    setTheme('light');
    document.documentElement.dataset.theme = 'light';
    setLocale('zh-CN');
    h.host.setVisible(false);
    h.host.setVisible(true);
    await vi.waitFor(() => expect(seen).toContain('theme:light'));
    expect(seen.filter((s) => s.startsWith('tick'))).toEqual(['tick:1']);
    expect(seen).toContain('missed');
    expect(seen).toContain('locale:zh-CN');
    expect(seen).toContain('visible:false');
    expect(seen.at(-1)).toBe('visible:true');
    setLocale('en');
    h.host.dispose();
  });

  it('keeps the view mounted while it is parked and puts back where it was scrolled', async () => {
    const h = harness();
    await openAndMount(h);
    const slot = h.host.root().querySelector<HTMLElement>('.slot')!;
    slot.scrollTop = 120;
    const before = h.client();
    h.host.detachToPark();
    expect(h.host.element.isConnected).toBe(false);
    slot.scrollTop = 0;
    const back = document.createElement('div');
    document.body.appendChild(back);
    h.host.reattachTo(back);
    expect(slot.scrollTop).toBe(120);
    expect(h.client()).toBe(before);
    expect(before.closed).toBe(false);
    expect(h.calls.filter((c) => c.url === '/api/gateway-plugins/views/open')).toHaveLength(1);
    h.host.dispose();
  });

  it('hands new params to the mounted view instead of opening it again, and passes openView up', async () => {
    const opened: Array<[string, unknown]> = [];
    const h = harness({ onOpenView: (view, o) => opened.push([view, o]) });
    await openAndMount(h);
    const got: unknown[] = [];
    h.client().onParamsChange((p) => got.push(p));
    h.host.setParams({ iterationId: 'y' });
    expect(got).toEqual([{ iterationId: 'y' }]);
    expect(h.client().context.params).toEqual({ iterationId: 'y' });
    h.client().openView('board', { params: { iterationId: 'z' }, key: 'detail:z', mode: 'fullscreen' });
    h.client().openView('board', { params: { iterationId: 't' }, key: 'detail:t', mode: 'tab' });
    expect(opened).toEqual([
      ['board', { params: { iterationId: 'z' }, key: 'detail:z', mode: 'fullscreen' }],
      ['board', { params: { iterationId: 't' }, key: 'detail:t', mode: 'tab' }],
    ]);
    expect(h.calls.filter((c) => c.url === '/api/gateway-plugins/views/open')).toHaveLength(1);
    h.host.dispose();
  });

  it('opens a topic from a conversation key, a channel/topic address, or a bare id', async () => {
    const open = vi.fn();
    const ctx = {
      events: { on: () => ({ dispose: () => undefined }) },
      topics: { open },
    };
    const h = harness({ ctx: ctx as unknown as PluginContext });
    await openAndMount(h);
    h.client().openTopic('web#main#a3cd128e');
    h.client().openTopic('web:main/a3cd128e');
    h.client().openTopic('a3cd128e');
    h.client().openTopic('web#main#');
    expect(open.mock.calls).toEqual([['a3cd128e'], ['a3cd128e'], ['a3cd128e']]);
    h.host.dispose();
    h.client().openTopic('web#main#after-dispose');
    expect(open).toHaveBeenCalledTimes(3);
  });

  it('shows why it cannot open: plugin stopped, refused, topic gone, or a module without defineView', async () => {
    const h = harness({ topic: 'gone' });
    h.answer = () => jsonResponse({ ok: false, code: 'unknown_topic', error: 'Topic not found.' }, 404);
    await h.host.open();
    expect(h.host.state()).toBe('topic-missing');
    h.answer = () => jsonResponse({ ok: false, code: 'plugin_not_running', error: 'down' }, 409);
    await h.host.open();
    expect(h.host.state()).toBe('plugin-stopped');
    h.answer = () => jsonResponse({ ok: false, code: 'ui_unsupported', error: 'upgrade the gateway' }, 422);
    await h.host.open();
    expect(h.host.state()).toBe('rejected');
    expect(h.host.element.textContent).toContain('upgrade the gateway');
    h.host.dispose();

    const runtime = new PluginViewRuntime({ doc: document, win: window, importModule: async () => ({ default: { nope: 1 } }) });
    const bare = new PluginViewHost({
      plugin: 'demo',
      view: 'board',
      runtime,
      deps: {
        doc: document,
        win: window,
        heartbeatMs: 0,
        fetchFn: async (input) =>
          String(input).endsWith('/open')
            ? jsonResponse({ ok: true, instance: INSTANCE, assets: { html: '', js: 'api/x/other.js' } })
            : jsonResponse({ ok: true }),
      },
    });
    await bare.open();
    expect(bare.state()).toBe('rejected');
    expect(bare.element.textContent).toContain('defineView');
    bare.dispose();
  });

  it('updates localized manifest view title immediately on locale switch while respecting plugin setTitle overrides', async () => {
    setLocale('en');
    const titles: string[] = [];
    const h = harness({
      onTitleChange: (t) => titles.push(t),
    });
    h.answer = (url) =>
      url === '/api/gateway-plugins/views/open'
        ? jsonResponse({
            ok: true,
            instance: INSTANCE,
            title: { default: 'Iterations', 'zh-CN': '迭代' },
            assets: { html: '<div class="slot"></div>', js: JS, css: CSS },
          })
        : jsonResponse({ ok: true });
    await openAndMount(h);
    expect(titles).toEqual(['Iterations']);

    setLocale('zh-CN');
    expect(titles).toEqual(['Iterations', '迭代']);

    setLocale('en');
    expect(titles).toEqual(['Iterations', '迭代', 'Iterations']);

    // Once the view sets its own dynamic title, locale switch does not overwrite it.
    h.client().setTitle('Custom Run #42');
    expect(titles[titles.length - 1]).toBe('Custom Run #42');
    setLocale('zh-CN');
    expect(titles[titles.length - 1]).toBe('Custom Run #42');

    setLocale('en');
    h.host.dispose();
  });
});
