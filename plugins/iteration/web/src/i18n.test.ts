import assert from 'node:assert/strict';
import { test } from 'node:test';
import { failure } from './api.js';
import { CODES } from './codes.js';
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

test('every code the plugin lists has words in both languages, with the same values', () => {
  const zh = Object.keys(CODES.zh).filter((k) => k.startsWith('msg.')).sort();
  const en = Object.keys(CODES.en).filter((k) => k.startsWith('msg.')).sort();
  assert.deepEqual(zh, en);
  const vars = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  for (const k of zh) assert.deepEqual(vars(CODES.zh[k]!), vars(CODES.en[k]!), k);
});

test('an optional value picks its own wording; lists of codes and known values are worded too', () => {
  const zh = translator('zh-CN');
  const en = translator('en');
  assert.equal(say(zh, { code: 'no_version', params: { task: 't1', rev: 3 } }), '任务 t1 没有第 3 版');
  assert.equal(say(zh, { code: 'no_version', params: { task: 't1', rev: 3, current: 2 } }), '任务 t1 没有第 3 版，当前是第 2 版');
  assert.equal(say(en, { code: 'merge_conflict', params: { files: 'a.txt', error: 'CONFLICT', branch: 'iter/x/landing' } }), 'Merging onto the fallback branch iter/x/landing conflicts in a.txt: CONFLICT');
  assert.equal(say(zh, { code: 'merge_conflict', params: { files: 'a.txt', error: 'CONFLICT', unchanged: 1 } }), '执行者没有新提交，合并时 a.txt 仍有冲突：CONFLICT');
  assert.equal(say(en, { code: 'check_failed', params: { command: 'npm test', exit: 1, output: 'FAIL', unchanged: 1 } }), 'Worker left no new commits; pre-merge check "npm test" still failed (exit 1): FAIL');
  assert.equal(say(zh, { code: 'gaps', params: { gaps: 'no_commits,uncommitted_changes' } }), '要你定：没有新提交、工作树有没提交的改动');
  assert.equal(say(zh, { code: 'busy_phase', params: { task: 't2', phase: 'review' } }), '任务 t2 正处于「验收中」，这一步结束后再退回');
  assert.equal(say(en, { code: 'busy_phase', params: { task: 't2', phase: 'review' } }), 'Task t2 is review now; send it back once that is done');
  assert.equal(say(zh, { code: 'git_refused', params: { error: 'fatal: bad object' } }), 'git 或网关拒绝了：fatal: bad object');
  assert.equal(say(zh, { code: 'turn_failed' }), '这一轮失败了');
  assert.equal(say(en, { code: 'turn_failed', params: { error: 'quota exceeded' } }), 'The turn failed: quota exceeded');
});
