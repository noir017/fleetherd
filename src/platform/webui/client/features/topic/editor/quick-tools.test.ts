// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TopicInfo } from '../../../plugins/api.js';
import { buildTopicEditorDom, DEFAULT_TOPIC_EDITOR_ICONS } from './dom.js';
import { createTopicHeaderController } from './header.js';
import { createQuickTools, quickLayout } from './quick-tools.js';
import type { TopicEditorToolDescriptor } from './types.js';

const TOPIC: TopicInfo = { id: 'a1b2c3d4', title: 'App', lastAt: 1, dir: { name: 'app', path: '/home/me/app' } };

function mount(width: number, tools: readonly TopicEditorToolDescriptor[]) {
  const root = document.createElement('section');
  const quickEl = document.createElement('nav');
  root.append(quickEl);
  const shell = document.createElement('div');
  shell.dataset.wbMode = width <= 640 ? 'mobile' : 'desktop';
  shell.append(root);
  document.body.appendChild(shell);
  Object.defineProperty(root, 'clientWidth', { value: width, configurable: true });
  const onTool = vi.fn();
  const quick = createQuickTools({ els: { root, quickEl }, getTools: () => tools, onTool, resolveIcon: () => '' });
  return { shell, root, quickEl, quick, onTool };
}

describe('quick tools', () => {
  afterEach(() => document.body.replaceChildren());

  it('names the tools where the margin holds the names, and gives up room step by step', () => {
    expect(quickLayout(1124)).toBe('list');
    expect(quickLayout(1100)).toBe('icons');
    expect(quickLayout(800)).toBe('inset');
    // Two side bars leave an editor this narrow in a wide window.
    expect(quickLayout(640)).toBe('inset');
    // Not laid out yet: what it is on most screens.
    expect(quickLayout(0)).toBe('list');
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

  it('hides the beside-transcript strip on a phone and restores it when leaving mobile mode', () => {
    const h = mount(390, [{ id: 'changes', title: 'Changes', icon: 'git' }]);
    h.quick.refresh(TOPIC);
    expect(h.quickEl.hidden).toBe(true);
    expect(h.root.dataset.quick).toBeUndefined();
    expect(h.quickEl.querySelectorAll('.wb-quick-btn')).toHaveLength(0);
    h.root.parentElement!.dataset.wbMode = 'desktop';
    Object.defineProperty(h.root, 'clientWidth', { value: 1284, configurable: true });
    h.quick.refresh(TOPIC);
    expect(h.quickEl.hidden).toBe(false);
    expect(h.root.dataset.quick).toBe('list');
    expect(h.quickEl.querySelectorAll('.wb-quick-btn')).toHaveLength(1);
  });

  it('moves into the topic header menu on a phone and swaps cleanly with the desktop strip', () => {
    const els = buildTopicEditorDom(document, DEFAULT_TOPIC_EDITOR_ICONS);
    const shell = document.createElement('div');
    shell.dataset.wbMode = 'mobile';
    shell.append(els.root);
    document.body.appendChild(shell);
    Object.defineProperty(els.root, 'clientWidth', { value: 390, configurable: true });

    let tools: TopicEditorToolDescriptor[] = [
      { id: 'project-files', title: 'Project files', icon: 'folder', active: false },
      { id: 'changes', title: 'Changes', icon: 'git', badge: 3, active: true },
      { id: 'terminal', title: 'Terminal', icon: 'terminal', badge: 0, active: false },
    ];
    const onQuickTool = vi.fn();
    const resolveIcon = (name: string) => `<svg data-ic="${name}"></svg>`;
    const header = createTopicHeaderController({
      els,
      doc: document,
      win: window,
      resolveIcon,
      getQuickTools: () => tools,
      onQuickTool,
    });
    const quick = createQuickTools({ els, getTools: () => tools, onTool: onQuickTool, resolveIcon });

    const refresh = () => {
      header.refresh(TOPIC, 'open');
      quick.refresh(TOPIC);
    };
    refresh();

    expect(els.quickEl.hidden).toBe(true);
    expect(els.quickBtn.hidden).toBe(false);
    expect(els.quickBtn.classList.contains('is-active')).toBe(true);
    expect(els.quickBtn.getAttribute('aria-label')).toBe('Project tools');

    els.quickBtn.click();
    const menu = document.querySelector<HTMLElement>('.wb-topic-quick-menu')!;
    expect(menu.hidden).toBe(false);
    const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    expect(items.map((b) => b.dataset.menuId)).toEqual(['project-files', 'changes', 'terminal']);
    expect(items[1]?.querySelector('.fh-menu-label')?.textContent).toBe('Changes (3)');
    expect(items[1]?.getAttribute('aria-checked')).toBe('true');
    expect(items[1]?.classList.contains('is-checked')).toBe(true);
    expect(items[0]?.getAttribute('aria-checked')).toBe('false');
    expect(items[0]?.querySelector('svg[data-ic="folder"]')).not.toBeNull();

    items[2]?.click();
    expect(onQuickTool).toHaveBeenCalledWith('terminal', TOPIC.id);
    expect(menu.hidden).toBe(true);

    // Open again, then switch to desktop: header button hides, menu closes, desktop strip appears.
    els.quickBtn.click();
    expect(menu.hidden).toBe(false);
    shell.dataset.wbMode = 'desktop';
    Object.defineProperty(els.root, 'clientWidth', { value: 1280, configurable: true });
    refresh();
    expect(els.quickBtn.hidden).toBe(true);
    expect(menu.hidden).toBe(true);
    expect(els.quickEl.hidden).toBe(false);

    // Back to mobile with no tools: neither entry shows.
    shell.dataset.wbMode = 'mobile';
    tools = [];
    refresh();
    expect(els.quickBtn.hidden).toBe(true);
    expect(els.quickEl.hidden).toBe(true);

    header.dispose();
    quick.dispose();
  });
});
