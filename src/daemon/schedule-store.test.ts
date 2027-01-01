import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  it('keeps the iteration a task sends its results to, and drops a bad one without the task', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const run = { kind: 'bash', command: 'make', timeoutMs: 1000 };
    const file = fileWith([{ ...base, run, iterate: 'abc123', bringing: 7 }, { ...base, id: 'b1b2c3', run, iterate: 7, bringing: 'now' }]);
    const store = new ScheduleStore(file);
    expect(store.get('a1b2c3')).toMatchObject({ iterate: 'abc123', bringing: 7 });
    expect(store.get('b1b2c3')).toMatchObject({ run });
    expect(Object.keys(store.get('b1b2c3')!)).not.toEqual(expect.arrayContaining(['iterate']));
    expect(warn.mock.calls.map(([m]) => String(m))).toEqual([expect.stringMatching(/#b1b2c3: dropped iterate/), expect.stringMatching(/#b1b2c3: dropped bringing/)]);
  });

  it('keeps why a prompt runs in its conversation, and drops a bad one without the task', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const run = { kind: 'agent', agent: 'cc', prompt: 'x', session: 'fixed' };
    const fixed = { ...base, run, conversation: 'web#main#t1' };
    const store = new ScheduleStore(fileWith([{ ...fixed, keepContext: 'why' }, { ...fixed, id: 'b1b2c3', keepContext: 7 }]));
    expect(store.get('a1b2c3')).toMatchObject({ keepContext: 'why' });
    expect(store.get('b1b2c3')).toMatchObject({ run });
    expect(store.get('b1b2c3')).not.toHaveProperty('keepContext');
    expect(warn.mock.calls.map(([m]) => String(m))).toEqual([expect.stringMatching(/#b1b2c3: dropped keepContext/)]);
  });

  it('keeps the mark of a command that was running when the file was written, and drops a bad one without the task', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const run = { kind: 'bash', command: 'make', timeoutMs: 1000 };
    const over = { at: 7, planned: 6, manual: true, ended: { at: 7, status: 'ok', durationMs: 1, exitCode: 0, tail: 'x' }, woke: true };
    const good = [{ at: 7, planned: 6 }, over];
    const bad = [{ at: 7 }, 'now', { at: 7, planned: 1e300 }, { at: 7, planned: 6, ended: { status: 'fine' } }];
    const file = fileWith([...good, ...bad].map((going, i) => ({ ...base, id: `a1b2c${i}`, run, going })));
    const store = new ScheduleStore(file);
    expect(store.list().map((t) => t.going)).toEqual([...good, ...bad.map(() => undefined)]);
    expect(warn.mock.calls.map(([m]) => String(m))).toEqual(bad.map((_, i) => expect.stringMatching(new RegExp(`#a1b2c${i + 2}: dropped going`))));
  });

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

  it('loads a task that still carries a legacy iterate field without losing it', () => {
    const store = new ScheduleStore(
      fileWith([{ ...base, run: { kind: 'agent', agent: 'cc', prompt: 'x', session: 'new' }, iterate: 'legacy01', bringing: 1_700_000_000_000 }])
    );
    const loaded = store.get('a1b2c3');
    expect(loaded).toBeDefined();
    expect(loaded!.name).toBe(base.name);
    expect(loaded!.iterate).toBe('legacy01');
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

describe('ScheduleStore: a file that cannot be read', () => {
  const root = process.getuid?.() === 0; // root reads and writes past any mode
  const SECRET = 'hunter2-in-a-command';
  const bash = (id: string, over: object = {}): Record<string, unknown> => ({
    ...base,
    id,
    name: `task ${id}`,
    runs: 3,
    lastPlannedAt: 5,
    history: [{ at: 5, status: 'ok', log: '2026-11-01T00-00-00' }],
    run: { kind: 'bash', command: `curl -H ${SECRET}`, timeoutMs: 1000 },
    ...over,
  });
  const text = (...tasks: unknown[]): string => JSON.stringify({ version: 1, tasks }, null, 2) + '\n';
  const two = text(bash('aaaaaa'), bash('bbbbbb'));

  let dir: string;
  let file: string;
  let said: string[];
  const kept = (): string[] => fs.readdirSync(dir).filter((n) => n.startsWith('schedules.json.damaged-'));
  const mode = (name: string): number => fs.statSync(path.join(dir, name)).mode & 0o777;
  const ids = (s: ScheduleStore): string[] => s.list().map((t) => t.id);
  const add = (s: ScheduleStore, id: string): void => s.put({ ...bash(id), createdAt: 9 } as unknown as Parameters<ScheduleStore['put']>[0]);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-store-'));
    dirs.push(dir);
    file = path.join(dir, 'schedules.json');
    said = [];
    for (const level of ['log', 'warn', 'error'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void said.push(args.map(String).join(' ')));
    }
  });
  afterEach(() => {
    vi.restoreAllMocks();
    if (fs.existsSync(dir)) fs.chmodSync(dir, 0o700);
  });

  const unreadable: Array<[string, string, RegExp]> = [
    ['cut short', two.slice(0, -40), /not valid JSON/],
    ['empty', '', /empty/],
    ['not JSON, starting with what somebody wrote', `${SECRET} {}`, /not valid JSON/],
    ['null', 'null', /not a JSON object/],
    ['a list', JSON.stringify([bash('aaaaaa')]), /not a JSON object/],
    ['without tasks', '{"version":1}', /tasks.*not a list/],
    ['tasks that are not a list', JSON.stringify({ version: 1, tasks: { aaaaaa: bash('aaaaaa') } }), /tasks.*not a list/],
  ];
  it.each(unreadable)('is kept whole beside a fresh start: %s', (_name, bytes, why) => {
    fs.writeFileSync(file, bytes, { mode: 0o600 });
    expect(ids(new ScheduleStore(file))).toEqual([]);

    // At start, before anything changes.
    const [copy, ...more] = kept();
    expect(more).toEqual([]);
    expect(copy).toMatch(/^schedules\.json\.damaged-\d{4}-\d\d-\d\dT[\d-]+Z$/);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain(`${file} `);
    expect(said[0]).toContain(path.join(dir, copy!));
    expect(said[0]).toMatch(why);
    expect(said[0]).not.toContain(SECRET.slice(0, 6)); // V8's own message quotes the text it stopped at

    // Neither a start with nothing changed in between nor any number of writes touches it or adds another.
    new ScheduleStore(file);
    for (const id of ['cccccc', 'dddddd']) add(new ScheduleStore(file), id);
    expect(ids(new ScheduleStore(file))).toEqual(['cccccc', 'dddddd']);
    expect(kept()).toEqual([copy]);
    expect(fs.readFileSync(path.join(dir, copy!), 'utf8')).toBe(bytes);
    expect(fs.readdirSync(dir)).toHaveLength(2);
    expect(said).toHaveLength(1);
  });

  it.skipIf(root)('is kept whole when it is only out of reach, and still is not readable by others', () => {
    fs.writeFileSync(file, two);
    fs.chmodSync(file, 0o000);
    add(new ScheduleStore(file), 'cccccc');
    const [copy] = kept();
    expect(mode(copy!)).toBe(0);
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/EACCES/);
    fs.chmodSync(path.join(dir, copy!), 0o600);
    expect(fs.readFileSync(path.join(dir, copy!), 'utf8')).toBe(two);
  });

  it('loses only the tasks that are bad, says which and why, and quotes nothing they hold', () => {
    const newer = { kind: 'bash', command: `curl -H ${SECRET}`, timeoutMs: 1000, retries: 2 };
    const garbled = { kind: 'bash', command: 'x', timeoutMs: 1000, [SECRET]: 1 };
    const bytes = text(bash('aaaaaa'), bash('bbbbbb', { run: newer }), bash('cccccc', { run: garbled }), bash(SECRET), SECRET, bash('dddddd'));
    fs.writeFileSync(file, bytes, { mode: 0o600 });
    for (let start = 0; start < 3; start++) {
      const s = new ScheduleStore(file);
      expect(ids(s)).toEqual(['aaaaaa', 'dddddd']);
      expect(s.get('aaaaaa')).toMatchObject({ runs: 3, lastPlannedAt: 5, history: [{ at: 5, status: 'ok' }] });
    }
    const [copy, ...more] = kept();
    expect(more).toEqual([]);
    expect(fs.readFileSync(path.join(dir, copy!), 'utf8')).toBe(bytes);
    expect(said).toHaveLength(5);
    expect(said[0]).toMatch(/#bbbbbb .*run Unrecognized key.*retries/);
    expect(said[1]).toMatch(/#cccccc .*run Unrecognized key/);
    expect(said[2]).toMatch(/entry 4, .*: id /);
    expect(said[3]).toMatch(/entry 5, .*expected object/);
    expect(said[4]).toContain('4 of its 6 tasks');
    expect(said[4]).toContain(path.join(dir, copy!));
    expect(said.join('\n')).not.toContain(SECRET);
  });

  it('is kept when two of its tasks share an id, of which only one can be used', () => {
    const bytes = text(bash('aaaaaa', { name: 'first' }), bash('aaaaaa', { name: 'second' }));
    fs.writeFileSync(file, bytes, { mode: 0o600 });
    expect(new ScheduleStore(file).get('aaaaaa')!.name).toBe('second');
    expect(said[0]).toMatch(/#aaaaaa .*same id/);
    expect(fs.readFileSync(path.join(dir, kept()[0]!), 'utf8')).toBe(bytes);
  });

  it('gives everything back once the copy is repaired and put back', () => {
    fs.writeFileSync(file, two.slice(0, -40));
    add(new ScheduleStore(file), 'cccccc');
    const [copy] = kept();
    fs.writeFileSync(path.join(dir, copy!), two);
    fs.renameSync(path.join(dir, copy!), file);
    const s = new ScheduleStore(file);
    expect(ids(s)).toEqual(['aaaaaa', 'bbbbbb']);
    expect(s.get('bbbbbb')).toMatchObject({ runs: 3, lastPlannedAt: 5, history: [{ at: 5, status: 'ok', log: '2026-11-01T00-00-00' }] });
    expect(s.intact).toBe(true);
    expect(fs.readdirSync(dir)).toEqual(['schedules.json']);
  });

  it('is kept owner-only, whatever its mode was', () => {
    fs.writeFileSync(file, '{');
    fs.chmodSync(file, 0o664);
    new ScheduleStore(file);
    expect(mode(kept()[0]!)).toBe(0o600);
    expect(mode('schedules.json')).toBe(0o600);
  });

  it.skipIf(root)('is left alone where it cannot be moved, until it can be', () => {
    const bytes = text(bash('aaaaaa'), bash('bbbbbb', { runs: -1 }));
    fs.writeFileSync(file, bytes, { mode: 0o600 });
    fs.chmodSync(dir, 0o500);
    const s = new ScheduleStore(file);
    expect(said.join('\n')).toMatch(/could not read .*schedules\.json \(1 of its 2 tasks.*\).*left as it is/);
    add(s, 'cccccc');
    expect(ids(s)).toEqual(['aaaaaa', 'cccccc']);
    expect(s.intact).toBe(false);
    expect(fs.readdirSync(dir)).toEqual(['schedules.json']);
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);

    fs.chmodSync(dir, 0o700);
    add(s, 'dddddd');
    expect(fs.readFileSync(path.join(dir, kept()[0]!), 'utf8')).toBe(bytes);
    expect(ids(new ScheduleStore(file))).toEqual(['aaaaaa', 'cccccc', 'dddddd']);
  });

  it('is never written over when only the move fails', () => {
    fs.writeFileSync(file, '{ "cut', { mode: 0o600 });
    const real = fs.renameSync;
    // What a file mounted on its own into a container answers.
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (from === file) throw Object.assign(new Error('EBUSY: resource busy or locked, rename'), { code: 'EBUSY' });
      real(from, to);
    });
    add(new ScheduleStore(file), 'cccccc');
    expect(fs.readFileSync(file, 'utf8')).toBe('{ "cut');
    expect(fs.readdirSync(dir)).toEqual(['schedules.json']);
  });

  it('counts as not whole for as long as the copy is there, whatever the file says by then', () => {
    fs.writeFileSync(file, two.slice(0, -40));
    expect(new ScheduleStore(file).intact).toBe(false);
    add(new ScheduleStore(file), 'cccccc');
    expect(new ScheduleStore(file).intact).toBe(false);
    fs.rmSync(path.join(dir, kept()[0]!));
    expect(new ScheduleStore(file).intact).toBe(true);
  });

  it('is not what a first start or a good file is: nothing said, nothing written, nothing beside it', () => {
    new ScheduleStore(file);
    expect(fs.readdirSync(dir)).toEqual([]);
    for (const good of [two, '{"tasks":[]}']) {
      fs.writeFileSync(file, good);
      const writes = vi.spyOn(fs, 'writeFileSync');
      const renames = vi.spyOn(fs, 'renameSync');
      expect(new ScheduleStore(file).intact).toBe(true);
      expect(writes).not.toHaveBeenCalled();
      expect(renames).not.toHaveBeenCalled();
      expect(fs.readFileSync(file, 'utf8')).toBe(good);
      writes.mockRestore();
      renames.mockRestore();
    }
    expect(fs.readdirSync(dir)).toEqual(['schedules.json']);
    expect(said).toEqual([]);
  });
});
