import { describe, expect, it } from 'vitest';
import { DEFAULT_ITERATE_SETTINGS, newIteration, settingsFor, settingsWith, type Iteration, type IterateSettingsChange } from './iterate.js';
import { holdsOf, landingOf, stepsOf, waitFacts } from './iterate-due.js';
import { waitOf } from './iterate-list.js';
import { reduce, type IterateEvent } from './iterate-reduce.js';
import { dueNow } from './iterate-routine.js';
import { dailyBudgetStatus, daySpentOf, wholeOf } from './iterate-tally.js';
import { readTyped } from './iterate-typed.js';
import { budgetUntil, nextMidnight } from './iterate-when.js';

const TZ = 'Asia/Shanghai'; // UTC+8
// 2026-06-15 23:30:00 Asia/Shanghai = 2026-06-15T15:30:00Z
const BEFORE_MIDNIGHT = Date.UTC(2026, 5, 15, 15, 30, 0);
// 2026-06-16 00:00:00 Asia/Shanghai = 2026-06-15T16:00:00Z
const NEXT_MIDNIGHT = Date.UTC(2026, 5, 15, 16, 0, 0);
// 2026-06-16 00:05:00 Asia/Shanghai = 2026-06-15T16:05:00Z
const AFTER_MIDNIGHT = Date.UTC(2026, 5, 15, 16, 5, 0);

const tok = (total: number) => ({ total, input: total, cacheRead: 0, cacheWrite: 0, output: 0 });

function running(settings: IterateSettingsChange = {}, now = BEFORE_MIDNIGHT): Iteration {
  let it = newIteration(
    {
      id: 'bgt001',
      name: 'budget-test',
      project: { host: 'local', dir: '/repo', branch: 'main' },
      home: '/home/.fleetherd/iterate/bgt001',
      platform: 'web',
      direction: 'Keep tests green.',
      settings,
    },
    now,
  );
  it = reduce(it, { type: 'start' }, now).it;
  return it;
}

function send(it: Iteration, ev: IterateEvent, now: number): Iteration {
  return reduce(it, ev, now).it;
}

describe('daily token accounting and budget', () => {
  it('buckets turn usage per day in gateway timezone, aligns with TotalSpent, deduplicates unseen turns, and marks incomplete reporting', () => {
    let it = running({ dailyTokenBudget: 1000 });
    // Picking turn
    it = send(it, { type: 'used', role: 'pick', used: { session: 's-pick', opened: true, tokens: tok(300), subagents: 1 }, tz: TZ }, BEFORE_MIDNIGHT);
    // Main topic chat turn
    it = send(it, { type: 'used', role: 'main', used: { session: 's-main', opened: true, tokens: tok(200), subagents: 0 }, tz: TZ }, BEFORE_MIDNIGHT + 1000);
    // Worker turn with partial tokens
    it = send(it, { type: 'used', role: 'worker', used: { session: 's-work', opened: true, tokens: tok(400), tokensShort: true, subagents: 2 }, tz: TZ }, BEFORE_MIDNIGHT + 2000);
    // Duplicate unseen report for s-work must not double count
    it = send(it, { type: 'used', role: 'worker', used: { session: 's-work', subagents: 0, unseen: BEFORE_MIDNIGHT + 1500 }, tz: TZ }, BEFORE_MIDNIGHT + 3000);

    const day1 = daySpentOf(it.spent, '2026-06-15');
    expect(day1).toBeDefined();
    expect(day1!.tokens!.total).toBe(900);
    expect(day1!.tokensShort).toBe(true);
    expect(day1!.turns).toBe(3);
    expect(day1!.agents).toBe(6); // 1+1 + 1 + 1+2
    expect(wholeOf(it.spent!).tokens!.total).toBe(900);

    const status1 = dailyBudgetStatus(it.spent, it.settings.dailyTokenBudget, '2026-06-15');
    expect(status1).toMatchObject({ day: '2026-06-15', limit: 1000, used: 900, incomplete: true, reached: false, over: 0 });

    // Cross midnight in Asia/Shanghai -> new day bucket
    it = send(it, { type: 'used', role: 'reviewer', used: { session: 's-rev', opened: true, tokens: tok(150), subagents: 0 }, tz: TZ }, AFTER_MIDNIGHT);
    const day2 = daySpentOf(it.spent, '2026-06-16');
    expect(day2!.tokens!.total).toBe(150);
    expect(day2!.tokensShort).toBeUndefined();
    expect(wholeOf(it.spent!).tokens!.total).toBe(1050);
  });

  it('defaults dailyTokenBudget to off, allows clearing via null, and preserves it for in-place iterations', () => {
    expect(DEFAULT_ITERATE_SETTINGS.dailyTokenBudget).toBeUndefined();
    const withBudget = settingsWith(DEFAULT_ITERATE_SETTINGS, { dailyTokenBudget: 500_000 });
    expect(withBudget.dailyTokenBudget).toBe(500_000);
    expect(settingsWith(withBudget, { dailyTokenBudget: null }).dailyTokenBudget).toBeUndefined();
    expect(settingsFor({ host: 'local', dir: '/dir' }, withBudget).dailyTokenBudget).toBe(500_000);
  });

  it('blocks new picking, new queued jobs, due scheduled items, and routines once budget is reached, while letting in-flight work finish and tracking excess', () => {
    let it = running({ dailyTokenBudget: 1000, look: { when: 'cron', cron: '30 23 * * *' } }, BEFORE_MIDNIGHT - 120_000);
    // Add a due scheduled item (notBefore <= now) and a routine
    it = send(it, { type: 'add', text: 'Scheduled task', at: BEFORE_MIDNIGHT - 60_000 }, BEFORE_MIDNIGHT);
    // Make it queued
    it.entries[0]!.state = 'queued';
    it.entries[0]!.what = 'Do it';
    it.entries[0]!.evidence = 'e';
    it.entries[0]!.done = 'd';
    it.entries[0]!.verify = 'v';
    // Add a routine due at 23:30
    it = send(
      it,
      { type: 'routine', routine: { id: 'rt0001', cron: '30 23 * * *', what: 'Nightly check', verify: 'run test' } },
      BEFORE_MIDNIGHT - 120_000,
    );
    // Spend 1000 tokens -> reaches budget
    it = send(it, { type: 'used', role: 'worker', used: { session: 's1', opened: true, tokens: tok(1000), subagents: 0 }, tz: TZ }, BEFORE_MIDNIGHT);

    expect(nextMidnight(BEFORE_MIDNIGHT, TZ)).toBe(NEXT_MIDNIGHT);
    expect(budgetUntil(it, TZ, BEFORE_MIDNIGHT)).toBe(NEXT_MIDNIGHT);

    const steps = stepsOf(it, { tz: TZ }, BEFORE_MIDNIGHT);
    expect(steps.line).toEqual({ do: 'wait', why: 'budget', until: NEXT_MIDNIGHT });
    expect(steps.pick).toEqual({ do: 'wait', why: 'budget', until: NEXT_MIDNIGHT });

    // Queued due item is preserved and waits for budget
    expect(it.entries[0]!.state).toBe('queued');
    const wf = waitFacts(it, BEFORE_MIDNIGHT, undefined, TZ);
    expect(waitOf(it.entries[0]!, it.entries, wf)).toEqual({ why: 'budget', until: NEXT_MIDNIGHT });

    // Routine due while over budget is skipped as paused, cron look skipped as paused
    const due = dueNow(it, TZ, BEFORE_MIDNIGHT + 1000, 'en');
    expect(due?.routines[0]).toMatchObject({ id: 'rt0001', skipped: 'paused' });
    expect(due?.look).toMatchObject({ skipped: 'paused' });

    // An in-flight job on a line still proceeds, and its extra tokens count into today's over-limit amount
    it = send(it, { type: 'begin', n: it.entries[0]!.n }, BEFORE_MIDNIGHT);
    const inFlightSteps = stepsOf(it, { tz: TZ }, BEFORE_MIDNIGHT);
    expect(inFlightSteps.line.do).toBe('prepare');

    it = send(it, { type: 'used', role: 'worker', n: it.entries[0]!.n, used: { session: 's2', opened: true, tokens: tok(350), subagents: 0 }, tz: TZ }, BEFORE_MIDNIGHT + 5000);
    expect(dailyBudgetStatus(it.spent, 1000, '2026-06-15')).toMatchObject({ used: 1350, reached: true, over: 350 });
  });

  it('does not block landing accepted jobs, and preserves send-back requirements while waiting for budget', () => {
    let it = running({ dailyTokenBudget: 1000 });
    it = send(it, { type: 'add', text: 'Job 1' }, BEFORE_MIDNIGHT);
    const entry = it.entries[0]!;
    entry.state = 'waiting';
    entry.shelf = 'accepted';
    entry.commit = 'abc123';
    it = send(it, { type: 'used', role: 'worker', used: { session: 's1', opened: true, tokens: tok(1200), subagents: 0 }, tz: TZ }, BEFORE_MIDNIGHT);

    // Accepted job still lands
    expect(landingOf(it, {})?.n).toBe(entry.n);

    // Send back on a waiting item preserves feedback and waits for budget instead of starting immediately
    it.entries[0]!.shelf = 'waiting';
    it = send(it, { type: 'back', n: entry.n, text: 'Please add edge case test' }, BEFORE_MIDNIGHT);
    expect(it.entries[0]!.shelf).toBe('rework');
    expect(it.entries[0]!.rework).toBe('back');
    expect(it.entries[0]!.note).toContain('Please add edge case test');
    const steps = stepsOf(it, { tz: TZ }, BEFORE_MIDNIGHT);
    expect(steps.line).toEqual({ do: 'wait', why: 'budget', until: NEXT_MIDNIGHT });
  });

  it('automatically lifts budget hold after gateway midnight without overriding pause or other holds, and reports all holds', () => {
    let it = running({ dailyTokenBudget: 1000, hours: { from: '09:00', to: '18:00' } });
    it = send(it, { type: 'used', role: 'worker', used: { session: 's1', opened: true, tokens: tok(1000), subagents: 0 }, tz: TZ }, BEFORE_MIDNIGHT);
    it = send(it, { type: 'pause' }, BEFORE_MIDNIGHT);

    const beforeHolds = holdsOf(it, { tz: TZ, quotaUntil: { worker: BEFORE_MIDNIGHT + 3_600_000 } }, BEFORE_MIDNIGHT);
    expect(beforeHolds.map((h) => h.why)).toEqual(expect.arrayContaining(['budget', 'paused', 'hours', 'quota']));

    // After midnight: budget hold clears, but paused + hours + quota still hold
    expect(budgetUntil(it, TZ, AFTER_MIDNIGHT)).toBeUndefined();
    const afterHolds = holdsOf(it, { tz: TZ, quotaUntil: { worker: AFTER_MIDNIGHT + 3_600_000 } }, AFTER_MIDNIGHT);
    expect(afterHolds.map((h) => h.why)).not.toContain('budget');
    expect(afterHolds.map((h) => h.why)).toEqual(expect.arrayContaining(['paused', 'hours', 'quota']));
    expect(stepsOf(it, { tz: TZ }, AFTER_MIDNIGHT).line).toEqual({ do: 'wait', why: 'paused' });
  });

  it('prevents agents from setting or disabling dailyTokenBudget via iterate-typed', () => {
    const it = running({ dailyTokenBudget: 5000 });
    const parsed = readTyped({ 'quota-floor': '10' }, it, 'en');
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.edit.settings).not.toHaveProperty('dailyTokenBudget');
    // Unknown option like daily-token-budget is not in TYPED and has no effect
    const attempt = readTyped({ 'daily-token-budget': '999999' } as Record<string, string>, it, 'en');
    if (attempt.ok) expect(attempt.edit.settings).toBeUndefined();
  });
});
