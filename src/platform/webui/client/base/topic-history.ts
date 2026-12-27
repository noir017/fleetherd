import { addDisposableListener } from './dom.js';
import { type Disposable } from './lifecycle.js';

const NAV_KEY = 'fhNav';
const DRAWER_KEY = 'wbDrawer';
const OVERLAY_KEY = 'fhOver';

let nextSlotSeq = 0;

interface NavEntry {
  readonly slot: string;
  readonly topic: string;
  readonly history?: string;
}

interface PendingPush {
  readonly from: string;
  readonly nav: NavEntry;
}

export interface TopicHistoryDeps {
  readonly win: Window;
  readonly urlFor: (topicId: string) => string;
  readonly getCurrentTopic: () => string;
  readonly hasTopic: (topicId: string) => boolean;
  readonly switchToTopic: (topicId: string) => void;
  readonly focusMainTopic: () => void;
  readonly openHistory: (topicId: string) => void;
  readonly closeHistory: (topicId: string) => void;
}

function readState(win: Window): Record<string, unknown> {
  const { state } = win.history;
  return state && typeof state === 'object' ? (state as Record<string, unknown>) : {};
}

function readNav(state: Record<string, unknown>): NavEntry | null {
  const raw = state[NAV_KEY];
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.slot !== 'string' || typeof obj.topic !== 'string') return null;
  return {
    slot: obj.slot,
    topic: obj.topic,
    ...(typeof obj.history === 'string' ? { history: obj.history } : {}),
  };
}

function stripOverlays(state: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(state)) {
    if (k !== DRAWER_KEY && k !== OVERLAY_KEY) out[k] = v;
  }
  return out;
}

function makeSlot(win: Window): string {
  const origin = win.performance?.timeOrigin ?? 0;
  return `${origin}:${++nextSlotSeq}`;
}

/**
 * Coordinates topic navigation entries in `window.history` with overlays (`wbDrawer`, `fhOver`).
 * Only transcript-link jumps allocate a new slot (`pushState`); list switches and new topics
 * update the current slot in place while preserving overlay state so overlays pop cleanly.
 */
export class TopicHistory implements Disposable {
  private readonly _sub: Disposable;
  private _slot: string;
  private _activeHistory: string | null = null;
  private _pendingPush: PendingPush | null = null;

  constructor(private readonly _deps: TopicHistoryDeps) {
    const { win } = _deps;
    const cur = readState(win);
    const existing = readNav(cur);
    if (existing) {
      this._slot = existing.slot;
      this._activeHistory = existing.history ?? null;
    } else {
      this._slot = makeSlot(win);
      const topic = _deps.getCurrentTopic();
      const nav: NavEntry = { slot: this._slot, topic };
      const url = topic ? _deps.urlFor(topic) : undefined;
      if (url !== undefined) win.history.replaceState({ ...cur, [NAV_KEY]: nav }, '', url);
      else win.history.replaceState({ ...cur, [NAV_KEY]: nav }, '');
    }
    this._sub = addDisposableListener(win, 'popstate', () => this._onPopState());
  }

  replace(topic: string): void {
    this._pendingPush = null;
    this._activeHistory = null;
    const { win } = this._deps;
    const cur = readState(win);
    const nav: NavEntry = { slot: this._slot, topic };
    win.history.replaceState({ ...cur, [NAV_KEY]: nav }, '', this._deps.urlFor(topic));
  }

  pushTopic(topic: string, fromTopic: string): void {
    const slot = makeSlot(this._deps.win);
    const nav: NavEntry = { slot, topic };
    this._pushOrDefer(nav, fromTopic);
  }

  pushHistory(historyTopic: string, currentTopic: string): void {
    const slot = makeSlot(this._deps.win);
    const nav: NavEntry = { slot, topic: currentTopic, history: historyTopic };
    this._pushOrDefer(nav, currentTopic);
  }

  dispose(): void {
    this._sub.dispose();
  }

  private _pushOrDefer(nav: NavEntry, fromTopic: string): void {
    const cur = readState(this._deps.win);
    // A closing mobile drawer calls `history.back()` asynchronously; wait for it to land before pushing.
    if (cur[DRAWER_KEY] === true) {
      this._pendingPush = { from: fromTopic, nav };
      return;
    }
    this._commitPush(nav, cur);
  }

  private _commitPush(nav: NavEntry, cur: Record<string, unknown>): void {
    this._slot = nav.slot;
    this._activeHistory = nav.history ?? null;
    this._deps.win.history.pushState(
      { ...stripOverlays(cur), [NAV_KEY]: nav },
      '',
      this._deps.urlFor(nav.topic),
    );
  }

  private _repair(cur: Record<string, unknown>, topic: string): void {
    if (!topic) return;
    const { win } = this._deps;
    const url = this._deps.urlFor(topic);
    const curUrl = `${win.location.pathname}${win.location.search}${win.location.hash}`;
    const nav = readNav(cur);
    if (nav && nav.slot === this._slot && nav.topic === topic && !nav.history && curUrl === url) return;
    const next: NavEntry = { slot: this._slot, topic };
    win.history.replaceState({ ...cur, [NAV_KEY]: next }, '', url);
  }

  private _onPopState(): void {
    const cur = readState(this._deps.win);
    const nav = readNav(cur);
    const currentTopic = this._deps.getCurrentTopic();

    // Same slot: an overlay (drawer or bottom sheet) was dismissed or popped programmatically.
    if (nav && nav.slot === this._slot) {
      if (this._pendingPush) {
        const pending = this._pendingPush;
        this._pendingPush = null;
        this._repair(cur, pending.from);
        this._commitPush(pending.nav, readState(this._deps.win));
        return;
      }
      if (!this._activeHistory) this._repair(cur, currentTopic);
      return;
    }

    this._pendingPush = null;
    const prevHistory = this._activeHistory;
    this._slot = nav ? nav.slot : makeSlot(this._deps.win);

    if (nav?.history) {
      this._activeHistory = nav.history;
      if (prevHistory && prevHistory !== nav.history) this._deps.closeHistory(prevHistory);
      this._deps.openHistory(nav.history);
      return;
    }

    this._activeHistory = null;
    if (prevHistory) this._deps.closeHistory(prevHistory);

    const target = nav?.topic || new URLSearchParams(this._deps.win.location.search).get('t') || '';
    if (target && this._deps.hasTopic(target)) {
      if (target !== currentTopic) this._deps.switchToTopic(target);
      else if (prevHistory) this._deps.focusMainTopic();
      this._repair(readState(this._deps.win), target);
      return;
    }

    this._repair(readState(this._deps.win), currentTopic);
  }
}
