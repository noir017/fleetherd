import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConversationAddress } from '../../core/conversation.js';
import { HistoryStore } from '../../history/store.js';
import type { PlatformAdapter } from '../../platform/adapter.js';
import type { MessageRef } from '../../types.js';
import { ConversationStore } from '../conversation-store.js';
import { PluginEventBus } from './events.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';
import {
  createTopicsManageCapability,
  MAX_TOPIC_STATUS_TEXT_LENGTH,
  MAX_TOPIC_STATUS_TOOLTIP_LENGTH,
  PluginTopicManager,
  TOPICS_METHODS,
} from './topics.js';

let threadSeq = 0;

function makeRig(dir: string) {
  const workRoot = path.join(dir, 'work');
  fs.mkdirSync(workRoot, { recursive: true });

  let msgSeq = 0;
  const platform = {
    platform: 'web',
    capabilities: { thread: true, editMessage: true, buttons: true, editButtons: true, wholeMessages: true },
    createThread: vi.fn(async () => ({
      address: { channel: 'main', thread: `th-st-${++threadSeq}` },
      messageId: `tmsg-${threadSeq}`,
    })),
    sendMessage: vi.fn(async (address: ConversationAddress): Promise<MessageRef> => ({
      address,
      messageId: `m-${++msgSeq}`,
    })),
    editMessage: vi.fn(async () => {}),
    addReaction: vi.fn(async () => {}),
    startTyping: vi.fn(async () => {}),
    stopTyping: vi.fn(async () => {}),
    measureRendered: (t: string) => t.length,
    sendButtons: vi.fn(async (address: ConversationAddress): Promise<MessageRef> => ({
      address,
      messageId: `card-${++msgSeq}`,
    })),
    editButtons: vi.fn(async () => {}),
  } as unknown as PlatformAdapter;

  const storePath = path.join(dir, 'conversations.json');
  const store = new ConversationStore(storePath);
  const history = new HistoryStore(path.join(dir, 'history.db'));
  const eventBus = new PluginEventBus();
  const manager = new PluginTopicManager({
    store,
    eventBus,
    isPluginReady: () => true,
    platforms: new Map([['web', platform]]),
    clock: { now: () => 1_700_000_000_000, schedule: () => () => {} },
    isUserAllowed: () => true,
    defaultPlatform: () => ({ platform: 'web', channel: 'main' }),
    conversationKeyForMessage: () => 'web:main',
    openManagedTopic: async (opts) => {
      const thread = `th-st-${++threadSeq}`;
      const key = `${opts.platform}:t:${opts.channel}:${thread}`;
      store.setManaged(key, opts.agentId, opts.managed);
      return {
        key,
        platform: opts.platform,
        address: { channel: opts.channel, thread },
        title: opts.title ?? '',
      };
    },
    sendManagedMessage: async () => 'started',
    closeManagedSession: () => ({ undelivered: false }),
    stopManagedTopic: () => ({ stopped: false, discarded: 0, backgroundStopped: false }),
    hasActiveWork: () => false,
    replaceManagedSession: async (opts) => ({ agentId: opts.agentId ?? 'assistant', generation: 1 }),
  });

  const cap = createTopicsManageCapability(manager);
  const call = async (pluginId: string, method: string, params: Record<string, unknown>) => {
    const spec = cap.methods[method];
    if (!spec) throw new Error(`unknown method ${method}`);
    const parsedParams = spec.paramsSchema.safeParse(params);
    if (!parsedParams.success) {
      throw new PluginRpcError(PROTOCOL_ERROR_CODES.INVALID_PARAMS, parsedParams.error.message);
    }
    return spec.handler(parsedParams.data, {
      pluginId,
      grantedCapabilities: new Set(['topics.manage']),
      signal: new AbortController().signal,
    });
  };

  return { dir, storePath, store, history, manager, call };
}

describe('topics.set-status', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it('sets, updates, deduplicates, clears, and persists across store restart', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-topic-status-'));
    dirs.push(dir);
    const rig = makeRig(dir);
    const onChange = vi.fn();
    rig.manager.subscribeControlChange(onChange);

    const ensured = (await rig.call('plugin-a', TOPICS_METHODS.ensure, {
      key: 'main',
      platform: 'web',
      channel: 'main',
      agentId: 'assistant',
      title: 'Main',
    })) as { topic: { topicId: string } };
    const topicId = ensured.topic.topicId;

    const first = (await rig.call('plugin-a', TOPICS_METHODS.setStatus, {
      topicId,
      text: '2/30',
      tooltip: { default: 'Remaining: 2 · Done: 30', 'zh-CN': '剩余：2 · 已完成：30' },
    })) as { topicId: string; status?: { text: unknown; tooltip?: unknown }; changed: boolean };
    expect(first.changed).toBe(true);
    expect(first.status).toEqual({
      text: '2/30',
      tooltip: { default: 'Remaining: 2 · Done: 30', 'zh-CN': '剩余：2 · 已完成：30' },
    });
    expect(onChange).toHaveBeenCalledTimes(1);

    // Repeating identical value is a no-op
    const dup = (await rig.call('plugin-a', TOPICS_METHODS.setStatus, {
      topicId,
      text: '2/30',
      tooltip: { default: 'Remaining: 2 · Done: 30', 'zh-CN': '剩余：2 · 已完成：30' },
    })) as { changed: boolean };
    expect(dup.changed).toBe(false);
    expect(onChange).toHaveBeenCalledTimes(1);

    // Persists across ConversationStore reload (gateway restart)
    rig.store.flush();
    const reloaded = new ConversationStore(rig.storePath);
    expect(reloaded.managedOf(topicId)?.status).toEqual(first.status);

    // Preserved across topics.ensure metadata update (e.g. pinned/scopeId)
    await rig.call('plugin-a', TOPICS_METHODS.ensure, {
      key: 'main',
      platform: 'web',
      channel: 'main',
      agentId: 'assistant',
      pinned: true,
    });
    expect(rig.store.managedOf(topicId)?.status).toEqual(first.status);

    // Update to a new value
    const updated = (await rig.call('plugin-a', TOPICS_METHODS.setStatus, {
      topicId,
      text: '1/31',
    })) as { status?: { text: unknown; tooltip?: unknown }; changed: boolean };
    expect(updated.changed).toBe(true);
    expect(updated.status).toEqual({ text: '1/31' });
    expect(onChange).toHaveBeenCalledTimes(2);

    // The tone is part of the status: it comes back after a restart, and changing it alone is a change
    const toned = (await rig.call('plugin-a', TOPICS_METHODS.setStatus, { topicId, text: '1/31', tone: 'warn' })) as { status?: unknown; changed: boolean };
    expect(toned).toMatchObject({ changed: true, status: { text: '1/31', tone: 'warn' } });
    rig.store.flush();
    expect(new ConversationStore(rig.storePath).managedOf(topicId)?.status).toEqual({ text: '1/31', tone: 'warn' });
    expect(onChange).toHaveBeenCalledTimes(3);
    await expect(rig.call('plugin-a', TOPICS_METHODS.setStatus, { topicId, text: '1/31', tone: 'loud' })).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.INVALID_PARAMS,
    });

    // Clear with text: null
    const cleared = (await rig.call('plugin-a', TOPICS_METHODS.setStatus, {
      topicId,
      text: null,
    })) as { status?: unknown; changed: boolean };
    expect(cleared.changed).toBe(true);
    expect(cleared.status).toBeUndefined();
    expect(rig.store.managedOf(topicId)?.status).toBeUndefined();
    expect(onChange).toHaveBeenCalledTimes(4);

    // Clearing again is a no-op
    const clearedAgain = (await rig.call('plugin-a', TOPICS_METHODS.setStatus, {
      topicId,
    })) as { changed: boolean };
    expect(clearedAgain.changed).toBe(false);
    expect(onChange).toHaveBeenCalledTimes(4);

    rig.history.close();
  });

  it('rejects foreign and unowned topics with PERMISSION_DENIED', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-topic-status-own-'));
    dirs.push(dir);
    const rig = makeRig(dir);

    const ensured = (await rig.call('plugin-a', TOPICS_METHODS.ensure, {
      key: 'main',
      platform: 'web',
      channel: 'main',
      agentId: 'assistant',
    })) as { topic: { topicId: string } };

    await expect(
      rig.call('plugin-b', TOPICS_METHODS.setStatus, {
        topicId: ensured.topic.topicId,
        text: '1/2',
      })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED });

    await expect(
      rig.call('plugin-a', TOPICS_METHODS.setStatus, {
        topicId: 'web:t:main:unowned',
        text: '1/2',
      })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED });

    rig.history.close();
  });

  it('validates length limits, control characters, tooltip-without-text, and stores markup as plain text', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-topic-status-val-'));
    dirs.push(dir);
    const rig = makeRig(dir);

    const ensured = (await rig.call('plugin-a', TOPICS_METHODS.ensure, {
      key: 'main',
      platform: 'web',
      channel: 'main',
      agentId: 'assistant',
    })) as { topic: { topicId: string } };
    const topicId = ensured.topic.topicId;

    // Oversized text rejected
    await expect(
      rig.call('plugin-a', TOPICS_METHODS.setStatus, {
        topicId,
        text: 'x'.repeat(MAX_TOPIC_STATUS_TEXT_LENGTH + 1),
      })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.INVALID_PARAMS });

    // Oversized tooltip rejected
    await expect(
      rig.call('plugin-a', TOPICS_METHODS.setStatus, {
        topicId,
        text: '1/2',
        tooltip: 'y'.repeat(MAX_TOPIC_STATUS_TOOLTIP_LENGTH + 1),
      })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.INVALID_PARAMS });

    // Newline in text rejected
    await expect(
      rig.call('plugin-a', TOPICS_METHODS.setStatus, {
        topicId,
        text: '1/2\nline2',
      })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.INVALID_PARAMS });

    // Control char in tooltip rejected (newlines are allowed)
    await expect(
      rig.call('plugin-a', TOPICS_METHODS.setStatus, {
        topicId,
        text: '1/2',
        tooltip: 'ok\x00bad',
      })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.INVALID_PARAMS });

    // Tooltip without text rejected
    await expect(
      rig.call('plugin-a', TOPICS_METHODS.setStatus, {
        topicId,
        tooltip: 'orphan tooltip',
      })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.INVALID_PARAMS });

    // Markup within length limit is stored literally as plain text (escaped at render time)
    const markup = (await rig.call('plugin-a', TOPICS_METHODS.setStatus, {
      topicId,
      text: '<img src=x onerror=1>',
      tooltip: '<b>bold</b>\nline2',
    })) as { status?: { text: string; tooltip?: string } };
    expect(markup.status?.text).toBe('<img src=x onerror=1>');
    expect(markup.status?.tooltip).toBe('<b>bold</b>\nline2');

    rig.history.close();
  });
});
