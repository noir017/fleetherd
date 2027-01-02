// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
  createSlashHintsController,
  filterSlashCommands,
  findArgCommand,
  renderSlashHintsHtml,
} from './slash-hints.js';
import type { SlashCommand } from './types.js';

const COMMANDS: SlashCommand[] = [
  { name: 'super', description: 'Run sub-agents', options: [{ name: 'task' }] },
  { name: 'stop', description: 'Stop current turn' },
  { name: 'setting', description: 'Open settings' },
  { name: 'status', description: 'Show status' },
];

describe('composer/slash-hints', () => {
  it('matches prefix slash commands and ignores plain text or multi-line input', () => {
    expect(filterSlashCommands('/s', COMMANDS).map((c) => c.name)).toEqual([
      'super',
      'stop',
      'setting',
      'status',
    ]);
    expect(filterSlashCommands('/st', COMMANDS).map((c) => c.name)).toEqual(['stop', 'status']);
    expect(filterSlashCommands('hello', COMMANDS)).toEqual([]);
    expect(filterSlashCommands('/stop now', COMMANDS)).toEqual([]);
    expect(filterSlashCommands('/stop\n', COMMANDS)).toEqual([]);
  });

  it('detects argument hint when a command with options is followed by a trailing space', () => {
    expect(findArgCommand('/super ', COMMANDS)?.name).toBe('super');
    expect(findArgCommand('/stop ', COMMANDS)).toBeNull();
    expect(findArgCommand('/super task', COMMANDS)).toBeNull();
    expect(renderSlashHintsHtml('/super ', COMMANDS)).toContain('/super &lt;task&gt;');
  });

  it('fills input on hint click and invokes onPick', () => {
    const input = document.createElement('textarea');
    const hints = document.createElement('div');
    hints.hidden = true;
    document.body.append(input, hints);

    const onPick = vi.fn();
    const ctrl = createSlashHintsController({ input, hints, onPick });
    const sub = ctrl.attach();
    ctrl.setCommands(COMMANDS);

    input.value = '/su';
    ctrl.suggest();
    expect(ctrl.isOpen()).toBe(true);
    const btn = hints.querySelector<HTMLButtonElement>('button[data-cmd="super"]');
    expect(btn).not.toBeNull();
    btn?.click();

    expect(input.value).toBe('/super ');
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(hints.innerHTML).toContain('arg-hint');

    ctrl.close();
    expect(ctrl.isOpen()).toBe(false);
    expect(hints.innerHTML).toBe('');
    sub.dispose();
  });

  it('shows all matching commands when more than 8 match and renders each description visibly', () => {
    const many: SlashCommand[] = Array.from({ length: 12 }, (_, i) => ({
      name: `cmd${i}`,
      description: `Description for command ${i}`,
    }));
    expect(filterSlashCommands('/', many)).toHaveLength(12);

    const html = renderSlashHintsHtml('/', many);
    const box = document.createElement('div');
    box.innerHTML = html;
    const rows = box.querySelectorAll('button[data-cmd]');
    expect(rows).toHaveLength(12);
    expect(rows[11]?.textContent).toContain('/cmd11');
    expect(rows[11]?.textContent).toContain('Description for command 11');
  });

  it('ranks prefix matches before middle matches and highlights the typed query', () => {
    const list: SlashCommand[] = [
      { name: 'more', description: 'Show more' },
      { name: 'reload', description: 'Reload config' },
      { name: 'create', description: 'Create item' },
      { name: 'rewind', description: 'Rewind turn' },
      { name: 'status', description: 'Show status' },
    ];
    expect(filterSlashCommands('/re', list).map((c) => c.name)).toEqual([
      'reload',
      'rewind',
      'more',
      'create',
    ]);
    expect(filterSlashCommands('/zzz', list)).toEqual([]);

    const box = document.createElement('div');
    box.innerHTML = renderSlashHintsHtml('/re', list);
    const marks = [...box.querySelectorAll('mark')].map((m) => m.textContent);
    expect(marks).toEqual(['re', 're', 're', 're']);
  });

  it('supports keyboard navigation, Enter/Tab fill, Escape close, hover sync, and listbox ARIA', () => {
    const input = document.createElement('textarea');
    const hints = document.createElement('div');
    hints.id = 'hints-kb';
    hints.hidden = true;
    document.body.append(input, hints);

    const onPick = vi.fn();
    const ctrl = createSlashHintsController({ input, hints, onPick });
    const sub = ctrl.attach();
    ctrl.setCommands(COMMANDS);

    input.value = '/s';
    ctrl.suggest();
    expect(hints.getAttribute('role')).toBe('listbox');
    expect(input.getAttribute('aria-expanded')).toBe('true');

    const opts = () => [...hints.querySelectorAll<HTMLButtonElement>('[role="option"]')];
    expect(opts()).toHaveLength(4);
    expect(opts()[0]?.getAttribute('aria-selected')).toBe('true');
    expect(input.getAttribute('aria-activedescendant')).toBe(opts()[0]?.id);

    const down = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true });
    input.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    expect(opts()[1]?.getAttribute('aria-selected')).toBe('true');
    expect(opts()[1]?.classList.contains('is-active')).toBe(true);
    expect(opts()[0]?.getAttribute('aria-selected')).toBe('false');
    expect(input.getAttribute('aria-activedescendant')).toBe(opts()[1]?.id);

    // Mouse hover moves the same active highlight
    opts()[2]!.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    expect(opts()[2]?.getAttribute('aria-selected')).toBe('true');
    expect(opts()[1]?.getAttribute('aria-selected')).toBe('false');

    // ArrowUp moves back to index 1 ('stop')
    const up = new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true });
    input.dispatchEvent(up);
    expect(up.defaultPrevented).toBe(true);
    expect(opts()[1]?.getAttribute('aria-selected')).toBe('true');

    // Enter fills the selected command and prevents default send
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    input.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(true);
    expect(input.value).toBe('/stop ');
    expect(onPick).toHaveBeenCalledTimes(1);

    // Tab also fills the selected command
    input.value = '/su';
    ctrl.suggest();
    const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    input.dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(true);
    expect(input.value).toBe('/super ');

    // Escape closes the hints panel
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    input.dispatchEvent(esc);
    expect(esc.defaultPrevented).toBe(true);
    expect(ctrl.isOpen()).toBe(false);
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(input.getAttribute('aria-activedescendant')).toBeNull();

    // mousedown on an option prevents focus loss so mobile soft keyboard stays open
    input.value = '/s';
    ctrl.suggest();
    const md = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    opts()[0]!.dispatchEvent(md);
    expect(md.defaultPrevented).toBe(true);

    sub.dispose();
    input.remove();
    hints.remove();
  });

  it('lets Enter send directly when the full command name is already typed', () => {
    const input = document.createElement('textarea');
    const hints = document.createElement('div');
    hints.hidden = true;
    document.body.append(input, hints);

    const onPick = vi.fn();
    const ctrl = createSlashHintsController({ input, hints, onPick });
    const sub = ctrl.attach();
    ctrl.setCommands([
      { name: 'new', description: 'Start new session' },
      { name: 'new-tab', description: 'Open new tab' },
      ...COMMANDS,
    ]);

    input.value = '/new';
    ctrl.suggest();
    expect(ctrl.isOpen()).toBe(true);

    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    input.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(false);
    expect(input.value).toBe('/new');
    expect(onPick).not.toHaveBeenCalled();

    // After navigating to another suggestion with ArrowDown, Enter fills that suggestion
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    const enterOther = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    input.dispatchEvent(enterOther);
    expect(enterOther.defaultPrevented).toBe(true);
    expect(input.value).toBe('/new-tab ');
    expect(onPick).toHaveBeenCalledTimes(1);

    sub.dispose();
    input.remove();
    hints.remove();
  });

  it('ignores keyboard events while IME is composing', () => {
    const input = document.createElement('textarea');
    const hints = document.createElement('div');
    hints.hidden = true;
    document.body.append(input, hints);

    const onPick = vi.fn();
    const ctrl = createSlashHintsController({ input, hints, onPick });
    const sub = ctrl.attach();
    ctrl.setCommands(COMMANDS);

    input.value = '/s';
    ctrl.suggest();
    expect(ctrl.isOpen()).toBe(true);

    for (const key of ['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape']) {
      const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'isComposing', { value: true });
      input.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(false);
    }
    expect(ctrl.isOpen()).toBe(true);
    expect(input.value).toBe('/s');
    expect(onPick).not.toHaveBeenCalled();

    sub.dispose();
    input.remove();
    hints.remove();
  });
});
