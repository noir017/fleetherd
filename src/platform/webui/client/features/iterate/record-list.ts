import type { IterateRecord } from '../../../../../core/iterate.js';
import type { Disposable } from '../../base/lifecycle.js';
import type { IterateStore } from './store.js';
import { type Opened, Wholes } from './wholes.js';

const shape = (r: IterateRecord): string => JSON.stringify(r);

/**
 * The records of one iteration as far as the person has read them: the pages turned to, newest first, and
 * those they opened, whole. The iteration goes on meanwhile, and neither is lost to that. With `q`, only
 * those that mention it.
 */
export class RecordList implements Disposable {
  private _all: readonly IterateRecord[] | null = null;
  private _more = false;
  private _turning = false;
  private _error: string | undefined;
  /** A reading of the newest that has not begun yet will do for whoever asks by then. */
  private _due = false;
  private _queue: Promise<void> = Promise.resolve();
  private _disposed = false;
  private readonly _open: Wholes<IterateRecord>;

  constructor(
    private readonly _store: IterateStore,
    private readonly _id: string,
    private readonly _changed: () => void,
    readonly q?: string,
  ) {
    this._open = new Wholes(async (key) => {
      const result = await _store.record(_id, key);
      return result.ok ? { ok: true, whole: result.record } : result;
    }, _changed);
  }

  /** Null until the first answer. */
  get all(): readonly IterateRecord[] | null {
    return this._all;
  }

  /** Why the last reading failed. What was read before stays. */
  get error(): string | undefined {
    return this._error;
  }

  get more(): boolean {
    return this._more;
  }

  /** Older ones are on their way. */
  get turning(): boolean {
    return this._turning;
  }

  opened(key: string): Opened<IterateRecord> | undefined {
    return this._open.opened(key);
  }

  refresh(): void {
    if (this._due) return;
    this._due = true;
    this._next(() => this._readNewest());
  }

  /** Reads the newest, and says when that is done. */
  first(): Promise<void> {
    this.refresh();
    return this._queue;
  }

  older(): void {
    if (this._turning) return;
    this._turning = true;
    this._changed();
    this._next(() => this._readOlder());
  }

  /** Turns as far back as the record is, and opens it. False once there are no more. */
  reach(key: string): Promise<boolean> {
    return new Promise((done) => {
      this._next(async () => {
        if (this._all === null) await this._readNewest();
        const held = (): IterateRecord | undefined => this._all?.find((r) => r.key === key);
        for (let read = -1; !held() && this._more && read !== this._all?.length; ) {
          read = this._all?.length ?? 0;
          await this._readOlder();
        }
        const rec = held();
        if (rec) this._open.open(key, shape(rec));
        done(rec !== undefined);
      });
    });
  }

  toggle(rec: IterateRecord): void {
    this._open.toggle(rec.key, shape(rec));
  }

  retry(rec: IterateRecord): void {
    this._open.retry(rec.key, shape(rec));
  }

  dispose(): void {
    this._disposed = true;
    this._open.dispose();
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
      const page = await this._store.records(this._id, read.at(-1)?.key, this.q);
      if (this._disposed) return;
      this._error = page.ok ? undefined : page.error;
      if (!page.ok) return;
      read.push(...page.records);
      more = page.more;
    } while (more && was.size > 0 && !read.some((r) => was.has(shape(r))));
    const below = without(held, read);
    this._all = [...read, ...below];
    if (!below.length) this._more = more;
    for (const r of this._all) this._open.follow(r.key, shape(r));
  }

  private async _readOlder(): Promise<void> {
    const held = this._all ?? [];
    const page = await this._store.records(this._id, held.at(-1)?.key, this.q);
    this._turning = false;
    if (this._disposed) return;
    this._error = page.ok ? undefined : page.error;
    if (!page.ok) return;
    this._all = [...held, ...without(page.records, held)];
    this._more = page.more;
  }
}

function without(records: readonly IterateRecord[], these: readonly IterateRecord[]): IterateRecord[] {
  const keys = new Set(these.map((r) => r.key));
  return records.filter((r) => !keys.has(r.key));
}
