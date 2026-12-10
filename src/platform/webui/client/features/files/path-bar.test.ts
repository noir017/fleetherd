// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanTypedPath, PathBar, type PathBarCallbacks, type PathBarModel } from './path-bar.js';

const MODEL: PathBarModel = {
  host: 'local',
  dir: '/home/me/projects/app/src',
  root: '/home/me/projects/app',
  hostRoots: ['/home/me/projects/app', '/home/me/notes'],
  bookmarked: false,
  phone: false,
};

function flush(): Promise<void> {
  return new Promise((r) => setTimeout(r, 0));
}

function makeBar() {
  const cb = {
    t: (key: string) => key,
    go: vi.fn<(path: string) => void>(),
    submit: vi.fn<(typed: string) => Promise<boolean>>(async () => true),
    complete: vi.fn<(typed: string) => Promise<string[]>>(async () => [
      '/home/me/projects/app/src/',
      '/home/me/projects/app/scripts/',
    ]),
    copy: vi.fn<() => void>(),
    toggleBookmark: vi.fn<() => void>(),
  } satisfies PathBarCallbacks;
  const bar = new PathBar(document, cb);
  document.body.appendChild(bar.el);
  return { bar, cb };
}

describe('files path bar', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('shows crumbs that go where they say, and none outside reach', () => {
    const { bar, cb } = makeBar();
    bar.update(MODEL);
    const crumbs = [...bar.el.querySelectorAll<HTMLElement>('.fh-files-crumb')];
    expect(crumbs.map((c) => c.textContent?.trim())).toEqual(['/', 'home', 'me', 'projects', 'app', 'src']);
    expect(bar.el.querySelectorAll('button[data-files-crumb]')).toHaveLength(1);
    expect(crumbs[0]!.classList.contains('is-outside')).toBe(true);
    expect(crumbs[0]!.getAttribute('title')).toBe('files.crumbOutside');
    expect(crumbs[5]!.getAttribute('aria-current')).toBe('location');
    bar.el.querySelector<HTMLButtonElement>('[data-files-crumb="/home/me/projects/app"]')!.click();
    expect(cb.go).toHaveBeenCalledWith('/home/me/projects/app');

    // An ancestor inside another root of this machine is in reach too.
    bar.update({ ...MODEL, dir: '/home/me/notes/2026/dec', root: '/home/me/notes/2026' });
    expect(bar.el.querySelector('[data-files-crumb="/home/me/notes"]')).not.toBeNull();
    expect(bar.el.querySelector('[data-files-crumb="/home/me"]')).toBeNull();
    bar.dispose();
  });

  it('turns into a field in place, completes directories, jumps on Enter and restores on Esc', async () => {
    const { bar, cb } = makeBar();
    bar.update(MODEL);
    bar.el.querySelector<HTMLElement>('.fh-files-crumbs')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const input = bar.el.querySelector<HTMLInputElement>('.fh-files-path-input')!;
    expect(input).not.toBeNull();
    expect(input.value).toBe('/home/me/projects/app/src');
    await flush();
    expect([...bar.el.querySelectorAll('datalist option')].map((o) => (o as HTMLOptionElement).value)).toEqual([
      '/home/me/projects/app/src/',
      '/home/me/projects/app/scripts/',
    ]);

    input.value = '  "~/notes/2026"\n';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(cb.complete).toHaveBeenLastCalledWith('~/notes/2026');
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flush();
    expect(cb.submit).toHaveBeenCalledWith('~/notes/2026');
    expect(bar.editing).toBe(false);
    expect(bar.el.querySelector('.fh-files-path-input')).toBeNull();

    // A refused jump keeps the field and what was typed.
    cb.submit.mockResolvedValueOnce(false);
    bar.edit();
    const again = bar.el.querySelector<HTMLInputElement>('.fh-files-path-input')!;
    again.value = '/etc';
    again.dispatchEvent(new Event('input', { bubbles: true }));
    again.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flush();
    expect(bar.editing).toBe(true);
    expect(bar.el.querySelector<HTMLInputElement>('.fh-files-path-input')!.value).toBe('/etc');

    bar.el
      .querySelector<HTMLInputElement>('.fh-files-path-input')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(bar.editing).toBe(false);
    expect(bar.el.querySelector('.fh-files-crumb.is-current')?.textContent).toBe('src');
    bar.dispose();
  });

  it('copies, stars, and marks a bookmarked folder', () => {
    const { bar, cb } = makeBar();
    bar.update({ ...MODEL, bookmarked: true });
    const star = bar.el.querySelector<HTMLButtonElement>('[data-action-id="path-star"]')!;
    expect(star.getAttribute('aria-pressed')).toBe('true');
    expect(star.title).toBe('files.bookmarkRemove');
    star.click();
    bar.el.querySelector<HTMLButtonElement>('[data-action-id="path-copy"]')!.click();
    expect(cb.toggleBookmark).toHaveBeenCalledTimes(1);
    expect(cb.copy).toHaveBeenCalledTimes(1);
    bar.dispose();
  });

  it('folds middle crumbs into … when too narrow, and never on a phone', () => {
    const { bar, cb } = makeBar();
    // jsdom has no layout: a bar 100px wide whose content is 40px per crumb shown.
    const proto = HTMLElement.prototype;
    const origClient = Object.getOwnPropertyDescriptor(proto, 'clientWidth');
    const origScroll = Object.getOwnPropertyDescriptor(proto, 'scrollWidth');
    Object.defineProperty(proto, 'clientWidth', {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList.contains('fh-files-crumbs') ? 100 : 0;
      },
    });
    Object.defineProperty(proto, 'scrollWidth', {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList.contains('fh-files-crumbs') ? this.querySelectorAll('.fh-files-crumb').length * 40 : 0;
      },
    });
    try {
      bar.update(MODEL);
      const shown = [...bar.el.querySelectorAll('.fh-files-crumb')].map((c) => c.textContent?.trim());
      expect(shown).toEqual(['/', '…', 'src']);
      const more = bar.el.querySelector<HTMLButtonElement>('[data-files-crumb-more]')!;
      more.click();
      const items = [...document.querySelectorAll<HTMLElement>('.fh-files-crumbs-menu [role="menuitem"]')];
      expect(items.map((i) => i.textContent?.trim())).toEqual(['home', 'me', 'projects', 'app']);
      items[3]!.click();
      expect(cb.go).toHaveBeenCalledWith('/home/me/projects/app');

      bar.update({ ...MODEL, phone: true });
      expect([...bar.el.querySelectorAll('.fh-files-crumb')]).toHaveLength(6);
      expect(bar.el.querySelector('.fh-files-mpath')).not.toBeNull();
    } finally {
      // jsdom keeps these on Element.prototype: the stubs above are own properties to remove.
      if (origClient) Object.defineProperty(proto, 'clientWidth', origClient);
      else delete (proto as unknown as Record<string, unknown>).clientWidth;
      if (origScroll) Object.defineProperty(proto, 'scrollWidth', origScroll);
      else delete (proto as unknown as Record<string, unknown>).scrollWidth;
      bar.dispose();
    }
  });

  it('on a phone keeps the folder you are in on screen: the row is scrolled to its end once it is laid out', async () => {
    const proto = HTMLElement.prototype;
    const scrolled: number[] = [];
    let width = 0;
    let resized: (() => void) | undefined;
    let fontsLoaded: (() => void) | undefined;
    const g = globalThis as unknown as Record<string, unknown>;
    const realRO = g.ResizeObserver;
    g.ResizeObserver = class {
      constructor(cb: (entries: Array<{ target: Element; contentRect: { width: number; height: number } }>) => void) {
        resized = () => cb([{ target: document.querySelector('.fh-files-pathbar')!, contentRect: { width, height: 30 } }]);
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    };
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      value: {
        ready: new Promise<void>((r) => {
          fontsLoaded = r;
        }),
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      },
    });
    Object.defineProperty(proto, 'clientWidth', {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList.contains('fh-files-crumbs') ? width : 0;
      },
    });
    Object.defineProperty(proto, 'scrollWidth', {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList.contains('fh-files-crumbs') ? 480 + this.querySelectorAll('.fh-files-crumb').length : 0;
      },
    });
    Object.defineProperty(proto, 'scrollLeft', {
      configurable: true,
      get: () => 0,
      set(this: HTMLElement, v: number) {
        if (this.classList.contains('fh-files-crumbs')) scrolled.push(v);
      },
    });
    const { bar } = makeBar();
    try {
      // Restored into a drawer that is still shut: nothing to scroll yet, and not taken as done.
      bar.update({ ...MODEL, phone: true });
      expect(scrolled).toEqual([]);
      width = 200;
      bar.update({ ...MODEL, phone: true });
      expect(scrolled).toEqual([486]);
      // A repaint at the same place leaves a row the person scrolled alone.
      bar.update({ ...MODEL, phone: true, bookmarked: true });
      expect(scrolled).toEqual([486]);
      // A move, a resize, and a font arriving each put the end back on screen.
      bar.update({ ...MODEL, phone: true, dir: '/home/me/projects/app' });
      expect(scrolled).toEqual([486, 485]);
      width = 180;
      resized!();
      expect(scrolled).toEqual([486, 485, 485]);
      fontsLoaded!();
      await flush();
      expect(scrolled).toEqual([486, 485, 485, 485]);
    } finally {
      for (const k of ['clientWidth', 'scrollWidth', 'scrollLeft']) delete (proto as unknown as Record<string, unknown>)[k];
      delete (document as unknown as Record<string, unknown>).fonts;
      if (realRO === undefined) delete g.ResizeObserver;
      else g.ResizeObserver = realRO;
      bar.dispose();
    }
  });

  it('never lets a phone\'s crumbs shrink, so the row scrolls rather than cutting the last one', () => {
    const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../styles/files.css'), 'utf8');
    expect(css).toContain('.fh-files-mpath .fh-files-crumb,.fh-files-mpath .fh-files-crumb.is-current{flex:none;');
  });

  it('strips what a pasted path carries', () => {
    expect(cleanTypedPath("  '/srv/my dir'\n")).toBe('/srv/my dir');
    expect(cleanTypedPath('"~/x"')).toBe('~/x');
    expect(cleanTypedPath(' /a ')).toBe('/a');
  });
});
