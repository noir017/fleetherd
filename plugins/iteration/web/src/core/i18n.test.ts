import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { FleetherdUI } from 'fleetherd-webview-sdk';
import '../i18n/lazy/create.js';
import { mountShell } from '../main.js';
import { formatActorLabel, formatShortTime } from './d2c-state.js';
import { isZhLocale, normalizeLocale, withLocale } from './i18n.js';
import { _resetRegistriesForTest, registerPage } from './registry.js';
import type { IterationSDK, PageContext } from './types.js';

const CJK_OR_FULLWIDTH_RE = /[\u3000-\u303F\u4E00-\u9FFF\uFF00-\uFFEF]/;

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out.sort();
}

test('no hardcoded CJK text or Chinese punctuation outside src/i18n/', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const webRoot = path.resolve(here, '..', '..');
  const srcRoot = path.join(webRoot, 'src');
  const i18nRoot = path.join(srcRoot, 'i18n') + path.sep;

  const offenders: string[] = [];
  for (const file of walkTsFiles(srcRoot)) {
    if (file.startsWith(i18nRoot)) continue;
    if (file.endsWith('.test.ts')) continue;
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    lines.forEach((line, idx) => {
      if (CJK_OR_FULLWIDTH_RE.test(line)) {
        const rel = path.relative(srcRoot, file);
        offenders.push(`${rel}:${idx + 1}: ${line.trim()}`);
      }
    });
  }

  assert.deepEqual(
    offenders,
    [],
    `Found hardcoded CJK text or Chinese punctuation outside src/i18n/:\n${offenders.join('\n')}`,
  );
});

test('normalizeLocale handles hyphen, underscore, and short zh tags', () => {
  assert.equal(normalizeLocale('zh'), 'zh-CN');
  assert.equal(normalizeLocale('zh-CN'), 'zh-CN');
  assert.equal(normalizeLocale('zh-Hans'), 'zh-CN');
  assert.equal(normalizeLocale('zh_CN'), 'zh-CN');
  assert.equal(normalizeLocale('zh_Hans_CN'), 'zh-CN');
  assert.equal(normalizeLocale('en'), 'en');
  assert.equal(normalizeLocale('en-US'), 'en');
  assert.equal(normalizeLocale(''), 'en');
  assert.equal(normalizeLocale(undefined), 'en');
});

test('d2c-state formatActorLabel and formatShortTime recognize all zh locale variants', () => {
  const ts = Date.UTC(2026, 5, 1, 10, 30, 0);
  const zhCnTime = formatShortTime(ts, 'zh-CN');
  assert.equal(formatShortTime(ts, 'zh'), zhCnTime);
  assert.equal(formatShortTime(ts, 'zh-Hans'), zhCnTime);
  assert.equal(formatShortTime(ts, 'zh_CN'), zhCnTime);

  const zhCnHuman = formatActorLabel('human:alice', 'zh-CN');
  const zhCnSys = formatActorLabel('', 'zh-CN');
  assert.equal(formatActorLabel('human:alice', 'zh'), zhCnHuman);
  assert.equal(formatActorLabel('human:alice', 'zh-Hans'), zhCnHuman);
  assert.equal(formatActorLabel('human:alice', 'zh_CN'), zhCnHuman);
  assert.equal(formatActorLabel('', 'zh'), zhCnSys);
  assert.equal(formatActorLabel('', 'zh_CN'), zhCnSys);
  assert.equal(formatActorLabel('human:alice', 'en'), 'Human (alice)');
  assert.equal(formatActorLabel('', 'en'), 'System');
});

test('en message bundles in src/i18n/ contain no CJK text or Chinese punctuation', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const i18nDir = path.resolve(here, '..', '..', 'src', 'i18n');
  const offenders: string[] = [];

  for (const file of walkTsFiles(i18nDir)) {
    const src = fs.readFileSync(file, 'utf8');
    const re = /\ben:\s*\{([\s\S]*?)\n\s*\},/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src)) !== null) {
      const body = m[1] ?? '';
      if (CJK_OR_FULLWIDTH_RE.test(body)) {
        offenders.push(path.basename(file));
      }
    }
  }

  assert.deepEqual(offenders, [], `Found CJK text/punctuation in en bundle: ${offenders.join(', ')}`);
});

test('mountShell keeps ctx.locale live and notifies active page on locale switch', async () => {
  _resetRegistriesForTest();
  let capturedCtx: PageContext | null = null;
  const seenLocales: string[] = [];
  const seenSeps: string[] = [];

  registerPage({
    id: 'locale-probe',
    order: 1,
    mount(ctx) {
      capturedCtx = ctx;
      seenLocales.push(ctx.locale);
      seenSeps.push(ctx.t('create.summaryAgentSep'));
      return {
        onLocaleChange() {
          seenLocales.push(ctx.locale);
          seenSeps.push(ctx.t('create.summaryAgentSep'));
        },
        dispose() {},
      };
    },
  });

  let currentLocale = 'en';
  const localeListeners = new Set<(l: string) => void>();
  const sdk = {
    get locale() {
      return currentLocale;
    },
    context: { plugin: 'iteration', view: 'iterations', instance: '1', locale: 'en', params: { page: 'locale-probe' } },
    on: () => () => {},
    onLocaleChange: (cb: (l: string) => void) => {
      localeListeners.add(cb);
      return () => localeListeners.delete(cb);
    },
    onVisibilityChange: () => () => {},
    onMissedEvents: () => () => {},
    onClose: () => () => {},
    onParamsChange: () => () => {},
    call: async () => ({}),
  } as unknown as IterationSDK;

  const ui = {
    createNotice: () => ({ el: {} }),
    html: (s: TemplateStringsArray) => s.join(''),
  } as unknown as FleetherdUI;

  const fakeEl = { replaceChildren() {} } as unknown as HTMLElement;
  await mountShell({ sdk, ui, pageHost: fakeEl, globalNoticeSlot: fakeEl });

  assert.ok(capturedCtx);
  assert.equal((capturedCtx as PageContext).locale, 'en');
  assert.equal(isZhLocale((capturedCtx as PageContext).locale), false);

  currentLocale = 'zh-CN';
  for (const cb of localeListeners) cb('zh-CN');
  assert.equal((capturedCtx as PageContext).locale, 'zh-CN');
  assert.equal(isZhLocale((capturedCtx as PageContext).locale), true);

  currentLocale = 'en';
  for (const cb of localeListeners) cb('en');
  assert.equal((capturedCtx as PageContext).locale, 'en');

  assert.deepEqual(seenLocales, ['en', 'zh-CN', 'en']);
  assert.deepEqual(seenSeps, [', ', '、', ', ']);
});

test('withLocale preserves live getters and updates static mock contexts', () => {
  let cur = 'en';
  const live = {
    get locale() {
      return cur;
    },
  };
  cur = 'zh-CN';
  assert.equal(withLocale(live, 'zh-CN'), live);

  const stat = { locale: 'en', extra: 1 };
  const updated = withLocale(stat, 'zh-CN');
  assert.equal(updated.locale, 'zh-CN');
  assert.equal(updated.extra, 1);
});
