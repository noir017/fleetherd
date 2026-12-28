import { describe, expect, it } from 'vitest';
import { newIteration, type IterateRecord, type Iteration } from '../core/iterate.js';
import { reduce, type IterateEvent } from '../core/iterate-reduce.js';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';
import { buildIteratePanel } from './iterate-panel.js';
import type { IterateService } from './iterate-service.js';
import { IterateStore } from './iterate-store.js';

const tmp = useTempDirs('fleetherd-iterate-panel-');
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 24, 12);

const PASSED: IterateEvent[] = [
  { type: 'ended', role: 'worker', end: { kind: 'done' }, head: 'c1', files: ['a.ts'] },
  { type: 'sent', gen: 5 },
  { type: 'handIn', hand: { kind: 'verdict', verdict: 'pass', reason: 'Seen.' }, evidence: [{ file: '1/1/a.txt', name: 'a.txt', size: 1 }] },
  { type: 'ended', role: 'reviewer', end: { kind: 'done' }, head: 'c1' },
  { type: 'merged', n: 1, gen: 6, result: { kind: 'ready' } },
];

/** The panel over a real store, with no loop behind it: what is asked of the state is carried out, and nothing else happens. */
function rig(events: IterateEvent[] = []) {
  const store = new IterateStore(tmp());
  let it: Iteration = newIteration({ id: 'abc123', name: 'app', project: { host: 'local', dir: '/p', branch: 'main' }, home: '/h', platform: 'web', direction: 'Better.' }, NOW);
  const send = (ev: IterateEvent): Iteration => {
    const r = reduce(store.get('abc123') ?? it, ev, NOW);
    store.save(r.it, r.records);
    return (it = r.it);
  };
  const started: IterateEvent[] = [
    { type: 'opened', topics: { main: { channel: 'main', thread: 't1' } } },
    { type: 'start' },
    { type: 'sent', gen: 2 },
    { type: 'handIn', hand: { kind: 'next', what: 'Say why', evidence: 'e', done: 'd', verify: 'v' } },
    { type: 'ended', role: 'pick', end: { kind: 'done' } },
    { type: 'begin', n: 1 },
    { type: 'prepared', gen: 3, base: 'b1' },
    { type: 'opened', topics: { worker: { channel: 'main', thread: 't2' } }, n: 1 },
    { type: 'sent', gen: 4 },
  ];
  for (const ev of [...started, ...events]) send(ev);
  const service = {
    deps: { store, config: { language: 'en' }, platforms: new Map(), tz: 'UTC', clock: { now: () => NOW } },
    get: (id: string) => store.get(id),
    stepsNow: () => ({ main: { do: 'wait', why: 'turn' }, line: { do: 'wait', why: 'turn', role: 'worker' }, pick: { do: 'wait', why: 'none', until: NOW + 1 } }),
    listFacts: () => ({ now: NOW, free: false, paused: false, isDoc: () => false }),
    resolve: () => ({ ok: true, value: { agent: 'cc' } }),
    waitsToMerge: () => false,
    offline: () => true,
    dispatch: (_id: string, ev: IterateEvent) => send(ev),
    poke: () => undefined,
  } as unknown as IterateService;
  return { store, send, panel: buildIteratePanel(service, 'web') };
}

describe('the list as the page is told it', () => {
  it('has the job in hand as the one line there is, and as an entry', async () => {
    const { panel } = rig();
    expect(panel.list().rows[0]).toMatchObject({
      lines: [{ n: 1, title: 'Say why', phase: 'work', since: NOW, sentBack: 0, wait: { why: 'turn', role: 'worker' }, topics: { worker: 't2' } }],
      counts: { candidate: 0, rough: 0, queued: 0, doing: 1, waiting: 0, doneToday: 0 },
    });
    expect((await panel.detail('abc123'))!.entries).toMatchObject([{ n: 1, state: 'doing', source: 'main', at: NOW, crossable: false, steps: [{ what: 'work' }] }]);
    expect(panel.entry('abc123', 1)).toMatchObject({ n: 1, state: 'doing', what: 'Say why', verify: 'v' });
    expect([panel.entry('abc123', 2), panel.entry('zzzzzz', 1)]).toEqual([undefined, undefined]);
  });

  it('says whether there is something to look for, by as many as the settings have lined up, and in which zone its times are', () => {
    const cron = (max: number) => ({ look: { when: 'cron', cron: '0 9 * * *', max } }) as const;
    const canPick = (...events: IterateEvent[]) => rig(events).panel.list().rows[0]!.canPick;
    const queued: IterateEvent[] = [{ type: 'pick' }, ...['a', 'b'].map((what) => ({ type: 'handIn' as const, hand: { kind: 'next' as const, what, evidence: 'e', done: 'd', verify: 'v' } }))];
    const over: IterateEvent = { type: 'ended', role: 'pick', end: { kind: 'done' } };
    expect(rig().panel.list().rows[0]!.tz).toBe('UTC');
    expect(canPick()).toBe(true);
    expect(canPick(...queued)).toBeUndefined();
    expect(canPick(...queued, over)).toBe(true);
    expect(canPick(...queued, over, { type: 'settings', settings: cron(2) })).toBeUndefined();
    expect(canPick(...queued, over, { type: 'settings', settings: cron(5) })).toBe(true);
    expect(canPick(...queued, over, { type: 'settings', settings: cron(2) }, { type: 'add', text: 'x' })).toBe(true);
    expect(canPick({ type: 'pause' })).toBeUndefined();
  });

  it('has one that waits with what the person decides by, and nobody at work but who picks the next', async () => {
    const { panel } = rig(PASSED);
    const row = panel.list().rows[0]!;
    expect(row.counts).toMatchObject({ doing: 0, waiting: 1, doneToday: 1 });
    expect(row.waitingAt).toBe(NOW);
    expect(row.blocked).toBeUndefined();
    const { entries, shelf } = (await panel.detail('abc123'))!;
    expect(entries).toMatchObject([{ n: 1, state: 'waiting', crossable: false, item: shelf[0]! }]);
    expect(row.lines).toEqual([]);
  });

  it('reports blocked items and computes waitingAt only from non-blocked waiting jobs', () => {
    const { panel, store } = rig([
      ...PASSED.slice(0, -1),
      { type: 'merged', n: 1, gen: 6, result: { kind: 'blocked', note: 'merge conflict in a.ts' } },
    ]);
    const blockedOnly = panel.list().rows[0]!;
    expect(blockedOnly.waiting).toBe(1);
    expect(blockedOnly.waitingAt).toBeUndefined();
    expect(blockedOnly.blocked).toEqual([{ n: 1, title: 'Say why', at: NOW, note: 'merge conflict in a.ts' }]);

    const cur = store.get('abc123')!;
    const blockedAt = NOW - 36 * 60_000;
    const waitingAt = NOW - 16 * 60_000;
    const e1 = cur.entries[0]!;
    store.save(
      {
        ...cur,
        entries: [
          { ...e1, doneAt: blockedAt },
          { ...e1, n: 2, title: 'Second job', shelf: 'waiting', note: undefined, doneAt: waitingAt },
        ],
      },
      [],
    );
    const mixed = panel.list().rows[0]!;
    expect(mixed.waiting).toBe(2);
    expect(mixed.waitingAt).toBe(waitingAt);
    expect(mixed.blocked).toEqual([{ n: 1, title: 'Say why', at: blockedAt, note: 'merge conflict in a.ts' }]);
  });

  it('says that jobs are picked, and where, beside the one that is done', () => {
    const { panel, send } = rig([{ type: 'pick' }, { type: 'opened', topics: { pick: { channel: 'main', thread: 't9' } }, n: 2 }]);
    expect(panel.list().rows[0]).toMatchObject({ phase: 'work', wait: { why: 'turn', role: 'worker' }, item: { n: 1 }, lines: [{ n: 1 }], pick: { since: NOW, topic: 't9' } });
    send({ type: 'skip' });
    // With no job in hand it is what the iteration is at, by the name of the agent whose desk it is.
    expect(panel.list().rows[0]).toMatchObject({ phase: 'choose', wait: { why: 'none' }, lines: [], pick: { topic: 't9' } });
    send({ type: 'pause' });
    expect(panel.list().rows[0]).not.toHaveProperty('pick');
  });

  it('counts what was done today where the schedules run, and not what came to nothing', () => {
    const { panel, store } = rig();
    const rec = (key: string, at: number, outcome: IterateRecord['outcome'], extra: Partial<IterateRecord> = {}): IterateRecord => ({
      key,
      at,
      outcome,
      title: 't',
      ...(outcome === 'landed' || outcome === 'waiting' ? { delivery: 'delivered', verification: 'passed' } : {}),
      ...extra,
    });
    store.save(store.get('abc123')!, [rec('2', NOW - DAY, 'landed'), rec('3', NOW - 1, 'landed'), rec('4', NOW - 1, 'waiting'), rec('5', NOW - 1, 'rejected'), rec('r6', NOW, 'none')]);
    expect(panel.list().rows[0]!.counts.doneToday).toBe(2);
  });

  it('does not count undelivered blocked, manual bypass, or legacy unverified records toward doneToday', () => {
    const { panel, store } = rig();
    store.save(store.get('abc123')!, [
      { key: '10', at: NOW - 1, outcome: 'waiting', title: 'legacy without evidence' },
      { key: '11', at: NOW - 1, outcome: 'landed', title: 'legacy landed without evidence' },
      { key: '12', at: NOW - 1, outcome: 'waiting', title: 'undelivered blocked', delivery: 'none', verification: 'none' },
      { key: '13', at: NOW - 1, outcome: 'landed', title: 'manual bypass', delivery: 'none', verification: 'none', decision: 'bypassed' },
      { key: '14', at: NOW - 1, outcome: 'waiting', title: 'waived waiting', delivery: 'delivered', verification: 'waived', unchecked: true },
      { key: '15', at: NOW - 1, outcome: 'landed', title: 'waived completed', delivery: 'delivered', verification: 'waived', unchecked: true },
      { key: '16', at: NOW - 1, outcome: 'landed', title: 'verified landed', delivery: 'delivered', verification: 'passed' },
    ]);
    expect(panel.list().rows[0]!.counts.doneToday).toBe(2);
  });

  it('says of a job that is begun that it can be neither moved nor crossed off, and changes nothing', async () => {
    const { panel, store } = rig();
    const was = store.get('abc123');
    for (const op of [{ op: 'move', item: 1, before: null }, { op: 'cross', item: 1 }] as const) {
      expect(await panel.op('abc123', op)).toEqual({ ok: false, error: 'job #1 is being done already', conflict: true });
    }
    expect(store.get('abc123')).toBe(was);
  });

  it('finds records by their title, what was asked and every reason, in whatever case, and turns their pages', () => {
    const { panel, store } = rig();
    const many = Array.from({ length: 60 }, (_, i): IterateRecord => ({ key: String(i + 2), at: NOW, outcome: 'landed', title: `Faster EXPORT ${i}` }));
    store.save(store.get('abc123')!, [
      ...many,
      { key: '90', at: NOW, outcome: 'rejected', title: 'a', steps: [{ what: 'check', at: 1, end: 2, bad: 'drop', why: 'Only the Totals are off.' }] },
      { key: '91', at: NOW, outcome: 'landed', title: 'b', asked: { what: 'w', evidence: 'e', done: 'the totals add up', verify: 'v' } },
      { key: '92', at: NOW, outcome: 'refused', title: 'c', note: 'TOTALS, not sums' },
    ]);
    expect(panel.records('abc123', undefined, 'totals').records.map((r) => r.key)).toEqual(['92', '91', '90']);
    const first = panel.records('abc123', undefined, 'export');
    expect([first.records.length, first.more]).toEqual([50, true]);
    const rest = panel.records('abc123', first.records.at(-1)!.key, 'export');
    expect([rest.records.length, rest.more]).toEqual([10, false]);
    expect(panel.records('abc123', undefined, 'nowhere')).toEqual({ records: [], more: false });
  });

  it('reports today token usage on list rows distinguishing no-record, unreported, partial, and exact zero, across midnight and restart', async () => {
    const tz = 'Asia/Shanghai';
    // 2026-12-24 23:50 Asia/Shanghai = 2026-12-24T15:50:00Z
    let now = Date.UTC(2026, 11, 24, 15, 50, 0);
    const dir = tmp();
    const makePanel = () => {
      const store = new IterateStore(dir);
      const service = {
        deps: { store, config: { language: 'en' }, platforms: new Map(), tz, clock: { now: () => now } },
        get: (id: string) => store.get(id),
        stepsNow: () => ({ main: { do: 'wait', why: 'turn' }, line: { do: 'wait', why: 'turn', role: 'worker' }, pick: { do: 'wait', why: 'none', until: now + 1 } }),
        listFacts: () => ({ now, free: false, paused: false, isDoc: () => false }),
        resolve: () => ({ ok: true, value: { agent: 'cc' } }),
        waitsToMerge: () => false,
        offline: () => true,
        dispatch: (_id: string, ev: IterateEvent) => {
          const r = reduce(store.get('abc123')!, ev, now);
          store.save(r.it, r.records);
          return r.it;
        },
        poke: () => undefined,
      } as unknown as IterateService;
      return { store, panel: buildIteratePanel(service, 'web') };
    };
    const tok = (total: number) => ({ total, input: total, cacheRead: 0, cacheWrite: 0, output: 0 });
    const first = makePanel();
    const init = newIteration({ id: 'abc123', name: 'app', project: { host: 'local', dir: '/p', branch: 'main' }, home: '/h', platform: 'web', direction: 'Better.' }, now);
    first.store.save(init, []);
    const send = (ev: IterateEvent, at = now) => {
      const r = reduce(first.store.get('abc123')!, ev, at);
      first.store.save(r.it, r.records);
    };

    // Yesterday usage only (cumulative spent exists, no record for today): must show recorded=false, not cumulative.
    send({ type: 'used', role: 'worker', used: { session: 's-prev', opened: true, tokens: tok(9000), subagents: 0 }, tz }, now - DAY);
    expect((first.panel.list().rows[0] as { todayTokens?: unknown }).todayTokens).toEqual({ recorded: false });

    // Set daily budget: still no record today, but limit is exposed.
    send({ type: 'settings', settings: { dailyTokenBudget: 5000 } });
    expect((first.panel.list().rows[0] as { todayTokens?: unknown }).todayTokens).toEqual({ recorded: false, limit: 5000 });

    // Complete 0 tokens reported today -> recorded=true, used=0, no incomplete flag.
    send({ type: 'used', role: 'main', used: { session: 's-zero', opened: true, tokens: tok(0), subagents: 0 }, tz });
    expect((first.panel.list().rows[0] as { todayTokens?: unknown }).todayTokens).toEqual({ recorded: true, used: 0, limit: 5000 });

    // Another turn with partial/missing tokens -> incomplete=true, used stays 0 (at least 0).
    send({ type: 'used', role: 'worker', used: { session: 's-miss', opened: true, subagents: 0 }, tz });
    expect((first.panel.list().rows[0] as { todayTokens?: unknown }).todayTokens).toEqual({ recorded: true, used: 0, incomplete: true, limit: 5000 });

    // Add reported tokens -> used=1200, incomplete=true.
    send({ type: 'used', role: 'reviewer', used: { session: 's-ok', opened: true, tokens: tok(1200), subagents: 0 }, tz });
    expect((first.panel.list().rows[0] as { todayTokens?: unknown }).todayTokens).toEqual({ recorded: true, used: 1200, incomplete: true, limit: 5000 });

    // After restart (new store from disk), list row matches detail row.
    const reloaded = makePanel();
    const listRow = reloaded.panel.list().rows[0]!;
    const detail = (await reloaded.panel.detail('abc123'))!;
    expect((listRow as { todayTokens?: unknown }).todayTokens).toEqual({ recorded: true, used: 1200, incomplete: true, limit: 5000 });
    expect((listRow as { todayTokens?: unknown }).todayTokens).toEqual((detail.row as { todayTokens?: unknown }).todayTokens);

    // Unreported-only iteration (turns happened today, none reported tokens) -> recorded=true, used absent, incomplete=true.
    const noTok = newIteration({ id: 'notok1', name: 'nt', project: { host: 'local', dir: '/p2', branch: 'main' }, home: '/h2', platform: 'web', direction: 'D.' }, now);
    first.store.save(noTok, []);
    const nt = reduce(noTok, { type: 'used', role: 'worker', used: { session: 's-nt', opened: true, subagents: 0 }, tz }, now);
    first.store.save(nt.it, nt.records);
    expect((first.panel.list().rows.find((r) => r.id === 'notok1') as { todayTokens?: unknown }).todayTokens).toEqual({ recorded: true, incomplete: true });

    // Cross midnight in Asia/Shanghai (2026-12-25 00:05 = 2026-12-24T16:05:00Z): resets to no record today while keeping limit.
    now = Date.UTC(2026, 11, 24, 16, 5, 0);
    expect((first.panel.list().rows.find((r) => r.id === 'abc123') as { todayTokens?: unknown }).todayTokens).toEqual({ recorded: false, limit: 5000 });
    expect(first.panel.list().rows.find((r) => r.id === 'abc123')!.counts.doneToday).toBe(0);
  });
});

describe('what every job and every check has to keep to', () => {
  it('is kept without what is blank, survives a restart, and goes when it is emptied', async () => {
    const { panel, store } = rig();
    await panel.edit('abc123', { settings: { rules: { work: ' Run the tests.\n', check: '  ' } } });
    expect(store.get('abc123')!.settings).toMatchObject({ merge: 'docs', rules: { work: 'Run the tests.' } });
    await panel.edit('abc123', { settings: { quotaFloor: 10 } });
    expect(store.get('abc123')!.settings.rules).toEqual({ work: 'Run the tests.' });
    await panel.edit('abc123', { settings: { rules: { work: '', check: '' } } });
    expect(store.get('abc123')!.settings.rules).toBeUndefined();
  });
});

describe('iteration sub-agent counts and finished sub-agent listing', () => {
  it('keeps cumulative count across retirement and reload, tracks rework topics, and paginates finished sub-agents', async () => {
    const dir = tmp();
    const now = 1_700_000_000_000;
    const makePanel = () => {
      const store = new IterateStore(dir);
      const service = {
        deps: { config: { language: 'en' }, store, platforms: new Map(), tz: 'UTC', clock: { now: () => now } },
        get: (id: string) => store.get(id),
        stepsNow: () => ({ main: { do: 'wait', why: 'turn' }, line: { do: 'wait', why: 'turn', role: 'worker' }, pick: { do: 'wait', why: 'none' } }),
        roleNow: () => 'codex',
        waitsToMerge: () => false,
        offline: () => false,
        onChange: () => () => {},
        topics: { of: () => undefined, at: () => undefined },
        dispatch: (id: string, ev: IterateEvent) => {
          const cur = store.get(id);
          if (!cur) return undefined;
          const r = reduce(cur, ev, now);
          store.save(r.it, r.records);
          return r.it;
        },
      } as unknown as IterateService;
      return { store, panel: buildIteratePanel(service, 'web') };
    };

    const first = makePanel();
    const init = newIteration(
      { id: 'sub001', name: 'sub', project: { host: 'local', dir: '/p', branch: 'main' }, home: '/h', platform: 'web', direction: 'Improve.' },
      now,
    );
    first.store.save(
      {
        ...init,
        status: 'running',
        topics: { main: { channel: 'main', thread: 't-main' } },
        round: { n: 1, at: now + 10, items: 2 },
        lines: [{ n: 2, phase: 'work', turn: { role: 'worker', kind: 'opening', sent: true, nudges: 0 }, fails: 0, gen: 1 }],
        entries: [
          {
            n: 2,
            title: 'Second job',
            state: 'doing',
            source: 'main',
            at: now + 20,
            checks: 0,
            sentBack: 0,
            conflicts: 0,
            rechecks: 0,
            pickedIn: 't-pick-1',
            topics: { worker: { channel: 'main', thread: 't-work-2b' } },
            priorTopics: [{ id: 't-work-2a', role: 'worker', at: now + 80 }],
          },
        ],
        gone: [{ role: 'worker', at: { channel: 'main', thread: 't-work-1' }, n: 1 }],
      },
      [
        { key: 'r1', at: now + 15, outcome: 'picked', title: '#1, #2', topics: { pick: 't-pick-1' } },
        { key: '1', at: now + 50, outcome: 'landed', title: 'First job', topics: { pick: 't-pick-1', worker: 't-work-1', reviewer: 't-rev-1' } },
      ],
    );

    // Retire t-work-1 from gone, then reload from disk.
    const cleared = reduce(first.store.get('sub001')!, { type: 'cleared', topics: [{ channel: 'main', thread: 't-work-1' }] }, now + 90);
    first.store.save(cleared.it, cleared.records);

    const reloaded = makePanel();
    const row = reloaded.panel.list().rows.find((r) => r.id === 'sub001') as { subagents?: { total: number; running: number; finished: number } } | undefined;
    expect(row?.subagents).toEqual({ total: 5, running: 1, finished: 4 });

    const p1 = (reloaded.panel as unknown as { subagents: (id: string, opts?: { before?: string; limit?: number }) => { items: { id: string }[]; total: number; hasMore: boolean; nextCursor?: string } | undefined }).subagents('sub001', { limit: 2 });
    expect(p1?.total).toBe(4);
    expect(p1?.hasMore).toBe(true);
    expect(p1?.items.map((i) => i.id)).toEqual(['t-work-2a', 't-rev-1']);

    const p2 = (reloaded.panel as unknown as { subagents: (id: string, opts?: { before?: string; limit?: number }) => { items: { id: string }[]; total: number; hasMore: boolean; nextCursor?: string } | undefined }).subagents('sub001', { before: p1?.nextCursor, limit: 2 });
    expect(p2?.hasMore).toBe(false);
    expect(p2?.items.map((i) => i.id)).toEqual(['t-work-1', 't-pick-1']);
  });
});

describe('auto-merge hold visibility and safety boundaries', () => {
  it('previews waiting landHold without side effects, does not retroactively alter waiting items on settings edit, and rejects merge=all on code projects', async () => {
    const { panel, store } = rig();
    const it = store.get('abc123')!;
    const waiting: Iteration = {
      ...it,
      items: 2,
      entries: [
        {
          n: 1,
          title: 'Held job',
          state: 'waiting',
          source: 'main',
          at: NOW,
          checks: 1,
          sentBack: 0,
          conflicts: 0,
          rechecks: 0,
          shelf: 'waiting',
          files: ['src/a.ts'],
          commit: 'c'.repeat(40),
          landHold: { why: 'docs', files: ['src/a.ts'] },
        },
        {
          n: 2,
          title: 'Legacy waiting job',
          state: 'waiting',
          source: 'main',
          at: NOW,
          checks: 1,
          sentBack: 0,
          conflicts: 0,
          rechecks: 0,
          shelf: 'waiting',
          files: ['src/b.ts'],
          commit: 'd'.repeat(40),
        },
      ],
    };
    store.save(waiting);

    const before = structuredClone(store.get('abc123'));
    const d = (await panel.detail('abc123'))!;
    const e1 = panel.entry('abc123', 1)!;
    const e2 = panel.entry('abc123', 2)!;
    expect(d.entries.filter((e) => e.state === 'waiting').map((e) => [e.n, e.item?.landHold])).toEqual([[1, { why: 'docs', files: ['src/a.ts'] }], [2, undefined]]);
    expect(e1.landHold).toEqual({ why: 'docs', files: ['src/a.ts'] });
    expect(e2.landHold).toBeUndefined();
    // Previewing has zero mutation or merge side effects.
    expect(store.get('abc123')).toEqual(before);

    // Expanding auto-merge settings must not retroactively accept or rewrite existing waiting items.
    await panel.edit('abc123', { settings: { merge: 'paths', paths: ['src'] } });
    const after = store.get('abc123')!;
    expect(after.settings).toMatchObject({ merge: 'paths', paths: ['src'] });
    expect(after.entries[0]!.shelf).toBe('waiting');
    expect(after.entries[0]!.landHold).toEqual({ why: 'docs', files: ['src/a.ts'] });
    expect(after.entries[1]!.landHold).toBeUndefined();

    // Code projects cannot switch to in-place merge='all'.
    const rejected = await panel.edit('abc123', { settings: { merge: 'all' as never } });
    expect(rejected).toMatchObject({ ok: false });
    expect(store.get('abc123')!.settings.merge).toBe('paths');
  });
});
