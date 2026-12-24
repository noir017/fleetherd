// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLocale } from '../../i18n/index.js';
import { createWorkdirField, type WorkdirFieldController, type WorkdirScreen } from './index.js';

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const NAMES = ['alpha', 'beta', 'delta', 'gamma', 'omega', 'zeta'];
const screen = (browsing: string, names = NAMES): WorkdirScreen => ({
  agentId: 'cc',
  host: 'box',
  root: '/ws',
  current: '/ws',
  browsing,
  breadcrumbs: browsing.split('/').slice(1).map((name) => ({ name, path: browsing.slice(0, browsing.indexOf(name) + name.length), buttonId: '' })),
  ...(browsing === '/ws' ? {} : { parent: { path: browsing.slice(0, browsing.lastIndexOf('/')), buttonId: '' } }),
  selectCurrent: { path: browsing, buttonId: '', current: true },
  entries: names.map((name) => ({ name, path: `${browsing}/${name}`, enterId: '', pickId: '' })),
  truncated: 0,
});

let field: WorkdirFieldController;
const load = vi.fn<(dir: string, refresh: boolean) => Promise<WorkdirScreen>>();
const onPick = vi.fn();
const onToggle = vi.fn();
const $ = <T extends HTMLElement = HTMLElement>(sel: string): T | null => field.el.querySelector<T>(sel);
const browsing = (): string | null => $('.wd-picker')!.getAttribute('data-browsing');

beforeEach(() => {
  setLocale('en');
  for (const f of [load, onPick, onToggle]) f.mockReset();
  load.mockImplementation(async (dir) => screen(dir || '/ws'));
  field = createWorkdirField({ doc: document, icons: { icon: {} }, load, onPick, onToggle });
  document.body.append(field.el);
});
afterEach(() => {
  field.dispose();
  document.body.innerHTML = '';
});

describe('the folder field', () => {
  it('opens on where the agent starts, says so while that is on its way, and has no name, agent or new folder of its own', async () => {
    field.update('box', '');
    expect($('[role="status"]')?.textContent).toBe('Loading…');
    await settle();
    expect(browsing()).toBe('/ws');
    expect(load.mock.calls).toEqual([['', false]]);
    for (const sel of ['.wd-head', '.wd-mkdir', '.wd-mkdir-toggle', '.wd-row.on', '.wd-choose.on']) expect($(sel)).toBeNull();
  });

  it('keeps the folder on screen while the next one loads, and when that cannot be read', async () => {
    field.update('box', '');
    await settle();
    let refuse!: (err: Error) => void;
    load.mockImplementationOnce(() => new Promise((_, no) => (refuse = no)));
    $('[data-wd-browse="/ws/beta"]')!.click();
    expect(field.el.classList.contains('loading')).toBe(true);
    refuse(new Error('permission denied'));
    await settle();
    expect(field.el.classList.contains('loading')).toBe(false);
    expect(browsing()).toBe('/ws');
    expect($('.wd-err')?.textContent).toBe('permission denied');
    $('.wd-refresh')!.click();
    await settle();
    expect(load).toHaveBeenLastCalledWith('/ws', true);
    expect($('.wd-err')).toBeNull();
  });

  it('says why there is nothing to show at all, and asks again', async () => {
    load.mockRejectedValueOnce(new Error('box is offline'));
    field.update('box', '');
    await settle();
    expect($('.wd-err')?.textContent).toBe('box is offline');
    $('.wd-refresh')!.click();
    expect($('[role="status"]')).not.toBeNull();
    await settle();
    expect(browsing()).toBe('/ws');
  });

  it('shows only the folder asked for last, and none of a source it has left', async () => {
    field.update('box', '');
    await settle();
    const held: Array<(s: WorkdirScreen) => void> = [];
    load.mockImplementation((dir) => new Promise((yes) => held.push(() => yes(screen(dir || '/other')))));
    $('[data-wd-browse="/ws/alpha"]')!.click();
    $('[data-wd-browse="/ws/beta"]')!.click();
    held[1]!(screen(''));
    await settle();
    held[0]!(screen(''));
    await settle();
    expect(browsing()).toBe('/ws/beta');
    $('[data-wd-browse="/ws/beta/alpha"]')!.click();
    field.update('another', '');
    held[2]!(screen(''));
    await settle();
    expect(browsing()).toBeNull();
    held[3]!(screen(''));
    await settle();
    expect(browsing()).toBe('/other');
  });

  it('folds into the chosen path and opens again where it was, with that one marked', async () => {
    field.update('box', '');
    await settle();
    $('.wd-row [data-wd-pick="/ws/gamma"]')!.click();
    expect(onPick).toHaveBeenCalledWith('/ws/gamma');
    expect(field.isOpen).toBe(false);
    expect($('.wd-path')?.textContent).toBe('/ws/gamma');
    expect($('.wd-row')).toBeNull();
    $('.wd-change')!.click();
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect($('.wd-row.on .wd-name')?.textContent).toBe('gamma');
    expect(load).toHaveBeenCalledTimes(1);
    // What the form holds by now is what closing takes.
    field.update('box', '/typed');
    field.close();
    expect($('.wd-path')?.textContent).toBe('/typed');
  });

  it('starts closed with a folder already chosen, and lists nothing until it is opened', async () => {
    field.update('box', '/ws/beta');
    expect(field.isOpen).toBe(false);
    expect(load).not.toHaveBeenCalled();
    $('.wd-head')!.click();
    await settle();
    expect($('.wd-row.on .wd-name')?.textContent).toBe('beta');
  });

  it('leaves the list and its filter alone when the form is drawn again, and Enter there sends no form', async () => {
    field.update('box', '');
    await settle();
    const q = $<HTMLInputElement>('.wd-q')!;
    q.value = 'eta';
    q.dispatchEvent(new Event('input', { bubbles: true }));
    const shown = (): string[] => [...field.el.querySelectorAll<HTMLElement>('.wd-row')].filter((r) => !r.hidden).map((r) => r.dataset.wdName!);
    expect(shown()).toEqual(['beta', 'zeta']);
    field.update('box', '/ws/ty');
    field.update('box', '/ws/typed');
    expect($('.wd-q')).toBe(q);
    expect(shown()).toEqual(['beta', 'zeta']);
    expect(q.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))).toBe(false);
  });

  it('keeps the focus from one folder to the next, through a choice and back', async () => {
    field.update('box', '');
    await settle();
    const go = async (sel: string): Promise<string> => {
      const at = $(sel)!;
      at.focus();
      at.click();
      await settle();
      return (document.activeElement as HTMLElement).className;
    };
    expect(await go('[data-wd-browse="/ws/beta"]')).toBe('wd-open');
    await go('[data-wd-browse="/ws/beta/beta"]');
    expect(await go('.wd-up')).toContain('wd-up');
    // At the top there is no way further up: on to the folders.
    expect(await go('.wd-up')).toBe('wd-open');
    expect(await go('.wd-row [data-wd-pick="/ws/delta"]')).toContain('wd-change');
    await go('.wd-change');
    expect(document.activeElement).toBe($('.wd-row.on .wd-open'));
  });
});
