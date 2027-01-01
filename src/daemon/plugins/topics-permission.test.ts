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
import { HumanPresenceTracker } from '../human-presence.js';
import { PermissionHub } from '../permission-hub.js';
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
      if (m === TOPICS_METHODS.permissions || m === TOPICS_METHODS.permissionDecide) continue;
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
      mkReq({ toolCallId: 't-bound', kind: 'other', title: 'mcp__fh__iteration_submit_result' }),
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

describe('PluginTopicManager S06 presence & permission-decide security boundaries', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it('enforces super-agent-only access, single-use options, self-approval ban, identity verification, and private agent ban', async () => {
    let now = 1_700_000_000_000;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'topics-perm-s06-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = new ConversationStore(path.join(dir, 'conversations.json'));
    const eventBus = new PluginEventBus();
    const presence = new HumanPresenceTracker({ clock: { now: () => now } });
    const hub = new PermissionHub({
      clock: { now: () => now },
      presence,
      isPrivateAgent: (agentId) => agentId === 'private-worker',
    });
    const tokens = new Map<string, { conversation: string; platform: string; agent: string }>();
    // Simulated gateway turn provenance per topic: 'human' | 'scheduled' | 'plugin_or_agent' | 'idle'.
    const turnKindByTopic = new Map<ConversationId, 'human' | 'scheduled' | 'plugin_or_agent' | 'idle'>();
    const manager = new PluginTopicManager({
      store,
      eventBus,
      isPluginReady: () => true,
      platforms: new Map(),
      defaultPlatform: () => ({ platform: 'web', channel: 'main' }),
      conversationKeyForMessage: () => 'web:t:main:th-work' as ConversationId,
      openManagedTopic: async ({ platform, channel, title }) => ({
        key: `${platform}:t:${channel}:th-new` as ConversationId,
        platform,
        address: { channel, thread: 'th-new' },
        title: title ?? 'topic',
      }),
      sendManagedMessage: async () => 'started',
      closeManagedSession: () => {},
      isBusy: () => true,
      humanPresence: presence,
      permissionHub: hub,
      askedByPerson: (key) => turnKindByTopic.get(key) === 'human',
      isPrivateAgent: (agentId) => agentId === 'private-worker',
      canObserveOrdinaryTopics: (pluginId) => pluginId === 'super-agent',
      consumeSessionCallToken: (_pluginId, token) => {
        const ctx = tokens.get(token);
        if (ctx) tokens.delete(token);
        return ctx;
      },
      clock: { now: () => now, schedule: () => () => {} },
    });
    cleanups.push(() => manager.dispose());

    const workTopic = 'web:t:main:th-work' as ConversationId;
    const dutyTopic = 'web:t:main:th-duty' as ConversationId;
    const primaryTopic = 'web:t:main:th-primary' as ConversationId;
    store.setManaged(
      workTopic,
      'worker-a',
      { pluginId: 'super-agent', key: 'work:1', role: 'work', createdAt: now },
      { platform: 'web', channel: 'main', thread: 'th-work' }
    );
    store.setManaged(
      dutyTopic,
      'duty-a',
      { pluginId: 'super-agent', key: 'duty', role: 'work', createdAt: now },
      { platform: 'web', channel: 'main', thread: 'th-duty' }
    );
    store.setManaged(
      primaryTopic,
      'main-a',
      { pluginId: 'super-agent', key: 'main', role: 'primary', createdAt: now },
      { platform: 'web', channel: 'main', thread: 'th-primary' }
    );

    // 1. Non-super-agent plugin is denied presence and permission-decide.
    expect(() => manager.getHumanPresence('other-plugin', {})).toThrow(/not allowed/i);
    const otherDecide = manager.decidePermission('other-plugin', {
      requestId: 'req-1',
      mode: 'duty_proxy',
      decision: 'select',
      reason: 'unauthorized plugin',
    });
    expect(otherDecide.ok).toBe(false);
    if (!otherDecide.ok) expect(otherDecide.code).toBe('plugin_forbidden');

    // 2. Post-restart unknown presence fails closed (known=false, offline=false).
    expect(manager.getHumanPresence('super-agent', { offlineThresholdMs: 1_800_000 })).toMatchObject({
      known: false,
      offline: false,
    });

    // Register a pending permission on workTopic (1h deadline).
    const settled: Array<string | null> = [];
    hub.register({
      requestId: 'req-1',
      topicId: workTopic,
      agentId: 'worker-a',
      request: {
        title: 'Run tests',
        options: [
          { optionId: 'opt-once', label: 'Allow once', allows: true, always: false },
          { optionId: 'opt-always', label: 'Always allow', allows: true, always: true },
          { optionId: 'opt-deny', label: 'Reject', allows: false, always: false },
        ],
      },
      timeoutMs: 3_600_000,
      isWorkSession: true,
      ownerPluginId: 'super-agent',
      settleExternal: (optionId) => {
        settled.push(optionId);
        return true;
      },
    });

    // 3. Unknown/unverified identity fails closed.
    const unverified = manager.decidePermission('super-agent', {
      requestId: 'req-1',
      mode: 'chat_user',
      decision: 'select',
      optionId: 'opt-once',
      reason: 'forged call without token',
    });
    expect(unverified.ok).toBe(false);
    if (!unverified.ok) expect(unverified.code).toBe('identity_unknown');

    // 4. Self-approval (callerTopicId === target topicId) fails closed.
    tokens.set('tok-self', { conversation: workTopic, platform: 'web', agent: 'worker-a' });
    const selfApprove = manager.decidePermission('super-agent', {
      requestId: 'req-1',
      mode: 'chat_user',
      decision: 'select',
      optionId: 'opt-once',
      reason: 'self approve attempt',
      sessionCallToken: 'tok-self',
    });
    expect(selfApprove.ok).toBe(false);
    if (!selfApprove.ok) expect(selfApprove.code).toBe('self_approval_forbidden');

    // 5. allow_always option is strictly forbidden.
    turnKindByTopic.set(primaryTopic, 'human');
    tokens.set('tok-always', { conversation: primaryTopic, platform: 'web', agent: 'main-a' });
    const alwaysAttempt = manager.decidePermission('super-agent', {
      requestId: 'req-1',
      mode: 'chat_user',
      decision: 'select',
      optionId: 'opt-always',
      reason: 'try always',
      sessionCallToken: 'tok-always',
    });
    expect(alwaysAttempt.ok).toBe(false);
    if (!alwaysAttempt.ok) expect(alwaysAttempt.code).toBe('permanent_option_forbidden');

    // 5b. Duty/work background topic holding a valid sessionCallToken cannot spoof chat_user mode.
    tokens.set('tok-duty-spoof', { conversation: dutyTopic, platform: 'web', agent: 'duty-a' });
    const dutySpoof = manager.decidePermission('super-agent', {
      requestId: 'req-1',
      mode: 'chat_user',
      decision: 'select',
      optionId: 'opt-once',
      reason: 'duty trying to bypass offline policy via chat_user',
      sessionCallToken: 'tok-duty-spoof',
    });
    expect(dutySpoof.ok).toBe(false);
    if (!dutySpoof.ok) expect(dutySpoof.code).toBe('proxy_forbidden');
    expect(settled).toHaveLength(0);

    // 5c. Non-human turns (scheduled, plugin/other-agent, or idle) in BOTH ordinary and primary topics
    //     must fail closed with not_human_turn even with a valid sessionCallToken.
    const ordinaryTopic = 'web:t:main:th-ordinary' as ConversationId;
    const nonHumanCases: Array<{
      label: string;
      topic: ConversationId;
      agent: string;
      kind: 'scheduled' | 'plugin_or_agent' | 'idle';
    }> = [
      { label: 'ordinary:scheduled', topic: ordinaryTopic, agent: 'some-ordinary-agent', kind: 'scheduled' },
      { label: 'ordinary:plugin', topic: ordinaryTopic, agent: 'some-ordinary-agent', kind: 'plugin_or_agent' },
      { label: 'ordinary:idle', topic: ordinaryTopic, agent: 'some-ordinary-agent', kind: 'idle' },
      { label: 'primary:scheduled', topic: primaryTopic, agent: 'main-a', kind: 'scheduled' },
      { label: 'primary:plugin', topic: primaryTopic, agent: 'main-a', kind: 'plugin_or_agent' },
      { label: 'primary:idle', topic: primaryTopic, agent: 'main-a', kind: 'idle' },
    ];
    for (const c of nonHumanCases) {
      turnKindByTopic.set(c.topic, c.kind);
      const tok = `tok-${c.label}`;
      tokens.set(tok, { conversation: c.topic, platform: 'web', agent: c.agent });
      const res = manager.decidePermission('super-agent', {
        requestId: 'req-1',
        mode: 'chat_user',
        decision: 'select',
        optionId: 'opt-once',
        reason: `non-human ${c.label}`,
        sessionCallToken: tok,
      });
      expect(res.ok, c.label).toBe(false);
      if (!res.ok) expect(res.code, c.label).toBe('not_human_turn');
    }
    expect(settled).toHaveLength(0);

    // 5d. When askedByPerson is not wired at all, chat_user must fail closed (never default allow).
    const unwiredManager = new PluginTopicManager({
      store,
      eventBus: new PluginEventBus(),
      isPluginReady: () => true,
      platforms: new Map(),
      defaultPlatform: () => ({ platform: 'web', channel: 'main' }),
      conversationKeyForMessage: () => 'web:t:main:th-work' as ConversationId,
      openManagedTopic: async ({ platform, channel, title }) => ({
        key: `${platform}:t:${channel}:th-unwired` as ConversationId,
        platform,
        address: { channel, thread: 'th-unwired' },
        title: title ?? 'topic',
      }),
      sendManagedMessage: async () => 'started',
      closeManagedSession: () => {},
      isBusy: () => false,
      humanPresence: presence,
      permissionHub: hub,
      canObserveOrdinaryTopics: (pluginId) => pluginId === 'super-agent',
      consumeSessionCallToken: (_pluginId, token) => {
        const ctx = tokens.get(token);
        if (ctx) tokens.delete(token);
        return ctx;
      },
      clock: { now: () => now, schedule: () => () => {} },
    });
    cleanups.push(() => unwiredManager.dispose());
    tokens.set('tok-unwired', { conversation: primaryTopic, platform: 'web', agent: 'main-a' });
    const unwiredRes = unwiredManager.decidePermission('super-agent', {
      requestId: 'req-1',
      mode: 'chat_user',
      decision: 'select',
      optionId: 'opt-once',
      reason: 'unwired askedByPerson',
      sessionCallToken: 'tok-unwired',
    });
    expect(unwiredRes.ok).toBe(false);
    if (!unwiredRes.ok) expect(unwiredRes.code).toBe('not_human_turn');
    expect(settled).toHaveLength(0);

    // 6. Valid online chat_user single-use decision settles once; duplicate fails closed.
    turnKindByTopic.set(primaryTopic, 'human');
    tokens.set('tok-ok', { conversation: primaryTopic, platform: 'web', agent: 'main-a' });
    const okRes = manager.decidePermission('super-agent', {
      requestId: 'req-1',
      mode: 'chat_user',
      decision: 'select',
      optionId: 'opt-once',
      reason: 'user approved in chat',
      sessionCallToken: 'tok-ok',
    });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) expect(okRes.outcome).toBe('settled');
    expect(settled).toEqual(['opt-once']);

    tokens.set('tok-dup', { conversation: primaryTopic, platform: 'web', agent: 'main-a' });
    const dupRes = manager.decidePermission('super-agent', {
      requestId: 'req-1',
      mode: 'chat_user',
      decision: 'select',
      optionId: 'opt-deny',
      reason: 'duplicate',
      sessionCallToken: 'tok-dup',
    });
    expect(dupRes.ok).toBe(false);
    if (!dupRes.ok) expect(dupRes.code).toBe('not_found');

    // 6b. Positive case in an ordinary topic when a human spoke in the current turn: single-use deny settles once.
    const ordSettled: Array<string | null> = [];
    hub.register({
      requestId: 'req-ord-chat',
      topicId: workTopic,
      agentId: 'worker-a',
      request: {
        title: 'Run deploy script',
        options: [
          { optionId: 'opt-once', label: 'Allow once', allows: true, always: false },
          { optionId: 'opt-deny', label: 'Reject', allows: false, always: false },
        ],
      },
      timeoutMs: 3_600_000,
      isWorkSession: true,
      ownerPluginId: 'super-agent',
      settleExternal: (optionId) => {
        ordSettled.push(optionId);
        return true;
      },
    });
    turnKindByTopic.set(ordinaryTopic, 'human');
    tokens.set('tok-ord-human', { conversation: ordinaryTopic, platform: 'web', agent: 'some-ordinary-agent' });
    const ordHumanRes = manager.decidePermission('super-agent', {
      requestId: 'req-ord-chat',
      mode: 'chat_user',
      decision: 'select',
      optionId: 'opt-deny',
      reason: 'user denied in ordinary topic chat',
      sessionCallToken: 'tok-ord-human',
    });
    expect(ordHumanRes.ok).toBe(true);
    if (ordHumanRes.ok) expect(ordHumanRes.outcome).toBe('settled');
    expect(ordSettled).toEqual(['opt-deny']);

    // 7. Private agent is hidden from listPendingPermissions and denied by decidePermission.
    hub.register({
      requestId: 'req-priv',
      topicId: 'web:t:main:th-priv',
      agentId: 'private-worker',
      request: {
        title: 'Private op',
        options: [{ optionId: 'opt-once', label: 'Allow once', allows: true, always: false }],
      },
      timeoutMs: 3_600_000,
      isWorkSession: false,
      settleExternal: () => true,
    });
    expect(manager.listPendingPermissions('super-agent', {}).permissions.map((p) => p.requestId)).not.toContain('req-priv');
    presence.recordHumanActivity({ source: 'webui:pointer', platform: 'web' });
    now += 31 * 60_000;
    const privRes = manager.decidePermission('super-agent', {
      requestId: 'req-priv',
      mode: 'duty_proxy',
      decision: 'select',
      optionId: 'opt-once',
      reason: 'try private',
      callerTopicId: dutyTopic,
      policy: {
        enabled: true,
        scope: 'all_except',
        allowedAgents: [],
        excludedAgents: [],
        offlineThresholdMs: 30 * 60_000,
      },
    });
    expect(privRes.ok).toBe(false);
    if (!privRes.ok) expect(privRes.code).toBe('private_agent');
  });
});
