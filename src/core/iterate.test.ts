import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { tIterate } from './i18n/iterate.js';
import { ITERATE, knownPage, newIteration, owedAt, resolveRole, shelfOf, type IterateItem, type IterateRecord, type Iteration, type TakenHandIn as HandIn } from './iterate.js';
import { landingOf, quotaHold, stepOf, type Facts } from './iterate-due.js';
import { endsUnnamed, handInBlock, pageBlock, pageRefusal, parseHandIn, refusalOf, takenNow, tookText } from './iterate-hand-in.js';
import { docsOnly, foreignCommits, judgeChecks, landsItself, type Merged } from './iterate-merging.js';
import { cardDue, cardText, headerFor, messageFor, recordsText, recordText, sayText, shownPage, type MessageContext } from './iterate-messages.js';
import { fromOlder, type OlderIteration } from './iterate-older.js';
import { reduce, type IterateEvent, type Say } from './iterate-reduce.js';
import { titleOf } from './iterate-text.js';
import { asVersion2 } from './iterate.test-helpers.js';

const T0 = Date.UTC(2026, 0, 5, 2, 0, 0);
const MIN = 60_000;

const NEXT: HandIn = { kind: 'next', what: 'Show the queue length in the header', evidence: 'users ask for it', done: 'the header shows it', verify: 'open the page' };
const PAGE = { text: 'how things stand', changed: true };
const PROOF = [{ file: '1/1/out.txt', name: 'out.txt', size: 12 }];

/** An iteration with its clock: what the daemon does, without the daemon. */
class Loop {
  now = T0;
  records: IterateRecord[] = [];
  say: Say[] = [];
  constructor(public it: Iteration) {}

  /** The state with the job under way and the shelf by name. */
  get flat(): OlderIteration {
    return asVersion2(this.it);
  }

  send(ev: IterateEvent): this {
    const out = reduce(this.it, ev, this.now);
    // A state is what a restart loads: it must survive the disk.
    this.it = JSON.parse(JSON.stringify(out.it)) as Iteration;
    this.records.push(...out.records);
    this.say.push(...out.say);
    return this;
  }
  step(facts: Facts = {}) {
    return stepOf(this.it, facts, this.now);
  }
  after(ms: number): this {
    this.now += ms;
    return this;
  }
  /** Do what is due when it is a message, and answer that it went out. */
  deliver(): this {
    const step = this.step();
    if (step.do !== 'send') throw new Error(`nothing to send: ${JSON.stringify(step)}`);
    return this.send({ type: 'sent', gen: step.gen, ...(step.clear ? { clear: true } : {}) });
  }
  picks(hand: HandIn = NEXT): this {
    return this.deliver().send({ type: 'handIn', hand }).send({ type: 'ended', role: 'main', end: { kind: 'done' }, page: PAGE });
  }
  prepared(base = 'base1'): this {
    return this.send({ type: 'prepared', gen: this.flat.gen, base });
  }
  commits(head = 'aaa1', files = ['src/header.ts']): this {
    return this.deliver().send({ type: 'ended', role: 'worker', end: { kind: 'done' }, head, files });
  }
  judged(verdict: 'pass' | 'redo' | 'drop', reason = 'seen', head = this.flat.item?.commit): this {
    return this.deliver()
      .send({ type: 'handIn', hand: { kind: 'verdict', verdict, reason }, evidence: PROOF })
      .send({ type: 'ended', role: 'reviewer', end: { kind: 'done' }, head });
  }
  merged(result: Extract<IterateEvent, { type: 'merged' }>['result']): this {
    return this.send({ type: 'merged', n: this.flat.item!.n, gen: this.flat.gen, result });
  }
  /** From a fresh round to a job on the shelf, and on to the next round. */
  finish(head = 'aaa1'): this {
    this.picks().prepared().commits(head).judged('pass').merged({ kind: 'ready' });
    return this.it.status === 'running' ? this.wrapped() : this;
  }
  wrapped(): this {
    this.deliver().send({ type: 'ended', role: 'main', end: { kind: 'done' }, page: PAGE });
    return this.send({ type: 'next', gen: this.flat.gen });
  }
}

const fresh = (over: Partial<Parameters<typeof newIteration>[0]> = {}): Iteration =>
  newIteration(
    {
      id: 'abc123',
      name: 'app',
      project: { host: 'local', dir: '/home/me/projects/app', branch: 'main', remote: 'origin' },
      home: '/home/me/.fleetherd/iterate/abc123',
      platform: 'web',
      direction: 'Make the queue easy to follow.',
      ...over,
    },
    T0
  );
const running = (over: Partial<Parameters<typeof newIteration>[0]> = {}): Loop => new Loop(fresh(over)).send({ type: 'start' });

const CTX: MessageContext = {
  mainDir: '/i/main',
  checkDir: '/i/check',
  evidenceDir: '/i/evidence/1-1',
  itemBranch: 'iterate-1',
  rules: ['AGENTS.md'],
  change: 'aaa1 Show it\n src/header.ts | 2 +-',
  locale: 'en',
};

describe('a second check', () => {
  it('is told why the first one sent the job back', () => {
    const it0 = running().it;
    const item = { n: 1, title: 'a', what: 'a', evidence: 'b', done: 'c', verify: 'd', startedAt: 0, base: 'aaa', commit: 'bbb', checks: 2, sentBack: 1, conflicts: 0, rechecks: 0 };
    const say = (redo?: string): string =>
      messageFor(fromOlder({ ...asVersion2(it0), phase: 'check', item: { ...item, ...(redo ? { redo } : {}) } }), { role: 'reviewer', kind: 'opening' }, CTX);
    expect(say('the button is cut off on a phone')).toContain('the button is cut off on a phone');
    expect(say()).not.toContain('sent back last time');
  });
});

describe('what an answer is for', () => {
  const asked = (it: Iteration): number[] => [it.gen, it.pick?.gen ?? 0, ...it.lines.map((l) => l.gen)];

  it('is told by its number: the picking, the job and the main topic have one each, and none is given twice', () => {
    const l = running();
    expect(asked(l.it)).toEqual([0, 2]);
    l.picks();
    expect(asked(l.it)).toEqual([0, 0, 3]);
    const pick = l.it.lines[0]!;
    // What was still on its way for the picking is for nobody.
    const was = l.it;
    l.send({ type: 'sent', gen: 2 }).send({ type: 'trouble', gen: 2, note: 'late' }).send({ type: 'trouble', gen: 0, note: 'nobody' });
    expect(l.it).toEqual(was);
    l.prepared().commits().judged('pass').merged({ kind: 'ready' });
    expect([l.it.lines, l.it.pick, l.it.gen]).toEqual([[], undefined, l.it.gens]);
    expect(l.it.gens).toBeGreaterThan(pick.gen);
    l.send({ type: 'trouble', gen: pick.gen, note: 'late' });
    expect(l.it).toMatchObject({ fails: 0, troubles: 0 });
  });

  it('goes to the line it was begun for while a job is being picked beside it, and neither calls the other off', () => {
    // Not a state the loop gets into yet: what is stored has room for it, and an answer finds its way.
    const { it } = running().picks();
    const both: Iteration = { ...it, gens: 9, pick: { fails: 0, gen: 9, turn: { role: 'main', kind: 'opening', sent: false, nudges: 0 } } };
    const picked = reduce(both, { type: 'sent', gen: 9 }, T0).it;
    expect([picked.pick!.turn!.sent, picked.lines]).toEqual([true, both.lines]);
    const prepared = reduce(both, { type: 'prepared', gen: 3, base: 'b' }, T0).it;
    expect([prepared.pick, prepared.lines[0]]).toEqual([both.pick, { n: 1, phase: 'work', fails: 0, gen: 10, turn: expect.objectContaining({ role: 'worker' }) }]);
    expect([owedAt(prepared, 3), owedAt(prepared, 9), owedAt(prepared, 0)]).toEqual([undefined, both.pick, undefined]);
  });
});

describe('a round', () => {
  it('goes from a pick to the shelf, and clears the main agent only for the next round', () => {
    const l = running();
    expect(l.step()).toMatchObject({ do: 'send', role: 'main', kind: 'opening', fresh: true });
    l.deliver();
    expect(l.step()).toMatchObject({ do: 'wait', why: 'turn', role: 'main' });
    l.send({ type: 'handIn', hand: NEXT });
    // What it handed in waits for the end of its turn.
    expect(l.flat.phase).toBe('choose');
    l.send({ type: 'ended', role: 'main', end: { kind: 'done' }, page: { text: '', changed: false } });
    expect(l.step()).toEqual({ do: 'prepare', gen: l.flat.gen, n: 1 });
    l.prepared();
    expect(l.step()).toMatchObject({ do: 'send', role: 'worker', kind: 'opening', fresh: true });
    l.commits();
    expect(l.step()).toMatchObject({ do: 'send', role: 'reviewer', kind: 'opening', fresh: true });
    l.judged('pass');
    expect(l.step()).toEqual({ do: 'merge', gen: l.flat.gen, n: 1 });
    l.merged({ kind: 'ready', old: ['npm run lint'] });
    expect(l.flat.shelf).toMatchObject([{ n: 1, shelf: 'waiting', oldFailures: ['npm run lint'] }]);
    expect(l.records).toMatchObject([{ key: '1', outcome: 'waiting', commit: 'aaa1', evidence: PROOF }]);
    expect(l.step()).toMatchObject({ do: 'send', role: 'main', kind: 'result', fresh: false });
    l.deliver().send({ type: 'ended', role: 'main', end: { kind: 'done' }, page: PAGE });
    expect(l.step()).toEqual({ do: 'next', gen: l.flat.gen });
    l.send({ type: 'next', gen: l.flat.gen });
    expect(l.it.round.n).toBe(2);
    expect(l.step()).toMatchObject({ do: 'send', kind: 'opening' });
  });

  it('lands documentation by itself, and nothing when every job is to be asked about', () => {
    const l = running().picks().prepared().commits('aaa1', ['docs/guide.md', 'README.md']).judged('pass');
    expect(landsItself(l.it, l.flat.item!)).toBe(true);
    expect(landsItself({ ...l.it, settings: { ...l.it.settings, merge: 'ask' } }, l.flat.item!)).toBe(false);
    l.merged({ kind: 'landed', sha: 'mmm1' });
    expect(l.flat.shelf).toEqual([]);
    expect(l.it.mainSha).toBe('mmm1');
    expect(l.records.at(-1)).toMatchObject({ outcome: 'landed', landed: 'mmm1' });
  });

  it('lands code by itself only from the paths a person listed, and only when every check passes', () => {
    const l = running().send({ type: 'settings', settings: { merge: 'paths', paths: ['./src/lab/', 'src/lab', 'src/list.ts', '../out', 'src/*'] } });
    expect(l.it.settings.paths).toEqual(['src/lab', 'src/list.ts']);
    const goesIn = (files: string[], merged: Merged = {}, it: Iteration = l.it): boolean => landsItself(it, { files } as IterateItem, merged);
    for (const files of [['src/lab/a.ts'], ['src/lab/deep/b.py', 'src/list.ts', 'docs/a.md'], ['docs/a.md'], ['src/lab/prompts/x.md']]) expect(goesIn(files), files.join()).toBe(true);
    // One file elsewhere, a name that only begins alike, a moved file by the name it had.
    for (const files of [['src/lab/a.ts', 'src/live.ts'], ['src/laboratory/a.ts'], ['src/list.ts.bak'], ['src/lab/a.ts', 'src/live/a.ts'], []]) expect(goesIn(files), files.join()).toBe(false);
    // A failure the project had before is not held against the job, but nobody would look at this one again.
    expect(goesIn(['src/lab/a.ts'], { failing: true })).toBe(false);
    expect(goesIn(['docs/a.md'], { failing: true })).toBe(true);
    for (const merge of ['docs', 'ask'] as const) expect(goesIn(['src/lab/a.ts'], {}, { ...l.it, settings: { ...l.it.settings, merge } })).toBe(false);
  });

  it('never lands by itself what agents go by, or what a name with a dot hides, wherever a person said it may', () => {
    const { it } = running().send({ type: 'settings', settings: { merge: 'paths', paths: ['src', '.github', 'AGENTS.md', 'docs'] } });
    const rules = { files: ['AGENTS.md', 'src/how/SKILL.md'], text: 'Code is in src/lab/. Read `src/lab/method.md` before you change `src/lab/run.ts`.' };
    const goesIn = (f: string): boolean => landsItself(it, { files: [f] } as IterateItem, { rules });
    for (const f of ['AGENTS.md', 'src/AGENTS.md', 'src/CLAUDE.md', '.github/workflows/ci.yml', 'src/.env', 'src/how/run.sh', 'src/lab/method.md', 'src/lab/notes.md']) expect(goesIn(f), f).toBe(false);
    // Named there too, or in a directory that is, but no document.
    for (const f of ['src/lab/run.ts', 'src/lab/a.py']) expect(goesIn(f), f).toBe(true);
  });

  it('takes for documentation what stands where documentation does, and nothing an agent or a program goes by', () => {
    const docs = [
      ...['LICENSE', 'README.md', 'README.zh-CN.md', 'INSTALL.md', 'packages/core/README.md', 'packages/core/CHANGELOG.md'],
      ...['docs/a.md', 'docs/zh-CN/a.md', 'docs/agents.md', 'website/docs/intro.md', 'blog/2026/first.md', 'doc/manual.rst'],
    ];
    for (const f of docs) expect(docsOnly([f]), f).toBe(true);
    const others = [
      ...['AGENTS.md', 'pkg/CLAUDE.md', 'CLAUDE.local.md', 'QWEN.md', 'skill/SKILL.md', '.claude/rules/a.md', '.github/copilot-instructions.md'],
      // The gateway itself gives this one to the three as the project's rules.
      'CONTRIBUTING.md',
      // Read by a program, or nobody can say that it is not.
      ...['src/prompts/system.md', 'prompts/review.md', 'docs/prompts/review.md', 'PROMPT.md', 'system-prompt.md', 'templates/README.md', 'test/fixtures/README.md', 'src/help.md'],
      ...['docs/page.mdx', 'src/a.ts', 'license.ts', 'docs/build.sh', 'docs/a.md.ts'],
    ];
    for (const f of others) expect(docsOnly(['docs/a.md', f]), f).toBe(false);
    expect(docsOnly([])).toBe(false);
  });

  it('takes no document for that which the rules of the project\'s agents name, nor anything of a skill\'s', () => {
    const rules = {
      files: ['AGENTS.md', 'docs/how/SKILL.md', 'pkg/CLAUDE.md'],
      text: [
        'Read [the invariants](docs/security-invariants.md) first, `./docs/releasing.md#steps` before a release, and @docs/style.md.',
        'Any other module: its `README.md`, whole. 先读docs/发版.md，再动手；另见约定.md。',
        'See ../docs/pkg/notes.md. More: https://example.com/me/app/blob/main/docs/online.md',
      ].join('\n'),
    };
    const named = [
      ...['docs/security-invariants.md', 'docs/releasing.md', 'docs/style.md', 'docs/发版.md', 'docs/约定.md', 'docs/pkg/notes.md', 'docs/online.md'],
      ...['README.md', 'packages/core/README.md', 'docs/how/references/config.md'],
    ];
    for (const f of named) expect(docsOnly([f], rules), f).toBe(false);
    for (const f of ['docs/a.md', 'docs/my-style.md', 'docs/zh-CN/releasing.md', 'docs/notes.md', 'docs/howto.md', 'CHANGELOG.md']) expect(docsOnly([f], rules), f).toBe(true);
  });

  it('knows a document that is named by a list in braces, by a pattern, or by the directory it is in', () => {
    const waits = (text: string, file: string): boolean => !docsOnly([file], { files: ['AGENTS.md'], text });
    const named: Array<[string, string[]]> = [
      ['`docs/{a,b-*,sub/{c,d}}.md`, whole', ['docs/a.md', 'docs/b-1.md', 'docs/sub/c.md', 'docs/sub/d.md']],
      ['See docs/{one, two}.md and {README,docs/three}.md', ['docs/one.md', 'docs/two.md', 'README.md', 'docs/three.md']],
      ['docs/{first,\nsecond}.md', ['docs/first.md', 'docs/second.md']],
      ['先读docs/{发版,回滚}.md，再动手', ['docs/发版.md', 'docs/回滚.md']],
      ['docs/refactor-plan*.md', ['docs/refactor-plan.md', 'docs/refactor-plan-2.md']],
      ['**docs/how/*.md**', ['docs/how/x.md']],
      ['./docs/**/plan-?.md', ['docs/plan-1.md', 'docs/a/b/plan-2.md']],
      ['`*-plan.md` and `README*`', ['docs/big-plan.md', 'README.zh-CN.md', 'README.md']],
      ['Architecture decisions are in docs/adr/.', ['docs/adr/0001.md', 'docs/adr/old/0002.md']],
      ['[how we work](docs/how-we-work/)', ['docs/how-we-work/reviews.md']],
      ['| style | `docs/style/**` |', ['docs/style/a.md', 'docs/style/b/c.md']],
      ['规范都在docs/standards/下面', ['docs/standards/go.md']],
      ['the pages under docs/style, and docs/testing', ['docs/style/a.md', 'docs/testing.md', 'docs/testing/e2e.md']],
      // All there is: when they are told to read it, not when it is only spoken of.
      ['Read everything in `docs/` before you begin.', ['docs/a.md', 'docs/zh-CN/a.md']],
      ['Read all of\n`docs/**/*.md` first', ['docs/a.md', 'docs/b/c.md']],
      ['动手之前先把 docs/ 读一遍', ['docs/a.md']],
      ['遵守 docs/zh-CN/ 里的规定', ['docs/zh-CN/a.md']],
    ];
    for (const [text, files] of named) for (const f of files) expect(waits(text, f), `${text} → ${f}`).toBe(true);
    const free: Array<[string, string[]]> = [
      ['`docs/{a,b}.md` and docs/refactor-plan*.md', ['docs/c.md', 'docs/ab.md', 'docs/zh-CN/a.md', 'docs/refactor.md', 'docs/x/refactor-plan.txt.md']],
      ['`docs/` is for users, its translation in `docs/zh-CN/`. Read AGENTS.md first.', ['docs/a.md', 'docs/zh-CN/a.md', 'README.md']],
      ['See docs/ for more. Every `docs/*.md` has at most 200 lines; `**/*.md` is linted.', ['docs/a.md', 'docs/b/c.md', 'README.md']],
      ['- Read the code\n- `docs/` is generated', ['docs/a.md']],
      ['Images go to docs/assets/, the API is in src/api/ and `api/`', ['docs/api/a.md', 'docs/a.md']],
      ['**Never** do *this*, and/or `{ a, b }`; use `a * b` and foo(*args)', ['docs/Never.md', 'docs/this.md', 'docs/a.md', 'docs/b.md', 'docs/args.md']],
      ['docs/style-guide/ and docs/adr/', ['docs/style.md', 'docs/adr-tools.md', 'website/docs/a.md']],
    ];
    for (const [text, files] of free) for (const f of files) expect(waits(text, f), `${text} → ${f}`).toBe(false);
  });

  it('leaves most pages of a project like this one to go in by themselves, and keeps those its AGENTS.md sends agents to', () => {
    const root = new URL('../../', import.meta.url);
    const rules = { files: ['AGENTS.md'], text: fs.readFileSync(new URL('AGENTS.md', root), 'utf8') };
    const goesIn = (f: string): boolean => docsOnly([f], rules);
    const kept = ['security-invariants', 'releasing', 'verification', 'legacy-name', 'refactor-plan', 'refactor-plan-2026', 'webui-workbench-plan', 'configuration'];
    for (const f of [...kept.map((n) => `docs/${n}.md`), 'README.md', 'README.zh-CN.md', 'AGENTS.md']) expect(goesIn(f), f).toBe(false);
    for (const f of ['docs/iterations.md', 'docs/zh-CN/iterations.md', 'docs/web-ui.md', 'docs/zh-CN/settings.md', 'docs/sub-agents.md', 'docs/agents.md']) expect(goesIn(f), f).toBe(true);
    const pages = fs.readdirSync(new URL('docs/', root), { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.md')).map((f) => `docs/${f}`);
    expect(pages.filter(goesIn).length / pages.length).toBeGreaterThan(0.6);
  });

  it('gives an effect that was overtaken no say', () => {
    const l = running().picks();
    const old = l.flat.gen;
    l.send({ type: 'skip', reason: 'not this' });
    l.send({ type: 'prepared', gen: old, base: 'base1' });
    expect(l.flat.phase).toBe('wrap');
    expect(l.flat.item).toBeUndefined();
  });
});

describe('the main agent hands in nothing', () => {
  it('is reminded at once, three times, then begins again after a wait, and the fourth failure rests the round', () => {
    const l = running().deliver();
    const silent = (): Loop => l.send({ type: 'ended', role: 'main', end: { kind: 'done' } });
    for (let i = 1; i <= ITERATE.nudges.main; i++) {
      silent();
      expect(l.flat.turn).toMatchObject({ kind: 'nudge', nudge: 'result', nudges: i });
      expect(l.step()).toMatchObject({ do: 'send', kind: 'nudge', fresh: false });
      l.deliver();
    }
    silent();
    expect(l.step()).toMatchObject({ do: 'wait', why: 'retry', until: l.now + ITERATE.retryMs[0]! });
    l.after(ITERATE.retryMs[0]!);
    expect(l.step()).toMatchObject({ do: 'send', kind: 'opening', fresh: true });
    for (const ms of [0, ITERATE.retryMs[1]!, ITERATE.retryMs[2]!]) {
      l.after(ms).deliver().send({ type: 'ended', role: 'main', end: { kind: 'failed', note: 'x' } });
    }
    expect(l.flat.phase).toBe('rest');
    expect(l.it.troubles).toBe(1);
    expect(l.step()).toMatchObject({ do: 'wait', why: 'trouble', until: l.now + ITERATE.troubleRestMs });
  });

  it('is told why the block it ended its reply with was not taken', () => {
    const l = running().deliver().send({ type: 'ended', role: 'main', end: { kind: 'done' }, refused: 'missing: verify' });
    expect(messageFor(l.it, { role: 'main', kind: 'nudge' }, CTX)).toContain('missing: verify');
  });

  it('is not reminded while the person is talking to it', () => {
    const l = running().deliver().send({ type: 'said', role: 'main', text: 'how is it going?' });
    l.send({ type: 'ended', role: 'main', end: { kind: 'done' } });
    expect(l.step()).toMatchObject({ do: 'wait', why: 'quiet', until: l.now + ITERATE.nudgeQuietMs });
    l.after(ITERATE.nudgeQuietMs);
    expect(l.step()).toMatchObject({ do: 'send', kind: 'nudge' });
  });

  it('has answered the person once the turn they spoke in is over, and by none of its own turns', () => {
    const l = running().deliver();
    l.send({ type: 'ended', role: 'main', end: { kind: 'done' }, reply: 'Looking around.' });
    expect(l.it.answered).toBeUndefined();
    l.after(MIN).send({ type: 'said', role: 'main', text: 'why this one?' });
    const at = l.after(MIN).now;
    l.after(5_000).send({ type: 'ended', role: 'main', end: { kind: 'done' }, at, reply: '## Why\n\n**It loses data.**\nThe rest can wait.' });
    expect(l.it.answered).toEqual({ at, line: 'It loses data.' });
    l.after(MIN).send({ type: 'ended', role: 'main', end: { kind: 'done' }, reply: 'Picked the next one.' });
    expect(l.it.answered).toEqual({ at, line: 'It loses data.' });
    // The turn's own last word, over what it said on the way there.
    l.send({ type: 'said', role: 'main', text: 'fix the docs' });
    l.after(MIN).send({ type: 'ended', role: 'main', end: { kind: 'done' }, reply: 'Now the page.\n\nNoted for the first job.', line: 'Noted for the first job.' });
    expect(l.it.answered?.line).toBe('Noted for the first job.');
  });

  it('has answered nothing when it was stopped or said nothing, and says so when it failed', () => {
    const asked = (): Loop => running().deliver().send({ type: 'said', role: 'main', text: 'why?' });
    expect(asked().send({ type: 'ended', role: 'main', end: { kind: 'stopped' }, reply: 'Be' }).it).not.toHaveProperty('answered');
    const silent = asked().send({ type: 'ended', role: 'main', end: { kind: 'done' } });
    silent.send({ type: 'ended', role: 'main', end: { kind: 'done' }, reply: 'its own' });
    expect(silent.it).not.toHaveProperty('answered');
    const failed = asked().send({ type: 'ended', role: 'main', end: { kind: 'failed', note: 'overloaded' } });
    expect(failed.it.answered).toEqual({ at: failed.now, line: 'overloaded', failed: true });
  });

  it('does not take a turn that was over before they spoke for the answer', () => {
    const l = running().deliver();
    const at = l.now;
    l.after(2_000).send({ type: 'said', role: 'main', text: 'why?' }).send({ type: 'ended', role: 'main', end: { kind: 'done' }, at, reply: 'its own' });
    expect(l.it.answered).toBeUndefined();
    l.after(MIN).send({ type: 'ended', role: 'main', end: { kind: 'done' }, reply: 'Because.' });
    expect(l.it.answered?.line).toBe('Because.');
  });

  it('still answers once it is over', () => {
    const l = running().send({ type: 'end' }).send({ type: 'said', role: 'main', text: 'what was the best of it?' });
    l.send({ type: 'ended', role: 'main', end: { kind: 'done' }, reply: 'The header.' });
    expect(l.it).toMatchObject({ status: 'ended', answered: { line: 'The header.' } });
  });

  it('hears of the same end only once', () => {
    const l = running().deliver();
    l.send({ type: 'ended', role: 'main', end: { kind: 'done' } }).send({ type: 'ended', role: 'main', end: { kind: 'done' } });
    expect(l.flat.turn).toMatchObject({ nudges: 1, sent: false });
  });
});

describe('nothing found', () => {
  const NONE: HandIn = { kind: 'none', looked: 'the queue and the header' };

  it('waits 30 minutes, 2 hours, then 6 hours each time', () => {
    const l = running();
    for (const [i, hours] of [0.5, 2, 6, 6].entries()) {
      l.picks(NONE);
      expect(l.step(), `round ${i + 1}`).toMatchObject({ do: 'wait', why: 'none', until: l.now + hours * 60 * MIN });
      l.after(hours * 60 * MIN);
      expect(l.step()).toMatchObject({ do: 'next' });
      l.send({ type: 'next', gen: l.flat.gen });
    }
    expect(l.records.map((r) => [r.key, r.outcome])).toEqual([['r1', 'none'], ['r2', 'none'], ['r3', 'none'], ['r4', 'none']]);
    l.picks();
    expect(l.it.nones).toBe(0);
  });

  it('is over early when the person says something, or presses go', () => {
    const l = running().picks(NONE).after(5 * MIN).send({ type: 'said', role: 'main', text: 'look at the footer' });
    expect(l.step()).toMatchObject({ do: 'wait', why: 'quiet', until: l.now + ITERATE.quietMs });
    l.send({ type: 'go' });
    expect(l.it.round.n).toBe(2);
    expect(l.step()).toMatchObject({ do: 'send', kind: 'opening' });
  });

  it('takes a job the person talked the agent into while it rested', () => {
    const l = running().picks(NONE).send({ type: 'said', role: 'main', text: 'do the footer' });
    expect(refusalOf(l.it, 'main', NEXT, { evidence: 0, evidenceDir: '' })).toBeUndefined();
    l.send({ type: 'handIn', hand: NEXT }).send({ type: 'ended', role: 'main', end: { kind: 'done' } });
    expect(l.flat).toMatchObject({ phase: 'prepare', item: { n: 1 } });
    expect(l.it.rest).toBeUndefined();
  });
});

describe('a question for the person', () => {
  const ASK: HandIn = { kind: 'ask', question: 'Drop the old API?', options: ['yes', 'no'] };

  it('is said at once and does not hold the loop up', () => {
    const l = running().picks(ASK);
    expect(l.say).toMatchObject([{ kind: 'ask', ask: { id: 1, question: 'Drop the old API?' } }]);
    expect(l.step()).toMatchObject({ do: 'next' });
    l.send({ type: 'next', gen: l.flat.gen });
    expect(messageFor(l.it, { role: 'main', kind: 'opening' }, CTX)).toContain('- Drop the old API?');
  });

  it('is answered by what the person says next, and only one of three may be opened on top', () => {
    const l = running().picks(ASK);
    for (let i = 0; i < 2; i++) l.send({ type: 'handIn', hand: { ...ASK, question: `q${i}` } as HandIn });
    expect(refusalOf(l.it, 'main', ASK, { evidence: 0, evidenceDir: '' })).toContain('3 questions');
    l.send({ type: 'said', role: 'main', text: 'yes to all' });
    expect(l.it.asks).toEqual([]);
    expect(messageFor(l.it, { role: 'main', kind: 'opening' }, CTX)).toContain('(answering "Drop the old API? / q0 / q1") yes to all');
  });

  it('changes the direction only when the person agrees', () => {
    const l = running().picks({ kind: 'ask', question: 'shift to speed?', options: [], direction: 'Make it fast.' });
    l.send({ type: 'said', role: 'main', text: 'let me think' });
    expect(l.it.direction.text).toBe('Make the queue easy to follow.');
    const [ask] = l.it.asks;
    const no = new Loop(l.it).send({ type: 'dismiss', ask: ask!.id, agree: false });
    expect(no.it).toMatchObject({ asks: [], direction: { text: 'Make the queue easy to follow.', version: 1 } });
    l.send({ type: 'dismiss', ask: ask!.id, agree: true });
    expect(l.it).toMatchObject({ asks: [], direction: { text: 'Make it fast.', version: 2, by: 'main' } });
  });
});

describe('the worker', () => {
  it('is reminded to commit, and its job is dropped with its own words when it does not', () => {
    const l = running().picks().prepared();
    for (let i = 0; i < ITERATE.nudges.worker; i++) {
      l.deliver().send({ type: 'ended', role: 'worker', end: { kind: 'done' }, head: 'base1' });
      expect(l.flat.turn).toMatchObject({ kind: 'nudge', nudge: 'commit' });
    }
    l.deliver().send({ type: 'ended', role: 'worker', end: { kind: 'done' }, head: 'base1', reply: 'already there' });
    expect(l.records.at(-1)).toMatchObject({ key: '1', outcome: 'empty', note: 'already there' });
    expect(l.flat.phase).toBe('wrap');
  });

  it('is told once of what it left uncommitted, then checked as committed', () => {
    const l = running().picks().prepared().deliver();
    const end: IterateEvent = { type: 'ended', role: 'worker', end: { kind: 'done' }, head: 'aaa1', dirty: ['notes.txt'] };
    l.send(end);
    expect(messageFor(l.it, { role: 'worker', kind: 'nudge' }, CTX)).toContain('notes.txt');
    l.deliver().send(end);
    expect(l.flat).toMatchObject({ phase: 'check', item: { commit: 'aaa1' } });
  });

  it('goes on in the same conversation after its turn broke off', () => {
    const l = running().picks().prepared().deliver().send({ type: 'ended', role: 'worker', end: { kind: 'failed', note: 'connection lost' } });
    expect(l.step()).toMatchObject({ do: 'wait', why: 'retry' });
    l.after(ITERATE.retryMs[0]!);
    expect(l.step()).toMatchObject({ do: 'send', kind: 'nudge', fresh: false });
    expect(messageFor(l.it, { role: 'worker', kind: 'nudge' }, CTX)).toContain('connection lost');
  });

  it('waits out a usage limit without that counting as trouble', () => {
    const l = running().picks().prepared();
    for (let i = 0; i < 6; i++) {
      l.deliver().send({ type: 'ended', role: 'worker', end: { kind: 'failed', note: 'limit', limit: true } }).after(ITERATE.limitMs);
    }
    expect(l.flat).toMatchObject({ phase: 'work', fails: 0, troubles: 0 });
  });

  it('is not shown how the job is checked', () => {
    const l = running().picks().prepared();
    const text = messageFor(l.it, { role: 'worker', kind: 'opening' }, CTX);
    expect(text).toContain(NEXT.kind === 'next' ? NEXT.what : '');
    expect(text).not.toContain('open the page');
    expect(text).toContain('AGENTS.md');
  });
});

describe('what the person tells the worker', () => {
  it('is asked for like the rest of the job: its check hears of it, and so does a worker that starts over', () => {
    const l = running().picks().prepared().commits();
    const check = (): string => messageFor(l.it, { role: 'reviewer', kind: 'opening' }, CTX);
    expect(check()).not.toContain('Added by the person');
    l.send({ type: 'said', role: 'worker', text: 'and make the header red' });
    expect(l.flat.item?.added).toEqual(['and make the header red']);
    expect(check()).toContain('Added by the person while it was being done');
    expect(check()).toContain('- and make the header red');
    expect(messageFor(l.it, { role: 'worker', kind: 'opening' }, CTX)).toContain('- and make the header red');
    // To the main agent, or to the checker, it is no part of the job.
    l.send({ type: 'said', role: 'main', text: 'why this one?' }).send({ type: 'said', role: 'reviewer', text: 'look at the phone too' });
    expect(l.flat.item?.added).toHaveLength(1);
    expect(l.it.words.map((w) => w.role)).toEqual(['worker', undefined, 'reviewer']);
  });
});

describe('an end that is not the whole story', () => {
  it('leaves standing what was handed in before the turn failed, but not a commit, which may be half the job', () => {
    const l = running().deliver().send({ type: 'handIn', hand: NEXT }).send({ type: 'ended', role: 'main', end: { kind: 'failed', note: 'overloaded' } });
    expect(l.flat).toMatchObject({ phase: 'prepare', item: { n: 1 }, fails: 0 });
    l.prepared().deliver().send({ type: 'ended', role: 'worker', end: { kind: 'failed', note: 'overloaded' }, head: 'aaa1' });
    expect(l.flat).toMatchObject({ phase: 'work', turn: { kind: 'nudge', nudge: 'broke', sent: false }, fails: 1 });
    l.after(MIN).commits().deliver();
    l.send({ type: 'handIn', hand: { kind: 'verdict', verdict: 'pass', reason: 'seen' }, evidence: PROOF });
    l.send({ type: 'ended', role: 'reviewer', end: { kind: 'failed', note: 'overloaded' }, head: 'aaa1' });
    expect(l.flat.phase).toBe('merge');
  });

  it('has a commit checked when the worker\'s turns keep failing after it, and drops the job when there is none', () => {
    // It hangs on something it left running, each time, with the work long committed.
    const hang = (l: Loop, facts: { head: string; dirty?: string[] }): Loop => {
      for (let i = 0; i < 4 && l.flat.phase === 'work'; i++) {
        l.after(20 * MIN)
          .deliver()
          .send({ type: 'ended', role: 'worker', end: { kind: 'failed', note: 'sent no update for 600000ms' }, files: ['src/header.ts'], ...facts });
      }
      return l;
    };
    const l = hang(running().picks().prepared(), { head: 'aaa1' });
    expect(l.flat).toMatchObject({ phase: 'check', item: { commit: 'aaa1', files: ['src/header.ts'] }, troubles: 0 });
    for (const facts of [{ head: 'base1' }, { head: 'aaa1', dirty: ['src/half.ts'] }]) {
      const lost = hang(running().picks().prepared(), facts);
      expect(lost.flat).toMatchObject({ phase: 'wrap', troubles: 1 });
      expect(lost.records.at(-1)).toMatchObject({ outcome: 'trouble', note: 'sent no update for 600000ms' });
    }
  });

  it('checks what was committed when the reminders are used up, whatever still lies about', () => {
    const l = running().picks().prepared();
    for (let i = 0; i < 2; i++) l.commits('base1');
    expect(l.commits('aaa1').flat.phase).toBe('check');
    const again = running().picks().prepared();
    for (let i = 0; i < 2; i++) again.commits('base1');
    again.deliver().send({ type: 'ended', role: 'worker', end: { kind: 'done' }, head: 'aaa1', files: [], dirty: ['junk.txt'] });
    expect(again.flat.phase).toBe('check');
  });

  it('keeps what a checker said instead of a verdict as the reason, when none ever comes', () => {
    const l = running().picks().prepared().commits();
    while (l.flat.phase === 'check') l.after(20 * MIN).deliver().send({ type: 'ended', role: 'reviewer', end: { kind: 'done' }, head: 'aaa1', reply: 'The app does not start: port 80 is refused.' });
    expect(l.records.at(-1)).toMatchObject({ outcome: 'trouble', note: 'The app does not start: port 80 is refused.' });
  });

  it('does not press a checker that cannot use the thing for a verdict: it may say again where it is stuck', () => {
    const l = running().picks().prepared().commits().deliver();
    l.send({ type: 'ended', role: 'reviewer', end: { kind: 'done' }, head: 'aaa1', reply: 'The browser does not connect.' });
    expect(l.step()).toMatchObject({ do: 'send', role: 'reviewer', kind: 'nudge', fresh: false });
    const en = messageFor(l.it, { role: 'reviewer', kind: 'nudge' }, CTX);
    expect(en).toContain('do not guess a verdict');
    expect(en).toContain('fleetherd iterate verdict pass');
    expect(messageFor(l.it, { role: 'reviewer', kind: 'nudge' }, { ...CTX, locale: 'zh-CN' })).toContain('不要猜一个判定');
  });

  it('keeps a job that was handed in on the turn that writes the page before a clearing', () => {
    const l = running().deliver().send({ type: 'clear', atOnce: false });
    l.send({ type: 'ended', role: 'main', end: { kind: 'done' } });
    expect(l.step()).toMatchObject({ do: 'send', kind: 'beforeClear', clear: true });
    l.deliver().send({ type: 'handIn', hand: NEXT }).send({ type: 'ended', role: 'main', end: { kind: 'done' }, page: PAGE });
    expect(l.flat).toMatchObject({ phase: 'prepare', item: { n: 1 }, clear: { state: 'open', sent: false } });
    const none = running().deliver().send({ type: 'clear', atOnce: false }).send({ type: 'ended', role: 'main', end: { kind: 'done' } });
    none.deliver().send({ type: 'handIn', hand: { kind: 'none', looked: 'everywhere' } }).send({ type: 'ended', role: 'main', end: { kind: 'done' }, page: PAGE });
    expect(none.flat).toMatchObject({ phase: 'rest', rest: { why: 'none' } });
    expect(none.it.clear).toBeUndefined();
  });

  it('sends the message again when the agent\'s conversation was cleared by hand, and counts it as no failure', () => {
    const l = running().picks().prepared().deliver();
    const { gen } = l.flat;
    l.send({ type: 'forgot', role: 'reviewer' });
    expect(l.flat.turn?.sent).toBe(true);
    l.send({ type: 'forgot', role: 'worker' });
    expect(l.flat).toMatchObject({ gen: gen + 1, fails: 0, turn: { role: 'worker', kind: 'opening', sent: false, nudges: 0 } });
    expect(l.flat.turn?.at).toBeUndefined();
  });

  it('has the log say that a job is in when it was called off a moment too late', () => {
    const l = running().picks().prepared().commits('aaa1', ['README.md']).judged('pass');
    const { gen, item } = l.flat;
    l.send({ type: 'skip', reason: 'no' }).send({ type: 'merged', n: item!.n, gen, result: { kind: 'landed', sha: 'm1' } });
    expect(l.records.at(-1)).toMatchObject({ key: '1', outcome: 'landed', landed: 'm1' });
    expect(l.flat).toMatchObject({ mainSha: 'm1', phase: 'wrap' });
    // Anything else that comes that late is nobody's business any more.
    const late = running().picks().prepared().commits().judged('pass');
    late.send({ type: 'skip' }).send({ type: 'merged', n: 1, gen: late.flat.gen - 1, result: { kind: 'ready' } });
    expect(late.records.at(-1)).toMatchObject({ outcome: 'skipped' });
  });
});

describe('the settings', () => {
  it('take an emptied setup command for none and drop blank checks: a state that breaks its own rules would not load again', () => {
    const l = running({ settings: { setup: 'npm ci', checks: ['npm test', ' '] } });
    expect(l.it.settings).toMatchObject({ setup: 'npm ci', checks: ['npm test'] });
    l.send({ type: 'settings', settings: { setup: '  ', checks: ['', ' npm run lint '] } });
    expect(l.it.settings.checks).toEqual(['npm run lint']);
    expect('setup' in l.it.settings).toBe(false);
  });
});

describe('the check', () => {
  it('gives no verdict: reminded twice, then done again in a clean conversation', () => {
    const l = running().picks().prepared().commits();
    for (let i = 0; i < ITERATE.nudges.reviewer; i++) {
      l.deliver().send({ type: 'ended', role: 'reviewer', end: { kind: 'done' }, head: 'aaa1' });
      expect(l.flat.turn).toMatchObject({ kind: 'nudge', nudge: 'verdict' });
    }
    l.deliver().send({ type: 'ended', role: 'reviewer', end: { kind: 'done' }, head: 'aaa1' }).after(ITERATE.retryMs[0]!);
    expect(l.step()).toMatchObject({ do: 'send', role: 'reviewer', kind: 'opening', fresh: true });
  });

  it('takes no pass without evidence, from the command or from a reply', () => {
    const l = running().picks().prepared().commits().deliver();
    const pass = { kind: 'verdict' as const, verdict: 'pass' as const, reason: 'fine', notes: [] };
    expect(refusalOf(l.it, 'reviewer', pass, { evidence: 0, evidenceDir: '/i/evidence/1-1' })).toContain('/i/evidence/1-1');
    expect(refusalOf(l.it, 'reviewer', { ...pass, verdict: 'redo' }, { evidence: 0, evidenceDir: '' })).toBeUndefined();
    l.send({ type: 'handIn', hand: pass, evidence: [] }).send({ type: 'ended', role: 'reviewer', end: { kind: 'done' }, head: 'aaa1' });
    expect(l.flat).toMatchObject({ phase: 'check', turn: { kind: 'nudge', nudge: 'evidence' } });
    expect(l.flat.item!.verdict).toBeUndefined();
  });

  it('sends a job back twice, and drops it the third time', () => {
    const l = running().picks().prepared().commits('aaa1');
    for (const head of ['aaa2', 'aaa3']) {
      l.judged('redo', 'the footer is gone');
      expect(l.step()).toMatchObject({ do: 'send', role: 'worker', kind: 'redo', fresh: false });
      expect(messageFor(l.it, { role: 'worker', kind: 'redo' }, CTX)).toContain('the footer is gone');
      l.commits(head);
    }
    l.judged('redo', 'still gone');
    expect(l.records.at(-1)).toMatchObject({ outcome: 'rejected', note: 'still gone', sentBack: 2 });
    expect(l.flat.phase).toBe('wrap');
  });

  it('drops a job at once on a drop', () => {
    const l = running().picks().prepared().commits().judged('drop', 'nobody runs into it');
    expect(l.records.at(-1)).toMatchObject({ outcome: 'rejected', note: 'nobody runs into it' });
  });

  it('counts for nothing once the commit has moved, before or after it passed', () => {
    const l = running().picks().prepared().commits('aaa1').judged('pass', 'seen', 'aaa2');
    expect(l.flat).toMatchObject({ phase: 'check', item: { commit: 'aaa2', checks: 2 } });
    expect(l.flat.item!.verdict).toBeUndefined();
    l.judged('pass').merged({ kind: 'moved', head: 'aaa3' });
    expect(l.flat).toMatchObject({ phase: 'check', item: { commit: 'aaa3' }, turn: { kind: 'opening' } });
    l.judged('pass', 'seen', 'aaa4').judged('pass', 'seen', 'aaa5');
    expect(l.records.at(-1)).toMatchObject({ outcome: 'trouble' });
  });

  it('is shown the job, the direction and the change, and never what the worker said', () => {
    const l = running().picks().prepared();
    l.deliver().send({ type: 'ended', role: 'worker', end: { kind: 'done' }, head: 'aaa1', reply: 'trust me, it works' });
    const text = messageFor(l.it, { role: 'reviewer', kind: 'opening' }, CTX);
    for (const part of ['the header shows it', 'open the page', 'Make the queue easy to follow.', 'base1..aaa1', 'src/header.ts | 2 +-', '/i/evidence/1-1']) {
      expect(text).toContain(part);
    }
    expect(text).not.toContain('trust me');
    // A server another job left running may hold the port, with other code behind it.
    expect(text).toContain('Start the application from /i/check yourself');
  });
});

describe('merging', () => {
  const checked = (): Loop => running().picks().prepared().commits('aaa1').judged('pass');

  it('has a conflict resolved by the worker and checked again, twice at most', () => {
    const l = checked();
    for (const head of ['aaa2', 'aaa3']) {
      l.merged({ kind: 'conflict', main: 'base2', files: ['src/header.ts'] });
      expect(l.flat).toMatchObject({ phase: 'work', turn: { kind: 'conflict' }, item: { base: 'base2', sentBack: 0 } });
      expect(messageFor(l.it, { role: 'worker', kind: 'conflict' }, CTX)).toContain('src/header.ts');
      l.commits(head).judged('pass');
    }
    l.merged({ kind: 'conflict', main: 'base3', files: ['src/header.ts'] });
    expect(l.records.at(-1)).toMatchObject({ outcome: 'conflict' });
  });

  it('sends a job back when the project\'s checks fail because of it', () => {
    const l = checked().merged({ kind: 'broken', main: 'base2', output: '1 test failed' });
    expect(l.flat).toMatchObject({ phase: 'work', turn: { kind: 'broken' }, item: { sentBack: 1 } });
    expect(messageFor(l.it, { role: 'worker', kind: 'broken' }, CTX)).toContain('1 test failed');
  });

  it('does not hold a check against a job that failed before it too', () => {
    const run = (command: string, ok: boolean) => ({ command, ok, output: '' });
    expect(judgeChecks([run('lint', false), run('test', false), run('types', true)], [run('lint', false), run('test', true)])).toEqual({
      broken: [run('test', false)],
      old: ['lint'],
    });
  });

  it('keeps a job on the shelf when the project could not take it', () => {
    const l = checked().merged({ kind: 'blocked', note: 'main is checked out with changes' });
    expect(l.flat.shelf).toMatchObject([{ shelf: 'blocked', note: 'main is checked out with changes' }]);
  });

  it('tells a person who had paused it of commits that went around it', () => {
    const l = running().send({ type: 'pause' }).send({ type: 'problem', why: 'foreign', note: 'abc sneak' });
    expect(l.it.pause).toMatchObject({ why: 'foreign', note: 'abc sneak' });
    expect(l.say.at(-1)).toMatchObject({ kind: 'paused', why: 'foreign' });
    // Any other trouble can wait until it goes on.
    expect(running().send({ type: 'pause' }).send({ type: 'problem', why: 'agent' }).it.pause).toMatchObject({ why: 'person' });
  });

  it('spots commits that got in from the copies without it', () => {
    const known = { landed: new Set(['m1']), own: new Set(['a1', 'm1']), ownPatches: new Set(['p1']) };
    expect(foreignCommits([{ sha: 'm1' }, { sha: 'x1', patch: 'p9' }, { sha: 'a1' }, { sha: 'x2', patch: 'p1' }], known)).toEqual(['a1', 'x2']);
    const l = running().send({ type: 'problem', why: 'foreign', note: 'a1' });
    expect(l.it).toMatchObject({ status: 'paused', pause: { why: 'foreign', note: 'a1' } });
    expect(sayText(l.it, l.say[0]!, 'en')).toContain('without going through it');
  });
});

describe('the shelf', () => {
  it('lands an accepted job beside the work under way, and keeps the person\'s words about a refused one', () => {
    const l = running().finish('aaa1').finish('aaa2').picks();
    l.send({ type: 'accept', n: 1 });
    expect(landingOf(l.it, {})?.n).toBe(1);
    expect(landingOf(l.it, { busy: { main: true } })).toBeUndefined();
    l.send({ type: 'merged', n: 1, result: { kind: 'landed', sha: 'mmm1' } });
    expect(l.flat.shelf.map((i) => i.n)).toEqual([2]);
    expect(l.flat.phase).toBe('prepare');
    expect(l.it.recent.find((r) => r.key === '1')).toMatchObject({ outcome: 'landed', landed: 'mmm1' });
    l.send({ type: 'refuse', n: 2, reason: 'too loud' });
    expect(l.flat.shelf).toEqual([]);
    expect(l.it.words.at(-1)).toMatchObject({ text: 'too loud', about: { kind: 'item', n: 2 } });
    expect(l.it.recent.filter((r) => r.key === '2')).toMatchObject([{ outcome: 'refused' }]);
  });

  it('brings an accepted job that collides back to the worker next round, and lands it without asking again', () => {
    const l = running().finish('aaa1');
    l.send({ type: 'accept', n: 1 }).send({ type: 'merged', n: 1, result: { kind: 'conflict', main: 'base5', files: ['src/header.ts'] } });
    expect(l.flat.shelf).toMatchObject([{ shelf: 'rework', rework: 'conflict' }]);
    l.picks({ kind: 'none', looked: 'around' }).send({ type: 'go' });
    expect(l.step()).toMatchObject({ do: 'prepare', n: 1 });
    l.prepared('base5');
    // Its worker's conversation has seen other jobs since: it starts clean, with the whole job.
    expect(l.step()).toMatchObject({ do: 'send', role: 'worker', kind: 'conflict', fresh: true });
    expect(messageFor(l.it, { role: 'worker', kind: 'conflict' }, CTX)).toContain('the header shows it');
    l.commits('aaa9').judged('pass');
    expect(landsItself(l.it, l.flat.item!)).toBe(true);
  });

  it('asks for documentation only from twenty on, and does not stop for that', () => {
    const l = running();
    const opening = (): string => messageFor(l.it, { role: 'main', kind: 'opening' }, CTX);
    for (let i = 0; i < ITERATE.shelf - 1; i++) l.finish(`c${i}`);
    expect(opening()).not.toContain('The shelf is full');
    l.finish('last');
    expect(l.it.status).toBe('running');
    expect(opening()).toContain('20 finished jobs already wait for the person');
    // Where documentation waits for the person too, picking it would not help.
    l.send({ type: 'settings', settings: { merge: 'ask' } });
    expect(opening()).not.toContain('The shelf is full');
    l.send({ type: 'settings', settings: { merge: 'paths', paths: ['src/lab', 'src/list.ts'] } });
    expect(opening()).toContain('The shelf is full: only what goes in by itself');
    expect(opening()).toContain('`src/lab`, `src/list.ts`');
    l.send({ type: 'settings', settings: { merge: 'docs' } }).send({ type: 'accept', n: 1 });
    expect(opening()).not.toContain('The shelf is full');
  });

  it('pauses at twenty-five, says so, and goes on by itself once there is room', () => {
    const l = running();
    for (let i = 0; i < ITERATE.shelfMax; i++) l.finish(`c${i}`);
    expect(l.it).toMatchObject({ status: 'paused', pause: { why: 'shelf' } });
    expect(sayText(l.it, l.say.at(-1)!, 'en')).toContain('25 finished jobs');
    l.send({ type: 'accept', n: 1 });
    expect(l.it.status).toBe('running');
    expect(l.step()).toMatchObject({ do: 'send', role: 'main', kind: 'result' });
  });
});

describe('the topics of a job', () => {
  const at = (thread: string) => ({ channel: 'main', thread });
  const MAIN: IterateEvent = { type: 'opened', topics: { main: at('m') } };
  const opened = (loop: Loop, n: number): Loop => loop.send({ type: 'opened', topics: { worker: at(`w${n}`) }, n }).send({ type: 'opened', topics: { reviewer: at(`r${n}`) }, n });
  const gone = (loop: Loop): string[] => (loop.it.gone ?? []).map((g) => `${g.at.thread} ${g.role} ${g.n}`);

  it('stay with it while it waits, are on its record, and go once nothing more happens to it', () => {
    const loop = opened(running().send(MAIN).picks(), 1).prepared().commits().judged('redo');
    expect(loop.flat.item!.topics).toEqual({ worker: at('w1'), reviewer: at('r1') });
    loop.commits('aaa2').judged('pass').merged({ kind: 'ready' });
    expect([loop.flat.shelf[0]!.topics, loop.it.topics, gone(loop)]).toEqual([{ worker: at('w1'), reviewer: at('r1') }, { main: at('m') }, []]);
    expect(loop.records.at(-1)).toMatchObject({ key: '1', topics: { worker: 'w1', reviewer: 'r1' } });
    opened(loop.wrapped().picks(), 2).send({ type: 'refuse', n: 1, reason: 'no' });
    expect(gone(loop)).toEqual(['r1 reviewer 1', 'w1 worker 1']);
    loop.send({ type: 'skip' });
    expect(gone(loop)).toEqual(['r1 reviewer 1', 'w1 worker 1', 'r2 reviewer 2', 'w2 worker 2']);
    loop.send({ type: 'cleared', topics: [at('r1'), at('w2')] });
    expect(gone(loop)).toEqual(['w1 worker 1', 'r2 reviewer 2']);
    expect(loop.send({ type: 'cleared', topics: [at('w1'), at('r2')] }).it).not.toHaveProperty('gone');
  });

  it('are taken up again with a job that collides after it was accepted, but for one that is on its way out', () => {
    const accepted = (): Loop => {
      const loop = opened(running().send(MAIN).picks(), 1).prepared().commits().judged('pass').merged({ kind: 'ready' });
      return loop.send({ type: 'accept', n: 1 }).send({ type: 'merged', n: 1, result: { kind: 'conflict', main: 'b', files: ['x'] } });
    };
    expect(accepted().wrapped().flat.item).toMatchObject({ n: 1, topics: { worker: at('w1'), reviewer: at('r1') }, steps: [{ what: 'work' }, { what: 'check' }, { what: 'merge' }, { what: 'wait' }, { what: 'merge', bad: 'conflict' }, { what: 'work' }] });
    // The main topic was deleted meanwhile: what hung under it is on its way out.
    const loop = accepted().send({ type: 'opened', topics: { main: at('m2') } });
    expect(gone(loop)).toEqual(['r1 reviewer 1', 'w1 worker 1']);
    expect(loop.wrapped().flat.item!.topics).toEqual({});
  });

  it('are opened anew under another main topic, and under another one of the worker\'s', () => {
    const loop = opened(running().send(MAIN).picks(), 1).prepared().commits();
    loop.send({ type: 'opened', topics: { worker: at('w1b') }, n: 1 });
    expect([loop.flat.item!.topics, gone(loop)]).toEqual([{ worker: at('w1b') }, ['r1 reviewer 1', 'w1 worker 1']]);
    loop.send({ type: 'opened', topics: { main: at('m2') } });
    expect([loop.it.topics, loop.flat.item!.topics, gone(loop).at(-1)]).toEqual([{ main: at('m2') }, {}, 'w1b worker 1']);
  });

  it('are nobody\'s when the job they were opened for is not the one under way any more', () => {
    const loop = running().send(MAIN).picks().send({ type: 'skip' }).send({ type: 'opened', topics: { worker: at('late') }, n: 1 });
    expect(gone(loop)).toEqual(['late worker 1']);
    loop.wrapped().picks().send({ type: 'opened', topics: { worker: at('later') }, n: 1 });
    expect([gone(loop).at(-1), loop.flat.item!.topics]).toEqual(['later worker 1', {}]);
  });

  it('do not make what is said in them a part of the next job', () => {
    const loop = running().picks().prepared().send({ type: 'said', role: 'worker', text: 'smaller', over: { n: 7 } }).send({ type: 'said', role: 'reviewer', text: 'hm', over: {} });
    expect(loop.flat.item!.added).toBeUndefined();
    expect(loop.it.words).toMatchObject([{ role: 'worker', about: { kind: 'item', n: 7 } }, { role: 'reviewer' }]);
    const text = messageFor(loop.it, { role: 'main', kind: 'opening' }, CTX);
    expect(text).toContain('- (said to the agent doing the job, in the topic of #7, on which nobody works any more) smaller');
    expect(text).toContain('- (said to the agent checking it) hm');
  });
});

describe('waiting', () => {
  it('waits for an agent under the quota floor, and only for its own', () => {
    const l = running().picks().prepared();
    expect(l.step({ quotaUntil: { main: l.now + MIN } })).toMatchObject({ do: 'send', role: 'worker' });
    expect(l.step({ quotaUntil: { worker: l.now + MIN } })).toEqual({ do: 'wait', why: 'quota', role: 'worker', until: l.now + MIN });
    expect(quotaHold([{ id: 'a', remaining: 0.05, resetsAt: T0 + 9 }, { id: 'b', remaining: 0.9 }], 10, T0)).toBe(T0 + 9);
    expect(quotaHold([{ id: 'a', remaining: 0.05 }], 10, T0)).toBe(T0 + ITERATE.quotaRecheckMs);
    expect(quotaHold([{ id: 'a', remaining: 0.05, active: false }, { id: 'b', remaining: 0.1 }], 10, T0)).toBeUndefined();
    expect(quotaHold([{ id: 'a', remaining: 0 }], 0, T0)).toBeUndefined();
    // Nothing but a turn reads it again: an old reading without a reset time does not hold for ever.
    expect(quotaHold([{ id: 'a', remaining: 0, readAt: T0 - ITERATE.quotaRecheckMs }], 10, T0)).toBeUndefined();
  });

  it('waits for the machine, for a busy agent, and for the copy the main agent reads', () => {
    const l = running();
    expect(l.step({ offline: true })).toEqual({ do: 'wait', why: 'machine' });
    expect(l.step({ busy: { main: true } })).toMatchObject({ do: 'wait', why: 'busy' });
    l.picks();
    expect(l.step({ busy: { worker: true } })).toMatchObject({ do: 'wait', why: 'busy', role: 'worker' });
    l.prepared().commits().judged('pass');
    expect(l.step({ busy: { main: true } })).toMatchObject({ do: 'wait', why: 'busy', role: 'main' });
  });

  it('tries a failing step after 1, 5 and 15 minutes, gives the job up, and pauses after five in a row', () => {
    const l = running();
    for (let job = 1; job <= ITERATE.troubles; job++) {
      l.picks();
      for (const ms of ITERATE.retryMs) {
        l.send({ type: 'trouble', gen: l.flat.gen, note: 'git: disk full' });
        expect(l.step()).toMatchObject({ do: 'wait', why: 'retry', until: l.now + ms });
        l.after(ms);
        expect(l.step()).toMatchObject({ do: 'prepare' });
      }
      l.send({ type: 'trouble', gen: l.flat.gen, note: 'git: disk full' });
      expect(l.records.at(-1)).toMatchObject({ key: String(job), outcome: 'trouble', note: 'git: disk full' });
      if (job < ITERATE.troubles) l.wrapped();
    }
    // Said in the topic too: the count alone tells nobody what to put right.
    expect(l.it).toMatchObject({ status: 'paused', pause: { why: 'errors', note: expect.stringMatching(/^- #1 .*: git: disk full\n[\s\S]*\n- #5 .*: git: disk full$/) } });
    expect(sayText(l.it, l.say.at(-1)!, 'en')).toContain('git: disk full');
    l.send({ type: 'resume' });
    expect(l.it).toMatchObject({ status: 'running', troubles: 0 });
  });

  it('says what was wrong when not even a job could be picked', () => {
    const l = running();
    for (let round = 1; round <= ITERATE.troubles; round++) {
      for (const ms of [...ITERATE.retryMs, 0]) l.send({ type: 'trouble', gen: l.flat.gen, note: 'the copy /i/main cannot be used' }).after(ms);
      expect(l.records.at(-1)).toMatchObject({ key: `r${round}`, outcome: 'trouble', note: 'the copy /i/main cannot be used' });
      if (round < ITERATE.troubles) l.after(ITERATE.troubleRestMs).send({ type: 'next', gen: l.flat.gen });
    }
    expect(l.it).toMatchObject({ status: 'paused', pause: { why: 'errors', note: expect.stringMatching(/^(- the copy \/i\/main cannot be used\n?){5}$/) } });
  });

  it('starts the count again after a job that got through', () => {
    const l = running().picks();
    for (let i = 0; i <= ITERATE.retryMs.length; i++) l.send({ type: 'trouble', gen: l.flat.gen, note: 'x' });
    expect(l.it.troubles).toBe(1);
    l.wrapped().finish();
    expect(l.it.troubles).toBe(0);
  });
});

describe('jobs that come to nothing', () => {
  /** A worker that ends its turns without a commit, as one does whose every reply is an error of its provider's. */
  const empty = (l: Loop): Loop => {
    l.picks().prepared();
    for (let i = 0; i <= ITERATE.nudges.worker; i++) l.deliver().send({ type: 'ended', role: 'worker', end: { kind: 'done' }, head: 'base1', reply: 'API Error: overloaded' });
    return l;
  };
  const rejected = (l: Loop): Loop => l.picks().prepared().commits().judged('drop', 'nobody meets this');
  const told = (l: Loop): Loop => l.deliver().send({ type: 'ended', role: 'main', end: { kind: 'done' }, page: PAGE });

  it('are followed by a longer wait each time, whatever became of them, and by a pause that says so', () => {
    const l = running();
    for (const [i, ms] of ITERATE.fruitlessMs.entries()) {
      const at = l.now;
      told(i % 2 ? rejected(l) : empty(l));
      if (ms > 0) {
        expect(l.step()).toEqual({ do: 'wait', why: 'fruitless', until: at + ms });
        l.after(ms);
      }
      expect(l.step()).toMatchObject({ do: 'next' });
      l.send({ type: 'next', gen: l.flat.gen });
    }
    expect(l.say).toEqual([]);
    rejected(l);
    const count = ITERATE.fruitlessMs.length + 1;
    expect(l.it).toMatchObject({ status: 'paused', troubles: 0, pause: { why: 'fruitless', note: expect.stringMatching(/#1 [\s\S]*API Error: overloaded[\s\S]*#6 [\s\S]*nobody meets this/) } });
    expect(l.say).toMatchObject([{ kind: 'paused', why: 'fruitless', count }]);
    expect(sayText(l.it, l.say[0]!, 'en')).toContain(`${count} jobs in a row came to nothing`);
    expect(sayText(l.it, l.say[0]!, 'zh-CN')).toContain(`连续 ${count} 件都没做出成果`);
    // Going on, it counts from the start, and does not wait for what is past.
    l.send({ type: 'resume' });
    told(l);
    expect(l.step()).toMatchObject({ do: 'next' });
    l.send({ type: 'next', gen: l.flat.gen });
    told(empty(l));
    expect(l.it.status).toBe('running');
    expect(l.step()).toMatchObject({ do: 'next' });
  });

  it('are counted from the last one that got through; one the person called off, or a round without one, is neither', () => {
    const l = running();
    const again = (): Loop => l.after(ITERATE.fruitlessMs.at(-1)!).send({ type: 'next', gen: l.flat.gen });
    told(empty(l));
    again();
    told(l.picks().send({ type: 'skip', reason: 'not this' }));
    expect(l.it.fruitless).toBe(1);
    again().picks({ kind: 'none', looked: 'everywhere' });
    expect(l.it.fruitless).toBe(1);
    l.after(ITERATE.noneMs[0]).send({ type: 'next', gen: l.flat.gen });
    told(rejected(l));
    expect(l.it.fruitless).toBe(2);
    again();
    // Merged, or on the shelf for the person to see to, it got through.
    for (const result of [{ kind: 'landed', sha: 'm1' }, { kind: 'ready' }, { kind: 'blocked', note: 'the project is not clean' }] as const) {
      const one = new Loop(structuredClone({ ...l.it, fruitless: 2 }));
      one.now = l.now;
      one.picks().prepared().commits().judged('pass').merged(result);
      expect([result.kind, one.it.fruitless]).toEqual([result.kind, undefined]);
    }
  });

  it('are waited out no longer once the person says something, or says to go on', () => {
    for (const how of ['said', 'go'] as const) {
      const l = running();
      for (let i = 0; i < 3; i++) told(empty(l)).after(i < 2 ? ITERATE.fruitlessMs[i]! : 0).send(i < 2 ? { type: 'next', gen: l.flat.gen } : { type: 'main', sha: 'm' });
      expect(l.step()).toMatchObject({ do: 'wait', why: 'fruitless' });
      if (how === 'go') l.send({ type: 'go' });
      else l.after(1).send({ type: 'said', role: 'main', text: 'the account is topped up' }).send({ type: 'ended', role: 'main', end: { kind: 'done' } });
      expect(l.step()).toMatchObject(how === 'go' ? { do: 'send', kind: 'opening' } : { do: 'wait', why: 'quiet' });
    }
  });
});

describe('clearing the main agent', () => {
  it('waits until the person has been quiet for half an hour', () => {
    const l = running().picks().prepared().commits().judged('pass').merged({ kind: 'ready' });
    l.deliver().send({ type: 'said', role: 'main', text: 'nice' }).send({ type: 'ended', role: 'main', end: { kind: 'done' }, page: PAGE });
    expect(l.step()).toEqual({ do: 'wait', why: 'quiet', until: l.now + ITERATE.quietMs });
    expect(l.after(ITERATE.quietMs).step({ busy: { main: true } })).toMatchObject({ do: 'wait', why: 'busy' });
    expect(l.step()).toMatchObject({ do: 'next' });
  });

  it('reminds once of a status page that was not written, or runs over a page', () => {
    for (const page of [undefined, { text: 'old', changed: false }, { text: 'x'.repeat(ITERATE.pageChars + 1), changed: true }]) {
      const l = running().picks().prepared().commits().judged('pass').merged({ kind: 'ready' }).deliver();
      l.send({ type: 'ended', role: 'main', end: { kind: 'done' }, ...(page ? { page } : {}) });
      expect(l.step()).toMatchObject({ do: 'send', role: 'main', kind: 'page', fresh: false });
      l.deliver().send({ type: 'ended', role: 'main', end: { kind: 'done' }, ...(page ? { page } : {}) });
      expect(l.flat.phase).toBe('rest');
    }
  });

  it('comes early past six tenths of the context: the page first, beside the job under way', () => {
    const l = running().deliver().send({ type: 'handIn', hand: NEXT });
    l.send({ type: 'ended', role: 'main', end: { kind: 'done' }, context: 0.61 });
    expect(l.flat.phase).toBe('prepare');
    expect(l.step()).toMatchObject({ do: 'send', role: 'main', kind: 'beforeClear', fresh: false, clear: true });
    expect(l.step({ busy: { main: true } })).toMatchObject({ do: 'prepare' });
    l.deliver().prepared();
    expect(l.step()).toMatchObject({ do: 'send', role: 'worker' });
    l.deliver().send({ type: 'ended', role: 'main', end: { kind: 'done' }, page: PAGE });
    expect(l.step()).toMatchObject({ do: 'send', role: 'main', kind: 'busy', fresh: true, clear: true });
    expect(messageFor(l.it, { role: 'main', kind: 'busy' }, CTX)).toContain('Job #1');
    l.deliver().send({ type: 'ended', role: 'main', end: { kind: 'done' } });
    expect(l.it.clear).toBeUndefined();
    expect(l.flat.turn).toMatchObject({ role: 'worker', sent: true });
  });

  it('skips the quiet half hour when the conversation is long and the page is fresh', () => {
    const l = running().picks().prepared().commits().judged('pass').merged({ kind: 'ready' }).deliver();
    l.send({ type: 'said', role: 'main', text: 'nice' }).send({ type: 'ended', role: 'main', end: { kind: 'done' }, page: PAGE, context: 0.7 });
    expect(l.step()).toMatchObject({ do: 'next' });
  });

  it('opens the round again after /clear, and says what is under way when a job is', () => {
    const l = running().deliver().send({ type: 'clear', atOnce: true });
    expect(l.step()).toMatchObject({ do: 'send', role: 'main', kind: 'opening' });
    l.picks().prepared().send({ type: 'clear', atOnce: true });
    expect(l.step()).toMatchObject({ do: 'send', role: 'main', kind: 'busy', clear: true });
  });

  it('writes the page first when the person asks from the strip', () => {
    const l = running().picks({ kind: 'none', looked: 'x' }).send({ type: 'clear', atOnce: false });
    expect(l.step()).toMatchObject({ kind: 'beforeClear' });
    l.deliver().send({ type: 'ended', role: 'main', end: { kind: 'done' }, page: PAGE });
    expect(l.it.round.n).toBe(2);
    expect(l.step()).toMatchObject({ kind: 'opening' });
  });

  it('gives up a clearing that cannot be sent, without touching the job', () => {
    const l = running().picks().prepared().send({ type: 'clear', atOnce: false });
    l.send({ type: 'trouble', gen: l.flat.gen, note: 'x', clear: true });
    expect(l.flat).toMatchObject({ phase: 'work', fails: 0 });
    expect(l.it.clear).toBeUndefined();
  });
});

describe('the status page', () => {
  const NONE: HandIn = { kind: 'none', looked: 'everywhere' };
  const over = (l: Loop, more: Partial<Extract<IterateEvent, { type: 'ended' }>> = {}): Loop => l.send({ type: 'ended', role: 'main', end: { kind: 'done' }, ...more });
  const told = (): Loop => running().picks().prepared().commits().judged('pass').merged({ kind: 'ready' }).after(MIN).deliver();
  const main = (l: Loop, kind: Parameters<typeof messageFor>[1]['kind']): string => messageFor(l.it, { role: 'main', kind }, CTX);

  it('is not asked for again once it was written with the command, and still is when it was not', () => {
    // The file is what the state holds by then: nothing about it looks changed.
    const same = { text: 'new', changed: false };
    expect(over(told().send({ type: 'wrote', text: 'new' }), { page: same }).it).toMatchObject({ phase: 'rest', page: { text: 'new' } });
    expect(over(told(), { page: same }).step()).toMatchObject({ kind: 'page' });

    const none = (l: Loop): Loop => over(l.send({ type: 'handIn', hand: NONE }), { page: same });
    expect(none(running().deliver().send({ type: 'wrote', text: 'new' })).it).toMatchObject({ phase: 'rest', rest: { why: 'none' } });
    expect(none(running().deliver()).step()).toMatchObject({ kind: 'page' });
    // Written in one turn, handed in only when reminded.
    const late = over(running().deliver().send({ type: 'wrote', text: 'new' }), { page: same });
    expect(late.flat.turn).toMatchObject({ kind: 'nudge' });
    expect(none(late.after(MIN).deliver()).flat.phase).toBe('rest');
  });

  it('has to hold the result: what was written while picking, or before the result was told, is not enough', () => {
    const l = running().deliver().send({ type: 'wrote', text: 'picking' }).send({ type: 'handIn', hand: NEXT });
    over(l).prepared().commits().judged('pass').merged({ kind: 'ready' });
    // The person's talk with it goes on while the job comes in.
    l.after(MIN).send({ type: 'wrote', text: 'talking' }).after(MIN).deliver();
    expect(over(l).step()).toMatchObject({ kind: 'page' });
  });

  it('is wanted anew after a clearing and in the next round', () => {
    const l = running().deliver().send({ type: 'wrote', text: 'new' }).send({ type: 'clear', atOnce: true }).deliver();
    expect(over(l.send({ type: 'handIn', hand: NONE })).step()).toMatchObject({ kind: 'page' });
    const next = over(told().send({ type: 'wrote', text: 'new' }));
    next.send({ type: 'next', gen: next.flat.gen }).deliver().send({ type: 'handIn', hand: NONE });
    expect(over(next).step()).toMatchObject({ kind: 'page' });
  });

  it('is not the main agent\'s doing when the person saved it', () => {
    const l = told().send({ type: 'page', text: 'theirs' });
    expect(over(l, { page: { text: 'theirs', changed: false } }).step()).toMatchObject({ kind: 'page' });
  });

  it('counts for a clearing only when it was written after what was said', () => {
    const rests = over(told().send({ type: 'wrote', text: 'new' }));
    rests.after(MIN).send({ type: 'said', role: 'main', text: 'and the footer' });
    expect(over(rests, { context: 0.7 }).step()).toMatchObject({ kind: 'beforeClear' });
  });

  it('knows what the main agent last saw, by whatever way, and takes the last reading where a state does not say', () => {
    const l = running();
    expect(knownPage(l.it)).toBe('');
    // As a gateway of before left it: nothing says what was seen.
    l.it.page = { text: 'read once', at: T0 };
    expect(knownPage(l.it)).toBe('read once');
    l.send({ type: 'page', text: 'theirs' });
    expect(knownPage(l.it)).toBe('read once');
    expect(knownPage(l.send({ type: 'page', text: 'theirs again' }).it)).toBe('read once');
    expect(knownPage(l.send({ type: 'saw', text: 'theirs again' }).it)).toBe('theirs again');
    expect(knownPage(l.send({ type: 'wrote', text: 'mine' }).it)).toBe('mine');
    // Straight in the file.
    expect(knownPage(over(l.deliver(), { page: { text: 'by hand', changed: true } }).it)).toBe('by hand');
  });

  it('is shown where it is asked for when the person changed it meanwhile, and only then', () => {
    const l = told().send({ type: 'wrote', text: 'mine' });
    for (const kind of ['result', 'page', 'beforeClear', 'nudge'] as const) expect(main(l, kind), kind).not.toContain('after you last saw it');
    l.send({ type: 'page', text: 'mine, and theirs' });
    for (const kind of ['result', 'page', 'beforeClear', 'nudge'] as const) {
      expect(main(l, kind), kind).toMatch(/after you last saw it[^]*mine, and theirs/);
      expect(shownPage(l.it, kind), kind).toBe('mine, and theirs');
    }
  });

  it('opens a round whole, or is not taken for seen: a page that is cut there was not', () => {
    const l = running().send({ type: 'page', text: 'short' });
    expect(main(l, 'opening')).toContain('short');
    expect(shownPage(l.it, 'opening')).toBe('short');
    l.send({ type: 'page', text: 'x'.repeat(ITERATE.pageChars + 1) });
    expect(main(l, 'opening')).toContain('was cut here; `fleetherd iterate page` shows all of it');
    expect(shownPage(l.it, 'opening')).toBeUndefined();
  });

  it('is part of a draft that is begun again, or the notes of the one before would be written over', () => {
    const l = new Loop(fresh({ direction: undefined }));
    expect(main(l, 'draft')).not.toContain('# Status page');
    expect(main(l.send({ type: 'wrote', text: 'the search is slow' }), 'draft')).toContain('the search is slow');
  });

  it('is asked for again with the reason when the one in a reply was not saved, three times at most', () => {
    const l = told();
    for (let i = 0; i <= ITERATE.nudges.main; i++) {
      over(l, { unsaved: `not saved ${i}` });
      expect(l.step()).toMatchObject({ kind: 'page' });
      expect(main(l, 'page')).toContain(`not saved ${i}`);
      expect(main(l, 'page')).not.toContain('has not been updated');
      l.after(MIN).deliver();
    }
    expect(over(l, { unsaved: 'x' }).flat.phase).toBe('rest');
  });

  it('keeps that reason when the turn that was told of it breaks off', () => {
    const l = over(told(), { unsaved: 'too long' }).deliver().send({ type: 'ended', role: 'main', end: { kind: 'failed', note: 'x' } });
    expect(main(l, 'page')).toContain('too long');
  });

  it('is not lost to a clearing, nor to a draft, because the one in the reply was not saved', () => {
    const l = running().picks(NONE).send({ type: 'clear', atOnce: false }).deliver();
    expect(over(l, { unsaved: 'too long' }).step()).toMatchObject({ kind: 'beforeClear' });
    expect(main(l, 'beforeClear')).toContain('too long');
    // Once more, not for ever.
    expect(over(l.deliver(), { unsaved: 'too long' }).step()).toMatchObject({ kind: 'opening' });

    const drafts = new Loop(fresh({ direction: undefined })).deliver().send({ type: 'handIn', hand: { kind: 'ask', question: '', options: [], direction: '# For us' } });
    expect(over(drafts, { unsaved: 'too long' }).step()).toMatchObject({ kind: 'page', fresh: false });
    expect(over(drafts.deliver()).step()).toEqual({ do: 'wait', why: 'draft' });
  });

  it('says what is wrong with a text that is none', () => {
    expect(pageRefusal('')).toContain('nothing was written');
    expect(pageRefusal('x'.repeat(ITERATE.pageChars))).toBeUndefined();
    expect(pageRefusal('x'.repeat(4812), 'zh-CN')).toBe('没保存：有 4812 字，删到 4000 字以内再交');
  });
});

describe('the person steers', () => {
  it('pauses without losing what the running turn brings, and goes on from there', () => {
    const l = running().picks().prepared().deliver().send({ type: 'pause' });
    expect(l.say).toEqual([]);
    l.send({ type: 'ended', role: 'worker', end: { kind: 'done' }, head: 'aaa1' });
    expect(l.flat).toMatchObject({ status: 'paused', phase: 'check' });
    expect(l.step()).toEqual({ do: 'wait', why: 'paused' });
    l.send({ type: 'resume' });
    expect(l.step()).toMatchObject({ do: 'send', role: 'reviewer' });
  });

  it('takes /stop for a pause: nothing starts that turn again behind their back', () => {
    const l = running().picks().prepared().deliver().send({ type: 'ended', role: 'worker', end: { kind: 'stopped' } });
    expect(l.it).toMatchObject({ status: 'paused', pause: { why: 'stopped' } });
    l.send({ type: 'resume' });
    expect(l.step()).toMatchObject({ do: 'send', role: 'worker', kind: 'nudge' });
  });

  it('calls a job off, with the reason kept for the main agent', () => {
    const l = running().picks().prepared().deliver().send({ type: 'skip', reason: 'the header goes away anyway' });
    expect(l.records.at(-1)).toMatchObject({ outcome: 'skipped' });
    const text = messageFor(l.it, { role: 'main', kind: 'result' }, CTX);
    expect(text).toContain('the person called it off');
    expect(text).toContain('the header goes away anyway');
  });

  it('keeps what is said to the worker, and says whom it was said to', () => {
    const l = running().picks().prepared().deliver().send({ type: 'said', role: 'worker', text: 'use the small icon' });
    expect(l.it.lastSaidAt).toBeUndefined();
    expect(messageFor(l.it, { role: 'main', kind: 'opening' }, CTX)).toContain('(said to the agent doing the job) use the small icon');
  });

  it('ends with the job under way called off, and can be taken up again with its shelf', () => {
    const l = running().finish().picks().send({ type: 'end' });
    expect(l.flat).toMatchObject({ status: 'ended', shelf: [{ n: 1 }] });
    expect(l.flat.item).toBeUndefined();
    l.send({ type: 'ended', role: 'main', end: { kind: 'done' } });
    expect(l.step()).toEqual({ do: 'wait', why: 'ended' });
    l.send({ type: 'accept', n: 1 });
    expect(landingOf(l.it, {})?.n).toBe(1);
    l.send({ type: 'resume' });
    expect(l.step()).toMatchObject({ do: 'send', kind: 'opening' });
  });
});

describe('a draft', () => {
  it('has the main agent write the direction, and starts only on the person\'s word', () => {
    const l = new Loop(fresh({ direction: undefined }));
    expect(l.step()).toMatchObject({ do: 'send', role: 'main', kind: 'draft', fresh: true });
    expect(l.send({ type: 'start' }).it.status).toBe('draft');
    expect(refusalOf(l.it, 'main', NEXT, { evidence: 0, evidenceDir: '' })).toContain('not started');
    l.deliver().send({ type: 'handIn', hand: { kind: 'ask', question: 'who uses it?', options: [], direction: '# For\nus' } });
    l.send({ type: 'ended', role: 'main', end: { kind: 'done' } });
    expect(l.it).toMatchObject({ status: 'draft', direction: { text: '# For\nus', by: 'main' }, asks: [{ question: 'who uses it?' }] });
    // The page is theirs to correct now, and what it is unsure of theirs to hear of.
    expect(sayText(l.it, l.say[0]!, 'en')).toContain('Least sure of: who uses it?');
    expect(l.step()).toEqual({ do: 'wait', why: 'draft' });
    l.send({ type: 'direction', text: 'For everyone' }).send({ type: 'start' });
    expect(l.it).toMatchObject({ status: 'running', direction: { text: 'For everyone', by: 'person' }, asks: [] });
  });

  it('takes the place of the one before, and of what that was unsure of', () => {
    const drafts = (question: string): HandIn => ({ kind: 'ask', question, options: [], direction: `about ${question}` });
    const l = new Loop(fresh({ direction: undefined })).deliver().send({ type: 'handIn', hand: drafts('one?') }).send({ type: 'ended', role: 'main', end: { kind: 'done' } });
    l.send({ type: 'clear', atOnce: false }).deliver().send({ type: 'handIn', hand: drafts('two?') });
    expect(l.it).toMatchObject({ direction: { text: 'about two?' }, asks: [{ question: 'two?' }] });
    expect(l.it.asks).toHaveLength(1);
  });

  it('is corrected after what the person said, with nothing left to ask', () => {
    const page = (question: string): HandIn => ({ kind: 'ask', question, options: [], direction: `about ${question}` });
    const l = new Loop(fresh({ direction: undefined })).deliver().send({ type: 'handIn', hand: page('who?') }).send({ type: 'ended', role: 'main', end: { kind: 'done' } });
    l.send({ type: 'said', role: 'main', text: 'only me; the docs first' });
    const parsed = parseHandIn(['ask'], 'direction:\nFor one person');
    if (!parsed.ok || !takenNow(parsed.hand)) throw new Error('not taken');
    expect(refusalOf(l.it, 'main', parsed.hand, { evidence: 0, evidenceDir: '' })).toBeUndefined();
    l.say.length = 0;
    l.send({ type: 'handIn', hand: parsed.hand });
    expect(l.it).toMatchObject({ direction: { text: 'For one person', by: 'main' }, asks: [] });
    expect(l.say).toEqual([]);
    // Over a page of the person's own, and once it runs, what is suggested is put to them with a question.
    l.send({ type: 'direction', text: 'Mine.' });
    expect(refusalOf(l.it, 'main', parsed.hand, { evidence: 0, evidenceDir: '' })).toContain('question');
    l.send({ type: 'start' });
    expect(refusalOf(l.it, 'main', parsed.hand, { evidence: 0, evidenceDir: '' })).toContain('question');
  });

  it('is told that it changes nothing itself, and what to do with what the person says', () => {
    const text = messageFor(new Loop(fresh({ direction: undefined })).it, { role: 'main', kind: 'draft' }, CTX);
    expect(text).toContain('You do not change the project');
    expect(text).toContain('hand the whole page in again');
  });

  it('is not started again after /stop, until /clear asks for it', () => {
    const l = new Loop(fresh({ direction: undefined })).deliver().send({ type: 'ended', role: 'main', end: { kind: 'stopped' } });
    expect(l.step()).toEqual({ do: 'wait', why: 'draft' });
    l.send({ type: 'clear', atOnce: true });
    expect(l.step()).toMatchObject({ do: 'send', kind: 'draft' });
  });

  it('is asked for in its own words again when a reminder breaks off: there is no round to open yet', () => {
    const l = new Loop(fresh({ direction: undefined })).deliver().send({ type: 'ended', role: 'main', end: { kind: 'done' } }).deliver();
    l.send({ type: 'ended', role: 'main', end: { kind: 'failed', note: 'x' } }).after(ITERATE.retryMs[0]!);
    expect(l.step()).toMatchObject({ do: 'send', kind: 'nudge' });
  });

  it('is given up aloud when the main agent never hands one in', () => {
    const l = new Loop(fresh({ direction: '' }));
    for (let i = 0; i < 4; i++) l.deliver().send({ type: 'ended', role: 'main', end: { kind: 'done' }, reply: 'I would rather talk about it.' });
    expect(l.flat.turn).toBeUndefined();
    expect(l.say).toEqual([{ kind: 'draftFailed', note: 'I would rather talk about it.' }]);
  });

  it('does not write over a page the person has worked on', () => {
    const l = new Loop(fresh()).send({ type: 'handIn', hand: { kind: 'ask', question: 'better?', options: [], direction: 'Mine.' } });
    expect(l.it.direction.text).toBe('Make the queue easy to follow.');
    expect(l.it.asks).toMatchObject([{ direction: 'Mine.' }]);
  });
});

describe('a restart', () => {
  it('leaves every state with something due or somebody to wait for', () => {
    const l = running();
    const seen: string[] = [];
    // The state on disk between any two events, with nobody busy: a turn that is out is heard of again.
    const check = (): void => {
      const step = l.step();
      seen.push(`${l.flat.phase}:${step.do}`);
      if (step.do === 'wait') expect(step.why === 'turn' ? l.flat.turn?.sent : step.until, JSON.stringify([l.flat.phase, step])).toBeTruthy();
    };
    check();
    l.deliver();
    check();
    l.send({ type: 'handIn', hand: NEXT }).send({ type: 'ended', role: 'main', end: { kind: 'done' } });
    check();
    l.prepared();
    check();
    l.commits();
    check();
    l.judged('redo');
    check();
    l.commits('aaa2').judged('pass');
    check();
    l.merged({ kind: 'ready' });
    check();
    l.deliver().send({ type: 'ended', role: 'main', end: { kind: 'done' }, page: PAGE });
    check();
    expect(seen).toEqual(['choose:send', 'choose:wait', 'prepare:prepare', 'work:send', 'check:send', 'work:send', 'merge:merge', 'wrap:send', 'rest:next']);
  });

  it('sends again what may not have gone out, in a clean conversation', () => {
    const l = running().picks().prepared();
    // Handed over but never recorded: its end is not taken for an answer, and the job goes out again.
    l.send({ type: 'ended', role: 'worker', end: { kind: 'done' }, head: 'aaa1' });
    expect(l.step()).toMatchObject({ do: 'send', role: 'worker', kind: 'opening', fresh: true });
  });
});

describe('what is handed in', () => {
  it('reads the four parts, in either language, however they are dressed up', () => {
    const want = { ok: true, hand: { kind: 'next', what: 'a\nmore: of a', evidence: 'b', done: 'c', verify: 'd' } };
    expect(parseHandIn(['next'], 'what: a\nmore: of a\nevidence: b\ndone: c\nverify: d')).toEqual(want);
    expect(parseHandIn(['NEXT'], '做什么：a\nmore: of a\n证据：b\n做成什么样算对：c\n怎么验：d')).toEqual(want);
    expect(parseHandIn(['next'], '## what\na\nmore: of a\n\n**evidence:** b\n**done**: c\n# verify\nd')).toEqual(want);
  });

  it('takes a part\'s name once: the same word later is text', () => {
    const r = parseHandIn(['next'], 'what: a\nevidence: b\nevidence: still b\ndone: c\nverify: d');
    expect(r).toMatchObject({ ok: true, hand: { evidence: 'b\nevidence: still b' } });
  });

  it('says what is missing, unknown, empty or too long', () => {
    const error = (words: string[], body: string): string => {
      const r = parseHandIn(words, body);
      return r.ok ? '' : r.error;
    };
    expect(error(['next'], 'what: a\nverify: d')).toContain('evidence, done');
    expect(error(['later'], 'x')).toContain('"later"');
    expect(error(['verdict', 'maybe'], 'x')).toContain('"maybe"');
    expect(error(['none'], '  ')).toContain('nothing was written');
    expect(error(['none'], 'x'.repeat(ITERATE.fieldChars + 1))).toContain('looked');
    expect(error(['ask'], 'options:\n- a')).toContain('question');
  });

  it('reads a question with choices, one without, and a whole new page', () => {
    expect(parseHandIn(['ask'], 'question: which?\noptions:\n- one\n2. two')).toEqual({ ok: true, hand: { kind: 'ask', question: 'which?', options: ['one', 'two'] } });
    expect(parseHandIn(['ask'], 'Should it go?')).toEqual({ ok: true, hand: { kind: 'ask', question: 'Should it go?', options: [] } });
    expect(parseHandIn(['ask'], 'question: ok?\ndirection:\n# For\nus\noptions: none\n# Question\n- x')).toEqual({
      ok: true,
      hand: { kind: 'ask', question: 'ok?', options: [], direction: '# For\nus\noptions: none\n# Question\n- x' },
    });
  });

  it('finds the block an agent without the command ends its reply with', () => {
    const body = 'what: a\nevidence:\n```\nlog\n```\ndone: c\nverify: d';
    expect(handInBlock(`Here it is.\n\n\`\`\`iterate next\n${body}\n\`\`\`\n`)).toEqual({ words: ['next'], body, closed: true });
    expect(handInBlock('~~~ fleetherd iterate verdict pass\nfine\n~~~')).toMatchObject({ words: ['verdict', 'pass'], body: 'fine' });
    expect(handInBlock('```iterate\nnone\nlooked around\n```')).toMatchObject({ words: ['none'], body: 'looked around' });
    expect(handInBlock('```iterate next\nwhat: first\n```\nno, this:\n```iterate none\nnothing')).toEqual({ words: ['none'], body: 'nothing', closed: false });
    expect(handInBlock('I would iterate on it.\n```sh\nfleetherd iterate next\n```')).toBeUndefined();
  });

  it('finds it without what stood beside the fence, which a web page may drop', () => {
    const body = 'what: a\nevidence:\n```\nlog\n```\ndone: c\nverify: d';
    // As a Gemini page handed on "```iterate next" (2026-12-23).
    expect(handInBlock(`Picked.\n\n\`\`\`\n${body}\n\`\`\``)).toEqual({ words: ['next'], body, closed: true });
    expect(handInBlock('```\nquestion: which?\n```')).toMatchObject({ words: ['ask'], body: 'question: which?' });
    // The way it is asked for: the words inside.
    expect(handInBlock(`\`\`\`\niterate next\n${body}\n\`\`\``)).toEqual({ words: ['next'], body, closed: true });
    expect(handInBlock('```text\n\niterate verdict pass\nfine\n```')).toMatchObject({ words: ['verdict', 'pass'], body: 'fine' });
    // Or the command written out, which it could not run.
    expect(handInBlock("```\nfleetherd iterate none - <<'EOF'\nlooked around\nEOF\n```")).toMatchObject({ body: 'looked around' });
    expect(handInBlock('Tests pass:\n```\nok 5\n```')).toBeUndefined();
    expect(endsUnnamed('Reason: fine\n\n```\nReason: it works\n```\n')).toBe(true);
    expect(endsUnnamed('```\nok 5\n```\nI am still at it.')).toBe(false);
    expect(endsUnnamed(`\`\`\`\n${body}\n\`\`\``)).toBe(false);
  });

  it('finds the status page beside a hand-in, before it or after it', () => {
    const page = '```\niterate page\n# Now\nit works\n```';
    const none = '```\niterate none\nlooked around\n```';
    for (const reply of [`Done.\n\n${page}\n\nAnd the round:\n\n${none}`, `${none}\n\n${page}\n`]) {
      const { page: found, rest } = pageBlock(reply);
      expect(found, reply).toEqual({ body: '# Now\nit works', closed: true });
      expect(handInBlock(rest), reply).toEqual({ words: ['none'], body: 'looked around', closed: true });
    }
    expect(pageBlock(page).page).toEqual({ body: '# Now\nit works', closed: true });
    expect(handInBlock(pageBlock(page).rest)).toBeUndefined();
    expect(pageBlock('```iterate page\n# Now\n```').page).toMatchObject({ body: '# Now' });
    expect(pageBlock("```\nfleetherd iterate page - <<'EOF'\n# Now\nEOF\n```").page).toMatchObject({ body: '# Now' });
    expect(pageBlock('```\niterate page\n# Now').page).toEqual({ body: '# Now', closed: false });
    // Of two the later one.
    expect(pageBlock(`${page}\nNo, this:\n\`\`\`iterate page\nit fails\n\`\`\``)).toMatchObject({ page: { body: 'it fails' }, rest: 'No, this:' });
  });

  it('takes the blocks inside a page for a part of it, and a page inside a hand-in for a part of that', () => {
    const body = '# Now\nRun\n```\nnpm test\n```\nor\n```\nfleetherd iterate none\n```\n## Next\nmore';
    const { page, rest } = pageBlock(`\`\`\`\niterate page\n${body}\n\`\`\`\n\n\`\`\`\niterate none\nx\n\`\`\``);
    expect(page).toEqual({ body, closed: true });
    expect(handInBlock(rest)).toMatchObject({ words: ['none'], body: 'x' });
    const job = '```\niterate next\nwhat: a\nevidence:\n```\nfleetherd iterate page\n```\ndone: c\nverify: d\n```';
    expect(pageBlock(job)).toEqual({ rest: job });
  });

  it('takes no page from a reply that goes on after it: it only shows somebody the command', () => {
    expect(pageBlock("Like this:\n```\nfleetherd iterate page - <<'EOF'\nthe whole page\nEOF\n```\nThen look at it.").page).toBeUndefined();
    expect(pageBlock('I turned over the page.').page).toBeUndefined();
  });

  it('reads a value folded the way YAML has it', () => {
    const text = 'what: |\n  Tags\n    - one\nevidence: |-\n  seen\ndone: c\nverify: a | b';
    expect(parseHandIn(['next'], text)).toEqual({ ok: true, hand: { kind: 'next', what: 'Tags\n  - one', evidence: 'seen', done: 'c', verify: 'a | b' } });
  });

  it('is taken only from the agent whose turn it is', () => {
    const l = running();
    const ctx = { evidence: 1, evidenceDir: '' };
    const verdict = { kind: 'verdict' as const, verdict: 'pass' as const, reason: 'x', notes: [] };
    expect(refusalOf(l.it, 'worker', NEXT, ctx)).toContain('committing');
    expect(refusalOf(l.it, 'reviewer', NEXT, ctx)).toContain('main agent');
    expect(refusalOf(l.it, 'main', verdict, ctx)).toContain('checking');
    expect(refusalOf(l.it, 'reviewer', verdict, ctx)).toContain('no check is running');
    l.picks();
    expect(refusalOf(l.it, 'main', NEXT, ctx)).toContain('#1');
    expect(refusalOf(l.it, 'main', { kind: 'none', looked: 'x' }, ctx)).toContain('no result is due');
    expect(refusalOf(l.send({ type: 'end' }).it, 'main', NEXT, ctx)).toContain('ended');
  });
});

describe('who does what', () => {
  const agents = [{ id: 'cc' }, { id: 'cx' }, { id: 'cc@myhost', host: 'myhost' }];
  const ctx = { defaults: { worker: { agent: 'cx', model: 'm1' } }, fallback: 'cc', agents, host: 'local' };

  it('follows the default as it is now, and keeps to its own when it names one', () => {
    expect(resolveRole('worker', { follow: true }, ctx)).toEqual({ ok: true, value: { agent: 'cx', model: 'm1' }, from: 'default' });
    expect(resolveRole('worker', { follow: true }, { ...ctx, defaults: { worker: { agent: 'cc' } } })).toMatchObject({ value: { agent: 'cc' } });
    expect(resolveRole('main', { follow: true }, ctx)).toMatchObject({ value: { agent: 'cc' } });
    expect(resolveRole('worker', { follow: false, agent: 'cc', effort: 'high' }, ctx)).toEqual({ ok: true, value: { agent: 'cc', effort: 'high' }, from: 'own' });
  });

  it('refuses an agent that is gone, or on another machine than the project', () => {
    expect(resolveRole('main', { follow: false, agent: 'old' }, ctx)).toEqual({ ok: false, why: 'missing', agent: 'old' });
    expect(resolveRole('main', { follow: false, agent: 'cc@myhost' }, ctx)).toEqual({ ok: false, why: 'elsewhere', agent: 'cc@myhost' });
    expect(resolveRole('main', { follow: false, agent: 'cc@myhost' }, { ...ctx, host: 'myhost' })).toMatchObject({ ok: true });
  });
});

describe('the texts', () => {
  it('leave no placeholder unfilled and no dictionary entry behind, in either language', () => {
    const l = running().finish().picks({ kind: 'ask', question: 'q', options: [] }).send({ type: 'go' }).picks().prepared().commits();
    l.send({ type: 'said', role: 'main', text: 'faster' });
    l.it.entries = [...Array.from({ length: ITERATE.shelf }, () => shelfOf(l.it)[0]!), ...l.it.entries.filter((e) => e.state === 'doing')];
    const all: Array<Parameters<typeof messageFor>[1]> = [
      ...(['draft', 'opening', 'busy', 'nudge', 'result', 'page', 'beforeClear'] as const).map((kind) => ({ role: 'main' as const, kind })),
      ...(['opening', 'nudge', 'redo', 'conflict', 'broken'] as const).map((kind) => ({ role: 'worker' as const, kind })),
      ...(['opening', 'nudge'] as const).map((kind) => ({ role: 'reviewer' as const, kind })),
    ];
    for (const locale of ['en', 'zh-CN'] as const) {
      for (const step of all) {
        const at = `${locale} ${step.role} ${step.kind}`;
        expect(messageFor(l.it, step, { ...CTX, locale }), at).not.toMatch(/\{\w+\}|undefined|\b(?:main|worker|reviewer|refuse|outcome)\.[a-z]/);
        expect(headerFor(l.it, step, locale), at).not.toMatch(/\{\w+\}|undefined|header\./);
      }
      expect(/[一-鿿]/.test(messageFor(l.it, { role: 'main', kind: 'opening' }, { ...CTX, locale }))).toBe(locale === 'zh-CN');
    }
  });

  it('show both ways to hand in to every agent that has to', () => {
    const l = running().picks().prepared().commits();
    for (const locale of ['en', 'zh-CN'] as const) {
      for (const [role, block] of [['main', '```\niterate next\n'], ['reviewer', '```\niterate verdict pass\n']] as const) {
        const text = messageFor(l.it, { role, kind: 'opening' }, { ...CTX, locale });
        expect(text).toContain('fleetherd iterate ');
        expect(text).toContain(block);
        // The example itself is one that is taken.
        expect(handInBlock(text)).toMatchObject({ words: role === 'main' ? ['next'] : ['verdict', 'pass'], closed: true });
      }
    }
  });

  it('keep the main agent\'s opening to what fits: the newest words, twenty records, one page', () => {
    const l = running();
    for (let i = 0; i < 40; i++) l.send({ type: 'said', role: 'main', text: `word ${i} ${'x'.repeat(400)}` });
    l.send({ type: 'page', text: 'p'.repeat(ITERATE.pageChars * 2) });
    const text = messageFor(l.it, { role: 'main', kind: 'opening' }, CTX);
    expect(text).toContain('word 39');
    expect(text).not.toContain('word 0 ');
    expect(text.length).toBeLessThan(ITERATE.wordsChars + ITERATE.pageChars + 6_000);
  });

  it('name a job by the first line of what is to be done', () => {
    expect(titleOf('\n## **Fix** the `queue`\nmore')).toBe('Fix the queue');
    expect(titleOf('x'.repeat(80))).toHaveLength(60);
    expect(titleOf(`修掉「改书时把评分弄丢」的问题。src/store.js 的 updateBook 只保留${'几个字段'.repeat(12)}。`)).toBe('修掉「改书时把评分弄丢」的问题');
    expect(titleOf(`Keep the rating in store.js when a book is changed. ${'More of it. '.repeat(8)}`)).toBe('Keep the rating in store.js when a book is changed');
    expect(titleOf('Fix a.js. Then b.js')).toBe('Fix a.js. Then b.js');
    // Begun with a block of code, it is called by what is said about that, or else by the code: never by the block's language.
    expect(titleOf('```js\nsave(book)\n```\nloses the rating')).toBe('loses the rating');
    expect(titleOf('~~~\nsave(book)\n~~~')).toBe('save(book)');
    expect(titleOf('```js save(book)```')).toBe('js save(book)');
  });

  it('list the whole log newest first', () => {
    const l = running().finish('a1').finish('a2');
    expect(recordsText(l.it.recent, { branch: 'main', locale: 'en' }).split('\n').map((s) => s.slice(0, 4))).toEqual(['- #2', '- #1']);
  });

  it('list the latest fifty records unless told to list all, and say how many are left out', () => {
    const records = Array.from({ length: 53 }, (_, i): IterateRecord => ({ key: i === 51 ? 'r9' : String(i + 1), at: T0, outcome: i === 51 ? 'none' : 'landed', title: `job ${i + 1}` }));
    const o = { branch: 'main', locale: 'en' } as const;
    const lines = recordsText(records, o).split('\n');
    expect(lines.slice(0, 3)).toEqual(['- #53 job 53 (passed the check and is in main)', '- r9 job 52 (nothing found)', '- #51 job 51 (passed the check and is in main)']);
    expect(lines).toHaveLength(ITERATE.recordsListed + 2);
    expect(lines.at(-1)).toBe('3 older ones are not listed; `fleetherd iterate records --all` lists every one');
    expect(recordsText(records, { ...o, id: 'abc123' })).toContain('iterate records abc123 --all');
    expect(recordsText(records, { ...o, all: true }).split('\n')).toHaveLength(53);
    expect(recordsText([], o)).toBe('(nothing yet)');
  });

  it('tell everything about one record', () => {
    const note = `it drops every fourth key\n${'and more '.repeat(60)}end`;
    const r: IterateRecord = { key: '12', at: T0, outcome: 'landed', title: 'Fix the search', note, commit: 'c'.repeat(40), landed: 'd'.repeat(40), sentBack: 1, evidence: [{ file: '12/2/out.txt', name: 'out.txt', size: 9 }] };
    const o = { branch: 'main', locale: 'en', tz: 'UTC', evidenceDir: '/g/evidence' } as const;
    expect(recordText(r, o)).toBe(
      `#12 Fix the search\n\nResult: passed the check and is in main\nWhen: 2026-01-05 02:00 (UTC)\nCommit: ${'c'.repeat(40)}\nMerged as: ${'d'.repeat(40)}\nSent back: 1\nUsed: -\n` +
        `Evidence, in /g/evidence on the gateway's machine:\n- 12/2/out.txt (9 B)\n\nReason:\n${note}`
    );
    expect(recordText({ key: 'r3', at: T0, outcome: 'none', title: 'the tests' }, { ...o, reason: 'nothing there' })).toBe('r3 the tests\n\nResult: nothing found\nWhen: 2026-01-05 02:00 (UTC)\nUsed: -\n\nReason:\nnothing there');
  });

  it('name the command for the page and the records, and no file of either', () => {
    const l = running().finish().picks().prepared().commits().judged('pass').merged({ kind: 'ready' });
    const draft = new Loop(fresh({ direction: undefined }));
    for (const locale of ['en', 'zh-CN'] as const) {
      for (const [it, kind] of [[l.it, 'opening'], [l.it, 'result'], [l.it, 'page'], [l.it, 'beforeClear'], [l.it, 'nudge'], [draft.it, 'draft']] as const) {
        const text = messageFor(it, { role: 'main', kind }, { ...CTX, locale });
        expect(text, `${locale} ${kind}`).toMatch(/^fleetherd iterate page - <<'EOF'$/m);
        expect(text, `${locale} ${kind}`).not.toMatch(/status\.md|records\.md/);
      }
      expect(messageFor(l.it, { role: 'main', kind: 'opening' }, { ...CTX, locale })).toContain('`fleetherd iterate records`');
    }
  });

  it('answer a hand-in with what comes next', () => {
    const l = running().picks().prepared().commits('abcdef0123456');
    expect(tookText(l.it, { kind: 'verdict', verdict: 'pass', reason: 'x', notes: [] })).toContain('abcdef012');
    expect(tookText(l.it, NEXT)).toBe(tIterate('en', 'took.next'));
  });
});

describe('the results card', () => {
  it('is due once a day from the hour set, late rather than never', () => {
    const l = running();
    const tz = 'Asia/Shanghai'; // T0 is 10:00 there
    expect(cardDue(l.it, T0, tz)).toBe('2026-01-05');
    expect(cardDue(l.it, T0 - 2 * 60 * MIN, tz)).toBeUndefined();
    l.send({ type: 'carded', day: '2026-01-05' });
    expect(cardDue(l.it, T0 + 60 * MIN, tz)).toBeUndefined();
    expect(cardDue(l.it, T0 + 24 * 60 * MIN, tz)).toBe('2026-01-06');
  });

  it('says what waits, what landed since the last one and what is asked, or nothing at all', () => {
    const l = running();
    expect(cardText(l.it, '2026-01-05', 'en')).toBeUndefined();
    l.finish('a1').after(MIN).send({ type: 'carded', day: '2026-01-05' }).after(MIN).finish('a2');
    l.send({ type: 'accept', n: 1 }).send({ type: 'merged', n: 1, result: { kind: 'landed', sha: 'm1' } });
    const text = cardText(l.it, '2026-01-06', 'en')!;
    expect(text).toContain('Waiting for you (1):\n- #2');
    expect(text).toContain('In main since the last card (1):\n- #1');
  });
});
