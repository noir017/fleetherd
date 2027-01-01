// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TopicInfo } from '../../../plugins/api.js';
import { createQuickTools, quickLayout } from './quick-tools.js';
import type { TopicEditorToolDescriptor } from './types.js';

const TOPIC: TopicInfo = { id: 'a1b2c3d4', title: 'App', lastAt: 1, dir: { name: 'app', path: '/home/me/app' } };

function mount(width: number, tools: readonly TopicEditorToolDescriptor[]) {
  const root = document.createElement('section');
  const quickEl = document.createElement('nav');
  const log = document.createElement('div');
  root.append(quickEl, log);
  const shell = document.createElement('div');
  shell.dataset.wbMode = width <= 640 ? 'mobile' : 'desktop';
  shell.append(root);
  document.body.appendChild(shell);
  Object.defineProperty(root, 'clientWidth', { value: width });
  Object.defineProperty(log, 'clientHeight', { value: 500 });
  Object.defineProperty(log, 'scrollHeight', { value: 3000 });
  const onTool = vi.fn();
  const quick = createQuickTools({ els: { root, quickEl, log }, getTools: () => tools, onTool, resolveIcon: () => '' });
  const scrollTo = (top: number): void => {
    log.scrollTop = top;
    log.dispatchEvent(new Event('scroll'));
  };
  return { root, quickEl, quick, onTool, scrollTo, away: () => quickEl.classList.contains('is-away') };
}

describe('quick tools', () => {
  afterEach(() => document.body.replaceChildren());

  it('names the tools where the margin holds the names, and gives up room step by step', () => {
    expect(quickLayout(1124, false)).toBe('list');
    expect(quickLayout(1100, false)).toBe('icons');
    expect(quickLayout(800, false)).toBe('inset');
    // Two side bars leave an editor this narrow in a wide window; only a phone has no width to spare.
    expect(quickLayout(640, false)).toBe('inset');
    expect(quickLayout(390, true)).toBe('float');
    // Not laid out yet: what it is on most screens.
    expect(quickLayout(0, false)).toBe('list');
  });

  it('lists the topic’s tools under its folder, and presses go out with the topic', () => {
    const h = mount(1284, [
      { id: 'changes', title: 'Changes', icon: 'git', badge: 3, active: true },
      { id: 'terminal', title: 'Terminal', icon: 'terminal', badge: 0 },
    ]);
    h.quick.refresh(TOPIC);
    expect(h.quickEl.hidden).toBe(false);
    expect(h.quickEl.querySelector('.wb-quick-head')?.textContent).toBe('app');
    const [changes, terminal] = Array.from(h.quickEl.querySelectorAll<HTMLButtonElement>('.wb-quick-btn'));
    expect(changes?.getAttribute('aria-pressed')).toBe('true');
    expect(changes?.querySelector('.fh-badge')?.textContent?.trim()).toBe('3');
    expect(terminal?.querySelector('.fh-badge')).toBeNull();
    terminal?.click();
    expect(h.onTool).toHaveBeenCalledWith('terminal', TOPIC.id);
  });

  it('is not there without a topic or without tools', () => {
    const h = mount(1284, []);
    h.quick.refresh(TOPIC);
    expect(h.quickEl.hidden).toBe(true);
    h.quick.refresh(undefined);
    expect(h.quickEl.hidden).toBe(true);
  });

  it('gets out of the way on a phone while reading on, and comes back on turning back and at the end', () => {
    const h = mount(390, [{ id: 'changes', title: 'Changes', icon: 'git' }]);
    h.quick.refresh(TOPIC);
    h.scrollTo(600);
    expect(h.away()).toBe(true);
    h.scrollTo(603); // a tremble is no direction
    expect(h.away()).toBe(true);
    h.scrollTo(500);
    expect(h.away()).toBe(false);
    h.scrollTo(900);
    expect(h.away()).toBe(true);
    h.scrollTo(2500);
    expect(h.away()).toBe(false);
  });

  it('stays put beside the text, where it covers nothing', () => {
    const h = mount(1284, [{ id: 'changes', title: 'Changes', icon: 'git' }]);
    h.quick.refresh(TOPIC);
    h.scrollTo(600);
    expect(h.away()).toBe(false);
  });
});
