import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { renderUsage } from '../../commands/usage.js';
import { readUsage, readUsageCatalog, usageDay, usageDayBefore, UsageStore, type UsageBatch, type UsageEvent, type UsageRecord } from './usage.js';
import { usageReport } from './usage-report.js';

const NOW = new Date(2027, 0, 20, 12, 0, 0).getTime();
let root = '';
let dir = '';
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-'));
  dir = path.join(root, 'usage');
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

const batch = (events: UsageEvent[], over: Partial<UsageBatch> = {}): UsageBatch => ({ page: 'p1', device: 'desktop', now: NOW, events, ...over });

describe('the usage store', () => {
  it('writes one line an event to the day’s file, for its owner only', async () => {
    const store = new UsageStore(dir, () => NOW);
    store.add(batch([{ t: NOW, kind: 'click', name: 'a' }, { t: NOW, kind: 'send', ok: true, ms: 5 }]));
    await store.settled();
    const file = path.join(dir, '2027-01-20.jsonl');
    expect(fs.readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(2);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
  });

  it('puts a device whose clock is off on the gateway’s', async () => {
    const store = new UsageStore(dir, () => NOW);
    store.add(batch([{ t: NOW - 3_605_000, kind: 'click', name: 'a' }], { now: NOW - 3_600_000 }));
    await store.settled();
    expect(readUsage(dir, 1, NOW).records[0]!.t).toBe(NOW - 5_000);
  });

  it('removes its own files past 90 days and nothing else', async () => {
    fs.mkdirSync(dir);
    const day = (n: number): string => `${usageDayBefore(NOW, n)}.jsonl`;
    for (const name of [day(91), day(90), day(1), 'notes.txt', '2020-01-01.jsonl.bak']) fs.writeFileSync(path.join(dir, name), 'x\n');
    const store = new UsageStore(dir, () => NOW);
    store.add(batch([{ t: NOW, kind: 'click', name: 'a' }]));
    await store.settled();
    expect(fs.readdirSync(dir).sort()).toEqual([day(90), day(1), day(0), 'notes.txt', '2020-01-01.jsonl.bak'].sort());
  });

  it('adds up what the pages of one version know, and starts again with the next version', async () => {
    const store = new UsageStore(dir, () => NOW);
    const known = (version: string, commands: string[]): void => store.add(batch([], { known: { version, commands, views: ['topics'] } }));
    known('1.0.0', ['b']);
    known('1.0.0', ['a']);
    await store.settled();
    expect(readUsageCatalog(dir)).toEqual({ version: '1.0.0', commands: ['a', 'b'], views: ['topics'] });
    known('1.0.1', ['c']);
    await store.settled();
    expect(readUsageCatalog(dir)?.commands).toEqual(['c']);
  });

  it('says once that it cannot write, and keeps going once it can', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fs.writeFileSync(dir, 'in the way');
    const store = new UsageStore(dir, () => NOW);
    store.add(batch([{ t: NOW, kind: 'click', name: 'a' }]));
    store.add(batch([{ t: NOW, kind: 'click', name: 'b' }]));
    await store.settled();
    expect(warn).toHaveBeenCalledTimes(1);
    fs.rmSync(dir);
    store.add(batch([{ t: NOW, kind: 'click', name: 'c' }]));
    await store.settled();
    expect(readUsage(dir, 1, NOW).records.map((r) => r.name)).toEqual(['c']);
  });
});

/** Events a second into the day and on, at the seconds given. */
const at = (s: number, e: Omit<UsageRecord, 't' | 'page' | 'device'> & Partial<UsageRecord>): UsageRecord => ({ t: NOW + s * 1000, page: 'p1', device: 'desktop', ...e });
const click = (s: number, name: string, area = 'editor'): UsageRecord => at(s, { kind: 'click', name, area });
/** The lines under one heading, to the next one at the same depth. */
const under = (report: string, title: string): string[] => {
  const lines = report.split('\n');
  const from = lines.findIndex((l) => l.trim().startsWith(title));
  expect(from, title).toBeGreaterThanOrEqual(0);
  const out: string[] = [];
  for (const l of lines.slice(from + 1)) {
    if (!l.startsWith('  ')) break;
    out.push(l.trim());
  }
  return out;
};
const report = (records: UsageRecord[]): string => usageReport([...records].sort((a, b) => a.t - b.t), undefined);
const T1 = 'a1b2c3d4';
const T2 = 'b2c3d4e5';

describe('the usage report', () => {
  it('counts what was used, and names what the page has that nobody used', () => {
    const records = [
      click(1, 'send'), click(20, 'send'), click(40, 'star'),
      at(2, { kind: 'command', name: 'topics.new', ok: true, ms: 3 }),
      at(3, { kind: 'view', op: 'open', name: 'history' }),
      at(63, { kind: 'view', op: 'close', name: 'history', ms: 59_000 }),
    ].sort((a, b) => a.t - b.t);
    const text = usageReport(records, { version: '1.0.0', commands: ['topics.new', 'files.openFile'], views: ['history', 'skills'] });
    expect(under(text, 'Buttons')).toEqual(['2× editor › send', '1× editor › star']);
    expect(under(text, 'Commands')).toEqual(['1× topics.new']);
    expect(under(text, 'Views')).toEqual(['1× history, 59.0 s']);
    expect(under(text, 'Not used once')).toEqual(['Commands: files.openFile', 'Views: skills']);
  });

  it('counts the time of a view nobody closed, without what the page was hidden for', () => {
    const text = report([
      at(0, { kind: 'view', op: 'open', name: 'topics' }),
      at(10, { kind: 'page', op: 'hide' }),
      at(1000, { kind: 'page', op: 'show', ms: 990_000 }),
      at(1005, { kind: 'page', op: 'hide' }),
    ]);
    expect(under(text, 'Views')).toEqual(['1× topics, 15.0 s']);
  });

  it('gives the median and 90th percentile, a phone apart from a desktop, failures left out', () => {
    const switches = Array.from({ length: 10 }, (_, i) => at(i * 60, { kind: 'switch', topic: T1, ok: true, first: 10 * (i + 1), ms: 100 * (i + 1) }));
    const text = report([
      ...switches,
      at(700, { kind: 'switch', topic: T1, ok: true, first: 2000, ms: 4000, device: 'phone' }),
      at(800, { kind: 'switch', topic: T2, ok: false, ms: 9000 }),
    ]);
    const lines = under(text, 'Slowest');
    expect(lines).toContain('500 ms, 900 ms (10×) Switch topic: up to date, desktop');
    expect(lines).toContain('50 ms, 90 ms (10×) Switch topic: something to read, desktop');
    expect(lines).toContain('4.0 s, 4.0 s (1×) Switch topic: up to date, phone');
    expect(lines.at(-1)).toBe('Left for another topic before it was up to date: 1×');
  });

  it('lists failures by what failed', () => {
    const text = report([
      at(1, { kind: 'request', name: 'api/send', status: 0, ok: false, ms: 9 }),
      at(2, { kind: 'request', name: 'api/git/log', status: 500, ok: false, ms: 9 }),
      at(3, { kind: 'request', name: 'api/git/log', status: 500, ok: false, ms: 9, topic: T1 }),
      at(4, { kind: 'request', name: 'api/git/log', status: 200, ok: true, ms: 1500 }),
      at(5, { kind: 'page', op: 'error', name: 'TypeError', area: 'app.js:1:2', ok: false }),
    ]);
    const lines = under(text, 'Failed');
    expect(lines.map((l) => l.replace(/ \(.*/, ''))).toEqual(['2× request api/git/log: HTTP 500', '1× page error TypeError at app.js:1:2', '1× request api/send: no answer']);
    expect(lines[0]).toContain(T1);
  });

  const cases: Array<[heading: string, hits: UsageRecord[], expected: string, misses: UsageRecord[]]> = [
    ['Pressed again and again', [click(1, 'x'), click(1.5, 'x'), click(2, 'x'), click(2.5, 'x')], '1× editor › x', [click(1, 'x'), click(1.5, 'x'), click(5, 'x'), click(6, 'y'), click(6.5, 'x')]],
    [
      'Opened and closed at once',
      [at(1, { kind: 'view', op: 'open', name: 'skills' }), click(1.5, 'wb-activity-item', 'activity-bar'), at(2, { kind: 'view', op: 'close', name: 'skills', ms: 1000 })],
      '1× skills',
      [
        // Long enough, and a drawer that closed because a topic was picked in it.
        at(1, { kind: 'view', op: 'open', name: 'skills' }), at(9, { kind: 'view', op: 'close', name: 'skills', ms: 8000 }),
        at(20, { kind: 'view', op: 'open', name: 'topics' }), click(21, 'wb-topic', 'sidebar'), at(21.1, { kind: 'view', op: 'close', name: 'topics', ms: 1100 }),
      ],
    ],
    [
      'Back and forth',
      [at(1, { kind: 'switch', topic: T1, ok: true, ms: 10 }), at(10, { kind: 'switch', topic: T2, ok: true, ms: 10 }), at(13, { kind: 'switch', topic: T1, ok: true, ms: 10 })],
      '1× to a topic and straight back',
      [at(1, { kind: 'switch', topic: T1, ok: true, ms: 10 }), at(10, { kind: 'switch', topic: T2, ok: true, ms: 10 }), at(40, { kind: 'switch', topic: T1, ok: true, ms: 10 })],
    ],
    [
      'Searches that led nowhere',
      [at(1, { kind: 'search', name: 'history', n: 0 }), at(100, { kind: 'search', name: 'files', n: 3 }), click(300, 'x')],
      '1× files: nothing opened',
      [at(1, { kind: 'search', name: 'files', n: 9 }), at(5, { kind: 'search', name: 'files', n: 3 }), at(9, { kind: 'pick', name: 'files', n: 1 }), click(300, 'x')],
    ],
    [
      'Tried again right after failing',
      [at(1, { kind: 'send', topic: T1, ok: false, ms: 50 }), at(5, { kind: 'send', topic: T1, ok: true, ms: 50 })],
      '1× send a message',
      [at(1, { kind: 'send', topic: T1, ok: false, ms: 50 }), at(5, { kind: 'send', topic: T2, ok: true, ms: 50 }), at(90, { kind: 'send', topic: T1, ok: true, ms: 50 })],
    ],
    [
      'The same steps over and over',
      Array.from({ length: 5 }, (_, i) => [click(i * 100, 'a'), click(i * 100 + 2, 'b'), click(i * 100 + 4, 'c')]).flat(),
      '5× editor › a → editor › b → editor › c',
      Array.from({ length: 4 }, (_, i) => [click(i * 100, 'a'), click(i * 100 + 2, 'b'), click(i * 100 + 4, 'c')]).flat(),
    ],
  ];
  it.each(cases)('%s', (heading, hits, expected, misses) => {
    const found = under(report(hits), heading).map((l) => l.replace(/ \([^(]*\)$/, ''));
    expect(found).toContain(expected);
    expect(under(report(misses), heading)).toEqual(['none']);
  });

  it('does not put two pages together', () => {
    const other = (s: number): UsageRecord => ({ ...click(s, 'x'), page: 'p2' });
    expect(under(report([click(1, 'x'), other(1.2), click(1.4, 'x'), other(1.6)]), 'Pressed again')).toEqual(['none']);
  });
});

describe('fleetherd usage', () => {
  it('says why there is nothing', () => {
    expect(renderUsage(dir, '7', NOW)).toMatch(/No usage recorded in the last 7 days[\s\S]*off by default/);
    expect(() => renderUsage(dir, '0', NOW)).toThrow(/from 1 to 90/);
    expect(() => renderUsage(dir, 'week', NOW)).toThrow(/not "week"/);
  });

  it('reads the days asked for, and skips and counts a line it cannot read', () => {
    fs.mkdirSync(dir);
    const line = (name: string, t: number): string => JSON.stringify({ t, kind: 'click', name, area: 'menu', page: 'p1', device: 'phone' });
    fs.writeFileSync(path.join(dir, `${usageDay(NOW)}.jsonl`), `${line('today', NOW)}\n{"t":1,"ki`);
    fs.writeFileSync(path.join(dir, `${usageDayBefore(NOW, 1)}.jsonl`), `${line('yesterday', NOW - 86_400_000)}\n`);
    const one = renderUsage(dir, '1', NOW);
    expect(one).toContain('menu › today');
    expect(one).not.toContain('yesterday');
    expect(one).toContain('1 unreadable line skipped');
    expect(renderUsage(dir, '2', NOW)).toContain('menu › yesterday');
  });
});
