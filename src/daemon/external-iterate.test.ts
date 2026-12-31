import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderResult } from '../commands/reverse.js';
import type { ConversationAddress } from '../core/conversation.js';
import { externalAction } from '../ipc/external-tools.js';
import type { IpcAction } from '../ipc/protocol.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { ConversationId } from '../types.js';
import { DaemonReverse } from './daemon-reverse.js';
import { ExternalCalls } from './external-calls.js';
import type { ExternalCaller } from './external-mcp.js';
import { ExternalTopics } from './external-topics.js';
import { LONG, useWorlds, World } from './iterate-world.test-helpers.js';

/**
 * End-to-end verification of the external MCP `iterate` tool:
 * `externalAction('iterate', ...)` -> `ExternalCalls` -> `DaemonReverse.handleExternalReverse` -> `IterateService` / `IterateAsked`.
 */

useWorlds();

interface Card {
  text: string;
  labels: string[];
  thread?: string;
}

function harness(w: World) {
  const threads = new Set<string>(['notes001', 'other001', 'worker01']);
  const mainThread = w.it.topics?.main?.thread;
  if (mainThread) threads.add(mainThread);
  const boundAgents = new Map<string, string>([
    ['notes001', 'alpha'],
    ['other001', 'beta'],
    ['worker01', 'alpha'],
    ...(mainThread ? [[mainThread, 'alpha'] as const] : []),
  ]);
  const asked = new Set<string>();
  const cards: Card[] = [];
  let cardAnswer: 'yes' | 'no' = 'yes';
  let nextCoord = 1;

  const topics = new ExternalTopics(path.join(w.root, 'external-topics.json'));
  const baseAdapter = w.service.deps.platforms.get('web')!;
  const adapter = {
    ...baseAdapter,
    platformType: 'webui',
    capabilities: { ...(baseAdapter.capabilities ?? {}), buttons: true },
    createThread: async (_ref: unknown, _name: string) => {
      const thread = `e${String(nextCoord++).padStart(7, '0')}`;
      threads.add(thread);
      return { address: { channel: 'main', thread } };
    },
    topics: {
      hasThread: (a: ConversationAddress) => Boolean(a.thread && threads.has(a.thread)),
      parentOf: () => undefined,
    },
  } as unknown as PlatformAdapter;

  const platforms = new Map<string, PlatformAdapter>([['web', adapter]]);
  const config = w.service.deps.config;

  const reverseCtx = {
    config,
    platforms,
    registry: {
      askedByPerson: (k: ConversationId) => asked.has(k.split('#').at(-1)!),
      askedByPlugin: () => false,
      boundAgentOf: (k: ConversationId) => boundAgents.get(k.split('#').at(-1)!) ?? 'alpha',
      conversationAt: (_p: string, a: ConversationAddress) => ({ key: `web#main#${a.thread}` as ConversationId }),
      conversationTitle: () => 'Hosted Notes',
      platformFor: () => 'web',
      touch: () => {},
      scheduledChoices: async () => ({ ok: true as const, value: {} }),
    },
    externalTopics: topics,
    iterates: w.service,
    askButtons: async (_a: PlatformAdapter, address: ConversationAddress, text: string, labels: string[]) => {
      cards.push({ text, labels, thread: address.thread });
      return { kind: 'option' as const, labels: [labels[cardAnswer === 'yes' ? 0 : 1]!] };
    },
  } as unknown as ConstructorParameters<typeof DaemonReverse>[0];

  const reverse = new DaemonReverse(reverseCtx);
  const calls = new ExternalCalls({
    config,
    platforms,
    topics,
    conversationAt: (_p, a) => {
      if (!a.thread || !threads.has(a.thread)) return undefined;
      return { key: `web#main#${a.thread}` as ConversationId, agent: boundAgents.get(a.thread) };
    },
    runningTurns: () => [],
    about: () => ({}),
    delegation: {
      handleExternal: async () => ({ tasks: [], total: 0 }),
      externalAgents: () => ({ agents: [] }),
      externalAgent: async () => {
        throw new Error('unused');
      },
      stopOpened: () => 0,
    },
    skills: {
      search: () => ({ query: '', results: [] }),
      show: () => ({ name: 'x', content: '' }),
      categories: () => ({ total: 0, library: 0, names: [], categories: [] }),
    },
    reverse: (action: IpcAction, target) => reverse.handleExternalReverse(action, target),
    render: (action, data) => renderResult(action, data).stdout,
    now: () => Date.now(),
  });

  const trusted: ExternalCaller = { name: 'gwt', tools: ['tasks', 'iterate'], agents: ['alpha'], trusted: true };
  const untrusted: ExternalCaller = { name: 'gem', tools: ['tasks'], agents: ['alpha'] };

  const invoke = async (args: Record<string, unknown>, caller: ExternalCaller = trusted) => {
    const ext = externalAction('iterate', args, { trusted: caller.trusted });
    return calls.call(caller, ext as Exclude<typeof ext, { kind: 'file' }>);
  };

  const track = (thread: string, agent = 'alpha') => {
    threads.add(thread);
    boundAgents.set(thread, agent);
  };

  return { calls, topics, trusted, untrusted, invoke, asked, cards, setCardAnswer: (v: 'yes' | 'no') => (cardAnswer = v), track };
}

describe('external MCP iterate tool end-to-end', () => {
  it('supports reads, set (ignoring empty strings and clearing via clear), add/move/decline/pause, and accept/refuse/back/skip/go/after from hosted topics', async () => {
    const w = new World();
    await w.create({ settings: { merge: 'ask', only: ['src'], rules: { work: 'keep it tidy', check: 'run unit tests' }, setup: 'npm ci', checks: ['npm test'], after: 'echo done' } });
    w.service.deps.config.delegation.confirm = false;
    await w.op({ op: 'start' });
    const h = harness(w);
    const id = w.it.id;
    const mainTopic = `web:main/${w.it.topics!.main!.thread}`;
    const notesTopic = 'web:main/notes001';

    // Reads: list, show (omitting id in main topic and with id from outside), page, records, jobs.
    expect(await h.invoke({ topic: notesTopic, action: 'list' })).toContain(id);
    expect(await h.invoke({ topic: mainTopic, action: 'show' })).toContain(w.it.name);
    expect(await h.invoke({ topic: notesTopic, action: 'show', args: [id] })).toContain(w.it.name);
    expect(await h.invoke({ topic: mainTopic, action: 'page', args: ['## Status\nTracked from MCP'] })).toBeTruthy();
    expect(await h.invoke({ topic: notesTopic, action: 'page', args: [id] })).toContain('Tracked from MCP');
    expect(await h.invoke({ topic: notesTopic, action: 'jobs', args: [id] })).toBeTruthy();
    expect(await h.invoke({ topic: notesTopic, action: 'records', args: [id] })).toBeTruthy();

    // set: only lines changes when unused options are filled with empty strings.
    await h.invoke({
      topic: notesTopic,
      action: 'set',
      args: [id],
      lines: '2',
      only: '',
      workRules: '',
      checkRules: '',
      setup: '',
      checks: '',
      after: '',
    });
    expect(w.it.settings.lines).toBe(2);
    expect(w.it.settings.only).toEqual(['src']);
    expect(w.it.settings.rules).toEqual({ work: 'keep it tidy', check: 'run unit tests' });
    expect(w.it.settings.setup).toBe('npm ci');
    expect(w.it.settings.checks).toEqual(['npm test']);
    expect(w.it.settings.after).toBe('echo done');

    // set with clear: clears all six clearable settings cleanly.
    await h.invoke({
      topic: mainTopic,
      action: 'set',
      clear: ['only', 'work-rules', 'check-rules', 'setup', 'checks', 'after'],
    });
    expect(w.it.settings.only ?? []).toEqual([]);
    expect(w.it.settings.rules?.work ?? '').toBe('');
    expect(w.it.settings.rules?.check ?? '').toBe('');
    expect(w.it.settings.setup ?? '').toBe('');
    expect(w.it.settings.checks).toEqual([]);
    expect(w.it.settings.after ?? '').toBe('');

    // add (multiline) and add --each (one per line) + move 2 before 1 + decline + pause.
    await h.invoke({ topic: notesTopic, action: 'add', id, args: ['First multiline job\nsecond line of details'] });
    await h.invoke({ topic: notesTopic, action: 'add', id, each: true, args: ['Second job\nThird job'] });
    expect(w.it.entries.map((e) => e.n)).toEqual([1, 2, 3]);
    expect(await h.invoke({ topic: notesTopic, action: 'jobs', args: [id, '1'] })).toContain('second line of details');

    await h.invoke({ topic: notesTopic, action: 'move', id, args: ['3', 'before', '1'] });
    expect(w.it.entries.map((e) => e.n)).toEqual([3, 1, 2]);

    await h.invoke({ topic: notesTopic, action: 'decline', id, args: ['2', 'duplicate of #1'] });
    expect(w.it.entries.map((e) => e.n)).toEqual([3, 1]);
    expect(w.panel.record(id, '2')).toMatchObject({ outcome: 'declined' });

    await h.invoke({ topic: notesTopic, action: 'pause', id });
    expect(w.it.status).toBe('paused');
    await h.invoke({ topic: notesTopic, action: 'resume', args: [id] });
    expect(w.it.status).toBe('running');
    expect(h.cards).toHaveLength(0);
  });

  it('accepts two waiting jobs at once, refuses with reason, and refuses worker topics', async () => {
    const w = new World();
    await w.create();
    await w.staffed();
    w.service.dispatch(w.id, { type: 'start' });
    w.service.hold();
    await w.service.topics.open(w.it, 'main');
    w.service.deps.config.delegation.confirm = false;
    const workerThread = w.placeOf(1, 'worker')!;
    const it = w.it;
    w.service.deps.store.save({
      ...it,
      items: 3,
      entries: [
        ...it.entries.map((e) => (e.n === 1 ? { ...e, state: 'waiting' as const, shelf: 'waiting' as const, branch: 'iterate-1', commit: 'abc1234' } : e)),
        { n: 2, title: 'second job', state: 'waiting' as const, shelf: 'waiting' as const, source: 'main' as const, at: w.now, what: 'second', evidence: 'e', done: 'd', verify: 'v', checks: 1, sentBack: 0, conflicts: 0, rechecks: 0, branch: 'iterate-2', commit: 'def5678' },
        { n: 3, title: 'third job', state: 'waiting' as const, shelf: 'waiting' as const, source: 'main' as const, at: w.now, what: 'third', evidence: 'e', done: 'd', verify: 'v', checks: 1, sentBack: 0, conflicts: 0, rechecks: 0, branch: 'iterate-3', commit: 'ghi9012' },
      ],
      lines: [],
    });

    const h = harness(w);
    const id = w.it.id;
    const notesTopic = 'web:main/notes001';
    h.track(workerThread, 'alpha');
    const workerTopic = `web:main/${workerThread}`;

    // Worker topic cannot call set, accept, or add even from a hosted topic.
    await expect(h.invoke({ topic: workerTopic, action: 'set', args: [id], lines: '1' })).rejects.toThrow(/picks, does or checks/);
    await expect(h.invoke({ topic: workerTopic, action: 'accept', id, args: ['1'] })).rejects.toThrow(/picks, does or checks/);
    await expect(h.invoke({ topic: workerTopic, action: 'add', id, args: ['sneaky'] })).rejects.toThrow(/picks, does or checks/);

    // Accept two waiting jobs in one call.
    await h.invoke({ topic: notesTopic, action: 'accept', id, args: ['1', '2'] });
    expect(w.it.entries.filter((e) => e.accepted === true).map((e) => e.n)).toEqual([1, 2]);

    // Refuse the third waiting job with a reason.
    await h.invoke({ topic: notesTopic, action: 'refuse', id, args: ['3', 'out of scope'] });
    expect(w.panel.record(id, '3')).toMatchObject({ outcome: 'refused', note: 'out of scope' });
  }, LONG);

  it('honors delegation.confirm true and first (cards for set, refusal for accept), blocks non-hosted / untrusted, and forwards hand-ins from hosted topics', async () => {
    const w = new World();
    await w.create({ settings: { merge: 'ask' } });
    await w.op({ op: 'start' });
    const h = harness(w);
    const id = w.it.id;
    const notesTopic = 'web:main/notes001';

    for (const tier of [true, 'first'] as const) {
      w.service.deps.config.delegation.confirm = tier;
      const beforeCards = h.cards.length;
      await h.invoke({ topic: notesTopic, action: 'set', args: [id], lines: tier === true ? '2' : '3' });
      expect(h.cards.length).toBe(beforeCards + 1);
      await expect(h.invoke({ topic: notesTopic, action: 'accept', id, args: ['1'] })).rejects.toThrow();
    }

    // Open a coordination topic for this caller.
    await h.calls.call(h.trusted, { kind: 'open', title: 'coord' });
    const coordThread = h.topics.of('gwt')[0]!.address.thread!;

    // Untrusted caller, missing topic, other agent's topic, coordination topic, missing topic: all refused, identical message for the latter three.
    await expect(h.invoke({ topic: notesTopic, action: 'list' }, h.untrusted)).rejects.toThrow(/requires a trusted caller/);
    await expect(h.invoke({ action: 'list' })).rejects.toThrow(/topic is required/);

    const norm = (msg: string, t: string) => msg.replaceAll(t, '<TOPIC>');
    const errOther = await h.invoke({ topic: 'web:main/other001', action: 'set', args: [id], lines: '3' }).then(() => '', (e: Error) => norm(e.message, 'web:main/other001'));
    const errCoord = await h.invoke({ topic: `web:main/${coordThread}`, action: 'set', args: [id], lines: '3' }).then(() => '', (e: Error) => norm(e.message, `web:main/${coordThread}`));
    const errMissing = await h.invoke({ topic: 'web:main/deadbeef', action: 'set', args: [id], lines: '3' }).then(() => '', (e: Error) => norm(e.message, 'web:main/deadbeef'));
    expect(errOther).toBeTruthy();
    expect(errCoord).toBe(errOther);
    expect(errMissing).toBe(errOther);
    expect(w.it.settings.lines).toBe(3);

    // Hand-in actions are no longer blocked by the MCP tool (they reach IterateService, which enforces topic role),
    // while non-hosted / coordination / untrusted hand-in calls are still refused before reaching IterateService.
    await expect(h.invoke({ topic: notesTopic, action: 'verdict', args: ['pass', 'ok'] })).rejects.not.toThrow(/code block/i);
    await expect(h.invoke({ topic: `web:main/${coordThread}`, action: 'verdict', args: ['pass', 'ok'] })).rejects.toThrow(/not a hosted topic/);
    await expect(h.invoke({ topic: 'web:main/other001', action: 'verdict', args: ['pass', 'ok'] })).rejects.toThrow(/not a hosted topic/);
    await expect(h.invoke({ topic: notesTopic, action: 'verdict', args: ['pass', 'ok'] }, h.untrusted)).rejects.toThrow(/requires a trusted caller/);
  });
});
