import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConversationAddress } from '../../core/conversation.js';
import type { ButtonSpec, PlatformAdapter } from '../../platform/adapter.js';
import type { ConversationId, MessageRef } from '../../types.js';
import { ConversationStore } from '../conversation-store.js';
import { PluginEventBus } from './events.js';
import { PluginRpcError } from './rpc.js';
import {
  PluginTopicManager,
  SUPER_AGENT_PLUGIN_ID,
  createSuperAgentWorkSessionAuthorizer,
} from './topics.js';

const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeHarness(opts: { readyPlugins?: string[]; privateAgents?: string[] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-sa-auth-'));
  tmpDirs.push(dir);
  const store = new ConversationStore(path.join(dir, 'conversations.json'));
  const eventBus = new PluginEventBus();
  const ready = new Set(opts.readyPlugins ?? [SUPER_AGENT_PLUGIN_ID, 'other-plugin']);
  const priv = new Set(opts.privateAgents ?? ['secret-agent']);
  const cards: Array<{ address: ConversationAddress; text: string; buttons: ButtonSpec[] }> = [];
  let seq = 0;

  const adapter = {
    platform: 'web',
    capabilities: { thread: true, buttons: true, editButtons: true },
    sendMessage: vi.fn(async (address: ConversationAddress): Promise<MessageRef> => ({
      address,
      messageId: `m-${++seq}`,
    })),
    sendButtons: vi.fn(
      async (address: ConversationAddress, text: string, buttons: ButtonSpec[]): Promise<MessageRef> => {
        cards.push({ address, text, buttons });
        return { address, messageId: `card-${++seq}` };
      }
    ),
    editButtons: vi.fn(async () => {}),
  } as unknown as PlatformAdapter;

  const isPluginReady = (id: string) => ready.has(id);
  const isPrivateAgent = (id: string) => priv.has(id);
  const sentMessages: Array<{ key: string; agentId: string; text: string }> = [];
  const closedKeys: string[] = [];

  const manager = new PluginTopicManager({
    store,
    eventBus,
    isPluginReady,
    isPrivateAgent,
    platforms: new Map([['web', adapter]]),
    defaultPlatform: () => ({ platform: 'web', channel: 'main' }),
    authorizer: createSuperAgentWorkSessionAuthorizer({
      isPluginReady,
      isPrivateAgent,
      fallback: () => ({ decision: 'confirm', fallbackReason: 'no_grant' }),
    }),
    conversationKeyForMessage: () => 'web:main' as ConversationId,
    openManagedTopic: async ({ platform, channel, agentId, managed, title }) => {
      const thread = `t-${++seq}`;
      const key = `${platform}:${channel}/${thread}` as ConversationId;
      const ok = store.setManaged(key, agentId, managed, { platform, channel, thread });
      if (!ok) throw new Error('conversation is already owned by another plugin or user');
      store.setConversationTitle(key, agentId, title ?? managed.key, true);
      return { key, platform, address: { channel, thread }, title: title ?? managed.key };
    },
    sendManagedMessage: async ({ key, agentId, text }) => {
      sentMessages.push({ key, agentId, text });
      return 'started';
    },
    closeManagedSession: (key) => {
      closedKeys.push(key);
    },
    replaceManagedSession: async ({ key, agentId }) => {
      const rec = store.recordOf(key);
      const nextAgent = agentId ?? rec?.agent ?? 'worker-1';
      return { agentId: nextAgent, generation: 2, sessionId: `sess-${++seq}` };
    },
    controlStateFile: path.join(dir, 'control.json'),
  });

  return { manager, store, cards, ready, sentMessages, closedKeys };
}

describe('super-agent unified work-session authorization (Security invariant #6)', () => {
  it('allows enabled super-agent to open and send work sessions autonomously without a card', async () => {
    const { manager, cards, sentMessages } = makeHarness();

    const primary = await manager.ensureTopic(SUPER_AGENT_PLUGIN_ID, {
      key: 'primary',
      agentId: 'chief',
      title: 'Super Agent',
      pinned: true,
    });
    const primaryId = (primary.topic as { topicId: string }).topicId;

    const opened = await manager.openWorkSession(SUPER_AGENT_PLUGIN_ID, {
      key: 'work-1',
      agentId: 'worker-1',
      parentTopicId: primaryId,
      prompt: 'Run background check',
    });

    expect(opened.created).toBe(true);
    expect(cards).toHaveLength(0);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]?.agentId).toBe('worker-1');
  });

  it('keeps other plugins on confirmation card and does not bypass when super-agent is not ready', async () => {
    const { manager, cards, ready } = makeHarness();

    const otherOpen = manager.openWorkSession('other-plugin', {
      key: 'other-work',
      agentId: 'worker-1',
    });
    await vi.waitFor(() => expect(cards).toHaveLength(1));
    manager.dispose();
    await expect(otherOpen).rejects.toThrow(PluginRpcError);

    // When super-agent is not ready, it also cannot bypass confirmation.
    const h2 = makeHarness({ readyPlugins: [] });
    const saOpen = h2.manager.openWorkSession(SUPER_AGENT_PLUGIN_ID, {
      key: 'work-unready',
      agentId: 'worker-1',
    });
    await vi.waitFor(() => expect(h2.cards).toHaveLength(1));
    h2.manager.dispose();
    await expect(saOpen).rejects.toThrow(PluginRpcError);
    expect(ready.size).toBeGreaterThan(0);
  });

  it('denies private: true agents on open, send, and reset', async () => {
    const { manager, cards } = makeHarness({ privateAgents: ['secret-agent'] });

    await expect(
      manager.ensureTopic(SUPER_AGENT_PLUGIN_ID, {
        key: 'main',
        agentId: 'secret-agent',
      })
    ).rejects.toMatchObject({ data: { reason: 'private_agent' } });

    await expect(
      manager.openWorkSession(SUPER_AGENT_PLUGIN_ID, {
        key: 'work-priv',
        agentId: 'secret-agent',
      })
    ).rejects.toMatchObject({ data: { reason: 'private_agent' } });
    expect(cards).toHaveLength(0);

    const opened = await manager.openWorkSession(SUPER_AGENT_PLUGIN_ID, {
      key: 'work-public',
      agentId: 'worker-1',
    });
    const topicId = (opened.topic as { topicId: string }).topicId;

    await expect(
      manager.dispatchMessage(SUPER_AGENT_PLUGIN_ID, topicId, {
        topicId,
        agentId: 'secret-agent',
        text: 'switch to private',
      })
    ).rejects.toMatchObject({ data: { reason: 'private_agent' } });

    await expect(
      manager.resetTopic(SUPER_AGENT_PLUGIN_ID, {
        topicId,
        agentId: 'secret-agent',
      })
    ).rejects.toMatchObject({ data: { reason: 'private_agent' } });
  });

  it('enforces human pause-all, per-topic takeover/pause precedence, terminal finality, and plugin isolation', async () => {
    const { manager } = makeHarness();

    const w1 = await manager.openWorkSession(SUPER_AGENT_PLUGIN_ID, { key: 'w1', agentId: 'worker-1' });
    const w2 = await manager.openWorkSession(SUPER_AGENT_PLUGIN_ID, { key: 'w2', agentId: 'worker-2' });
    const t1 = (w1.topic as { topicId: string }).topicId;
    const t2 = (w2.topic as { topicId: string }).topicId;

    // Cross-plugin isolation
    await expect(
      manager.dispatchMessage('other-plugin', t1, { topicId: t1, text: 'hijack' })
    ).rejects.toMatchObject({ data: { reason: 'not_topic_owner' } });

    // Human takeover on w1 blocks plugin send/close/collapse while w2 continues
    manager.humanControlTopic(t1, 'takeover');
    await expect(
      manager.dispatchMessage(SUPER_AGENT_PLUGIN_ID, t1, { topicId: t1, text: 'plugin intrude' })
    ).rejects.toMatchObject({ data: { reason: 'control_blocked', controlStatus: 'taken_over' } });
    expect(() =>
      manager.closeTopic(SUPER_AGENT_PLUGIN_ID, t1)
    ).toThrow(PluginRpcError);
    expect(() =>
      manager.setTopicVisibility(SUPER_AGENT_PLUGIN_ID, { topicId: t1, visibility: 'collapsed' })
    ).toThrow(PluginRpcError);

    const w2Send = await manager.dispatchMessage(SUPER_AGENT_PLUGIN_ID, t2, { topicId: t2, text: 'still running' });
    expect(w2Send.status).toBe('started');

    // Human pause-all blocks plugin resume-all and preserves w1's taken_over after human resume-all
    manager.humanPauseAll(SUPER_AGENT_PLUGIN_ID);
    expect(() =>
      manager.resumeAll(SUPER_AGENT_PLUGIN_ID, {})
    ).toThrow(PluginRpcError);
    await expect(
      manager.openWorkSession(SUPER_AGENT_PLUGIN_ID, { key: 'w3', agentId: 'worker-1' })
    ).rejects.toMatchObject({ data: { reason: 'control_blocked', pausedAll: true } });

    manager.humanResumeAll(SUPER_AGENT_PLUGIN_ID);
    expect((manager.getTopic(SUPER_AGENT_PLUGIN_ID, { topicId: t1 }).topic as { controlStatus: string }).controlStatus).toBe('taken_over');
    expect((manager.getTopic(SUPER_AGENT_PLUGIN_ID, { topicId: t2 }).topic as { controlStatus: string }).controlStatus).toBe('active');

    // Terminated cannot be revived
    manager.controlTopic(SUPER_AGENT_PLUGIN_ID, { topicId: t2, action: 'terminate' });
    await expect(
      manager.openWorkSession(SUPER_AGENT_PLUGIN_ID, { key: 'w2', agentId: 'worker-2' })
    ).rejects.toMatchObject({ data: { reason: 'control_blocked', controlStatus: 'terminated' } });
    await expect(
      manager.dispatchMessage(SUPER_AGENT_PLUGIN_ID, t2, { topicId: t2, text: 'revive' })
    ).rejects.toMatchObject({ data: { reason: 'control_blocked', controlStatus: 'terminated' } });
    expect(() =>
      manager.controlTopic(SUPER_AGENT_PLUGIN_ID, { topicId: t2, action: 'resume' })
    ).toThrow(PluginRpcError);
  });
});
