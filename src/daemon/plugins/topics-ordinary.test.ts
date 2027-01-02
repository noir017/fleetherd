import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ConversationAddress } from '../../core/conversation.js';
import { HistoryStore } from '../../history/store.js';
import { ConversationStore } from '../conversation-store.js';
import { CrossSessionGuard } from '../cross-session.js';
import { PluginEventBus } from './events.js';
import { PluginTopicManager, type OrdinaryTopicCreated, type ResolvedTopicTarget } from './topics.js';

const tmpDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-topics-ordinary-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('PluginTopicManager ordinary topics, incremental read, and cross-session delivery', () => {
  it('creates ordinary topics idempotently, refuses private agents and paused plugins', async () => {
    const dir = makeTempDir();
    const store = new ConversationStore(path.join(dir, 'conversations.json'));
    const eventBus = new PluginEventBus();
    let createCalls = 0;

    const manager = new PluginTopicManager({
      store,
      eventBus,
      isPluginReady: () => true,
      platforms: new Map(),
      defaultPlatform: () => ({ platform: 'web', channel: 'main' }),
      conversationKeyForMessage: () => 'web:t:main:th-0',
      openManagedTopic: async () => {
        throw new Error('unused');
      },
      sendManagedMessage: async () => 'started',
      closeManagedSession: () => {},
      createOrdinaryTopic: async (opts): Promise<OrdinaryTopicCreated> => {
        createCalls++;
        if (opts.agentId === 'secret-agent') throw new Error('agent "secret-agent" is private');
        const thread = `th-${createCalls}`;
        return {
          key: `web:t:${opts.channel}:${thread}`,
          topicId: `${opts.platform}:${opts.channel}/${thread}`,
          platform: opts.platform,
          address: { channel: opts.channel, thread },
          link: `?t=${thread}`,
          agentId: opts.agentId ?? 'default-worker',
          cwd: opts.cwd ?? (opts.project ? `/workspace/${opts.project}` : '/workspace'),
          title: opts.title ?? 'Ordinary task',
          deliveryStatus: opts.task ? 'started' : undefined,
        };
      },
    });

    const first = await manager.createOrdinaryTopic('super-agent', {
      operationId: 'op-1',
      project: 'demo-app',
      task: 'Run targeted check',
      source: 'super-agent:main',
      workId: 'w-1',
    });
    expect(first.deduplicated).toBe(false);
    expect(first.agentId).toBe('default-worker');
    expect(first.cwd).toBe('/workspace/demo-app');
    expect(first.link).toBe('?t=th-1');
    expect(createCalls).toBe(1);

    // Same operationId returns cached result without creating a second topic.
    const dup = await manager.createOrdinaryTopic('super-agent', {
      operationId: 'op-1',
      project: 'demo-app',
      task: 'Run targeted check',
    });
    expect(dup.deduplicated).toBe(true);
    expect(dup.topicId).toBe(first.topicId);
    expect(createCalls).toBe(1);

    // Private agent is refused.
    await expect(
      manager.createOrdinaryTopic('super-agent', {
        agentId: 'secret-agent',
        task: 'nope',
      })
    ).rejects.toThrow(/private/i);

    // Paused plugin is refused.
    await manager.pauseAll('super-agent', { reason: 'maintenance' });
    await expect(
      manager.createOrdinaryTopic('super-agent', {
        operationId: 'op-2',
        task: 'blocked',
      })
    ).rejects.toThrow(/paused/i);
  });

  it('reads incremental messages by cursor and hides tool rows unless includeTools=true', () => {
    const dir = makeTempDir();
    const store = new ConversationStore(path.join(dir, 'conversations.json'));
    const history = new HistoryStore(path.join(dir, 'history.db'));
    const eventBus = new PluginEventBus();

    const key = 'web:t:main:th-10';
    const sessionMeta = {
      key,
      platform: 'web',
      title: 'Fix login',
      agent: 'default-worker',
      host: '',
      cwd: '/workspace/demo',
      kind: 'normal' as const,
      at: 1_700_000_000_000,
    };
    const sid = history.session(sessionMeta)!;
    const t1 = history.startTurn(sid, { agent: 'default-worker', generation: 0, trigger: 'person', at: 1_700_000_000_000 });
    history.message(sid, { ts: 1_700_000_000_100, role: 'user', kind: 'normal', text: 'Please fix login', turn: t1 });
    history.message(sid, { ts: 1_700_000_000_200, role: 'tool', kind: 'normal', text: 'bash: npm test', turn: t1 });
    history.message(sid, { ts: 1_700_000_000_300, role: 'agent', kind: 'normal', text: '正在排查日志...', turn: t1 });
    history.endTurn(t1, { outcome: 'done', at: 1_700_000_000_400 });

    const targets = new Map<string, ResolvedTopicTarget>([
      [
        'web:main/th-10',
        {
          key,
          topicId: 'web:main/th-10',
          platform: 'web',
          address: { channel: 'main', thread: 'th-10' },
          link: '?t=th-10',
          agentId: 'default-worker',
          cwd: '/workspace/demo',
          title: 'Fix login',
          isPrivate: false,
        },
      ],
      [
        'web:main/th-priv',
        {
          key: 'web:t:main:th-priv',
          topicId: 'web:main/th-priv',
          platform: 'web',
          address: { channel: 'main', thread: 'th-priv' },
          link: '?t=th-priv',
          agentId: 'private-agent',
          cwd: '/private',
          isPrivate: true,
        },
      ],
    ]);

    const manager = new PluginTopicManager({
      store,
      eventBus,
      isPluginReady: () => true,
      platforms: new Map(),
      conversationKeyForMessage: () => key,
      openManagedTopic: async () => {
        throw new Error('unused');
      },
      sendManagedMessage: async () => 'started',
      closeManagedSession: () => {},
      resolveTopicTarget: (ref) => targets.get(ref),
      readTopicHistory: (k, opts) => history.read(k, opts),
      readTurnFromHistory: (k) => history.turnReply(k, 'last'),
      isBusy: () => false,
      backgroundTasks: () => 0,
      isWaitingForHuman: () => false,
    });

    // Default read excludes role === 'tool' rows.
    const page1 = manager.readTopicMessages('super-agent', { topicId: 'web:main/th-10' });
    expect(page1.messages.map((m) => m.role)).toEqual(['user', 'agent']);
    expect(page1.messages.some((m) => m.role === 'tool')).toBe(false);
    expect(page1.nextMessageId).toBeGreaterThan(0);

    // Append another tool call + final assistant report; incremental read returns only new non-tool rows.
    const t2 = history.startTurn(sid, { agent: 'default-worker', generation: 0, trigger: 'person', at: 1_700_000_001_000 });
    history.message(sid, { ts: 1_700_000_001_100, role: 'tool', kind: 'normal', text: 'edit: auth.ts', turn: t2 });
    history.message(sid, { ts: 1_700_000_001_200, role: 'agent', kind: 'normal', text: '已修复并验证通过。', turn: t2 });
    history.endTurn(t2, { outcome: 'done', at: 1_700_000_001_300 });

    const page2 = manager.readTopicMessages('super-agent', {
      topicId: 'web:main/th-10',
      sinceMessageId: page1.nextMessageId,
    });
    expect(page2.messages).toHaveLength(1);
    expect(page2.messages[0]?.text).toBe('已修复并验证通过。');
    expect(page2.nextMessageId).toBeGreaterThan(page1.nextMessageId);

    // Deep verify with includeTools: true returns tool rows when explicitly requested.
    const full = manager.readTopicMessages('super-agent', {
      topicId: 'web:main/th-10',
      includeTools: true,
    });
    expect(full.messages.filter((m) => m.role === 'tool')).toHaveLength(2);

    // Private topic is refused.
    expect(() => manager.readTopicMessages('super-agent', { topicId: 'web:main/th-priv' })).toThrow(/private/i);
    history.close();
  });

  it('delivers cross-session messages with guards for private, external, iteration, and hop limits', async () => {
    const dir = makeTempDir();
    const store = new ConversationStore(path.join(dir, 'conversations.json'));
    const eventBus = new PluginEventBus();
    const guard = new CrossSessionGuard({ maxHops: 2, maxPerWindow: 5 });
    const delivered: Array<{ key: string; text: string; source: string; workId?: string }> = [];

    const makeTarget = (thread: string, isPrivate = false): ResolvedTopicTarget => ({
      key: `web:t:main:${thread}`,
      topicId: `web:main/${thread}`,
      platform: 'web',
      address: { channel: 'main', thread },
      link: `?t=${thread}`,
      agentId: isPrivate ? 'private-agent' : 'default-worker',
      cwd: '/workspace',
      isPrivate,
    });
    const targets = new Map<string, ResolvedTopicTarget>([
      ['web:main/th-ok', makeTarget('th-ok')],
      ['web:main/th-priv', makeTarget('th-priv', true)],
      ['web:main/th-ext', makeTarget('th-ext')],
      ['web:main/th-iter', makeTarget('th-iter')],
    ]);

    const manager = new PluginTopicManager({
      store,
      eventBus,
      isPluginReady: () => true,
      platforms: new Map(),
      conversationKeyForMessage: () => 'web:t:main:th-ok',
      openManagedTopic: async () => {
        throw new Error('unused');
      },
      sendManagedMessage: async () => 'started',
      closeManagedSession: () => {},
      resolveTopicTarget: (ref) => targets.get(ref),
      deliverToTopic: async (opts) => {
        delivered.push({ key: opts.key, text: opts.text, source: opts.source, workId: opts.workId });
        return 'queued';
      },
      isExternalTopic: (_p: string, a: ConversationAddress) => a.thread === 'th-ext',
      checkCrossSession: (s, t) => guard.check(s, t),
      recordCrossSession: (s, t) => guard.record(s, t),
    });

    // Private and external topics are refused.
    await expect(
      manager.deliverTopicMessage('super-agent', { topicId: 'web:main/th-priv', text: 'hi', source: 'super-agent:main' })
    ).rejects.toThrow(/private/i);
    await expect(
      manager.deliverTopicMessage('super-agent', { topicId: 'web:main/th-ext', text: 'hi', source: 'super-agent:main' })
    ).rejects.toThrow(/external/i);

    // First two deliveries succeed; idempotent retry does not double-deliver; third hits hop limit.
    const d1 = await manager.deliverTopicMessage('super-agent', {
      operationId: 'deliv-1',
      topicId: 'web:main/th-ok',
      text: 'Update 1',
      source: 'super-agent:follow',
      sourceTopicId: 'web:main/th-src',
      workId: 'w-1',
    });
    expect(d1.status).toBe('queued');
    expect(d1.deduplicated).toBe(false);

    const d1Dup = await manager.deliverTopicMessage('super-agent', {
      operationId: 'deliv-1',
      topicId: 'web:main/th-ok',
      text: 'Update 1',
      source: 'super-agent:follow',
      sourceTopicId: 'web:main/th-src',
      workId: 'w-1',
    });
    expect(d1Dup.deduplicated).toBe(true);
    expect(delivered).toHaveLength(1);

    await manager.deliverTopicMessage('super-agent', {
      operationId: 'deliv-2',
      topicId: 'web:main/th-ok',
      text: 'Update 2',
      source: 'super-agent:follow',
      sourceTopicId: 'web:main/th-src',
      workId: 'w-1',
    });
    expect(delivered).toHaveLength(2);

    await expect(
      manager.deliverTopicMessage('super-agent', {
        operationId: 'deliv-3',
        topicId: 'web:main/th-ok',
        text: 'Update 3',
        source: 'super-agent:follow',
        sourceTopicId: 'web:main/th-src',
        workId: 'w-1',
      })
    ).rejects.toThrow(/hop limit/i);
  });

  it('deliverTopicMessage resolves LocalizedText against live gateway locale', async () => {
    const dir = makeTempDir();
    const store = new ConversationStore(path.join(dir, 'conversations.json'));
    const eventBus = new PluginEventBus();
    let currentLocale: 'en' | 'zh-CN' = 'zh-CN';
    const delivered: string[] = [];
    const manager = new PluginTopicManager({
      store,
      eventBus,
      isPluginReady: () => true,
      platforms: new Map(),
      locale: () => currentLocale,
      conversationKeyForMessage: () => 'web:t:main:th-0',
      openManagedTopic: async () => {
        throw new Error('unused');
      },
      sendManagedMessage: async () => 'started',
      closeManagedSession: () => {},
      resolveTopicTarget: () => ({
        key: 'web:main#th-ok',
        topicId: 'web:main/th-ok',
        platform: 'web',
        address: { channel: 'main', thread: 'th-ok' },
        link: '?t=th-ok',
        agentId: 'codex',
        cwd: '/repo',
        isPrivate: false,
      }),
      deliverToTopic: async ({ text, display }) => {
        delivered.push(display ? `${text} | ${display}` : text);
        return 'started';
      },
    });

    await manager.deliverTopicMessage('super-agent', {
      operationId: 'loc-1',
      topicId: 'web:main/th-ok',
      text: { default: 'English handover', 'zh-CN': '中文交接' },
      source: 'super-agent:handover',
    });
    currentLocale = 'en';
    await manager.deliverTopicMessage('super-agent', {
      operationId: 'loc-3',
      topicId: 'web:main/th-ok',
      text: 'whole',
      display: { default: 'one line', 'zh-CN': '一行' },
      source: 'super-agent:duty',
    });
    await manager.deliverTopicMessage('super-agent', {
      operationId: 'loc-2',
      topicId: 'web:main/th-ok',
      text: { default: 'English handover', 'zh-CN': '中文交接' },
      source: 'super-agent:handover',
    });

    expect(delivered).toEqual(['中文交接', 'whole | one line', 'English handover']);
  });
});
