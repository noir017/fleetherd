import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import type { FleetherdUI, WebviewClient } from 'fleetherd-webview-sdk';
import type { Board } from './api.js';

let plan: typeof import('./plan.js');
let api: typeof import('./api.js');
let i18n: typeof import('./i18n.js');
let lit: typeof import('lit-html');

before(async () => {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><body></body>');
  const g = globalThis as Record<string, unknown>;
  for (const k of ['window', 'document', 'Node', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'Event', 'MouseEvent', 'KeyboardEvent', 'DocumentFragment', 'Element', 'Comment', 'Text']) {
    g[k] = k === 'window' ? dom.window : (dom.window as unknown as Record<string, unknown>)[k];
  }
  lit = await import('lit-html');
  api = await import('./api.js');
  i18n = await import('./i18n.js');
  plan = await import('./plan.js');
});

function fakeUi(): FleetherdUI {
  const { html, nothing, render } = lit;
  return {
    html,
    nothing,
    render,
    showToast: () => ({ el: document.createElement('div'), dismiss() {}, dispose() {} }),
  } as unknown as FleetherdUI;
}

const flush = () => new Promise((r) => setTimeout(r, 0));

interface GoalConfig {
  readonly direction?: string;
  readonly goalCriteria?: string;
  readonly constraints?: string;
  readonly method?: string;
}

function makeBoard(seq = 1): Board {
  return {
    seq,
    iteration: {
      id: 'i1',
      title: 'Iter 1',
      state: 'running',
      host: 'local',
      root: '/r',
      concurrency: 1,
      verification: 'none',
      acceptance: 'all',
      counts: { total: 0, working: 0, waiting: 0, queued: 0, done: 0 },
      createdAt: 0,
      updatedAt: 0,
    },
    tasks: [],
  };
}

function mountPlan(config: GoalConfig, locale: 'en' | 'zh-CN' = 'en') {
  let currentConfig = config;
  const client = {
    call: async (method: string) => {
      if (method === 'ui.iteration.settings.get') {
        return { revision: 1, config: currentConfig };
      }
      return {};
    },
  } as unknown as WebviewClient;
  const board = makeBoard(1);
  const ctx = {
    client,
    ui: fakeUi(),
    api: new api.Api(client),
    t: i18n.translator(locale),
    locale,
    openIteration() {},
    openCreate() {},
    openDecisions() {},
  };
  const host = document.createElement('div');
  document.body.replaceChildren(host);
  const part = plan.mount(
    {
      ctx,
      iteration: 'i1',
      board: () => board,
      reload() {},
      applied() {},
    },
    host,
  );
  return {
    host,
    part,
    setConfig(next: GoalConfig) {
      currentConfig = next;
    },
  };
}

function goalSection(host: HTMLElement): { subs: string[]; values: string[]; muted: string } {
  const sect = host.querySelector('.itp-sect');
  assert.ok(sect, 'expected goal section');
  const subs = [...sect.querySelectorAll('.itp-sub')].map((el) => el.textContent ?? '');
  const values = [...sect.querySelectorAll('.itp-pre-wrap')].map((el) => el.textContent ?? '');
  const muted = sect.querySelector('.itp-muted')?.textContent ?? '';
  return { subs, values, muted };
}

test('plan goal section renders all four fields when set (en and zh)', async () => {
  const cfg: GoalConfig = {
    direction: 'Ship reliability fixes',
    goalCriteria: 'Zero flaky tests across 10 runs',
    constraints: 'Do not touch remote Go code',
    method: 'Fix one issue per commit',
  };

  const en = mountPlan(cfg, 'en');
  await flush();
  assert.deepEqual(goalSection(en.host), {
    subs: ['Direction', 'Completion criteria', 'Constraints', 'Method'],
    values: [
      'Ship reliability fixes',
      'Zero flaky tests across 10 runs',
      'Do not touch remote Go code',
      'Fix one issue per commit',
    ],
    muted: '',
  });

  const zh = mountPlan(cfg, 'zh-CN');
  await flush();
  assert.deepEqual(goalSection(zh.host), {
    subs: ['方向', '完成条件', '约束与边界', '做法'],
    values: [
      'Ship reliability fixes',
      'Zero flaky tests across 10 runs',
      'Do not touch remote Go code',
      'Fix one issue per commit',
    ],
    muted: '',
  });
});

test('plan goal section renders each of the four fields individually and hides the unset ones', async () => {
  const cases: readonly { config: GoalConfig; sub: string; value: string }[] = [
    { config: { direction: 'Only direction' }, sub: 'Direction', value: 'Only direction' },
    { config: { goalCriteria: 'Only criteria' }, sub: 'Completion criteria', value: 'Only criteria' },
    { config: { constraints: 'Only constraints' }, sub: 'Constraints', value: 'Only constraints' },
    { config: { method: 'Only method' }, sub: 'Method', value: 'Only method' },
  ];

  for (const c of cases) {
    const { host } = mountPlan(c.config, 'en');
    await flush();
    assert.deepEqual(goalSection(host), {
      subs: [c.sub],
      values: [c.value],
      muted: '',
    });
  }
});

test('plan goal section hides empty or whitespace-only fields and shows empty state when all four are blank', async () => {
  const partial = mountPlan(
    {
      direction: '   \n ',
      goalCriteria: 'Criteria is set',
      constraints: '',
      method: '  ',
    },
    'zh-CN',
  );
  await flush();
  assert.deepEqual(goalSection(partial.host), {
    subs: ['完成条件'],
    values: ['Criteria is set'],
    muted: '',
  });

  const emptyEn = mountPlan({ direction: '', goalCriteria: '  ', constraints: '\n', method: undefined }, 'en');
  await flush();
  const emptyEnSect = goalSection(emptyEn.host);
  assert.deepEqual(emptyEnSect.subs, []);
  assert.deepEqual(emptyEnSect.values, []);
  assert.ok(emptyEnSect.muted.length > 0, 'expected non-empty muted message in en');

  const emptyZh = mountPlan({}, 'zh-CN');
  await flush();
  const emptyZhSect = goalSection(emptyZh.host);
  assert.deepEqual(emptyZhSect.subs, []);
  assert.deepEqual(emptyZhSect.values, []);
  assert.ok(emptyZhSect.muted.length > 0, 'expected non-empty muted message in zh');
});

test('plan goal section updates when settings change on a new board seq', async () => {
  const mounted = mountPlan({ direction: 'Initial' }, 'en');
  await flush();
  assert.deepEqual(goalSection(mounted.host).subs, ['Direction']);

  mounted.setConfig({ goalCriteria: 'Updated criteria', constraints: 'Updated constraints' });
  mounted.part.update(makeBoard(2));
  await flush();
  assert.deepEqual(goalSection(mounted.host), {
    subs: ['Completion criteria', 'Constraints'],
    values: ['Updated criteria', 'Updated constraints'],
    muted: '',
  });
});
