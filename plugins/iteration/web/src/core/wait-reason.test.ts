import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import '../i18n/wait.js';
import { translate } from './i18n.js';
import { dedupeWaitReasons, waitReasonText } from './wait-reason.js';

function collectMatches(filePath: string, re: RegExp): string[] {
  const content = fs.readFileSync(filePath, 'utf8');
  const out: string[] = [];
  for (const m of content.matchAll(re)) {
    if (m[1]) out.push(m[1]);
  }
  return out;
}

function collectGoReasonCodes(): string[] {
  const internalDir = path.resolve(process.cwd(), '..', 'internal');
  const codes = new Set<string>();

  // 1. waiting_human_* and unknown_external_* across all non-test Go files
  const grepOut = execFileSync(
    'grep',
    ['-rhoE', '--include=*.go', '--exclude=*_test.go', '"(waiting_human|unknown_external)_[a-z_]*[a-z]"', internalDir],
    { encoding: 'utf8' },
  );
  for (const line of grepOut.split('\n').filter(Boolean)) {
    const code = line.slice(1, -1);
    if (code !== 'waiting_human_reconcile') codes.add(code);
  }

  // 2. Acceptance trigger codes (policy.go) and wait reasons (manager.go)
  for (const c of collectMatches(path.join(internalDir, 'acceptance/policy.go'), /\bCode:\s*"([a-z][a-z0-9_]+)"/g)) {
    codes.add(c);
  }
  for (const c of collectMatches(path.join(internalDir, 'acceptance/manager.go'), /\bWaitReason:\s*"([a-z][a-z0-9_]+)(?::|")/g)) {
    codes.add(c);
  }

  // 3. Permission wait reasons (permissions/types.go)
  for (const c of collectMatches(path.join(internalDir, 'permissions/types.go'), /\bWaitReason[A-Za-z0-9_]*\s*=\s*"([a-z][a-z0-9_]+)"/g)) {
    codes.add(c);
  }

  // 4. Limits and runprofile codes (limits/types.go, runprofile/types.go)
  for (const c of collectMatches(path.join(internalDir, 'limits/types.go'), /\bCode[A-Za-z0-9_]*\s*=\s*"([a-z][a-z0-9_]+)"/g)) {
    codes.add(c);
  }
  for (const c of collectMatches(path.join(internalDir, 'runprofile/types.go'), /\bStopReason[A-Za-z0-9_]*\s*=\s*"([a-z][a-z0-9_]+)"/g)) {
    codes.add(c);
  }

  // 5. Execution/verification outcome codes handled in recovery_steps.go
  const recSteps = fs.readFileSync(path.join(internalDir, 'app/recovery_steps.go'), 'utf8');
  for (const m of recSteps.matchAll(/case\s+([^\n:]+):/g)) {
    for (const q of m[1]!.matchAll(/"([a-z][a-z0-9_]+)"/g)) {
      codes.add(q[1]!);
    }
  }
  for (const extra of ['verification_rejected', 'verdict_rejected', 'human_terminated', 'scope_grant_revoked', 'scope_grant_missing', 'no_available_worker', 'no_available_reviewer']) {
    codes.add(extra);
  }

  return [...codes].sort();
}

// Every Go-side reason code must have both English and Chinese human-readable text.
test('every Go reason code has en and zh-CN human-readable text', () => {
  const codes = collectGoReasonCodes();
  assert.ok(codes.length >= 45, `expected >= 45 Go reason codes, only found ${codes.length}`);
  for (const code of codes) {
    for (const locale of ['en', 'zh-CN'] as const) {
      const t = (key: string, vars?: Record<string, string | number>) => translate(locale, key, vars);
      const direct = translate(locale, `wait.${code}`);
      assert.notEqual(direct, `wait.${code}`, `missing wait.${code} in ${locale}`);
      const text = waitReasonText(code, t);
      assert.notEqual(text, code, `${code} leaked raw code in ${locale}`);
      assert.equal(/[\u4e00-\u9fff]/.test(text), locale === 'zh-CN', `${code} in ${locale}: ${text}`);
    }
  }
});

test('unrecognized internal codes fall back to generic human text without leaking the code', () => {
  for (const locale of ['en', 'zh-CN'] as const) {
    const t = (key: string, vars?: Record<string, string | number>) => translate(locale, key, vars);
    const unknown = translate(locale, 'wait.unknown');
    assert.equal(waitReasonText('waiting_human_something_new', t), unknown);
    assert.equal(waitReasonText('future_internal_code', t), unknown);
    assert.equal(waitReasonText('future_internal_code: raw detail', t), unknown);
    assert.ok(!waitReasonText('future_internal_code', t).includes('future_internal_code'));
  }
});

test('composite acceptance strings translate cleanly and dedupe without repeating', () => {
  const tZh = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);
  const tEn = (key: string, vars?: Record<string, string | number>) => translate('en', key, vars);

  assert.equal(
    waitReasonText('human_marked: human marked this task as requiring confirmation', tZh),
    translate('zh-CN', 'wait.human_marked'),
  );
  assert.equal(
    waitReasonText('awaiting_human_accept: human_marked: human marked this task as requiring confirmation', tZh),
    translate('zh-CN', 'wait.human_marked'),
  );
  assert.equal(
    waitReasonText('human_marked: 请核对接口', tZh),
    '已标记为需要你人工确认：请核对接口',
  );
  assert.equal(
    waitReasonText('path_requires_human: touched restricted paths: src/auth.ts (src/auth*)', tZh),
    '改动了需要人工确认的文件路径：src/auth.ts (src/auth*)',
  );
  assert.equal(
    waitReasonText('turn_stopped', tEn),
    translate('en', 'wait.turn_stopped'),
  );
  assert.equal(
    waitReasonText('worker_reported_failure', tZh),
    translate('zh-CN', 'wait.worker_reported_failure'),
  );

  const deduped = dedupeWaitReasons(
    [
      'human_marked: human marked this task as requiring confirmation',
      'awaiting_human_accept: human_marked: human marked this task as requiring confirmation',
      'human marked this task as requiring confirmation',
    ],
    tZh,
  );
  assert.deepEqual(deduped, [translate('zh-CN', 'wait.human_marked')]);
});

test('natural-language prose from humans or agents is preserved as-is', () => {
  const tZh = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);
  assert.equal(waitReasonText('请补上配置文件，或告诉我在哪', tZh), '请补上配置文件，或告诉我在哪');
  assert.equal(waitReasonText('Needs API key decision', tZh), 'Needs API key decision');
});

test('what the plugin writes into a block report beside its code is not shown', () => {
  const go = fs.readFileSync(path.resolve(process.cwd(), '..', 'internal/rework/manager.go'), 'utf8');
  const said = [...go.matchAll(/"waiting_human_[a-z_]+", (?:fmt\.Sprintf\()?"([^"]+)"|decisionNeeded = "([^"]+)"/g)].map((m) => m[1] ?? m[2]!);
  assert.ok(said.length >= 6, `only found ${said.length}`);
  const t = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);
  for (const sentence of said) {
    assert.deepEqual(dedupeWaitReasons(['waiting_human_no_manager', `要 10 个字还是 20 个字 · ${sentence}`], t), [
      waitReasonText('waiting_human_no_manager', t),
      '要 10 个字还是 20 个字',
    ]);
  }
});
