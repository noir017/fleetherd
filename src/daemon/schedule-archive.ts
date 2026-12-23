import fs from 'node:fs';
import path from 'node:path';
import { archiveOverflow, endedAt, type ArchivedSize } from '../core/schedule-archive.js';
import type { ScheduleTask } from '../core/schedule.js';
import { readTask } from './schedule-store.js';

const FILE = 'task.json';
/** The ids the gateway makes (ScheduleService.newId). Any other directory here is not ours to delete. */
const OWN_ID_RE = /^[0-9a-f]{6}$/;

/** What is known of an archived task without reading its file. */
export interface ArchivedTask extends ArchivedSize {
  name: string;
  kind: ScheduleTask['run']['kind'];
  priority?: number;
}

/**
 * Ended tasks, out of schedules.json: each is `task.json` in the directory of its run logs
 * (`<configDir>/schedule-runs/<id>/`), so a task and its logs are kept, and deleted, as one.
 * Read-only by design: nothing here is ever run.
 */
export class ScheduleArchive {
  private index: Map<string, ArchivedTask> | undefined;

  constructor(private readonly dir: string) {}

  get count(): number {
    return this.entries().size;
  }

  has(id: string): boolean {
    return this.entries().has(id);
  }

  get(id: string): ScheduleTask | undefined {
    return this.has(id) ? this.read(id) : undefined;
  }

  /** Its name, kind and priority, without a read. */
  brief(id: string): ArchivedTask | undefined {
    return this.entries().get(id);
  }

  /** `limit` tasks from `offset`, the last to end first. */
  page(offset: number, limit: number): ScheduleTask[] {
    return [...this.entries().values()]
      .sort((a, b) => b.endedAt - a.endedAt)
      .slice(offset, offset + limit)
      .flatMap((e) => this.read(e.id) ?? []);
  }

  /** Written whole or not at all; throws when the disk refuses, and the task is then still the store's. */
  put(task: ScheduleTask): void {
    const dir = path.join(this.dir, task.id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, FILE);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(task) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
    this.entries().set(task.id, this.entryOf(task));
  }

  /** Delete an archived task with its logs. */
  remove(id: string): boolean {
    if (!this.has(id)) return false;
    fs.rmSync(path.join(this.dir, id), { recursive: true, force: true });
    this.entries().delete(id);
    return true;
  }

  /** Delete what is past its time or over the size limit. Returns how many went. */
  prune(now: number, limits?: Parameters<typeof archiveOverflow>[2]): number {
    const ids = archiveOverflow([...this.entries().values()], now, limits);
    for (const id of ids) this.remove(id);
    return ids.length;
  }

  /** Delete the run logs of tasks that are gone: neither archived nor `known`. Returns how many. */
  sweepLogs(known: (id: string) => boolean): number {
    let n = 0;
    for (const id of this.dirs()) {
      if (!OWN_ID_RE.test(id) || this.has(id) || known(id)) continue;
      const dir = path.join(this.dir, id);
      if (fs.readdirSync(dir).some((f) => !f.endsWith('.log'))) continue;
      fs.rmSync(dir, { recursive: true, force: true });
      n++;
    }
    return n;
  }

  private entries(): Map<string, ArchivedTask> {
    if (this.index) return this.index;
    const index = new Map<string, ArchivedTask>();
    for (const id of this.dirs()) {
      const task = this.read(id);
      if (task) index.set(id, this.entryOf(task));
    }
    this.index = index;
    return index;
  }

  private dirs(): string[] {
    try {
      return fs
        .readdirSync(this.dir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') warn(`cannot read ${this.dir}`, e);
      return [];
    }
  }

  private read(id: string): ScheduleTask | undefined {
    const file = path.join(this.dir, id, FILE);
    try {
      const got = readTask(JSON.parse(fs.readFileSync(file, 'utf8')));
      if (got.ok && got.task.id === id) return got.task;
      warn(`cannot use ${file}`, got.ok ? `it holds #${got.task.id}` : got.error);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') warn(`cannot read ${file}`, e);
    }
    return undefined;
  }

  private entryOf(task: ScheduleTask): ArchivedTask {
    const dir = path.join(this.dir, task.id);
    let bytes = 0;
    for (const f of fs.readdirSync(dir)) bytes += fs.lstatSync(path.join(dir, f)).size;
    return {
      id: task.id,
      name: task.name,
      kind: task.run.kind,
      ...(task.priority ? { priority: task.priority } : {}),
      endedAt: endedAt(task) ?? task.createdAt,
      bytes,
    };
  }
}

function warn(what: string, e: unknown): void {
  console.warn(`[schedule] archive: ${what}: ${e instanceof Error ? e.message : e}`);
}
