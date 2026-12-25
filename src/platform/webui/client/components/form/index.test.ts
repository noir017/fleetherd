// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { html, render } from '../../base/html.js';
import type { FhDropdownElement } from '../dropdown/index.js';
import {
  renderFieldRow,
  renderGroupedList,
  renderRadioGroup,
  renderSegmentedField,
  renderSelect,
  renderSwitch,
  renderTextInput,
} from './index.js';

describe('components/form', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('renders field rows, text input, switch, select, and value segmented control', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const onInput = vi.fn();
    const onToggle = vi.fn();
    const onSelect = vi.fn();
    const onSeg = vi.fn();

    render(
      html`
        ${renderFieldRow({
          id: 'name',
          label: 'Name',
          hint: 'Visible in sidebar',
          error: 'Required',
          required: true,
          control: renderTextInput({ id: 'name', value: '', invalid: true, onInput }),
        })}
        ${renderSwitch({ checked: false, label: 'Low attention', onChange: onToggle })}
        ${renderSelect({
          value: 'dark',
          options: [
            { value: 'system', label: 'System' },
            { value: 'dark', label: 'Dark' },
          ],
          onChange: onSelect,
        })}
        ${renderSegmentedField({
          value: 'auto',
          options: [
            { value: 'ask', label: 'ask' },
            { value: 'auto', label: 'auto' },
          ],
          onChange: onSeg,
        })}
      `,
      host,
    );

    expect(host.querySelector('.fh-field-msg--err')?.textContent).toBe('Required');
    const input = host.querySelector<HTMLInputElement>('#name')!;
    expect(input.getAttribute('aria-invalid')).toBe('true');
    input.value = 'demo';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(onInput).toHaveBeenCalledWith('demo', expect.any(Event));

    const sw = host.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(sw.getAttribute('aria-checked')).toBe('false');
    sw.click();
    expect(onToggle).toHaveBeenCalledWith(true);

    const sel = host.querySelector<FhDropdownElement>('fh-dropdown')!;
    expect(sel.value).toBe('dark');
    expect(sel.shadowRoot!.querySelector('[part="label"]')!.textContent).toBe('Dark');
    sel.click();
    document.querySelector<HTMLElement>('#fh-dd-pop [data-value="system"]')!.click();
    expect(onSelect).toHaveBeenCalledWith('system', expect.any(Event));

    expect(host.querySelector('.fh-seg--value')).not.toBeNull();
    host.querySelector<HTMLButtonElement>('[data-seg-value="ask"]')!.click();
    expect(onSeg).toHaveBeenCalledWith('ask');
  });

  it('moves between the choices with the arrows and takes one only when it is pressed', () => {
    const onChange = vi.fn();
    const host = document.body.appendChild(document.createElement('div'));
    const option = (value: string) => document.querySelector<HTMLButtonElement>(`[data-radio-value="${value}"]`)!;
    render(
      renderRadioGroup({
        value: 'all',
        options: [{ value: 'all', label: 'All' }, { value: 'some', label: 'Some', disabled: true }, { value: 'none', label: 'None', description: 'Nobody looks', tone: 'warn' }],
        onChange,
      }),
      host,
    );
    const press = (key: string): void => void document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    option('all').focus();
    press('ArrowDown');
    expect(document.activeElement).toBe(option('none'));
    press('ArrowDown');
    expect(document.activeElement).toBe(option('all'));
    press('ArrowUp');
    expect([document.activeElement, onChange.mock.calls.length]).toEqual([option('none'), 0]);
    expect(option('none').querySelector('.fh-mgroup-sub')?.className).toBe('fh-mgroup-sub is-warn');
  });

  it('says on a row that it opens a dialog, and what there is to be told of it inside the row', () => {
    render(renderGroupedList({ items: [{ id: 'a', label: 'Agent', value: 'cc', note: { tone: 'err', text: 'cc is gone' }, dialog: true, className: 'is-own', onClick: () => {} }] }), document.body.appendChild(document.createElement('div')));
    const row = document.querySelector<HTMLElement>('[data-group-item="a"]')!;
    expect([row.tagName, row.getAttribute('aria-haspopup'), row.classList.contains('is-own')]).toEqual(['BUTTON', 'dialog', true]);
    expect(row.querySelector('.fh-mgroup-note.is-err')?.textContent).toBe('cc is gone');
  });
});
