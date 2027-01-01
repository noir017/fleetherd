import assert from 'node:assert/strict';
import test from 'node:test';
import {
  defaultLocalizedText,
  isValidLocaleKey,
  resolveLocalizedText,
  type DynamicEntryItem,
} from '../src/index.js';

test('resolveLocalizedText handles plain strings, exact/subtag matches, and default fallback', () => {
  assert.equal(resolveLocalizedText('Board', 'zh-CN'), 'Board');
  const map = { default: 'Board', 'zh-CN': '看板', fr: 'Tableau' };
  assert.equal(resolveLocalizedText(map, 'zh-CN'), '看板');
  assert.equal(resolveLocalizedText(map, 'zh_cn'), '看板');
  assert.equal(resolveLocalizedText(map, 'fr-CA'), 'Tableau');
  assert.equal(resolveLocalizedText(map, 'ja'), 'Board');
  assert.equal(defaultLocalizedText(map), 'Board');
});

test('isValidLocaleKey validates default and BCP-47 tags', () => {
  assert.equal(isValidLocaleKey('default'), true);
  assert.equal(isValidLocaleKey('zh-CN'), true);
  assert.equal(isValidLocaleKey('zh_CN'), false);
  assert.equal(isValidLocaleKey('__proto__'), false);
});

test('DynamicEntryItem accepts both plain string and localized object titles', () => {
  const plain: DynamicEntryItem = { id: 'nav', visible: true, title: 'Board' };
  const localized: DynamicEntryItem = {
    id: 'nav',
    visible: true,
    title: { default: 'Board', 'zh-CN': '看板' },
  };
  assert.equal(plain.title, 'Board');
  assert.deepEqual(localized.title, { default: 'Board', 'zh-CN': '看板' });
});
