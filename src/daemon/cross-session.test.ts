import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/schema.js';
import type { ConversationAddress } from '../core/conversation.js';
import { newIteration } from '../core/iterate.js';
import { reduce, type IterateEvent } from '../core/iterate-reduce.js';
import { HistoryStore } from '../history/store.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import { en } from '../platform/webui/client/i18n/en.js';
import { zhCN } from '../platform/webui/client/i18n/zh-CN.js';
import type { AskCard, ConversationId } from '../types.js';
import type { ConversationRegistry } from './conversation.js';
import { GatewayRestarting } from './conversation-delegation.js';
import type { ConversationStore } from './conversation-store.js';
import {
  CrossSessionGuard,
  deliverCrossSession,
  type CrossSessionDeps,
  type CrossSessionSource,
} from './cross-session.js';
import { ExternalTopics } from './external-topics.js';
import { IterateStore } from './iterate-store.js';
import { IterateTopics } from './iterate-topics.js';

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function mkTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-cross-session-'));
  tmpDirs.push(dir);
  return dir;
}

describe('CrossSessionGuard', () => {
  it('enforces the sliding window rate limit per source conversation without mutating on check()', () => {
    let now = 10_000;
    const guard = new CrossSessionGuard({ windowMs: 60_000, maxPerWindow: 3, maxHops: 10, now: () => now });

    for (let i = 0; i < 3; i++) {
      expect(guard.check('src', `dst-${i}`)).toBeUndefined();
      guard.record('src', `dst-${i}`);
    }
    expect(guard.check('src', 'dst-9')).toMatch(/rate limit reached/);
    // Another source is unaffected.
    expect(guard.check('other', 'dst-9')).toBeUndefined();

    // After the window expires, sends are allowed again.
    now += 60_001;
    expect(guard.check('src', 'dst-9')).toBeUndefined();
  });

  it('enforces unordered A <-> B hop limit and resets when a human speaks in either conversation', () => {
    const guard = new CrossSessionGuard({ windowMs: 60_000, maxPerWindow: 20, maxHops: 3 });

    guard.record('A', 'B'); // hop 1: A -> B
    guard.record('B', 'A'); // hop 2: B -> A
    guard.record('A', 'B'); // hop 3: A -> B
    expect(guard.check('B', 'A')).toMatch(/hop limit reached/);
    expect(guard.check('A', 'B')).toMatch(/hop limit reached/);
    // Unrelated pair A <-> C is unaffected.
    expect(guard.check('A', 'C')).toBeUndefined();

    // Human speaks in B -> resets A <-> B counter.
    guard.resetFor('B');
    expect(guard.check('B', 'A')).toBeUndefined();
  });

  it('allows 20 consecutive default hops between A and B, rejects the 21st with 20, resets on human input, and keeps 5/min rate limit', () => {
    let now = 10_000;
    const guard = new CrossSessionGuard({ now: () => now });

    // Default per-minute rate limit remains 5 per source conversation.
    for (let i = 0; i < 5; i++) {
      expect(guard.check('rate-src', `dst-${i}`)).toBeUndefined();
      guard.record('rate-src', `dst-${i}`);
    }
    const rateRefusal = guard.refusal('rate-src', 'dst-5');
    expect(rateRefusal?.message).toMatch(/already sent 5 cross-session messages in the last 60s/);
    expect(rateRefusal?.vars).toEqual({ count: 5, seconds: 60 });

    // Default hop limit allows 20 consecutive alternating messages across A <-> B.
    for (let i = 0; i < 20; i++) {
      const [from, to] = i % 2 === 0 ? ['A', 'B'] : ['B', 'A'];
      if (i > 0 && i % 10 === 0) now += 60_001;
      expect(guard.check(from, to)).toBeUndefined();
      guard.record(from, to);
    }

    // 21st consecutive message is refused with count 20 (advance clock so rate limit does not mask hop limit).
    now += 60_001;
    const hopRefusal = guard.refusal('A', 'B');
    expect(hopRefusal?.message).toMatch(/hop limit reached \(20 consecutive messages/);
    expect(hopRefusal?.note).toBe('relay_failed_hops');
    expect(hopRefusal?.vars).toEqual({ count: 20 });
    expect(guard.check('B', 'A')).toMatch(/hop limit reached \(20 consecutive messages/);

    // Human speaks in A -> resets A <-> B counter.
    guard.resetFor('A');
    expect(guard.check('A', 'B')).toBeUndefined();
    expect(guard.check('B', 'A')).toBeUndefined();
  });

  it('tracks first-tier confirmations and clears on forgetConfirmations or tier change', () => {
    const guard = new CrossSessionGuard();
    expect(guard.isConfirmedOnce('A', 'first')).toBe(false);
    guard.markConfirmedOnce('A', 'first');
    expect(guard.isConfirmedOnce('A', 'first')).toBe(true);
    expect(guard.isConfirmedOnce('B', 'first')).toBe(false);

    guard.forgetConfirmations();
    expect(guard.isConfirmedOnce('A', 'first')).toBe(false);

    guard.markConfirmedOnce('A', 'first');
    expect(guard.isConfirmedOnce('A', true)).toBe(false);
    expect(guard.isConfirmedOnce('A', 'first')).toBe(false);
  });
});

interface RigOptions {
  confirm?: boolean | 'first';
  locale?: 'en' | 'zh-CN';
  sourcePlatformType?: 'webui' | 'telegram';
  sourceButtons?: boolean;
  sourceAgent?: string;
  targetAgent?: string;
  targetPrivate?: boolean;
  sourcePrivate?: boolean;
  handToResult?: 'started' | 'queued';
  askOutcome?: { kind: 'option'; labels: string[] } | { kind: 'timeout' } | null;
  withHistory?: boolean;
  /** Whether the person is in the turn that sends. */
  asked?: boolean;
}

function createRig(opts: RigOptions = {}) {
  const dir = mkTmpDir();
  const sourceKey = 'web#main#aaaaaaaa';
  const targetKey = 'web#main#bbbbbbbb';
  const sourceAgent = opts.sourceAgent ?? 'cc';
  const targetAgent = opts.targetAgent ?? 'codex';

  const config = {
    locale: opts.locale ?? 'en',
    platforms: {
      web: { type: opts.sourcePlatformType ?? 'webui' },
      tg: { type: 'telegram' },
    },
    agents: [
      { id: sourceAgent, harness: 'claude', ...(opts.sourcePrivate ? { private: true } : {}) },
      { id: targetAgent, harness: 'codex', ...(opts.targetPrivate ? { private: true } : {}) },
    ],
    routing: { default: sourceAgent, pipeline: [] },
    delegation: { confirm: opts.confirm ?? false },
  } as unknown as Config;

  const sentMessages: Array<{ address: ConversationAddress; text: string }> = [];
  const makeAdapter = (platform: string, platformType: string, buttons: boolean): PlatformAdapter =>
    ({
      platform,
      platformType,
      capabilities: { buttons, reply: true, editMessage: true, thread: true, editButtons: true },
      sendMessage: vi.fn(async (address: ConversationAddress, text: string) => {
        sentMessages.push({ address, text });
        return { address, messageId: `msg-${sentMessages.length}` };
      }),
    }) as unknown as PlatformAdapter;

  const webAdapter = makeAdapter('web', opts.sourcePlatformType ?? 'webui', opts.sourceButtons ?? true);
  const tgAdapter = makeAdapter('tg', 'telegram', opts.sourceButtons ?? true);
  const platforms = new Map<string, PlatformAdapter>([
    ['web', webAdapter],
    ['tg', tgAdapter],
  ]);

  const titles = new Map<string, string>([
    [sourceKey, 'Source Topic'],
    [targetKey, 'Target Topic'],
  ]);
  const agentsMap = new Map<string, string>([
    [sourceKey, sourceAgent],
    [targetKey, targetAgent],
  ]);
  const lanes = new Map<string, { platformId: string; address: ConversationAddress }>([
    [sourceKey, { platformId: 'web', address: { channel: 'main', thread: 'aaaaaaaa' } }],
    [targetKey, { platformId: 'web', address: { channel: 'main', thread: 'bbbbbbbb' } }],
  ]);

  const handToCalls: Array<{
    key: ConversationId;
    platformId: string;
    address: ConversationAddress;
    text: string;
    header: string;
    opts: { queue?: boolean; promptText?: string; onPosted?: (id: string) => void };
  }> = [];

  const registry = {
    boundAgentOf: (key: ConversationId) => agentsMap.get(key),
    conversationTitle: (key: ConversationId) => titles.get(key),
    laneFor: (key: ConversationId) => lanes.get(key),
    askedByPerson: (key: ConversationId) => key === sourceKey && opts.asked === true,
    conversationAt: (platformId: string, address: ConversationAddress) => {
      const key = `${platformId}#${address.channel}#${address.thread ?? ''}`;
      return { key, agent: agentsMap.get(key) };
    },
    handTo: vi.fn(
      async (
        key: ConversationId,
        platformId: string,
        address: ConversationAddress,
        text: string,
        header: string,
        handOpts: { queue?: boolean; promptText?: string; onPosted?: (id: string) => void } = {}
      ) => {
        handToCalls.push({ key, platformId, address, text, header, opts: handOpts });
        handOpts.onPosted?.('posted-42');
        return opts.handToResult ?? 'started';
      }
    ),
  } as unknown as ConversationRegistry;

  const store = {
    entries: () =>
      [...lanes.entries()].map(([k, l]) => [
        k,
        {
          agent: agentsMap.get(k) ?? sourceAgent,
          agentSessions: {},
          lane: { platform: l.platformId, channel: l.address.channel, ...(l.address.thread ? { thread: l.address.thread } : {}) },
        },
      ]),
  } as unknown as ConversationStore;

  let history: HistoryStore | undefined;
  let targetSessionId: number | undefined;
  if (opts.withHistory) {
    history = new HistoryStore(path.join(dir, 'history.db'));
    const at = Date.now();
    const sid = history.session({
      key: targetKey,
      platform: 'web',
      title: 'Target Topic',
      agent: targetAgent,
      host: '',
      cwd: '/tmp',
      kind: 'normal',
      at,
    });
    if (sid !== undefined) history.message(sid, { ts: at, role: 'user', kind: 'normal', text: 'hello target' });
    targetSessionId = sid;
  }

  const externalTopics = new ExternalTopics(path.join(dir, 'external-topics.json'));
  const crossSessionGuard = new CrossSessionGuard();
  const askCalls: Array<{ prompt: string; labels: string[]; opts: unknown }> = [];
  const askButtons: CrossSessionDeps['askButtons'] = vi.fn(async (_p, _a, prompt, labels, _t, _c, askOpts) => {
    askCalls.push({ prompt, labels, opts: askOpts });
    return opts.askOutcome ?? { kind: 'option' as const, labels: [labels[0]!] };
  });

  const ctx: CrossSessionDeps = {
    config,
    platforms,
    registry,
    store,
    history,
    externalTopics,
    crossSessionGuard,
    askButtons,
  };

  const source: CrossSessionSource = {
    conversationId: sourceKey,
    platformId: 'web',
    adapter: webAdapter,
    address: { channel: 'main', thread: 'aaaaaaaa' },
    external: false,
  };

  return {
    ctx,
    source,
    sourceKey,
    targetKey,
    targetSessionId,
    handToCalls,
    sentMessages,
    askCalls,
    externalTopics,
    crossSessionGuard,
    history,
  };
}

describe('deliverCrossSession', () => {
  it('writes to none of an iteration’s agents, and from one follows delegation.confirm (security invariant 6)', async () => {
    const send = { kind: 'sessions-send', session: 'web:main/bbbbbbbb', text: 'pass it' } as const;
    for (const confirm of [false, 'first', true] as const) {
      const to = createRig({ confirm });
      const iterates = { roleOf: (key: string) => (key === to.targetKey ? { id: 'abc123', role: 'reviewer' as const } : undefined), notHeard: () => 'no other agent may write here' };
      await expect(deliverCrossSession({ ...to.ctx, iterates }, send, to.source)).rejects.toThrow('belongs to an iteration, and no other agent may write here');
      expect(to.askCalls).toEqual([]);
      expect(to.handToCalls).toEqual([]);
    }
    const from = createRig({ confirm: 'first' });
    const iterates = { roleOf: (key: string) => (key === from.sourceKey ? { id: 'abc123', role: 'main' as const } : undefined), notHeard: () => undefined };
    from.crossSessionGuard.markConfirmedOnce(from.sourceKey, 'first');
    await deliverCrossSession({ ...from.ctx, iterates }, send, from.source);
    await deliverCrossSession({ ...from.ctx, iterates }, send, from.source);
    expect(from.askCalls).toHaveLength(2);
    from.ctx.config.delegation.confirm = true;
    const no = { ...from.ctx, iterates, askButtons: async () => ({ kind: 'timeout' as const }) };
    await expect(deliverCrossSession(no, send, from.source)).rejects.toThrow('timed out');
    expect(from.handToCalls).toHaveLength(2);

    // With confirmation off, sending from an iteration's agent goes through at once and records it.
    const off = createRig({ confirm: false });
    const offIter = { roleOf: (key: string) => (key === off.sourceKey ? { id: 'abc123', role: 'main' as const } : undefined), notHeard: () => undefined };
    await expect(deliverCrossSession({ ...off.ctx, iterates: offIter }, send, off.source)).resolves.toMatchObject({ status: 'started' });
    expect(off.askCalls).toEqual([]);
    expect(off.handToCalls).toHaveLength(1);
    expect(off.sentMessages.some((m) => m.address.thread === 'aaaaaaaa' && m.text.includes('Target Topic'))).toBe(true);
  });

  it('writes to an iteration’s main agent: follows delegation.confirm for own agents, and always asks for outside callers (security invariant 6)', async () => {
    const send = { kind: 'sessions-send', session: 'web:main/bbbbbbbb', text: 'add it, and first' } as const;
    const main = (rig: ReturnType<typeof createRig>, notHeard: () => string | undefined = () => undefined): CrossSessionDeps => ({
      ...rig.ctx,
      iterates: { roleOf: (key: string) => (key === rig.targetKey ? { id: 'abc123', role: 'main' as const } : undefined), notHeard },
    });
    const theirs = createRig({ confirm: false, asked: true });
    await expect(deliverCrossSession(main(theirs), send, theirs.source)).resolves.toMatchObject({ status: 'started' });
    expect(theirs.askCalls).toEqual([]);
    expect(theirs.handToCalls[0]!.opts.promptText).toMatch(/^↳ Message from Source Topic \(web:main\/aaaaaaaa · cc\)\n\nadd it, and first$/);

    // A scheduled run's or a sub-agent's: when confirmation is on (true or 'first'), asks every time.
    for (const confirm of [true, 'first'] as const) {
      const other = createRig({ confirm });
      other.crossSessionGuard.markConfirmedOnce(other.sourceKey, 'first');
      await deliverCrossSession(main(other), send, other.source);
      await deliverCrossSession(main(other), send, other.source);
      expect(other.askCalls, String(confirm)).toHaveLength(2);
    }
    const no = createRig({ confirm: true, askOutcome: { kind: 'option', labels: ['Cancel'] } });
    await expect(deliverCrossSession(main(no), send, no.source)).rejects.toThrow('cancelled');
    expect(no.handToCalls).toEqual([]);

    // With confirmation off, a scheduled run or sub-agent delivers directly without a card,
    // still carrying its source label (not the person's own words) and posting a send record.
    const scheduledOff = createRig({ confirm: false, asked: false });
    await expect(deliverCrossSession(main(scheduledOff), send, scheduledOff.source)).resolves.toMatchObject({ status: 'started' });
    expect(scheduledOff.askCalls).toEqual([]);
    expect(scheduledOff.handToCalls).toHaveLength(1);
    expect(scheduledOff.handToCalls[0]!.header).toBe('**↳ Message from [Source Topic](?t=aaaaaaaa) (cc)**');
    expect(scheduledOff.handToCalls[0]!.opts.promptText).toBe('↳ Message from Source Topic (web:main/aaaaaaaa · cc)\n\nadd it, and first');
    expect(scheduledOff.sentMessages.some((m) => m.address.thread === 'aaaaaaaa' && m.text.includes('Target Topic'))).toBe(true);

    // What the person set for every such message holds here too.
    const strict = createRig({ confirm: true, asked: true });
    await deliverCrossSession(main(strict), send, strict.source);
    expect(strict.askCalls).toHaveLength(1);

    const outside = createRig({ confirm: false, asked: true });
    await deliverCrossSession(main(outside), send, { ...outside.source, external: true });
    expect([outside.askCalls.length, outside.handToCalls.length]).toEqual([1, 1]);
    // One that names no topic has nowhere to be asked in.
    const nowhere = { ...outside.source, conversationId: undefined, address: { channel: '' }, external: true };
    await expect(deliverCrossSession(main(outside), send, nowhere)).rejects.toThrow('cannot display confirmation buttons');
    expect(outside.handToCalls).toHaveLength(1);

    // Over by the time they tapped.
    const late = createRig({ confirm: true });
    let asked = 0;
    await expect(deliverCrossSession(main(late, () => (asked++ ? 'that is over' : undefined)), send, late.source)).rejects.toThrow('that is over');
    expect([late.askCalls.length, late.handToCalls]).toEqual([1, []]);
  });

  it('writes to no topic an iteration’s jobs are or were picked in, whatever came of that, after a restart too (security invariant 6)', async () => {
    const send = { kind: 'sessions-send', session: 'web:main/bbbbbbbb', text: 'pick this one' } as const;
    const job: IterateEvent = { type: 'handIn', hand: { kind: 'next', what: 'w', evidence: 'e', done: 'd', verify: 'v' } };
    const over: IterateEvent = { type: 'ended', role: 'pick', end: { kind: 'done' } };
    const off: IterateEvent = { type: 'cleared', topics: [{ channel: 'main', thread: 'bbbbbbbb' }] };
    const stages: Record<string, IterateEvent[]> = {
      'while they are picked': [],
      'once that is over': [job, over],
      'with one of them on the list': [job, over, off],
      'with that one over too': [job, { type: 'begin', n: 1 }, { type: 'skip' }, over, off],
      'with several': [job, job, over, off],
      'with none': [{ type: 'handIn', hand: { kind: 'none', looked: 'x' } }, over, off],
      'with only a question': [{ type: 'handIn', hand: { kind: 'ask', question: 'q?', options: [] } }, over, off],
      'with the iteration ended in the middle of it': [{ type: 'end' }, off],
    };
    for (const [when, events] of Object.entries(stages)) {
      const to = createRig({ confirm: false });
      const dir = mkTmpDir();
      let it = newIteration({ id: 'abc123', name: 'app', project: { host: 'local', dir: '/p', branch: 'main' }, home: '/h', platform: 'web', direction: 'x' }, 1);
      const first = new IterateStore(dir);
      for (const ev of [{ type: 'opened', topics: { main: { channel: 'main', thread: 't1' } } }, { type: 'start' }, { type: 'opened', topics: { pick: { channel: 'main', thread: 'bbbbbbbb' } }, n: 1 }, { type: 'sent', gen: 2 }, ...events] as IterateEvent[]) {
        const r = reduce(it, ev, 1);
        first.save((it = r.it), r.records);
      }
      // As the next process has it: from the files alone.
      const registry = { conversationAt: (_p: string, a: ConversationAddress) => ({ key: a.thread === 'bbbbbbbb' ? to.targetKey : (a.thread as ConversationId) }) } as never;
      const topics = new IterateTopics({ config: to.ctx.config, platforms: new Map(), registry, store: new IterateStore(dir), dispatch: () => undefined });
      expect(topics.of(to.targetKey), when).toMatchObject({ id: 'abc123', role: 'pick' });
      await expect(deliverCrossSession({ ...to.ctx, iterates: { roleOf: (key) => topics.of(key), notHeard: () => 'not here' } }, send, to.source), when).rejects.toThrow('belongs to an iteration');
      expect(to.handToCalls, when).toEqual([]);
    }
  });

  it('delivers to full topic id, 8-char short id, and #sessionId with clean source labels and queue: true', async () => {
    const r = createRig({ confirm: false, withHistory: true, handToResult: 'queued' });
    const res1 = await deliverCrossSession(r.ctx, { kind: 'sessions-send', session: 'web:main/bbbbbbbb', text: 'Hello B' }, r.source);
    expect(res1).toEqual({ target: 'web:main/bbbbbbbb', status: 'queued', messageId: 'posted-42' });

    expect(r.handToCalls).toHaveLength(1);
    const call = r.handToCalls[0]!;
    expect(call.key).toBe(r.targetKey);
    expect(call.text).toBe('Hello B');
    expect(call.header).toBe('**↳ Message from [Source Topic](?t=aaaaaaaa) (cc)**');
    expect(call.opts.queue).toBe(true);
    expect(call.opts.promptText).toBe('↳ Message from Source Topic (web:main/aaaaaaaa · cc)\n\nHello B');
    // Concise record posted in source conversation when confirm === false.
    expect(r.sentMessages.some((m) => m.address.thread === 'aaaaaaaa' && m.text.includes('Target Topic'))).toBe(true);

    // 8-char short topic id works.
    const res2 = await deliverCrossSession(r.ctx, { kind: 'sessions-send', session: 'bbbbbbbb', text: 'Via short id' }, r.source);
    expect(res2.target).toBe('web:main/bbbbbbbb');

    // #sessionId works via HistoryStore.
    const res3 = await deliverCrossSession(
      r.ctx,
      { kind: 'sessions-send', session: `#${r.targetSessionId!}`, text: 'Via numeric id' },
      r.source
    );
    expect(res3.target).toBe('web:main/bbbbbbbb');
    r.history?.close();
  });

  it('degrades the chat header to plain text on non-webui platforms', async () => {
    const r = createRig({ confirm: false, sourcePlatformType: 'telegram' });
    await deliverCrossSession(r.ctx, { kind: 'sessions-send', session: 'web:main/bbbbbbbb', text: 'From TG' }, r.source);
    expect(r.handToCalls[0]!.header).toBe('**↳ Message from Source Topic (cc)**');
  });

  it('refuses self-delivery, external coordination topics, and private agents in either direction', async () => {
    const r = createRig({ confirm: false });
    await expect(
      deliverCrossSession(r.ctx, { kind: 'sessions-send', session: 'web:main/aaaaaaaa', text: 'self' }, r.source)
    ).rejects.toThrow(/current conversation itself/);

    r.externalTopics.add({
      caller: 'ext',
      platform: 'web',
      address: { channel: 'main', thread: 'cccccccc' },
      title: '[ext] coord',
      openedAt: new Date().toISOString(),
    });
    await expect(
      deliverCrossSession(r.ctx, { kind: 'sessions-send', session: 'web:main/cccccccc', text: 'hi' }, r.source)
    ).rejects.toThrow(/coordination topic an external caller opened/);

    const privTarget = createRig({ confirm: false, targetPrivate: true });
    await expect(
      deliverCrossSession(privTarget.ctx, { kind: 'sessions-send', session: 'web:main/bbbbbbbb', text: 'hi' }, privTarget.source)
    ).rejects.toThrow(/private agent/);

    const privSource = createRig({ confirm: false, sourcePrivate: true });
    await expect(
      deliverCrossSession(privSource.ctx, { kind: 'sessions-send', session: 'web:main/bbbbbbbb', text: 'hi' }, privSource.source)
    ).rejects.toThrow(/private agent cannot send/);
  });

  it('passes slash-command-like payloads straight to handTo without executing them as user commands', async () => {
    const r = createRig({ confirm: false });
    await deliverCrossSession(r.ctx, { kind: 'sessions-send', session: 'web:main/bbbbbbbb', text: '/kill' }, r.source);
    expect(r.handToCalls).toHaveLength(1);
    expect(r.handToCalls[0]!.opts.promptText).toContain('/kill');
    expect(r.handToCalls[0]!.opts.queue).toBe(true);
  });

  it('gates delivery on button-only confirmation under delegation.confirm true, first, and external calls', async () => {
    // confirm: true — Cancel aborts without calling handTo or burning rate limit.
    const cancelled = createRig({ confirm: true, askOutcome: { kind: 'option', labels: ['Cancel'] } });
    await expect(
      deliverCrossSession(cancelled.ctx, { kind: 'sessions-send', session: 'web:main/bbbbbbbb', text: 'hello' }, cancelled.source)
    ).rejects.toThrow(/cancelled by the user/);
    expect(cancelled.handToCalls).toHaveLength(0);
    expect(cancelled.askCalls[0]!.opts).toMatchObject({ acceptsText: false });

    // confirm: true — Timeout aborts clearly.
    const timedOut = createRig({ confirm: true, askOutcome: { kind: 'timeout' } });
    await expect(
      deliverCrossSession(timedOut.ctx, { kind: 'sessions-send', session: 'web:main/bbbbbbbb', text: 'hello' }, timedOut.source)
    ).rejects.toThrow(/timed out/);
    expect(timedOut.handToCalls).toHaveLength(0);

    // confirm: 'first' — asks once per source conversation, then sends directly.
    const first = createRig({ confirm: 'first', locale: 'zh-CN' });
    await deliverCrossSession(first.ctx, { kind: 'sessions-send', session: 'web:main/bbbbbbbb', text: '1st' }, first.source);
    await deliverCrossSession(first.ctx, { kind: 'sessions-send', session: 'web:main/bbbbbbbb', text: '2nd' }, first.source);
    expect(first.askCalls).toHaveLength(1);
    expect(first.askCalls[0]!.labels).toEqual(['发送', '取消']);
    expect(first.handToCalls).toHaveLength(2);

    // external: true — always requires confirmation even when delegation.confirm === false.
    const ext = createRig({ confirm: false });
    await deliverCrossSession(
      ext.ctx,
      { kind: 'sessions-send', session: 'web:main/bbbbbbbb', text: 'from external' },
      { ...ext.source, external: true }
    );
    expect(ext.askCalls).toHaveLength(1);

    // external without buttons fails closed.
    const noButtons = createRig({ confirm: true, sourceButtons: false });
    await expect(
      deliverCrossSession(noButtons.ctx, { kind: 'sessions-send', session: 'web:main/bbbbbbbb', text: 'hello' }, noButtons.source)
    ).rejects.toThrow(/cannot display confirmation buttons/);
  });

  describe('the card it is confirmed on', () => {
    const TEXT = '# Heads up\n<b>it is done</b>';
    /** Sends with a card that is tapped; `meanwhile` is what happens before the tap. Returns every state the card was then redrawn to. */
    async function tapped(opts: RigOptions, meanwhile: (r: ReturnType<typeof createRig>) => void = () => {}) {
      const r = createRig({ confirm: true, ...opts });
      const drawn: Array<Partial<AskCard>> = [];
      const ask = r.ctx.askButtons;
      r.ctx.askButtons = async (...args) => {
        const outcome = await ask(...args);
        meanwhile(r);
        return outcome?.kind === 'option' ? { ...outcome, redraw: (change) => drawn.push(change) } : outcome;
      };
      const sent = await deliverCrossSession(r.ctx, { kind: 'sessions-send', session: 'web:main/bbbbbbbb', text: TEXT }, r.source).catch((e: Error) => e);
      return { r, drawn, sent, card: (r.askCalls[0]?.opts as { card?: AskCard }).card };
    }

    it('is data: where it goes, the message as it is, how long it waits; and it says sent only once it was', async () => {
      let before: number | undefined;
      const { r, drawn, card } = await tapped({}, (rig) => (before = rig.handToCalls.length));
      expect(card).toEqual({
        variant: 'relay',
        prompt: TEXT,
        target: { title: 'Target Topic', agent: 'codex', topic: 'bbbbbbbb' },
        options: [{ label: 'Send', allows: true }, { label: 'Cancel', allows: false }],
        multi: false,
        acceptsText: false,
        timeoutMin: 60,
        state: 'open',
      });
      expect([before, r.handToCalls.length]).toEqual([0, 1]);
      expect(drawn).toEqual([{ state: 'sent' }]);
      expect(r.sentMessages).toEqual([]);
    });

    it('says why it did not go after the tap, in the language of the gateway, and the agent gets its own words', async () => {
      const failing = (error: Error) => (r: ReturnType<typeof createRig>) => void vi.mocked(r.ctx.registry.handTo).mockRejectedValueOnce(error);
      const cases: Array<[(r: ReturnType<typeof createRig>) => void, RegExp, RegExp]> = [
        [(r) => [1, 2, 3, 4, 5].forEach((n) => r.crossSessionGuard.record(r.sourceKey, `other-${n}`)), /60 秒内已经给别的话题发过 5 条/, /^rate limit reached/],
        [(r) => Array.from({ length: 20 }).forEach(() => r.crossSessionGuard.record(r.targetKey, r.sourceKey)), /连着互发了 20 条/, /hop limit reached \(20 consecutive/],
        [failing(new GatewayRestarting('the gateway is restarting')), /网关正在重启/, /^the gateway is restarting$/],
        [failing(new Error('HTTP 502')), /^HTTP 502$/, /^HTTP 502$/],
      ];
      for (const [meanwhile, onCard, toAgent] of cases) {
        const { drawn, sent } = await tapped({ locale: 'zh-CN' }, meanwhile);
        expect(drawn).toEqual([{ state: 'failed', reason: expect.stringMatching(onCard) }]);
        expect((sent as Error).message).toMatch(toAgent);
      }
    });

    it('takes the name the person sees where the gateway has none, and says so of a topic that is gone', async () => {
      const r = createRig({ confirm: true });
      Object.assign(r.ctx.registry, { conversationTitle: () => undefined });
      Object.assign(r.ctx.platforms.get('web')!, { topics: { titleOf: () => 'Named here', hasThread: () => false } });
      vi.mocked(r.ctx.registry.handTo).mockRejectedValueOnce(new Error('[webui] no such topic'));
      const drawn: Array<Partial<AskCard>> = [];
      const ask = r.ctx.askButtons;
      r.ctx.askButtons = async (...args) => ({ ...((await ask(...args)) as { kind: 'option'; labels: string[] }), redraw: (change) => drawn.push(change) });
      await expect(deliverCrossSession(r.ctx, { kind: 'sessions-send', session: 'web:main/bbbbbbbb', text: 'x' }, r.source)).rejects.toThrow('no such topic');
      expect((r.askCalls[0]!.opts as { card: AskCard }).card.target?.title).toBe('Named here');
      // The words other platforms are sent stay as they were.
      expect(r.askCalls[0]!.prompt).toContain('Target: web:main/bbbbbbbb (`web:main/bbbbbbbb` · codex)');
      expect(drawn).toEqual([{ state: 'failed', reason: 'That topic is gone' }]);
    });

    it('links no topic of another platform, and leaves a chat platform its words and buttons alone', async () => {
      const far = createRig({ confirm: true });
      await deliverCrossSession(far.ctx, { kind: 'sessions-send', session: 'web:main/bbbbbbbb', text: 'x' }, { ...far.source, platformId: 'web2' });
      expect((far.askCalls[0]!.opts as { card: AskCard }).card.target).toEqual({ title: 'Target Topic', agent: 'codex' });

      const { r, card, drawn } = await tapped({ sourcePlatformType: 'telegram' });
      expect(card).toBeUndefined();
      expect(r.askCalls).toEqual([
        { prompt: `**Message to another topic**\nTarget: Target Topic (\`web:main/bbbbbbbb\` · codex)\n\n${TEXT}`, labels: ['Send', 'Cancel'], opts: { acceptsText: false } },
      ]);
      expect(drawn).toEqual([{ state: 'sent' }]);
    });

    // The topic's row and its notification take the heading of the text (WebRoom), the card takes the page's own words.
    it.each([
      ['en', en],
      ['zh-CN', zhCN],
    ] as const)('goes by one name in %s: the heading of its text is the title of its card', async (locale, page) => {
      const { r } = await tapped({ locale });
      expect(r.askCalls[0]!.prompt.split('\n')[0]).toBe(`**${page['msg.askRelay']}**`);
    });
  });
});
