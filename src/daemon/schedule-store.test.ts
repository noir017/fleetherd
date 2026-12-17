import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScheduleStore } from './schedule-store.js';

/**
 * The task file's shape across versions. What matters: a file written before a field existed
 * still loads (no migration step), and an entry the scheduler could not run is dropped loudly
 * rather than taken in.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function fileWith(tasks: unknown[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-store-'));
  dirs.push(dir);
  const file = path.join(dir, 'schedules.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, tasks }));
  return file;
}

const base = {
  id: 'a1b2c3',
  name: 'brief',
  when: { cron: '0 8 * * *', tz: 'Asia/Shanghai' },
  target: { platform: 'web', channel: 'main', thread: 't1' },
  state: 'active',
  createdAt: 1,
  createdBy: { conversation: 'web#main#t1', platform: 'web' },
  runs: 0,
};

describe('ScheduleStore', () => {
  it('loads a task written before daily sessions existed, with nothing added', () => {
    const store = new ScheduleStore(
      fileWith([{ ...base, run: { kind: 'agent', agent: 'cc', prompt: 'x', session: 'new' } }])
    );
    expect(store.get('a1b2c3')).toMatchObject({ run: { session: 'new' } });
    expect(store.get('a1b2c3')!.daySession).toBeUndefined();
  });

  it('loads a task written before run history existed, keeping its last run', () => {
    // Every schedules.json written before 3.3.0 has no `history`: the field is the migration, and
    // the task it belongs to must come back whole — including the `lastRun` the list shows.
    const file = fileWith([
      {
        ...base,
        runs: 7,
        lastRun: { at: 1_760_000_000_000, status: 'ok', durationMs: 1_500 },
        run: { kind: 'agent', agent: 'cc', prompt: 'x', session: 'new' },
      },
    ]);
    const store = new ScheduleStore(file);
    expect(store.get('a1b2c3')).toMatchObject({ runs: 7, lastRun: { status: 'ok' } });
    expect(store.get('a1b2c3')!.history).toBeUndefined();
    // And the next write keeps it that way rather than inventing an empty list.
    store.put({ ...store.get('a1b2c3')! });
    expect('history' in JSON.parse(fs.readFileSync(file, 'utf8')).tasks[0]).toBe(false);
  });

  it('drops one bad run from history and keeps the task', () => {
    // A history row is a log, not the task: a hand-edited file with one bad row must cost that row.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = new ScheduleStore(
      fileWith([
        {
          ...base,
          run: { kind: 'agent', agent: 'cc', prompt: 'x', session: 'new' },
          history: [{ at: 1, status: 'ok' }, { at: 2, status: 'nonsense' }],
        },
      ])
    );
    expect(store.get('a1b2c3')!.history).toEqual([{ at: 1, status: 'ok' }]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('dropped a run from history'));
  });

  it('keeps the day session a daily task remembers', () => {
    const daySession = { day: '2026-11-04', conversation: 'web#main#t9', address: { channel: 'main', thread: 't9' } };
    const store = new ScheduleStore(
      fileWith([{ ...base, run: { kind: 'agent', agent: 'cc', prompt: 'x', session: 'daily' }, daySession }])
    );
    expect(store.get('a1b2c3')!.daySession).toEqual(daySession);
  });

  it('drops a daily task with a one-shot time, and says which field is wrong', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = new ScheduleStore(
      fileWith([
        {
          ...base,
          when: { at: 1_800_000_000_000, tz: 'Asia/Shanghai' },
          run: { kind: 'agent', agent: 'cc', prompt: 'x', session: 'daily' },
        },
      ])
    );
    expect(store.list()).toEqual([]);
    expect(error.mock.calls[0]!.join(' ')).toMatch(/daily-session task needs a cron/);
  });

  it('keeps a model a new or daily task names', () => {
    for (const session of ['new', 'daily'] as const) {
      const store = new ScheduleStore(
        fileWith([{ ...base, run: { kind: 'agent', agent: 'cc', prompt: 'x', session, model: 'deepseek-v4-flash' } }])
      );
      expect(store.get('a1b2c3')!.run).toMatchObject({ session, model: 'deepseek-v4-flash' });
    }
  });

  it('drops a fixed-session task that names a model, and says why', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = new ScheduleStore(
      fileWith([
        {
          ...base,
          conversation: 'web#main#t1',
          run: { kind: 'agent', agent: 'cc', prompt: 'x', session: 'fixed', model: 'deepseek-v4-flash' },
        },
      ])
    );
    expect(store.list()).toEqual([]);
    expect(error.mock.calls[0]!.join(' ')).toMatch(/fixed-session task cannot name a model/);
  });

  it('loads a task written before tags existed, with no field added', () => {
    const store = new ScheduleStore(
      fileWith([{ ...base, run: { kind: 'agent', agent: 'cc', prompt: 'x', session: 'new' } }])
    );
    expect(store.get('a1b2c3')!.tags).toBeUndefined();
  });

  it('round-trips tags through a reload', () => {
    const file = fileWith([
      { ...base, tags: ['ci', 'release'], run: { kind: 'agent', agent: 'cc', prompt: 'x', session: 'new' } },
    ]);
    expect(new ScheduleStore(file).get('a1b2c3')!.tags).toEqual(['ci', 'release']);
  });

  it('keeps a task whose file carries a tag the rule refuses, dropping only that tag', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = new ScheduleStore(
      fileWith([
        { ...base, tags: ['ok', 'Two Words', '', 'x'.repeat(25)], run: { kind: 'agent', agent: 'cc', prompt: 'x', session: 'new' } },
      ])
    );
    // The task is the thing worth keeping; the labels are not.
    expect(store.get('a1b2c3')).toMatchObject({ name: 'brief', tags: ['ok'] });
    expect(warn.mock.calls.map((c) => c.join(' ')).join('\n')).toMatch(/Two Words/);
  });

  it('normalizes the tags a hand-edited file holds, and drops the duplicates', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = new ScheduleStore(
      fileWith([
        { ...base, tags: ['CI', 'ci', ' Release '], run: { kind: 'agent', agent: 'cc', prompt: 'x', session: 'new' } },
      ])
    );
    expect(store.get('a1b2c3')!.tags).toEqual(['ci', 'release']);
    expect(warn.mock.calls.map((c) => c.join(' ')).join('\n')).toMatch(/duplicate/);
  });

  it('keeps a task whose tags field is one string, and drops non-strings from a list', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const run = { kind: 'agent', agent: 'cc', prompt: 'x', session: 'new' };
    const wrapped = new ScheduleStore(fileWith([{ ...base, tags: 'ci', run }]));
    expect(wrapped.get('a1b2c3')!.tags).toEqual(['ci']);

    const mixed = new ScheduleStore(fileWith([{ ...base, tags: ['ci', 1, null, 'ops'], run }]));
    expect(mixed.get('a1b2c3')!.tags).toEqual(['ci', 'ops']);
    expect(warn.mock.calls.map((c) => c.join(' ')).join('\n')).toMatch(/not a string/);
  });

  it('keeps the first five tags of a file that has more, and warns about the rest', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = new ScheduleStore(
      fileWith([
        {
          ...base,
          tags: ['a', 'b', 'c', 'd', 'e', 'f', 'g'],
          run: { kind: 'agent', agent: 'cc', prompt: 'x', session: 'new' },
        },
      ])
    );
    expect(store.get('a1b2c3')!.tags).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('round-trips a priority, and keeps the task when a hand-edited one is not a whole number', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const run = { kind: 'agent', agent: 'cc', prompt: 'x', session: 'new' };
    expect(new ScheduleStore(fileWith([{ ...base, priority: -3, run }])).get('a1b2c3')!.priority).toBe(-3);
    expect(new ScheduleStore(fileWith([{ ...base, priority: '7', run }])).get('a1b2c3')!.priority).toBe(7);
    expect(new ScheduleStore(fileWith([{ ...base, priority: 0, run }])).get('a1b2c3')!.priority).toBeUndefined();
    const bad = new ScheduleStore(fileWith([{ ...base, priority: 'high', run }]));
    expect(bad.get('a1b2c3')).toMatchObject({ name: 'brief' });
    expect(bad.get('a1b2c3')!.priority).toBeUndefined();
    expect(warn.mock.calls.map((c) => c.join(' ')).join('\n')).toMatch(/dropped priority "high"/);
  });

  it('round-trips a daily task through a reload', () => {
    const file = fileWith([{ ...base, run: { kind: 'agent', agent: 'cc', prompt: 'x', session: 'daily' } }]);
    const store = new ScheduleStore(file);
    store.put({
      ...store.get('a1b2c3')!,
      // The hand-set marker rides with the day's topic, so a restart still leaves the model alone.
      daySession: { day: '2026-11-04', conversation: 'web#main#t9', address: { channel: 'main', thread: 't9' }, personModel: true },
    });
    expect(new ScheduleStore(file).get('a1b2c3')!.daySession).toMatchObject({ day: '2026-11-04', personModel: true });
  });
});
