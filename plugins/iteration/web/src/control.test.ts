import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FleetherdUI } from 'fleetherd-webview-sdk';
import type { Summary } from './api.js';
import { control, controlMenu, pauseMenu } from './control.js';
import type { Ctx } from './dom.js';
import { translator } from './i18n.js';

const ui = {
  icon: (name: string) => `<icon:${name}>`,
  showToast: () => {},
  openConfirmDialog: async () => true,
} as unknown as FleetherdUI;

const running: Summary = {
  id: 'it-1',
  title: 'Demo',
  state: 'running',
  host: 'local',
  workspace: 'worktree',
  root: '/repo',
  concurrency: 2,
  verification: 'none',
  acceptance: 'auto',
  counts: { total: 2, working: 2, waiting: 0, queued: 0, done: 0 },
  createdAt: 1,
  updatedAt: 1,
  actions: ['pause', 'pause_now', 'terminate'],
};

const pairs = (entries: ReturnType<typeof controlMenu>) =>
  entries.filter((e): e is Extract<typeof e, { readonly id: string }> => 'id' in e).map((e) => [e.id, e.label]);

test('pause controls offer both graceful pause and pause-now in sidebar and page menus (zh & en)', () => {
  const zh = translator('zh-CN');
  const en = translator('en-US');

  assert.deepEqual(pairs(controlMenu(ui, zh, running)), [
    ['pause', '做完手上的再停'],
    ['pause_now', '立即暂停'],
    ['terminate', '终止'],
  ]);
  assert.deepEqual(pairs(controlMenu(ui, en, running)), [
    ['pause', 'Pause after current'],
    ['pause_now', 'Pause now'],
    ['terminate', 'End'],
  ]);
  assert.deepEqual(pairs(pauseMenu(ui, zh, running)), [
    ['pause', '做完手上的再停'],
    ['pause_now', '立即暂停'],
  ]);
  assert.deepEqual(pairs(pauseMenu(ui, en, running)), [
    ['pause', 'Pause after current'],
    ['pause_now', 'Pause now'],
  ]);
});

test('pause_now sends now: true while graceful pause omits now', async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const ctx = {
    ui,
    t: translator('en-US'),
    api: {
      call: async (method: string, params: Record<string, unknown>) => {
        calls.push({ method, params });
        return { iteration: { ...running, state: 'paused' }, tasks: [], needs: 0 };
      },
      has: () => true,
    },
  } as unknown as Ctx;

  await control(ctx, running, 'pause_now');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.method, 'ui.iteration.pause');
  assert.equal(calls[0]!.params.iteration, 'it-1');
  assert.equal(calls[0]!.params.now, true);

  await control(ctx, running, 'pause');
  assert.equal(calls.length, 2);
  assert.equal(calls[1]!.method, 'ui.iteration.pause');
  assert.equal(calls[1]!.params.iteration, 'it-1');
  assert.equal('now' in calls[1]!.params, false);
});

