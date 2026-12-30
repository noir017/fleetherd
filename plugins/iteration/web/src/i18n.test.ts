import assert from 'node:assert/strict';
import { test } from 'node:test';
import { failure } from './api.js';
import { extend, say, translator } from './i18n.js';

extend({ zh: { 'msg.test_sample': '第 {rev} 版没交结论' }, en: { 'msg.test_sample': 'no verdict on version {rev}' } });

test('a coded sentence is put in the page language; plain text is shown as it came', () => {
  const zh = translator('zh-CN');
  const en = translator('en');
  assert.equal(say(zh, { code: 'test_sample', params: { rev: 2 } }), '第 2 版没交结论');
  assert.equal(say(en, { code: 'test_sample', params: { rev: 2 } }), 'no verdict on version 2');
  assert.equal(say(zh, 'fatal: not a git repository'), 'fatal: not a git repository');
  assert.equal(say(zh, undefined), '');
});

test('a code the page does not know yet still says something readable, with its values', () => {
  const t = translator('zh-CN');
  assert.equal(say(t, { code: 'brand_new', params: { task: 'S01' } }), 'brand new (task: S01)');
  assert.equal(say(t, { code: 'brand_new' }), 'brand new');
});

test('a refused call is told in the page language when the plugin gives a code', () => {
  const t = translator('zh-CN');
  const err = Object.assign(new Error('no verdict on version 3'), { data: { reason: 'invalid', code: 'test_sample', params: { rev: 3 } } });
  assert.deepEqual(failure(err, t), { message: '第 3 版没交结论', reason: 'invalid' });
  assert.deepEqual(failure(new Error('socket closed'), t), { message: 'socket closed' });
});
