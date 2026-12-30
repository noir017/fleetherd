// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { getTheme, onThemeChange, setTheme, STORAGE_KEY } from './theme.js';

describe('webui client theme setup reset', () => {
  const leaked = vi.fn();

  it('leaves a dirty theme, storage entry, and listener behind', () => {
    const before = leaked.mock.calls.length;
    onThemeChange(leaked);
    expect(setTheme('dark')).toBe('dark');
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('dark');
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(leaked).toHaveBeenCalledTimes(before + 1);
  });

  it('starts the next test clean so the same theme fires a fresh listener without hitting the old one', () => {
    const before = leaked.mock.calls.length;
    expect(getTheme()).toBe('system');
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(document.documentElement.dataset.theme).toBeUndefined();

    const fresh = vi.fn();
    onThemeChange(fresh);
    setTheme('dark');
    expect(fresh).toHaveBeenCalledWith('dark');
    expect(leaked).toHaveBeenCalledTimes(before);
  });
});
