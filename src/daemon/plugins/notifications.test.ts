import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GatewayPluginManifest } from './manifest.js';
import {
  MAX_NOTIFICATIONS_PER_PLUGIN,
  PluginNotificationsManager,
  UI_NOTIFICATIONS_CAPABILITY,
  UI_NOTIFY_METHOD,
  registerUiNotificationsCapability,
  type PluginNotificationPushPayload,
} from './notifications.js';
import { PluginCapabilityRegistry } from './capabilities.js';

function fakeManifest(id = 'demo'): GatewayPluginManifest {
  return {
    id,
    name: { default: 'Demo', 'zh-CN': '演示' },
    version: '1.0.0',
    apiVersion: 1,
    entry: { runtime: 'node', path: 'index.js' },
    capabilities: { required: [UI_NOTIFICATIONS_CAPABILITY], optional: [] },
    contributes: {
      views: [{ id: 'board', title: { default: 'Board', 'zh-CN': '看板' }, place: 'page' }],
    },
  };
}

describe('PluginNotificationsManager', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  function tmpState(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-notif-'));
    dirs.push(dir);
    return path.join(dir, 'plugin-notifications.json');
  }

  it('stores notifications, persists across restarts, deduplicates by id, and forwards push', () => {
    const stateFilePath = tmpState();
    const pushes: PluginNotificationPushPayload[] = [];
    const onChange = vi.fn();
    const manifest = fakeManifest('demo');
    let now = 1_700_000_000_000;

    const mgr = new PluginNotificationsManager({
      getPlugin: (id) => (id === 'demo' ? { id, manifest } : undefined),
      stateFilePath,
      now: () => ++now,
      sendPush: (p) => {
        pushes.push(p);
        return true;
      },
      onChange,
    });

    const first = mgr.notify('demo', {
      operationId: 'op-1',
      title: { default: 'Finished: Sprint 1', 'zh-CN': '已完成：Sprint 1' },
      body: { default: '3/3 tasks done', 'zh-CN': '已完成 3/3 项任务' },
      openView: { view: 'board', key: 'item:1', params: { id: '1' }, mode: 'tab' },
      tag: 'demo:1',
    });
    expect(first).toEqual({ ok: true, id: 'op-1', pushed: true });
    expect(pushes).toHaveLength(1);
    expect(pushes[0]?.openView).toMatchObject({ view: 'board', key: 'item:1', params: { id: '1' }, mode: 'tab' });
    expect(onChange).toHaveBeenCalledTimes(1);

    // Same id does not duplicate or re-push.
    const dup = mgr.notify('demo', {
      operationId: 'op-1-retry',
      id: 'op-1',
      title: 'Finished: Sprint 1',
    });
    expect(dup).toEqual({ ok: true, id: 'op-1', pushed: false });
    expect(pushes).toHaveLength(1);
    expect(onChange).toHaveBeenCalledTimes(1);

    // Reload from disk preserves stored notifications and still deduplicates.
    const reloaded = new PluginNotificationsManager({
      getPlugin: (id) => (id === 'demo' ? { id, manifest } : undefined),
      stateFilePath,
      sendPush: (p) => {
        pushes.push(p);
        return true;
      },
    });
    expect(reloaded.list()).toHaveLength(1);
    expect(reloaded.list()[0]?.id).toBe('op-1');
    expect(reloaded.notify('demo', { operationId: 'op-1', title: 'Again' })).toEqual({
      ok: true,
      id: 'op-1',
      pushed: false,
    });
    expect(pushes).toHaveLength(1);
  });

  it('rejects undeclared openView ids and respects push: false', () => {
    const manifest = fakeManifest('demo');
    const sendPush = vi.fn(() => true);
    const mgr = new PluginNotificationsManager({
      getPlugin: (id) => (id === 'demo' ? { id, manifest } : undefined),
      sendPush,
    });

    expect(() =>
      mgr.notify('demo', {
        operationId: 'op-bad',
        title: 'Bad view',
        openView: { view: 'nonexistent' },
      })
    ).toThrow(/not declared/);

    const quiet = mgr.notify('demo', {
      operationId: 'op-quiet',
      title: 'Quiet',
      push: false,
    });
    expect(quiet).toEqual({ ok: true, id: 'op-quiet', pushed: false });
    expect(sendPush).not.toHaveBeenCalled();
  });

  it('caps per-plugin history and registers ui.notify as a side-effect capability', async () => {
    const manifest = fakeManifest('demo');
    let now = 1_700_000_000_000;
    const mgr = new PluginNotificationsManager({
      getPlugin: (id) => (id === 'demo' ? { id, manifest } : undefined),
      now: () => ++now,
    });
    for (let i = 0; i < MAX_NOTIFICATIONS_PER_PLUGIN + 5; i++) {
      mgr.notify('demo', { operationId: `op-${i}`, title: `Item ${i}` });
    }
    const items = mgr.list();
    expect(items).toHaveLength(MAX_NOTIFICATIONS_PER_PLUGIN);
    expect(items[0]?.id).toBe(`op-${MAX_NOTIFICATIONS_PER_PLUGIN + 4}`);

    const registry = new PluginCapabilityRegistry();
    registerUiNotificationsCapability(registry, mgr);
    expect(registry.hasCapability(UI_NOTIFICATIONS_CAPABILITY)).toBe(true);
    const run = vi.fn();
    const resolved = registry.resolveForManifest(
      { capabilities: { required: [UI_NOTIFICATIONS_CAPABILITY], optional: [] } },
      {
        operations: {
          run: async (meta, execute) => {
            run(meta);
            return execute();
          },
        },
      }
    );
    expect(resolved.methods[UI_NOTIFY_METHOD]).toBeDefined();
    await resolved.methods[UI_NOTIFY_METHOD]!.handler(
      { operationId: 'op-reg', title: 'Via registry' },
      {
        pluginId: 'demo',
        grantedCapabilities: new Set([UI_NOTIFICATIONS_CAPABILITY]),
        signal: new AbortController().signal,
      }
    );
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[0]).toMatchObject({ pluginId: 'demo', operationId: 'op-reg', method: UI_NOTIFY_METHOD });
  });
});
