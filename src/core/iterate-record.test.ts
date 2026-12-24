import { describe, expect, it } from 'vitest';
import { newIteration, shelfOf, type TakenHandIn as HandIn, type IterateRecord, type Iteration } from './iterate.js';
import { messageFor, recordsText, recordText, type MessageContext } from './iterate-messages.js';
import { pickContext, pickMessage } from './iterate-pick.js';
import { reduce, type IterateEvent, type MergeResult } from './iterate-reduce.js';
import type { OlderIteration } from './iterate-older.js';
import { asVersion2 } from './iterate.test-helpers.js';

const T0 = Date.UTC(2026, 0, 5, 8, 0, 0);
const MIN = 60_000;
const DONE = { kind: 'done' } as const;

const ASKED = {
  what: 'Show the queue length in the header\nNext to the title, not under it.',
  evidence: 'users ask for it, see notes.md:3',
  done: 'the header shows it',
  verify: 'open the page at 390px\nadd two jobs',
};
const NEXT: HandIn = { kind: 'next', ...ASKED };
/** Longer than what a card and the state keep of a reason, and told from another by its end. */
const LONG = (what: string): string => `Reason: ${what}.\n${'Tried again, and it is still so. '.repeat(200)}\nEnd of ${what}`;

/** A job with its clock and the log, told as the events that make it; every state goes through JSON, as a restart would have it. */
class Job {
  now = T0;
  it: Iteration;
  readonly log = new Map<string, IterateRecord>();
  private head = 0;
  constructor(hand: HandIn = NEXT) {
    this.it = newIteration({ id: 'abc123', name: 'app', project: { host: 'local', dir: '/p', branch: 'main' }, home: '/h', platform: 'web', direction: 'Better.' }, this.now);
    this.send({ type: 'start' }, { type: 'sent', gen: 2 }, { type: 'handIn', hand }, { type: 'ended', role: 'pick', end: DONE }, { type: 'begin', n: 1 });
  }
  /** The state with the job under way and the shelf by name. */
  get flat(): OlderIteration {
    return asVersion2(this.it);
  }
  send(...events: IterateEvent[]): this {
    for (const ev of events) {
      const out = reduce(this.it, ev, this.now);
      this.it = JSON.parse(JSON.stringify(out.it)) as Iteration;
      for (const r of out.records) this.log.set(r.key, JSON.parse(JSON.stringify(r)) as IterateRecord);
    }
    return this;
  }
  after(min: number): this {
    this.now += min * MIN;
    return this;
  }
  asked(): this {
    if (this.flat.phase === 'prepare') this.send({ type: 'prepared', gen: this.flat.gen, base: 'b' });
    return this.send({ type: 'sent', gen: this.flat.gen });
  }
  works(min: number): this {
    return this.asked().after(min).send({ type: 'ended', role: 'worker', end: DONE, head: `c${++this.head}`, files: ['a.ts'] });
  }
  checks(min: number, verdict: 'pass' | 'redo' | 'drop', reason: string): this {
    const evidence = [{ file: '1/1/a.txt', name: 'a.txt', size: 1 }];
    return this.asked()
      .after(min)
      .send({ type: 'handIn', hand: { kind: 'verdict', verdict, reason }, evidence }, { type: 'ended', role: 'reviewer', end: DONE, head: this.flat.item!.commit });
  }
  /** `min` long, of the job on hand or of one the person took. */
  merges(min: number, result: MergeResult): this {
    return this.merging().after(min).send({ type: 'merged', ...this.which(), result });
  }
  merging(): this {
    return this.send({ type: 'merging', ...this.which() });
  }
  private which(): { n: number; gen?: number } {
    return this.flat.item ? { n: this.flat.item.n, gen: this.flat.gen } : { n: 1 };
  }
  get rec(): IterateRecord {
    return this.log.get('1')!;
  }
  /** Each step as `<what> <from>-<to> <bad>`, in minutes since the start. */
  get steps(): string[] {
    const m = (at: number | undefined): string => (at === undefined ? '' : String((at - T0) / MIN));
    return (this.rec.steps ?? []).map((s) => `${s.what} ${m(s.at)}-${m(s.end)} ${s.bad ?? ''}`.trim());
  }
}
const text = (r: IterateRecord, locale: 'en' | 'zh-CN' = 'en'): string => recordText(r, { branch: 'main', locale, tz: 'UTC', evidenceDir: '/e' });

describe('the record of a job', () => {
  it('has what was asked, every step with its times and every reason whole, also once the person took it', () => {
    const [one, two] = [LONG('the button is cut off'), LONG('the number is one behind')];
    const job = new Job().after(1).works(12).checks(5, 'redo', one).works(3).checks(4, 'redo', two).works(2).checks(6, 'pass', 'All of it works.').merges(1, { kind: 'ready' });
    const waiting = ['work 1-13', 'check 13-18 redo', 'work 18-21', 'check 21-25 redo', 'work 25-27', 'check 27-33', 'merge 33-34'];
    expect(job.rec).toMatchObject({ outcome: 'waiting', asked: ASKED });
    expect(job.steps).toEqual([...waiting, 'wait 34-']);
    // Taken after two hours, and merged a while later: the wait is over when they took it.
    job.after(120).send({ type: 'accept', n: 1 }).after(7).merges(2, { kind: 'landed', sha: 'm1' });
    expect(job.rec).toMatchObject({ outcome: 'landed', landed: 'm1', asked: ASKED, sentBack: 2 });
    expect(job.steps).toEqual([...waiting, 'wait 34-154', 'merge 161-163']);
    expect(job.rec.steps!.map((s) => s.why)).toEqual([undefined, one, undefined, two, undefined, 'All of it works.', undefined, undefined, undefined]);
    expect(job.it.recent[0]).toMatchObject({ outcome: 'landed', landed: 'm1' });
  });

  it('has what the person added while it was being done', () => {
    const job = new Job().asked().send({ type: 'said', role: 'worker', text: 'and in the footer' }).after(2).send({ type: 'ended', role: 'worker', end: DONE, head: 'c1', files: ['a.ts'] });
    expect(job.checks(1, 'drop', 'no').rec).toMatchObject({ outcome: 'rejected', asked: { ...ASKED, added: ['and in the footer'] } });
  });

  it('has that whole too, however much and however often, while the agents are sent as much of it as before', () => {
    const says = (text: string): IterateEvent => ({ type: 'said', role: 'worker', text });
    const long = `and in the footer ${'as well '.repeat(300)}the end of it`;
    const job = new Job().asked().send(says(long), ...Array.from({ length: 24 }, (_, i) => says(`more ${i}.`)), says('x'.repeat(20_123)));
    job.after(2).send({ type: 'ended', role: 'worker', end: DONE, head: 'c1', files: ['a.ts'] });
    const sent = messageFor(job.it, { role: 'reviewer', kind: 'opening' }, { locale: 'en', rules: [], checkDir: '/c', evidenceDir: '/e' } as unknown as MessageContext);
    // The latest twenty, of each the first 1,500 characters.
    expect(sent).not.toMatch(/and in the footer|more 4\./);
    expect(sent).toContain('- more 5.\n');
    expect(sent).toContain(`- ${'x'.repeat(1_499)}…\n`);
    expect(job.checks(1, 'drop', 'no').rec.asked!.added).toHaveLength(26);
    expect(text(job.rec)).toContain(`\n- ${long}\n- more 0.\n- more 1.\n`);
    expect(text(job.rec)).toContain(`${'x'.repeat(20_000)}\n[123 more characters were not kept]\n\nSteps`);
    const early = new Job().asked().send(says(long)).after(2).send({ type: 'ended', role: 'worker', end: DONE, head: 'c1', files: ['a.ts'] });
    expect(messageFor(early.it, { role: 'reviewer', kind: 'opening' }, { locale: 'en', rules: [], checkDir: '/c', evidenceDir: '/e' } as unknown as MessageContext)).toContain(`- ${long.slice(0, 1_499)}…\n`);
  });

  it('says when the step ended in which it was called off, whichever that was', () => {
    const off = (job: Job): Job => job.after(3).send({ type: 'skip', reason: 'not now' });
    // Before its agent was asked its copy is made ready, which can take minutes: it is on from when it was due.
    expect(off(new Job()).steps).toEqual(['work 0-3 cut']);
    expect(off(new Job().works(2)).steps).toEqual(['work 0-2', 'check 2-5 cut']);
    expect(off(new Job().works(2).checks(2, 'redo', 'no')).steps).toEqual(['work 0-2', 'check 2-4 redo', 'work 4-7 cut']);
    expect(off(new Job().asked()).steps).toEqual(['work 0-3 cut']);
    expect(off(new Job().works(2).asked()).steps).toEqual(['work 0-2', 'check 2-5 cut']);
    expect(off(new Job().works(2).checks(2, 'redo', 'no').asked()).steps).toEqual(['work 0-2', 'check 2-4 redo', 'work 4-7 cut']);
    expect(off(new Job().works(2).checks(2, 'pass', 'ok').merging()).steps).toEqual(['work 0-2', 'check 2-4', 'merge 4-7 cut']);
    // Between two steps there is none to end.
    expect(off(new Job().works(2).checks(2, 'pass', 'ok')).steps).toEqual(['work 0-2', 'check 2-4']);
    expect(new Job().asked().after(4).send({ type: 'end' }).steps).toEqual(['work 0-4 cut']);
    expect(off(new Job().asked()).rec).toMatchObject({ outcome: 'skipped', note: 'not now', asked: ASKED });
  });

  it('has a rework that never began from when a line took the job up, not from when it was put back', () => {
    const job = new Job().works(1).checks(1, 'pass', 'ok').merges(1, { kind: 'ready' }).send({ type: 'accept', n: 1 }).merges(1, { kind: 'conflict', main: 'm', files: ['a.ts'] });
    job.after(20).send({ type: 'begin', n: 1 });
    expect([job.flat.phase, job.flat.item?.n]).toEqual(['prepare', 1]);
    const due = (job.now - T0) / MIN;
    expect(job.after(3).send({ type: 'skip' }).steps.slice(-2)).toEqual(['merge 3-4 conflict', `work ${due}-${due + 3} cut`]);
  });

  it('is put right when the push was through before the job was called off', () => {
    const job = new Job().works(2).checks(2, 'pass', 'ok').merging();
    const { gen } = job.flat;
    job.after(1).send({ type: 'skip' }, { type: 'merged', n: 1, gen, result: { kind: 'landed', sha: 'm1' } });
    expect(job.rec).toMatchObject({ outcome: 'landed', landed: 'm1' });
    expect(job.steps.at(-1)).toBe('merge 4-5');
  });

  it('has a merge that failed, what it was tried again for, and each wait by itself', () => {
    const output = `$ npm test\n${'1 failed. '.repeat(300)}`;
    const files = Array.from({ length: 80 }, (_, i) => `src/file-${i}.ts`);
    const job = new Job().works(1).checks(1, 'pass', 'ok').merges(2, { kind: 'broken', main: 'm', output });
    job.works(1).checks(1, 'pass', 'ok').merges(1, { kind: 'moved', head: 'x' }).checks(1, 'pass', 'ok').merges(1, { kind: 'conflict', main: 'm', files });
    job.works(1).checks(1, 'pass', 'ok').merges(1, { kind: 'blocked', note: 'dirty' });
    expect(job.steps).toEqual([
      'work 0-1', 'check 1-2', 'merge 2-4 broken',
      'work 4-5', 'check 5-6 moved', 'merge 6-7 moved',
      'check 7-8', 'merge 8-9 conflict',
      'work 9-10', 'check 10-11', 'merge 11-12 blocked', 'wait 12-',
    ]);
    job.after(10).send({ type: 'accept', n: 1 }).merges(1, { kind: 'blocked', note: 'still dirty' });
    job.after(20).send({ type: 'refuse', n: 1, reason: LONG('not like this') });
    expect(job.steps.slice(-4)).toEqual(['merge 11-12 blocked', 'wait 12-22', 'merge 22-23 blocked', 'wait 23-43']);
    expect(job.rec.steps!.filter((s) => s.what === 'merge').map((s) => s.why)).toEqual([output, undefined, files.join(', '), 'dirty', 'still dirty']);
    expect(job.rec).toMatchObject({ outcome: 'refused', note: LONG('not like this') });
  });

  it('goes on through a merge that is tried again, and one that no word of its start came for', () => {
    const job = new Job().works(1).checks(1, 'pass', 'ok').merging().after(1);
    job.send({ type: 'trouble', gen: job.flat.gen, note: 'disk full' }).after(1).merges(1, { kind: 'ready' });
    expect(job.steps.slice(2)).toEqual(['merge 2-5', 'wait 5-']);
    const other = new Job().works(1).checks(1, 'pass', 'ok');
    expect(other.send({ type: 'merged', n: 1, gen: other.flat.gen, result: { kind: 'ready' } }).steps.slice(2)).toEqual(['merge -2', 'wait 2-']);
    // A word that comes late is about nothing that is on.
    const { gen } = new Job().flat;
    expect(new Job().send({ type: 'merging', n: 1, gen }).flat.item!.steps).toEqual([{ what: 'work' }]);
  });

  it('has the wait of a job that an older version put on the shelf', () => {
    const job = new Job().works(1).checks(1, 'pass', 'ok').merges(1, { kind: 'ready' });
    const old = shelfOf(job.it)[0]!;
    old.steps = old.steps!.filter((s) => s.what === 'work' || s.what === 'check');
    expect(job.after(30).send({ type: 'accept', n: 1 }).merges(1, { kind: 'landed', sha: 'm1' }).steps).toEqual(['work 0-1', 'check 1-2', 'wait 3-33', 'merge 33-34']);
  });

  it('says how much of a text was too long to keep', () => {
    const files = Array.from({ length: 3_000 }, (_, i) => `src/file-${i}.ts`);
    const job = new Job().works(1).checks(1, 'pass', 'ok').merges(1, { kind: 'conflict', main: 'm', files });
    job.send({ type: 'skip', reason: 'x' });
    const { why, whyMore } = job.rec.steps![2]!;
    expect(why!.length + whyMore!).toBe(files.join(', ').length);
    expect(text(job.rec)).toContain(`[${whyMore!.toLocaleString('en-US')} more characters were not kept]`);
    expect(text(job.rec, 'zh-CN')).toContain(`［后面还有 ${whyMore!.toLocaleString('en-US')} 个字没有存］`);
  });
});

describe('what the state keeps of it', () => {
  it('has neither the asked nor the reasons on the records and the cards of jobs that are over', () => {
    const job = new Job({ kind: 'next', ...ASKED, verify: LONG('how to check') }).works(1).checks(1, 'redo', LONG('cut off')).works(1).checks(1, 'pass', LONG('it is right')).merges(1, { kind: 'ready' });
    const short = (): string => JSON.stringify([job.it.recent, job.it.over]);
    for (const step of [() => job, () => job.send({ type: 'accept', n: 1 }).merges(1, { kind: 'landed', sha: 'm1' })]) {
      step();
      expect(job.rec).toMatchObject({ asked: { verify: LONG('how to check') }, steps: [{}, { why: LONG('cut off') }, {}, { why: LONG('it is right') }, {}, {}, ...(job.rec.outcome === 'landed' ? [{}] : [])] });
      expect(short()).not.toContain('End of');
      expect(short()).not.toContain('390px');
      expect(short().length).toBeLessThan(3_000);
    }
    // The times are short, and the lists have use for them.
    expect(job.it.recent[0]!.steps![0]).toEqual({ what: 'work', at: T0, end: T0 + MIN });
  });

  it('is told to whoever picks next in one line, as far as that goes', () => {
    const job = new Job().works(1).checks(1, 'drop', LONG('nobody needs it'));
    const told = pickMessage(pickContext(job.it, { locale: 'en', tz: 'UTC', facts: { now: job.now, free: true, paused: false, isDoc: () => false }, records: [...job.log.values()] }));
    expect(told).toContain('- #1 Show the queue length in the header (did not pass the check, thrown away): Reason: nobody needs it.');
    expect(told).toContain('…');
    expect(told).not.toContain('End of');
    expect(job.rec.note).toBe(LONG('nobody needs it'));
  });
});

describe('a record as text', () => {
  const landed = (): Job => {
    const job = new Job().after(1).works(12).checks(5, 'redo', 'Reason: cut off at phone width.\n\nDone: tapped it → nothing');
    return job.works(0.5).checks(72, 'pass', 'All of it works.\nTried twice.').merges(0, { kind: 'ready' }).after(125).send({ type: 'accept', n: 1 }).merges(1, { kind: 'landed', sha: 'm1' });
  };

  it('tells everything about a job, in the order it happened', () => {
    const [head, ...rest] = text(landed().rec).split('\n\n# Asked\n');
    expect(head).toMatch(/^#1 Show the queue length in the header\n\nResult: passed the check and is in main\nWhen: 2026-01-05 11:36:30 \(UTC\)\nCommit: c2\nMerged as: m1\nSent back: 1\nUsed: /);
    expect(rest.join('')).toBe(
      [
        '## What to do\nShow the queue length in the header\nNext to the title, not under it.',
        '## Evidence\nusers ask for it, see notes.md:3',
        '## Right when\nthe header shows it',
        '## How to check it\nopen the page at 390px\nadd two jobs',
        [
          'Steps, times in UTC:',
          '- Work (2026-01-05 08:01 – 08:13, 12 min) ✓',
          '- Check (2026-01-05 08:13 – 08:18, 5 min) ✗ sent back:',
          '  Reason: cut off at phone width.',
          '',
          '  Done: tapped it → nothing',
          '- Rework (2026-01-05 08:18 – 08:18:30, 30 s) ✓',
          '- Check again (2026-01-05 08:18:30 – 09:30:30, 1 h 12 min) ✓',
          '- Merge (2026-01-05 09:30:30 – 09:30:30, 0 s) ✓',
          '- Waiting for the person (2026-01-05 09:30:30 – 11:35:30, 2 h 5 min)',
          '- Merge (2026-01-05 11:35:30 – 11:36:30, 1 min) ✓',
        ].join('\n'),
        'Reason:\nAll of it works.\nTried twice.',
      ].join('\n\n')
    );
  });

  it('does so in Chinese', () => {
    const zh = text(landed().rec, 'zh-CN');
    for (const line of [
      '# 要求\n## 做什么\nShow the queue length in the header\nNext to the title, not under it.',
      '## 怎么验\nopen the page at 390px\nadd two jobs',
      '经过（UTC 时间）：\n- 干活（2026-01-05 08:01 – 08:13，12 分钟） ✓\n- 验收（2026-01-05 08:13 – 08:18，5 分钟） ✗ 退回：\n  Reason: cut off at phone width.',
      '- 再改（2026-01-05 08:18 – 08:18:30，30 秒） ✓',
      '- 等人收（2026-01-05 09:30:30 – 11:35:30，2 小时 5 分钟）\n- 合并（',
      '理由：\nAll of it works.',
    ]) expect(zh).toContain(line);
  });

  it('says a reason once, where it belongs, and since when a job waits', () => {
    const waiting = text(new Job().works(1).checks(1, 'pass', 'All of it works.').merges(1, { kind: 'ready' }).rec);
    expect(waiting).toContain('\n- Waiting for the person (since 2026-01-05 08:03)\n');
    expect(waiting.split('All of it works.')).toHaveLength(2);
    expect(waiting.endsWith('\n\nReason:\nAll of it works.')).toBe(true);
    const dropped = text(new Job().works(1).checks(1, 'drop', 'nobody needs it').rec);
    expect(dropped.endsWith('✗ thrown away:\n  nobody needs it')).toBe(true);
    // What the checker found good is no reason for calling it off.
    const off = text(new Job().works(1).checks(1, 'pass', 'All of it works.').send({ type: 'skip', reason: 'not this week' }).rec);
    expect(off).toContain('✓\n  All of it works.\n\nReason:\nnot this week');
    expect(text(new Job().works(1).checks(1, 'pass', 'All of it works.').send({ type: 'skip' }).rec)).not.toContain('Reason:');
    const cut = text(new Job().after(2).send({ type: 'skip' }).rec);
    expect(cut).toContain('- Work (2026-01-05 08:00 – 08:02, 2 min) ✗ not finished');
    // As a version before this left it: over, and nobody knows since when.
    expect(text({ ...new Job().after(2).send({ type: 'skip' }).rec, steps: [{ what: 'work', end: T0 + 2 * MIN, bad: 'cut' }] })).toContain('- Work (until 2026-01-05 08:02) ✗ not finished');
    const over = new Job().asked();
    over.now = Date.UTC(2026, 0, 6, 9, 0, 0);
    expect(text(over.send({ type: 'skip' }).rec)).toContain('- Work (2026-01-05 08:00 – 2026-01-06 09:00, 25 h 0 min) ✗ not finished');
  });

  it('leaves out what an older record does not have', () => {
    const old: IterateRecord = { key: '7', at: T0, outcome: 'landed', title: 'Old', commit: 'c', landed: 'd' };
    const before = '#7 Old\n\nResult: passed the check and is in main\nWhen: 2026-01-05 08:00 (UTC)\nCommit: c\nMerged as: d\nSent back: 0\nUsed: ';
    expect(text(old)).toBe(`${before}-`);
    // One that has what was used, and no times.
    const spent = { turns: 1, agents: 1 };
    const counted = text({ ...old, picked: spent, steps: [{ what: 'work', spent }, { what: 'check', spent }] });
    expect(counted.startsWith(before)).toBe(true);
    expect(counted).toContain('By step:\n- Pick: agents 1 · turns 1 · tokens - · cost -\n- Work: agents 1');
    expect(counted).not.toMatch(/Steps|Asked|Reason/);
  });

  it('keeps what was used to the steps an agent worked in, and the list as short as it was', () => {
    const { rec } = landed();
    const used = text({ ...rec, picked: { turns: 1, agents: 1 } });
    expect(used).toContain('By step:\n- Pick: agents 1 · turns 1 · tokens - · cost -\n- Work: -\n- Check: -\n- Rework: -\n- Check again: -\nEvidence, in /e');
    expect(recordsText([rec], { branch: 'main', locale: 'en' })).toBe('- #1 Show the queue length in the header (passed the check and is in main)');
  });
});
