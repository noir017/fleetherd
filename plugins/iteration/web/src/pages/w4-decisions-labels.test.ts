import assert from 'node:assert/strict';
import test from 'node:test';

import '../i18n/board.js';
import '../i18n/wait.js';
import { translate } from '../core/i18n.js';
import type { PendingDecisionItem } from '../core/d2c-state.js';
import { waitingKindLabel } from '../tabs/board/labels.js';
import { whyLines } from './decisions.js';

const tZh = (key: string, vars?: Record<string, string | number>): string => translate('zh-CN', key, vars);
const tEn = (key: string, vars?: Record<string, string | number>): string => translate('en', key, vars);

test('whyLines includes blocked item detail even when waitCode is set', () => {
  const item: PendingDecisionItem = {
    id: 'blocked:it1:t1',
    kind: 'blocked',
    iterationId: 'it1',
    iterationTitle: 'Iter 1',
    taskId: 't1',
    taskTitle: 'Write FAQ',
    summary: 'Choose tone',
    waitCode: 'waiting_human_no_manager',
    detail: 'Pick formal or casual tone',
    canInline: true,
    createdAt: 1,
  };
  const lines = whyLines(item, tZh);
  assert.ok(lines.some((l) => l.includes('Pick formal or casual tone')), `missing detail in ${JSON.stringify(lines)}`);
  assert.ok(lines.some((l) => l.includes('Choose tone')), `missing summary in ${JSON.stringify(lines)}`);
  assert.ok(lines.length >= 2, `expected waitCode + detail lines, got ${JSON.stringify(lines)}`);
});

test('waitingKindLabel does not mislabel blocked or empty kind as waitingAccept', () => {
  assert.equal(waitingKindLabel('blocked', tZh), '已受阻，等你决定');
  assert.equal(waitingKindLabel('blocked', tEn), 'Blocked, waiting for your decision');
  assert.equal(waitingKindLabel('', tZh), '');
  assert.equal(waitingKindLabel(undefined, tZh), '');
  assert.equal(waitingKindLabel('accept', tZh), '需要你确认验收');
});
