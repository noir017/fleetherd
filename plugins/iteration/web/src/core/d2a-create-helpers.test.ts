import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyTemplateDefaultsToExtras,
  buildD2aPayloadFragment,
  defaultD2aExtras,
  describeTemplateSwitchChanges,
  type D2aTemplateMeta,
} from './d2a-create-helpers.js';

const goalTpl: D2aTemplateMeta = {
  id: 'goal',
  enabled: true,
  comingSoon: false,
  requiresManager: true,
  sources: { manual: true, goalDecompose: true },
  stop: { whenGoalAchieved: true, whenLimitsReached: true, onNewTaskAfterStop: 'queue_pending' },
  limits: { timezone: 'UTC', maxTasks: 0 },
};

const exploreTpl: D2aTemplateMeta = {
  id: 'explore',
  enabled: true,
  comingSoon: false,
  requiresManager: true,
  sources: { manual: true, explore: true, exploreMinReadyTasks: 2, exploreBatchSize: 3 },
  stop: { whenExploreExhausted: true, exploreMaxEmptyPasses: 1, whenLimitsReached: true, onNewTaskAfterStop: 'queue_pending' },
  limits: { timezone: 'UTC', maxTasks: 20 },
};

test('d2a-create-helpers describes changed fields when switching templates and preserves custom criteria', () => {
  const extras = defaultD2aExtras(goalTpl);
  extras.sources.goalCriteria = 'All tests green';
  extras.exploreForbiddenText = 'deploy/**\nsecrets/**';

  const t = (k: string, vars?: Record<string, string | number>) =>
    vars ? `${k}:${JSON.stringify(vars)}` : k;
  const changes = describeTemplateSwitchChanges(extras, exploreTpl, t);
  assert.ok(changes.includes('d2a.switchFieldSources'));
  assert.ok(changes.includes('d2a.switchFieldStop'));
  assert.ok(changes.some((c) => c.includes('d2a.switchFieldMaxTasks')));

  applyTemplateDefaultsToExtras(extras, exploreTpl);
  assert.equal(extras.sources.explore, true);
  assert.equal(extras.sources.goalDecompose, false);
  assert.equal(extras.maxTasks, 20);
  assert.equal(extras.sources.goalCriteria, 'All tests green');
  const payload = buildD2aPayloadFragment(extras);
  assert.deepEqual(payload.sources.exploreForbiddenScopes, ['deploy/**', 'secrets/**']);
});

test('mobile media queries keep interactive controls at least 40px tall', () => {
  const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
  const css = fs.readFileSync(path.join(srcDir, 'styles.css'), 'utf8');
  const mobile = css.slice(css.search(/@media\s*\(max-width:\s*640px\)/));
  assert.match(mobile, /\.iter-page \.fh-btn\s*\{[^}]*min-height:\s*40px/);
  assert.match(mobile, /\.iter-tabbar \.fh-tab-btn\s*\{[^}]*min-height:\s*44px/);
  assert.match(mobile, /\.iter-small\s*\{[^}]*min-height:\s*40px/);
  assert.match(mobile, /\.iter-fold > summary\s*\{[^}]*min-height:\s*40px/);
  assert.match(mobile, /\.iter-check-row\s*\{[^}]*min-height:\s*40px/);
});

test('every style rule starts from an iter- class, so the pages touch nothing else of the gateway page', () => {
  const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
  const css = fs.readFileSync(path.join(srcDir, 'styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const selectors = [...css.matchAll(/([^{}]+)\{/g)]
    .map((m) => m[1]!.trim())
    .filter((sel) => sel && !sel.startsWith('@'))
    .flatMap((sel) => sel.split(',').map((x) => x.trim()));
  const loose = selectors.filter((sel) => !/^(\.iter-|body:has\(> \.iter-app\))/.test(sel));
  assert.deepEqual(loose, []);
});
