import { describe, expect, it } from 'vitest';
import { stepsOf, waitFacts } from './iterate-due.js';
import { handInBlock, parseHandIn, refusalOf } from './iterate-hand-in.js';
import { waitOf } from './iterate-list.js';
import { jobCards } from './iterate-cards.js';
import { cardText, messageFor, recordsText, recordText, sayText, type MessageContext } from './iterate-messages.js';
import { reduce, type IterateEvent, type Say } from './iterate-reduce.js';
import { notThere } from './iterate-typed.js';
import { handedAt, inPlace, needsDirection, newIteration, settingsFor, settingsWith, DEFAULT_ITERATE_SETTINGS, type Iteration, type IterateRecord, type IterateSettingsChange } from './iterate.js';

const T0 = Date.UTC(2026, 0, 5, 2, 0, 0);
const HERE = { host: 'local', dir: '/srv/book' };
const CTX: MessageContext = { mainDir: '/srv/book', checkDir: '/srv/book', evidenceDir: '/h/evidence/1-1', itemBranch: '', rules: [], locale: 'en' };

/** An iteration whose jobs are done in the directory itself, and what the daemon does about it, without the daemon. */
class Loop {
  now = T0;
  records: IterateRecord[] = [];
  say: Say[] = [];
  it: Iteration;
  constructor(settings: IterateSettingsChange = {}, direction = '') {
    this.it = newIteration({ id: 'abc123', name: 'book', project: HERE, home: '/h/.fleetherd/iterate/abc123', platform: 'web', settings, direction }, T0);
  }
  send(ev: IterateEvent): this {
    const out = reduce(this.it, ev, ++this.now);
    this.it = JSON.parse(JSON.stringify(out.it)) as Iteration;
    this.records.push(...out.records);
    this.say.push(...out.say);
    return this;
  }
  get steps() {
    return stepsOf(this.it, {}, this.now);
  }
  begin(): this {
    const { line } = this.steps;
    if (line.do !== 'begin') throw new Error(`nothing to begin: ${JSON.stringify(line)}`);
    return this.send({ type: 'begin', n: line.n });
  }
  /** What is due of the job under way goes out. */
  deliver(): string {
    const { line } = this.steps;
    if (line.do !== 'send' || line.role === 'pick') throw new Error(`nothing to send: ${JSON.stringify(line)}`);
    const text = messageFor(this.it, { role: line.role, n: line.n, kind: line.kind }, CTX);
    this.send({ type: 'sent', gen: line.gen });
    return text;
  }
  private get n(): number {
    return this.it.lines[0]!.n;
  }
  private ended(role: 'worker' | 'reviewer', reply = ''): this {
    const job = this.it.entries.find((e) => e.n === this.n)!;
    return this.send({ type: 'ended', role, n: job.n, end: { kind: 'done' }, reply, head: handedAt(job) ?? job.base, files: [], dirty: [] });
  }
  silent(reply = ''): this {
    this.deliver();
    return this.ended('worker', reply);
  }
  done(text = 'written'): this {
    this.deliver();
    return this.send({ type: 'handIn', n: this.n, hand: { kind: 'done', text } }).ended('worker');
  }
  judged(verdict: 'pass' | 'redo' | 'drop', reason = 'seen'): this {
    this.deliver();
    return this.send({ type: 'handIn', n: this.n, hand: { kind: 'verdict', verdict, reason } }).ended('reviewer');
  }
  entry(n: number) {
    return this.it.entries.find((e) => e.n === n);
  }
}

const started = (settings: IterateSettingsChange = {}, ...jobs: string[]): Loop => {
  const l = new Loop(settings).send({ type: 'start' });
  for (const text of jobs) l.send({ type: 'add', text });
  return l;
};

describe('jobs done in the directory itself', () => {
  it('needs no direction, no check and nobody who looks for jobs, unless the person has it otherwise', () => {
    const { it: made } = new Loop();
    expect(inPlace(made)).toBe(true);
    expect(made.settings).toMatchObject({ merge: 'all', verify: 'none', look: { when: 'never' } });
    expect(made.turn).toBeUndefined();
    expect(needsDirection(made)).toBe(false);
    expect(started().it.status).toBe('running');
    // Whoever picks has to have something to go by.
    const looking = new Loop({ look: { when: 'always' } });
    expect(looking.it.turn?.kind).toBe('draft');
    expect(looking.send({ type: 'start' }).it.status).toBe('draft');
  });

  it('does what the person wrote as they wrote it, in order, and the next once the last is handed in', () => {
    const l = started({ rules: { work: 'By the skill for it.' } }, 'Chapter 36', 'Chapter 37');
    expect(l.it.entries.map((e) => [e.title, e.state])).toEqual([['Chapter 36', 'queued'], ['Chapter 37', 'queued']]);
    expect(l.steps.pick).toMatchObject({ do: 'wait' });
    l.begin();
    // Nothing is got ready and nothing merged.
    expect(l.it.lines[0]!.phase).toBe('work');
    const text = l.deliver();
    expect(text).toContain('Chapter 36');
    expect(text).toContain('By the skill for it.');
    expect(text).toContain('fleetherd iterate done');
    expect(text).not.toMatch(/commit|branch|merge|at most three|Evidence|\{\w+\}/);
    l.send({ type: 'handIn', n: 1, hand: { kind: 'done', text: 'in the book' } });
    l.send({ type: 'ended', role: 'worker', n: 1, end: { kind: 'done' }, head: handedAt(l.entry(1)!), files: [], dirty: [] });
    expect(l.records.at(-1)).toMatchObject({ key: '1', outcome: 'landed', unchecked: true, steps: [{ what: 'work', why: 'in the book' }] });
    expect(l.records.at(-1)).not.toHaveProperty('landed');
    expect(l.begin().it.lines[0]!.n).toBe(2);
    expect(l.say).toEqual([]);
  });

  it('waits for the person after each job when they want to look, whatever the next one changes', () => {
    const l = started({ merge: 'ask' }, 'Chapter 36', 'Chapter 37').begin().done();
    expect(l.entry(1)).toMatchObject({ state: 'waiting', shelf: 'waiting' });
    expect(l.say).toEqual([{ kind: 'held', n: 1, title: 'Chapter 36' }]);
    expect(sayText(l.it, l.say[0]!, 'en')).toContain('Job 1 is done and waits for you');
    expect(l.steps.line).toEqual({ do: 'wait', why: 'entry' });
    expect(waitOf(l.entry(2)!, l.it.entries, waitFacts(l.it, l.now, undefined, 'UTC'))).toEqual({ why: 'entry', n: 1 });
    l.send({ type: 'accept', n: 1 });
    expect(l.entry(1)).toBeUndefined();
    expect(l.records.at(-1)).toMatchObject({ key: '1', outcome: 'landed' });
    expect(l.begin().it.lines[0]!.n).toBe(2);
  });

  it('is checked in a conversation of its own when they want that, with what its worker says and no evidence asked for', () => {
    const l = started({ verify: 'all', rules: { check: 'Read it as a reader.' } }, 'Chapter 36').begin().done('chapter:36');
    const text = l.deliver();
    expect(text).toContain('Read it as a reader.');
    expect(text).toContain('chapter:36');
    expect(text).not.toMatch(/playwright|git |evidence directory|commit|\{\w+\}/);
    expect(refusalOf(l.it, 'reviewer', { kind: 'verdict', verdict: 'pass', reason: 'ok', notes: [] }, { evidence: 0, evidenceDir: '/e', n: 1 })).toBeUndefined();
    l.send({ type: 'handIn', n: 1, hand: { kind: 'verdict', verdict: 'redo', reason: 'line 3 is dull' } });
    l.send({ type: 'ended', role: 'reviewer', n: 1, end: { kind: 'done' }, head: handedAt(l.entry(1)!) });
    expect(l.it.lines[0]).toMatchObject({ phase: 'work', turn: { kind: 'redo' } });
    // In the conversation it had.
    expect(l.steps.line).toMatchObject({ do: 'send', role: 'worker', fresh: false });
    l.done('mended');
    expect(l.entry(1)).toMatchObject({ commit: 'hand-in 2', checks: 2 });
    expect(l.judged('pass').records.at(-1)).toMatchObject({ outcome: 'landed' });
    expect(l.records.at(-1)).not.toHaveProperty('unchecked');
  });

  it('is never thrown away: sent back too often, not to be done, never handed in or in trouble, it waits for the person and holds up the rest', () => {
    const often = started({ verify: 'all' }, 'a', 'b').begin();
    for (let i = 0; i < 3; i++) often.done().judged('redo', `still wrong ${i}`);
    const dropped = started({ verify: 'all' }, 'a', 'b').begin().done().judged('drop', 'nobody needs it');
    const silent = started({}, 'a', 'b').begin().silent().silent().silent('the book cannot be reached');
    const broken = started({}, 'a', 'b').begin();
    for (let i = 0; i < 4; i++) {
      broken.now += 60 * 60_000;
      const { line } = broken.steps;
      if (line.do !== 'send') throw new Error(JSON.stringify(line));
      broken.send({ type: 'sent', gen: line.gen }).send({ type: 'ended', role: 'worker', n: 1, end: { kind: 'failed', note: 'the provider is down' }, head: '' });
    }
    for (const [l, why] of [[often, 'still wrong 2'], [dropped, 'nobody needs it'], [silent, 'the book cannot be reached'], [broken, 'the provider is down']] as const) {
      expect(l.entry(1)).toMatchObject({ state: 'waiting', shelf: 'blocked', note: why });
      expect(l.say.at(-1)).toEqual({ kind: 'held', n: 1, title: 'a', note: why });
      expect(l.steps.line).toEqual({ do: 'wait', why: 'entry' });
      expect(l.it.status).toBe('running');
      expect(jobCards(l.it, 'en')[0]!.text).toContain(`Got no further, waiting for you**: ${why}`);
      // They take it as it is, and the next one begins.
      expect(l.send({ type: 'accept', n: 1 }).begin().it.lines[0]!.n).toBe(2);
    }
  });

  it('goes back to its worker with what the person says, in the conversation it had, before anything else', () => {
    const l = started({ merge: 'ask' }, 'a', 'b').begin().done();
    l.send({ type: 'opened', topics: { worker: { channel: 'c', thread: 't1' } }, n: 1 });
    l.send({ type: 'back', n: 1, text: 'a shorter end' });
    expect(l.begin().it.lines[0]!.n).toBe(1);
    expect(l.steps.line).toMatchObject({ do: 'send', kind: 'back', fresh: false });
    const text = l.deliver();
    expect(text).toContain('a shorter end');
    expect(text).toContain('fleetherd iterate done');
    // Silence is no hand-in, though it was handed in before.
    l.send({ type: 'ended', role: 'worker', n: 1, end: { kind: 'done' }, head: handedAt(l.entry(1)!) });
    expect(l.it.lines[0]).toMatchObject({ phase: 'work', turn: { kind: 'nudge' } });
    l.done('shorter');
    expect(l.entry(1)).toMatchObject({ shelf: 'waiting', commit: 'hand-in 2', added: ['a shorter end'] });
  });

  it('is handed in by whoever does it alone, while it is being done, by command or as a block', () => {
    const l = started({ verify: 'all' }, 'a').begin();
    const done = { kind: 'done', text: 'x' } as const;
    const no = (desk: 'worker' | 'reviewer' | 'main'): string | undefined => refusalOf(l.it, desk, done, { evidence: 0, evidenceDir: '', n: 1 });
    expect(no('worker')).toBeUndefined();
    expect(no('reviewer')).toContain('for the agent doing a job');
    expect(no('main')).toContain('for the agent doing a job');
    l.done();
    expect(no('worker')).toContain('no job is under way');
    const block = handInBlock('All done.\n\n```\niterate done\nin the book\n```')!;
    expect(parseHandIn(block.words, block.body)).toEqual({ ok: true, hand: { kind: 'done', text: 'in the book' } });
    // Whoever picks one, or puts one on the list, needs to say no more than what is to be done.
    const bare = (words: string[], text: string) => parseHandIn(words, text, 'en', true);
    const job = { what: 'Chapter 1', evidence: '', done: '', verify: '' };
    expect([bare(['next'], 'what: Chapter 1'), bare(['next'], 'Chapter 1'), bare(['add'], 'Chapter 1')]).toEqual([{ ok: true, hand: { kind: 'next', ...job } }, { ok: true, hand: { kind: 'next', ...job } }, { ok: true, hand: { kind: 'add', job } }]);
    expect(bare(['next'], 'verify: read it')).toMatchObject({ ok: false, error: expect.stringContaining('missing: what.') });
    expect(parseHandIn(['next'], 'what: Chapter 1')).toMatchObject({ ok: false, error: expect.stringContaining('missing: evidence, done, verify') });
    // Elsewhere a commit is what hands it in.
    const copies = newIteration({ id: 'abc123', name: 'x', project: { ...HERE, branch: 'main' }, home: '/h', platform: 'web', direction: 'd' }, T0);
    expect(refusalOf({ ...copies, status: 'running' }, 'worker', done, { evidence: 0, evidenceDir: '', n: 1 })).toContain('committing it with git');
  });

  it('has none of the settings that are about copies, and copies none of its own', () => {
    const given: IterateSettingsChange = { lines: 3, only: ['src'], setup: 'npm ci', checks: ['npm test'], after: './deploy', afterAuto: true, merge: 'paths', paths: ['src'] };
    expect(settingsFor(HERE, settingsWith(DEFAULT_ITERATE_SETTINGS, given))).toEqual({ merge: 'all', quotaFloor: 30, cardAt: '09:00', checks: [] });
    expect(settingsFor({ ...HERE, branch: 'main' }, settingsWith(DEFAULT_ITERATE_SETTINGS, { merge: 'all' })).merge).toBe('ask');
    for (const change of [{ lines: 2 }, { only: ['a'] }, { setup: 'x' }, { checks: ['x'] }, { after: 'x' }, { merge: 'docs' }] as IterateSettingsChange[]) expect(notThere(true, change)).toBeDefined();
    expect(notThere(true, { merge: 'ask', verify: 'all', quotaFloor: 0, lines: 1, checks: [], setup: '' })).toBeUndefined();
    expect(notThere(false, { merge: 'all' })).toBe('merge');
  });
});

describe('a job with a commit that the person wants otherwise', () => {
  const waiting = (): Iteration => {
    let state = newIteration({ id: 'abc123', name: 'x', project: { ...HERE, branch: 'main' }, home: '/h', platform: 'web', direction: 'd', settings: { merge: 'ask', verify: 'none', look: { when: 'never' } } }, T0);
    const send = (ev: IterateEvent): void => void (state = reduce(state, ev, T0 + 1).it);
    send({ type: 'start' });
    send({ type: 'routine', routine: { id: 'r1', cron: '0 0 1 1 *', what: 'x', verify: 'y' } });
    state.entries.push({ n: 1, title: 'a', what: 'a', evidence: 'e', done: 'd', verify: 'v', state: 'queued', source: 'person', at: T0, checks: 0, sentBack: 0, conflicts: 0, rechecks: 0 });
    state.items = 1;
    send({ type: 'begin', n: 1 });
    send({ type: 'prepared', gen: state.lines[0]!.gen, base: 'b0' });
    send({ type: 'sent', gen: state.lines[0]!.gen });
    send({ type: 'ended', role: 'worker', n: 1, end: { kind: 'done' }, head: 'c1', files: ['a.ts'], dirty: [] });
    send({ type: 'merged', n: 1, gen: state.lines[0]!.gen, result: { kind: 'ready' } });
    return state;
  };

  it('is prepared at its own commit, told what to change, and there to be taken as it was should nothing come of that', () => {
    let state = reduce(waiting(), { type: 'back', n: 1, text: 'another name' }, T0 + 2).it;
    expect(state.entries[0]).toMatchObject({ shelf: 'rework', rework: 'back', commit: 'c1', passed: { commit: 'c1', files: ['a.ts'] } });
    state = reduce(state, { type: 'begin', n: 1 }, T0 + 3).it;
    state = reduce(state, { type: 'prepared', gen: state.lines[0]!.gen, base: 'b1' }, T0 + 4).it;
    const text = messageFor(state, { role: 'worker', n: 1, kind: 'back' }, { ...CTX, itemBranch: 'iterate-1' });
    expect(text).toContain('another name');
    expect(text).toContain('commit');
    expect(text).not.toContain('iterate done');
    for (let i = 0; i < 3; i++) {
      state = reduce(state, { type: 'sent', gen: state.lines[0]!.gen }, T0 + 5).it;
      state = reduce(state, { type: 'ended', role: 'worker', n: 1, end: { kind: 'done' }, head: 'c1', files: [], dirty: [] }, T0 + 6).it;
    }
    expect(state.entries[0]).toMatchObject({ state: 'waiting', shelf: 'blocked', commit: 'c1' });
  });
});

describe('in-place delivery, verification, and manual decision reporting (R2)', () => {
  it('never reports an undelivered blocked job as verified passed, and preserves gaps on manual bypass', () => {
    const a = new Loop({ verify: 'none', merge: 'all' });
    a.send({ type: 'start' }).send({ type: 'add', text: 'Write summary' }).send({ type: 'add', text: 'Build table' });
    a.begin();
    a.send({ type: 'prepared', gen: a.it.lines[0]!.gen, base: '' });
    // Exhaust 4 failures before any delivery (3 retries + 4th failure gives up -> stuck).
    for (let i = 0; i < 4; i++) {
      const { gen } = a.it.lines[0]!;
      a.send({ type: 'sent', gen });
      a.now += 20 * 60_000;
      a.send({ type: 'ended', role: 'worker', n: 1, end: { kind: 'failed', note: 'workspace balance exhausted' }, head: '', files: [], dirty: [] });
    }
    expect(a.it.entries.find((e) => e.n === 1)).toMatchObject({ n: 1, state: 'waiting', shelf: 'blocked', note: 'workspace balance exhausted' });
    const stuckRec = a.records.at(-1)!;
    expect(stuckRec.outcome).toBe('waiting');
    expect(stuckRec.delivery).toBe('none');
    expect(stuckRec.verification).toBe('none');

    const detailZh = recordText(stuckRec, { branch: undefined, locale: 'zh-CN', tz: 'UTC', evidenceDir: '' });
    const summaryZh = recordsText([stuckRec], { branch: undefined, locale: 'zh-CN' });
    const dailyZh = cardText(a.it, '2026-01-05', 'zh-CN') ?? '';
    expect(detailZh).not.toContain('验收通过');
    expect(detailZh).toContain('未交付');
    expect(detailZh).toContain('workspace balance exhausted');
    expect(summaryZh).not.toContain('验收通过');
    expect(summaryZh).toContain('未交付');
    expect(dailyZh).toContain('workspace balance exhausted');
    expect(dailyZh).not.toContain('验收通过');

    // User manually bypasses the blocked job so job #2 can proceed.
    a.send({ type: 'accept', n: 1 });
    const bypassRec = a.records.at(-1)!;
    expect(bypassRec.outcome).toBe('landed');
    expect(bypassRec.delivery).toBe('none');
    expect(bypassRec.decision).toBe('bypassed');
    expect(bypassRec.note).toContain('workspace balance exhausted');

    const bypassDetailZh = recordText(bypassRec, { branch: undefined, locale: 'zh-CN', tz: 'UTC', evidenceDir: '' });
    const bypassCardZh = jobCards(a.it, 'zh-CN').find((c) => c.n === 1)?.text ?? '';
    const bypassDailyZh = cardText(a.it, '2026-01-05', 'zh-CN') ?? '';
    expect(bypassDetailZh).toContain('人工放行');
    expect(bypassDetailZh).toContain('workspace balance exhausted');
    expect(bypassDetailZh).not.toContain('验收通过');
    expect(bypassCardZh).toContain('人工放行');
    expect(bypassCardZh).toContain('workspace balance exhausted');
    expect(bypassDailyZh).toContain('人工放行');
    expect(bypassDailyZh).toContain('workspace balance exhausted');
  });

  it('marks legacy records lacking evidence as needing check without claiming verified passed', () => {
    const legacy = { key: '7', at: T0, outcome: 'waiting' as const, title: 'Old job' };
    const zh = recordText(legacy, { branch: undefined, locale: 'zh-CN', tz: 'UTC', evidenceDir: '' });
    const en = recordText(legacy, { branch: undefined, locale: 'en', tz: 'UTC', evidenceDir: '' });
    expect(zh).toContain('历史结果待核对');
    expect(zh).not.toContain('验收通过');
    expect(en).toContain('Historical result needs check');
    expect(en).not.toContain('done and checked');
  });
});
