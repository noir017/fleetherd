import assert from 'node:assert/strict';
import test from 'node:test';
import '../i18n/shell.js';
import { translate } from './i18n.js';
import { formatUsageBreakdown } from './format.js';
import { summarizeScopeCommands, type ScopeGrantView } from './d2c-state.js';

test('formatUsageBreakdown renders manager, worker, and reviewer tokens separately', () => {
  const tEn = (k: string, v?: Record<string, string | number>) => translate('en', k, v);
  const outEn = formatUsageBreakdown(
    {
      dayKey: '2026-12-29',
      managerTokens: 1500,
      workerTokens: 4000,
      reviewerTokens: 500,
      totalTokens: 6000,
      managerDailyLimit: 0,
      workerDailyLimit: 0,
    },
    tEn,
  );
  assert.equal(outEn, 'Mgr 1.5k · Exec 4.0k · Review 500');

  const tZh = (k: string, v?: Record<string, string | number>) => translate('zh-CN', k, v);
  const outZh = formatUsageBreakdown(
    {
      dayKey: '2026-12-29',
      managerTokens: 1500,
      workerTokens: 4000,
      reviewerTokens: 500,
      totalTokens: 6000,
      managerDailyLimit: 0,
      workerDailyLimit: 0,
    },
    tZh,
  );
  assert.ok(outZh.includes('1.5k'));
  assert.ok(outZh.includes('4.0k'));
  assert.ok(outZh.includes('500'));
  assert.equal(outZh.split(' · ').length, 3);
});

test('summarizeScopeCommands flattens resolved commands and falls back to commandHashes', () => {
  const base: ScopeGrantView = {
    grantId: 'g-1',
    host: 'local',
    roots: ['/repo'],
    agents: ['codex'],
    purposes: ['worker'],
    commands: { prepare: ['npm ci'], check: ['go test ./...'], post: [] },
    commandHashes: { prepare: ['aaaa11112222'], check: ['bbbb11112222'], post: [] },
    approvedBy: 'human',
    createdAt: 1,
    updatedAt: 1,
    active: true,
  };
  assert.deepEqual(summarizeScopeCommands(base), ['npm ci', 'go test ./...']);

  const hashOnly: ScopeGrantView = {
    ...base,
    commands: { prepare: [], check: [], post: [] },
  };
  assert.deepEqual(summarizeScopeCommands(hashOnly), ['hash:aaaa1111', 'hash:bbbb1111']);
});
