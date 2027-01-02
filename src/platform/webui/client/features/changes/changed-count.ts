import { Emitter, type Event } from '../../base/event.js';
import { type Disposable, DisposableStore } from '../../base/lifecycle.js';
import type { ApiClient } from '../../services/api.js';

/** A topic passed through on the way to another is not asked about. */
export const COUNT_DELAY_MS = 1200;

export interface ChangedCountDeps {
  readonly api: Pick<ApiClient, 'get'>;
  readonly activeTopic: () => { readonly id: string; readonly running: boolean } | undefined;
  readonly visible: () => boolean;
}

/**
 * How many files the topic's most recent changed turn modified, for the number on its Changes button.
 * Read for the topic in front when it comes there and when its turn ends, never on a timer.
 */
export class ChangedCounts implements Disposable {
  private readonly _onDidChange = new Emitter<void>();
  readonly onDidChange: Event<void> = this._onDidChange.event;
  private readonly _subs = new DisposableStore();
  private readonly _counts = new Map<string, number>();
  private _timer: ReturnType<typeof setTimeout> | null = null;
  private _last = '';

  constructor(private readonly deps: ChangedCountDeps) {
    this._subs.add(this._onDidChange);
  }

  get(topicId: string): number | null {
    return this._counts.get(topicId) ?? null;
  }

  /** Apply a count observed directly on a turn's reply (`msg.turnChanges`). */
  record(topicId: string, files: number): void {
    if (!topicId || !Number.isFinite(files)) return;
    const count = Math.max(0, Math.floor(files));
    if (this._counts.get(topicId) === count) return;
    this._counts.set(topicId, count);
    this._onDidChange.fire();
  }

  /** The topic in front, or whether its turn runs, may have changed. */
  sync(): void {
    const topic = this.deps.activeTopic();
    const key = topic && !topic.running ? topic.id : '';
    if (key === this._last) return;
    if (!this.deps.visible()) return;
    this._last = key;
    if (this._timer) clearTimeout(this._timer);
    this._timer = key ? setTimeout(() => void this._read(key), COUNT_DELAY_MS) : null;
  }

  private async _read(topicId: string): Promise<void> {
    this._timer = null;
    let count = 0;
    try {
      const res = await this.deps.api.get(`/api/turn-changes/turns?t=${encodeURIComponent(topicId)}&own=1`);
      if (!res.ok) return;
      const body = (await res.json()) as {
        ok?: boolean;
        turns?: readonly { files?: unknown; topicId?: unknown }[];
      };
      if (body.ok && Array.isArray(body.turns)) {
        const latest = body.turns.find(
          (t) => (t?.topicId === undefined || t.topicId === topicId) && typeof t?.files === 'number' && t.files > 0,
        );
        if (latest && typeof latest.files === 'number') count = latest.files;
      }
    } catch {
      return; // The number is a convenience; opening Changes says what is wrong.
    }
    if (this._counts.get(topicId) === count) return;
    this._counts.set(topicId, count);
    this._onDidChange.fire();
  }

  dispose(): void {
    if (this._timer) clearTimeout(this._timer);
    this._subs.dispose();
  }
}
