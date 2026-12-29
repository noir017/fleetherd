// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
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
    expect(iframe!.getAttribute('src')).toBe(`/plugin-view/${'a'.repeat(64)}`);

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
});
