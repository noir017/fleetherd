// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLocale } from '../../i18n/index.js';
import { createFilterBar } from '../filterbar/index.js';

const CLIENT = path.resolve(import.meta.dirname, '../..');

function mount(html: string): HTMLElement {
  document.body.innerHTML = html;
  return document.body.querySelector<HTMLElement>('fh-search')!;
}

describe('components/searchbox', () => {
  beforeEach(() => {
    setLocale('en');
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('puts the magnifier before the input and the clear button after it, before the buttons of its own', () => {
    const box = mount('<fh-search><input class="q" placeholder="Search"><button class="extra"></button></fh-search>');
    expect(Array.from(box.children).map((el) => el.className)).toEqual(['fh-search-icon', 'q', 'fh-search-clear', 'extra']);
  });

  it('keeps the icon written in it, and adds nothing again when it is moved', () => {
    const box = mount('<fh-search><span class="fh-search-icon">!</span><input placeholder="Search"></fh-search>');
    document.body.append(document.createElement('div'), box);
    expect(box.querySelectorAll('.fh-search-icon')).toHaveLength(1);
    expect(box.querySelector('.fh-search-icon')!.textContent).toBe('!');
    expect(box.querySelectorAll('.fh-search-clear')).toHaveLength(1);
  });

  it('clears as if typed: an input event that bubbles, and the focus back in the field', () => {
    const box = mount('<fh-search><input placeholder="Search" value="deploy"></fh-search>');
    const input = box.querySelector('input')!;
    const typed = vi.fn(() => input.value);
    document.body.addEventListener('input', typed, { once: true });
    box.querySelector<HTMLButtonElement>('.fh-search-clear')!.click();
    expect(typed).toHaveReturnedWith('');
    expect(document.activeElement).toBe(input);
  });

  it('names the clear button in the page language, also after a change', () => {
    const clear = mount('<fh-search><input placeholder="Search"></fh-search>').querySelector('.fh-search-clear')!;
    expect(clear.getAttribute('aria-label')).toBe('Clear search');
    setLocale('zh-CN');
    expect(clear.getAttribute('aria-label')).toBe('清除搜索');
  });

  it("lends a filter bar its box: the filter button goes in, the panel opens from it, Escape there closes it", () => {
    const box = mount('<fh-search><input placeholder="Search"></fh-search>');
    const bar = createFilterBar({
      key: 'k',
      storage: null,
      searchBox: box,
      groups: [{ id: 'agent', label: 'Agent', options: [{ value: 'a', label: 'A' }] }],
    });
    document.body.append(bar.el);
    expect(bar.el.querySelector('fh-search')).toBeNull();
    const filter = box.querySelector<HTMLButtonElement>('.fh-fb-filter')!;
    filter.click();
    expect(bar.state().open).toBe(true);
    filter.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(bar.state().open).toBe(false);
    bar.dispose();
    expect(box.querySelector('.fh-fb-filter')).toBeNull();
  });

  // A search field drawn by hand is how the page came to have eleven looks for one thing.
  it('is what every search field on the page is written in', () => {
    const files = fs.readdirSync(CLIENT, { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
    const bare = files.filter((f) => {
      const src = fs.readFileSync(path.join(CLIENT, f), 'utf8');
      const fields = src.match(/<input\s[^>]*?type="search"|\.type = 'search'/g)?.length ?? 0;
      const boxes = src.match(/<fh-search[\s>]|createElement\('fh-search'\)/g)?.length ?? 0;
      return fields > boxes;
    });
    expect(bare).toEqual([]);
  });

  it('is 16px on a phone, where Safari zooms in on a smaller field', () => {
    const css = fs.readFileSync(path.join(CLIENT, 'styles/components.css'), 'utf8');
    const phone = css.slice(css.indexOf('@media (max-width: 639px) {\n  fh-search'));
    expect(phone.slice(0, 500)).toMatch(/fh-search > input[^{]*\{\s*font-size: var\(--fh-fs-lg\)/);
  });
});
