import type { Disposable } from '../../base/lifecycle.js';
import type { Done } from './types.js';

/** One that is open: all of it once that was fetched, or why it was not. */
export interface Opened<T> {
  readonly whole?: T;
  readonly error?: string;
}

/**
 * What the person opened of a list whose rows are short. Each is fetched whole when it is opened, and
 * again when its short form has changed; what was there stays until the answer.
 */
export class Wholes<T> implements Disposable {
  /** By key, with the short form it was fetched for. */
  private readonly _open = new Map<string, Opened<T> & { readonly of: string }>();
  private _disposed = false;

  constructor(
    private readonly _ask: (key: string) => Promise<Done<{ readonly whole: T }>>,
    private readonly _changed: () => void,
  ) {}

  opened(key: string): Opened<T> | undefined {
    return this._open.get(key);
  }

  open(key: string, of: string): void {
    if (!this._open.has(key)) this._fetch(key, of);
  }

  toggle(key: string, of: string): void {
    if (!this._open.delete(key)) this._fetch(key, of);
    this._changed();
  }

  retry(key: string, of: string): void {
    this._fetch(key, of);
    this._changed();
  }

  /** The list was read again, and says `of` of this one. */
  follow(key: string, of: string): void {
    const open = this._open.get(key);
    if (open && (open.error || open.of !== of)) this._fetch(key, of);
  }

  dispose(): void {
    this._disposed = true;
  }

  private _fetch(key: string, of: string): void {
    const { whole } = this._open.get(key) ?? {};
    const asked = { of, ...(whole ? { whole } : {}) };
    this._open.set(key, asked);
    void this._ask(key).then((result) => {
      // Closed since, or asked for again.
      if (this._disposed || this._open.get(key) !== asked) return;
      this._open.set(key, { ...asked, ...(result.ok ? { whole: result.whole } : { error: result.error }) });
      this._changed();
    });
  }
}
