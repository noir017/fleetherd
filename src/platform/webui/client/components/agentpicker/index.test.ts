// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLocale } from '../../i18n/index.js';
import { type AgentFieldController, type AgentFieldState, createAgentField, offlineMarks } from './index.js';

const STATE: AgentFieldState = {
  id: 'f-main',
  label: 'Main agent',
  groups: [
    { name: 'this machine', agents: [{ id: 'cc', harness: 'claude', kind: 'Claude Code', model: 'opus' }, { id: 'own', harness: 'custom', kind: 'node' }] },
    { name: 'box', agents: [{ id: 'cx@box', harness: 'codex', kind: 'Codex' }] },
  ],
  offline: offlineMarks([], () => '10:00'),
  current: '',
  none: { text: 'Follow the default (cc)', harness: 'claude', disabled: false },
};

let field: AgentFieldController;
const onPick = vi.fn();
const $ = <T extends HTMLElement = HTMLElement>(sel: string): T | null => field.el.querySelector<T>(sel);
const press = (key: string): boolean => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));

beforeEach(() => {
  setLocale('en');
  onPick.mockReset();
  field = createAgentField({ doc: document, icons: { icon: { check: '<svg class="chk"></svg>', bot: '<svg class="bot"></svg>' } }, onPick });
  document.body.append(field.update(STATE));
});
afterEach(() => {
  field.dispose();
  document.body.innerHTML = '';
});

describe('the agent field', () => {
  it('is one line until it is opened, and says who is chosen with the badge the cards have', () => {
    expect($('.agent-card')).toBeNull();
    expect($('.ap-chosen')?.textContent).toBe('Follow the default (cc)');
    expect($('.ac-hc')?.className).toBe('ac-hc h-claude');
    expect($('#f-main')?.getAttribute('aria-label')).toBe('Main agent: Follow the default (cc). Change');
    $('.ap-head')!.click();
    expect($('#f-main')?.getAttribute('aria-expanded')).toBe('true');
    expect([...field.el.querySelectorAll('.launch-host')].map((h) => h.textContent)).toEqual(['this machine 2', 'box 1']);
    expect($('[data-agent="cx@box"] .ac-id')?.textContent).toBe('cx');
    expect($('.agent-card.def')?.getAttribute('data-agent')).toBe('');
    $('#f-main')!.click();
    expect($('.agent-card')).toBeNull();
  });

  it('closes on a choice and tells of it, except of the one there was', () => {
    $('#f-main')!.click();
    $('[data-agent="own"]')!.click();
    expect(onPick).toHaveBeenCalledWith('own');
    expect($('.agent-card')).toBeNull();
    field.update({ ...STATE, current: 'own' });
    // A custom agent has no harness to name.
    expect($('.ap-title .bot')).not.toBeNull();
    $('#f-main')!.click();
    expect($('.agent-card.def .ac-tag')?.textContent).toBe('current');
    $('[data-agent="own"]')!.click();
    expect(onPick).toHaveBeenCalledTimes(1);
    expect($('.agent-card')).toBeNull();
  });

  it('keeps the focus through opening, a redraw while open, Escape and a choice', () => {
    $('#f-main')!.focus();
    $('#f-main')!.click();
    expect(document.activeElement?.id).toBe('f-main');
    $('[data-agent="cx@box"]')!.focus();
    field.update({ ...STATE, offline: offlineMarks([{ name: 'box', since: 1 }], () => '10:00') });
    expect($('.launch-group.off')).not.toBeNull();
    expect(document.activeElement?.getAttribute('data-agent')).toBe('cx@box');
    expect(press('Escape')).toBe(false);
    expect($('.agent-card')).toBeNull();
    expect(document.activeElement?.id).toBe('f-main');
    // Closed, Escape is somebody else's.
    expect(press('Escape')).toBe(true);
    $('#f-main')!.click();
    $('[data-agent="cc"]')!.focus();
    $('[data-agent="cc"]')!.click();
    expect(document.activeElement?.id).toBe('f-main');
  });

  it('does not offer a default that cannot be followed, and says so where the choice would be', () => {
    field.update({ ...STATE, none: { text: 'The default (cc) is on another machine', disabled: true } });
    expect($('.ap-chosen')?.className).toContain('is-missing');
    expect($('#f-main')?.textContent).toBe('Select');
    $('#f-main')!.click();
    $('[data-agent=""]')!.click();
    expect(onPick).not.toHaveBeenCalled();
    expect($('.agent-card.def')).toBeNull();
  });

  it('starts closed when it is drawn for another form', () => {
    $('#f-main')!.click();
    field.update({ ...STATE, id: 'g-main' });
    expect($('.agent-card')).toBeNull();
  });
});
