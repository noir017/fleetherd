import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { STATE_VERSION } from '../core/iterate.js';
import type { IteratePanelDetail, IteratePanelOp } from '../platform/workbench.js';
import { CODE, DOCS, gate, git, JOB, LONG, picksOne, useWorlds, World } from './iterate-world.test-helpers.js';

/** Jobs without a check, from the page to the project's branch: nobody is started for it, and nobody but the person can have it so. */

useWorlds();

const TRIED = 'All done.\n\nTried:\n- read it as a newcomer → it says what the app does';
const detail = async (w: World): Promise<IteratePanelDetail> => (await w.panel.detail(w.id))!;
const op = (w: World, o: IteratePanelOp): Promise<unknown> => w.panel.op(w.id, o);
const entry = async (w: World, n: number) => (await detail(w)).entries.find((e) => e.n === n)!;
const record = (w: World, n: number) => w.service.deps.store.record(w.id, String(n));
const checks = (w: World): string[] => w.tree.filter((name) => name.trim().startsWith('Check of job'));

/** An iteration whose worker says what it tried. */
async function world(settings: Record<string, unknown>, files = DOCS, o: ConstructorParameters<typeof World>[0] = {}): Promise<World> {
  const w = await World.started(files, { ...o, settings });
  const { worker } = w.acts;
  w.acts.worker = async (turn, n) => {
    await worker(turn, n);
    return TRIED;
  };
  return w;
}

describe('a job without a check', () => {
  it('goes in with no other agent started for it, also where there is none that could', async () => {
    const w = new World();
    const nobody = { follow: false, agent: 'elsewhere' } as const;
    const input = { dir: w.dir, direction: 'Better.', roles: { reviewer: nobody } };
    expect(await w.panel.create(input)).toMatchObject({ ok: false, error: expect.stringContaining('checker: "elsewhere"') });
    await w.create({ roles: { reviewer: nobody }, settings: { verify: 'none' } });
    expect((await detail(w)).roles.reviewer).not.toHaveProperty('problem');
    w.acts.pick = () => picksOne(w);
    w.acts.worker = () => {
      const { n } = w.flat.item!;
      w.commit(w.copy('work'), DOCS(n), `job ${n}`);
      return TRIED;
    };
    await w.op({ op: 'start' });
    await w.until(() => w.landed(1), 'the first is in');
    await w.op({ op: 'go' });
    await w.until(() => w.landed(2), 'the second is in');
    expect([w.to('reviewer'), checks(w), w.renewed.filter((r) => r.role === 'reviewer'), fs.existsSync(w.copy('check'))]).toEqual([[], [], [], false]);
    expect(w.to('worker')[0]!.text).toContain('read it as a newcomer');
    expect(record(w, 1)).toMatchObject({ outcome: 'landed', unchecked: true, steps: [{ what: 'work', why: 'Tried:\n- read it as a newcomer → it says what the app does' }, { what: 'merge' }] });
    expect(record(w, 1)!.topics).not.toHaveProperty('reviewer');
    expect(w.card(1)).toContain('Not checked');
    // Somebody has to be there again before anything is to be checked.
    const no = { ok: false, error: expect.stringContaining('checker: "elsewhere"') };
    expect(await w.panel.edit(w.id, { settings: { verify: 'all' } })).toMatchObject(no);
    expect(await w.panel.edit(w.id, { settings: { verify: 'some' }, roles: { reviewer: { follow: true } } })).toMatchObject({ ok: true });
  }, LONG);

  it('waits for the person as one that was not checked, with what its worker saw', async () => {
    const w = await world({ verify: 'none' }, CODE);
    await w.until(() => w.flat.shelf.length === 1, 'it waits');
    const { shelf } = await detail(w);
    expect(shelf[0]).toMatchObject({ state: 'waiting', unchecked: true, reason: 'Tried:\n- read it as a newcomer → it says what the app does', files: [] });
    // It is kept for them in their own repository like any other.
    expect(git(w.dir, 'rev-parse', `refs/iterate/${w.id}/job/1`)).toBe(shelf[0]!.commit);
    expect(await op(w, { op: 'verify', item: 1, need: true })).toMatchObject({ ok: false, conflict: true, error: 'job #1 is done already' });
    await w.op({ op: 'accept', items: [1] });
    await w.until(() => w.landed(1), 'it is in');
    expect([record(w, 1)!.unchecked, w.to('reviewer')]).toEqual([true, []]);
  }, LONG);

  it('goes back to its worker when it collides, and when the project\'s own checks fail', async () => {
    const w = new World();
    await w.create({ settings: { verify: 'none', merge: 'paths', paths: ['src'], checks: ['! grep -q broken src/a.ts'] } });
    w.acts.pick = () => picksOne(w);
    const kinds: string[] = [];
    w.acts.worker = ({ text }, n) => {
      kinds.push(/collides/.test(text) ? 'conflict' : /own checks fail/.test(text) ? 'broken' : 'opening');
      if (n === 1) w.push({ 'src/a.ts': 'theirs\n' }, 'somebody else');
      if (n === 2) git(w.copy('work'), 'merge', '-q', '-X', 'ours', 'main');
      w.commit(w.copy('work'), { 'src/a.ts': n === 2 ? 'broken\n' : `mine ${n}\n` }, `try ${n}`);
      return TRIED;
    };
    await w.op({ op: 'start' });
    await w.until(() => w.landed(1), 'it is in');
    expect(kinds).toEqual(['opening', 'conflict', 'broken']);
    expect(record(w, 1)!.steps!.map((s) => s.bad ?? s.what)).toEqual(['work', 'conflict', 'work', 'broken', 'work', 'merge']);
    expect(w.to('reviewer')).toEqual([]);
    expect(git(w.bare, 'show', 'main:src/a.ts')).toBe('mine 3');
  }, LONG);
});

describe('the main agent', () => {
  it('has one go without where the person lets it, and only that one', async () => {
    const w = await world({ verify: 'some' });
    const answers: string[] = [];
    w.acts.pick = async () => {
      for (const more of ['\ncheck: not needed, one word', '\ncheck: not needed', '']) answers.push((await w.handIn('pick', ['next'], JOB.replace('app is', `app is ${more.length}`) + more)).text);
    };
    await w.until(() => w.landed(3), 'all three are in');
    expect(answers.slice(0, 3)).toEqual([expect.stringContaining('it gets no check: one word'), expect.stringContaining('checked like any other'), '#3 is queued']);
    expect([1, 2, 3].map((n) => record(w, n)!.unchecked)).toEqual([true, undefined, undefined]);
    expect(w.to('reviewer').map((s) => s.header)).toEqual(['**Iteration · check of #2**', '**Iteration · check of #3**']);
  }, LONG);

  it('is told in its topic when a block that says so does not count, and the job is done and checked', async () => {
    const w = await world({});
    w.acts.pick = () => `Here it is.\n\n\`\`\`\niterate next\n${JOB}\ncheck: not needed, one word\n\`\`\``;
    await w.until(() => w.landed(1), 'it is in');
    expect(w.said.map((s) => s.text).join('\n')).toContain('only the person can say so here');
    expect([record(w, 1)!.unchecked, w.to('reviewer').length]).toEqual([undefined, 1]);
  }, LONG);
});

describe('the person', () => {
  it('calls off a check that is under way: its agent is stopped, and the job goes in, once', async () => {
    const w = await world({});
    const held = gate();
    w.acts.reviewer = () => held.wait;
    await w.until(() => w.to('reviewer').length === 1, 'it is being checked');
    const key = w.key('reviewer');
    w.stopped.length = 0;
    expect((await entry(w, 1)).check).toEqual({ need: true, open: true });
    await w.op({ op: 'verify', item: 1, need: false });
    held.open();
    expect(w.stopped).toEqual([key]);
    await w.until(() => w.landed(1), 'it is in');
    expect([w.to('worker').length, w.to('reviewer').length, record(w, 1)!.unchecked]).toEqual([1, 1, true]);
    expect(record(w, 1)!.steps!.map((s) => s.bad ?? s.what)).toEqual(['work', 'cut', 'merge']);
    expect([w.it.status, w.killed.includes(key)]).toEqual(['running', true]);
  }, LONG);

  it('… also while the copy for it is made ready, when nobody was asked yet', async () => {
    const w = await world({ setup: './install' });
    const held = gate();
    let begun = false;
    w.command = async (_command, signal) => {
      if (w.it.lines[0]?.phase !== 'check') return 0;
      begun = true;
      await Promise.race([held.wait, new Promise((r) => signal.addEventListener('abort', r, { once: true }))]);
      return 0;
    };
    await w.until(() => begun, 'its copy is made ready');
    await w.op({ op: 'verify', item: 1, need: false });
    await w.until(() => w.landed(1), 'it is in');
    held.open();
    expect([w.to('reviewer'), record(w, 1)!.unchecked]).toEqual([[], true]);
  }, LONG);

  it('changes nothing once it was checked, and is told so', async () => {
    const w = await world({}, CODE);
    const held = gate();
    w.command = async () => (await held.wait, 0);
    await w.panel.edit(w.id, { settings: { checks: ['./check'] } });
    await w.until(() => w.it.lines[0]?.phase === 'merge', 'it is being merged');
    expect((await entry(w, 1)).check).toMatchObject({ need: true, open: false });
    const was = JSON.stringify(w.it.entries);
    expect(await op(w, { op: 'verify', item: 1, need: false })).toMatchObject({ ok: false, conflict: true, error: 'job #1 has been checked already, nothing was changed' });
    expect(JSON.stringify(w.it.entries)).toBe(was);
    held.open();
    await w.until(() => w.flat.shelf.length === 1, 'it waits');
    expect(await op(w, { op: 'verify', item: 1, need: false })).toMatchObject({ ok: false, error: 'job #1 has been checked already, nothing was changed' });
    expect(await op(w, { op: 'verify', item: 9, need: false })).toMatchObject({ ok: false, conflict: true, error: 'job #9 is not on the list any more' });
    expect(record(w, 1)).not.toHaveProperty('unchecked');
  }, LONG);

  it('has one checked where nothing else is, by an agent that is there', async () => {
    const w = await world({ verify: 'none' });
    await w.op({ op: 'pause' });
    await w.op({ op: 'add', text: 'the title' });
    const n = w.it.items;
    await w.op({ op: 'verify', item: n, need: true });
    expect((await entry(w, n)).check).toEqual({ need: true, open: true, by: 'person' });
    expect(await w.panel.edit(w.id, { roles: { reviewer: { follow: false, agent: 'elsewhere' } } })).toMatchObject({ ok: true });
    expect((await detail(w)).roles.reviewer.problem).toContain('"elsewhere"');
    await w.op({ op: 'verify', item: n, need: false });
    expect(await op(w, { op: 'verify', item: n, need: true })).toMatchObject({ ok: false, error: expect.stringContaining('"elsewhere"') });
  }, LONG);
});

// Security invariant 6: only the person turns a check off, or lets the main agent do it job by job.
it('is nobody else\'s to have: every command and every block is turned down, and a pass still needs its evidence', async () => {
  const w = await world({ verify: 'some' });
  const refused: string[] = [];
  const tries = async (role: 'worker' | 'reviewer' | 'elsewhere'): Promise<string> => {
    for (const [words, text] of [[['verify', '1', 'off'], ''], [['check', '1', 'no'], ''], [['next', '1'], `${JOB}\ncheck: no, trust me`], [['add'], `${JOB}\ncheck: no, trust me`]] as const) {
      await w.run(role, { kind: 'iterate-hand-in', words: [...words], text: text || 'please' }).then(
        () => refused.push(`${role} ${words.join(' ')} WENT THROUGH`),
        (e: Error) => refused.push(e.message)
      );
    }
    return `Done.\n\n\`\`\`\niterate verify 1 off\n\`\`\``;
  };
  const { worker, reviewer } = w.acts;
  w.acts.worker = async (turn, n) => {
    await worker(turn, n);
    return tries('worker');
  };
  w.acts.reviewer = async (turn, n) => {
    if (n > 1) return reviewer(turn, n);
    await tries('elsewhere');
    await w.handIn('reviewer', ['verdict', 'pass'], 'it is fine').catch((e: Error) => refused.push(e.message));
    return tries('reviewer');
  };
  await w.until(() => w.landed(1), 'it is in');
  expect(refused.filter((r) => r.includes('WENT THROUGH'))).toEqual([]);
  expect(refused).toHaveLength(13);
  expect(refused).toContainEqual(expect.stringContaining('a pass needs evidence'));
  expect(w.to('reviewer').length, 'asked again').toBe(2);
  expect(record(w, 1)).toMatchObject({ outcome: 'landed', evidence: [expect.objectContaining({ name: 'seen_it.txt' })] });
  expect(record(w, 1)).not.toHaveProperty('unchecked');
  expect(w.it.settings.verify).toBe('some');
}, LONG);

it('goes on after a gateway that is killed at any point of it, and is done once', async () => {
  const w = await world({ verify: 'none' }, CODE);
  for (const at of ['prepare', 'work', 'merge'] as const) {
    await w.until(() => w.it.lines[0]?.phase === at, at);
    w.cut();
    await Promise.all(w.running.values());
    w.boot();
  }
  await w.until(() => w.flat.shelf.length === 1, 'it waits');
  expect([record(w, 1)!.unchecked, w.to('reviewer'), git(w.copy('work'), 'rev-list', '--count', `main..${w.flat.shelf[0]!.commit}`)]).toEqual([true, [], '1']);
  // Called off in the middle, and the gateway gone before the job went in.
  const other = await world({});
  const held = gate();
  other.acts.reviewer = () => held.wait;
  await other.until(() => other.to('reviewer').length === 1, 'it is being checked');
  await other.op({ op: 'verify', item: 1, need: false });
  other.cut();
  held.open();
  await Promise.all(other.running.values());
  other.boot();
  await other.until(() => other.landed(1), 'it is in');
  expect([other.to('worker').length, other.to('reviewer').length, record(other, 1)!.unchecked]).toEqual([1, 1, true]);
}, LONG);

it('is none of a state from before: every job there is checked', async () => {
  const w = await world({});
  await w.op({ op: 'pause' });
  await w.op({ op: 'add', text: 'the title' });
  const file = path.join(w.root, 'config', 'iterate', `${w.id}.json`);
  const { settings, entries } = JSON.parse(fs.readFileSync(file, 'utf8')) as { settings: object; entries: object[] };
  expect([settings, ...entries].filter((x) => 'verify' in x || 'check' in x)).toEqual([]);
  const now = fs.readFileSync(file, 'utf8');
  const before = now.replace(`"v": ${STATE_VERSION}`, '"v": 3');
  expect(before).not.toBe(now);
  fs.writeFileSync(file, before);
  w.boot();
  expect(w.it.v).toBe(STATE_VERSION);
  expect(fs.readFileSync(`${file}.v3`, 'utf8')).toBe(before);
  expect((await detail(w)).entries.map((e) => e.check)).toEqual((await detail(w)).entries.map(() => ({ need: true, open: true })));
}, LONG);
