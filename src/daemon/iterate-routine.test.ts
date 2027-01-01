import { describe, expect, it } from 'vitest';
import { ITERATE, type IterateSettings } from '../core/iterate.js';
import type { IteratePanelDetail, IteratePanelOp } from './iterate-panel-types.js';
import { DOCS, gate, LONG, useWorlds, World } from './iterate-world.test-helpers.js';

/** The routines of an iteration, from the page to the project and through a gateway that goes away. */

useWorlds();

const MIN = 60_000;
const HOUR = 60 * MIN;
const NEVER: Partial<IterateSettings> = { look: { when: 'never' } };
const WEED = { op: 'routine' as const, cron: '0 9 * * *', what: 'Weed the README', verify: 'read it' };

const started = (settings: Partial<IterateSettings>, files = DOCS): Promise<World> => World.started(files, { remote: false, settings });
const detail = async (w: World): Promise<IteratePanelDetail> => (await w.panel.detail(w.id))!;
const ask = (w: World, op: IteratePanelOp): Promise<unknown> => w.panel.op(w.id, op);
/** The gateway is away for that long, and nothing of it runs meanwhile. */
function away(w: World, ms: number): void {
  w.service.stop();
  w.now += ms;
  w.boot();
}

describe('a routine', () => {
  it('comes on the list at its minute and is done each time, a restart in between or not, with no main agent asked', async () => {
    const w = await started(NEVER);
    await w.op({ ...WEED, cron: '* * * * *', done: 'no weeds', touches: ['README.md', 'docs/'] });
    const begun: number[] = [];
    w.acts.worker = () => {
      begun.push(w.now);
      w.commit(w.copy('work'), DOCS(begun.length), `job ${begun.length}`);
    };
    for (const n of [1, 2, 3]) {
      await w.until(() => w.landed(n), `the ${n}th in`);
      if (n === 2) away(w, 0);
    }
    expect(w.to('pick')).toEqual([]);
    expect(w.log().filter((l) => l.startsWith('Merge'))).toHaveLength(3);
    // Within a second of its minute, not with the next look around.
    for (const t of begun) expect(t % MIN).toBeLessThan(5_000);
    expect(new Set(begun.map((t) => Math.floor(t / MIN))).size).toBe(3);
    const rec = w.panel.record(w.id, '1')!;
    expect(rec).toMatchObject({ title: 'Weed the README', asked: { done: 'no weeds', verify: 'read it' } });
    expect(rec.asked!.evidence).toContain('A routine the person set up (`* * * * *`, UTC)');
    const { routines, row } = await detail(w);
    expect([row.tz, routines]).toMatchObject(['UTC', [{ what: 'Weed the README', touches: ['README.md', 'docs/'], last: { n: 3 } }]]);
    expect(routines[0]!.next! % MIN).toBe(0);
  }, LONG);

  it('is left out while the one before is not over, and says so', async () => {
    const w = await started(NEVER);
    await w.op({ ...WEED, cron: '* * * * *' });
    const held = gate();
    w.acts.worker = () => held.wait;
    await w.until(() => w.to('worker').length === 1, 'the first at it');
    await w.pass(5 * MIN);
    expect(w.it.entries).toHaveLength(1);
    expect((await detail(w)).routines[0]!.last).toMatchObject({ n: 1, skipped: 'busy' });
    expect((await w.run('elsewhere', { kind: 'iterate-jobs', id: w.id })).text).toMatch(/# Routines [^\n]*\n- Weed the README \(`\* \* \* \* \*`; next [^;]+; last [^:]+:\d\d: skipped, #1 from the time before was not over\)/);
    held.open();
  }, LONG);

  it.each([
    ['ten minutes', 10 * MIN, { n: 1 }],
    ['59 minutes', 59 * MIN, { n: 1 }],
    ['61 minutes', 61 * MIN, { skipped: 'missed' }],
    ['three days and a bit', 72 * HOUR + 10 * MIN, { n: 1 }],
    ['three days less a bit', 72 * HOUR - 10 * MIN, { skipped: 'missed' }],
  ])('is done once after the gateway was away from before its time until %s after', async (_name, late, last) => {
    const w = await started(NEVER);
    w.acts.worker = () => gate().wait;
    await w.op(WEED);
    await w.pass(59 * MIN);
    away(w, MIN + late);
    await w.pass(3 * MIN);
    expect(w.it.entries.map((e) => e.n)).toEqual('n' in last ? [1] : []);
    expect((await detail(w)).routines[0]!.last).toMatchObject(last);
    // And not once more with the next start.
    w.boot();
    await w.pass(3 * MIN);
    expect(w.it.items).toBe('n' in last ? 1 : 0);
  }, LONG);

  it('that has nothing to change ends there, however often, and is no reason to pause', async () => {
    const w = await started(NEVER);
    await w.op({ ...WEED, cron: '*/2 * * * *' });
    w.acts.worker = async () => void (await w.handIn('worker', ['unneeded'], 'no weeds'));
    await w.until(() => w.it.items === 9, 'nine of them');
    expect([w.it.status, w.it.fruitless]).toEqual(['running', undefined]);
    expect(w.panel.record(w.id, '8')).toMatchObject({ outcome: 'unneeded', note: 'no weeds' });
    expect(w.to('reviewer')).toEqual([]);
  }, LONG);

  it('is the person’s alone: refused by name to every agent, and checked before it is taken from the page', async () => {
    const w = await started(NEVER);
    await w.pass(MIN);
    for (const word of ['routine', 'when', 'hours', 'look', 'settings']) {
      for (const role of ['main', 'worker'] as const) await expect(w.run(role, { kind: 'iterate-hand-in', words: [word], text: 'x' }), `${role} ${word}`).rejects.toThrow();
      await expect(w.handIn('main', [word], 'x')).rejects.toThrow(/only the person can (do it|.*set a time or a routine)/);
    }
    const no = (error: RegExp, conflict?: true) => ({ ok: false, error: expect.stringMatching(error), ...(conflict ? { conflict } : {}) });
    expect(await ask(w, { ...WEED, cron: 'at nine' })).toEqual(no(/"at nine" is not a time that comes again/));
    expect(await ask(w, { ...WEED, cron: '0 0 30 2 *' })).toEqual(no(/never comes/));
    expect(await ask(w, { ...WEED, id: 'nobody' })).toEqual(no(/not there any more/, true));
    expect(await ask(w, { op: 'routineDrop', id: 'nobody' })).toEqual(no(/not there any more/, true));
    expect(w.it.routines).toBeUndefined();
    for (let i = 0; i < ITERATE.routines; i++) await w.op(WEED);
    expect(await ask(w, WEED)).toEqual(no(/20 routines already/));
    const [first] = w.it.routines!;
    await w.op({ ...WEED, id: first!.id, what: 'Weed all of it', off: true });
    await w.op({ op: 'routineDrop', id: w.it.routines![1]!.id });
    w.boot();
    expect(w.it.routines).toHaveLength(ITERATE.routines - 1);
    expect(w.it.routines![0]).toEqual({ ...first, what: 'Weed all of it', off: true });
    expect(new Set(w.it.routines!.map((r) => r.id)).size).toBe(ITERATE.routines - 1);
  }, LONG);
});
