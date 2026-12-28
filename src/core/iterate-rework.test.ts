import { describe, expect, it } from 'vitest';
import { unchecked } from './iterate-check.js';
import { jobCards } from './iterate-cards.js';
import { stepOf } from './iterate-due.js';
import { jobsText } from './iterate-list-text.js';
import { messageFor, recordText, type MessageContext } from './iterate-messages.js';
import { interpretRecord } from './iterate-outcome.js';
import { reduce, type IterateEvent, type MergeResult } from './iterate-reduce.js';
import { ITERATE, jobOf, newIteration, type IterateEntry, type IterateRecord, type Iteration, type IterateSettingsChange, type TakenHandIn } from './iterate.js';

const T0 = Date.UTC(2026, 0, 5, 8, 0);
const PARTS = { what: 'Fix the flaky cache key', evidence: 'src/cache.ts:42', done: 'cache key includes locale', verify: 'run cache test' };
const PROOF = [{ file: '1/1/a.txt', name: 'a.txt', size: 3 }];
const CTX: Omit<MessageContext, 'locale'> = {
  mainDir: '/i/main',
  checkDir: '/i/check',
  evidenceDir: '/i/evidence/1-1',
  itemBranch: 'iterate-1',
  rules: ['AGENTS.md'],
  change: 'c1 Fix it',
};

type SendBackReason = 'redo' | 'broken' | 'conflict' | 'outside';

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
  picks(n?: number, what = PARTS.what): this {
    if (!this.it.pick) this.send({ type: 'pick' });
    const hand: TakenHandIn = { kind: 'next', ...PARTS, what, ...(n !== undefined ? { n } : {}) };
    return this.send({ type: 'handIn', hand });
  }
  begins(n: number, workerTopic = `w-${n}-1`): this {
    this.send({ type: 'begin', n }, { type: 'opened', n, topics: { worker: { channel: 'main', thread: workerTopic } } });
    this.send({ type: 'prepared', gen: this.gen, base: 'b0' });
    return this.send({ type: 'sent', gen: this.gen });
  }
  works(head: string, files = ['src/a.ts'], reply = 'Committed the fix.'): this {
    return this.send({ type: 'ended', role: 'worker', end: { kind: 'done' }, head, files, reply });
  }
  stalls(head: string, reply: string, files = ['src/a.ts']): this {
    for (let i = 0; i <= ITERATE.nudges.worker; i++) {
      this.send({ type: 'ended', role: 'worker', end: { kind: 'done' }, head, files, reply });
      if (i < ITERATE.nudges.worker) this.send({ type: 'sent', gen: this.gen });
    }
    return this;
  }
  verdict(verdict: 'pass' | 'redo', head: string, reason = 'Reason: missing edge case'): this {
    const n = this.it.lines[0]!.n;
    this.send({ type: 'opened', n, topics: { reviewer: { channel: 'main', thread: `r-${n}-${this.it.gens}` } } });
    this.send({ type: 'sent', gen: this.gen });
    return this.send(
      { type: 'handIn', hand: { kind: 'verdict', verdict, reason }, evidence: PROOF },
      { type: 'ended', role: 'reviewer', end: { kind: 'done' }, head },
    );
  }
  merges(result: MergeResult): this {
    const n = this.it.lines[0]!.n;
    const { gen } = this;
    return this.send({ type: 'merging', n, gen }, { type: 'merged', n, gen, result });
  }
  get gen(): number {
    return this.it.lines[0]!.gen;
  }
  /** Finish prepare, open a new worker topic, and mark the fresh turn sent. */
  freshReady(n = 1, workerTopic = `w-${n}-2`, base = 'b1'): this {
    this.send({ type: 'prepared', gen: this.gen, base }, { type: 'opened', n, topics: { worker: { channel: 'main', thread: workerTopic } } });
    return this.send({ type: 'sent', gen: this.gen });
  }
  /** Bring job 1 to an active in-flight rework for `reason` with commit `c1`. */
  toRework(reason: SendBackReason): { reasonText: string } {
    this.picks().begins(1);
    if (reason === 'outside') {
      this.works('c1', ['forbidden/x.ts']);
      this.send({ type: 'sent', gen: this.gen });
      return { reasonText: 'forbidden/x.ts' };
    }
    this.works('c1');
    if (reason === 'redo') {
      this.verdict('redo', 'c1', 'Reason: cache key misses region');
      this.send({ type: 'sent', gen: this.gen });
      return { reasonText: 'cache key misses region' };
    }
    this.verdict('pass', 'c1', 'Reason: looks good');
    if (reason === 'broken') {
      this.merges({ kind: 'broken', main: 'b0', output: 'FAIL src/cache.test.ts' });
      this.send({ type: 'sent', gen: this.gen });
      return { reasonText: 'FAIL src/cache.test.ts' };
    }
    this.merges({ kind: 'conflict', main: 'b1', files: ['src/a.ts'] });
    this.send({ type: 'sent', gen: this.gen });
    return { reasonText: 'src/a.ts' };
  }
}

describe('rework stalled with existing commit', () => {
  for (const reason of ['redo', 'broken', 'conflict', 'outside'] as const) {
    describe(`send-back reason: ${reason}`, () => {
      const settings: IterateSettingsChange = reason === 'outside' ? { only: ['src'] } : {};

      it('switches once to a fresh worker conversation with clean prepare, full task + reason, without prior reply', () => {
        const loop = new Loop(settings);
        const { reasonText } = loop.toRework(reason);
        const priorReply = 'I got confused and left half-baked thoughts here.';

        loop.stalls('c1', priorReply, reason === 'outside' ? ['forbidden/x.ts'] : ['src/a.ts']);

        const item = jobOf(loop.it, 1)!;
        expect(item.state).toBe('doing');
        expect(item.commit).toBe('c1');
        expect(item.rework).toBe(reason);
        expect(item.restarted).toBe(true);
        expect(loop.it.over ?? []).toHaveLength(0);
        expect(loop.it.lines[0]?.phase).toBe('prepare');
        expect(item.topics?.worker).toBeUndefined();
        expect(item.priorTopics?.some((p) => p.id === 'w-1-1' && p.role === 'worker')).toBe(true);
        expect(loop.it.gone?.some((g) => g.at.thread === 'w-1-1')).toBe(true);
        // Prior reply stays in the cut work step on record.
        const cutWork = item.steps?.filter((s) => s.what === 'work' && s.bad === 'cut').at(-1);
        expect(cutWork?.why).toContain(priorReply);

        // Prepare finishes -> fresh worker turn is due with full requirements + send-back reason, NO prior reply.
        loop.send({ type: 'prepared', gen: loop.gen, base: 'b1' });
        const step = stepOf(loop.it, { now: loop.now }, loop.now);
        expect(step).toMatchObject({ do: 'send', role: 'worker', n: 1, kind: reason, fresh: true });
        for (const locale of ['en', 'zh-CN'] as const) {
          const msg = messageFor(loop.it, { role: 'worker', n: 1, kind: reason }, { ...CTX, locale });
          expect(msg).toContain(PARTS.what);
          expect(msg).toContain(reasonText);
          expect(msg).not.toContain(priorReply);
        }
      });

      it('commits in fresh conversation, passes check and lands as a single completion with priorTopics preserved', () => {
        const loop = new Loop(settings);
        loop.toRework(reason);
        loop.stalls('c1', 'First chat stalled.', reason === 'outside' ? ['forbidden/x.ts'] : ['src/a.ts']);

        loop.freshReady(1, 'w-1-2');
        loop.works('c2', ['src/a.ts'], 'Fixed cleanly in fresh chat.');
        loop.verdict('pass', 'c2', 'Reason: verified');
        loop.merges({ kind: 'landed', sha: 'm2' });

        expect(loop.it.lines).toHaveLength(0);
        expect(loop.it.over).toHaveLength(1);
        expect(loop.it.over![0]!.outcome).toBe('landed');
        const rec = loop.records.get('1')!;
        expect(rec.outcome).toBe('landed');
        expect(rec.topics?.worker).toBe('w-1-2');
        expect(rec.priorTopics?.some((p) => p.id === 'w-1-1' && p.role === 'worker')).toBe(true);
        expect(interpretRecord(rec).countsAsDone).toBe(true);
      });

      it('if fresh conversation also stalls, leaves job in Needs you (blocked) with commit intact and lets next job run', () => {
        const loop = new Loop(settings);
        const { reasonText } = loop.toRework(reason);
        loop.picks(undefined, 'Second independent job');
        loop.stalls('c1', 'First chat stalled.', reason === 'outside' ? ['forbidden/x.ts'] : ['src/a.ts']);

        loop.freshReady(1, 'w-1-2');
        const secondReply = 'Still could not resolve in fresh chat.';
        loop.stalls('c1', secondReply, reason === 'outside' ? ['forbidden/x.ts'] : ['src/a.ts']);

        const item = loop.it.entries.find((e) => e.n === 1)!;
        expect(item.state).toBe('waiting');
        expect(item.shelf).toBe('blocked');
        expect(item.commit).toBe('c1');
        expect(item.note).toContain(reasonText);
        expect(item.note).toContain(secondReply);
        expect(loop.it.lines).toHaveLength(0);
        expect(loop.it.over ?? []).toHaveLength(0);

        // Next job dispatches normally without being blocked by job 1.
        const nextStep = stepOf(loop.it, { now: loop.now }, loop.now);
        expect(nextStep).toMatchObject({ do: 'begin', n: 2 });

        // Card, list, and record stay consistent and never say "nothing was changed" / "没有做出改动".
        const rec = loop.records.get('1')!;
        for (const locale of ['en', 'zh-CN'] as const) {
          const card = jobCards(loop.it, locale).find((c) => c.n === 1)!.text;
          const list = jobsText(loop.it.entries, { facts: { now: loop.now, isDoc: () => false }, branch: 'main', locale, tz: 'UTC' });
          const detail = recordText(rec, { branch: 'main', locale, tz: 'UTC', evidenceDir: '/e' });
          for (const text of [card, list, detail]) {
            expect(text).not.toMatch(/nothing was changed|没有做出改动/i);
          }
        }
        if (reason === 'redo' || reason === 'outside') {
          expect(unchecked(item)).toBe(false);
          expect(interpretRecord(rec).kind).toBe('unverified_blocked');
        }
      });
    });
  }

  it('auto-switches at most once per job even after a later commit is sent back again', () => {
    const loop = new Loop();
    loop.toRework('redo');
    loop.stalls('c1', 'First chat stalled.');
    loop.freshReady(1, 'w-1-2');
    // Fresh chat commits c2, then reviewer sends c2 back again (sentBack = 2).
    loop.works('c2');
    loop.verdict('redo', 'c2', 'Reason: still missing test');
    loop.send({ type: 'sent', gen: loop.gen });
    // Worker stalls again without committing c3 -> must NOT switch a 2nd time; lands in blocked with c2.
    loop.stalls('c2', 'Stalled on second redo.');

    const item = loop.it.entries.find((e) => e.n === 1)!;
    expect(item.state).toBe('waiting');
    expect(item.shelf).toBe('blocked');
    expect(item.commit).toBe('c2');
    expect(item.note).toContain('still missing test');
    expect(item.note).toContain('Stalled on second redo.');
  });

  it('person actions on blocked: accept never merges unverified redo/outside commit directly; back and refuse work', () => {
    // 1. accept on unverified redo -> routes to rework, NOT accepted!
    const redoLoop = new Loop();
    redoLoop.toRework('redo');
    redoLoop.stalls('c1', 's1');
    redoLoop.freshReady(1);
    redoLoop.stalls('c1', 's2');
    redoLoop.send({ type: 'accept', n: 1 });
    const redoItem = redoLoop.it.entries.find((e) => e.n === 1)!;
    expect(redoItem.shelf).toBe('rework');
    expect(redoItem.accepted).toBeUndefined();
    expect(redoItem.rework).toBe('redo');

    // 2. accept on outside -> routes to rework, NOT accepted!
    const outLoop = new Loop({ only: ['src'] });
    outLoop.toRework('outside');
    outLoop.stalls('c1', 's1', ['forbidden/x.ts']);
    outLoop.freshReady(1);
    outLoop.stalls('c1', 's2', ['forbidden/x.ts']);
    outLoop.send({ type: 'accept', n: 1 });
    const outItem = outLoop.it.entries.find((e) => e.n === 1)!;
    expect(outItem.shelf).toBe('rework');
    expect(outItem.accepted).toBeUndefined();
    expect(outItem.rework).toBe('outside');

    // 3. back with feedback -> routes to rework('back')
    const backLoop = new Loop();
    backLoop.toRework('redo');
    backLoop.stalls('c1', 's1');
    backLoop.freshReady(1);
    backLoop.stalls('c1', 's2');
    backLoop.send({ type: 'back', n: 1, text: 'Please include region in key' });
    const backItem = backLoop.it.entries.find((e) => e.n === 1)!;
    expect(backItem.shelf).toBe('rework');
    expect(backItem.rework).toBe('back');
    expect(backItem.passed?.commit).toBe('c1');

    // 4. refuse -> closes as refused
    const refuseLoop = new Loop();
    refuseLoop.toRework('redo');
    refuseLoop.stalls('c1', 's1');
    refuseLoop.freshReady(1);
    refuseLoop.stalls('c1', 's2');
    refuseLoop.send({ type: 'refuse', n: 1, reason: 'No longer needed' });
    expect(jobOf(refuseLoop.it, 1)).toBeUndefined();
    expect(refuseLoop.records.get('1')?.outcome).toBe('refused');
  });

  it('consecutive stalled rework jobs still trigger fruitless slowdown and pause', () => {
    const loop = new Loop();
    const limit = ITERATE.fruitlessMs.length + 1;
    for (let n = 1; n <= limit; n++) {
      loop.picks(undefined, `Job ${n}`);
      loop.begins(n);
      loop.works(`c${n}`);
      loop.verdict('redo', `c${n}`, `Reason: redo ${n}`);
      loop.send({ type: 'sent', gen: loop.gen });
      loop.stalls(`c${n}`, `stall 1 on ${n}`);
      loop.freshReady(n, `w-${n}-2`, 'b0');
      loop.stalls(`c${n}`, `stall 2 on ${n}`);
      if (n === 2) expect(loop.it.slow).toBeDefined();
    }
    expect(loop.it.status).toBe('paused');
    expect(loop.it.pause?.why).toBe('fruitless');
  });

  it('jobs that never committed still end as empty with identical record', () => {
    const loop = new Loop();
    loop.picks().begins(1);
    loop.stalls('b0', 'Did not change anything.');
    expect(jobOf(loop.it, 1)).toBeUndefined();
    expect(loop.records.get('1')?.outcome).toBe('empty');
    expect(loop.it.over?.[0]?.outcome).toBe('empty');
  });
});
