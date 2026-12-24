import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScheduleTask } from '../core/schedule.js';
import { ScheduleArchive } from './schedule-archive.js';
import { ScheduleStore } from './schedule-store.js';
import { Scheduler, type ScheduleExecutor } from './scheduler.js';

const NOW = Date.UTC(2026, 10, 1);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let dir: string;
let file: string;
let runs: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-sched-archive-'));
  file = path.join(dir, 'schedules.json');
  runs = path.join(dir, 'runs');
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function task(id: string, over: Partial<ScheduleTask> = {}): ScheduleTask {
  return {
    id,
    name: `task ${id}`,
    when: { at: NOW, tz: 'UTC' },
    run: { kind: 'bash', command: 'make', timeoutMs: 1000 },
    target: { platform: 'web', channel: 'main' },
    state: 'done',
    createdAt: NOW,
    createdBy: { conversation: 'c', platform: 'web' },
    runs: 1,
    ...over,
  };
}

function writeLog(id: string, text = 'output\n'): string {
  const at = path.join(runs, id, '2026-11-01T00-00-00.log');
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.writeFileSync(at, text);
  return at;
}

/** A gateway process at `now`: what it reads from disk, tidied once by its start, then stopped. */
function gateway(now: number, during?: (s: Scheduler, store: ScheduleStore) => void) {
  const store = new ScheduleStore(file);
  const archive = new ScheduleArchive(runs);
  const ran: string[] = [];
  const exec: ScheduleExecutor = {
    run: async (t) => {
      ran.push(t.id);
      return { status: 'ok' };
    },
  };
  const scheduler = new Scheduler(store, { now: () => now, schedule: () => () => {} }, exec, archive);
  during?.(scheduler, store);
  scheduler.start();
  scheduler.stop();
  return { store, archive, scheduler, ran };
}

const seed = (...tasks: ScheduleTask[]): void => {
  const store = new ScheduleStore(file);
  for (const t of tasks) store.put(t);
};

describe('archiving ended tasks', () => {
  it('moves a task out of the list a day after it ended, with its logs, and reads it back after a restart', () => {
    seed(task('aaaaaa'), task('bbbbbb', { state: 'active', when: { cron: '0 8 * * *', tz: 'UTC' }, lastPlannedAt: NOW + DAY }));
    const log = writeLog('aaaaaa');

    expect(gateway(NOW + DAY - 1).archive.count).toBe(0);
    const { store, archive } = gateway(NOW + DAY);

    expect(store.list().map((t) => t.id)).toEqual(['bbbbbb']);
    expect(new ScheduleStore(file).has('aaaaaa')).toBe(false);
    expect(archive.get('aaaaaa')).toEqual(task('aaaaaa'));
    expect(new ScheduleArchive(runs).get('aaaaaa')).toEqual(task('aaaaaa'));
    expect(fs.existsSync(log)).toBe(true);
    expect(fs.statSync(path.join(runs, 'aaaaaa', 'task.json')).mode & 0o777).toBe(0o600);
  });

  it('leaves a paused task alone, and ends one whose window closed while it was paused', () => {
    const fixed = { state: 'paused' as const, conversation: 'c', expiresAt: NOW + DAY };
    seed(task('aaaaaa', { state: 'paused' }), task('bbbbbb', fixed));

    expect(gateway(NOW + DAY - 1).store.get('bbbbbb')!.state).toBe('paused');
    expect(gateway(NOW + DAY).store.get('bbbbbb')!.state).toBe('expired');
    const { store, archive } = gateway(NOW + 2 * DAY);

    expect(store.list().map((t) => t.id)).toEqual(['aaaaaa']);
    expect(archive.has('bbbbbb')).toBe(true);
  });

  it('does not archive a task whose run is still going', () => {
    seed(task('aaaaaa'));
    const { store, archive } = gateway(NOW + 9 * DAY, (s, st) => {
      s.adopt(st.get('aaaaaa')!, { startedAt: NOW, manual: true }, () => new Promise(() => {}));
    });
    expect(store.has('aaaaaa')).toBe(true);
    expect(archive.count).toBe(0);
  });

  it('will not run or resume an archived task, and says it is archived rather than unknown', () => {
    seed(task('aaaaaa'));
    const { scheduler, ran } = gateway(NOW + DAY);
    expect(scheduler.runNow('aaaaaa')).toMatch(/archived.*add a new task/);
    expect(scheduler.setPaused('aaaaaa', false)).toMatch(/archived/);
    expect(scheduler.runNow('ffffff')).toBe('no scheduled task #ffffff');
    expect(ran).toEqual([]);
  });

  it('keeps the task in the list when the archive cannot be written', () => {
    seed(task('aaaaaa'));
    fs.writeFileSync(runs, 'a file where the directory goes');
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { store } = gateway(NOW + DAY);
    expect(store.has('aaaaaa')).toBe(true);
    expect(warned).toHaveBeenCalledWith(expect.stringContaining('could not archive'), expect.any(String));
  });

  it('finishes a move a crash cut in two', () => {
    seed(task('aaaaaa'));
    new ScheduleArchive(runs).put(task('aaaaaa'));
    const { store, archive } = gateway(NOW + DAY);
    expect(store.has('aaaaaa')).toBe(false);
    expect(archive.count).toBe(1);
  });
});

describe('trimming the archive', () => {
  it('deletes a task and its logs once its time is up', () => {
    seed(task('aaaaaa'));
    writeLog('aaaaaa');
    gateway(NOW + DAY);
    expect(gateway(NOW + 180 * DAY - 1).archive.count).toBe(1);
    expect(gateway(NOW + 180 * DAY).archive.count).toBe(0);
    expect(fs.existsSync(path.join(runs, 'aaaaaa'))).toBe(false);
  });

  it('counts the logs in the size, and gives up the oldest', () => {
    const archive = new ScheduleArchive(runs);
    for (const [i, id] of ['aaaaaa', 'bbbbbb', 'cccccc'].entries()) {
      writeLog(id, 'x'.repeat(10_000));
      archive.put(task(id, { createdAt: NOW + i }));
    }
    expect(archive.prune(NOW + DAY, { keepMs: 9 * DAY, maxBytes: 25_000 })).toBe(1);
    expect(archive.page(0, 10).map((t) => t.id)).toEqual(['cccccc', 'bbbbbb']);
    expect(archive.page(1, 10).map((t) => t.id)).toEqual(['bbbbbb']);
  });
});

describe('logs of deleted tasks', () => {
  it('go once the task is in neither place; a task in the list keeps its own', () => {
    seed(task('aaaaaa', { state: 'paused' }));
    const kept = writeLog('aaaaaa');
    writeLog('bbbbbb');
    gateway(NOW);
    expect(fs.existsSync(kept)).toBe(true);
    expect(fs.existsSync(path.join(runs, 'bbbbbb'))).toBe(false);
  });

  it('stay when the task file did not load whole: the task may only be unreadable', () => {
    const log = writeLog('bbbbbb');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const text of ['{ not json', JSON.stringify({ tasks: [{ id: 'bbbbbb' }] }), undefined]) {
      if (text === undefined) fs.rmSync(file);
      else fs.writeFileSync(file, text);
      gateway(NOW);
      expect(fs.existsSync(log)).toBe(true);
    }
  });

  it('stay over any number of starts while the unreadable task file is beside the new one, and go once it is not', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const daily = { state: 'active' as const, when: { cron: '0 8 * * *', tz: 'UTC' }, lastPlannedAt: NOW, runs: 4 };
    const lost = task('bbbbbb', daily);
    const cut = JSON.stringify({ version: 1, tasks: [task('aaaaaa', daily), { ...lost, run: { ...lost.run, retries: 2 } }] });
    fs.writeFileSync(file, cut);
    const log = writeLog('bbbbbb');

    // The task that could be read runs when it is due; the lost one keeps its logs, start after start.
    expect(gateway(NOW).ran).toEqual([]);
    expect(gateway(NOW + 8 * HOUR).ran).toEqual(['aaaaaa']);
    for (const later of [9, 10, 11]) gateway(NOW + later * HOUR, (_s, st) => st.put(task('cccccc', { state: 'paused' })));
    expect(fs.existsSync(log)).toBe(true);
    const copies = fs.readdirSync(dir).filter((n) => n.includes('.damaged-'));
    expect(copies).toHaveLength(1);

    // Repaired and put back, the task has its number, its count and its logs.
    const copy = path.join(dir, copies[0]!);
    fs.copyFileSync(copy, `${copy}.again`);
    fs.writeFileSync(copy, JSON.stringify({ version: 1, tasks: [lost] }));
    fs.renameSync(copy, file);
    expect(gateway(NOW + 1).store.get('bbbbbb')).toEqual(lost);
    expect(fs.existsSync(log)).toBe(true);

    // Given up instead: with the last copy gone, a deleted task's logs go as they always did.
    seed(task('dddddd'));
    new ScheduleStore(file).remove('bbbbbb');
    gateway(NOW + 2);
    expect(fs.existsSync(log)).toBe(true);
    fs.rmSync(`${copy}.again`);
    gateway(NOW + 3);
    expect(fs.existsSync(log)).toBe(false);
  });

  it('never include what is not a task directory of ours', () => {
    seed(task('aaaaaa', { state: 'paused' }));
    const notes = path.join(runs, 'notes');
    const mixed = path.join(runs, 'cccccc');
    for (const d of [notes, mixed]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(notes, 'a.log'), '');
    fs.writeFileSync(path.join(mixed, 'keep.txt'), '');
    gateway(NOW);
    expect(fs.existsSync(notes)).toBe(true);
    expect(fs.existsSync(mixed)).toBe(true);
  });
});
