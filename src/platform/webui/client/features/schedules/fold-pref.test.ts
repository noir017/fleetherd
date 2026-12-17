// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setLocale } from '../../i18n/index.js';
import {
  createFoldPrefSection,
  DEFAULT_FOLD_BELOW,
  onDidChangeFoldPref,
  parseFoldBelow,
  readFoldBelow,
  writeFoldBelow,
} from './fold-pref.js';

function memoryStorage() {
  const data = new Map<string, unknown>();
  return {
    get: <T,>(k: string) => data.get(k) as T | undefined,
    set: (k: string, v: unknown) => {
      data.set(k, v);
    },
  };
}

describe('features/schedules fold-pref', () => {
  afterEach(() => {
    setLocale('en');
    document.body.innerHTML = '';
  });

  it('defaults to folding below 0, and keeps a number or off', () => {
    const storage = memoryStorage();
    expect(readFoldBelow(storage)).toBe(DEFAULT_FOLD_BELOW);
    writeFoldBelow(storage, -2);
    expect(readFoldBelow(storage)).toBe(-2);
    writeFoldBelow(storage, null);
    expect(readFoldBelow(storage)).toBeNull();
    storage.set('sess_fold_below', 'junk');
    expect(readFoldBelow(storage)).toBe(DEFAULT_FOLD_BELOW);
  });

  it('parses only whole numbers', () => {
    expect(parseFoldBelow(' -1 ')).toBe(-1);
    expect(parseFoldBelow('+3')).toBe(3);
    expect(parseFoldBelow('')).toBeNull();
    expect(parseFoldBelow('0.5')).toBeNull();
  });

  it('renders a device section whose switch and number write the threshold and tell the list', () => {
    const storage = memoryStorage();
    const changed = vi.fn();
    const sub = onDidChangeFoldPref(document, changed);
    const section = createFoldPrefSection({ storage });
    expect(section.scope).toBe('device');
    const panel = section.component();
    document.body.appendChild(panel.element);
    panel.init(undefined, undefined as never);

    const input = panel.element.querySelector<HTMLInputElement>('#fh-pref-sched-fold-below')!;
    expect(input.value).toBe('0');
    input.value = '-3';
    input.dispatchEvent(new Event('change'));
    expect(readFoldBelow(storage)).toBe(-3);
    expect(changed).toHaveBeenCalledTimes(1);

    input.value = 'soon';
    input.dispatchEvent(new Event('change'));
    expect(readFoldBelow(storage)).toBe(-3);
    expect(panel.element.textContent).toContain('Enter a whole number');

    panel.element.querySelector<HTMLButtonElement>('#fh-pref-sched-fold')!.click();
    expect(readFoldBelow(storage)).toBeNull();
    expect(panel.element.querySelector<HTMLInputElement>('#fh-pref-sched-fold-below')!.disabled).toBe(true);
    panel.element.querySelector<HTMLButtonElement>('#fh-pref-sched-fold')!.click();
    expect(readFoldBelow(storage)).toBe(0);

    sub.dispose();
    panel.dispose();
  });
});
