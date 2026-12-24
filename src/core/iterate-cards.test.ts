import { describe, expect, it } from 'vitest';
import { jobCards } from './iterate-cards.js';
import { newIteration, type Iteration } from './iterate.js';
import { reduce, type IterateEvent, type MergeResult } from './iterate-reduce.js';
import type { OlderIteration } from './iterate-older.js';
import { asVersion2 } from './iterate.test-helpers.js';

const MIN = 60_000;
const DONE = { kind: 'done' } as const;

/** A job with its clock, told as the events that make it. */
class Job {
  now = Date.UTC(2026, 0, 5);
  it: Iteration;
  private head = 0;
  constructor() {
    this.it = newIteration({ id: 'abc123', name: 'app', project: { host: 'local', dir: '/p', branch: 'main' }, home: '/h', platform: 'web', direction: 'Better.' }, this.now);
    this.send({ type: 'opened', topics: { main: { channel: 'main', thread: 'aaaaaaaa' } } }, { type: 'start' }).picks('Say why a run was skipped');
  }
  send(...events: IterateEvent[]): this {
    for (const ev of events) this.it = reduce(this.it, ev, this.now).it;
    return this;
  }
  /** The state with the job under way and the shelf by name. */
  get flat(): OlderIteration {
    return asVersion2(this.it);
  }
  picks(what: string): this {
    return this.send({ type: 'sent', gen: this.flat.gen }, { type: 'handIn', hand: { kind: 'next', what, evidence: 'e', done: 'd', verify: 'v' } }, { type: 'ended', role: 'main', end: DONE });
  }
  opens(role: 'worker' | 'reviewer', thread: string): this {
    return this.send({ type: 'opened', topics: { [role]: { channel: 'main', thread } }, n: this.flat.item!.n });
  }
  /** Asked, and done `min` later. */
  works(min: number): this {
    if (this.flat.phase === 'prepare') this.send({ type: 'prepared', gen: this.flat.gen, base: 'b' });
    this.send({ type: 'sent', gen: this.flat.gen });
    this.now += min * MIN;
    return this.send({ type: 'ended', role: 'worker', end: DONE, head: `c${++this.head}`, files: ['a.ts'] });
  }
  checks(min: number, verdict: 'pass' | 'redo' | 'drop', reason: string): this {
    this.send({ type: 'sent', gen: this.flat.gen });
    this.now += min * MIN;
    const evidence = [{ file: '1/1/a.txt', name: 'a.txt', size: 1 }];
    return this.send({ type: 'handIn', hand: { kind: 'verdict', verdict, reason }, evidence }, { type: 'ended', role: 'reviewer', end: DONE, head: this.flat.item!.commit });
  }
  merges(result: MergeResult): this {
    const n = this.flat.item?.n ?? this.flat.shelf.find((i) => i.shelf === 'accepted')!.n;
    return this.send({ type: 'merged', n, ...(this.flat.item ? { gen: this.flat.gen } : {}), result });
  }
  card(n = 1, locale: 'en' | 'zh-CN' = 'zh-CN'): string {
    return jobCards(this.it, locale).find((c) => c.n === n)?.text ?? '';
  }
}

describe('a job\'s card', () => {
  it('tells what happened to it, one line a stage, and links to where that was', () => {
    const job = new Job();
    expect(job.card()).toBe('**第 1 件 Say why a run was skipped**\n- 干活：进行中');
    job.opens('worker', 'bbbbbbbb').works(12);
    expect(job.card()).toBe('**第 1 件 [Say why a run was skipped](?t=bbbbbbbb)**\n- 干活 ✓ 12 分钟\n- 验收：进行中');
    job.opens('reviewer', 'cccccccc').checks(5, 'redo', 'Reason: 手机宽度下按钮点不到。别的都好。\nDone: 点了 → 没反应 → a.png');
    job.works(0.2).checks(72, 'pass', 'Reason: 都对');
    expect(job.card().split('\n').slice(1)).toEqual([
      '- 干活 ✓ 12 分钟',
      '- [验收](?t=cccccccc) ✗ 退回：手机宽度下按钮点不到',
      '- 再改 ✓ 不到 1 分钟',
      '- [再验](?t=cccccccc) ✓ 1 小时 12 分钟',
      '- 正在合并',
    ]);
    job.merges({ kind: 'ready' });
    expect(job.card().split('\n').at(-1)).toBe('- **等你收**');
    job.send({ type: 'accept', n: 1 });
    expect(job.card().split('\n').at(-1)).toBe('- 你收了，正在合并');
    job.send({ type: 'merged', n: 1, result: { kind: 'landed', sha: 'f' } });
    expect(job.card().split('\n')).toHaveLength(6);
    expect(job.card().split('\n').at(-1)).toBe('- **已进 main**');
    expect(job.card(1, 'en').split('\n').slice(0, 3)).toEqual([
      '**Job 1: [Say why a run was skipped](?t=bbbbbbbb)**',
      '- Work ✓ 12 min',
      '- [Check](?t=cccccccc) ✗ sent back: 手机宽度下按钮点不到',
    ]);
  });

  it('says what stood in the way of the merge, now or after the person took it', () => {
    const job = new Job().works(1).checks(1, 'pass', 'ok').merges({ kind: 'conflict', main: 'm', files: ['src/a.ts', 'b.ts'] });
    expect(job.card().split('\n').slice(-2)).toEqual(['- 合并 ✗ 和 main 上的新改动撞了：src/a.ts, b.ts', '- 再改：进行中']);
    job.works(1).checks(1, 'pass', 'ok').merges({ kind: 'broken', main: 'm', output: '$ npm test\n1 failed. 3 passed.' });
    expect(job.card().split('\n').slice(-2)).toEqual(['- 合并 ✗ 项目自己的检查没过：$ npm test 1 failed. 3 passed.', '- 再改：进行中']);
    job.works(1).checks(1, 'pass', 'ok').merges({ kind: 'moved', head: 'x' });
    expect(job.card().split('\n').slice(-2)).toEqual(['- 再验 ✗ 验到一半，提交变了', '- 再验：进行中']);
    job.checks(1, 'pass', 'ok').merges({ kind: 'blocked', note: '主目录里有没提交的改动' });
    expect(job.card().split('\n').at(-1)).toBe('- **没能进 main，等你处理**：主目录里有没提交的改动');
    job.send({ type: 'accept', n: 1 }).merges({ kind: 'conflict', main: 'm2', files: ['c.ts'] });
    expect(job.card().split('\n').slice(-2)).toEqual(['- 合并 ✗ 和 main 上的新改动撞了：c.ts', '- 你收了，要先再改一次']);
  });

  it('has no line for a merge that went well, was called off or is going on, nor for the wait: how it stands says that', () => {
    const merging = (job: Job): Job => job.send({ type: 'merging', n: 1, ...(job.flat.item ? { gen: job.flat.gen } : {}) });
    const lines = (job: Job): string[] => job.card().split('\n').slice(1);
    const done = ['- 干活 ✓ 1 分钟', '- 验收 ✓ 1 分钟'];
    const job = merging(new Job().works(1).checks(1, 'pass', 'ok'));
    expect(lines(job)).toEqual([...done, '- 正在合并']);
    expect(lines(job.merges({ kind: 'ready' }))).toEqual([...done, '- **等你收**']);
    expect(lines(merging(job.send({ type: 'accept', n: 1 })))).toEqual([...done, '- 你收了，正在合并']);
    expect(lines(job.merges({ kind: 'blocked', note: '有没提交的改动' }))).toEqual([...done, '- **没能进 main，等你处理**：有没提交的改动']);
    expect(lines(merging(job.send({ type: 'accept', n: 1 })).merges({ kind: 'landed', sha: 'f' }))).toEqual([...done, '- **已进 main**']);
    expect(lines(merging(new Job().works(1).checks(1, 'pass', 'ok')).send({ type: 'skip' }))).toEqual([...done, '- 你叫停了']);
    const moved = merging(new Job().works(1).checks(1, 'pass', 'ok')).merges({ kind: 'moved', head: 'x' });
    expect(lines(moved)).toEqual([done[0], '- 验收 ✗ 验到一半，提交变了', '- 再验：进行中']);
  });

  it('is cut where it was, however long the reason on record is', () => {
    const card = (reason: string): string => new Job().works(1).checks(1, 'redo', reason).card();
    const [short, long] = [`没有标点${'啊'.repeat(590)}`, `没有标点${'啊'.repeat(5_000)}`];
    expect(card(long)).toBe(card(short));
    const broken = (output: string): string => new Job().works(1).checks(1, 'pass', 'ok').merges({ kind: 'broken', main: 'm', output }).card();
    // Its beginning is what 600 characters had of it.
    expect(broken(`$ t${' '.repeat(700)}late`)).not.toContain('late');
  });

  it('says how it ended, and why when nothing came of it', () => {
    const last = (job: Job): string[] => job.card().split('\n').slice(-2);
    expect(last(new Job().works(1).checks(1, 'drop', '没有人会遇到。'))).toEqual(['- 验收 ✗ 扔掉：没有人会遇到', '- 没做成：验收没过']);
    expect(last(new Job().send({ type: 'skip', reason: '这周不做' }))).toEqual(['- 干活 ✗ 没做完', '- 你叫停了：这周不做']);
    expect(last(new Job().send({ type: 'skip' })).at(-1)).toBe('- 你叫停了');
    const kept = new Job().works(1).checks(1, 'pass', 'ok').merges({ kind: 'ready' });
    expect(last(kept.send({ type: 'refuse', n: 1, reason: '不要这个颜色' })).at(-1)).toBe('- 你没收：不要这个颜色');
    // In after all: the push was through before it was called off.
    const late = new Job().works(1).checks(1, 'pass', 'ok');
    const { gen } = late.flat;
    late.send({ type: 'skip' }, { type: 'merged', n: 1, gen, result: { kind: 'landed', sha: 'f' } });
    expect(last(late).at(-1)).toBe('- **已进 main**');
  });

  it.each([
    ['unneeded', '- 不用改：现在就是这样', '- Nothing had to be changed: 现在就是这样'],
    ['declined', '- 不做：现在就是这样', '- Not to be done: 现在就是这样'],
  ] as const)('says of one that is %s why', (outcome, zh, en) => {
    const job = new Job();
    job.it = { ...job.it, over: [{ n: 9, title: 't', outcome, note: '现在就是这样。', at: job.now, topics: {}, steps: [] }] };
    expect([job.card(9).split('\n').at(-1), job.card(9, 'en').split('\n').at(-1)]).toEqual([zh, en]);
  });

  it('takes no title apart, and drops the cards of jobs long over', () => {
    const job = new Job();
    for (let n = 2; n <= 14; n++) {
      job.send({ type: 'skip' }, { type: 'sent', gen: job.flat.gen + 1 }, { type: 'ended', role: 'main', end: DONE }).send({ type: 'go' });
      if (job.flat.phase !== 'choose') job.send({ type: 'sent', gen: job.flat.gen }, { type: 'ended', role: 'main', end: DONE }, { type: 'sent', gen: job.flat.gen }, { type: 'ended', role: 'main', end: DONE }, { type: 'go' });
      job.picks(`Fix a[${n}]`);
    }
    expect(jobCards(job.it, 'en').map((c) => c.n)).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
    expect(job.opens('worker', 'dddddddd').card(14, 'en')).toContain('[Fix a(14)](?t=dddddddd)');
  });
});
