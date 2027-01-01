/**
 * What the page records of how it is used (`platforms.<id>.usage`, off by default): one JSON line per
 * event in `<configDir>/usage/<day>.jsonl`, on this machine only. README "How the page is used".
 *
 * The page is what keeps content out: it sends names of its own, times and counts (client/services/
 * usage.ts). The schema is the second check: no field takes free text, and a batch with one is refused.
 */
import fs from 'node:fs';
import path from 'node:path';

import { z } from 'zod';

import { TOPIC_ID } from './protocol.js';

export const USAGE_KEEP_DAYS = 90;
export const MAX_USAGE_EVENTS = 200;
export const MAX_USAGE_BODY_BYTES = 64 * 1024;

const Name = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/, 'not a name');
const Millis = z.number().int().min(0).max(7 * 86_400_000);
const Count = z.number().int().min(0).max(1_000_000);

export const USAGE_KINDS = ['click', 'command', 'request', 'switch', 'send', 'search', 'pick', 'view', 'page'] as const;

export const UsageEventSchema = z
  .object({
    /** The page's clock; stored on the gateway's (see `UsageStore.add`). */
    t: z.number().int().positive(),
    kind: z.enum(USAGE_KINDS),
    name: Name.optional(),
    /** Where in the window a click was, or the script position of a page error. */
    area: Name.optional(),
    /** `view`: open, close. `page`: load, hide, show, error. */
    op: z.enum(['open', 'close', 'load', 'hide', 'show', 'error']).optional(),
    topic: z.string().regex(TOPIC_ID, 'not a topic id').optional(),
    ms: Millis.optional(),
    /** `switch`, `page` load: when there was something to read, before it was known to be current. */
    first: Millis.optional(),
    ok: z.boolean().optional(),
    /** `request`: the HTTP status, 0 when there was no answer. */
    status: z.number().int().min(0).max(599).optional(),
    /** `request`: which try this was, from 1. `search`: how many results. `pick`: which one, from 1. */
    n: Count.optional(),
  })
  .strict();

export const UsageBatchSchema = z
  .object({
    /** One opening of the page. */
    page: z.string().regex(/^[a-z0-9]{1,16}$/, 'not a page id'),
    device: z.enum(['phone', 'desktop']),
    /** The page's clock as it sends. */
    now: z.number().int().positive(),
    /** What the page has, so that a report can name what nobody used. */
    known: z.object({ version: Name, commands: z.array(Name).max(500), views: z.array(Name).max(200) }).strict().optional(),
    events: z.array(UsageEventSchema).max(MAX_USAGE_EVENTS),
  })
  .strict();

export type UsageEvent = z.infer<typeof UsageEventSchema>;
export type UsageBatch = z.infer<typeof UsageBatchSchema>;
export type UsageCatalog = NonNullable<UsageBatch['known']>;
export type UsageRecord = UsageEvent & Pick<UsageBatch, 'page' | 'device'>;

const DAY_FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;
const CATALOG_FILE = 'catalog.json';

/** The gateway's own calendar day, as the files are named. */
export function usageDay(at: number): string {
  const d = new Date(at);
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

/** The day `days` before the one `at` falls on, by the calendar: a day is not always 24 hours. */
export function usageDayBefore(at: number, days: number): string {
  const d = new Date(at);
  return usageDay(new Date(d.getFullYear(), d.getMonth(), d.getDate() - days, 12).getTime());
}

export class UsageStore {
  private writing: Promise<void> = Promise.resolve();
  private sweptOn = '';
  private failing = false;

  constructor(
    private readonly dir: string,
    private readonly now: () => number = Date.now
  ) {}

  /** Queue a batch for the disk. Never throws: a record that cannot be kept costs nobody anything. */
  add(batch: UsageBatch): void {
    const now = this.now();
    // A device's clock can be hours off, and two devices' events are read in one order.
    const skew = now - batch.now;
    const lines = batch.events.map((e) => {
      const record: UsageRecord = { ...e, t: e.t + skew, page: batch.page, device: batch.device };
      return `${JSON.stringify(record)}\n`;
    });
    this.writing = this.writing
      .then(() => this.write(usageDay(now), lines.join(''), batch.known))
      .then(
        () => {
          this.failing = false;
        },
        (e: unknown) => {
          // Once until it works again: a full disk would otherwise fill the log as well.
          if (!this.failing) console.warn(`[webui] could not keep usage records: ${e instanceof Error ? e.message : String(e)}`);
          this.failing = true;
        }
      );
  }

  /** Resolves once everything added so far is on disk, or given up on. */
  settled(): Promise<void> {
    return this.writing;
  }

  private async write(day: string, lines: string, known: UsageCatalog | undefined): Promise<void> {
    await fs.promises.mkdir(this.dir, { recursive: true, mode: 0o700 });
    if (this.sweptOn !== day) {
      await this.sweep();
      this.sweptOn = day;
    }
    if (lines) await fs.promises.appendFile(path.join(this.dir, `${day}.jsonl`), lines, { mode: 0o600 });
    if (known) await this.learn(known);
  }

  private async sweep(): Promise<void> {
    const oldest = usageDayBefore(this.now(), USAGE_KEEP_DAYS);
    for (const name of await fs.promises.readdir(this.dir)) {
      if (DAY_FILE.test(name) && name.slice(0, 10) < oldest) await fs.promises.rm(path.join(this.dir, name), { force: true });
    }
  }

  /** One page knows of fewer than another (a phone, a feature not loaded yet), so a version's lists add up. */
  private async learn(known: UsageCatalog): Promise<void> {
    const had = readUsageCatalog(this.dir);
    const base = had?.version === known.version ? had : undefined;
    const join = (a: readonly string[] = [], b: readonly string[]): string[] => [...new Set([...a, ...b])].sort();
    const next: UsageCatalog = {
      version: known.version,
      commands: join(base?.commands, known.commands),
      views: join(base?.views, known.views),
    };
    if (had && JSON.stringify(had) === JSON.stringify(next)) return;
    const file = path.join(this.dir, CATALOG_FILE);
    await fs.promises.writeFile(`${file}.part`, JSON.stringify(next), { mode: 0o600 });
    await fs.promises.rename(`${file}.part`, file);
  }
}

export function readUsageCatalog(dir: string): UsageCatalog | undefined {
  try {
    const parsed = UsageBatchSchema.shape.known.safeParse(JSON.parse(fs.readFileSync(path.join(dir, CATALOG_FILE), 'utf8')));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

const RecordSchema = UsageEventSchema.extend({
  page: UsageBatchSchema.shape.page,
  device: UsageBatchSchema.shape.device,
}).strict();

/** The last `days` days, today included, oldest first; `bad` counts the lines that could not be read. */
export function readUsage(dir: string, days: number, now: number): { records: UsageRecord[]; bad: number; files: number } {
  const from = usageDayBefore(now, days - 1);
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((n) => DAY_FILE.test(n) && n.slice(0, 10) >= from);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  const records: UsageRecord[] = [];
  let bad = 0;
  for (const name of names.sort()) {
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n')) {
      if (!line) continue;
      const record = parseLine(line);
      if (record) records.push(record);
      else bad += 1;
    }
  }
  records.sort((a, b) => a.t - b.t);
  return { records, bad, files: names.length };
}

function parseLine(line: string): UsageRecord | undefined {
  try {
    const parsed = RecordSchema.safeParse(JSON.parse(line));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}
