// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { onBack } from './back.js';
import { TopicHistory } from './topic-history.js';

interface TabEntry {
  state: unknown;
  url: string;
}

/** Browser-like tab whose history entries outlast reloads and fire `popstate` asynchronously. */
class Tab {
  private readonly _entries: TabEntry[];
  private _at = 0;
  private _loads = 0;
  private _win = new EventTarget();

  constructor(initialUrl = '/?t=A') {
    this._entries = [{ state: null, url: initialUrl }];
  }

  load(): Window {
    const entries = this._entries;
    const at = (): number => this._at;
    const go = (by: number): void => this.go(by);
    const location = {
      get pathname(): string {
        return new URL(entries[at()]!.url, 'http://localhost').pathname;
      },
      get search(): string {
        return new URL(entries[at()]!.url, 'http://localhost').search;
      },
      get hash(): string {
        return new URL(entries[at()]!.url, 'http://localhost').hash;
      },
      get href(): string {
        return new URL(entries[at()]!.url, 'http://localhost').href;
      },
    };
    const history = {
      get length(): number {
        return entries.length;
      },
      get state(): unknown {
        return entries[at()]!.state;
      },
      pushState: (state: unknown, _title: string, url?: string | URL | null): void => {
        const nextUrl = url != null && url !== '' ? String(url) : entries[at()]!.url;
        entries.splice(++this._at, Infinity, { state: structuredClone(state), url: nextUrl });
      },
      replaceState: (state: unknown, _title: string, url?: string | URL | null): void => {
        const nextUrl = url != null && url !== '' ? String(url) : entries[at()]!.url;
        entries[this._at] = { state: structuredClone(state), url: nextUrl };
      },
      go,
      back: () => go(-1),
      forward: () => go(1),
    };
    this._win = Object.assign(new EventTarget(), {
      history,
      location,
      performance: { timeOrigin: ++this._loads * 1000 },
    });
    return this._win as unknown as Window;
  }

  go(by: number): void {
    const to = this._at + by;
    if (to < 0 || to >= this._entries.length) throw new Error('left the page');
    setTimeout(() => {
      this._at = to;
      this._win.dispatchEvent(new Event('popstate'));
    }, 20);
  }

  press(by: number): void {
    this.go(by);
    vi.runAllTimers();
  }

  get url(): string {
    return this._entries[this._at]!.url;
  }

  get index(): number {
    return this._at;
  }

  get length(): number {
    return this._entries.length;
  }
}

function mount(tab: Tab, initialTopic: string, existing: Set<string>) {
  const win = tab.load();
  let current = initialTopic;
  const switched: string[] = [];
  const openedHistory: string[] = [];
  const closedHistory: string[] = [];
  const focusedMain = vi.fn();

  const th = new TopicHistory({
    win,
    urlFor: (id) => `/?t=${id}`,
    getCurrentTopic: () => current,
    hasTopic: (id) => existing.has(id),
    switchToTopic: (id) => {
      current = id;
      switched.push(id);
    },
    focusMainTopic: focusedMain,
    openHistory: (id) => openedHistory.push(id),
    closeHistory: (id) => closedHistory.push(id),
  });

  return {
    win,
    th,
    get current() {
      return current;
    },
    set current(v: string) {
      current = v;
    },
    switched,
    openedHistory,
    closedHistory,
    focusedMain,
  };
}

describe('TopicHistory', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('survives a page reload on B and returns to A on Back, or stays on B if A was deleted', () => {
    const tab = new Tab('/?t=A');
    const existing = new Set(['A', 'B']);
    const first = mount(tab, 'A', existing);
    first.current = 'B';
    first.th.pushTopic('B', 'A');
    expect([tab.url, tab.index]).toEqual(['/?t=B', 1]);

    // Reload on B with A still present: Back returns to A.
    const reloaded = mount(tab, 'B', existing);
    tab.press(-1);
    expect([reloaded.current, tab.url, reloaded.switched]).toEqual(['A', '/?t=A', ['A']]);

    // Forward back to B, delete A, reload on B: Back stays on B and repairs URL.
    tab.press(1);
    expect([reloaded.current, tab.url]).toEqual(['B', '/?t=B']);
    existing.delete('A');
    const afterDelete = mount(tab, 'B', existing);
    tab.press(-1);
    expect([afterDelete.current, tab.url, afterDelete.switched]).toEqual(['B', '/?t=B', []]);
  });

  it('dismisses an onBack overlay (bottom sheet) on B before returning to A', () => {
    const tab = new Tab('/?t=A');
    const app = mount(tab, 'A', new Set(['A', 'B']));
    app.current = 'B';
    app.th.pushTopic('B', 'A');

    let sheetOpen = true;
    const sheet = onBack(app.win, () => {
      sheetOpen = false;
      sheet.dispose();
      return true;
    });
    expect(tab.index).toBe(2);

    tab.press(-1);
    expect([sheetOpen, app.current, tab.url, tab.index]).toEqual([false, 'B', '/?t=B', 1]);

    tab.press(-1);
    expect([app.current, tab.url, tab.index]).toEqual(['A', '/?t=A', 0]);
  });

  it('repairs the address when a new topic id arrives while the mobile drawer back() is in flight', () => {
    const tab = new Tab('/?t=A');
    const app = mount(tab, 'A', new Set(['A', 'N']));

    // Mobile drawer opens and pushes wbDrawer on top of slot S1.
    const cur = app.win.history.state as Record<string, unknown>;
    app.win.history.pushState({ ...cur, wbDrawer: true }, '');
    // New topic id arrives while drawer closes asynchronously.
    app.current = 'N';
    app.th.replace('N');
    app.win.history.back();
    vi.runAllTimers();

    expect([app.current, tab.url, tab.index]).toEqual(['N', '/?t=N', 0]);
  });

  it('defers a link push if a mobile drawer back() is still in flight', () => {
    const tab = new Tab('/?t=A');
    const app = mount(tab, 'A', new Set(['A', 'C', 'D']));

    // Drawer opens, switches to C, starts async back().
    const cur = app.win.history.state as Record<string, unknown>;
    app.win.history.pushState({ ...cur, wbDrawer: true }, '');
    app.current = 'C';
    app.th.replace('C');
    app.win.history.back();

    // User clicks link C -> D before drawer back() lands.
    app.current = 'D';
    app.th.pushTopic('D', 'C');
    vi.runAllTimers();

    expect([tab.url, tab.index]).toEqual(['/?t=D', 1]);
    tab.press(-1);
    expect([app.current, tab.url, tab.index]).toEqual(['C', '/?t=C', 0]);
  });

  it('opens and closes a deleted-topic history entry on Back and Forward', () => {
    const tab = new Tab('/?t=A');
    const app = mount(tab, 'A', new Set(['A']));

    app.th.pushHistory('GONE', 'A');
    expect([tab.url, tab.index]).toEqual(['/?t=A', 1]);

    tab.press(-1);
    expect(app.closedHistory).toEqual(['GONE']);
    expect(app.focusedMain).toHaveBeenCalledTimes(1);
    expect([tab.url, tab.index]).toEqual(['/?t=A', 0]);

    tab.press(1);
    expect(app.openedHistory).toEqual(['GONE']);
    expect([tab.url, tab.index]).toEqual(['/?t=A', 1]);
  });
});
