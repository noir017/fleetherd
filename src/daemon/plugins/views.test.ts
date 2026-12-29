import crypto from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { GatewayPluginManifest } from './manifest.js';
import type { PluginSession } from './session.js';
import {
  buildViewDocument,
  MAX_VIEW_ASSET_CHUNK_BYTES,
  MAX_VIEW_IN_FLIGHT_CALLS,
  MAX_VIEW_MESSAGE_BYTES,
  MAX_VIEW_TOTAL_BYTES,
  PluginViewManager,
  UI_VIEWS_CAPABILITY,
  ViewAssetError,
  VIEWS_METHODS,
  type PluginViewRuntime,
} from './views.js';

function makeManifest(views: Array<{ id: string; title: string; place: 'page' | 'topic' }>): GatewayPluginManifest {
  return {
    apiVersion: 1,
    id: 'demo-view',
    name: 'Demo View',
    version: '1.0.0',
    entry: { runtime: 'node', path: 'plugin.mjs' },
    capabilities: { required: [UI_VIEWS_CAPABILITY], optional: [] },
    contributes: { views },
  };
}

function makeFakeSession(handlers: {
  request: (
    method: string,
    params?: Record<string, unknown>,
    opts?: { timeoutMs?: number; signal?: AbortSignal }
  ) => Promise<unknown>;
  notify?: (method: string, params?: unknown) => void;
}): PluginSession {
  return {
    request: vi.fn(
      (
        method: string,
        params?: Record<string, unknown>,
        opts?: { timeoutMs?: number; signal?: AbortSignal }
      ) => handlers.request(method, params, opts)
    ),
    notify: vi.fn((method: string, params?: unknown) => {
      handlers.notify?.(method, params);
    }),
  } as unknown as PluginSession;
}

describe('buildViewDocument', () => {
  it('generates sha256 script-src hash and strict isolation CSP', () => {
    const js = 'console.log("hello isolated view");';
    const doc = buildViewDocument({
      title: 'My <View>',
      html: '<main id="root">hi</main>',
      css: 'body { color: red; }',
      js,
    });
    const expectedHash = crypto.createHash('sha256').update(js, 'utf8').digest('base64');
    expect(doc.csp).toContain(`script-src 'sha256-${expectedHash}'`);
    expect(doc.csp).toContain("default-src 'none'");
    expect(doc.csp).toContain("connect-src 'none'");
    expect(doc.csp).toContain("frame-ancestors 'self'");
    expect(doc.csp).toContain('sandbox allow-scripts allow-forms');
    expect(doc.html).toContain('<title>My &lt;View&gt;</title>');
    expect(doc.html).toContain(`<script>${js}</script>`);
    expect(doc.html).toContain('<style>body { color: red; }</style>');
  });

  it('uses script-src none when JS is empty', () => {
    const doc = buildViewDocument({ title: 'Static', html: '<p>ok</p>', css: '', js: '' });
    expect(doc.csp).toContain("script-src 'none'");
    expect(doc.html).not.toContain('<script>');
  });

  it('rejects </script in JS and </style in CSS case-insensitively', () => {
    expect(() =>
      buildViewDocument({ title: 'Bad JS', html: '', css: '', js: 'const x = "</ScRiPt>";' })
    ).toThrow(ViewAssetError);
    expect(() =>
      buildViewDocument({ title: 'Bad CSS', html: '', css: '/* </STYLE> */', js: '' })
    ).toThrow(ViewAssetError);
  });

  it('rejects total assets exceeding 5 MiB', () => {
    const big = 'a'.repeat(MAX_VIEW_TOTAL_BYTES + 1);
    expect(() => buildViewDocument({ title: 'Too Big', html: big, css: '', js: '' })).toThrow(ViewAssetError);
  });
});

describe('PluginViewManager', () => {
  it('loads chunked assets, caches assembled document, and invalidates on plugin generation change', async () => {
    let assetCalls = 0;
    const notifications: Array<{ method: string; params: unknown }> = [];
    const session = makeFakeSession({
      request: async (method, params) => {
        if (method === VIEWS_METHODS.asset) {
          assetCalls += 1;
          const p = params as { view: string; part: string; offset: number };
          if (p.part === 'html') {
            if (p.offset === 0) return { text: '<div id="a">', next: 12 };
            return { text: 'hello</div>' };
          }
          if (p.part === 'js') return { text: 'window.__ok = 1;' };
          return { text: 'body{margin:0}' };
        }
        if (method === VIEWS_METHODS.open) {
          return { ok: true };
        }
        throw new Error(`unexpected method ${method}`);
      },
      notify: (method, params) => notifications.push({ method, params }),
    });

    let runtime: PluginViewRuntime = {
      id: 'demo-view',
      version: '1.0.0',
      state: 'running',
      generation: 1,
      capabilities: [UI_VIEWS_CAPABILITY],
      manifest: makeManifest([{ id: 'dash', title: 'Dashboard', place: 'page' }]),
      session,
    };

    let clock = 1000;
    const manager = new PluginViewManager({
      getPlugin: (id) => (id === 'demo-view' ? runtime : undefined),
      now: () => clock,
      sweepIntervalMs: 0,
    });

    const open1 = await manager.open({
      plugin: 'demo-view',
      view: 'dash',
      sessionKey: 'cookie:sess-a',
    });
    expect(open1.ok).toBe(true);
    if (!open1.ok) return;
    expect(open1.instance).toMatch(/^[0-9a-f]{64}$/);
    expect(open1.url).toBe(`plugin-view/${open1.instance}`);
    expect(assetCalls).toBe(4); // 2 html chunks + 1 js + 1 css

    // Second open uses cache
    const open2 = await manager.open({
      plugin: 'demo-view',
      view: 'dash',
      sessionKey: 'cookie:sess-a',
    });
    expect(open2.ok).toBe(true);
    expect(assetCalls).toBe(4);

    // Render enforces exact session ownership
    expect(manager.render(open1.instance, 'cookie:sess-a')?.html).toContain('<div id="a">hello</div>');
    expect(manager.render(open1.instance, 'cookie:sess-b')).toBeUndefined();

    // Heartbeat refreshes TTL; advancing past 10 minutes expires instance
    clock += 5 * 60_000;
    expect(manager.heartbeat(open1.instance, 'cookie:sess-a')).toBe(true);
    expect(manager.heartbeat(open1.instance, 'cookie:sess-b')).toBe(false);
    clock += 10 * 60_000 + 1;
    expect(manager.render(open1.instance, 'cookie:sess-a')).toBeUndefined();
    expect(notifications.some((n) => n.method === VIEWS_METHODS.close)).toBe(true);

    // Invalidation clears cache and closes remaining instances
    manager.invalidatePlugin('demo-view', 'restarted');
    runtime = { ...runtime, generation: 2 };
    const open3 = await manager.open({
      plugin: 'demo-view',
      view: 'dash',
      sessionKey: 'cookie:sess-a',
    });
    expect(open3.ok).toBe(true);
    expect(assetCalls).toBe(8);
    manager.dispose();
  });

  it('rejects oversized single asset chunk (> 256 KiB)', async () => {
    const session = makeFakeSession({
      request: async (method) => {
        if (method === VIEWS_METHODS.asset) {
          return { text: 'x'.repeat(MAX_VIEW_ASSET_CHUNK_BYTES + 1) };
        }
        return {};
      },
    });
    const runtime: PluginViewRuntime = {
      id: 'demo-view',
      version: '1.0.0',
      state: 'running',
      generation: 1,
      capabilities: [UI_VIEWS_CAPABILITY],
      manifest: makeManifest([{ id: 'dash', title: 'Dashboard', place: 'page' }]),
      session,
    };
    const manager = new PluginViewManager({
      getPlugin: () => runtime,
      sweepIntervalMs: 0,
    });
    const res = await manager.open({
      plugin: 'demo-view',
      view: 'dash',
      sessionKey: 'cookie:s1',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('asset_invalid');
    }
    manager.dispose();
  });

  it('denies open when ui.views capability is not granted or plugin rejects', async () => {
    const session = makeFakeSession({
      request: async (method) => {
        if (method === VIEWS_METHODS.asset) return { text: '' };
        if (method === VIEWS_METHODS.open) throw new Error('topic not allowed');
        return {};
      },
    });
    const noCap: PluginViewRuntime = {
      id: 'demo-view',
      version: '1.0.0',
      state: 'running',
      generation: 1,
      capabilities: [],
      manifest: makeManifest([{ id: 'dash', title: 'Dashboard', place: 'page' }]),
      session,
    };
    const manager1 = new PluginViewManager({ getPlugin: () => noCap, sweepIntervalMs: 0 });
    const r1 = await manager1.open({
      plugin: 'demo-view',
      view: 'dash',
      sessionKey: 'cookie:s1',
    });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.code).toBe('capability_unavailable');
    manager1.dispose();

    const withCap: PluginViewRuntime = { ...noCap, capabilities: [UI_VIEWS_CAPABILITY] };
    const manager2 = new PluginViewManager({ getPlugin: () => withCap, sweepIntervalMs: 0 });
    const r2 = await manager2.open({
      plugin: 'demo-view',
      view: 'dash',
      sessionKey: 'cookie:s1',
    });
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.code).toBe('plugin_error');
      expect(r2.error).toContain('topic not allowed');
    }
    manager2.dispose();
  });

  it('forwards views.call with gateway-minted context, enforces 32 in-flight cap, size cap, cancellation, and redacts audit logs', async () => {
    const logs: string[] = [];
    const resolvers: Array<() => void> = [];
    let abortedCalls = 0;
    let seenContext: Record<string, unknown> | undefined;

    const session = makeFakeSession({
      request: async (method, params, opts) => {
        if (method === VIEWS_METHODS.asset) return { text: '<main/>' };
        if (method === VIEWS_METHODS.open) return { ok: true };
        if (method === VIEWS_METHODS.call) {
          seenContext = params?.context as Record<string, unknown>;
          if (params?.method === 'hang') {
            return await new Promise((resolve, reject) => {
              const onAbort = () => {
                abortedCalls += 1;
                reject(new Error('aborted'));
              };
              opts?.signal?.addEventListener('abort', onAbort, { once: true });
              resolvers.push(() => {
                opts?.signal?.removeEventListener('abort', onAbort);
                resolve({ done: true });
              });
            });
          }
          if (params?.method === 'bigResponse') {
            return { blob: 'z'.repeat(MAX_VIEW_MESSAGE_BYTES + 100) };
          }
          return { secretResult: 'top-secret-output' };
        }
        return {};
      },
    });

    const runtime: PluginViewRuntime = {
      id: 'demo-view',
      version: '1.0.0',
      state: 'running',
      generation: 1,
      capabilities: [UI_VIEWS_CAPABILITY],
      manifest: makeManifest([{ id: 'dash', title: 'Dashboard', place: 'page' }]),
      session,
    };
    const manager = new PluginViewManager({
      getPlugin: () => runtime,
      sweepIntervalMs: 0,
      onLog: (m) => logs.push(m),
    });

    const opened = await manager.open({ plugin: 'demo-view', view: 'dash', sessionKey: 'cookie:s1' });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    // Successful call with gateway-minted context & audit log without params/result
    const res = await manager.call({
      instance: opened.instance,
      sessionKey: 'cookie:s1',
      method: 'items.get',
      params: { secretParam: 'super-secret-input' },
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.result).toEqual({ secretResult: 'top-secret-output' });
    expect(seenContext).toMatchObject({ operator: 'owner', actor: 'operator', pluginId: 'demo-view', view: 'dash' });
    expect(logs.some((l) => l.includes('views.call') && l.includes('method=items.get') && l.includes('outcome=ok'))).toBe(true);
    expect(logs.join('\n')).not.toContain('super-secret-input');
    expect(logs.join('\n')).not.toContain('top-secret-output');

    // Cross-session call rejected as 404
    const cross = await manager.call({
      instance: opened.instance,
      sessionKey: 'cookie:other',
      method: 'items.get',
    });
    expect(cross.ok).toBe(false);
    if (!cross.ok) expect(cross.status).toBe(404);

    // Oversized request rejected as 413
    const bigReq = await manager.call({
      instance: opened.instance,
      sessionKey: 'cookie:s1',
      method: 'items.put',
      params: { data: 'a'.repeat(MAX_VIEW_MESSAGE_BYTES + 10) },
    });
    expect(bigReq.ok).toBe(false);
    if (!bigReq.ok) expect(bigReq.status).toBe(413);

    // Oversized response rejected as 413
    const bigRes = await manager.call({
      instance: opened.instance,
      sessionKey: 'cookie:s1',
      method: 'bigResponse',
    });
    expect(bigRes.ok).toBe(false);
    if (!bigRes.ok) expect(bigRes.status).toBe(413);

    // 32 in-flight cap -> 33rd rejected immediately with 429
    const pending = Array.from({ length: MAX_VIEW_IN_FLIGHT_CALLS }, () =>
      manager.call({ instance: opened.instance, sessionKey: 'cookie:s1', method: 'hang' })
    );
    const overflow = await manager.call({ instance: opened.instance, sessionKey: 'cookie:s1', method: 'hang' });
    expect(overflow.ok).toBe(false);
    if (!overflow.ok) expect(overflow.status).toBe(429);

    // Closing the view aborts all in-flight calls
    expect(manager.close(opened.instance, 'cookie:s1')).toBe(true);
    const settled = await Promise.all(pending);
    expect(settled.every((r) => !r.ok && r.code === 'cancelled')).toBe(true);
    expect(abortedCalls).toBe(MAX_VIEW_IN_FLIGHT_CALLS);
    manager.dispose();
  });

  it('routes ui.emit to targeted instance or all open instances of a view with sessionKey metadata', async () => {
    const session = makeFakeSession({
      request: async (method) => (method === VIEWS_METHODS.asset ? { text: '<main/>' } : { ok: true }),
    });
    const runtime: PluginViewRuntime = {
      id: 'demo-view',
      version: '1.0.0',
      state: 'running',
      generation: 1,
      capabilities: [UI_VIEWS_CAPABILITY],
      manifest: makeManifest([{ id: 'dash', title: 'Dashboard', place: 'page' }]),
      session,
    };
    const manager = new PluginViewManager({ getPlugin: () => runtime, sweepIntervalMs: 0 });
    const received: Array<{ sessionKey: string; instance: string; event: string; data?: unknown }> = [];
    manager.subscribeEvents((ev) => received.push(ev));

    const a = await manager.open({ plugin: 'demo-view', view: 'dash', sessionKey: 'cookie:A' });
    const b = await manager.open({ plugin: 'demo-view', view: 'dash', sessionKey: 'cookie:B' });
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;

    // Single instance target
    const r1 = manager.emitFromPlugin('demo-view', { instance: a.instance, event: 'ping', data: { n: 1 } });
    expect(r1.delivered).toBe(1);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ sessionKey: 'cookie:A', instance: a.instance, event: 'ping', data: { n: 1 } });

    // Broadcast to all open instances of view
    const r2 = manager.emitFromPlugin('demo-view', { view: 'dash', event: 'refresh' });
    expect(r2.delivered).toBe(2);
    expect(received).toHaveLength(3);

    // Other plugin cannot emit to demo-view's instance
    const r3 = manager.emitFromPlugin('other-plugin', { instance: a.instance, event: 'hijack' });
    expect(r3.delivered).toBe(0);

    // Oversized ui.emit rejected
    expect(() =>
      manager.emitFromPlugin('demo-view', { instance: a.instance, event: 'big', data: 'x'.repeat(MAX_VIEW_MESSAGE_BYTES) })
    ).toThrow(/1 MiB|limit/);

    manager.dispose();
  });

  it('injects gateway UI bundle before plugin assets when ui: 1, omits it when unset, and shows upgrade notice for ui: 99', async () => {
    const uiJs = 'window.__FLEETHERD_UI__={version:1};';
    const uiCss = '.fh-btn{color:red}';
    const pluginJs = 'console.log("plugin");';
    const pluginCss = '.my-view{padding:8px}';

    const session = makeFakeSession({
      request: async (method, params) => {
        if (method === 'views.open') return { ok: true };
        if (method === 'views.asset') {
          const part = String(params?.part);
          if (part === 'html') return { text: '<div id="app"></div>' };
          if (part === 'js') return { text: pluginJs };
          if (part === 'css') return { text: pluginCss };
        }
        return { text: '' };
      },
    });

    const manifest = makeManifest([
      { id: 'with-ui', title: 'With UI', place: 'page' },
      { id: 'plain', title: 'Plain', place: 'page' },
      { id: 'future', title: 'Future UI', place: 'page' },
    ]);
    const views = manifest.contributes!.views! as Array<{ id: string; title: string; place: 'page' | 'topic'; ui?: number }>;
    views[0]!.ui = 1;
    views[2]!.ui = 99;

    const runtime: PluginViewRuntime = {
      id: 'ui-demo',
      version: '1.0.0',
      state: 'running',
      generation: 1,
      capabilities: [UI_VIEWS_CAPABILITY],
      manifest,
      session,
    };

    const manager = new PluginViewManager({
      getPlugin: () => runtime,
      getUiAssets: (v) => (v === 1 ? { js: uiJs, css: uiCss } : null),
      sweepIntervalMs: 0,
    });

    // ui: 1 -> injects gateway UI before plugin assets and adds both sha256 hashes
    const openUi = await manager.open({ plugin: 'ui-demo', view: 'with-ui', sessionKey: 'cookie:1' });
    expect(openUi.ok).toBe(true);
    if (!openUi.ok) return;
    const docUi = manager.render(openUi.instance, 'cookie:1');
    expect(docUi).toBeDefined();
    expect(docUi!.html.indexOf(uiCss)).toBeGreaterThan(-1);
    expect(docUi!.html.indexOf(uiCss)).toBeLessThan(docUi!.html.indexOf(pluginCss));
    expect(docUi!.html.indexOf(uiJs)).toBeGreaterThan(-1);
    expect(docUi!.html.indexOf(uiJs)).toBeLessThan(docUi!.html.indexOf(pluginJs));
    const uiHash = crypto.createHash('sha256').update(uiJs, 'utf8').digest('base64');
    const pluginHash = crypto.createHash('sha256').update(pluginJs, 'utf8').digest('base64');
    expect(docUi!.csp).toContain(`script-src 'sha256-${uiHash}' 'sha256-${pluginHash}'`);

    // plain (no ui) -> no gateway UI injected
    const openPlain = await manager.open({ plugin: 'ui-demo', view: 'plain', sessionKey: 'cookie:1' });
    expect(openPlain.ok).toBe(true);
    if (!openPlain.ok) return;
    const docPlain = manager.render(openPlain.instance, 'cookie:1');
    expect(docPlain!.html).not.toContain(uiJs);
    expect(docPlain!.html).not.toContain(uiCss);
    expect(docPlain!.csp).toContain(`script-src 'sha256-${pluginHash}'`);

    // ui: 99 -> renders clear upgrade notice with script-src 'none'
    const openFuture = await manager.open({ plugin: 'ui-demo', view: 'future', sessionKey: 'cookie:1' });
    expect(openFuture.ok).toBe(true);
    if (!openFuture.ok) return;
    const docFuture = manager.render(openFuture.instance, 'cookie:1');
    expect(docFuture!.html).toContain('这个插件要的界面版本比网关新，请升级网关');
    expect(docFuture!.html).toContain('v99');
    expect(docFuture!.html).not.toContain(pluginJs);
    expect(docFuture!.csp).toContain("script-src 'none'");

    manager.dispose();

    // Missing built assets -> clear 503 failure
    const managerMissing = new PluginViewManager({
      getPlugin: () => runtime,
      getUiAssets: () => null,
      sweepIntervalMs: 0,
    });
    const missingRes = await managerMissing.open({ plugin: 'ui-demo', view: 'with-ui', sessionKey: 'cookie:1' });
    expect(missingRes.ok).toBe(false);
    if (!missingRes.ok) {
      expect(missingRes.status).toBe(503);
    }
    managerMissing.dispose();
  });
});
