import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ITERATE } from '../core/iterate.js';
import { CODE, gate, LONG, useWorlds, World } from './iterate-world.test-helpers.js';

useWorlds();

const DAY = 24 * 60 * 60_000;
const job = (n: number, touches = `src/${n}.ts`): string => `what: Job ${n}\nevidence: e\ndone: d\nverify: v${touches ? `\ntouches: ${touches}` : ''}`;

/** An iteration that does `lines` at a time: as many jobs as there are texts, picked at once, and agents that do what they are asked. */
async function several(lines: 1 | 2 | 3, jobs: readonly string[], files: (n: number) => Record<string, string> = CODE, settings: Record<string, unknown> = {}): Promise<World> {
  const w = new World();
  await w.create({ settings: { lines, ...settings } });
  let picked = false;
  w.acts.pick = async () => {
    for (const text of picked ? [] : jobs) await w.handIn('pick', ['next'], text);
    picked = true;
    await w.handIn('pick', ['none'], 'nothing else');
  };
  w.acts.worker = ({ n }) => void w.commit(w.copyFor(n!), files(n!), `job ${n}`);
  w.acts.reviewer = ({ n }) => w.judge(n!);
  await w.op({ op: 'start' });
  return w;
}

const shelf = (w: World): number[] => w.it.entries.filter((e) => e.shelf === 'waiting').map((e) => e.n);
const under = (w: World): number[] => w.it.lines.map((l) => l.n);
const mainOf = (w: World): string[] => w.log().filter((l) => l.startsWith('job '));

describe('several jobs at a time', () => {
  it('are done side by side, each in copies and topics of its own, and all of them go in, once', async () => {
    const w = await several(3, [1, 2, 3, 4, 5, 6].map((n) => job(n)), CODE, { merge: 'paths', paths: ['src'] });
    const all = gate();
    const at = new Set<number>();
    const did = w.acts.worker;
    w.acts.worker = async (turn, i) => {
      at.add(turn.n!);
      if (at.size === 3) all.open();
      // Not one of the first three is done before all three are at it.
      await all.wait;
      return did(turn, i);
    };
    await w.until(() => at.size >= 3, 'three at once');
    expect(under(w)).toEqual([1, 2, 3]);
    expect([1, 2, 3].map((n) => path.basename(w.copyFor(n)))).toEqual(['work', 'work-2', 'work-3']);
    expect(new Set(w.renewed.filter((r) => r.role === 'worker').map((r) => r.cwd)).size).toBe(3);
    await w.until(() => [1, 2, 3, 4, 5, 6].every((n) => w.landed(n)), 'all in');
    expect(mainOf(w).sort()).toEqual([1, 2, 3, 4, 5, 6].map((n) => `job ${n}`));
    expect(w.to('worker')).toHaveLength(6);
    expect(w.to('reviewer')).toHaveLength(6);
  }, LONG);

  it('go on beside one that is stopped, breaks down or hangs', async () => {
    const w = await several(3, [1, 2, 3, 4, 5].map((n) => job(n)));
    const hangs = gate();
    const did = w.acts.worker;
    w.acts.worker = (turn, i) => {
      if (turn.n === 1) return hangs.wait;
      if (turn.n === 2 && w.to('worker').filter((s) => s.n === 2).length === 1) throw new Error('the provider is away');
      return did(turn, i);
    };
    await w.until(() => shelf(w).length === 4, 'the other four done');
    expect(under(w)).toEqual([1]);
    w.registryStop(1);
    await w.until(() => w.it.lines[0]?.stopped === true, 'the first one stopped');
    expect([w.it.status, w.posts.filter((p) => /paused/i.test(p))]).toEqual(['running', []]);
    await w.pass(DAY / 4);
    expect(w.to('worker').filter((s) => s.n === 1)).toHaveLength(1);
    w.acts.worker = did;
    expect(await w.panel.op(w.id, { op: 'go', item: 7 })).toMatchObject({ ok: false, conflict: true });
    await w.op({ op: 'go', item: 1 });
    await w.until(() => shelf(w).length === 5, 'and that one too');
  }, LONG);

  it('are dropped one by one: which, has to be said', async () => {
    const w = await several(2, [1, 2].map((n) => job(n)));
    const work = gate();
    w.acts.worker = () => work.wait;
    await w.until(() => w.running.size === 2, 'both at work');
    expect(await w.panel.op(w.id, { op: 'skip' })).toMatchObject({ ok: false, conflict: true });
    const [first, second] = [w.jobKey(1, 'worker'), w.jobKey(2, 'worker')];
    await w.op({ op: 'skip', item: 2, reason: 'not that one' });
    expect(under(w)).toEqual([1]);
    expect(w.stopped).toContain(second);
    expect(w.stopped).not.toContain(first);
  }, LONG);
});

describe('jobs that change the same', () => {
  it('are not begun beside each other, and one that does not say what it changes is alone until that is known', async () => {
    const w = await several(3, [job(1, 'src/a.ts'), job(2, 'src/'), job(3, ''), job(4)], CODE, { merge: 'paths', paths: ['src'] });
    const seen: number[][] = [];
    const did = w.acts.worker;
    w.acts.worker = (turn, i) => {
      seen.push(w.it.lines.filter((l) => l.phase === 'prepare' || l.phase === 'work').map((l) => l.n));
      return did(turn, i);
    };
    await w.until(() => [1, 2, 3, 4].every((n) => w.landed(n)), 'all in');
    expect(seen).toEqual([[1], [2], [3], [4]]);
  }, LONG);

  it('and nobody knew it: the later one is done over on top of the other, and goes in', async () => {
    const w = await several(2, [1, 2].map((n) => job(n)), (n) => ({ 'src/both.ts': `from ${n}\n` }), { merge: 'paths', paths: ['src'] });
    const did = w.acts.worker;
    w.acts.worker = (turn, i) => {
      if (!/collides/.test(turn.text)) return did(turn, i);
      const dir = w.copyFor(turn.n!);
      fs.writeFileSync(path.join(dir, 'src/both.ts'), 'from both\n');
      w.settles(dir, `job ${turn.n} again`);
    };
    await w.until(() => w.landed(1) && w.landed(2), 'both in');
    expect(w.it.recent.filter((r) => r.outcome === 'landed').map((r) => r.steps?.filter((s) => s.bad === 'conflict').length).sort()).toEqual([0, 1]);
    expect(mainOf(w).filter((l) => /again$/.test(l))).toHaveLength(1);
  }, LONG);
});

describe('what waits for the person while the project goes on', () => {
  it.each([1, 3] as const)('goes back by itself when it does not merge any more, and only that (%i at a time)', async (lines) => {
    const w = await several(lines, [1, 2, 3].map((n) => job(n)), (n) => ({ [`src/${n}.ts`]: `from ${n}\n` }));
    await w.until(() => shelf(w).length === 3, 'three to take');
    const did = w.acts.worker;
    w.acts.worker = (turn, i) => {
      if (!/collides/.test(turn.text)) return did(turn, i);
      fs.writeFileSync(path.join(w.copyFor(turn.n!), `src/${turn.n}.ts`), 'both\n');
      w.settles(w.copyFor(turn.n!), `job ${turn.n} again`);
    };
    const asked = w.to('worker').length;
    w.push({ 'src/2.ts': 'theirs\n' }, 'Something of theirs');
    await w.until(() => w.it.entries.some((e) => e.shelf !== 'waiting'), 'noticed, with nobody asking');
    await w.until(() => shelf(w).length === 3, 'three to take again');
    expect(w.to('worker').slice(asked).map((s) => s.n).sort()).toEqual([2]);
    for (const n of [1, 2, 3]) {
      const why = w.it.entries.find((e) => e.n === n)!.steps!.flatMap((s) => (s.bad === 'conflict' ? [s.why ?? ''] : []));
      expect(why, `job ${n}`).toEqual(n % 2 ? [] : [expect.stringMatching(new RegExp(`^src/${n}\\.ts \\(\\w+ Something of theirs\\)$`))]);
    }
    await w.op({ op: 'accept', items: [1, 2, 3] });
    await w.until(() => [1, 2, 3].every((n) => w.landed(n)), 'all in');
  }, LONG);

  it('stays where it is while the iteration is paused', async () => {
    const w = await several(1, [job(1)]);
    await w.until(() => shelf(w).length === 1, 'one to take');
    await w.op({ op: 'pause' });
    w.push({ 'src/1.ts': 'theirs\n' }, 'theirs');
    await w.pass(3 * ITERATE.shelfLookMs);
    expect(shelf(w)).toEqual([1]);
    await w.op({ op: 'resume' });
    await w.until(() => !shelf(w).includes(1), 'found out once it goes on');
  }, LONG);
});

describe('a check that is called off', () => {
  it('stops the reviewer of that job, on whichever line, and no other', async () => {
    const w = await several(2, [1, 2].map((n) => job(n)));
    const checks = gate();
    w.acts.reviewer = () => checks.wait;
    await w.until(() => w.it.lines.length === 2 && w.it.lines.every((l) => l.phase === 'check' && l.turn?.sent), 'both under check');
    const [first, second] = [w.jobKey(1, 'reviewer'), w.jobKey(2, 'reviewer')];
    expect(path.basename(w.copyFor(2, 'check'))).toBe('check-2');
    await w.op({ op: 'verify', item: 2, need: false });
    expect(w.stopped).toContain(second);
    expect(w.stopped).not.toContain(first);
    await w.until(() => shelf(w).includes(2), 'that one through without it');
    expect(under(w)).toEqual([1]);
    expect(w.it.entries.find((e) => e.n === 2)?.verdict).toBeUndefined();
  }, LONG);
});

describe('another number of lines', () => {
  it('lets those there are finish, and then deletes the copies there is no line for', async () => {
    const w = await several(3, [1, 2, 3, 4, 5, 6].map((n) => job(n)));
    const work = gate();
    const did = w.acts.worker;
    w.acts.worker = (turn, i) => work.wait.then(() => did(turn, i));
    await w.until(() => w.running.size === 3, 'three at work');
    const dirs = (): string[] => fs.readdirSync(w.it.home).filter((d) => /^(work|check)/.test(d)).sort();
    expect(dirs()).toEqual(['work', 'work-2', 'work-3']);
    await w.panel.edit(w.id, { settings: { lines: 1 } });
    await w.pass(5 * 60_000);
    expect(under(w)).toEqual([1, 2, 3]);
    let most = 0;
    w.acts.worker = (turn, i) => {
      most = Math.max(most, under(w).length);
      return did(turn, i);
    };
    work.open();
    await w.until(() => shelf(w).length === 6, 'all six done');
    expect(most).toBe(1);
    await w.until(() => dirs().every((d) => !/-\d$/.test(d)), 'their copies gone');
    expect(fs.readdirSync(path.join(w.it.home, 'repo.git', 'worktrees')).filter((d) => /-\d$/.test(d))).toEqual([]);
    // One a gateway that went away left behind.
    fs.mkdirSync(path.join(w.it.home, 'work-3'));
    w.boot();
    await w.until(() => dirs().every((d) => !/-\d$/.test(d)), 'that one too');
  }, LONG);
});

describe('a gateway that goes away with several under way', () => {
  it('goes on with each from where it was', async () => {
    const w = await several(3, [1, 2, 3, 4].map((n) => job(n)), CODE, { merge: 'paths', paths: ['src'] });
    const all = (): boolean => [1, 2, 3, 4].every((n) => w.landed(n));
    // Each time something has moved on, on whichever line: every one is in the middle of something else then.
    for (let i = 0; i < 9 && !all(); i++) {
      const seen = JSON.stringify(w.it.lines);
      await w.until(() => JSON.stringify(w.it.lines) !== seen, `step ${i}`);
      w.cut();
      // What its agents were at goes on without it.
      await Promise.all(w.running.values());
      w.boot();
    }
    await w.until(all, 'all in');
    expect(mainOf(w).sort()).toEqual(['job 1', 'job 2', 'job 3', 'job 4']);
  }, LONG);
});
