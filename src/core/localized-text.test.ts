import { describe, expect, it } from 'vitest';
import {
  defaultLocalizedText,
  isLocalizedText,
  isValidLocaleKey,
  resolveLocalizedText,
  sameLocalizedText,
} from './localized-text.js';

describe('localized-text', () => {
  it('returns plain strings unchanged across locales', () => {
    expect(defaultLocalizedText('Iterations')).toBe('Iterations');
    expect(resolveLocalizedText('Iterations', 'zh-CN')).toBe('Iterations');
    expect(resolveLocalizedText('Iterations', 'en')).toBe('Iterations');
    expect(resolveLocalizedText('Iterations')).toBe('Iterations');
  });

  it('resolves exact locale, case-insensitive locale, parent language, and default fallback', () => {
    const text = { default: 'Iterations', 'zh-CN': '迭代', ja: 'イテレーション' };
    expect(resolveLocalizedText(text, 'zh-CN')).toBe('迭代');
    expect(resolveLocalizedText(text, 'zh-cn')).toBe('迭代');
    expect(resolveLocalizedText(text, 'zh_CN')).toBe('迭代');
    expect(resolveLocalizedText(text, 'ja-JP')).toBe('イテレーション');
    expect(resolveLocalizedText(text, 'en')).toBe('Iterations');
    expect(resolveLocalizedText(text, 'fr-FR')).toBe('Iterations');
    expect(resolveLocalizedText(text)).toBe('Iterations');
    expect(defaultLocalizedText(text)).toBe('Iterations');
  });

  it('falls back from regional locale to base language before default', () => {
    const text = { default: 'Iterations', zh: '迭代' };
    expect(resolveLocalizedText(text, 'zh-CN')).toBe('迭代');
    expect(resolveLocalizedText(text, 'zh-Hans-CN')).toBe('迭代');
    expect(resolveLocalizedText(text, 'en')).toBe('Iterations');
  });

  it('validates locale keys and localized text shapes', () => {
    expect(isValidLocaleKey('default')).toBe(true);
    expect(isValidLocaleKey('en')).toBe(true);
    expect(isValidLocaleKey('zh-CN')).toBe(true);
    expect(isValidLocaleKey('zh-Hans')).toBe(true);
    expect(isValidLocaleKey('zh_CN')).toBe(false);
    expect(isValidLocaleKey('')).toBe(false);
    expect(isValidLocaleKey('en US')).toBe(false);
    expect(isValidLocaleKey('123')).toBe(false);
    expect(isValidLocaleKey('__proto__')).toBe(false);

    expect(isLocalizedText('Iterations')).toBe(true);
    expect(isLocalizedText({ default: 'Iterations', 'zh-CN': '迭代' })).toBe(true);
    expect(isLocalizedText('')).toBe(false);
    expect(isLocalizedText('   ')).toBe(false);
    expect(isLocalizedText({})).toBe(false);
    expect(isLocalizedText({ 'zh-CN': '迭代' })).toBe(false);
    expect(isLocalizedText({ default: '' })).toBe(false);
    expect(isLocalizedText({ default: 'ok', 'bad key': 'x' })).toBe(false);
    expect(isLocalizedText(['Iterations'])).toBe(false);
    expect(isLocalizedText(42)).toBe(false);
  });

  it('compares localized text values structurally', () => {
    expect(sameLocalizedText('a', 'a')).toBe(true);
    expect(sameLocalizedText('a', 'b')).toBe(false);
    expect(sameLocalizedText('a', { default: 'a' })).toBe(false);
    expect(
      sameLocalizedText(
        { default: 'Iterations', 'zh-CN': '迭代' },
        { default: 'Iterations', 'zh-CN': '迭代' },
      ),
    ).toBe(true);
    expect(
      sameLocalizedText(
        { default: 'Iterations', 'zh-CN': '迭代' },
        { default: 'Iterations', 'zh-CN': '迭代任务' },
      ),
    ).toBe(false);
  });
});
