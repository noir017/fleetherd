import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { secrets } from '../../config/redact.js';
import { REVERSE_COMMANDS } from '../../ipc/commands.js';
import type { AgentPermissionRequest, ConversationId } from '../../types.js';
import { createAcpAgentFactory } from '../agent-acp.js';
import { ConversationStore } from '../conversation-store.js';
import { PluginCapabilityRegistry } from './capabilities.js';
import { PluginEventBus, type PluginEvent } from './events.js';
import {
  TOPIC_EVENT_TYPES,
  TOPICS_EVENT_SOURCE,
  TOPICS_METHODS,
  PluginTopicManager,
  createTopicsManageCapability,
  sanitizePermissionSummary,
  type TopicPermissionPending,
  type TopicPermissionResolution,
} from './topics.js';

async function createHarness(nowStart = 1_700_000_000_000) {
  let now = nowStart;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'topics-perm-'));
  const store = new ConversationStore(path.join(dir, 'conversations.json'));
  const eventBus = new PluginEventBus();
  const capabilities = new PluginCapabilityRegistry();
  const delivered = new Map<string, PluginEvent[]>();

  const manager = new PluginTopicManager({
    store,
    eventBus,
    isPluginReady: () => true,
    platforms: new Map(),
    defaultPlatform: () => ({ platform: 'web', channel: 'main' }),
    conversationKeyForMessage: () => 'web:t:main:th-perm-work' as ConversationId,
    openManagedTopic: async ({ platform, channel, title }) => ({
      key: `${platform}:t:${channel}:th-new` as ConversationId,
      platform,
      address: { channel, thread: 'th-new' },
      title: title ?? 'topic',
    }),
    sendManagedMessage: async () => 'started',
    closeManagedSession: () => {},
    isBusy: () => true,
    clock: {
      now: () => now,
      schedule: () => () => {},
    },
  });
  capabilities.register(createTopicsManageCapability(manager));

  const topicId = 'web:t:main:th-perm-work' as ConversationId;
  store.setManaged(
    topicId,
    'worker-a',
    {
      pluginId: 'alpha',
      key: 'iter:1:task:T1:a1',
      role: 'work',
      createdAt: now,
      grantId: 'grant-startup-1',
      scopeId: 'iter-1',
      purpose: 'work',
      tools: ['submit_result'],
    },
    { platform: 'web', channel: 'main', thread: 'th-perm-work' }
  );

  for (const pluginId of ['alpha', 'beta']) {
    await eventBus.subscribe(
      {
        pluginId,
        closed: false,
        request: async (_method, params) => {
          const p = params as { event?: PluginEvent; events?: PluginEvent[] };
          const list = delivered.get(pluginId) ?? [];
          if (p.event) list.push(p.event);
          if (Array.isArray(p.events)) list.push(...p.events);
          delivered.set(pluginId, list);
          return {} as never;
        },
      },
      { source: TOPICS_EVENT_SOURCE }
    );
  }

  return {
    dir,
    store,
    eventBus,
    capabilities,
    manager,
    topicId,
    delivered,
    advance: (ms: number) => {
      now += ms;
    },
    cleanup: () => {
      manager.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('PluginTopicManager read-only permission events (C7c / Security Invariant #1)', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it('emits topic.permission.waiting and topic.permission.resolved across outcomes and exposes pendingPermission via topics.get', async () => {
    const h = await createHarness();
    cleanups.push(h.cleanup);

    h.manager.onTurnStarted(h.topicId);
    const req: AgentPermissionRequest = {
      title: 'Bash: npm test',
      detail: 'SENSITIVE DIFF CONTENT THAT MUST NOT LEAK TO PLUGINS',
      options: [
        { optionId: 'allow-once', label: 'Allow once', allows: true },
        { optionId: 'allow-always', label: 'Allow always', allows: true, always: true },
        { optionId: 'reject-once', label: 'Deny', allows: false },
      ],
    };

    const reqId = h.manager.onPermissionWaiting(h.topicId, req, 600_000);
    expect(reqId).toBeTruthy();

    // Owning plugin sees pendingPermission via topics.get (supports restart reconciliation).
    const detail = h.manager.getTopic('alpha', { topicId: h.topicId }) as {
      topic: { pendingPermission?: TopicPermissionPending };
    };
    expect(detail.topic.pendingPermission).toMatchObject({
      requestId: reqId,
      topicId: h.topicId,
      agentId: 'worker-a',
      summary: 'Bash: npm test',
      askedAt: 1_700_000_000_000,
      expiresAt: 1_700_000_600_000,
    });
    expect(JSON.stringify(detail.topic.pendingPermission)).not.toContain('SENSITIVE DIFF CONTENT');

    // Other plugin (beta) receives zero events.
    expect(h.delivered.get('beta') ?? []).toHaveLength(0);

    // Approved once
    h.advance(5_000);
    h.manager.onPermissionResolved(h.topicId, reqId!, req, { kind: 'selected', optionId: 'allow-once' });
    const afterApprove = h.manager.getTopic('alpha', { topicId: h.topicId }) as {
      topic: { pendingPermission?: TopicPermissionPending };
    };
    expect(afterApprove.topic.pendingPermission).toBeUndefined();

    // Denied, timeout, cancelled, unavailable
    const reqId2 = h.manager.onPermissionWaiting(h.topicId, req, 600_000)!;
    h.manager.onPermissionResolved(h.topicId, reqId2, req, { kind: 'selected', optionId: 'reject-once' });

    const reqId3 = h.manager.onPermissionWaiting(h.topicId, req, 600_000)!;
    h.manager.onPermissionResolved(h.topicId, reqId3, req, { kind: 'unanswered', waitedMs: 600_000 });

    const reqId4 = h.manager.onPermissionWaiting(h.topicId, req, 600_000)!;
    h.manager.onPermissionResolved(h.topicId, reqId4, req, { kind: 'cancelled' });

    const reqId5 = h.manager.onPermissionWaiting(h.topicId, req, 600_000)!;
    h.manager.onPermissionResolved(h.topicId, reqId5, req, { kind: 'unavailable', why: 'platform has no buttons' });

    const reqId6 = h.manager.onPermissionWaiting(h.topicId, req, 600_000)!;
    h.manager.onPermissionResolved(h.topicId, reqId6, req, { kind: 'selected', optionId: 'allow-always' });

    await new Promise((r) => setTimeout(r, 20));
    const alphaEvents = h.delivered.get('alpha') ?? [];
    const resolved = alphaEvents
      .filter((e) => e.type === TOPIC_EVENT_TYPES.permissionResolved)
      .map((e) => e.data as TopicPermissionResolution);

    expect(resolved.map((r) => [r.outcome, r.scope, r.waitedMs])).toEqual([
      ['approved', 'once', undefined],
      ['denied', undefined, undefined],
      ['timeout', undefined, 600_000],
      ['cancelled', undefined, undefined],
      ['unavailable', undefined, undefined],
      ['approved', 'always', undefined],
    ]);
    expect(resolved[4]!.reason).toBe('platform has no buttons');

    // Ordinary non-managed conversation produces no waiting/resolved events.
    const ordinaryId = 'web:main/ordinary' as ConversationId;
    expect(h.manager.onPermissionWaiting(ordinaryId, req, 600_000)).toBeUndefined();
    expect(h.delivered.get('beta') ?? []).toHaveLength(0);
  });

  it('redacts secrets and strips detail from permission summaries', () => {
    secrets.add(['super-secret-env-token-99887766']);
    const raw =
      'Bash: curl -H "Authorization: Bearer sk-live-secret-123456789" ' +
      'https://user:pass@example.com/?api_key=abc123456789 token=xyz987654321 super-secret-env-token-99887766';
    const safe = sanitizePermissionSummary(raw);
    expect(safe).not.toContain('sk-live-secret-123456789');
    expect(safe).not.toContain('user:pass');
    expect(safe).not.toContain('abc123456789');
    expect(safe).not.toContain('xyz987654321');
    expect(safe).not.toContain('super-secret-env-token-99887766');
    expect(safe.length).toBeLessThanOrEqual(120);
  });

  it('enforces Security Invariant #1: no plugin RPC or reverse command can approve permissions, and startup scope grants never bypass tool permission checks', async () => {
    // 1. No topics.manage method approves/denies/answers permissions.
    const methodNames = Object.values(TOPICS_METHODS);
    for (const m of methodNames) {
      expect(m).not.toMatch(/permission|approve|allow|grant/i);
    }

    // 2. No reverse command approves permissions or writes permission levels.
    for (const name of Object.keys(REVERSE_COMMANDS)) {
      expect(name).not.toMatch(/permission|approve/i);
    }

    // 3. Startup scope grant (grantId on managed topic) does NOT auto-approve ACP tool permissions.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-inv1-c7c-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = new ConversationStore(path.join(dir, 'conversations.json'));
    const topicId = 'web:t:main:th-granted' as ConversationId;
    store.setManaged(
      topicId,
      'worker-a',
      {
        pluginId: 'iteration',
        key: 'iter:1:task:T1:a1',
        role: 'work',
        createdAt: 1_700_000_000_000,
        grantId: 'grant-human-startup-approved',
        scopeId: 'iter-1',
        purpose: 'work',
        tools: ['submit_result'],
      },
      { platform: 'web', channel: 'main', thread: 'th-granted' }
    );

    const factory = createAcpAgentFactory(
      {
        agents: [
          { id: 'worker-a', harness: 'claude', cwd: dir, permissions: 'ask' },
          { id: 'worker-full', harness: 'claude', cwd: dir, permissions: 'full' },
        ],
        platforms: {},
        routing: { default: 'worker-a' },
        session: { turnTimeoutMs: 60_000 },
      } as unknown as Parameters<typeof createAcpAgentFactory>[0],
      path.join(dir, 'reverse.sock'),
      store,
      { provisions: [] }
    );

    const askSession = factory.getOrCreate(topicId, 'worker-a') as unknown as {
      answerPermission: (
        req: RequestPermissionRequest,
        signal: AbortSignal
      ) => Promise<{ outcome: { outcome: string; optionId?: string } }>;
    };
    const fullSession = factory.getOrCreate('web:t:main:th-full', 'worker-full') as unknown as {
      answerPermission: (
        req: RequestPermissionRequest,
        signal: AbortSignal
      ) => Promise<{ outcome: { outcome: string; optionId?: string } }>;
    };

    const mkReq = (toolCall: RequestPermissionRequest['toolCall']): RequestPermissionRequest => ({
      sessionId: 's-1',
      toolCall,
      options: [
        { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'deny-1', name: 'Reject', kind: 'reject_once' },
      ],
    });
    const sig = new AbortController().signal;

    // Under permissions: ask, startup grantId does NOT bypass Bash or Edit tool permission:
    // with no human chat handler attached, answerPermission must decline (throw RequestError), never approve.
    await expect(
      askSession.answerPermission(mkReq({ toolCallId: 't-bash', kind: 'execute', title: 'Bash: rm -rf tmp' }), sig)
    ).rejects.toThrow();
    await expect(
      askSession.answerPermission(mkReq({ toolCallId: 't-edit', kind: 'edit', title: 'Edit src/index.ts' }), sig)
    ).rejects.toThrow();

    // Bound plugin tool still auto-allows (B4b).
    const bound = await askSession.answerPermission(
      mkReq({ toolCallId: 't-bound', kind: 'other', title: 'mcp__chat__iteration_submit_result' }),
      sig
    );
    expect(bound.outcome).toEqual({ outcome: 'selected', optionId: 'allow-1' });

    // Agent with permissions: full still auto-allows without asking a person.
    const fullResp = await fullSession.answerPermission(
      mkReq({ toolCallId: 't-full', kind: 'execute', title: 'Bash: echo ok' }),
      sig
    );
    expect(fullResp.outcome).toEqual({ outcome: 'selected', optionId: 'allow-1' });
  });
});
