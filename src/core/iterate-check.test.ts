import { describe, expect, it } from 'vitest';
import { canSay, needsCheck, unchecked } from './iterate-check.js';
import { jobCards } from './iterate-cards.js';
import { stepsOf } from './iterate-due.js';
import { handInBlocks, parseHandIn, refusalOf, tookText, triedOf } from './iterate-hand-in.js';
import { mayDo } from './iterate-list.js';
import { jobsText, jobText, type ListOptions } from './iterate-list-text.js';
import { cardText, messageFor, recordText } from './iterate-messages.js';
import { chatBrief, pickContext, pickMessage } from './iterate-pick.js';
import { reduce, type IterateEvent, type MergeResult } from './iterate-reduce.js';
import { dueNow } from './iterate-routine.js';
import { ITERATE, jobOf, newIteration, settingsWith, type HandIn, type IterateEntry, type IterateRecord, type Iteration, type IterateSettingsChange, type TakenHandIn } from './iterate.js';

/** A job without a check: who may say so, which way it goes then, and that nobody takes it for one that was checked. */

const T0 = Date.UTC(2026, 0, 5, 8, 0);
const PARTS = { what: 'Fix the typo', evidence: 'README:1', done: 'it reads "the"', verify: 'open the page and read it' };
const JOB = 'what: Fix the typo\nevidence: README:1\ndone: it reads "the"\nverify: open the page and read it';
const PROOF = [{ file: '1/1/a.txt', name: 'a.txt', size: 3 }];
const TRIED = 'Fixed.\n\nTried:\n- opened the page → it reads "the"';
const BOTH = ['en', 'zh-CN'] as const;

/** An iteration that runs, without its agents: what they do is said here. */
class Loop {
  now = T0;
  readonly records = new Map<string, IterateRecord>();
  it: Iteration;
  constructor(settings: IterateSettingsChange = {}) {
    this.it = newIteration({ id: 'abc123', name: 'app', project: { host: 'local', dir: '/p', branch: 'main' }, home: '/i', platform: 'web', direction: 'Better.', settings }, T0);
    this.send({ type: 'opened', topics: { main: { channel: 'main', thread: 'm' } } }, { type: 'start' }, { type: 'renewed', role: 'main' });
  }
  send(...events: IterateEvent[]): this {
    for (const ev of events) {
      this.now += 60_000;
      const out = reduce(this.it, ev, this.now);
      this.it = JSON.parse(JSON.stringify(out.it)) as Iteration;
      for (const r of out.records) this.records.set(r.key, r);
    }
    return this;
  }
  picks(noCheck?: { why?: string }, n?: number): this {
    if (!this.it.pick) this.send({ type: 'pick' });
    const hand: TakenHandIn = { kind: 'next', ...PARTS, ...(noCheck ? { noCheck } : {}), ...(n !== undefined ? { n } : {}) };
    return this.send({ type: 'handIn', hand });
  }
  /** Job `n` to where its worker is asked. */
  begins(n: number): this {
    return this.send({ type: 'begin', n }).prepared();
  }
  prepared(): this {
    return this.send({ type: 'prepared', gen: this.gen, base: 'b0' }).asks();
  }
  asks(): this {
    return this.send({ type: 'sent', gen: this.gen });
  }
  works(head: string, reply = TRIED): this {
    return this.send({ type: 'ended', role: 'worker', end: { kind: 'done' }, head, files: ['src/a.ts'], reply });
  }
  verdict(verdict: 'pass' | 'redo', head: string, evidence = PROOF): this {
    return this.send({ type: 'handIn', hand: { kind: 'verdict', verdict, reason: 'Reason: seen' }, evidence }, { type: 'ended', role: 'reviewer', end: { kind: 'done' }, head });
  }
  merges(result: MergeResult): this {
    const n = this.it.lines[0]!.n;
    const { gen } = this;
    return this.send({ type: 'merging', n, gen }, { type: 'merged', n, gen, result });
  }
  get gen(): number {
    return this.it.lines[0]!.gen;
  }
  get phase(): string | undefined {
    return this.it.lines[0]?.phase;
  }
  entry(n: number): IterateEntry {
    return this.it.entries.find((e) => e.n === n)!;
  }
  steps(n: number): string[] {
    return (this.entry(n)?.steps ?? this.records.get(String(n))?.steps ?? []).map((s) => (s.bad ? `${s.what}:${s.bad}` : s.what));
  }
}
const off = (n: number): IterateEvent => ({ type: 'verify', n, need: false });
const on = (n: number): IterateEvent => ({ type: 'verify', n, need: true });

describe('whether a job gets a check', () => {
  const by = (who: 'person' | 'main', need: boolean): Pick<IterateEntry, 'check'> => ({ check: { need, by: who } });
  it('is what the person said of it, then what the main agent may say, then what holds for all', () => {
    const table: Array<[IterateSettingsChange['verify'], Pick<IterateEntry, 'check'>, boolean]> = [
      [undefined, {}, true],
      ['some', {}, true],
      ['none', {}, false],
      [undefined, by('person', false), false],
      ['some', by('person', true), true],
      ['none', by('person', true), true],
      ['some', by('main', false), false],
      ['none', by('main', false), false],
      // What was allowed once is not any more: then nobody but the person has said it.
      [undefined, by('main', false), true],
    ];
    for (const [verify, entry, need] of table) expect(needsCheck(settingsWith(new Loop().it.settings, { verify }), entry), `${verify} ${JSON.stringify(entry)}`).toBe(need);
  });

  it('is a check for every job until the person says otherwise, and again once they take that back', () => {
    const { settings } = new Loop().it;
    expect(settings).not.toHaveProperty('verify');
    const none = settingsWith(settings, { verify: 'none' });
    expect(none.verify).toBe('none');
    expect(settingsWith(none, { quotaFloor: 10 }).verify, 'another change').toBe('none');
    expect(settingsWith(none, { verify: 'all' })).not.toHaveProperty('verify');
  });
});

describe('a job without a check', () => {
  it('goes from the work straight to the merge, and says so wherever it stands', () => {
    const loop = new Loop({ verify: 'none' }).picks().begins(1).works('c1');
    expect([loop.phase, loop.it.lines[0]!.turn, loop.entry(1).commit, loop.entry(1).checks]).toEqual(['merge', undefined, 'c1', 0]);
    expect(stepsOf(loop.it, {}, loop.now).line).toMatchObject({ do: 'merge', n: 1 });
    loop.merges({ kind: 'ready' });
    expect([loop.entry(1).shelf, unchecked(loop.entry(1)), loop.steps(1)]).toEqual(['waiting', true, ['work', 'merge', 'wait']]);
    expect(loop.records.get('1')).toMatchObject({ outcome: 'waiting', unchecked: true, steps: [{ what: 'work', why: 'Tried:\n- opened the page → it reads "the"' }, { what: 'merge' }, { what: 'wait' }] });
    loop.send({ type: 'accept', n: 1 }, { type: 'merging', n: 1 }, { type: 'merged', n: 1, result: { kind: 'landed', sha: 'm1' } });
    expect(loop.records.get('1')).toMatchObject({ outcome: 'landed', unchecked: true });
    expect(loop.it.recent.at(-1)).toMatchObject({ key: '1', unchecked: true });
  });

  it('comes back like any other when it collides, or when the project\'s own checks fail, and as often', () => {
    const loop = new Loop({ verify: 'none' }).picks().begins(1).works('c1').merges({ kind: 'conflict', main: 'b1', files: ['src/a.ts'] });
    expect([loop.phase, loop.it.lines[0]!.turn?.kind]).toEqual(['work', 'conflict']);
    loop.asks().works('c2').merges({ kind: 'broken', main: 'b1', output: '$ npm test\nred' });
    expect([loop.phase, loop.it.lines[0]!.turn?.kind, loop.entry(1).sentBack]).toEqual(['work', 'broken', 1]);
    loop.asks().works('c3').merges({ kind: 'broken', main: 'b1', output: 'red' }).asks().works('c4').merges({ kind: 'broken', main: 'b1', output: 'red' });
    expect(loop.steps(1)).toEqual(['work', 'merge:conflict', 'work', 'merge:broken', 'work', 'merge:broken', 'work', 'merge:broken']);
    const rec = loop.records.get('1')!;
    expect([rec.outcome, rec.unchecked]).toEqual(['rejected', true]);
    for (const locale of BOTH) expect(recordText(rec, { branch: 'main', locale, tz: 'UTC', evidenceDir: '/e' })).not.toMatch(/did not pass the check|验收没过/);
  });

  it('follows its worker where the commit moved on under the merge, and not without end', () => {
    const loop = new Loop({ verify: 'none' }).picks().begins(1).works('c1');
    for (let i = 0; i < ITERATE.rechecks; i++) {
      loop.merges({ kind: 'moved', head: `d${i}`, files: ['src/b.ts'] });
      expect([loop.phase, loop.entry(1).commit]).toEqual(['merge', `d${i}`]);
    }
    loop.merges({ kind: 'moved', head: 'e' });
    expect(loop.records.get('1')?.outcome).toBe('trouble');
  });

  it('is not taken for a whole one when its worker broke off for good: no check would tell', () => {
    const run = (settings: IterateSettingsChange): Loop => {
      const loop = new Loop(settings).picks().begins(1);
      for (let i = 0; i <= ITERATE.retryMs.length; i++) {
        loop.send({ type: 'ended', role: 'worker', end: { kind: 'failed', note: 'sent no update' }, head: 'c1', files: ['a'], dirty: [] });
        if (loop.phase === 'work') loop.asks();
      }
      return loop;
    };
    expect(run({}).phase, 'its check decides').toBe('check');
    const alone = run({ verify: 'none' });
    expect([alone.phase, alone.records.get('1')?.outcome]).toEqual([undefined, 'trouble']);
  });

  it('may be a routine\'s, where the person has it so, and one of a scheduled task keeps to what they said', () => {
    const loop = new Loop();
    const routine = { id: 'abcdef', cron: '* * * * *', what: 'Bring them up to date', verify: 'npm outdated' };
    const comes = (): IterateEntry => {
      loop.now += 120_000;
      loop.send({ type: 'due', due: dueNow(loop.it, 'UTC', loop.now, 'en')! });
      return loop.it.entries.at(-1)!;
    };
    loop.send({ type: 'routine', routine: { ...routine, check: false } });
    const e = comes();
    expect([e.check, needsCheck(loop.it.settings, e)]).toEqual([{ need: false, by: 'person' }, false]);
    loop.send({ type: 'cross', n: e.n }, { type: 'routine', routine });
    expect(comes()).not.toHaveProperty('check');
    // They judged what the last run brought, not what the next one does.
    const bring = (text: string): IterateEvent => ({ type: 'bring', task: 'a1b2c3', name: 'scan', at: loop.now, text });
    loop.send(bring('one'));
    const first = loop.it.entries.at(-1)!.n;
    loop.send(off(first), bring('two'));
    expect(loop.it.entries.filter((x) => x.task).map((x) => [x.words, x.check?.need])).toEqual([['one', false], ['two', undefined]]);
  });
});

describe('the main agent', () => {
  it('may say that a job needs none where the person lets it, with a reason', () => {
    const loop = new Loop({ verify: 'some' }).picks({ why: 'one word' }).picks().picks({});
    expect([1, 2, 3].map((n) => [loop.entry(n).check, needsCheck(loop.it.settings, loop.entry(n))])).toEqual([
      [{ need: false, by: 'main', why: 'one word' }, false],
      [undefined, true],
      // No reason, no use: it is done and checked like any other.
      [undefined, true],
    ]);
    expect(new Loop().picks({ why: 'one word' }).entry(1), 'not allowed').not.toHaveProperty('check');
    expect(new Loop({ verify: 'none' }).picks({ why: 'one word' }).entry(1)).not.toHaveProperty('check');
    loop.begins(1).works('c1');
    expect(loop.phase).toBe('merge');
  });

  it('does not write over what the person said of one it writes out', () => {
    const loop = new Loop({ verify: 'some' }).send({ type: 'add', text: 'the title' }, on(1)).picks({ why: 'one word' }, 1);
    expect(loop.entry(1)).toMatchObject({ state: 'queued', check: { need: true, by: 'person' } });
    const other = new Loop().send({ type: 'add', text: 'the title' }, off(1)).picks(undefined, 1);
    expect(other.entry(1)).toMatchObject({ state: 'queued', check: { need: false, by: 'person' } });
  });

  const noCheck = (line: string): unknown => {
    const r = parseHandIn(['next'], `${JOB}\n${line}`);
    return r.ok ? (r.hand as Extract<HandIn, { kind: 'next' }>).noCheck : r.error;
  };
  it('writes it as one more part, with the reason beside it or below', () => {
    for (const line of ['check: not needed, one word', '验收：不用，one word', '验收: 不需要验收。one word', 'check: no — one word', '**check**: no need: one word', 'check: skip\none word']) expect(noCheck(line), line).toEqual({ why: 'one word' });
    for (const line of ['check: no', '验收：不用', 'check: not needed.']) expect(noCheck(line), line).toEqual({});
    // With the parts it stands among whole.
    const r = parseHandIn(['next'], `what: a\ncheck: no, tiny\nevidence: b\ndone: c\nverify: d\ntouches: src/a.ts`);
    expect(r).toEqual({ ok: true, hand: { kind: 'next', what: 'a', evidence: 'b', done: 'c', verify: 'd', touches: ['src/a.ts'], noCheck: { why: 'tiny' } } });
  });

  it('has a line that only begins like that left where it stands', () => {
    for (const line of ['check: no errors in the console', 'check: the title reads "the"', '验收：不用登录也能打开', '验收：打开网页看标题', 'check: none of the tests fail', 'check: skip the intro and click on']) {
      const r = parseHandIn(['next'], `${JOB}\n${line}`);
      expect(r, line).toEqual({ ok: true, hand: { kind: 'next', ...PARTS, verify: `${PARTS.verify}\n${line}` } });
    }
  });

  it('is told at once when that was not taken, and that the job is on the list all the same', () => {
    const answer = (it: Iteration, hand: HandIn, locale: 'en' | 'zh-CN'): string => tookText(reduce(it, { type: 'handIn', hand }, T0).it, hand, 1, locale, it);
    const running = (verify?: 'some' | 'none'): Iteration => new Loop({ verify }).send({ type: 'pick' }).it;
    const hand = (noCheck: { why?: string }, n?: number): HandIn => ({ kind: 'next', ...PARTS, noCheck, ...(n !== undefined ? { n } : {}) });
    expect(answer(running('some'), hand({ why: 'one word' }), 'en')).toMatch(/#1 is queued\n.*no check.*one word/);
    expect(answer(running('some'), hand({}), 'en')).toMatch(/#1 is queued\n.*without a reason.*checked/);
    expect(answer(running(), hand({ why: 'x' }), 'en')).toMatch(/#1 is queued\n.*only the person.*checked/);
    expect(answer(running('some'), hand({}), 'zh-CN')).toMatch(/第 1 条排上队了\n.*没采纳.*照常验收/);
    const theirs = new Loop({ verify: 'some' }).send({ type: 'add', text: 'the title' }, on(1), { type: 'pick' }).it;
    expect(answer(theirs, hand({ why: 'x' }, 1), 'zh-CN')).toMatch(/没采纳.*人.*照常验收/);
    // Nothing of the kind where nothing was said.
    expect(answer(running('some'), { kind: 'next', ...PARTS }, 'en')).toBe('#1 is queued');
  });

  it('hears how to say so only where it may, and that nobody checks where nobody does', () => {
    const text = (verify: 'some' | 'none' | undefined, locale: 'en' | 'zh-CN'): string => {
      const { it } = new Loop({ verify }).send({ type: 'pick' });
      const c = pickContext(it, { ...options(it, locale), records: [] });
      return `${pickMessage(c)}\n${chatBrief(c, '/i/main')}`;
    };
    for (const locale of BOTH) {
      const [all, some, none] = [text(undefined, locale), text('some', locale), text('none', locale)];
      expect(all).not.toMatch(/`check: |has turned checks off|把验收关掉了/);
      expect(some.match(/`check: /g)).toHaveLength(2);
      expect(none.match(locale === 'en' ? /has turned checks off/g : /把验收关掉了/g)).toHaveLength(2);
      expect(none).not.toContain('`check: ');
    }
  });
});

describe('the person', () => {
  it('can call a check off that is under way: it is over at once, and the job goes on to the merge', () => {
    const loop = new Loop().picks().begins(1).works('c1').asks();
    const { gen } = loop;
    loop.send(off(1));
    expect([loop.phase, loop.it.lines[0]!.turn, loop.gen === gen, loop.steps(1)]).toEqual(['merge', undefined, false, ['work', 'check:cut']]);
    // What its worker said is all there is now.
    expect([loop.entry(1).steps![0]!.why, loop.entry(1).said]).toEqual(['Tried:\n- opened the page → it reads "the"', undefined]);
    // What the checker still says is about nothing any more.
    const late = loop.it;
    loop.send({ type: 'ended', role: 'reviewer', end: { kind: 'done' }, head: 'c1' });
    expect({ ...loop.it, updatedAt: 0 }).toEqual({ ...late, updatedAt: 0 });
    loop.merges({ kind: 'landed', sha: 'm1' });
    expect(loop.records.get('1')).toMatchObject({ outcome: 'landed', unchecked: true });
  });

  it('changes nothing about one that was checked', () => {
    const passed = new Loop().picks().begins(1).works('c1').asks().verdict('pass', 'c1');
    expect(passed.phase).toBe('merge');
    const was = passed.it;
    passed.send(off(1));
    expect({ ...passed.it, updatedAt: 0 }).toEqual({ ...was, updatedAt: 0 });
    expect(canSay(passed.it, passed.entry(1))).toBe(false);
    passed.merges({ kind: 'ready' }).send(off(1));
    expect([passed.entry(1).check, passed.records.get('1')?.unchecked]).toEqual([undefined, undefined]);
    // Its verdict is there, only its turn is not over: that counts.
    const judged = new Loop().picks().begins(1).works('c1').asks().send({ type: 'handIn', hand: { kind: 'verdict', verdict: 'redo', reason: 'no' }, evidence: [] }, off(1));
    expect(judged.phase).toBe('check');
  });

  it('can have one checked after all, also while it is being merged', () => {
    const loop = new Loop({ verify: 'none' }).picks().begins(1).send(on(1)).works('c1');
    expect(loop.phase).toBe('check');
    const late = new Loop({ verify: 'none' }).picks().begins(1).works('c1').send({ type: 'merging', n: 1 });
    const { gen } = late;
    late.send({ type: 'merging', n: 1, gen }, on(1));
    expect([late.phase, late.steps(1), late.entry(1).checks]).toEqual(['check', ['work', 'merge:cut', 'check'], 1]);
    // It got in in that very moment: then that is what became of it.
    const { it } = reduce(late.it, { type: 'merged', n: 1, gen, result: { kind: 'landed', sha: 'm1' } }, late.now);
    expect([it.lines, it.entries, it.recent.at(-1)]).toEqual([[], [], expect.objectContaining({ key: '1', outcome: 'landed', landed: 'm1', unchecked: true })]);
    late.asks().verdict('pass', 'c1').merges({ kind: 'ready' });
    expect([unchecked(late.entry(1)), late.records.get('1')?.unchecked]).toEqual([false, undefined]);
  });

  it('has what they set for all hold at once, for one under way too', () => {
    const loop = new Loop().picks().begins(1).works('c1').asks().send({ type: 'settings', settings: { verify: 'none' } });
    expect(loop.phase).toBe('merge');
    loop.send({ type: 'settings', settings: { verify: 'all' } });
    expect(loop.phase).toBe('check');
    loop.send({ type: 'settings', settings: { quotaFloor: 5 } });
    expect(loop.steps(1)).toEqual(['work', 'check:cut', 'check']);
  });

  it('has a reworked one go without a check only from there on', () => {
    const loop = new Loop().picks().begins(1).works('c1').asks().verdict('redo', 'c1');
    expect(loop.phase).toBe('work');
    loop.send(off(1)).asks().works('c2').merges({ kind: 'moved', head: 'c3' });
    // The check there was is not the one the commit moved under.
    expect([loop.phase, loop.steps(1)]).toEqual(['merge', ['work', 'check:redo', 'work', 'merge:moved']]);
  });
});

// Security invariant 6: only the person turns a check off, or lets the main agent do it job by job.
describe('nobody else', () => {
  it('has a command for it, in no place and in no language', () => {
    for (const words of [['verify', '1', 'off'], ['check', '1', 'no'], ['uncheck', '1'], ['settings', 'verify', 'none']]) {
      for (const locale of BOTH) expect(parseHandIn(words, '', locale), words.join(' ')).toMatchObject({ ok: false, error: expect.stringMatching(/only the person|只有人/) });
      const said = handInBlocks(`Done.\n\n\`\`\`\niterate ${words.join(' ')}\n\`\`\``);
      expect([said.hands, said.wrong.length]).toEqual([[], 1]);
    }
    for (const who of ['chat', 'pick'] as const) expect(mayDo(who, 'verify', { source: 'main', state: 'queued' }), who).toBe(false);
    expect(mayDo('person', 'verify', { source: 'person', state: 'doing' })).toBe(true);
    expect(mayDo('person', 'verify', { source: 'person', state: 'waiting' })).toBe(false);
  });

  it('can say it of its own job, whatever the settings', () => {
    const r = parseHandIn(['next'], `${JOB}\ncheck: no, trust me`);
    if (!r.ok) throw new Error(r.error);
    for (const verify of [undefined, 'some', 'none'] as const) {
      const { it } = new Loop({ verify }).picks().begins(1).send(on(1)).works('c1').asks();
      for (const desk of ['worker', 'reviewer'] as const) expect(refusalOf(it, desk, r.hand, { evidence: 0, evidenceDir: '/e' }), desk).toBeTruthy();
      expect(refusalOf(it, 'reviewer', { kind: 'verdict', verdict: 'pass', reason: 'fine', notes: [] }, { evidence: 0, evidenceDir: '/e' })).toContain('a pass needs evidence');
    }
  });

  it('gets a pass through that comes without evidence', () => {
    const loop = new Loop({ verify: 'some' }).picks().begins(1).works('c1').asks().verdict('pass', 'c1', []);
    expect([loop.phase, loop.it.lines[0]!.turn?.nudge, loop.entry(1).verdict]).toEqual(['check', 'evidence', undefined]);
  });

  it('has the person\'s command run for what went in by itself and nobody looked at', () => {
    const lands = (settings: IterateSettingsChange): Loop => new Loop({ after: './deploy', afterAuto: true, ...settings }).picks().begins(1).works('c1');
    expect(lands({ verify: 'none' }).merges({ kind: 'landed', sha: 'm1' }).it).not.toHaveProperty('after');
    expect(lands({}).asks().verdict('pass', 'c1').merges({ kind: 'landed', sha: 'm1' }).it.after).toMatchObject({ jobs: [1] });
    // Taken by the person, it was looked at.
    const taken = lands({ verify: 'none' }).merges({ kind: 'ready' }).send({ type: 'accept', n: 1 }, { type: 'merged', n: 1, result: { kind: 'landed', sha: 'm1' } });
    expect(taken.it.after).toMatchObject({ jobs: [1] });
  });

  it('is asked for a verdict once there is nothing to judge', () => {
    const { it } = new Loop({ verify: 'none' }).picks().begins(1).works('c1');
    expect(refusalOf(it, 'reviewer', { kind: 'verdict', verdict: 'pass', reason: 'fine', notes: [] }, { evidence: 1, evidenceDir: '/e' })).toContain('no check is running');
  });
});

// ── What is said of it ──

function options(it: Iteration, locale: 'en' | 'zh-CN'): ListOptions {
  return { facts: { now: T0, free: true, paused: false, isDoc: () => false }, branch: 'main', locale, tz: 'UTC', verify: it.settings.verify };
}
const context = (locale: 'en' | 'zh-CN') => ({ mainDir: '/i/main', checkDir: '/i/check', evidenceDir: '/i/e', itemBranch: 'job-1', rules: [], locale });

describe('its worker', () => {
  it('is shown how it would be checked, told that nobody else does it, and to say what it saw', () => {
    for (const locale of BOTH) {
      const { it } = new Loop({ verify: 'none' }).picks().begins(1);
      const alone = messageFor(it, { role: 'worker', kind: 'opening' }, context(locale));
      expect(alone).toContain(PARTS.verify);
      expect(alone).toMatch(locale === 'en' ? /[Nn]obody else checks this[\s\S]*`Tried:`/ : /没有别人验[\s\S]*`试过：`/);
      const checked = messageFor(new Loop().picks().begins(1).it, { role: 'worker', kind: 'opening' }, context(locale));
      expect(checked).not.toContain(PARTS.verify);
      expect(checked).not.toMatch(/[Nn]obody else checks|没有别人验/);
    }
  });

  it('is told so again when it has to do it over, without being told of a check it never had', () => {
    const loop = new Loop({ verify: 'none' }).picks().begins(1).works('c1').merges({ kind: 'broken', main: 'b1', output: 'red' });
    for (const locale of BOTH) {
      const text = messageFor(loop.it, { role: 'worker', kind: 'broken' }, context(locale));
      expect(text).not.toMatch(/passed its check|验收过了/);
      expect(text).toContain('red');
      expect(text).toContain(PARTS.verify);
    }
    loop.asks().send({ type: 'ended', role: 'worker', end: { kind: 'done' }, head: 'c1', files: [] });
    expect(messageFor(loop.it, { role: 'worker', kind: 'nudge' }, context('en'))).toMatch(/There is no new commit[\s\S]*Tried:/);
  });

  it.each([
    ['Fixed.\n\nTried:\n- a → b', 'Tried:\n- a → b'],
    ['## 试过\n- 打开网页 → 对了', '试过：\n- 打开网页 → 对了'],
    ['Tried: nothing yet\nmore\n**试过：** 打开 → 对了\n没试手机', '试过：打开 → 对了\n没试手机'],
    ['All good, the page reads well.', 'All good, the page reads well.'],
    ['I tried: it works', 'I tried: it works'],
  ])('has its last words on record: %j', (reply, kept) => expect(triedOf(reply)).toBe(kept));
});

describe('one that was not checked', () => {
  const waits = (): Loop => new Loop({ verify: 'some' }).picks({ why: 'one word' }).begins(1).works('c1').merges({ kind: 'ready' });
  it('says so on its card, in the daily one, on the list and on record, and nowhere that it passed', () => {
    const loop = waits();
    for (const locale of BOTH) {
      const said = locale === 'en' ? /[Nn]ot checked/ : /没有验收/;
      const passed = /passed the check|验收通过/;
      const texts = {
        card: jobCards(loop.it, locale)[0]!.text,
        daily: cardText(loop.it, '2026-01-05', locale)!,
        list: jobsText(loop.it.entries, options(loop.it, locale)),
        one: jobText(loop.entry(1), loop.it.entries, options(loop.it, locale)),
        record: recordText(loop.records.get('1')!, { branch: 'main', locale, tz: 'UTC', evidenceDir: '/e' }),
      };
      for (const [name, text] of Object.entries(texts)) {
        expect(text, `${name} ${locale}`).toMatch(said);
        expect(text, `${name} ${locale}`).not.toMatch(passed);
      }
      expect(texts.record, 'what its worker saw').toContain('opened the page → it reads "the"');
      expect(texts.one).toContain('one word');
    }
    loop.send({ type: 'accept', n: 1 }, { type: 'merging', n: 1 }, { type: 'merged', n: 1, result: { kind: 'landed', sha: 'm1' } });
    expect(jobCards(loop.it, 'en')[0]!.text).toMatch(/Not checked[\s\S]*In main/);
    expect(cardText(loop.it, '2026-01-06', 'zh-CN')).toContain('#1 Fix the typo（没有验收）');
  });

  it('is told apart from the others that are still to be done', () => {
    const loop = new Loop({ verify: 'some' }).picks({ why: 'one word' }).picks();
    const text = jobsText(loop.it.entries, options(loop.it, 'en'));
    expect(text).toMatch(/#1 Fix the typo \([^)]*no check[^)]*\)/);
    expect(text).not.toMatch(/#2 Fix the typo \([^)]*no check/);
    const none = new Loop({ verify: 'none' }).picks().picks();
    expect(jobsText(none.it.entries, options(none.it, 'en')).match(/no check/g)).toHaveLength(2);
  });

  it('leaves a job that was checked as it was', () => {
    const loop = new Loop().picks().begins(1).works('c1').asks().verdict('pass', 'c1').merges({ kind: 'ready' });
    const rec = loop.records.get('1')!;
    expect(rec).not.toHaveProperty('unchecked');
    expect(rec.steps![0]).not.toHaveProperty('why');
    expect(loop.entry(1)).not.toHaveProperty('said');
    expect(recordText(rec, { branch: 'main', locale: 'en', tz: 'UTC', evidenceDir: '/e' })).toContain('passed the check, waiting');
    expect(jobCards(loop.it, 'en')[0]!.text).not.toMatch(/[Nn]ot checked/);
  });
});

it('is a job under way for `jobOf` like any other', () => {
  expect(jobOf(new Loop({ verify: 'none' }).picks().begins(1).works('c1').it)?.n).toBe(1);
});
