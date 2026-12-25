// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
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
