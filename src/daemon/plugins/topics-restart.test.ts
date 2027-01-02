import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../../config/schema.js';
import type { ConversationAddress } from '../../core/conversation.js';
import type { PlatformAdapter } from '../../platform/adapter.js';
import type { ConversationId, MessageRef } from '../../types.js';
import type { AgentFactory } from '../agent.js';
import { ConversationRegistry } from '../conversation.js';
import { GatewayRestarting } from '../conversation-delegation.js';
import { ConversationStore } from '../conversation-store.js';
import { createPluginCapabilityRegistry } from './capabilities.js';
import { PluginEventBus } from './events.js';
import { PluginOperationLedger } from './operations.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';
import {
  PluginTopicManager,
  TOPICS_MANAGE_CAPABILITY,
  TOPICS_METHODS,
  registerTopicsManageCapability,
} from './topics.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-topics-restart-'));
  tempDirs.push(dir);
  return dir;
}

function makeFakeAdapter(): PlatformAdapter {
  let seq = 0;
  return {
    platform: 'web',
    capabilities: {
      thread: true,
      buttons: true,
      editButtons: true,
      renameThread: true,
    },
    createThread: vi.fn(async (_ref: MessageRef, _name: string): Promise<MessageRef> => {
      const id = `th-${++seq}`;
      return { address: { channel: 'main', thread: id }, messageId: `m-${seq}` };
    }),
    sendMessage: vi.fn(async (address: ConversationAddress): Promise<MessageRef> => ({
      address,
      messageId: `m-${++seq}`,
    })),
  } as unknown as PlatformAdapter;
}

function makeRegistryHarness() {
  const dir = makeTempDir();
  const store = new ConversationStore(path.join(dir, 'conversations.json'));
  const adapter = makeFakeAdapter();
  const platforms = new Map<string, PlatformAdapter>([['web', adapter]]);
  const config = parseConfig({
    agents: [{ id: 'worker-a', harness: 'codex', cwd: dir }],
    platforms: { web: { type: 'webui', token: 'test-token' } },
    routing: { default: 'worker-a' },
  });
  const factory: AgentFactory = {
    spawn: vi.fn(),
    peek: vi.fn(() => undefined),
    isRunning: vi.fn(() => false),
    close: vi.fn(),
  } as unknown as AgentFactory;
  const clock = {
    now: () => 1_700_000_000_000,
    schedule: () => () => {},
  };
  const registry = new ConversationRegistry(config, platforms, factory, clock, undefined, store);
  const events = new PluginEventBus();
  const ledger = new PluginOperationLedger({ baseDir: dir });
  const manager = new PluginTopicManager({
    store,
    platforms,
    eventBus: events,
    isPluginReady: () => true,
    defaultPlatform: () => ({ platform: 'web', channel: 'main' }),
    conversationKeyForMessage: (msg) =>
      `web:t:${msg.conversation.channel}:${msg.conversation.thread ?? 'root'}` as ConversationId,
    openManagedTopic: (opts) => registry.openManagedTopic(opts),
    mendManagedTopic: (opts) => registry.mendManagedTopic(opts),
    sendManagedMessage: (opts) => registry.sendManagedMessage(opts),
    closeManagedSession: () => {},
    replaceManagedSession: (opts) => registry.replaceManagedSession(opts),
    createOrdinaryTopic: (opts) => registry.createOrdinaryTopic(opts),
    deliverToTopic: (opts) => registry.deliverToTopic(opts),
    resolveTopicTarget: (ref) => {
      const rec = store.recordOf(ref as ConversationId);
      if (!rec?.lane) return undefined;
      return {
        key: ref as ConversationId,
        topicId: ref,
        platform: rec.lane.platform,
        address: rec.lane.thread
          ? { channel: rec.lane.channel, thread: rec.lane.thread }
          : { channel: rec.lane.channel },
        link: `/${rec.lane.platform}/${rec.lane.channel}/${rec.lane.thread ?? ''}`,
        agentId: rec.agent,
        cwd: rec.cwd ?? dir,
        isPrivate: false,
      };
    },
    authorizer: async () => ({ decision: 'allow' }),
  });

  const capRegistry = createPluginCapabilityRegistry({ operations: ledger });
  registerTopicsManageCapability(capRegistry, manager);
  const methods = capRegistry.resolveForManifest({
    capabilities: { required: [TOPICS_MANAGE_CAPABILITY] },
  }).methods;

  const call = (method: string, params: Record<string, unknown>, pluginId = 'iteration') => {
    const entry = methods[method];
    if (!entry) throw new Error(`method ${method} not registered`);
    return Promise.resolve(
      entry.handler(params, {
        pluginId,
        grantedCapabilities: new Set([TOPICS_MANAGE_CAPABILITY]),
        signal: new AbortController().signal,
      })
    );
  };

  return { dir, store, registry, manager, ledger, call };
}

async function expectGatewayRestartingError(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
    expect.unreachable('expected gateway_restarting RPC error');
  } catch (err) {
    expect(err).toBeInstanceOf(PluginRpcError);
    const rpc = err as PluginRpcError;
    expect(rpc.code, `unexpected rpc error: ${rpc.message}`).toBe(PROTOCOL_ERROR_CODES.INTERNAL_ERROR);
    expect(rpc.data, `unexpected rpc error: ${rpc.message}`).toEqual({ reason: 'gateway_restarting' });
  }
}

describe('topics.* gateway restarting error classification', () => {
  it('returns retryable INTERNAL_ERROR with reason=gateway_restarting across all draining entry points', async () => {
    const { registry, call } = makeRegistryHarness();

    // Open a primary topic and a work topic before draining so send/reset/deliver have valid targets.
    const primary = (await call(TOPICS_METHODS.ensure, {
      operationId: 'op-ensure-before',
      key: 'main-1',
      role: 'primary',
      agentId: 'worker-a',
      title: 'Main',
    })) as { topic: { topicId: string } };
    const work = (await call(TOPICS_METHODS.open, {
      operationId: 'op-open-before',
      key: 'work-1',
      agentId: 'worker-a',
      title: 'Work',
    })) as { topic: { topicId: string } };

    // Enter draining state (simulating SIGTERM during graceful restart).
    registry.beginDrain();

    await expectGatewayRestartingError(
      call(TOPICS_METHODS.open, {
        operationId: 'op-open-draining',
        key: 'work-2',
        agentId: 'worker-a',
        title: 'Work 2',
      })
    );

    await expectGatewayRestartingError(
      call(TOPICS_METHODS.ensure, {
        operationId: 'op-ensure-draining',
        key: 'main-2',
        role: 'primary',
        agentId: 'worker-a',
        title: 'Main 2',
      })
    );

    await expectGatewayRestartingError(
      call(TOPICS_METHODS.send, {
        operationId: 'op-send-draining',
        topicId: work.topic.topicId,
        text: 'hello while draining',
      })
    );

    // topics.send must not leave a phantom failed turn record behind.
    const turnLookup = (await call(TOPICS_METHODS.getTurn, {
      topicId: work.topic.topicId,
    })) as { turn?: unknown };
    expect(turnLookup.turn).toBeUndefined();

    await expectGatewayRestartingError(
      call(TOPICS_METHODS.reset, {
        operationId: 'op-reset-draining',
        topicId: primary.topic.topicId,
      })
    );

    await expectGatewayRestartingError(
      call(TOPICS_METHODS.createOrdinary, {
        operationId: 'op-ordinary-draining',
        agentId: 'worker-a',
        title: 'Ordinary',
      })
    );

    await expectGatewayRestartingError(
      call(TOPICS_METHODS.deliver, {
        operationId: 'op-deliver-draining',
        topicId: primary.topic.topicId,
        text: 'deliver while draining',
        source: 'test',
      })
    );
  });

  it('keeps genuine invalid params as INVALID_PARAMS (-32602)', async () => {
    const { call } = makeRegistryHarness();

    await expect(
      call(TOPICS_METHODS.open, {
        operationId: 'op-bad-agent',
        key: 'work-bad',
        agentId: 'nonexistent-agent',
        title: 'Bad',
      })
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.INVALID_PARAMS,
    });
  });

  it('does not persist a failed operation ledger record on gateway_restarting so retrying the same operationId succeeds', async () => {
    const dir = makeTempDir();
    const ledger = new PluginOperationLedger({ baseDir: dir });
    let attempts = 0;

    await expectGatewayRestartingError(
      ledger.run(
        {
          pluginId: 'iteration',
          operationId: 'open:run-42',
          method: TOPICS_METHODS.open,
          params: { key: 'work-42' },
        },
        async () => {
          attempts += 1;
          throw new PluginRpcError(
            PROTOCOL_ERROR_CODES.INTERNAL_ERROR,
            'the gateway is restarting',
            { reason: 'gateway_restarting' }
          );
        }
      )
    );
    expect(attempts).toBe(1);
    expect((await ledger.get('iteration', 'open:run-42')).status).toBe('not_found');

    // Retrying with the exact same operationId after recovery executes cleanly.
    const result = await ledger.run(
      {
        pluginId: 'iteration',
        operationId: 'open:run-42',
        method: TOPICS_METHODS.open,
        params: { key: 'work-42' },
      },
      async () => {
        attempts += 1;
        return { topicId: 'web:t:main:th-42' };
      }
    );
    expect(attempts).toBe(2);
    expect(result).toEqual({ topicId: 'web:t:main:th-42' });
    expect((await ledger.get('iteration', 'open:run-42')).status).toBe('succeeded');
  });

  it('maps GatewayRestarting thrown by mendManagedTopic to gateway_restarting', async () => {
    const dir = makeTempDir();
    const store = new ConversationStore(path.join(dir, 'conversations.json'));
    const adapter = makeFakeAdapter();
    const platforms = new Map<string, PlatformAdapter>([['web', adapter]]);
    const events = new PluginEventBus();
    const ledger = new PluginOperationLedger({ baseDir: dir });
    store.setManaged(
      'web:t:main:th-broken' as ConversationId,
      'worker-a',
      {
        pluginId: 'iteration',
        key: 'broken-1',
        role: 'work',
        createdAt: 1,
      },
      { platform: 'web', channel: 'main', thread: 'th-broken' }
    );
    const manager = new PluginTopicManager({
      store,
      platforms,
      eventBus: events,
      isPluginReady: () => true,
      defaultPlatform: () => ({ platform: 'web', channel: 'main' }),
      conversationKeyForMessage: (msg) =>
        `web:t:${msg.conversation.channel}:${msg.conversation.thread ?? 'root'}` as ConversationId,
      defectOf: () => 'no_directory',
      openManagedTopic: vi.fn(),
      mendManagedTopic: vi.fn(async () => {
        throw new GatewayRestarting('the gateway is restarting');
      }),
      sendManagedMessage: vi.fn(),
      closeManagedSession: () => {},
      authorizer: async () => ({ decision: 'allow' }),
    });
    const capRegistry = createPluginCapabilityRegistry({ operations: ledger });
    registerTopicsManageCapability(capRegistry, manager);
    const methods = capRegistry.resolveForManifest({
      capabilities: { required: [TOPICS_MANAGE_CAPABILITY] },
    }).methods;

    await expectGatewayRestartingError(
      Promise.resolve(
        methods[TOPICS_METHODS.open]!.handler(
        {
          operationId: 'op-mend-draining',
          key: 'broken-1',
          agentId: 'worker-a',
          title: 'Broken',
        },
        {
          pluginId: 'iteration',
          grantedCapabilities: new Set([TOPICS_MANAGE_CAPABILITY]),
          signal: new AbortController().signal,
        }
        )
      )
    );
  });
});
