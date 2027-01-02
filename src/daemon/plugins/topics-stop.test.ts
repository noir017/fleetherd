import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConversationAddress } from '../../core/conversation.js';
import type { PlatformAdapter } from '../../platform/adapter.js';
import type { ButtonInteraction, ConversationId, MessageRef } from '../../types.js';
import { ConversationStore } from '../conversation-store.js';
import { createPluginCapabilityRegistry } from './capabilities.js';
import { CARDS_EVENT_SOURCE, CARD_BUTTON_PREFIX, PluginCardManager } from './cards.js';
import { PluginEventBus } from './events.js';
import { PluginOperationLedger } from './operations.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';
import {
  PluginTopicManager,
  TOPICS_MANAGE_CAPABILITY,
  TOPICS_STOP_CAPABILITY,
  TOPICS_STOP_METHODS,
  registerTopicsManageCapability,
  registerTopicsStopCapability,
} from './topics.js';

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-topics-stop-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeFakeWebAdapter(): PlatformAdapter {
  let seq = 0;
  return {
    platform: 'web',
    capabilities: { thread: true, buttons: true, editButtons: true, renameThread: true },
    sendMessage: vi.fn(async (address: ConversationAddress): Promise<MessageRef> => ({
      address,
      messageId: `m-${++seq}`,
    })),
    sendButtons: vi.fn(async (address: ConversationAddress): Promise<MessageRef> => ({
      address,
      messageId: `card-${++seq}`,
    })),
    editButtons: vi.fn(async () => {}),
    sendCard: vi.fn(async (address: ConversationAddress): Promise<MessageRef> => ({
      address,
      messageId: `pcard-${++seq}`,
    })),
    editCard: vi.fn(async () => {}),
  } as unknown as PlatformAdapter;
}

function setupHarness(opts: {
  askedByPerson?: (key: ConversationId) => boolean;
  stopReturn?: {
    stopped: boolean;
    outcome: string;
    calledOff: number;
    transcripts: number;
    subAgentsStopped: number;
    sideQuestionsStopped: number;
  };
} = {}) {
  const dir = makeTmpDir();
  const store = new ConversationStore(path.join(dir, 'conversations.json'));
  const eventBus = new PluginEventBus();
  const ledger = new PluginOperationLedger({ baseDir: path.join(dir, 'plugin-data') });
  const adapter = makeFakeWebAdapter();
  const platforms = new Map<string, PlatformAdapter>([['web', adapter]]);
  let now = 1_700_000_000_000;
  const clock = {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
    schedule: (fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    },
  };

  // Seed primary topic, duty work topic, ordinary topic, private ordinary topic.
  const primaryKey = 'web:t:main:primary' as ConversationId;
  const dutyKey = 'web:t:main:duty' as ConversationId;
  const ordKey = 'web:t:main:ord-1' as ConversationId;
  const privateOrdKey = 'web:t:main:ord-private' as ConversationId;

  store.setManaged(
    primaryKey,
    'main-butler',
    { pluginId: 'custom-ops', key: 'main', role: 'primary', createdAt: now },
    { platform: 'web', channel: 'main', thread: 'primary' }
  );

  store.setManaged(
    dutyKey,
    'duty-worker',
    { pluginId: 'custom-ops', key: 'duty', role: 'work', createdAt: now },
    { platform: 'web', channel: 'main', thread: 'duty' }
  );

  store.bind(ordKey, 'worker-a');
  store.setReconnectStalls(ordKey, 3);

  store.bind(privateOrdKey, 'secret-agent');

  const sessionTokens = new Map<string, { pluginId: string; conversation: string; agent: string }>();
  const mintSessionToken = (pluginId: string, conversation: string, agent: string): string => {
    const tok = `sct_${Math.random().toString(36).slice(2)}_${Date.now()}_0123456789`;
    sessionTokens.set(tok, { pluginId, conversation, agent });
    return tok;
  };

  const cardManager = new PluginCardManager({
    stateFile: path.join(dir, 'cards.json'),
    store,
    platforms,
    eventBus,
    clock: { now: () => clock.now() },
    isUserAllowed: () => true,
  });

  const stopOrdinaryTopic = vi.fn((_key: ConversationId, _actor: string) => {
    return (
      opts.stopReturn ?? {
        stopped: true,
        outcome: 'running',
        calledOff: 0,
        transcripts: 0,
        subAgentsStopped: 1,
        sideQuestionsStopped: 0,
      }
    );
  });

  const topicManager = new PluginTopicManager({
    store,
    eventBus,
    isPluginReady: () => true,
    platforms,
    clock,
    isPrivateAgent: (agentId) => agentId === 'secret-agent',
    askedByPerson: opts.askedByPerson ?? ((key) => key === primaryKey),
    consumeSessionCallToken: (pluginId, token) => {
      const rec = sessionTokens.get(token);
      if (!rec) return undefined;
      sessionTokens.delete(token);
      if (rec.pluginId !== pluginId) return undefined;
      return {
        conversation: rec.conversation,
        platform: 'web',
        topic: rec.conversation,
        agent: rec.agent,
        turn: 1,
        callToken: token,
      };
    },
    consumeCardActionToken: (pluginId, token) => cardManager.consumeActionToken(pluginId, token),
    resolveTopicTarget: (ref) => {
      const key = ref as ConversationId;
      const rec = store.recordOf(key);
      if (!rec) return undefined;
      return {
        topicId: ref,
        key,
        platform: 'web',
        address: { channel: 'main', thread: rec.lane?.thread ?? ref },
        link: `http://localhost/${ref}`,
        agentId: rec.agent,
        cwd: '/tmp',
        title: rec.title,
        isPrivate: rec.agent === 'secret-agent',
      };
    },
    stopOrdinaryTopic,
    openManagedTopic: vi.fn(),
    sendManagedMessage: vi.fn(),
    closeManagedSession: vi.fn(),
    conversationKeyForMessage: () => primaryKey,
  });

  const registry = createPluginCapabilityRegistry({ operations: ledger });
  registerTopicsManageCapability(registry, topicManager);
  registerTopicsStopCapability(registry, topicManager);

  return {
    store,
    eventBus,
    cardManager,
    topicManager,
    registry,
    stopOrdinaryTopic,
    mintSessionToken,
    primaryKey,
    dutyKey,
    ordKey,
    privateOrdKey,
    clock,
  };
}

describe('topics.stop capability & authorization', () => {
  it('is a separate capability not bundled into topics.manage and works for any granted plugin', async () => {
    const h = setupHarness();

    // Plugin declaring ONLY topics.manage is NOT granted topics.stop.
    const onlyManage = h.registry.resolveForManifest({
      capabilities: { required: [TOPICS_MANAGE_CAPABILITY], optional: [] },
    });
    expect(onlyManage.availableCapabilities).toContain(TOPICS_MANAGE_CAPABILITY);
    expect(onlyManage.availableCapabilities).not.toContain(TOPICS_STOP_CAPABILITY);
    expect(onlyManage.methods[TOPICS_STOP_METHODS.stop]).toBeUndefined();

    // Any plugin (not hardcoded to super-agent) declaring topics.stop receives the capability and can execute.
    const withStop = h.registry.resolveForManifest({
      capabilities: { required: [TOPICS_STOP_CAPABILITY], optional: [] },
    });
    expect(withStop.availableCapabilities).toEqual([TOPICS_STOP_CAPABILITY]);
    const stopEntry = withStop.methods[TOPICS_STOP_METHODS.stop];
    expect(stopEntry?.capability).toBe(TOPICS_STOP_CAPABILITY);

    const tok = h.mintSessionToken('custom-ops', h.primaryKey, 'main-butler');
    const result = await stopEntry!.handler(
      { operationId: 'op-stop-1', topicId: h.ordKey, reason: 'human requested stop', sessionCallToken: tok },
      { pluginId: 'custom-ops', grantedCapabilities: new Set([TOPICS_STOP_CAPABILITY]), signal: new AbortController().signal }
    );
    expect(result).toMatchObject({
      topicId: h.ordKey,
      conversationKey: h.ordKey,
      status: 'stopped',
      stopped: true,
      outcome: 'running',
      actor: `session:${h.primaryKey}`,
      subAgentsStopped: 1,
    });
    expect(h.stopOrdinaryTopic).toHaveBeenCalledWith(h.ordKey, `session:${h.primaryKey}`);
    // Conversation record is preserved (equivalent to /stop).
    expect(h.store.recordOf(h.ordKey)?.agent).toBe('worker-a');
  });

  it('rejects plugin without topics.stop capability via capability registry dispatch', async () => {
    const h = setupHarness();
    const onlyManage = h.registry.resolveForManifest({
      capabilities: { required: [TOPICS_MANAGE_CAPABILITY], optional: [] },
    });
    expect(onlyManage.availableCapabilities).not.toContain(TOPICS_STOP_CAPABILITY);
    expect(onlyManage.methods[TOPICS_STOP_METHODS.stop]).toBeUndefined();
    expect(h.stopOrdinaryTopic).not.toHaveBeenCalled();
  });

  it('allows stopping via single-use cardActionToken minted on human button click and rejects replay', async () => {
    const h = setupHarness();
    const stopEntry = h.registry.resolveForManifest({
      capabilities: { required: [TOPICS_STOP_CAPABILITY], optional: [] },
    }).methods[TOPICS_STOP_METHODS.stop]!;
    const posted = await h.cardManager.postCard('custom-ops', {
      topicId: h.primaryKey,
      cardKey: 'repeated_rerun:web:t:main:ord-1',
      title: 'Repeated rerun alert',
      actions: [{ id: 'stop-topic', label: 'Stop current turn', style: 'danger' }],
      closeOnAction: true,
    });

    const received: Array<{ actionToken?: string }> = [];
    const fakeSession = {
      pluginId: 'custom-ops',
      isReady: () => true,
      request: vi.fn(async (_method: string, params: Record<string, unknown>) => {
        const events = (params.events as Array<{ data: { actionToken?: string } }>) ?? [];
        for (const ev of events) received.push(ev.data);
        return { ack: true };
      }),
    };
    h.eventBus.subscribe(fakeSession as never, { source: CARDS_EVENT_SOURCE });

    const buttonEv: ButtonInteraction = {
      conversation: { kind: 'thread', platform: 'web', channel: 'main', thread: 'primary', user: 'operator' },
      messageId: posted.card.messageId,
      buttonId: `${CARD_BUTTON_PREFIX}${posted.card.cardId}:btn:stop-topic`,
    };
    expect(h.cardManager.onButton(buttonEv)).toBe(true);
    await vi.waitFor(() => expect(received).toHaveLength(1));
    const actionToken = received[0]?.actionToken;
    expect(typeof actionToken).toBe('string');
    expect(actionToken!.length).toBeGreaterThanOrEqual(16);

    const res = await stopEntry.handler(
      { operationId: 'op-stop-card-1', topicId: h.ordKey, reason: 'human clicked stop button', cardActionToken: actionToken },
      { pluginId: 'custom-ops', grantedCapabilities: new Set([TOPICS_STOP_CAPABILITY]), signal: new AbortController().signal }
    );
    expect(res).toMatchObject({
      status: 'stopped',
      stopped: true,
      actor: 'card:web:operator',
    });

    // Replay of the same single-use cardActionToken is rejected.
    await expect(
      stopEntry.handler(
        { operationId: 'op-stop-card-replay', topicId: h.ordKey, cardActionToken: actionToken },
        { pluginId: 'custom-ops', grantedCapabilities: new Set([TOPICS_STOP_CAPABILITY]), signal: new AbortController().signal }
      )
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
    });
  });

  it('rejects duty and background work sessions on the gateway side', async () => {
    const h = setupHarness({ askedByPerson: () => true });
    const stopEntry = h.registry.resolveForManifest({
      capabilities: { required: [TOPICS_STOP_CAPABILITY], optional: [] },
    }).methods[TOPICS_STOP_METHODS.stop]!;
    const dutyTok = h.mintSessionToken('custom-ops', h.dutyKey, 'duty-worker');
    await expect(
      stopEntry.handler(
        { operationId: 'op-stop-duty-1', topicId: h.ordKey, sessionCallToken: dutyTok },
        { pluginId: 'custom-ops', grantedCapabilities: new Set([TOPICS_STOP_CAPABILITY]), signal: new AbortController().signal }
      )
    ).rejects.toThrow(PluginRpcError);
    await expect(
      stopEntry.handler(
        { operationId: 'op-stop-duty-2', topicId: h.ordKey, sessionCallToken: h.mintSessionToken('custom-ops', h.dutyKey, 'duty-worker') },
        { pluginId: 'custom-ops', grantedCapabilities: new Set([TOPICS_STOP_CAPABILITY]), signal: new AbortController().signal }
      )
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      data: { reason: 'work_session_forbidden' },
    });
    expect(h.stopOrdinaryTopic).not.toHaveBeenCalled();
  });

  it('rejects non-human-initiated turns on the primary topic', async () => {
    const h = setupHarness({ askedByPerson: () => false });
    const stopEntry = h.registry.resolveForManifest({
      capabilities: { required: [TOPICS_STOP_CAPABILITY], optional: [] },
    }).methods[TOPICS_STOP_METHODS.stop]!;
    const tok = h.mintSessionToken('custom-ops', h.primaryKey, 'main-butler');
    await expect(
      stopEntry.handler(
        { operationId: 'op-stop-nonhuman', topicId: h.ordKey, sessionCallToken: tok },
        { pluginId: 'custom-ops', grantedCapabilities: new Set([TOPICS_STOP_CAPABILITY]), signal: new AbortController().signal }
      )
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      data: { reason: 'human_turn_required' },
    });
    expect(h.stopOrdinaryTopic).not.toHaveBeenCalled();
  });

  it('rejects topics belonging to private agents and managed topics', async () => {
    const h = setupHarness();
    const stopEntry = h.registry.resolveForManifest({
      capabilities: { required: [TOPICS_STOP_CAPABILITY], optional: [] },
    }).methods[TOPICS_STOP_METHODS.stop]!;
    const tok1 = h.mintSessionToken('custom-ops', h.primaryKey, 'main-butler');
    await expect(
      stopEntry.handler(
        { operationId: 'op-stop-private', topicId: h.privateOrdKey, sessionCallToken: tok1 },
        { pluginId: 'custom-ops', grantedCapabilities: new Set([TOPICS_STOP_CAPABILITY]), signal: new AbortController().signal }
      )
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      data: { reason: 'private_agent_forbidden' },
    });

    const tok2 = h.mintSessionToken('custom-ops', h.primaryKey, 'main-butler');
    await expect(
      stopEntry.handler(
        { operationId: 'op-stop-managed', topicId: h.dutyKey, sessionCallToken: tok2 },
        { pluginId: 'custom-ops', grantedCapabilities: new Set([TOPICS_STOP_CAPABILITY]), signal: new AbortController().signal }
      )
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      data: { reason: 'managed_topic_forbidden' },
    });
    expect(h.stopOrdinaryTopic).not.toHaveBeenCalled();
  });

  it('truthfully reports idle when nothing is running in the target ordinary topic', async () => {
    const h = setupHarness({
      stopReturn: {
        stopped: false,
        outcome: 'idle',
        calledOff: 0,
        transcripts: 0,
        subAgentsStopped: 0,
        sideQuestionsStopped: 0,
      },
    });
    const stopEntry = h.registry.resolveForManifest({
      capabilities: { required: [TOPICS_STOP_CAPABILITY], optional: [] },
    }).methods[TOPICS_STOP_METHODS.stop]!;
    const tok = h.mintSessionToken('custom-ops', h.primaryKey, 'main-butler');
    const res = await stopEntry.handler(
      { operationId: 'op-stop-idle', topicId: h.ordKey, sessionCallToken: tok },
      { pluginId: 'custom-ops', grantedCapabilities: new Set([TOPICS_STOP_CAPABILITY]), signal: new AbortController().signal }
    );
    expect(res).toMatchObject({
      topicId: h.ordKey,
      status: 'idle',
      stopped: false,
      outcome: 'idle',
    });
  });

  it('exposes reconnectStalls on ordinary topic summaries in topics.list and matches topics-stop fixture', () => {
    const h = setupHarness();
    const list = h.topicManager.listTopics('super-agent', { includeOrdinary: true });
    const ord = list.find((t) => t.topicId === h.ordKey);
    expect(ord?.reconnectStalls).toBe(3);

    const fixturePath = path.resolve(
      import.meta.dirname,
      '../../../protocol/gateway-plugins/v1/payloads/topics-stop.json'
    );
    const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as Record<string, unknown>;
    expect(fixture.stopBySessionRequest).toBeDefined();
    expect(fixture.stopByCardRequest).toBeDefined();
    expect(fixture.stopResultStopped).toBeDefined();
    expect(fixture.stopResultIdle).toBeDefined();
  });
});
