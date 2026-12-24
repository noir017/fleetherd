import type { IterateRecord } from '../../../../../core/iterate.js';
import type { Disposable } from '../../base/lifecycle.js';
import type { IterateStore } from './store.js';

/** A record that is open: all of it once that was fetched, or why it was not. */
export interface OpenRecord {
  readonly whole?: IterateRecord;
  readonly error?: string;
}

const shape = (r: IterateRecord): string => JSON.stringify(r);

/**
 * The records of one iteration as far as the person has read them: the pages turned to, newest first, and
 * those they opened, whole. The iteration goes on meanwhile, and neither is lost to that.
 */
export class RecordList implements Disposable {
  private _all: readonly IterateRecord[] | null = null;
  private _more = false;
  private _turning = false;
  /** A reading of the newest that has not begun yet will do for whoever asks by then. */
  private _due = false;
  private _queue: Promise<void> = Promise.resolve();
  private _disposed = false;
  /** By key, with the short form it was fetched for. */
  private readonly _open = new Map<string, OpenRecord & { readonly of: string }>();

  constructor(
    private readonly _store: IterateStore,
    private readonly _id: string,
    private readonly _changed: () => void,
    private readonly _failed: (error: string) => void,
  ) {}

  /** Null until the first answer. */
  get all(): readonly IterateRecord[] | null {
    return this._all;
  }

  get more(): boolean {
    return this._more;
  }

  /** Older ones are on their way. */
  get turning(): boolean {
    return this._turning;
  }

  opened(key: string): OpenRecord | undefined {
    return this._open.get(key);
  }

  refresh(): void {
    if (this._due) return;
    this._due = true;
    this._next(() => this._readNewest());
  }

  older(): void {
    if (this._turning) return;
    this._turning = true;
    this._changed();
    this._next(() => this._readOlder());
  }

  toggle(rec: IterateRecord): void {
    if (!this._open.delete(rec.key)) this._fetch(rec);
    this._changed();
  }

  retry(rec: IterateRecord): void {
    this._fetch(rec);
    this._changed();
  }

  dispose(): void {
    this._disposed = true;
  }

  /** One after another: a page is asked for by the last record of those before it. */
  private _next(read: () => Promise<void>): void {
    this._queue = this._queue.then(async () => {
      if (this._disposed) return;
      await read();
      if (!this._disposed) this._changed();
    });
  }

  /**
   * A record that is written again goes to the top of the log. So one that is still as it was has not
   * moved, and from there down everything is held already, but for what went up.
   */
  private async _readNewest(): Promise<void> {
    this._due = false;
    const held = this._all ?? [];
    const was = new Set(held.map(shape));
    const read: IterateRecord[] = [];
    let more: boolean;
    do {
      const page = await this._store.records(this._id, read.at(-1)?.key);
      if (this._disposed) return;
      if (!page.ok) return this._failed(page.error);
      read.push(...page.records);
      more = page.more;
    } while (more && was.size > 0 && !read.some((r) => was.has(shape(r))));
    const below = without(held, read);
    this._all = [...read, ...below];
    if (!below.length) this._more = more;
    for (const r of this._all) {
      const open = this._open.get(r.key);
      if (open && (open.error || open.of !== shape(r))) this._fetch(r);
    }
  }

  private async _readOlder(): Promise<void> {
    const held = this._all ?? [];
    const page = await this._store.records(this._id, held.at(-1)?.key);
    this._turning = false;
    if (this._disposed) return;
    if (!page.ok) return this._failed(page.error);
    this._all = [...held, ...without(page.records, held)];
    this._more = page.more;
  }

  /** What was read of it before stays until this is there. */
  private _fetch(rec: IterateRecord): void {
    const { key } = rec;
    const { whole } = this._open.get(key) ?? {};
    const asked = { of: shape(rec), ...(whole ? { whole } : {}) };
    this._open.set(key, asked);
    void this._store.record(this._id, key).then((result) => {
      // Closed since, or asked for again.
      if (this._disposed || this._open.get(key) !== asked) return;
      this._open.set(key, { ...asked, ...(result.ok ? { whole: result.record } : { error: result.error }) });
      this._changed();
    });
  }
}

function without(records: readonly IterateRecord[], these: readonly IterateRecord[]): IterateRecord[] {
  const keys = new Set(these.map((r) => r.key));
  return records.filter((r) => !keys.has(r.key));
}
