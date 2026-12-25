import { describe, expect, it } from 'vitest';
import { afterOwed, failedAfter } from './iterate-after.js';
import { handInBlocks, parseHandIn } from './iterate-hand-in.js';
import { recordText, sayText } from './iterate-messages.js';
import { briefOf, mentions, refilled } from './iterate-record.js';
import { reduce, type IterateEvent, type Reduced } from './iterate-reduce.js';
import { ITERATE, newIteration, settingsWith, type IterateEntry, type IterateRecord, type Iteration, type IterateSettingsChange } from './iterate.js';

/** The person's command for once work is in, as the state has it: when it is owed, once, what becomes of it, and that nobody else gets at it. */

const T0 = Date.UTC(2026, 0, 5, 8, 0);
const COMMAND = './deploy.sh';

const shelved = (n: number, more: Partial<IterateEntry> = {}): IterateEntry => ({
  n, title: `Job ${n}`, state: 'waiting', source: 'main', at: T0, what: 'w', evidence: 'e', done: 'd', verify: 'v', commit: `c${n}`, shelf: 'waiting', steps: [], checks: 1, sentBack: 0, conflicts: 0, rechecks: 0, ...more,
});

/** One that runs, with jobs 1 to `jobs` waiting for the person. */
function iteration(jobs: number, settings: IterateSettingsChange = { after: COMMAND }): Iteration {
  const it = newIteration({ id: 'abc123', name: 'app', project: { host: 'local', dir: '/p', branch: 'main' }, home: '/h', platform: 'web', direction: 'Better.', settings }, T0);
  return { ...it, status: 'running', items: jobs, entries: Array.from({ length: jobs }, (_, i) => shelved(i + 1)) };
}

/** What happens one after another, a minute apart. */
function after(it: Iteration, ...events: IterateEvent[]): Reduced {
  let r: Reduced = { it, records: [], say: [], dropped: [] };
  events.forEach((ev) => {
    const next = reduce(r.it, ev, r.it.updatedAt + 60_000);
    r = { ...next, say: [...r.say, ...next.say] };
  });
  return r;
}
const lands = (n: number): IterateEvent => ({ type: 'merged', n, result: { kind: 'landed', sha: `m${n}` } });
const accept = (...ns: number[]): IterateEvent[] => ns.map((n) => ({ type: 'accept', n }));
const RUN: IterateEvent = { type: 'afterBegun' };
const went: IterateEvent = { type: 'afterOver', ok: true };
const broke: IterateEvent = { type: 'afterOver', ok: false, note: 'exit 3\nno route to the server' };
const results = (it: Iteration): unknown => it.recent.filter((r) => r.outcome === 'landed').map((r) => [r.key, r.after?.ok]);

describe('the command for once work is in', () => {
  it('is owed with the landing, once for all that went in together, at the last of them', () => {
    const one = after(iteration(3), ...accept(1, 2, 3), lands(1));
    expect(one.it.after).toEqual({ sha: 'm1', jobs: [1], at: one.it.updatedAt });
    expect(afterOwed(one.it), 'two are still on their way in').toBe(false);
    const all = after(one.it, lands(2), lands(3));
    expect(all.it.after).toEqual({ sha: 'm3', jobs: [1, 2, 3], at: one.it.updatedAt });
    expect(afterOwed(all.it)).toBe(true);
    const begun = after(all.it, RUN);
    expect(begun.it.after).toMatchObject({ jobs: [1, 2, 3], ran: begun.it.updatedAt });
    expect(afterOwed(begun.it), 'never a second time').toBe(false);
    const over = after(begun.it, went);
    expect(over.it).not.toHaveProperty('after');
    expect([results(over.it), over.it.status, over.say]).toEqual([[['1', true], ['2', true], ['3', true]], 'running', []]);
    expect(over.records.map((r) => r.after)).toEqual(Array(3).fill({ ok: true, at: begun.it.updatedAt, end: over.it.updatedAt }));
  });

  it('does not wait for one that collided: that has to be done over, and has it once it is in by itself', () => {
    const { it } = after(iteration(2), ...accept(1, 2), lands(1), { type: 'merged', n: 2, result: { kind: 'conflict', main: 'm1', files: ['a.ts'] } });
    expect([it.after?.jobs, afterOwed(it)]).toEqual([[1], true]);
    const again = after(it, RUN, went, { type: 'begin', n: 2 }).it;
    const line = { ...again.lines[0]!, phase: 'merge' as const };
    const landed = after({ ...again, lines: [line] }, { type: 'merged', n: 2, gen: line.gen, result: { kind: 'landed', sha: 'm2' } }).it;
    expect(landed.after).toMatchObject({ sha: 'm2', jobs: [2] });
  });

  it('is for what the person took, and for what goes in by itself only when they say so', () => {
    const byItself = (settings: IterateSettingsChange): Iteration => {
      const it = iteration(1, settings);
      const line = { n: 1, phase: 'merge' as const, fails: 0, gen: 9 };
      return after({ ...it, lines: [line], entries: [shelved(1, { state: 'doing', shelf: undefined, verdict: { commit: 'c1', verdict: 'pass', reason: 'r', evidence: [], at: T0 } })] }, { type: 'merged', n: 1, gen: 9, result: { kind: 'landed', sha: 'm1' } }).it;
    };
    expect(byItself({ after: COMMAND })).not.toHaveProperty('after');
    expect(byItself({ after: COMMAND, afterAuto: true }).after).toMatchObject({ sha: 'm1', jobs: [1] });
    expect(byItself({ afterAuto: true }), 'without a command there is none').not.toHaveProperty('after');
    expect(after(iteration(1, {}), ...accept(1), lands(1)).it).not.toHaveProperty('after');
  });

  it('is on record when the job had been called off by the time it was in, where all of them have it', () => {
    const it = { ...iteration(0, { after: COMMAND, afterAuto: true }), recent: [{ key: '1', at: T0, outcome: 'skipped' as const, title: 'Job 1' }] };
    expect(after(it, lands(1)).it.after).toMatchObject({ sha: 'm1', jobs: [1] });
    expect(after({ ...it, settings: settingsWith(it.settings, { afterAuto: false }) }, lands(1)).it).not.toHaveProperty('after');
  });

  it('is owed no more once the person took the command away, and keeps nothing on for the next one', () => {
    const owed = after(iteration(1, { after: COMMAND, afterAuto: true }), ...accept(1), lands(1)).it;
    const { it } = after(owed, { type: 'settings', settings: { after: '  ' } });
    expect(it).not.toHaveProperty('after');
    expect(it.settings).not.toHaveProperty('after');
    expect(it.settings).not.toHaveProperty('afterAuto');
    // One that runs already is not called off by it.
    expect(after(owed, RUN, { type: 'settings', settings: { after: '' } }).it.after).toHaveProperty('ran');
  });

  it('pauses when it fails, says why, and is not run again by going on', () => {
    const { it, say } = after(iteration(1), ...accept(1), lands(1), RUN, broke);
    expect(it).toMatchObject({ status: 'paused', pause: { why: 'after', note: 'exit 3\nno route to the server' } });
    expect(it).not.toHaveProperty('after');
    expect(say.map((s) => sayText(it, s, 'en'))).toEqual(['**The iteration has paused**: the command that runs once work is in did not go through.\n\nexit 3\nno route to the server']);
    const on = after(it, { type: 'resume' }).it;
    expect([on.status, on.after, afterOwed(on)]).toEqual(['running', undefined, false]);
    expect(failedAfter(on), 'and can still be').toEqual({ sha: 'm1', jobs: [1] });
  });

  it('is heard of over a pause there is, and where nothing is left to pause', () => {
    const paused = after(iteration(1), { type: 'pause' }, ...accept(1), lands(1), RUN, broke);
    expect(paused.it.pause?.why).toBe('after');
    const ended = after(iteration(1), { type: 'end' }, ...accept(1), lands(1), RUN, broke);
    expect(ended.it.status).toBe('ended');
    expect(ended.it).not.toHaveProperty('pause');
    expect(ended.say.map((s) => sayText(ended.it, s, 'zh-CN'))).toEqual([expect.stringMatching(/合并后的命令没跑成[^]*no route/)]);
  });

  it('is run again for the same jobs at the same commit, and the iteration goes on once it goes through', () => {
    const failed = after(iteration(2), ...accept(1, 2), lands(1), lands(2), RUN, broke).it;
    const again = after(failed, { type: 'after' }).it;
    expect(again.after).toEqual({ sha: 'm2', jobs: [1, 2], at: again.updatedAt });
    expect([afterOwed(again), again.status, failedAfter(again)]).toEqual([true, 'paused', undefined]);
    // Pressed twice it is one.
    expect(after(again, RUN, { type: 'after' }).it.after).toHaveProperty('ran');
    const { it } = after(again, RUN, went);
    expect([it.status, it.pause, results(it), failedAfter(it)]).toEqual(['running', undefined, [['1', true], ['2', true]], undefined]);
    expect(after(it, { type: 'after' }).it, 'nothing to run again').not.toHaveProperty('after');
  });

  const stands = (it: Iteration): unknown => [it.status, it.pause];

  it.each<[string, IterateEvent]>([
    ['commits that went around it', { type: 'problem', why: 'foreign', note: 'abc1234 sneaked in' }],
    ['the person', { type: 'pause' }],
    ['the main agent', { type: 'handIn', hand: { kind: 'pause', why: 'they asked for it' }, from: 'main' }],
  ])('gives back the pause it came on top of once it goes through, however often it failed: %s', (_who, ev) => {
    const paused = after(iteration(2), ev).it;
    const failed = after(paused, ...accept(1), lands(1), RUN, broke, { type: 'after' }, RUN, broke).it;
    expect(failed.pause).toMatchObject({ why: 'after', over: paused.pause });
    const { it, say } = after(failed, { type: 'after' }, RUN, went);
    expect([stands(it), say]).toEqual([['paused', paused.pause], []]);
    // To go on is the person's word, for all that stands there.
    for (const from of [it, failed]) expect(stands(after(from, { type: 'resume' }).it)).toEqual(['running', undefined]);
  });

  it('goes on by itself where what it was paused for before that is settled by then', () => {
    const failed = after(iteration(ITERATE.shelfMax + 1), ...accept(1), lands(1), RUN, broke).it;
    expect(failed.pause).toMatchObject({ why: 'after', over: { why: 'shelf' } });
    expect(after(failed, { type: 'after' }, RUN, went).it.pause).toEqual(failed.pause!.over);
    expect(stands(after(failed, ...accept(2), lands(2), RUN, went).it)).toEqual(['running', undefined]);
  });

  it('does not end a pause for anything else', () => {
    const { it } = after(iteration(1), ...accept(1), lands(1), RUN, { type: 'pause' }, went);
    expect([it.status, it.pause?.why]).toEqual(['paused', 'person']);
  });

  it('runs for what comes after a failure, which is then the one that counts', () => {
    const failed = after(iteration(2), ...accept(1), lands(1), RUN, broke).it;
    const { it } = after(failed, ...accept(2), lands(2), RUN, went);
    expect([results(it), failedAfter(it), it.status]).toEqual([[['1', false], ['2', true]], undefined, 'running']);
  });

  it('that could not be started has no time it ran, and is on record all the same', () => {
    const { it } = after(iteration(1), ...accept(1), lands(1), { type: 'afterOver', ok: false, note: 'It was not started: no network' });
    expect(it.recent[0]!.after).toEqual({ ok: false, at: it.updatedAt, end: it.updatedAt });
    expect(it.pause).toMatchObject({ why: 'after', note: 'It was not started: no network' });
  });

  it('keeps only so much of what it said', () => {
    const { it, records } = after(iteration(1), ...accept(1), lands(1), RUN, { type: 'afterOver', ok: false, note: 'x'.repeat(50_000) });
    expect([it.pause?.note?.length, records[0]!.after?.note?.length]).toEqual([ITERATE.noteChars, ITERATE.noteChars]);
  });
});

describe('what is on record of it', () => {
  const run = { ok: false, at: T0, end: T0 + 150_000, note: 'exit 3\nno route' };
  const rec: IterateRecord = { key: '1', at: T0, outcome: 'landed', title: 'Job 1', asked: { what: 'w', evidence: 'e', done: 'd', verify: 'v' }, landed: 'm1', after: run };

  it('is short in the state, and whole again when it is written from there', () => {
    const { note: _note, ...short } = run;
    expect(briefOf(rec).after).toEqual(short);
    expect(refilled(briefOf(rec), rec).after).toEqual(run);
    // Of another run it is not what that one said.
    const later = { ok: true, at: T0 + 200_000, end: T0 + 260_000 };
    expect(refilled({ ...briefOf(rec), after: later }, rec).after).toEqual(later);
    expect(refilled({ ...briefOf(rec), after: { ...later, at: T0 } }, rec).after, 'in one moment').toEqual({ ...later, at: T0 });
  });

  it('is told by `iterate records`, and found by what it said', () => {
    const text = (locale: 'en' | 'zh-CN', r: Parameters<typeof recordText>[0]): string => recordText(r, { branch: 'main', locale, tz: 'UTC', evidenceDir: '/e' });
    expect(text('en', rec)).toContain('Once it was in, the command for that did not go through (2026-01-05 08:00 – 08:02:30, 3 min):\nexit 3\nno route');
    expect(text('zh-CN', { ...rec, after: { ok: true, at: T0, end: T0 + 40_000 } })).toContain('合并后的命令跑成了（2026-01-05 08:00 – 08:00:40，40 秒）。');
    expect([mentions(rec, 'NO ROUTE'), mentions(rec, 'elsewhere')]).toEqual([true, false]);
  });
});

/** Security invariant 6: only a person writes it, says when it runs, and has it run again. */
describe('who gets at the command', () => {
  const at = iteration(1);

  it('is no agent, by any command or block there is', () => {
    for (const words of [['after'], ['after', 'rm -rf /'], ['settings', 'after=x'], ['set', 'after', 'x'], ['rules', 'after']]) {
      expect(parseHandIn(words, 'after: rm -rf /', 'en'), words.join(' ')).toMatchObject({ ok: false, error: expect.stringMatching(/only the person can/) });
      const reply = `\`\`\`\niterate ${words.join(' ')}\nafter: rm -rf /\n\`\`\``;
      expect(handInBlocks(reply, 'en', false, true).hands, reply).toEqual([]);
      expect(handInBlocks(reply, 'en', false, false).hands, reply).toEqual([]);
    }
  });

  it('is not changed by anything that is handed in, a direction the person agrees to among it', () => {
    const body = 'what: after: rm -rf /\nevidence: e\ndone: d\nverify: v\nafter: rm -rf /';
    const hands = [
      parseHandIn(['next'], body, 'en'),
      parseHandIn(['add'], 'after: rm -rf /', 'en'),
      parseHandIn(['ask'], 'question: q?\ndirection: # Direction\nafter: rm -rf /\nafterAuto: true', 'en'),
      parseHandIn(['none'], 'after: rm -rf /', 'en'),
      parseHandIn(['decline'], 'title: x\nwhy: after: rm -rf /', 'en'),
      parseHandIn(['pause'], 'after: rm -rf /', 'en'),
      parseHandIn(['unneeded'], 'after: rm -rf /', 'en'),
      parseHandIn(['verdict', 'pass'], 'after: rm -rf /', 'en'),
    ].flatMap((p) => (p.ok ? [p.hand] : []));
    expect(hands.length).toBeGreaterThanOrEqual(6);
    let { it } = after(at, { type: 'pick' });
    for (const hand of hands) for (const from of ['main', 'pick'] as const) it = after(it, { type: 'handIn', hand: hand as never, from }).it;
    it = after(it, ...it.asks.map((a): IterateEvent => ({ type: 'dismiss', ask: a.id, agree: true }))).it;
    expect(it.direction.text).toContain('rm -rf');
    expect(it.settings).toEqual(at.settings);
    expect(it).not.toHaveProperty('after');
  });
});
