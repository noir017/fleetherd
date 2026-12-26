import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ITERATE, type IterateSettings } from '../core/iterate.js';
import type { IteratePanelDetail, IteratePanelOp } from '../platform/workbench.js';
import { DOCS, gate, JOB, LONG, useWorlds, willing, World } from './iterate-world.test-helpers.js';

/** What an iteration does by the clock, from the page to the project and through a gateway that goes away: hours, times to look for jobs and jobs that have their time. iterate-routine.test.ts has the routines. */

useWorlds();

const MIN = 60_000;
const HOUR = 60 * MIN;
/** The world begins on Monday the 5th at eight, in UTC, which is its zone. */
const at = (day: number, h: number, m = 0): number => Date.UTC(2026, 0, day, h, m);
const NEVER: Partial<IterateSettings> = { look: { when: 'never' } };
const WEED = { op: 'routine' as const, cron: '0 9 * * *', what: 'Weed the README', verify: 'read it' };
const block = (words: string, text: string): string => `\`\`\`\niterate ${words}\n${text}\n\`\`\``;

const started = (settings: Partial<IterateSettings>, files = DOCS): Promise<World> => World.started(files, { remote: false, settings });
const detail = async (w: World): Promise<IteratePanelDetail> => (await w.panel.detail(w.id))!;
const ask = (w: World, op: IteratePanelOp): Promise<unknown> => w.panel.op(w.id, op);
/** The gateway is away for that long, and nothing of it runs meanwhile. */
function away(w: World, ms: number): void {
  w.service.stop();
  w.now += ms;
  w.boot();
}

describe('no jobs are looked for', () => {
  it('and a sentence of the person’s is still written out and done, in a picking that is told so and may bring nothing else', async () => {
    const w = await started(NEVER);
    await w.pass(2 * HOUR);
    expect([w.to('pick'), w.it.rest]).toEqual([[], undefined]);
    expect(w.panel.list().rows[0]!.wait).toEqual({ why: 'look' });
    const said: string[] = [];
    w.acts.pick = async () => {
      for (const words of [['next'], ['next', '1']]) said.push(await w.handIn('pick', words, JOB).then((r) => r.text, (e: Error) => e.message));
      said.push(await w.handIn('pick', ['add'], 'another').then((r) => r.text, (e: Error) => e.message));
    };
    const from = w.now;
    await w.op({ op: 'add', text: 'say what it is' });
    await w.until(() => w.landed(1), 'it in');
    expect(w.now - from).toBeLessThan(5 * MIN);
    expect(w.to('pick')[0]!.text).toContain('Look for no new jobs this time, none would be taken: the person has it so.');
    expect(said).toEqual([expect.stringContaining('the person has set a limit'), '#1 is queued', expect.stringContaining('the person has set a limit')]);
    expect(w.it.items).toBe(1);
    await w.pass(2 * HOUR);
    expect(w.to('pick')).toHaveLength(1);
  }, LONG);

  it('and what a reply has beyond that is not asked for again, but the topic says what became of it', async () => {
    const w = await started({ look: { when: 'always', perDay: 1 } });
    w.acts.pick = () => [block('next', JOB), block('next', JOB.replace('what the app is', 'who made it'))].join('\n\n');
    await w.until(() => w.it.round.n === 1 && w.it.pick === undefined, 'the picking over');
    expect(w.to('pick')).toHaveLength(1);
    expect(w.to('pick')[0]!.text).toContain('Of jobs you find yourself, 1 at most this time');
    expect(w.said.map((s) => s.text)).toContainEqual('**Not put on the list: more than “Looking for jobs” allows (New jobs a day, at most / Lined up after that, at most)**\n- Say who made it');
    expect(w.it.items).toBe(1);
    // None more today, and one tomorrow.
    await w.pass(HOUR);
    expect(w.to('pick')).toHaveLength(1);
    away(w, at(5, 23, 50) - w.now);
    await w.until(() => w.to('pick').length === 2, 'the next day');
    expect(new Date(w.now).toISOString()).toMatch(/^2026-01-06T00:0[0-1]:/);
  }, LONG);

  it('and the main agent is in the project all the same, for the person to talk with', async () => {
    const w = await started(NEVER);
    await w.until(() => w.renewed.length > 0, 'the main topic');
    expect(w.renewed.map((r) => [r.role, r.agent, path.basename(r.cwd)])).toEqual([['main', 'alpha', 'main']]);
    expect(w.it.chat).toBe('brief');
    await w.pass(HOUR);
    expect(w.renewed).toHaveLength(1);
    w.says('main', 'what is next?');
    expect(w.heard[0]).toContain('what is next?');
    expect(w.heard[0]).toContain('The list: what is not over');
  }, LONG);

  it('until the person has them looked for, once', async () => {
    const w = await started(NEVER);
    await w.pass(HOUR);
    await w.op({ op: 'go' });
    await w.until(() => w.landed(1), 'one found and in');
    await w.pass(5 * HOUR);
    expect(w.to('pick')).toHaveLength(1);
  }, LONG);
});

describe('what may be looked for', () => {
  it('is less at once for the picking that is under way', async () => {
    const w = await started({});
    const held = gate();
    const said: string[] = [];
    w.acts.pick = async () => {
      await held.wait;
      for (const what of ['a', 'b', 'c']) said.push(await w.handIn('pick', ['next'], JOB.replace('what the app is', what)).then((r) => r.text, (e: Error) => e.message));
    };
    await w.until(() => w.to('pick').length === 1, 'it at it');
    await w.panel.edit(w.id, { settings: { look: { when: 'always', perDay: 1 } } });
    held.open();
    await w.until(() => said.length === 3, 'all three handed in');
    expect(said).toEqual(['#1 is queued', ...Array.from({ length: 2 }, () => expect.stringContaining('the person has set a limit'))]);
  }, LONG);

  it('is nothing, and a sentence of the person’s that a picking did not get to is still taken up again', async () => {
    const w = await started(NEVER);
    const picked: number[] = [];
    w.acts.pick = async (_t, n) => {
      picked.push(w.now);
      if (n === 1) await w.handIn('pick', ['none'], 'I do not know what is meant');
      else await w.handIn('pick', ['next', '1'], JOB);
    };
    await w.op({ op: 'add', text: 'say what it is' });
    await w.until(() => picked.length === 1 && w.it.pick === undefined, 'the first over');
    expect(w.panel.list().rows[0]!.wait).toMatchObject({ why: 'rough' });
    await w.until(() => w.landed(1), 'it in');
    expect(picked[1]! - picked[0]!).toBeGreaterThanOrEqual(ITERATE.noneMs[0]);
    expect(picked[1]! - picked[0]!).toBeLessThan(ITERATE.noneMs[0] + 5 * MIN);
  }, LONG);
});

describe('times to look for jobs', () => {
  it('are kept to the minute, once each, also through a restart, and with none found the next is waited for', async () => {
    const w = await started({ look: { when: 'cron', cron: '0 9-11 * * *', max: 2 } });
    const looked: number[] = [];
    w.acts.pick = async (_t, n) => {
      looked.push(w.now);
      if (n === 1) for (const what of ['a', 'b', 'c']) await w.handIn('pick', ['next'], JOB.replace('what the app is', what)).catch(() => undefined);
      else await w.handIn('pick', ['none'], 'nothing');
    };
    expect((await detail(w)).looks).toEqual({ next: at(5, 9) });
    await w.until(() => w.landed(2), 'both of the first');
    expect(w.it.items).toBe(2);
    away(w, 0);
    await w.until(() => looked.length === 3, 'three times');
    expect(looked.map((t) => new Date(t).toISOString().slice(8, 16))).toEqual(['05T09:00', '05T10:00', '05T11:00']);
    await w.until(() => w.it.pick === undefined, 'it over');
    expect((await detail(w)).looks).toEqual({ last: { planned: at(5, 11) }, next: at(6, 9) });
    expect(w.panel.list().rows[0]!.wait).toEqual({ why: 'look', until: at(6, 9) });
  }, LONG);

  it('are not dealt with before the picking is over: one a restart comes into goes on, with as much as it may still find', async () => {
    const w = await started({ look: { when: 'cron', cron: '0 9 * * *', max: 2 } });
    let hands = 0;
    w.acts.pick = async () => {
      const [first] = [hands === 0];
      for (const what of ['a', 'b', 'c']) await w.handIn('pick', ['next'], JOB.replace('what the app is', what)).then(() => hands++, () => undefined);
      if (first) throw new Error('it broke off');
    };
    w.acts.worker = () => gate().wait;
    await w.until(() => hands === 2, 'both found');
    expect(w.it.pick).toMatchObject({ room: 0, look: at(5, 9) });
    expect(w.it.looks?.last).toBeUndefined();
    away(w, 0);
    expect(w.it.pick).toMatchObject({ room: 0, look: at(5, 9) });
    await w.until(() => w.it.pick === undefined, 'it over');
    expect([w.it.items, w.it.looks]).toMatchObject([2, { last: { planned: at(5, 9) } }]);
  }, LONG);

  it('that were missed are on the page as that', async () => {
    const w = await started({ look: { when: 'cron', cron: '0 9 * * *' } });
    away(w, 3 * HOUR);
    await w.pass(MIN);
    expect((await detail(w)).looks).toEqual({ last: { planned: at(5, 9), skipped: 'missed' }, next: at(6, 9) });
    expect(w.to('pick')).toEqual([]);
  }, LONG);

  it('are refused where none is within the hours, whichever of the two is set last', async () => {
    const w = new World({ remote: false });
    const [look, hours] = [{ when: 'cron', cron: '0 18 * * 1-5' } as const, { from: '09:00', to: '18:00' }];
    const refused = { ok: false, error: expect.stringMatching(/"0 18 \* \* 1-5".* hours /) };
    expect(await w.panel.create({ dir: w.dir, direction: 'x', settings: { look, hours } })).toEqual(refused);
    await w.create({ settings: { look } });
    expect(await w.panel.edit(w.id, { settings: { hours } })).toEqual(refused);
    expect(await w.panel.edit(w.id, { settings: { hours: { ...hours, to: '18:01' } } })).toMatchObject({ ok: true });
    expect(await w.panel.edit(w.id, { settings: { look: { ...look, cron: '30 18 * * *' } } })).toMatchObject({ ok: false });
    expect(await w.panel.edit(w.id, { settings: { hours: null, look: { ...look, cron: '30 18 * * *' } } })).toMatchObject({ ok: true });
    expect(w.it.settings.hours).toBeUndefined();
  }, LONG);

  it('are said not to be within them where they are not, with the next that is', async () => {
    const w = await started({ look: { when: 'cron', cron: '0 9 * * *' }, hours: { from: '09:00', to: '18:00', days: [1, 6] } });
    w.acts.pick = async () => void (await w.handIn('pick', ['none'], 'nothing'));
    await w.until(() => w.it.looks?.last !== undefined, 'Monday');
    expect((await detail(w)).looks).toEqual({ last: { planned: at(5, 9) }, next: at(10, 9) });
    away(w, at(6, 9) - MIN - w.now);
    await w.pass(2 * MIN);
    expect((await detail(w)).looks).toEqual({ last: { planned: at(6, 9), skipped: 'hours' }, next: at(10, 9) });
  }, LONG);

  it('are refused where they are none, for a new iteration and in its settings', async () => {
    const w = new World({ remote: false });
    const look = { when: 'cron', cron: 'every day' } as const;
    expect(await w.panel.create({ dir: w.dir, direction: 'x', settings: { look } })).toEqual({ ok: false, error: expect.stringContaining('"every day" is not a time') });
    await w.create();
    expect(await w.panel.edit(w.id, { settings: { look } })).toMatchObject({ ok: false });
    expect(w.it.settings.look).toBeUndefined();
  }, LONG);
});

describe('the hours', () => {
  it('that end when they begin are refused, on some days too, and none are set by saying so', async () => {
    const w = new World({ remote: false });
    const same = { ok: false, error: 'The hours begin and end at 09:00. To have it work around the clock switch them off; for all of some days set 00:00 to 23:59' };
    for (const hours of [{ from: '09:00', to: '09:00' }, { from: '09:00', to: '09:00', days: [1] }]) {
      expect(await w.panel.create({ dir: w.dir, direction: 'x', settings: { hours } })).toEqual(same);
    }
    await w.create({ settings: { hours: { from: '09:00', to: '18:00' } } });
    expect(await w.panel.edit(w.id, { settings: { hours: { from: '09:00', to: '09:00', days: [1] } } })).toEqual(same);
    expect(w.it.settings.hours).toEqual({ from: '09:00', to: '18:00' });
    expect(await w.panel.edit(w.id, { settings: { hours: null } })).toMatchObject({ ok: true });
    expect(w.it.settings).not.toHaveProperty('hours');
  }, LONG);

  it('have the first jobs picked when they begin, let the one under way be finished, and begin no other', async () => {
    const w = await started({ hours: { from: '09:00', to: '10:00' } });
    const picked: number[] = [];
    w.acts.pick = async () => {
      picked.push(w.now);
      for (const what of ['a', 'b']) await w.handIn('pick', ['next'], JOB.replace('what the app is', what));
      await w.handIn('pick', ['none'], 'nothing else');
    };
    expect(w.panel.list().rows[0]!.wait).toEqual({ why: 'hours', until: at(5, 9) });
    let held: ReturnType<typeof gate> | undefined;
    const { worker } = w.acts;
    w.acts.worker = async (t, n) => {
      if (n === 1) await (held = gate()).wait;
      return worker(t, n);
    };
    await w.until(() => held !== undefined, 'the first at it');
    expect(new Date(picked[0]!).toISOString()).toMatch(/T09:00:/);
    await w.pass(at(5, 10, 5) - w.now);
    held!.open();
    // One of half past nine may still be on its way; none is opened after ten.
    const { n } = w.it.round;
    await w.until(() => w.landed(1), 'it in, after hours');
    await w.pass(HOUR);
    expect([w.to('worker').length, w.it.round.n]).toEqual([1, n]);
    const { entries } = await detail(w);
    expect(entries[0]).toMatchObject({ n: 2, wait: { why: 'hours', until: at(6, 9) } });
    away(w, at(6, 8, 58) - w.now);
    await w.until(() => w.to('worker').length === 2, 'the second, the next day');
    expect(new Date(w.now).toISOString()).toMatch(/^2026-01-06T09:00:/);
  }, LONG);
});

describe('a job that has its time', () => {
  it('is written out at once and begun then, out of hours too, and its time can be changed until it is begun', async () => {
    const w = await started({ ...NEVER, hours: { from: '20:00', to: '21:00' } });
    w.acts.pick = async () => void (await w.handIn('pick', ['next', '1'], JOB));
    await w.op({ op: 'add', text: 'say what it is', at: at(5, 11) });
    await w.until(() => w.it.entries[0]?.state === 'queued', 'it written out');
    expect(w.now).toBeLessThan(at(5, 8, 10));
    expect((await detail(w)).entries).toMatchObject([{ n: 1, notBefore: at(5, 11), wait: { why: 'time', until: at(5, 11) } }]);
    await w.op({ op: 'when', item: 1, at: at(5, 10) });
    let begun = 0;
    const { worker } = w.acts;
    w.acts.worker = (t, n) => {
      begun = w.now;
      return worker(t, n);
    };
    let held: ReturnType<typeof gate> | undefined;
    w.acts.reviewer = () => (held = gate()).wait;
    await w.until(() => held !== undefined, 'it done');
    expect(begun - at(5, 10)).toBeLessThan(10_000);
    expect(begun).toBeGreaterThanOrEqual(at(5, 10));
    expect(await ask(w, { op: 'when', item: 1, at: null })).toEqual({ ok: false, conflict: true, error: 'job #1 is being done already' });
    expect(await ask(w, { op: 'when', item: 7, at: null })).toMatchObject({ ok: false, conflict: true });
    held!.open();
  }, LONG);
});

describe('a pause', () => {
  it('lets by what comes due in it, and what was due just before it is on the list', async () => {
    const w = new World({ remote: false });
    await w.create({ settings: NEVER });
    willing(w, DOCS);
    await w.op(WEED);
    // Due while nothing was started: nobody hears of it.
    await w.pass(HOUR + MIN);
    expect((await detail(w)).routines[0]).not.toHaveProperty('last');
    await w.op({ op: 'start' });
    w.now = at(6, 9) + 1;
    await w.op({ op: 'pause' });
    expect(w.it.entries).toMatchObject([{ n: 1, source: 'routine' }]);
    w.now = at(7, 9) + 1;
    await w.pass(2 * MIN);
    expect((await detail(w)).routines[0]!.last).toEqual({ planned: at(7, 9), skipped: 'paused' });
    w.now = at(8, 9) + 1;
    await w.op({ op: 'resume' });
    expect((await detail(w)).routines[0]!.last).toEqual({ planned: at(8, 9), skipped: 'paused' });
    await w.until(() => w.landed(1), 'the one from before');
    expect(w.it.items).toBe(1);
  }, LONG);
});
