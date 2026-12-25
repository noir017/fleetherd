import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { TAKE } from './iterate-tree.js';
import { CODE, gate, git, LONG, useWorlds, World } from './iterate-world.test-helpers.js';

/**
 * One gateway process goes and the next comes, at the worst moment there is. What an agent does in its copy from then on
 * is not to be undone by what the first one had begun, and nothing goes in that nobody took.
 */

useWorlds();

/** A gateway cut off while it gets the worker's copy ready: that was just cleared, and `open` lets it go on. */
async function cutOffInPrepare(): Promise<{ w: World; goOn: () => Promise<void> }> {
  const w = await World.started(CODE);
  const held = gate();
  let there = false;
  w.between = (argv, process) => {
    if (process !== 1 || there || !argv.includes(TAKE) || argv.at(-2) !== 'work') return;
    there = true;
    return held.wait;
  };
  await w.until(() => there, 'the copy being cleared');
  const old = w.service;
  w.boot();
  return {
    w,
    goOn: async () => {
      held.open();
      await w.through(old);
    },
  };
}

const outcomes = (w: World): string[] => w.it.recent.filter((r) => !r.key.startsWith('r')).map((r) => `${r.key} ${r.outcome}`);

describe('a gateway that was stopped', () => {
  it('does nothing more to a copy that the next one gave to a worker', async () => {
    const { w, goOn } = await cutOffInPrepare();
    w.acts.worker = async ({ n }) => {
      if (n !== 1) return;
      const dir = w.copy('work');
      fs.writeFileSync(path.join(dir, 'src', '1.ts'), 'x\n');
      await goOn();
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', 'job 1');
    };
    await w.until(() => w.flat.shelf.length === 1 || outcomes(w).length > 0, 'the job done');
    expect(outcomes(w)).toEqual(['1 waiting']);
    expect(w.it.entries.find((e) => e.n === 1)?.steps?.map((s) => s.what)).toEqual(['work', 'check', 'merge', 'wait']);
  }, LONG);

  it('does not take back what was committed, and has nothing go in that nobody took', async () => {
    const { w, goOn } = await cutOffInPrepare();
    await w.until(() => w.flat.phase === 'check', 'the job committed');
    const { commit } = w.flat.item!;
    await goOn();
    await w.until(() => w.flat.shelf.length === 1 || outcomes(w).length > 0, 'the job done');
    expect(w.log()).toEqual(['first']);
    expect(outcomes(w)).toEqual(['1 waiting']);
    expect(w.flat.shelf[0]).toMatchObject({ n: 1, commit, checks: 1, shelf: 'waiting' });
    expect(git(w.copy('work'), 'rev-parse', 'iterate-1')).toBe(commit);
  }, LONG);
});

describe('a gateway that starts', () => {
  it('leaves the repository alone that agents are at work in, with a job waiting there', async () => {
    const w = await World.started(CODE);
    const work = w.acts.worker;
    const at = gate();
    let begun = false;
    w.acts.worker = async (turn, n) => {
      if (turn.n === 2) {
        begun = true;
        await at.wait;
      }
      await work(turn, n);
    };
    await w.until(() => begun, 'the second job begun');
    const repo = (): number => fs.statSync(path.join(w.it.home, 'repo.git')).ino;
    const before = repo();
    const said = vi.spyOn(console, 'warn');
    const seen = w.it.mainSha;
    w.boot();
    await w.pass(3_000);
    await w.until(() => (w.service as unknown as { shelfChecks: Set<string> }).shelfChecks.size === 0, 'what waits looked at');
    expect(said.mock.calls.flat().filter((l) => /anew|could not be told/.test(String(l)))).toEqual([]);
    expect(repo()).toBe(before);
    expect(git(w.copy('work'), 'rev-parse', 'refs/iterate/main')).toBe(seen);
    at.open();
    await w.until(() => w.flat.shelf.length === 2, 'both done');
  }, LONG);
});

describe('a job without a change of its own', () => {
  it('is not what a checked one becomes when its worker\'s copy is put back to where it began', async () => {
    const w = await World.started(CODE);
    const pass = w.acts.reviewer;
    w.acts.reviewer = async (turn, n) => {
      // To compare with the code of before, in the wrong directory.
      git(w.copy('work'), 'reset', '-q', '--hard', w.flat.item!.base!);
      await pass(turn, n);
    };
    await w.until(() => w.flat.phase === 'check', 'the job committed');
    const { commit } = w.flat.item!;
    await w.until(() => w.flat.shelf.length === 1 || outcomes(w).length > 0, 'the job done');
    expect(outcomes(w)).toEqual(['1 waiting']);
    expect(w.flat.shelf[0]).toMatchObject({ n: 1, commit, checks: 1, shelf: 'waiting' });
    expect(w.log()).toEqual(['first']);
    await w.op({ op: 'accept', items: [1] });
    await w.until(() => w.landed(1), 'taken');
    expect(w.log().slice(0, 2)).toEqual(['Merge: job 1', 'job 1']);
  }, LONG);
});
