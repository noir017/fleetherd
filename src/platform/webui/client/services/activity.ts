import { addDisposableListener } from '../base/dom.js';
import { type Disposable, DisposableStore } from '../base/lifecycle.js';
import { post } from './api.js';

export type HumanActivityKind = 'pointer' | 'keyboard' | 'touch' | 'scroll' | 'topic';

export interface ActivityServiceDeps {
  readonly postActivity?: (kind: HumanActivityKind) => Promise<{ readonly ok: boolean }>;
  readonly throttleMs?: number;
  readonly now?: () => number;
}

export interface ActivityService extends Disposable {
  report(kind: HumanActivityKind): void;
  attachWindowEvents(doc?: EventTarget, win?: EventTarget): Disposable;
}

const DEFAULT_ACTIVITY_THROTTLE_MS = 15_000;

function defaultPostActivity(kind: HumanActivityKind): Promise<{ readonly ok: boolean }> {
  return post('api/activity', { kind }, 0);
}

/**
 * Throttled real-human interaction reporter for the WebUI.
 * Only reports explicit user input (pointer, keyboard, touch, scroll, topic actions) without
 * collecting keystroke content. Deliberately ignores `visibilitychange`, timers, and SSE pings.
 */
class ActivityServiceImpl implements ActivityService {
  private readonly _post: (kind: HumanActivityKind) => Promise<{ readonly ok: boolean }>;
  private readonly _throttleMs: number;
  private readonly _now: () => number;
  private readonly _disposables = new DisposableStore();
  private _lastSentAt = -Infinity;

  constructor(deps: ActivityServiceDeps = {}) {
    this._post = deps.postActivity ?? defaultPostActivity;
    this._throttleMs = deps.throttleMs ?? DEFAULT_ACTIVITY_THROTTLE_MS;
    this._now = deps.now ?? (() => Date.now());
  }

  report(kind: HumanActivityKind): void {
    const now = this._now();
    if (now - this._lastSentAt < this._throttleMs) return;
    this._lastSentAt = now;
    void this._post(kind).catch(() => {});
  }

  attachWindowEvents(doc?: EventTarget, win?: EventTarget): Disposable {
    const targetDoc = doc ?? (typeof document !== 'undefined' ? document : undefined);
    const targetWin = win ?? (typeof window !== 'undefined' ? window : undefined);
    const store = new DisposableStore();
    if (targetDoc) {
      store.add(addDisposableListener(targetDoc, 'pointerdown', () => this.report('pointer'), { passive: true }));
      store.add(addDisposableListener(targetDoc, 'keydown', () => this.report('keyboard'), { passive: true }));
      store.add(addDisposableListener(targetDoc, 'touchstart', () => this.report('touch'), { passive: true }));
      store.add(addDisposableListener(targetDoc, 'scroll', () => this.report('scroll'), { passive: true, capture: true }));
    }
    if (targetWin) {
      store.add(addDisposableListener(targetWin, 'wheel', () => this.report('scroll'), { passive: true }));
    }
    this._disposables.add(store);
    return store;
  }

  dispose(): void {
    this._disposables.dispose();
  }
}

export function createActivityService(deps?: ActivityServiceDeps): ActivityService {
  return new ActivityServiceImpl(deps);
}
