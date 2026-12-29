import crypto from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { GatewayPluginManifest } from './manifest.js';
import type { PluginSession } from './session.js';
import {
  buildViewDocument,
  MAX_VIEW_ASSET_CHUNK_BYTES,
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
  request: (method: string, params?: unknown) => Promise<unknown>;
  notify?: (method: string, params?: unknown) => void;
}): PluginSession {
  return {
    request: vi.fn((method: string, params?: unknown) => handlers.request(method, params)),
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
});
