import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebuiConfigSchema } from '../../config/platform-schemas.js';
import { WebRoom, type WebuiInstance } from './room.js';
import type { TopicNotice } from './topic-stage.js';
import { TopicStore } from './topics.js';

const tmpDirs: string[] = [];

function makeRoom(): WebRoom {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webui-plugin-push-'));
  tmpDirs.push(dir);
  const cfg = WebuiConfigSchema.parse({ type: 'webui', host: '127.0.0.1', port: 3000, token: 'secret' });
  const instance: WebuiInstance = { ...cfg, id: 'web', host: '127.0.0.1', port: 3000 };
  return new WebRoom(instance, new TopicStore(path.join(dir, 'topics.json')));
}

describe('WebRoom.sendPluginPush', () => {
  afterEach(() => {
    vi.useRealTimers();
    while (tmpDirs.length > 0) {
      fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('sends a push notification with localized title/body, tag, and openView', () => {
    const room = makeRoom();
    const notices: TopicNotice[] = [];
    room.useNotifier((n) => notices.push(n));

    const ok = room.sendPluginPush({
      pluginId: 'iteration',
      id: 'complete:it-1:r2',
      title: { default: 'Iteration completed: Auth', en: 'Iteration completed: Auth', 'zh-CN': '迭代已完成：Auth' },
      body: { default: '5/5 tasks completed', en: '5/5 tasks completed', 'zh-CN': '已完成 5/5 项任务' },
      tag: 'iteration:it-1',
      openView: {
        view: 'iterations',
        title: 'Auth',
        key: 'iteration:it-1',
        params: { iteration: 'it-1' },
        mode: 'tab',
      },
    });

    expect(ok).toBe(true);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toEqual({
      topic: '',
      title: 'Iteration completed: Auth',
      body: '5/5 tasks completed',
      tag: 'iteration:it-1',
      openView: {
        plugin: 'iteration',
        view: 'iterations',
        title: 'Auth',
        key: 'iteration:it-1',
        params: { iteration: 'it-1' },
        mode: 'tab',
      },
    });
  });

  it('cancels pending main-topic stage push and suppresses duplicate non-answer pushes for 60s', async () => {
    vi.useFakeTimers();
    const room = makeRoom();
    const topic = room.createTopic('Main chat');
    const convKey = room.conversationKeyForTopic(topic.id);
    const notices: TopicNotice[] = [];
    room.useNotifier((n) => notices.push(n));

    // Trigger a stage transition to failed (schedules NOTIFY_GRACE_MS timer).
    room.setActivity(topic.id, { outcome: { kind: 'failed', at: Date.now(), line: 'First error', reason: 'service' } });
    // Before grace period elapses, plugin sends completion push referencing the same main topic.
    const ok = room.sendPluginPush({
      pluginId: 'iteration',
      id: 'complete:it-2:r3',
      title: 'Iteration completed: Billing',
      body: '3/3 tasks completed',
      topic: convKey,
      openView: { view: 'iterations', params: { iteration: 'it-2' } },
    });
    expect(ok).toBe(true);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.topic).toBe(topic.id);
    expect(notices[0]?.tag).toBe(topic.id);

    // Advance past NOTIFY_GRACE_MS: the cancelled stage timer must not fire a second push.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(notices).toHaveLength(1);

    // Another non-answer stage update within 60s is also suppressed.
    room.setActivity(topic.id, undefined);
    room.setActivity(topic.id, { outcome: { kind: 'failed', at: Date.now() + 1000, line: 'Second error', reason: 'service' } });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(notices).toHaveLength(1);

    // Sending a new user message in that topic clears suppression.
    room.submit({ topic: topic.id, text: 'next task', nonce: 'n-1' });
    room.setActivity(topic.id, undefined);
    room.setActivity(topic.id, { outcome: { kind: 'failed', at: Date.now() + 3000, line: 'Third error', reason: 'service' } });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(notices).toHaveLength(2);
    expect(notices[1]?.topic).toBe(topic.id);
  });
});
