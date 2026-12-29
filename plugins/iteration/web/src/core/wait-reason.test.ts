import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';

import '../i18n/wait.js';
import { translate } from './i18n.js';
import { waitReasonText } from './wait-reason.js';

// The codes are the plugin's (Go); each one the person may be shown needs words in both languages.
test('every code that waits for the person has words for it', () => {
  const src = path.resolve(process.cwd(), '..', 'internal');
  const out = execFileSync('grep', ['-rhoE', '--include=*.go', '--exclude=*_test.go', '"(waiting_human|unknown_external)_[a-z_]*[a-z]"', src], { encoding: 'utf8' });
  const codes = [...new Set(out.split('\n').filter(Boolean).map((l) => l.slice(1, -1)))]
    // a recovery state, never a task's wait reason
    .filter((c) => c !== 'waiting_human_reconcile');
  assert.ok(codes.length > 10, `only found ${codes.length}`);
  for (const code of codes) {
    for (const locale of ['en', 'zh-CN']) {
      const text = waitReasonText(code, (key, vars) => translate(locale, key, vars));
      assert.notEqual(text, code, `${code} has no words in ${locale}`);
      assert.equal(/[\u4e00-\u9fff]/.test(text), locale === 'zh-CN', `${code} in ${locale}: ${text}`);
    }
  }
});

test('one that is unknown is shown as it is', () => {
  assert.equal(waitReasonText('waiting_human_something_new', (k) => k), 'waiting_human_something_new');
});
