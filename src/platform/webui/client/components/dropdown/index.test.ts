// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { html, render } from '../../base/html.js';
import { type FhDropdownElement, filterSuggestions, listboxPopup, placeListbox } from './index.js';

const popup = (): HTMLElement => listboxPopup(document).el;
const rows = (): HTMLElement[] => Array.from(popup().querySelectorAll<HTMLElement>('[role="option"]'));
const labels = (): string[] => rows().map((r) => r.querySelector('.fh-menu-label')!.textContent ?? '');
const key = (el: Element, k: string, init: KeyboardEventInit = {}): KeyboardEvent => {
  const ev = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
  el.dispatchEvent(ev);
  return ev;
};
const label = (el: Element): string => el.shadowRoot!.querySelector('.label')!.textContent ?? '';

function mountDropdown(value: string | null, onChange = vi.fn()): FhDropdownElement {
  const host = document.createElement('div');
  document.body.appendChild(host);
  render(
    html`<fh-dropdown aria-label="Agent" .value=${value} @change=${onChange}>
      <option value="cc">Claude</option>
      <option value="cx" disabled>Codex</option>
      <option value="oc">OpenCode</option>
      <option value="ag">Antigravity</option>
    </fh-dropdown>`,
    host,
  );
  return host.querySelector<FhDropdownElement>('fh-dropdown')!;
}

function mountCombobox(onInput = vi.fn(), onEnter = vi.fn()): HTMLInputElement {
  const host = document.createElement('div');
  document.body.appendChild(host);
  render(
    html`<fh-combobox>
      <input
        type="text"
        aria-label="Category"
        @input=${(ev: Event) => onInput((ev.currentTarget as HTMLInputElement).value)}
        @keydown=${(ev: KeyboardEvent) => {
          if (ev.key === 'Enter') onEnter();
        }}
      />
      <datalist>
        <option value="Asia/Shanghai"></option>
        <option value="Europe/Berlin"></option>
        <option value="America/Shanghai-ish">Fake</option>
        <option value="chan-1">Release room</option>
      </datalist>
    </fh-combobox>`,
    host,
  );
  return host.querySelector('input')!;
}

afterEach(async () => {
  listboxPopup(document).close();
  document.body.innerHTML = '';
  await Promise.resolve();
});

describe('placeListbox', () => {
  it('opens below, clamps into the viewport, and flips above when there is more room there', () => {
    const vp = { width: 400, height: 600 };
    expect(placeListbox({ left: 10, top: 100, bottom: 130 }, { width: 200, height: 150 }, vp)).toEqual({
      left: 10,
      top: 134,
      maxHeight: 320,
    });
    expect(placeListbox({ left: 350, top: 100, bottom: 130 }, { width: 200, height: 100 }, vp).left).toBe(192);
    const up = placeListbox({ left: 10, top: 500, bottom: 530 }, { width: 200, height: 300 }, vp);
    expect(up.top).toBe(500 - 4 - 300);
    expect(up.maxHeight).toBe(320);
    const cramped = placeListbox({ left: 10, top: 150, bottom: 180 }, { width: 200, height: 500 }, { width: 400, height: 420 });
    expect(cramped).toEqual({ left: 10, top: 184, maxHeight: 420 - 180 - 4 - 8 });
  });
});

describe('<fh-dropdown>', () => {
  it('shows the chosen option and behaves like a select for value and options', () => {
    const dd = mountDropdown('oc');
    expect(dd.value).toBe('oc');
    expect(label(dd)).toBe('OpenCode');
    expect(dd.selectedIndex).toBe(2);
    expect(dd.options.map((o) => o.value)).toEqual(['cc', 'cx', 'oc', 'ag']);
    expect(dd.getAttribute('role')).toBe('combobox');
    expect(dd.tabIndex).toBe(0);
    dd.value = 'nope';
    expect(dd.value).toBe('');
    expect(label(dd)).toBe('');
  });

  it('does not light a disabled placeholder as the active row; the arrows start from the top', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    host.innerHTML =
      '<fh-dropdown><option value="" selected disabled>harness default</option><option value="a">A</option></fh-dropdown>';
    const dd = host.querySelector<FhDropdownElement>('fh-dropdown')!;
    dd.click();
    expect(rows()[0]!.classList.contains('is-checked')).toBe(true);
    expect(dd.hasAttribute('aria-activedescendant')).toBe(false);
    key(dd, 'ArrowDown');
    expect(dd.getAttribute('aria-activedescendant')).toBe(rows()[1]!.id);
  });

  it('falls back to the option marked selected, then to the first usable one', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    host.innerHTML =
      '<fh-dropdown id="a"><option value="x" disabled>X</option><option value="y">Y</option></fh-dropdown>' +
      '<fh-dropdown id="b"><option value="p">P</option><option value="q" selected>Q</option></fh-dropdown>';
    expect((host.querySelector('#a') as FhDropdownElement).value).toBe('y');
    expect((host.querySelector('#b') as FhDropdownElement).value).toBe('q');
  });

  it('opens on click with the current row checked and picks with a click, firing change once', () => {
    const onChange = vi.fn();
    const dd = mountDropdown('cc', onChange);
    dd.click();
    expect(popup().hidden).toBe(false);
    expect(dd.getAttribute('aria-expanded')).toBe('true');
    expect(labels()).toEqual(['Claude', 'Codex', 'OpenCode', 'Antigravity']);
    expect(rows()[0]!.classList.contains('is-checked')).toBe(true);
    expect(rows()[1]!.getAttribute('aria-disabled')).toBe('true');
    rows()[1]!.click();
    expect(onChange).not.toHaveBeenCalled();
    rows()[3]!.click();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(dd.value).toBe('ag');
    expect(label(dd)).toBe('Antigravity');
    expect(popup().hidden).toBe(true);
    expect(dd.getAttribute('aria-expanded')).toBe('false');
    dd.click();
    rows()[3]!.click();
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('is driven from the keyboard: arrows skip disabled rows, typeahead jumps, Enter picks', () => {
    const onChange = vi.fn();
    const dd = mountDropdown('cc', onChange);
    expect(key(dd, 'ArrowDown').defaultPrevented).toBe(true);
    expect(dd.getAttribute('aria-activedescendant')).toBe(rows()[0]!.id);
    key(dd, 'ArrowDown');
    expect(dd.getAttribute('aria-activedescendant')).toBe(rows()[2]!.id);
    key(dd, 'a');
    expect(dd.getAttribute('aria-activedescendant')).toBe(rows()[3]!.id);
    key(dd, 'Enter');
    expect(dd.value).toBe('ag');
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(popup().hidden).toBe(true);
  });

  it('keeps Escape from reaching a dialog around it while the list is open', () => {
    const dd = mountDropdown('cc');
    const outer = vi.fn();
    key(dd, 'Enter');
    document.body.addEventListener('keydown', outer);
    key(dd, 'Escape');
    expect(popup().hidden).toBe(true);
    expect(outer).not.toHaveBeenCalled();
    key(dd, 'Escape');
    expect(outer).toHaveBeenCalledTimes(1);
  });

  it('does nothing while disabled and closes on a press outside', () => {
    const dd = mountDropdown('cc');
    dd.disabled = true;
    expect(dd.tabIndex).toBe(-1);
    dd.click();
    expect(popup().hidden).toBe(true);
    dd.disabled = false;
    dd.click();
    expect(popup().hidden).toBe(false);
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(popup().hidden).toBe(true);
  });

  it('follows options rewritten under it, as the sort select is', async () => {
    const dd = mountDropdown('cc');
    dd.innerHTML = '<option value="new">Newest</option><option value="old">Oldest</option>';
    dd.value = 'old';
    expect(label(dd)).toBe('Oldest');
    dd.querySelector('option[value="old"]')!.textContent = 'Oldest first';
    await Promise.resolve();
    expect(label(dd)).toBe('Oldest first');
  });
});

describe('<fh-combobox>', () => {
  it('filters as it is typed, prefixes first, matching the label too', () => {
    const items = [
      { value: 'Asia/Shanghai', label: 'Asia/Shanghai' },
      { value: 'shanghai-2', label: 'shanghai-2' },
      { value: 'chan-1', label: 'chan-1', detail: 'Release room' },
    ];
    expect(filterSuggestions(items, 'shang').map((i) => i.value)).toEqual(['shanghai-2', 'Asia/Shanghai']);
    expect(filterSuggestions(items, 'release').map((i) => i.value)).toEqual(['chan-1']);
    expect(filterSuggestions(items, '  ')).toHaveLength(3);
  });

  it('suggests while typing and lets free text stand: Enter with no row active is the field’s', () => {
    const onInput = vi.fn();
    const onEnter = vi.fn();
    const input = mountCombobox(onInput, onEnter);
    expect(input.getAttribute('role')).toBe('combobox');
    expect(input.style.paddingInlineEnd).toBe('26px');
    input.value = 'shang';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(labels()).toEqual(['Asia/Shanghai', 'America/Shanghai-ish']);
    expect(rows()[1]!.querySelector('.fh-dd-detail')!.textContent).toBe('Fake');
    key(input, 'Enter');
    expect(onEnter).toHaveBeenCalledTimes(1);
    expect(popup().hidden).toBe(true);
    expect(input.value).toBe('shang');
  });

  it('picks the active row on Enter without letting the field submit, and fills the input', () => {
    const onInput = vi.fn();
    const onEnter = vi.fn();
    const input = mountCombobox(onInput, onEnter);
    key(input, 'ArrowDown');
    expect(labels()).toHaveLength(4);
    key(input, 'ArrowDown');
    key(input, 'Enter');
    expect(onEnter).not.toHaveBeenCalled();
    expect(input.value).toBe('Europe/Berlin');
    expect(onInput).toHaveBeenLastCalledWith('Europe/Berlin');
    expect(popup().hidden).toBe(true);
    key(input, 'Enter');
    expect(onEnter).toHaveBeenCalledTimes(1);
  });

  it('opens on a click with every option when the text is one of them, and hides when nothing matches', () => {
    const input = mountCombobox();
    input.value = 'chan-1';
    input.click();
    expect(labels()).toHaveLength(4);
    expect(rows()[3]!.classList.contains('is-checked')).toBe(true);
    expect(input.getAttribute('aria-activedescendant')).toBe(rows()[3]!.id);
    rows()[0]!.click();
    expect(input.value).toBe('Asia/Shanghai');
    input.value = 'zzz';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(popup().hidden).toBe(true);
  });

  it('closes on Escape before anything around it sees the key', () => {
    const input = mountCombobox();
    const outer = vi.fn();
    document.body.addEventListener('keydown', outer);
    input.click();
    key(input, 'Escape');
    expect(popup().hidden).toBe(true);
    expect(outer).not.toHaveBeenCalled();
  });

  it('stays shut for a disabled field and drops its toggle with no options', async () => {
    const input = mountCombobox();
    input.disabled = true;
    input.click();
    expect(popup().hidden).toBe(true);
    const box = input.closest('fh-combobox')!;
    box.querySelector('datalist')!.innerHTML = '';
    await Promise.resolve();
    expect(box.hasAttribute('data-empty')).toBe(true);
    expect(input.style.paddingInlineEnd).toBe('');
  });
});
