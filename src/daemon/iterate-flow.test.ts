import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { IterateEntry } from '../core/iterate.js';
import { asVersion2 } from '../core/iterate.test-helpers.js';
import type { ConversationId } from '../types.js';
import { IterateStore } from './iterate-store.js';
import { CODE, DOCS, gate, git, JOB, LONG, useWorlds, willing, World } from './iterate-world.test-helpers.js';

/** The loop from end to end: jobs picked several at a time, in a topic of their own, beside the one that is done. */

useWorlds();

const job = (what: string, touches = ''): string => `what: ${what}\nevidence: seen it\ndone: it is there\nverify: look${touches ? `\ntouches: ${touches}` : ''}`;
const THREE = ['Say what the app is', 'Say how to start it', 'Say who made it'];
const block = (words: string, text: string): string => `\`\`\`\niterate ${words}\n${text}\n\`\`\``;

/** Started, with the first picking handing in these by command and every later one nothing. */
async function picking(jobs: readonly string[], files = CODE): Promise<World> {
  const w = await World.started(files);
  w.acts.pick = async (_t, n) => {
    for (const text of n === 1 ? jobs : []) await w.handIn('pick', ['next'], job(text));
    if (n > 1) await w.handIn('pick', ['none'], 'nothing else');
  };
  return w;
}
const byNumber = (w: World): IterateEntry[] => [...w.it.entries].sort((a, b) => a.n - b.n);
const picks = (w: World): string[] => [...w.topics.values()].filter((t) => t.name.startsWith('Picking')).map((t) => t.name);
/** A turn that goes on for as long as the test does. */
const never = (): Promise<void> => gate().wait;
const thread = (key: ConversationId): string => key.split('#').at(-1)!;

describe('several jobs in one picking', () => {
  it.each(['commands', 'blocks at the end of a reply'] as const)('are handed in by %s, and done one after another without asking again', async (how) => {
    const w = await World.started(DOCS);
    const answers: string[] = [];
    w.acts.pick = async (_t, n) => {
      if (n > 1) return void (await w.handIn('pick', ['none'], 'nothing else'));
      if (how !== 'commands') return `Found three.\n\n${THREE.map((t) => block('next', job(t))).join('\n\n')}\n\nThat is all.`;
      for (const t of THREE) answers.push((await w.handIn('pick', ['next'], job(t))).text);
    };
    await w.until(() => w.landed(3), 'all three in');
    expect(answers).toEqual(how === 'commands' ? ['#1 is queued', '#2 is queued', '#3 is queued'] : []);
    expect(w.log()).toEqual(['Merge: job 3', 'job 3', 'Merge: job 2', 'job 2', 'Merge: job 1', 'job 1', 'first']);
    expect(w.to('worker').map((s) => THREE.findIndex((t) => s.text.includes(t)))).toEqual([0, 1, 2]);
    // One message for all three, in a topic of its own; the main one was sent nothing.
    expect(w.to('pick')[0]).toMatchObject({ header: '**Iteration · picking, round 1**' });
    expect(w.to('pick').filter((s) => s.header.includes('round 1'))).toHaveLength(1);
    expect(w.to('main')).toEqual([]);
    expect([1, 2, 3].map((n) => w.panel.record(w.id, String(n))!.topics!.pick)).toEqual(Array(3).fill(w.panel.record(w.id, 'r1')!.topics!.pick));
    expect(w.panel.record(w.id, 'r1')).toMatchObject({ outcome: 'picked', title: '#1, #2, #3' });
  }, LONG);

  it('are asked for once more where one was not taken, and only that one', async () => {
    const w = await World.started(CODE);
    const wrong = block('next', 'what: Say how to start it\nevidence: seen it');
    w.acts.worker = never;
    w.acts.pick = (_t, n) => (n === 1 ? [block('next', job(THREE[0]!)), wrong, block('next', job(THREE[2]!))].join('\n') : n === 2 ? THREE.map((t) => block('next', job(t))).join('\n') : block('none', 'nothing'));
    await w.until(() => w.to('pick').length === 2, 'the reminder');
    const [, reminder] = w.to('pick');
    expect(reminder!.header).toBe('**Iteration · reminder**');
    expect(reminder!.text).toMatch(/do not hand it in again:\n- #1 is queued\n- #2 is queued[^]*Block 2 of 3 \(`iterate next`[^]*missing: done, verify/);
    await w.until(() => w.it.recent.some((r) => r.key === 'r1'), 'the picking over');
    // It handed in all three again: two of them are there already.
    expect(byNumber(w).map((e) => e.title)).toEqual([THREE[0], THREE[2], THREE[1]]);
    expect(w.renewed.filter((r) => r.title === 'Picking, round 1')).toHaveLength(1);
  }, LONG);

  it('go on beside the job under way: that is done, checked and goes in while others are still picked', async () => {
    const w = await World.started(DOCS);
    const held = gate();
    w.acts.pick = async (_t, n) => {
      if (n > 1) return void (await w.handIn('pick', ['none'], 'nothing else'));
      await w.handIn('pick', ['next'], job(THREE[0]!));
      await held.wait;
      await w.handIn('pick', ['next'], job(THREE[1]!));
    };
    const read = (): string => git(w.copy('main'), 'rev-parse', 'HEAD');
    await w.until(() => w.to('pick').length === 1, 'whoever picks at work');
    const from = read();
    await w.until(() => w.landed(1), 'the first one in');
    expect([w.to('worker').length, w.to('reviewer').length, w.it.pick?.jobs]).toEqual([1, 1, [1]]);
    expect(w.running.has(w.key('pick'))).toBe(true);
    await w.pass(60_000);
    // What they are reading does not change under them.
    expect(read()).toBe(from);
    expect(fs.readFileSync(path.join(w.copy('main'), 'README.md'), 'utf8')).toBe('app\n');
    held.open();
    await w.until(() => w.landed(2), 'both in');
    expect(w.to('pick').filter((s) => s.header.includes('round 1'))).toHaveLength(1);
  }, LONG);

  it('have a topic each time, off the list once nobody has it open, and nobody else can write to it then or after a restart', async () => {
    const w = await picking(THREE);
    const first = gate();
    const { pick } = w.acts;
    w.acts.pick = async (t, n) => {
      await pick(t, n);
      if (n === 1) await first.wait;
    };
    await w.until(() => w.it.pick?.jobs.length === 3, 'the first picking');
    expect(w.tree.slice(0, 2)).toEqual(['Iteration · app', '  Picking, round 1']);
    const key = w.key('pick');
    const ref = { platform: 'web', channel: 'main', thread: thread(key) } as never;
    expect([w.panel.markOf(ref), w.service.overIn(key)]).toEqual([{ id: w.id, role: 'pick' }, undefined]);
    w.open.add(thread(key));
    first.open();
    await w.until(() => w.it.round.n === 2 && w.it.pick === undefined, 'the second picking over');
    expect(w.panel.markOf(ref)).toEqual({ id: w.id, role: 'pick', state: 'over' });
    expect(w.service.overIn(key)).toContain('there is no agent here');
    await expect(w.service.handle(key, { kind: 'iterate-hand-in', words: ['next'], text: JOB }, false)).rejects.toThrow('no result is due');
    w.open.clear();
    await w.until(() => picks(w).length === 0, 'both off the list');
    const second = w.panel.record(w.id, 'r2')!.topics!.pick!;
    for (const again of [false, true]) {
      if (again) w.boot();
      expect([key, `web#main#${second}` as ConversationId].map((k) => w.service.roleOf(k)?.role)).toEqual(['pick', 'pick']);
    }
  }, LONG);
});

describe('the topic the person talks in', () => {
  const seats = (w: World): unknown[] => w.renewed.filter((r) => r.role === 'main').map((r) => [r.agent, path.basename(r.cwd), r.model]);

  it('is put in the project with the main agent’s settings as the first jobs are picked, once and without a word', async () => {
    const w = await World.started(CODE);
    await w.until(() => w.to('pick').length === 1, 'the first picking');
    const { agent, model } = w.renewed.find((r) => r.role === 'pick')!;
    expect(seats(w)).toEqual([[agent, 'main', model]]);
    w.boot();
    await w.until(() => w.to('pick').length > 1 && w.it.rest?.why === 'none', 'nothing more found');
    expect(seats(w)).toHaveLength(1);
    expect(w.to('main')).toEqual([]);
  }, LONG);

  it('waits for the person’s turn there, and is left alone where an older gateway had begun it', async () => {
    const w = new World();
    await w.create();
    willing(w, CODE);
    const held = gate();
    w.says('main', 'what is this?', () => held.wait);
    await w.op({ op: 'start' });
    await w.pass(60_000);
    expect(w.renewed).toEqual([]);
    held.open();
    await w.until(() => w.it.rest?.why === 'none', 'nothing more found');
    expect(seats(w)).toHaveLength(1);
    fs.writeFileSync(path.join(w.root, 'config', 'iterate', `${w.id}.json`), JSON.stringify(asVersion2(w.it)));
    w.boot();
    w.says('main', 'look again');
    const before = w.to('pick').length;
    await w.until(() => w.to('pick').length > before, 'another picking');
    expect(seats(w)).toHaveLength(1);
  }, LONG);
});

describe('what may be handed in while jobs are picked', () => {
  it('writes out what the person asked for, whatever else it waits for, and rules out what is nothing', async () => {
    const w = await World.started(CODE);
    w.acts.worker = never;
    w.acts.pick = async (_t, n) => {
      if (n === 1) {
        await w.handIn('pick', ['decline'], 'The header jumps\nit does not, on any width');
        await w.handIn('pick', ['none'], 'nothing');
      } else await w.handIn('pick', ['next', '2'], job('Keep the tab'));
    };
    await w.until(() => w.it.rest?.why === 'none', 'nothing found');
    const at = w.now;
    const it = { ...w.it, items: 2, entries: [{ n: 2, title: 'keep my tab', state: 'rough' as const, source: 'person' as const, at: w.now + 1, words: 'keep my tab', checks: 0, sentBack: 0, conflicts: 0, rechecks: 0 }] };
    w.service.deps.store.save(it);
    w.service.poke(w.id);
    await w.until(() => w.it.lines.length === 1, 'the person\'s begun');
    expect(w.now - at).toBeLessThan(5 * 60_000);
    expect(w.it.entries).toMatchObject([{ n: 2, title: 'Keep the tab', words: 'keep my tab', source: 'person', state: 'doing' }]);
    expect(w.to('pick')[1]!.text).toMatch(/# Looked into and not to be done[^]*- The header jumps\n/);
    expect(w.to('pick')[1]!.text).toContain('- #2 keep my tab (from the person)');
    expect(w.panel.record(w.id, '1')).toMatchObject({ outcome: 'declined', title: 'The header jumps', note: 'it does not, on any width' });
  }, LONG);

  it('is asked of the list as it is: a look at it, no order and no pause, and in the main topic none of it', async () => {
    const w = await World.started(CODE);
    w.acts.worker = never;
    const said: string[] = [];
    const tries = async (desk: 'main' | 'pick', words: string[], text = 'x'): Promise<void> => void said.push(await w.handIn(desk, words, text).then((r) => r.text, (e: Error) => e.message));
    const held = gate();
    w.acts.pick = async () => {
      await tries('pick', ['add'], 'the search is slow');
      await tries('pick', ['decline', '1'], 'it is not');
      await tries('pick', ['decline', '1'], 'it is not');
      await tries('pick', ['move', '1', 'first'], '');
      await tries('pick', ['pause'], '');
      await tries('pick', ['next'], job(THREE[0]!, 'src/a.ts'));
      await held.wait;
    };
    await w.until(() => said.length === 6 && w.to('worker').length === 1, 'all tried');
    for (const words of [['next'], ['none']]) await tries('main', words, JOB);
    expect(said).toEqual([
      '#1 is on the list; it is written out before it is done, the next time jobs are picked',
      '#1 is crossed off',
      expect.stringContaining('there is no #1 on the list'),
      expect.stringContaining('only in the main topic'),
      expect.stringContaining('only in the main topic'),
      '#2 is queued',
      expect.stringContaining('for the conversation that picks jobs'),
      expect.stringContaining('for the conversation that picks jobs'),
    ]);
    for (const desk of ['main', 'pick', 'elsewhere'] as const) expect((await w.run(desk, { kind: 'iterate-jobs', id: w.id })).text).toContain('# Under way\n- #2 Say what the app is (changes src/a.ts)');
    expect((await w.run('pick', { kind: 'iterate-jobs', n: 2 })).text).toContain('# How to check it');
    await expect(w.run('pick', { kind: 'iterate-jobs', n: 9 })).rejects.toThrow('there is no #9');
    await expect(w.run('worker', { kind: 'iterate-jobs', id: w.id })).rejects.toThrow('not shown to the agent doing one');
    held.open();
  }, LONG);
});

describe('a job nothing has to be changed for', () => {
  it('is over with the reason and without a check, unless there is a commit', async () => {
    const w = await picking(THREE.slice(0, 2));
    const answers: string[] = [];
    w.acts.worker = async (_t, n) => {
      if (n === 1) return block('unneeded', 'README.md says so in line 3');
      w.commit(w.copy('work'), CODE(2), 'job 2');
      await w.handIn('worker', ['unneeded'], 'x').catch((e: Error) => answers.push(e.message));
      git(w.copy('work'), 'reset', '-q', '--hard', 'main');
      answers.push((await w.handIn('worker', ['unneeded'], 'it is there')).text);
    };
    await w.until(() => w.panel.record(w.id, '2') !== undefined, 'both over');
    expect(answers).toEqual([expect.stringContaining('there is a new commit'), '#2 is closed, nothing needed changing; end your turn']);
    expect(w.panel.record(w.id, '1')).toMatchObject({ outcome: 'unneeded', note: 'README.md says so in line 3', steps: [{ what: 'work' }] });
    expect(w.panel.record(w.id, '1')!.steps![0]).not.toHaveProperty('bad');
    expect(w.to('reviewer')).toEqual([]);
    expect(w.card(1)).toContain('Nothing had to be changed: README.md says so in line 3');
    // Both were picked by an agent, and came to nothing.
    expect(w.it.fruitless).toBe(2);
  }, LONG);
});

describe('what picking took', () => {
  const use = (w: World, total: number): void =>
    w.service.used(w.key('pick'), { session: `p${w.it.round.n}`, opened: true, tokens: { total, input: total, cacheRead: 0, cacheWrite: 0, output: 0 }, subagents: 0 });

  it('goes to the job when there is one, and to a record of its own when there are more', async () => {
    const w = await World.started(CODE);
    w.acts.worker = never;
    w.acts.pick = async (_t, n) => {
      for (const t of n === 1 ? THREE.slice(0, 1) : THREE) await w.handIn('pick', ['next'], job(`${t}, ${n}`));
      use(w, n * 100);
    };
    await w.until(() => w.it.round.n === 2 && w.it.pick === undefined, 'two pickings');
    expect(byNumber(w).map((e) => e.picked!.tokens?.total)).toEqual([100, undefined, undefined, undefined]);
    expect(w.panel.records(w.id).records).toMatchObject([{ key: 'r2', outcome: 'picked', title: '#2, #3, #4', picked: { tokens: { total: 200 } } }]);
    expect(w.it.spent!.roles.main!.tokens!.total).toBe(300);
    expect(w.it.spent!.other).toBeUndefined();
  }, LONG);
});

describe('a gateway that is killed', () => {
  /** With `kill -9` there is no word of any turn, and what an agent had handed in is on record. */
  async function killed(w: World): Promise<void> {
    w.cut();
    for (const stop of w.stops.values()) stop();
    await Promise.all(w.running.values());
    w.boot();
  }

  it('while jobs are picked beside one under way goes on with both, and neither picks nor hands out anything twice', async () => {
    const w = await World.started(DOCS);
    const [pick, work] = [gate(), gate()];
    const { worker } = w.acts;
    w.acts.pick = async (_t, n) => {
      if (n > 1) return void (await w.handIn('pick', ['none'], 'nothing else'));
      for (const t of THREE.slice(0, 2)) await w.handIn('pick', ['next'], job(t));
      await pick.wait;
    };
    w.acts.worker = (t, n) => (n === 1 ? work.wait : worker(t, n));
    await w.until(() => w.it.pick?.jobs.length === 2 && w.it.lines[0]?.turn?.sent === true && w.running.size === 2, 'both at it');
    pick.open();
    work.open();
    await killed(w);
    await w.until(() => w.landed(2), 'both jobs in');
    expect(w.it.items).toBe(2);
    expect(w.log().filter((l) => l.startsWith('Merge')).sort()).toEqual(['Merge: job 1', 'Merge: job 2']);
    expect(w.to('pick').filter((s) => s.header.includes('round 1'))).toHaveLength(1);
    expect(w.renewed.filter((r) => r.role === 'worker')).toHaveLength(2);
  }, LONG);

  it.each(['asked', 'not asked yet'] as const)('before anything was handed in, with the message %s, has the same picking go on in the same topic', async (when) => {
    const w = await picking(THREE.slice(0, 1));
    const { pick } = w.acts;
    const held = gate();
    w.acts.pick = () => held.wait;
    await w.until(() => (when === 'asked' ? w.it.pick?.turn?.sent === true : w.it.pick !== undefined), 'the picking');
    let n = 0;
    w.acts.pick = (t) => pick(t, ++n);
    held.open();
    await killed(w);
    await w.until(() => w.it.lines.length === 1, 'its job begun');
    expect(w.it.items).toBe(1);
    expect(new Set(w.renewed.filter((r) => r.role === 'pick').map((r) => r.title))).toEqual(new Set(['Picking, round 1']));
  }, LONG);
});

describe('the status page of before there was a list', () => {
  const OLD = 'Next:\n- the search is slow\n- the tab is lost';
  const keptAs = (w: World): string => path.join(w.root, 'config', 'iterate', w.id, 'page-before-list.md');

  /** Taken over by this version from the one before, at rest, with that on the page. */
  async function takenOver(): Promise<World> {
    const w = new World();
    await w.create();
    willing(w, CODE);
    w.acts.worker = never;
    const file = path.join(w.root, 'config', 'iterate', `${w.id}.json`);
    fs.mkdirSync(w.it.home, { recursive: true });
    w.page(`${OLD}\n- and the header`);
    fs.writeFileSync(file, JSON.stringify({ ...asVersion2(w.it), status: 'running', phase: 'rest', page: { text: OLD, at: w.now } }));
    return w;
  }

  it('is kept, as the state had it and as it is on the machine, and boiled down by the first picking alone', async () => {
    const w = await takenOver();
    w.acts.pick = async (_t, n) => {
      if (n > 1) return void (await w.handIn('pick', ['none'], 'nothing'));
      expect(fs.readFileSync(keptAs(w), 'utf8')).toContain('- and the header');
      expect((await w.writes('The search is slow because of the index.', 'pick')).text).toMatch(/^saved, \d+ of at most 1500/);
      await w.handIn('pick', ['add'], 'the tab is lost');
      await w.handIn('pick', ['next'], job('Make the search quick'));
    };
    w.boot();
    expect(fs.readFileSync(keptAs(w), 'utf8')).toBe(OLD);
    expect(fs.statSync(keptAs(w)).mode & 0o777).toBe(0o600);
    await w.until(() => w.it.round.n === 2 && w.it.pick === undefined, 'two pickings');
    const [first, second] = w.to('pick').map((s) => s.text);
    expect(first).toMatch(/# The status page of before \(this once\)[^]*- the search is slow\n- the tab is lost\n- and the header\n~~~/);
    expect(second).not.toContain('of before');
    expect(second).toContain('The search is slow because of the index.');
    expect(second).toContain('the tab is lost');
    expect(w.status).toBe('The search is slow because of the index.');
    expect(fs.readFileSync(keptAs(w), 'utf8')).toBe(`${OLD}\n\n---\n\n${OLD}\n- and the header`);
  }, LONG);

  it('is not shown to anybody as long as no copy of it can be kept', async () => {
    const w = await takenOver();
    w.boot();
    const store = w.service.deps.store;
    const keep = IterateStore.prototype.keepPage.bind(store);
    store.keepPage = () => {
      throw new Error('no space left on device');
    };
    await w.until(() => w.it.pick?.fails === 2, 'two tries');
    expect(w.to('pick')).toEqual([]);
    expect(w.status).toContain('- and the header');
    store.keepPage = keep;
    await w.until(() => w.to('pick').length === 1, 'the picking');
    expect(fs.readFileSync(keptAs(w), 'utf8')).toContain('- and the header');
  }, LONG);
});
