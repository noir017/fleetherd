import { describe, expect, it, vi } from 'vitest';
import type { GatewayPluginManifest } from './manifest.js';
import type { PluginSession } from './session.js';
import {
  MAX_VIEW_ASSET_CHUNK_BYTES,
  MAX_VIEW_IN_FLIGHT_CALLS,
  MAX_VIEW_MESSAGE_BYTES,
  MAX_VIEW_TOTAL_BYTES,
  PluginViewManager,
  UI_VIEWS_CAPABILITY,
  VIEWS_METHODS,
  type PluginViewRuntime,
} from './views.js';

function makeManifest(views: Array<{ id: string; title: string; place: 'page' | 'topic' | 'side'; ui?: number }>): GatewayPluginManifest {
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

describe('PluginViewManager', () => {
  it('loads chunked assets once, serves them by content-hashed address, and invalidates on plugin generation change', async () => {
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
          if (p.part === 'js') return { text: 'export default 1;' };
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
      manifest: makeManifest([
        { id: 'dash', title: 'Dashboard', place: 'page' },
        { id: 'dash-side', title: 'Dashboard', place: 'side' },
      ]),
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
    expect(open1.assets.html).toBe('<div id="a">hello</div>');
    expect(open1.assets.js).toMatch(/^api\/gateway-plugins\/views\/assets\/demo-view\/[A-Za-z0-9_-]{22}\/index\.js$/);
    expect(open1.assets.css).toMatch(/^api\/gateway-plugins\/views\/assets\/demo-view\/[A-Za-z0-9_-]{22}\/index\.css$/);
    expect(assetCalls).toBe(4); // 2 html chunks + 1 js + 1 css

    // Second open uses cache
    const open2 = await manager.open({
      plugin: 'demo-view',
      view: 'dash',
      sessionKey: 'cookie:sess-a',
    });
    expect(open2.ok).toBe(true);
    expect(assetCalls).toBe(4);

    // Another view with the same code gets the same addresses, so the browser loads it once.
    const side = await manager.open({ plugin: 'demo-view', view: 'dash-side', sessionKey: 'cookie:sess-a' });
    expect(side.ok && side.place).toBe('side');
    if (!side.ok) return;
    expect(side.assets.js).toBe(open1.assets.js);
    expect(assetCalls).toBe(8);

    const path = open1.assets.js!.split('/demo-view/')[1]!;
    const js = await manager.asset('demo-view', path);
    expect(js?.type).toBe('js');
    expect(js?.body.toString('utf8')).toBe('export default 1;');
    expect(await manager.asset('other', path)).toBeUndefined();
    // The stylesheet's rules for the whole page are confined to the plugin's views.
    const css = await manager.asset('demo-view', open1.assets.css!.split('/demo-view/')[1]!);
    expect(css?.body.toString('utf8')).toBe('[data-gwp-view-plugin="demo-view"]{margin:0}');
    expect(await manager.asset('demo-view', '../index.js')).toBeUndefined();

    // Heartbeat refreshes TTL; advancing past 10 minutes expires instance
    clock += 5 * 60_000;
    expect(manager.heartbeat(open1.instance, 'cookie:sess-a')).toBe(true);
    expect(manager.heartbeat(open1.instance, 'cookie:sess-b')).toBe(false);
    clock += 10 * 60_000 + 1;
    expect(manager.heartbeat(open1.instance, 'cookie:sess-a')).toBe(false);
    expect(notifications.some((n) => n.method === VIEWS_METHODS.close)).toBe(true);

    // Invalidation clears cache and closes remaining instances
    manager.invalidatePlugin('demo-view', 'restarted');
    expect(await manager.asset('demo-view', path)).toBeUndefined();
    runtime = { ...runtime, generation: 2 };
    const open3 = await manager.open({
      plugin: 'demo-view',
      view: 'dash',
      sessionKey: 'cookie:sess-a',
    });
    expect(open3.ok).toBe(true);
    expect(assetCalls).toBe(12);
    manager.dispose();
  });

  it('fetches a chunk beside the entry from the plugin once, by name, and refuses names that are not one file', async () => {
    const requests: Array<Record<string, unknown>> = [];
    const session = makeFakeSession({
      request: async (method, params) => {
        if (method === VIEWS_METHODS.open) return { ok: true };
        requests.push(params ?? {});
        const p = params as { part: string; name?: string };
        if (p.part === 'js') return { text: 'import("./chunk-ab12.js");' };
        if (p.part === 'file' && p.name === 'chunk-ab12.js') return { text: 'export const later = 1;' };
        return { text: '' };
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
    const manager = new PluginViewManager({ getPlugin: () => runtime, sweepIntervalMs: 0 });
    const opened = await manager.open({ plugin: 'demo-view', view: 'dash', sessionKey: 'cookie:s' });
    if (!opened.ok) throw new Error('open failed');
    expect(opened.assets.css).toBeUndefined();
    const dir = opened.assets.js!.split('/demo-view/')[1]!.split('/')[0]!;
    const [a, b] = await Promise.all([
      manager.asset('demo-view', `${dir}/chunk-ab12.js`),
      manager.asset('demo-view', `${dir}/chunk-ab12.js`),
    ]);
    expect(a?.body.toString('utf8')).toBe('export const later = 1;');
    expect(b).toBe(a);
    expect(await manager.asset('demo-view', `${dir}/chunk-ab12.js`)).toBe(a);
    expect(requests.filter((r) => r.part === 'file')).toEqual([{ view: 'dash', part: 'file', offset: 0, name: 'chunk-ab12.js' }]);
    expect(await manager.asset('demo-view', `${dir}/missing.js`)).toBeUndefined();
    expect(await manager.asset('demo-view', `${dir}/sub/x.js`)).toBeUndefined();
    expect(await manager.asset('demo-view', `${dir}/x.html`)).toBeUndefined();
    expect(await manager.asset('demo-view', `nothash/chunk-ab12.js`)).toBeUndefined();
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

  it('refuses a view that wants a newer UI version than this gateway has, in both languages, before asking the plugin', async () => {
    const requests: string[] = [];
    const session = makeFakeSession({
      request: async (method) => {
        requests.push(method);
        if (method === 'views.open') return { ok: true };
        return { text: '' };
      },
    });
    const runtime: PluginViewRuntime = {
      id: 'ui-demo',
      version: '1.0.0',
      state: 'running',
      generation: 1,
      capabilities: [UI_VIEWS_CAPABILITY],
      manifest: makeManifest([
        { id: 'with-ui', title: 'With UI', place: 'page', ui: 1 },
        { id: 'future', title: 'Future UI', place: 'page', ui: 99 },
      ]),
      session,
    };
    const manager = new PluginViewManager({ getPlugin: () => runtime, sweepIntervalMs: 0 });
    expect((await manager.open({ plugin: 'ui-demo', view: 'with-ui', sessionKey: 'cookie:1' })).ok).toBe(true);
    requests.length = 0;
    const future = await manager.open({ plugin: 'ui-demo', view: 'future', sessionKey: 'cookie:1' });
    expect(future.ok).toBe(false);
    if (!future.ok) {
      expect(future.code).toBe('ui_unsupported');
      expect(future.error).toContain('请升级网关');
      expect(future.error).toContain('v99');
      expect(future.error).toContain('upgrade the gateway');
    }
    expect(requests).toEqual([]);
    manager.dispose();
  });

  it('caps a single view file at 5 MiB', async () => {
    const big = 'a'.repeat(200 * 1024);
    const session = makeFakeSession({
      request: async (method, params) => {
        if (method === 'views.open') return { ok: true };
        const p = params as { part: string; offset: number };
        if (p.part !== 'js') return { text: '' };
        return p.offset >= MAX_VIEW_TOTAL_BYTES + big.length ? { text: '' } : { text: big, next: p.offset + big.length };
      },
    });
    const runtime: PluginViewRuntime = {
      id: 'big', version: '1.0.0', state: 'running', generation: 1,
      capabilities: [UI_VIEWS_CAPABILITY], manifest: makeManifest([{ id: 'dash', title: 'D', place: 'page' }]), session,
    };
    const manager = new PluginViewManager({ getPlugin: () => runtime, sweepIntervalMs: 0 });
    const res = await manager.open({ plugin: 'big', view: 'dash', sessionKey: 'cookie:1' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('asset_too_large');
    manager.dispose();
  });
});
