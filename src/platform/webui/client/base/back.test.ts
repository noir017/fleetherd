// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Disposable } from './lifecycle.js';
import { onBack } from './back.js';

const traversed = (): Promise<void> => new Promise((r) => window.addEventListener('popstate', () => setTimeout(r, 0), { once: true }));
const back = async (): Promise<void> => {
  const done = traversed();
  history.back();
  await done;
};

describe('going back from what lies over the page', () => {
  const open: Disposable[] = [];
  const over = (leave: () => boolean): Disposable => {
    const d = onBack(window, leave);
    open.push(d);
    return d;
  };
  afterEach(() => {
    for (const d of open.splice(0)) d.dispose();
  });

  it('puts it away and stays on the page, and asks each time where it may not go yet', async () => {
    history.replaceState({ page: 1 }, '');
    let may = false;
    const leave = vi.fn((): boolean => may);
    const d = over(() => {
      const gone = leave();
      if (gone) d.dispose();
      return gone;
    });
    await back();
    expect(leave).toHaveBeenCalledTimes(1);
    await back();
    expect(leave).toHaveBeenCalledTimes(2);
    may = true;
    await back();
    expect([leave.mock.calls.length, history.state]).toEqual([3, { page: 1 }]);
  });

  it('takes its entry along when it is put away in another way, which asks nobody', async () => {
    history.replaceState({ page: 2 }, '');
    const under = vi.fn(() => false);
    over(under);
    const top = vi.fn(() => true);
    const d = over(top);
    const gone = traversed();
    d.dispose();
    await gone;
    expect([top.mock.calls.length, under.mock.calls.length]).toEqual([0, 0]);
    await back();
    expect(under).toHaveBeenCalledTimes(1);
  });
});

/**
 * A tab, whose entries outlast the page in it. Where a `back()` leads is settled as it is asked for and it comes later, also
 * when something was pushed meanwhile: what browsers do, where jsdom drops it (Chromium, 2026-12-26: 10 to 35 ms).
 */
class Tab {
  private readonly _entries: unknown[] = [{ page: 1 }];
  private _at = 0;
  private _loads = 0;
  private _win = new EventTarget();

  /** Opened, or read again: the page before is gone with all that was open in it. */
  load(): Window {
    const at = (): number => this._at;
    const entries = this._entries;
    const go = (by: number): void => this.go(by);
    const history = {
      get state(): unknown {
        return entries[at()];
      },
      pushState: (state: unknown): void => {
        entries.splice(++this._at, Infinity, structuredClone(state));
      },
      replaceState: (state: unknown): void => {
        entries[this._at] = structuredClone(state);
      },
      go,
      back: () => go(-1),
    };
    this._win = Object.assign(new EventTarget(), { history, performance: { timeOrigin: ++this._loads } });
    return this._win as unknown as Window;
  }

  go(by: number): void {
    const to = this._at + by;
    if (to < 0) throw new Error('left the page');
    setTimeout(() => {
      this._at = to;
      this._win.dispatchEvent(new Event('popstate'));
    }, 20);
  }

  /** What the person does. */
  press(by: number): void {
    this.go(by);
    vi.runAllTimers();
  }

  get state(): unknown {
    return this._entries[this._at];
  }
}

describe('going back, as a browser does it', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  /** Something open that goes when it is asked, or, with `may` false, does not. */
  const over = (win: Window, may = (): boolean => true): { asked: () => number; close: () => void } => {
    const leave = vi.fn((): boolean => {
      if (!may()) return false;
      d.dispose();
      return true;
    });
    const d = onBack(win, leave);
    return { asked: () => leave.mock.calls.length, close: () => d.dispose() };
  };

  it.each([1, 2, 3])('puts away what was opened after the page was read again %i times with something open, the first time', (times) => {
    const tab = new Tab();
    for (let n = 0; n < times; n++) over(tab.load());
    const win = tab.load();
    let may = false;
    const typed = over(win, () => may);
    tab.press(-1);
    expect(typed.asked()).toBe(1);
    may = true;
    tab.press(-1);
    expect([typed.asked(), tab.state]).toEqual([2, { page: 1 }]);
    const next = over(win);
    tab.press(-1);
    expect([next.asked(), tab.state]).toEqual([1, { page: 1 }]);
  });

  it('takes its entry along after the page was read again, when it is put away in another way', () => {
    const tab = new Tab();
    over(tab.load());
    const d = over(tab.load());
    d.close();
    vi.runAllTimers();
    expect([d.asked(), tab.state]).toEqual([0, { page: 1 }]);
  });

  it('does not take the going of one that was put away for the person’s, who has opened another by then', () => {
    const tab = new Tab();
    const win = tab.load();
    for (let n = 0; n < 3; n++) over(win).close();
    const next = over(win);
    vi.runAllTimers();
    expect(next.asked()).toBe(0);
    tab.press(-1);
    expect([next.asked(), tab.state]).toEqual([1, { page: 1 }]);
  });

  it('leaves no entry of one that was opened and put away while the last was still going', () => {
    const tab = new Tab();
    const win = tab.load();
    over(win).close();
    const brief = over(win);
    brief.close();
    vi.runAllTimers();
    expect([brief.asked(), tab.state]).toEqual([0, { page: 1 }]);
  });

  it('asks what is on top first, and nothing under it while that stays', () => {
    const tab = new Tab();
    const win = tab.load();
    const under = over(win);
    let may = false;
    const top = over(win, () => may);
    tab.press(-2);
    expect([top.asked(), under.asked()]).toEqual([1, 0]);
    may = true;
    tab.press(-1);
    expect([top.asked(), under.asked()]).toEqual([2, 0]);
    tab.press(-1);
    expect([top.asked(), under.asked(), tab.state]).toEqual([2, 1, { page: 1 }]);
  });

  it('goes back by itself from the entry of what is no longer open', () => {
    const tab = new Tab();
    const win = tab.load();
    over(win).close();
    vi.runAllTimers();
    tab.press(1);
    expect(tab.state).toEqual({ page: 1 });
  });
});
