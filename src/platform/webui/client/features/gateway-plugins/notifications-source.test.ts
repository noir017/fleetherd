// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { setLocale } from '../../i18n/index.js';
import type { PluginContext } from '../../plugins/api.js';
import { createGatewayPluginNotificationsSource } from './notifications-source.js';

function fakeApi(payload: unknown): PluginContext['api'] {
  return {
    get: vi.fn(async () => payload),
    post: vi.fn(),
  } as unknown as PluginContext['api'];
}

describe('createGatewayPluginNotificationsSource', () => {
  it('groups plugin notifications, localizes strings, and opens plugin views on click', async () => {
    setLocale('zh-CN');
    const onOpenView = vi.fn();
    const onGotoTopic = vi.fn();
    const source = createGatewayPluginNotificationsSource({ onOpenView, onGotoTopic });

    const api = fakeApi({
        ok: true,
        notifications: [
          {
            pluginId: 'iteration',
            id: 'complete:it-1:r3',
            groupId: 'iterations',
            groupTitle: { en: 'Iterations', 'zh-CN': '迭代' },
            title: { en: 'Iteration completed: Auth', 'zh-CN': '迭代已完成：Auth' },
            body: { en: '3/3 tasks completed', 'zh-CN': '已完成 3/3 项任务' },
            at: 1700000000000,
            openView: {
              view: 'iterations',
              title: 'Auth',
              key: 'iteration:it-1',
              params: { iteration: 'it-1' },
              mode: 'tab',
            },
          },
          {
            pluginId: 'demo',
            id: 'n-2',
            groupId: 'alerts',
            groupTitle: 'Alerts',
            title: 'Topic alert',
            at: 1700000001000,
            topic: 't_abc',
          },
        ],
    });
    const groups = await source.load(api);
    expect(api.get).toHaveBeenCalledWith('/api/gateway-plugins/notifications');

    expect(groups).toHaveLength(2);
    expect(groups[0]?.id).toBe('iteration:iterations');
    expect(groups[0]?.title).toBe('迭代');
    expect(groups[0]?.items[0]).toMatchObject({
      id: 'plugin:iteration:complete:it-1:r3',
      title: '迭代已完成：Auth',
      meta: '已完成 3/3 项任务',
    });
    groups[0]?.items[0]?.onClick?.();
    expect(onOpenView).toHaveBeenCalledWith({
      plugin: 'iteration',
      view: 'iterations',
      title: 'Auth',
      key: 'iteration:it-1',
      params: { iteration: 'it-1' },
      mode: 'tab',
    });

    groups[1]?.items[0]?.onClick?.();
    expect(onGotoTopic).toHaveBeenCalledWith('t_abc');
    setLocale('en');
  });

  it('returns empty list when gateway has no plugin notifications', async () => {
    const source = createGatewayPluginNotificationsSource({ onOpenView: vi.fn() });
    const groups = await source.load(fakeApi({ ok: true, notifications: [] }));
    expect(groups).toEqual([]);
  });
});
