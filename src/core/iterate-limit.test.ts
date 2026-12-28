import { describe, expect, it } from 'vitest';
import { newIteration, ITERATE, type Iteration } from './iterate.js';
import { quotaPoolKey, quotaResetAt, stepOf, stepsOf } from './iterate-due.js';
import { messageFor, sayText, type MessageContext } from './iterate-messages.js';
import { reduce, type IterateEvent } from './iterate-reduce.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 11, 28, 8, 0, 0);

function runningWorker(inPlace = false): { it: Iteration; now: number } {
  const now = T0;
  let it = newIteration(
    {
      id: 'lim001',
      name: 'demo',
      project: inPlace ? { host: 'local', dir: '/repo' } : { host: 'local', dir: '/repo', branch: 'main' },
      home: '/home/.fleetherd/iterate/lim001',
      platform: 'web',
    },
    now
  );
  const run = (ev: IterateEvent) => {
    it = reduce(it, ev, now).it;
  };
  run({ type: 'direction', text: 'Improve the project.' });
  run({ type: 'add', job: { what: 'First job', evidence: 'ev', done: 'done', verify: 'check' } });
  run({ type: 'start' });
  run({ type: 'renewed', role: 'main' });
  run({ type: 'begin', n: 1 });
  if (!inPlace) run({ type: 'prepared', gen: it.lines[0]!.gen, base: 'aaa111' });
  run({ type: 'sent', gen: it.lines[0]!.gen, at: now });
  return { it, now };
}

function ctx(locale: 'en' | 'zh-CN'): MessageContext {
  return {
    mainDir: '/work/main',
    checkDir: '/work/check',
    evidenceDir: '/work/ev',
    itemBranch: 'iterate-1',
    rules: [],
    locale,
  };
}

describe('quotaResetAt', () => {
  it('returns the future reset time of an exhausted active pool when fresh and unambiguous', () => {
    expect(quotaResetAt([{ id: 'p5h', remaining: 0, resetsAt: T0 + 3 * HOUR, readAt: T0 - MINUTE }], T0)).toBe(T0 + 3 * HOUR);
    expect(
      quotaResetAt(
        [
          { id: 'p5h', remaining: 0, resetsAt: T0 + 2 * HOUR, readAt: T0 - MINUTE },
          { id: 'pw', remaining: 0, resetsAt: T0 + 2 * DAY, readAt: T0 - MINUTE },
        ],
        T0
      )
    ).toBe(T0 + 2 * DAY);
  });

  it('returns undefined when pools are missing, stale, inactive, not exhausted, or span multiple accounts', () => {
    expect(quotaResetAt([], T0)).toBeUndefined();
    expect(quotaResetAt([{ id: 'p5h', remaining: 0, resetsAt: T0 + HOUR, readAt: T0 - ITERATE.quotaRecheckMs }], T0)).toBeUndefined();
    expect(quotaResetAt([{ id: 'p5h', remaining: 0, active: false, resetsAt: T0 + HOUR, readAt: T0 }], T0)).toBeUndefined();
    expect(quotaResetAt([{ id: 'p5h', remaining: 0.2, resetsAt: T0 + HOUR, readAt: T0 }], T0)).toBeUndefined();
    expect(quotaResetAt([{ id: 'p5h', remaining: 0, resetsAt: T0 - 1, readAt: T0 }], T0)).toBeUndefined();
    expect(
      quotaResetAt(
        [
          { id: 'p5h', remaining: 0, resetsAt: T0 + HOUR, readAt: T0, account: 'alice' },
          { id: 'p5h', remaining: 0.8, resetsAt: T0 + HOUR, readAt: T0, account: 'bob' },
        ],
        T0
      )
    ).toBeUndefined();
    expect(
      quotaResetAt(
        [
          { id: 'p5h', remaining: 0, resetsAt: T0 + HOUR, readAt: T0, accountKey: 'k1' },
          { id: 'p5h', remaining: 0.8, resetsAt: T0 + HOUR, readAt: T0, accountKey: 'k2' },
        ],
        T0
      )
    ).toBeUndefined();
  });
});

describe('quota-limit backoff and 24h pause (R3 step 1)', () => {
  it('retries every 15m for 2h, then hourly, pauses after 24h with <= 35 tries, and resumes cleanly', () => {
    let { it, now } = runningWorker(true);
    const attemptTimes: number[] = [0];
    let pausedSay = undefined as ReturnType<typeof reduce>['say'][number] | undefined;

    for (let i = 0; i < 40; i++) {
      const r = reduce(it, { type: 'ended', role: 'worker', n: 1, end: { kind: 'failed', note: 'out of credits', limit: true } }, now);
      it = r.it;
      if (it.status === 'paused') {
        pausedSay = r.say.find((s) => s.kind === 'paused');
        break;
      }
      const line = it.lines[0]!;
      expect(line.fails).toBe(0);
      expect(line.limit).toMatchObject({ why: 'quota', since: T0, tries: i + 1, until: line.notBefore });
      const wait = stepOf(it, {}, now);
      expect(wait).toEqual({ do: 'wait', why: 'quota', role: 'worker', until: line.notBefore });

      now = line.notBefore!;
      attemptTimes.push((now - T0) / MINUTE);
      const send = stepOf(it, {}, now);
      expect(send.do).toBe('send');
      it = reduce(it, { type: 'sent', gen: line.gen, at: now }, now).it;
    }

    expect(it.status).toBe('paused');
    expect(it.pause?.why).toBe('quota');
    expect(pausedSay).toMatchObject({ kind: 'paused', why: 'quota' });
    expect(sayText(it, pausedSay!, 'en')).toMatch(/quota/i);
    expect(sayText(it, pausedSay!, 'zh-CN')).toContain('额度');
    // 0, 15, 30, 45, 60, 75, 90, 105, 120 (9 tries) + 180..1440 (22 tries) = 31 tries <= 35.
    expect(attemptTimes.slice(0, 11)).toEqual([0, 15, 30, 45, 60, 75, 90, 105, 120, 180, 240]);
    expect(attemptTimes.at(-1)).toBe(24 * 60);
    expect(attemptTimes.length).toBeLessThanOrEqual(35);
    // Original job stays on the line; resuming dispatches it immediately with a fresh timer.
    expect(it.lines[0]?.n).toBe(1);
    expect(stepOf(it, {}, now + HOUR)).toEqual({ do: 'wait', why: 'paused' });

    now += HOUR;
    it = reduce(it, { type: 'resume' }, now).it;
    expect(it.status).toBe('running');
    expect(it.lines[0]?.limit).toBeUndefined();
    expect(it.lines[0]?.notBefore).toBeUndefined();
    expect(stepOf(it, {}, now).do).toBe('send');
  });

  it('waits until a known reset time (even multi-day) without counting that wait toward the 24h cap', () => {
    let { it, now } = runningWorker(true);
    const resetAt = T0 + 3 * DAY;
    it = reduce(it, { type: 'ended', role: 'worker', n: 1, end: { kind: 'failed', note: 'quota', limit: true, resetAt } }, now).it;
    expect(it.status).toBe('running');
    expect(it.lines[0]?.limit).toMatchObject({ why: 'quota', since: T0, tries: 1, until: resetAt, known: true });
    expect(stepOf(it, {}, T0 + 2 * DAY)).toEqual({ do: 'wait', why: 'quota', role: 'worker', until: resetAt });

    // At 3 days, it tries once; if that fails with unknown reset, the 24h unknown-reset clock starts at 0.
    now = resetAt;
    const send = stepOf(it, {}, now);
    expect(send.do).toBe('send');
    it = reduce(it, { type: 'sent', gen: it.lines[0]!.gen, at: now }, now).it;
    it = reduce(it, { type: 'ended', role: 'worker', n: 1, end: { kind: 'failed', note: 'quota', limit: true } }, now).it;
    expect(it.status).toBe('running');
    expect(it.lines[0]?.notBefore).toBe(now + 15 * MINUTE);
  });

  it('reports draftFailed instead of pausing when drafting direction hits the 24h limit cap', () => {
    let now = T0;
    let it = newIteration(
      { id: 'drf001', name: 'draft', project: { host: 'local', dir: '/repo', branch: 'main' }, home: '/h', platform: 'web' },
      now
    );
    it = reduce(it, { type: 'sent', gen: it.gen, at: now }, now).it;
    let draftFailed = false;
    for (let i = 0; i < 40; i++) {
      const r = reduce(it, { type: 'ended', role: 'main', end: { kind: 'failed', note: 'quota', limit: true } }, now);
      it = r.it;
      if (r.say.some((s) => s.kind === 'draftFailed')) {
        draftFailed = true;
        break;
      }
      now = it.notBefore!;
      it = reduce(it, { type: 'sent', gen: it.gen, at: now }, now).it;
    }
    expect(draftFailed).toBe(true);
    expect(it.status).toBe('draft');
    expect(it.turn).toBeUndefined();
    expect(it.limit).toBeUndefined();
  });

  it('clears limit state on skip, go, and ordinary failure, while keeping ordinary 1/5/15m retries', () => {
    const { it: base, now } = runningWorker(true);
    const limited = reduce(base, { type: 'ended', role: 'worker', n: 1, end: { kind: 'failed', note: 'quota', limit: true } }, now).it;
    expect(limited.lines[0]?.limit?.why).toBe('quota');

    const gone = reduce(limited, { type: 'go' }, now).it;
    expect(gone.lines[0]?.limit).toBeUndefined();

    const skipped = reduce(limited, { type: 'skip', n: 1 }, now).it;
    expect(skipped.lines).toHaveLength(0);

    // Ordinary failure after limit clears limit and uses 1m backoff + increments fails.
    const sent = reduce(limited, { type: 'sent', gen: limited.lines[0]!.gen, at: now + 15 * MINUTE }, now + 15 * MINUTE).it;
    const ord = reduce(sent, { type: 'ended', role: 'worker', n: 1, end: { kind: 'failed', note: 'boom' } }, now + 15 * MINUTE).it;
    expect(ord.lines[0]?.limit).toBeUndefined();
    expect(ord.lines[0]?.fails).toBe(1);
    expect(stepOf(ord, {}, now + 15 * MINUTE)).toEqual({ do: 'wait', why: 'retry', role: 'worker', until: now + 16 * MINUTE });
  });

  it('tells the worker to check prior progress and external writes before continuing an interrupted turn', () => {
    for (const inPlace of [false, true]) {
      const { it: base, now } = runningWorker(inPlace);
      const after = reduce(base, { type: 'ended', role: 'worker', n: 1, end: { kind: 'failed', note: 'quota', limit: true } }, now).it;
      const en = messageFor(after, { role: 'worker', n: 1, kind: 'nudge' }, ctx('en'));
      const zh = messageFor(after, { role: 'worker', n: 1, kind: 'nudge' }, ctx('zh-CN'));
      expect(en).toMatch(/check/i);
      expect(en).toMatch(/already|written|writes/i);
      expect(en).toMatch(/from scratch|replay/i);
      expect(zh).toContain('核对');
      expect(zh).toMatch(/写出去|改过/);
      expect(zh).toMatch(/不.*从头|不要从头/);
    }
  });
});

describe('quota-limit pool coordination (R3 step 2 core)', () => {
  it('quotaPoolKey separates agent ids and confirmed accounts, falling back to agent id when account is unknown or ambiguous', () => {
    expect(quotaPoolKey('alpha', [])).toBe('alpha');
    expect(quotaPoolKey('alpha', [{ id: 'p5h', remaining: 0 }])).toBe('alpha');
    expect(quotaPoolKey('alpha', [{ id: 'p5h', remaining: 0, account: 'alice' }])).not.toBe(
      quotaPoolKey('beta', [{ id: 'p5h', remaining: 0, account: 'alice' }])
    );
    expect(quotaPoolKey('alpha', [{ id: 'p5h', remaining: 0, account: 'alice', accountKey: 'ka' }])).not.toBe(
      quotaPoolKey('alpha', [{ id: 'p5h', remaining: 0, account: 'bob', accountKey: 'kb' }])
    );
    expect(
      quotaPoolKey('alpha', [
        { id: 'p5h', remaining: 0, account: 'alice' },
        { id: 'pw', remaining: 0.2, account: 'alice' },
      ])
    ).toBe(quotaPoolKey('alpha', [{ id: 'p5h', remaining: 0, account: 'alice' }]));
    expect(
      quotaPoolKey('alpha', [
        { id: 'p5h', remaining: 0, account: 'alice' },
        { id: 'p5h', remaining: 0.8, account: 'bob' },
      ])
    ).toBe('alpha');
  });

  it('quotaDefer advances waiting limit without incrementing tries, and quotaClear clears only quota wait', () => {
    const started = runningWorker(true);
    let { it } = started;
    const { now } = started;
    it = reduce(it, { type: 'ended', role: 'worker', n: 1, end: { kind: 'failed', note: 'quota', limit: true } }, now).it;
    expect(it.lines[0]?.limit).toMatchObject({ tries: 1, until: now + 15 * MINUTE });

    const deferredAt = now + 15 * MINUTE;
    const nextUntil = deferredAt + 15 * MINUTE;
    it = reduce(it, { type: 'quotaDefer', role: 'worker', n: 1, until: nextUntil }, deferredAt).it;
    expect(it.lines[0]?.notBefore).toBe(nextUntil);
    expect(it.lines[0]?.limit).toMatchObject({ tries: 1, until: nextUntil, since: now, unknownMs: 15 * MINUTE });
    expect(it.lines[0]?.fails).toBe(0);

    it = reduce(it, { type: 'quotaClear', role: 'worker', n: 1 }, deferredAt).it;
    expect(it.lines[0]?.limit).toBeUndefined();
    expect(it.lines[0]?.notBefore).toBeUndefined();
    expect(stepOf(it, {}, deferredAt).do).toBe('send');
  });

  it('supports per-line quotaUntil and quotaBeginUntil so one line can probe while another and new jobs wait', () => {
    const now = T0;
    let it = newIteration(
      { id: 'ml001', name: 'multi', project: { host: 'local', dir: '/repo', branch: 'main' }, home: '/h', platform: 'web' },
      now
    );
    const run = (ev: IterateEvent) => {
      it = reduce(it, ev, now).it;
    };
    run({ type: 'direction', text: 'Work.' });
    run({ type: 'settings', settings: { lines: 2 } });
    run({ type: 'add', job: { what: 'Job 1', evidence: 'e', done: 'd', verify: 'v', touches: ['a.ts'] } });
    run({ type: 'add', job: { what: 'Job 2', evidence: 'e', done: 'd', verify: 'v', touches: ['b.ts'] } });
    run({ type: 'add', job: { what: 'Job 3', evidence: 'e', done: 'd', verify: 'v', touches: ['c.ts'] } });
    run({ type: 'start' });
    run({ type: 'renewed', role: 'main' });
    run({ type: 'begin', n: 1 });
    run({ type: 'prepared', gen: it.lines[0]!.gen, base: 'aaa' });
    run({ type: 'begin', n: 2 });
    run({ type: 'prepared', gen: it.lines[1]!.gen, base: 'aaa' });

    const holdUntil = now + 5 * MINUTE;
    const steps = stepsOf(it, { quotaUntil: { 'worker-2': holdUntil }, quotaBeginUntil: holdUntil }, now);
    expect(steps.line.do).toBe('send');
    expect(steps.beside?.lines[0]?.step).toEqual({ do: 'wait', why: 'quota', role: 'worker', until: holdUntil });

    // With a free line, quotaBeginUntil holds off starting a new queued job while line 1 probes.
    run({ type: 'settings', settings: { lines: 3 } });
    const withFree = stepsOf(it, { quotaUntil: { 'worker-2': holdUntil }, quotaBeginUntil: holdUntil }, now);
    expect(withFree.line.do).toBe('send');
    expect(withFree.beside?.next).toEqual({ do: 'wait', why: 'quota', role: 'worker', until: holdUntil });
  });

  it('preserves owed.limit on an unconfirmed restart interruption (no outcome, no reply, no hand-in)', () => {
    let { it, now } = runningWorker(true);
    it = reduce(it, { type: 'ended', role: 'worker', n: 1, end: { kind: 'failed', note: 'quota', limit: true } }, now).it;
    now += 15 * MINUTE;
    it = reduce(it, { type: 'sent', gen: it.lines[0]!.gen, at: now }, now).it;
    // Simulated restart interruption: end.kind === 'done', no outcome timestamp (`at`), no reply, no hand-in.
    it = reduce(it, { type: 'ended', role: 'worker', n: 1, end: { kind: 'done' }, head: '' }, now + MINUTE).it;
    expect(it.lines[0]?.limit?.why).toBe('quota');
    expect(it.lines[0]?.notBefore).toBeUndefined();
    expect(stepOf(it, {}, now + MINUTE).do).toBe('send');
  });
});
