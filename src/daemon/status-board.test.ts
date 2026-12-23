import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import type { ConversationAddress } from '../core/conversation.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { AgentStatus } from '../types.js';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';
import type { CacheReading } from './claude-transcript.js';
import { CompactionPoints } from './compaction-points.js';
import { CACHE_READ_DELAY_MS, MIN_INTERVAL_MS, StatusBoard, type StatusBoardDeps } from './status-board.js';

const makeTempDir = useTempDirs();
const T0 = 1_791_000_000_000;
const HOUR = 60 * 60 * 1000;
const LANE: ConversationAddress = { channel: 'main', thread: 't1' };

/** A clock whose timers fire only when the test advances it — the throttle is the thing under test. */
function makeClock() {
  let t = T0;
  let timers: Array<{ fn: () => void; at: number }> = [];
  return {
    now: () => t,
    schedule(fn: () => void, ms: number) {
      const entry = { fn, at: t + ms };
      timers.push(entry);
      return () => {
        timers = timers.filter((e) => e !== entry);
      };
    },
    async advance(ms: number) {
      const end = t + ms;
      for (;;) {
        const due = timers.filter((e) => e.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        t = Math.max(t, due.at);
        timers = timers.filter((e) => e !== due);
        due.fn();
        // Let a transcript read's promise chain land before the next timer.
        for (let i = 0; i < 5; i++) await Promise.resolve();
      }
      t = end;
    },
  };
}

function rig(
  opts: {
    canShow?: boolean;
    lane?: boolean;
    reading?: CacheReading | undefined;
    agent?: string;
    permissionsOf?: (id: string) => AgentStatus['permissions'];
    compactAt?: StatusBoardDeps['compactAt'];
    compactionPoints?: StatusBoardDeps['compactionPoints'];
    quota?: StatusBoardDeps['quota'];
  } = {}
) {
  const clock = makeClock();
  const shown: Array<AgentStatus | undefined> = [];
  const platform = {
    platform: 'web',
    ...(opts.canShow === false
      ? {}
      : { presence: { setStatus: (_a: ConversationAddress, s: AgentStatus | undefined) => shown.push(s) } }),
  } as unknown as PlatformAdapter;
  const cacheReading = vi.fn(async () => opts.reading);
  const deps: StatusBoardDeps = {
    laneOf: () => (opts.lane === false ? undefined : { address: LANE, platformId: 'web' }),
    platforms: new Map([['web', platform]]),
    agentOf: () => opts.agent ?? 'cc',
    configuredModel: () => 'anthropic/claude-opus-5-5',
    ...(opts.permissionsOf ? { permissionsOf: opts.permissionsOf } : {}),
    ...(opts.compactAt ? { compactAt: opts.compactAt } : {}),
    ...(opts.compactionPoints ? { compactionPoints: opts.compactionPoints } : {}),
    ...(opts.quota ? { quota: opts.quota } : {}),
    cacheReading,
    clock,
  };
  return { board: new StatusBoard(deps), clock, shown, cacheReading };
}

describe('StatusBoard', () => {
  it('shows the first report at once, and names the configured model until the harness names one', () => {
    const { board, shown } = rig();
    board.usage('c1', { used: 1000, size: 200_000 });
    // Short name, as the footer prints it.
    expect(shown).toEqual([{ agent: 'cc', model: 'claude-opus-5-5', context: { used: 1000, size: 200_000 } }]);
  });

  it('sends at most one status per window, and the last change in it is never lost', async () => {
    // A turn emits a usage_update per API call; the page should see a few, ending on the latest.
    const { board, clock, shown } = rig();
    board.usage('c1', { used: 1, size: 100 });
    board.usage('c1', { used: 2, size: 100 });
    board.usage('c1', { used: 3, size: 100 });
    expect(shown.map((s) => s?.context?.used)).toEqual([1]);
    await clock.advance(MIN_INTERVAL_MS);
    expect(shown.map((s) => s?.context?.used)).toEqual([1, 3]);
    // Quiet now: the window that trailing send opened closes with nothing owed.
    await clock.advance(MIN_INTERVAL_MS * 3);
    expect(shown).toHaveLength(2);
  });

  it('does not repeat a status that has not changed', async () => {
    // agy re-sends the same frame every render tick; claude re-reports model and effort per turn.
    const { board, clock, shown } = rig();
    board.model('c1', 'claude-opus-5-5');
    await clock.advance(MIN_INTERVAL_MS);
    board.model('c1', 'claude-opus-5-5');
    board.effort('c1', undefined);
    await clock.advance(MIN_INTERVAL_MS * 2);
    expect(shown).toHaveLength(1);
  });

  it('keeps the last cost through the mid-stream snapshots that carry none', () => {
    const { board, shown } = rig({ reading: undefined });
    board.usage('c1', { used: 1, size: 100, cost: { amount: 0.42, currency: 'USD' } });
    board.usage('c1', { used: 2, size: 100 });
    expect(board.statusOf('c1')?.cost).toEqual({ amount: 0.42, currency: 'USD' });
    expect(shown[0]?.cost).toEqual({ amount: 0.42, currency: 'USD' });
  });

  it('does no work at all for a conversation on a platform that cannot show a status', async () => {
    const { board, clock, shown, cacheReading } = rig({ canShow: false });
    board.usage('c1', { used: 1, size: 100, cost: { amount: 1, currency: 'USD' } });
    board.settled('c1');
    await clock.advance(CACHE_READ_DELAY_MS * 2);
    expect(shown).toEqual([]);
    // In particular no transcript read: a Telegram topic must not cost a file read per turn.
    expect(cacheReading).not.toHaveBeenCalled();
  });

  it('reads the cache once, a moment after a cycle ends, however many signals said so', async () => {
    const reading = { expiresAt: T0 + HOUR, ttlMs: HOUR };
    const { board, clock, cacheReading } = rig({ reading });
    // A result-tied usage (with cost) and the turn completing arrive together.
    board.usage('c1', { used: 1, size: 100, cost: { amount: 1, currency: 'USD' } });
    board.settled('c1');
    expect(cacheReading).not.toHaveBeenCalled();
    await clock.advance(CACHE_READ_DELAY_MS);
    expect(cacheReading).toHaveBeenCalledTimes(1);
    await clock.advance(MIN_INTERVAL_MS);
    expect(board.statusOf('c1')?.cacheExpiresAt).toBe(T0 + HOUR);
  });

  it('projects a request seen live with the TTL already learned, instead of reading again', async () => {
    const { board, clock, cacheReading } = rig({ reading: { expiresAt: T0 + HOUR, ttlMs: HOUR } });
    board.settled('c1');
    await clock.advance(CACHE_READ_DELAY_MS);
    // Ten minutes later a new turn's first API call reports usage: the cache was just renewed.
    await clock.advance(10 * 60 * 1000);
    board.usage('c1', { used: 5, size: 100 });
    expect(board.statusOf('c1')?.cacheExpiresAt).toBe(clock.now() + HOUR);
    expect(cacheReading).toHaveBeenCalledTimes(1);
  });

  it('clears the strip on reset, at once, and drops a read that was in flight', async () => {
    const { board, clock, shown } = rig({ reading: { expiresAt: T0 + HOUR, ttlMs: HOUR } });
    board.usage('c1', { used: 1, size: 100 });
    board.settled('c1');
    board.reset('c1');
    expect(shown.at(-1)).toBeUndefined();
    await clock.advance(CACHE_READ_DELAY_MS + MIN_INTERVAL_MS);
    // Nothing from the conversation that was reset comes back afterwards.
    expect(shown).toHaveLength(2);
    expect(board.statusOf('c1')).toBeUndefined();
  });

  it('drops a read that was already on disk when the reset landed', async () => {
    // `/new` while the transcript of the session it just ended is being read: that answer
    // describes a cache the conversation no longer has.
    const { board, clock, shown, cacheReading } = rig();
    let finish: (r: CacheReading) => void = () => {};
    cacheReading.mockImplementation(() => new Promise<CacheReading | undefined>((resolve) => (finish = resolve)));
    board.usage('c1', { used: 1, size: 100 });
    board.settled('c1');
    await clock.advance(CACHE_READ_DELAY_MS);
    expect(cacheReading).toHaveBeenCalledTimes(1);
    board.reset('c1');
    finish({ expiresAt: T0 + HOUR, ttlMs: HOUR });
    await clock.advance(MIN_INTERVAL_MS * 2);
    expect(shown.at(-1)).toBeUndefined();
    expect(board.statusOf('c1')).toBeUndefined();
  });

  it('carries the agent’s quota as the hub has it when composed, and leaves out every field nobody reported', () => {
    const now: number[] = [];
    const quota = {
      of: (_id: string, at: number) => (now.push(at), [{ id: '3p-5h', remaining: 0.5, active: true }]),
      sourceOf: () => 'agy-home',
      subscribe: () => () => {},
    };
    const { board, shown } = rig({ agent: 'agy', quota });
    board.model('c1', 'claude-opus-5-5');
    expect(shown).toEqual([
      { agent: 'agy', model: 'claude-opus-5-5', quota: [{ id: '3p-5h', remaining: 0.5, active: true }] },
    ]);
    expect(now).toEqual([T0]);
  });

  it('sends every conversation shown on a source again when that source changes — and only those', async () => {
    let listener: (source: string) => void = () => {};
    let remaining = 0.5;
    const unsubscribe = vi.fn();
    const quota = {
      of: (id: string) => (id === 'other' ? undefined : [{ id: 'claude-5h', remaining }]),
      sourceOf: (id: string) => (id === 'other' ? 'agent:cx' : 'agent:cc'),
      subscribe: (l: (source: string) => void) => ((listener = l), unsubscribe),
    };
    const { board, clock, shown } = rig({ quota });
    board.model('a', 'claude-opus-5-5');
    board.model('b', 'claude-opus-5-5');
    board.model('other', 'gpt-6');
    await clock.advance(MIN_INTERVAL_MS);
    shown.length = 0;
    remaining = 0.2;
    listener('agent:cc');
    // Two conversations on cc's source, sent again at once; cx's untouched.
    expect(shown.map((s) => s?.quota?.[0]?.remaining)).toEqual([0.2, 0.2]);
    listener('agent:cc');
    await clock.advance(MIN_INTERVAL_MS);
    // Nothing changed since: deduped.
    expect(shown).toHaveLength(2);
    board.dispose();
    expect(unsubscribe).toHaveBeenCalled();
  });

  it('does no work for a source change in a conversation no platform shows', () => {
    let listener: (source: string) => void = () => {};
    const of = vi.fn(() => [{ id: 'claude-5h', remaining: 0.5 }]);
    const quota = { of, sourceOf: () => 'agent:cc', subscribe: (l: (source: string) => void) => ((listener = l), () => {}) };
    const { board } = rig({ quota, canShow: false });
    board.model('a', 'claude-opus-5-5');
    of.mockClear();
    listener('agent:cc');
    expect(of).not.toHaveBeenCalled();
  });

  it('carries the agent’s own settings as the strip shows them, and drops them when the agent does', async () => {
    const { board, clock, shown } = rig({ agent: 'browser' });
    board.options('c1', [
      {
        id: 'account',
        name: 'Account',
        current: 'home',
        options: [
          { value: 'work', name: 'Work' },
          { value: 'home', name: 'Home', description: '5-hour limit used up' },
        ],
      },
    ]);
    // The current choice by its name, its note, and no list: the choices are fetched on opening.
    expect(shown.at(-1)?.options).toEqual([{ id: 'account', name: 'Account', value: 'Home', note: '5-hour limit used up' }]);
    await clock.advance(MIN_INTERVAL_MS);
    // Locked: one choice left.
    board.options('c1', [{ id: 'account', name: 'Account', current: 'home', options: [{ value: 'home', name: 'Home' }] }]);
    expect(shown.at(-1)?.options).toEqual([{ id: 'account', name: 'Account', value: 'Home', fixed: true }]);
    await clock.advance(MIN_INTERVAL_MS);
    board.options('c1', []);
    expect(shown.at(-1)).not.toHaveProperty('options');
  });

  it('swallows a platform that throws — a status is never worth a turn', () => {
    const { board } = rig();
    const deps = (board as unknown as { deps: StatusBoardDeps }).deps;
    const platform = deps.platforms.get('web') as PlatformAdapter;
    platform.presence!.setStatus = () => {
      throw new Error('topic gone');
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => board.usage('c1', { used: 1, size: 100 })).not.toThrow();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('forgets a conversation without sending anything, and nothing owed arrives later', async () => {
    const { board, clock, shown, cacheReading } = rig({ reading: { expiresAt: T0 + HOUR, ttlMs: HOUR } });
    board.usage('c1', { used: 1, size: 100 });
    board.usage('c1', { used: 2, size: 100 }); // owed to the window's end
    board.settled('c1'); // a transcript read armed
    board.forget('c1');
    expect(board.statusOf('c1')).toBeUndefined();
    await clock.advance(CACHE_READ_DELAY_MS + MIN_INTERVAL_MS * 2);
    // Unlike reset, the strip is left as it was: the first report, and nothing after it.
    expect(shown.map((s) => s?.context?.used)).toEqual([1]);
    expect(cacheReading).not.toHaveBeenCalled();
  });

  it('includes permissions in composed status and re-emits live on refresh', () => {
    let perms: AgentStatus['permissions'] = { level: 'auto', offered: ['ask', 'auto', 'full'], unset: true };
    const { board, shown } = rig({ permissionsOf: () => perms });
    board.usage('c1', { used: 100, size: 1000 });
    expect(shown.at(-1)?.permissions).toEqual(perms);

    perms = { level: 'ask', offered: ['ask', 'auto', 'full'], unset: false };
    board.refresh('c1');
    expect(shown.at(-1)?.permissions).toEqual(perms);
    expect(board.statusOf('c1')?.permissions).toEqual(perms);
  });
});

describe('StatusBoard: plan, live turn, compaction point', () => {
  const PLAN = [
    { content: 'Read the code', status: 'completed' as const },
    { content: 'Write the fix', status: 'in_progress' as const },
  ];

  it('carries the latest plan, replaces it whole, and drops it when the harness clears it', async () => {
    const { board, clock, shown } = rig();
    board.plan('c1', PLAN);
    expect(shown.at(-1)?.plan).toEqual(PLAN);
    await clock.advance(MIN_INTERVAL_MS);
    board.plan('c1', [{ content: 'Ship', status: 'pending' }]);
    expect(shown.at(-1)?.plan).toEqual([{ content: 'Ship', status: 'pending' }]);
    await clock.advance(MIN_INTERVAL_MS);
    board.plan('c1', []);
    expect(shown.at(-1)).not.toHaveProperty('plan');
  });

  it('clears the plan with the rest on reset (/new)', () => {
    const { board, shown } = rig();
    board.plan('c1', PLAN);
    board.reset('c1');
    expect(shown.at(-1)).toBeUndefined();
    expect(board.statusOf('c1')).toBeUndefined();
  });

  it('throttles the live turn like any change, and its end always lands', async () => {
    const { board, clock, shown } = rig();
    board.live('c1', { startedAt: T0, steps: 0 });
    board.live('c1', { startedAt: T0, steps: 1, tool: 'Bash', toolAt: T0 + 10 });
    board.live('c1', { startedAt: T0, steps: 2, tool: 'Read', toolAt: T0 + 20 });
    expect(shown.map((s) => s?.live?.steps)).toEqual([0]);
    await clock.advance(MIN_INTERVAL_MS);
    expect(shown.at(-1)?.live).toEqual({ startedAt: T0, steps: 2, tool: 'Read', toolAt: T0 + 20 });
    board.live('c1', undefined);
    await clock.advance(MIN_INTERVAL_MS);
    expect(shown.at(-1)).not.toHaveProperty('live');
  });

  it('does nothing for a turn end with no live turn shown', () => {
    const { board, shown } = rig();
    board.live('c1', undefined);
    expect(shown).toEqual([]);
    expect(board.statusOf('c1')).toBeUndefined();
  });

  it('adds the compaction point inside the window, and nothing at or past its edge', () => {
    const asked: Array<[string | undefined, number]> = [];
    const at = { value: 167_000 as number | undefined };
    const { board } = rig({
      compactAt: (_id, model, size) => {
        asked.push([model, size]);
        return at.value;
      },
    });
    board.usage('c1', { used: 1000, size: 1_000_000 });
    expect(board.statusOf('c1')?.context).toEqual({ used: 1000, size: 1_000_000, compactAt: 167_000 });
    // Asked with the full model id, not the short name the strip prints.
    expect(asked[0]).toEqual(['anthropic/claude-opus-5-5', 1_000_000]);
    at.value = 1_000_000;
    expect(board.statusOf('c1')?.context).toEqual({ used: 1000, size: 1_000_000 });
    at.value = undefined;
    expect(board.statusOf('c1')?.context).toEqual({ used: 1000, size: 1_000_000 });
  });

  it('marks where the agent was last seen to compact, per model, unless the harness knows the point', () => {
    const compactionPoints = new CompactionPoints(path.join(makeTempDir(), 'points.json'));
    const known = { at: undefined as number | undefined };
    const { board } = rig({ compactAt: () => known.at, compactionPoints });
    board.model('c1', 'opus');
    board.usage('c1', { used: 363_000, size: 1_000_000 });
    board.compacted('c1', 369_089);
    board.usage('c1', { used: 16_670, size: 1_000_000 });
    expect(board.statusOf('c1')?.context).toEqual({ used: 16_670, size: 1_000_000, compactAt: 369_089 });
    // Another conversation of the same agent and model has it from the start; another model does not.
    board.model('c2', 'opus');
    board.usage('c2', { used: 10, size: 1_000_000 });
    expect(board.statusOf('c2')?.context?.compactAt).toBe(369_089);
    board.model('c2', 'haiku');
    expect(board.statusOf('c2')?.context?.compactAt).toBeUndefined();
    known.at = 167_000;
    expect(board.statusOf('c1')?.context?.compactAt).toBe(167_000);
    known.at = undefined;
    board.usage('c1', { used: 500_000, size: 1_000_000 });
    expect(board.statusOf('c1')?.context).toEqual({ used: 500_000, size: 1_000_000 });
  });
});

describe('goal', () => {
  const GOAL = { objective: 'all tests pass', status: 'active' as const };

  it('carries the goal, its clock running only while a turn runs, and banks each turn', async () => {
    const { board, clock } = rig();
    board.goal('c1', GOAL);
    // Set between turns: shown, but its clock is not going.
    expect(board.statusOf('c1')?.goal).toEqual({ objective: 'all tests pass', status: 'active', usedSeconds: 0 });
    board.turn('c1', true);
    expect(board.statusOf('c1')?.goal).toEqual({ ...GOAL, usedSeconds: 0, since: T0 });
    await clock.advance(90_500);
    board.turn('c1', false);
    expect(board.statusOf('c1')?.goal).toEqual({ ...GOAL, usedSeconds: 90 });
    await clock.advance(HOUR); // idle: nothing accrues
    board.turn('c1', true);
    // The half second the first turn spent past 90 s rides on `since`, so the page's sum loses none.
    expect(board.statusOf('c1')?.goal).toEqual({ ...GOAL, usedSeconds: 90, since: T0 + 90_500 + HOUR - 500 });
  });

  it('keeps the clock when the same goal is reported again, restarts it for another, and drops it on null', async () => {
    const { board, clock } = rig();
    board.turn('c1', true);
    board.goal('c1', GOAL); // announced as the `/goal` prompt goes out
    await clock.advance(10_000);
    board.goal('c1', { ...GOAL, iterations: 1, createdAt: 5 }); // Claude Code confirms it
    expect(board.statusOf('c1')?.goal).toEqual({ ...GOAL, iterations: 1, usedSeconds: 10, since: T0 + 10_000 });
    board.goal('c1', { objective: 'ship it', status: 'active' });
    expect(board.statusOf('c1')?.goal).toEqual({ objective: 'ship it', status: 'active', usedSeconds: 0, since: T0 + 10_000 });
    board.goal('c1', null);
    expect(board.statusOf('c1')?.goal).toBeUndefined();
  });

  it('stops the clock on a goal that is no longer active', async () => {
    const { board, clock } = rig();
    board.turn('c1', true);
    board.goal('c1', GOAL);
    await clock.advance(5_000);
    board.goal('c1', { ...GOAL, status: 'paused' });
    await clock.advance(60_000);
    expect(board.statusOf('c1')?.goal).toEqual({ ...GOAL, status: 'paused', usedSeconds: 5 });
  });

  it('pushes the goal to the strip, and a turn boundary with no goal pushes nothing', async () => {
    const { board, clock, shown } = rig();
    board.turn('c1', true);
    board.turn('c1', false);
    expect(shown).toEqual([]);
    board.goal('c1', GOAL);
    expect(shown.at(-1)?.goal).toEqual({ ...GOAL, usedSeconds: 0 });
    await clock.advance(MIN_INTERVAL_MS);
    board.turn('c1', true);
    expect(shown.at(-1)?.goal?.since).toBe(T0 + MIN_INTERVAL_MS);
  });

  it('is gone after a reset', () => {
    const { board } = rig();
    board.goal('c1', GOAL);
    board.reset('c1');
    expect(board.statusOf('c1')).toBeUndefined();
  });
});
