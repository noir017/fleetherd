// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { filterWorkdirPicker } from './events.js';
import { workdirPickerHtml } from './markup.js';
import type { TranscriptIcons, WorkdirScreen } from './types.js';
import { mountWorkdirIndexes, syncWorkdirIndex, unmountWorkdirIndexes } from './workdir-index.js';

const ICONS: TranscriptIcons = { icon: {}, mark: {}, reaction: {} };

function screen(names: readonly string[]): WorkdirScreen {
  return {
    agentId: 'cc',
    root: '/ws',
    current: '/ws',
    browsing: '/ws',
    breadcrumbs: [{ name: 'ws', path: '/ws', buttonId: 'c0' }],
    selectCurrent: { path: '/ws', buttonId: 'p0', current: true, root: true },
    entries: names.map((name, i) => ({ name, path: `/ws/${name}`, enterId: `e${i + 1}`, pickId: `p${i + 1}` })),
    truncated: 0,
  };
}

function picker(names: readonly string[], mode: 'msg' | 'launch' = 'launch'): HTMLElement {
  const host = document.createElement('div');
  host.innerHTML = workdirPickerHtml(screen(names), ICONS, mode === 'msg' ? { kind: 'msg', msg: 'm1' } : { kind: 'launch' });
  document.body.appendChild(host);
  return host;
}

function overflowing(list: HTMLElement): void {
  Object.defineProperty(list, 'clientHeight', { configurable: true, value: 300 });
  Object.defineProperty(list, 'scrollHeight', { configurable: true, value: 900 });
}

const keysOf = (host: HTMLElement): string[] =>
  Array.from(host.querySelectorAll<HTMLElement>('.fh-indexbar-key')).map((b) => b.dataset.key ?? '');

describe('workdir index bar', () => {
  afterEach(() => {
    unmountWorkdirIndexes(document.body);
    document.body.innerHTML = '';
  });

  it('lists directories in index order, Han names under their pinyin initial, and keeps each button on its own directory', () => {
    const host = picker(['zeta', '交易', 'Alpha', '2026', 'beta', '_tmp', 'jobs'], 'msg');
    const rows = Array.from(host.querySelectorAll<HTMLElement>('.wd-row'));
    expect(rows.map((r) => r.querySelector('.wd-name')?.textContent)).toEqual(['Alpha', 'beta', '交易', 'jobs', 'zeta', '_tmp', '2026']);
    expect(rows.map((r) => r.dataset.indexKey)).toEqual(['A', 'B', 'J', 'J', 'Z', '#', '#']);
    expect(rows[2]?.querySelector('.wd-open')?.getAttribute('data-btn')).toBe('e2');
    expect(rows[2]?.querySelector('.wd-choose')?.getAttribute('data-btn')).toBe('p2');
  });

  it('puts one bar beside the list, shown while the list scrolls, and jumps to the first directory under a key', () => {
    const host = picker(['alpha', 'beta', 'gamma', 'golf', 'zulu']);
    const list = host.querySelector<HTMLElement>('.wd-list')!;
    overflowing(list);
    mountWorkdirIndexes(host);
    mountWorkdirIndexes(host);

    const bars = host.querySelectorAll<HTMLElement>('.wd-list-wrap > .fh-indexbar');
    expect(bars).toHaveLength(1);
    expect(bars[0]?.previousElementSibling).toBe(list);
    expect(bars[0]?.hidden).toBe(false);
    expect(keysOf(host)).toEqual(['A', 'B', 'G', 'Z']);

    const rows = Array.from(list.querySelectorAll<HTMLElement>('.wd-row'));
    rows.forEach((row, i) => {
      row.getBoundingClientRect = () => ({ top: 40 * i - list.scrollTop }) as DOMRect;
    });
    list.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
    host.querySelector<HTMLButtonElement>('.fh-indexbar-key[data-key="G"]')!.click();
    expect(list.scrollTop).toBe(80);
  });

  it('offers only the initials the filter left, and hides itself when the list no longer scrolls', () => {
    const host = picker(['alpha', 'apex', 'beta', 'gamma', 'zulu', 'zeta']);
    const list = host.querySelector<HTMLElement>('.wd-list')!;
    overflowing(list);
    mountWorkdirIndexes(host);
    const input = host.querySelector<HTMLInputElement>('.wd-q')!;

    input.value = 'a';
    filterWorkdirPicker(input);
    expect(keysOf(host)).toEqual(['A', 'B', 'G', 'Z']);
    input.value = 'ap';
    filterWorkdirPicker(input);
    expect(keysOf(host)).toEqual(['A']);
    expect(host.querySelector<HTMLElement>('.fh-indexbar')?.hidden).toBe(true);

    input.value = 'z';
    filterWorkdirPicker(input);
    expect(keysOf(host)).toEqual(['Z']);
    input.value = '';
    filterWorkdirPicker(input);
    syncWorkdirIndex(host);
    expect(keysOf(host)).toEqual(['A', 'B', 'G', 'Z']);
    expect(host.querySelector<HTMLElement>('.fh-indexbar')?.hidden).toBe(false);
  });

  it('takes the bar down on unmount, and a fresh render gets a bar of its own', () => {
    const host = picker(['alpha', 'beta']);
    mountWorkdirIndexes(host);
    expect(host.querySelectorAll('.fh-indexbar')).toHaveLength(1);
    unmountWorkdirIndexes(host);
    expect(host.querySelectorAll('.fh-indexbar')).toHaveLength(0);

    host.innerHTML = workdirPickerHtml(screen(['gamma', 'delta']), ICONS, { kind: 'launch' });
    mountWorkdirIndexes(host);
    expect(host.querySelectorAll('.fh-indexbar')).toHaveLength(1);
    expect(keysOf(host)).toEqual(['D', 'G']);
  });

  it('keeps a most-used order as the daemon ranked it, with no bar to jump by initial', () => {
    const host = document.createElement('div');
    host.innerHTML = workdirPickerHtml({ ...screen(['zeta', 'alpha', '交易', 'beta']), order: 'frecency' }, ICONS, { kind: 'launch' });
    document.body.appendChild(host);
    mountWorkdirIndexes(host);
    expect(Array.from(host.querySelectorAll('.wd-name')).map((el) => el.textContent)).toEqual(['zeta', 'alpha', '交易', 'beta']);
    expect(host.querySelector('.wd-list-wrap')).toBeNull();
    expect(host.querySelector('.fh-indexbar')).toBeNull();
  });

  it('leaves an empty directory without a bar', () => {
    const host = picker([]);
    mountWorkdirIndexes(host);
    expect(host.querySelector('.wd-list')).toBeNull();
    expect(host.querySelector('.fh-indexbar')).toBeNull();
  });
});
