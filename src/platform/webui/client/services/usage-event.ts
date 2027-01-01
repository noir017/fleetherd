import type { UsageEvent } from '../../usage.js';

/** What a feature says happened; the recorder (usage.ts) adds the clock and the topic in front. */
export type UsageNote = Omit<UsageEvent, 't'>;

/**
 * A DOM event rather than a module-level listener: the extras chunk carries its own copy of this
 * module, so a listener set from the page script would never hear the features in it.
 */
export const USAGE_EVENT = 'fh:usage';

/** Names and numbers only: never what was typed, searched, opened or read. Free while nobody records. */
export function noteUsage(note: UsageNote): void {
  if (typeof document === 'undefined') return;
  document.dispatchEvent(new CustomEvent<UsageNote>(USAGE_EVENT, { detail: note }));
}

/** How long a search typed letter by letter is left alone before it counts as one. */
const TYPED_MS = 1000;

/** A list that filters as you type: one search per pause, with what it left on show. */
export class TypedSearch {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private query = '';

  constructor(
    private readonly name: string,
    private readonly results: () => number,
  ) {}

  typed(query: string): void {
    const q = query.trim();
    if (q === this.query) return;
    this.query = q;
    clearTimeout(this.timer);
    this.timer = q ? setTimeout(() => this.settle(), TYPED_MS) : undefined;
  }

  /** One of the results was opened, counted from 1. Nothing when no search is on. */
  picked(position: number): void {
    if (!this.query) return;
    if (this.timer !== undefined) this.settle();
    noteUsage({ kind: 'pick', name: this.name, n: Math.max(0, position) });
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private settle(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    noteUsage({ kind: 'search', name: this.name, n: this.results() });
  }
}
