import { describe, expect, it } from 'vitest';
import type { Locale } from './i18n/index.js';
import { jobOf, newIteration, outOfPlace, turnOf, type IterateSettings, type Iteration } from './iterate.js';
import { stepOf } from './iterate-due.js';
import { jobCards } from './iterate-cards.js';
import { unchecked } from './iterate-check.js';
import { handInBlocks, parseHandIn } from './iterate-hand-in.js';
import { messageFor, type MessageContext } from './iterate-messages.js';
import { pickContext, pickMessage } from './iterate-pick.js';
import { reduce, type IterateEvent } from './iterate-reduce.js';

/** What a person keeps an iteration to (`settings.only`): a job that changed anything else goes back to its worker. */

const T0 = Date.UTC(2026, 0, 5, 2);
const BASE = 'b'.repeat(40);

class Loop {
  it: Iteration;
  now = T0;
  constructor(settings: Partial<IterateSettings> = { only: ['src/lab', 'src/list.ts'] }) {
    this.it = newIteration({ id: 'abc123', name: 'app', project: { host: 'local', dir: '/p', branch: 'main' }, home: '/h', platform: 'web', direction: 'Better.', settings }, T0);
    const next: IterateEvent = { type: 'handIn', hand: { kind: 'next', what: 'Sort the list', evidence: 'e', done: 'd', verify: 'v' } };
    this.send({ type: 'start' }).sent().send(next).send({ type: 'ended', role: 'pick', end: { kind: 'done' } }).send({ type: 'begin', n: 1 });
    this.send({ type: 'prepared', gen: this.gen, base: BASE });
  }
  get gen(): number {
    return this.it.lines[0]!.gen;
  }
  send(ev: IterateEvent): this {
    this.now += 60_000;
    // A state is what a restart loads: it must survive the disk.
    this.it = JSON.parse(JSON.stringify(reduce(this.it, ev, this.now).it)) as Iteration;
    return this;
  }
  sent(): this {
    const step = stepOf(this.it, {}, this.now);
    if (step.do !== 'send') throw new Error(`nothing to send: ${JSON.stringify(step)}`);
    return this.send({ type: 'sent', gen: step.gen });
  }
  commits(head: string, files: string[]): this {
    return this.sent().send({ type: 'ended', role: 'worker', end: { kind: 'done' }, head, files });
  }
  passes(head: string): this {
    this.sent().send({ type: 'handIn', hand: { kind: 'verdict', verdict: 'pass', reason: 'Seen.' }, evidence: [{ file: '1/1/a.txt', name: 'a.txt', size: 1 }] });
    return this.send({ type: 'ended', role: 'reviewer', end: { kind: 'done' }, head });
  }
  said(kind: 'worker' | 'reviewer', locale: Locale = 'en'): string {
    return messageFor(this.it, { role: kind, kind: turnOf(this.it, kind)!.kind }, { ...CTX, locale });
  }
}
const CTX: MessageContext = { mainDir: '/h/main', checkDir: '/h/check', evidenceDir: '/h/evidence/1-1', itemBranch: 'iterate-1', rules: ['AGENTS.md'], locale: 'en' };

describe('which files are out of place', () => {
  it('goes by the names git has, letter by letter, and by whole names of directories', () => {
    const files = ['src/lab/a.ts', 'src/list.ts', 'src/lab', 'src/laboratory/a.ts', 'src/Lab/a.ts', 'src/list.ts.bak', 'README.md', 'docs/src/lab/a.md'];
    expect(outOfPlace(new Loop().it.settings, files)).toEqual(['src/laboratory/a.ts', 'src/Lab/a.ts', 'src/list.ts.bak', 'README.md', 'docs/src/lab/a.md']);
    expect(outOfPlace(new Loop({}).it.settings, files)).toEqual([]);
  });

  it('is kept as `paths` are, and an emptied list is none', () => {
    const l = new Loop({ only: [' src/lab/ ', './src/lab', '../elsewhere', '*.ts'] });
    expect(l.it.settings.only).toEqual(['src/lab']);
    expect(l.send({ type: 'settings', settings: { quotaFloor: 10 } }).it.settings.only).toEqual(['src/lab']);
    expect(l.send({ type: 'settings', settings: { only: [] } }).it.settings).not.toHaveProperty('only');
  });
});

describe('a job that changed something else', () => {
  it('goes back before anybody checks it, is told which files, and passes once they are as they were', () => {
    const l = new Loop().commits('c1', ['src/lab/a.ts', 'README.md', 'src/b.ts']);
    expect(l.it.lines[0]).toMatchObject({ phase: 'work', turn: { role: 'worker', kind: 'outside', sent: false } });
    expect(jobOf(l.it)).toMatchObject({ commit: 'c1', sentBack: 1, checks: 0, note: 'README.md, src/b.ts' });
    expect(jobOf(l.it)!.steps).toMatchObject([{ what: 'work', bad: 'outside', why: 'README.md, src/b.ts' }, { what: 'work' }]);
    for (const locale of ['en', 'zh-CN'] as const) {
      const text = l.said('worker', locale);
      for (const part of ['README.md, src/b.ts', '`src/lab`, `src/list.ts`', BASE]) expect(text).toContain(part);
      expect(text).not.toMatch(/\{\w+\}/);
      expect(jobCards(l.it, locale)[0]!.text).toContain('README.md, src/b.ts');
    }
    l.commits('c2', ['src/lab/a.ts']);
    expect(l.it.lines[0]).toMatchObject({ phase: 'check' });
    expect(jobOf(l.it)).toMatchObject({ commit: 'c2', checks: 1, sentBack: 1 });
    // Why the files were wrong is nothing to check the job by.
    expect(l.said('reviewer')).not.toContain('sent back last time');
  });

  it('goes back as well when the commit changed under its check, and is given up in the end like any other', () => {
    const l = new Loop().commits('c1', ['src/lab/a.ts']).sent();
    l.send({ type: 'ended', role: 'reviewer', end: { kind: 'done' }, head: 'c2', files: ['src/lab/a.ts', 'x.ts'] });
    expect(l.it.lines[0]).toMatchObject({ phase: 'work', turn: { kind: 'outside' } });
    l.commits('c3', ['x.ts']).commits('c4', ['x.ts']);
    expect(l.it.lines).toEqual([]);
    expect(l.it.recent.at(-1)).toMatchObject({ outcome: 'rejected', note: 'x.ts' });
  });

  it('is not held to what it is not told: without the list, or before the list was there', () => {
    expect(new Loop({}).commits('c1', ['x.ts']).it.lines[0]).toMatchObject({ phase: 'check' });
    const l = new Loop({}).commits('c1', ['x.ts']);
    l.send({ type: 'settings', settings: { only: ['src/lab'] } }).passes('c1');
    expect(l.it.lines[0]).toMatchObject({ phase: 'merge' });
  });
});

describe('a job nobody checks', () => {
  it('goes back for it all the same, is told once more to try it itself, and only then goes to its merge', () => {
    const l = new Loop({ only: ['src/lab'], verify: 'none' }).commits('c1', ['x.ts']);
    expect(l.it.lines[0]).toMatchObject({ phase: 'work', turn: { kind: 'outside' } });
    for (const locale of ['en', 'zh-CN'] as const) expect(l.said('worker', locale)).toMatch(/x\.ts[^]*(Nobody else checks this|没有别人验)/);
    l.commits('c2', ['src/lab/a.ts']);
    expect(l.it.lines[0]).toMatchObject({ phase: 'merge' });
    expect([jobOf(l.it)!.sentBack, jobOf(l.it)!.checks, unchecked(jobOf(l.it)!)]).toEqual([1, 0, true]);
  });

  it('is not what one is that went back before its check, whatever becomes of that', () => {
    const back = new Loop().commits('c1', ['x.ts']);
    expect(unchecked(jobOf(back.it)!)).toBe(false);
    expect(back.send({ type: 'skip' }).it.recent.at(-1)).not.toHaveProperty('unchecked');
    const lost = new Loop().commits('c1', ['x.ts']).commits('c2', ['x.ts']).commits('c3', ['x.ts']);
    expect(lost.it.recent.at(-1)).toMatchObject({ outcome: 'rejected', note: 'x.ts' });
    expect(lost.it.recent.at(-1)).not.toHaveProperty('unchecked');
    const moved = new Loop().commits('c1', ['src/lab/a.ts']).sent();
    expect(unchecked(jobOf(moved.send({ type: 'ended', role: 'reviewer', end: { kind: 'done' }, head: 'c2', files: ['x.ts'] }).it)!)).toBe(false);
  });
});

describe('who says where changes may be made', () => {
  it('is no agent, by any command or block there is, nor by a direction the person agrees to', () => {
    for (const words of [['only'], ['only', 'src'], ['settings', 'only=src'], ['set', 'only', 'src'], ['rules', 'only']]) {
      const reply = `\`\`\`\niterate ${words.join(' ')}\nonly: src\n\`\`\``;
      expect([parseHandIn(words, 'only: src', 'en').ok, handInBlocks(reply, 'en', false, true).hands, handInBlocks(reply, 'en', false, false).hands], words.join(' ')).toEqual([false, [], []]);
    }
    const l = new Loop();
    const was = l.it.settings;
    const said: Array<[string[], string]> = [
      [['next'], 'what: w\nevidence: e\ndone: d\nverify: v\nonly: src\ntouches: src/'],
      [['add'], 'only: src'],
      [['ask'], 'question: q?\ndirection: # Direction\nonly: src'],
      [['decline'], 'title: x\nwhy: only: src'],
      [['none'], 'only: src'],
    ];
    const hands = said.flatMap(([words, body]) => {
      const p = parseHandIn(words, body, 'en');
      return p.ok ? [p.hand] : [];
    });
    expect(hands.length).toBeGreaterThanOrEqual(4);
    l.send({ type: 'pick' });
    for (const hand of hands) for (const from of ['main', 'pick'] as const) l.send({ type: 'handIn', hand: hand as never, from });
    for (const { id } of l.it.asks) l.send({ type: 'dismiss', ask: id, agree: true });
    expect(l.it.direction.text).toContain('only: src');
    expect(l.it.settings).toEqual(was);
  });
});

describe('who is told where changes may be made', () => {
  const pick = (l: Loop, locale: Locale): string =>
    pickMessage(pickContext(l.it, { facts: { now: T0, free: true, paused: false, isDoc: () => false }, locale, tz: 'UTC', records: [] }));

  it.each(['en', 'zh-CN'] as const)('is whoever picks, does or checks a job, and nobody where there is no such list (%s)', (locale) => {
    const [bound, free] = [new Loop(), new Loop({})];
    const places = '`src/lab`, `src/list.ts`';
    expect([pick(bound, locale), bound.said('worker', locale)].map((t) => t.includes(places))).toEqual([true, true]);
    expect([pick(free, locale), free.said('worker', locale)].map((t) => t.includes(places))).toEqual([false, false]);
    expect(bound.commits('c1', ['src/lab/a.ts']).said('reviewer', locale)).toContain(places);
  });
});

describe('sub-agents of an agent\'s own', () => {
  it.each([
    ['en', /at most 3 at a time/, /no two change the same one/, /only you commit/, /once all of them are done/, /do not wake one that has finished/, /Start no sub-agents/],
    ['zh-CN', /最多同时 3 个/, /两个不改同一个/, /只有你自己提交/, /全部改完再统一构建、测试/, /已经结束的不要再叫醒/, /不开子代理/],
  ] as const)('are for the worker, within limits that are all said, and not for the check (%s)', (locale, ...said) => {
    const none = said[said.length - 1]!;
    const l = new Loop({});
    const work = l.said('worker', locale);
    for (const part of said.slice(0, -1)) expect(work).toMatch(part);
    // One that is proposed on a card waits for the person, and the job with it.
    expect(work).toContain('`fleetherd task-new`');
    expect(work).not.toMatch(none);
    expect(l.commits('c1', ['a.ts']).said('reviewer', locale)).toMatch(none);
  });
});
