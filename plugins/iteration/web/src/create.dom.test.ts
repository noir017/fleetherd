import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import type { FleetherdUI, WebviewClient } from 'fleetherd-webview-sdk';

let createMod: typeof import('./create.js');
let settingsMod: typeof import('./settings.js');
let api: typeof import('./api.js');
let i18n: typeof import('./i18n.js');
let lit: typeof import('lit-html');

before(async () => {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><body></body>');
  const g = globalThis as Record<string, unknown>;
  for (const k of ['window', 'document', 'Node', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'Event', 'MouseEvent', 'DocumentFragment', 'Element', 'Comment', 'Text']) {
    g[k] = k === 'window' ? dom.window : (dom.window as unknown as Record<string, unknown>)[k];
  }
  lit = await import('lit-html');
  api = await import('./api.js');
  i18n = await import('./i18n.js');
  createMod = await import('./create.js');
  settingsMod = await import('./settings.js');
});

function fakeUi(): FleetherdUI {
  const { html, nothing, render } = lit;
  return {
    html,
    nothing,
    render,
    icon: () => '<svg></svg>',
    renderStatusDot: (o: { status: string }) => html`<span class=${`fh-dot fh-dot--${o.status}`}></span>`,
    renderEmptyState: (o: { title: string }) => html`<div class="fh-empty">${o.title}</div>`,
    renderNotice: (o: { message: unknown; actions?: unknown }) => html`<div class="fh-notice">${o.message}${o.actions ?? nothing}</div>`,
    renderSegmentedField: (o: { options: { value: string; label: string }[]; onChange: (v: string) => void }) =>
      html`<div>${o.options.map((x) => html`<button data-seg-value=${x.value} @click=${() => o.onChange(x.value)}>${x.label}</button>`)}</div>`,
    renderFieldRow: (o: { label: string; control: unknown; hint?: string }) =>
      html`<div class="fh-row"><label>${o.label}</label>${o.control}${o.hint ? html`<span>${o.hint}</span>` : nothing}</div>`,
    renderSelect: (o: { value: string; options: { value: string; label: string }[]; onChange: (v: string) => void }) =>
      html`<select .value=${o.value} @change=${(ev: Event) => o.onChange((ev.target as HTMLSelectElement).value)}>${o.options.map((x) => html`<option value=${x.value}>${x.label}</option>`)}</select>`,
    renderGroupedList: (o: { header?: string; footer?: string; items: { label: string; value?: unknown; note?: unknown; onClick?: () => void }[] }) =>
      html`<section class="fh-mgroup">${o.header ? html`<h3>${o.header}</h3>` : nothing}${o.items.map((it) => html`<div class="fh-mgroup-item" @click=${it.onClick}><span>${it.label}</span><span>${it.value}</span>${it.note ? html`<span>${it.note}</span>` : nothing}</div>`)}${o.footer ? html`<p>${o.footer}</p>` : nothing}</section>`,
    showToast: () => ({ el: document.createElement('div'), dismiss() {}, dispose() {} }),
  } as unknown as FleetherdUI;
}

const flush = () => new Promise<void>((r) => setTimeout(r, 15));

test('create form switches across list, goal, and explore modes and sends stop, goalCriteria, and constraints', async () => {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const client = {
    setTitle() {},
    call: async (method: string, params: unknown) => {
      calls.push({ method, params: (params ?? {}) as Record<string, unknown> });
      if (method === 'ui.create.meta') {
        return {
          agents: [{ agentId: 'lead', host: 'local' }, { agentId: 'worker', host: 'local' }],
          defaults: { workspace: 'dir', concurrency: 2, verification: 'all', acceptance: 'pick', planReview: 'first', reworkLimit: 3 },
          roots: [{ host: 'local', path: '/repo' }],
        };
      }
      if (method === 'ui.create.preview') {
        return { ok: true, iterationId: 'i-new', previewId: 'p1', issues: [], tasks: [] };
      }
      return {};
    },
  } as unknown as WebviewClient;

  const ctx = {
    client,
    ui: fakeUi(),
    api: new api.Api(client),
    t: i18n.translator('en'),
    locale: 'en',
    openIteration() {},
    openCreate() {},
    openDecisions() {},
  };

  const host = document.createElement('div');
  document.body.replaceChildren(host);
  const view = createMod.mount(ctx, host);
  await view.refresh();
  await flush();

  // Switch to Goal mode
  const goalBtn = host.querySelector<HTMLButtonElement>('button[data-seg-value="goal"]');
  assert.ok(goalBtn, 'expected goal mode button');
  goalBtn.click();
  await flush();

  const textareas = [...host.querySelectorAll<HTMLTextAreaElement>('textarea')];
  assert.ok(textareas.length >= 3, 'expected direction, goalCriteria, and constraints textareas in goal mode');
  textareas[0]!.value = 'Ship goal-driven mode';
  textareas[0]!.dispatchEvent(new Event('input', { bubbles: true }));
  textareas[1]!.value = 'All acceptance tests pass';
  textareas[1]!.dispatchEvent(new Event('input', { bubbles: true }));
  textareas[2]!.value = 'Do not touch main branch';
  textareas[2]!.dispatchEvent(new Event('input', { bubbles: true }));

  const previewBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === 'Preview');
  assert.ok(previewBtn, 'expected Preview button');
  previewBtn.click();
  await flush();

  const goalPreview = calls.filter((c) => c.method === 'ui.create.preview').at(-1);
  assert.ok(goalPreview, 'expected preview call for goal mode');
  assert.equal(goalPreview.params.stop, 'goal');
  assert.equal(goalPreview.params.direction, 'Ship goal-driven mode');
  assert.equal(goalPreview.params.goalCriteria, 'All acceptance tests pass');
  assert.equal(goalPreview.params.constraints, 'Do not touch main branch');
  assert.equal(goalPreview.params.tasksText, '');
  assert.equal('collab' in goalPreview.params, false, 'create preview must not send collab');
  assert.doesNotMatch(host.textContent ?? '', /Other plugins may|其他插件可以/);

  // Switch to Explore mode
  const exploreBtn = host.querySelector<HTMLButtonElement>('button[data-seg-value="explore"]');
  assert.ok(exploreBtn, 'expected explore mode button');
  exploreBtn.click();
  await flush();

  const previewBtn2 = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === 'Preview');
  assert.ok(previewBtn2);
  previewBtn2.click();
  await flush();

  const explorePreview = calls.filter((c) => c.method === 'ui.create.preview').at(-1);
  assert.ok(explorePreview, 'expected preview call for explore mode');
  assert.equal(explorePreview.params.stop, 'explore');
  assert.equal(explorePreview.params.goalCriteria, undefined);
  assert.equal(explorePreview.params.constraints, 'Do not touch main branch');
});

test('settings tab renders mode, goalCriteria, and constraints', async () => {
  const client = {
    setTitle() {},
    call: async (method: string) => {
      if (method === 'ui.iteration.settings.get') {
        return {
          revision: 2,
          config: {
            stop: 'goal',
            direction: 'Reach zero flaky tests',
            goalCriteria: '10 consecutive green runs',
            constraints: 'No skipped tests',
            workspace: 'dir',
            host: 'local',
            root: '/repo',
            workers: [{ agent: 'worker' }],
            manager: { agent: 'lead' },
            concurrency: 2,
            verification: 'all',
            acceptance: 'pick',
            planReview: 'first',
            reworkLimit: 3,
          },
        };
      }
      return {};
    },
  } as unknown as WebviewClient;

  const ctx = {
    client,
    ui: fakeUi(),
    api: new api.Api(client),
    t: i18n.translator('en'),
    locale: 'en',
    openIteration() {},
    openCreate() {},
    openDecisions() {},
  };

  const host = document.createElement('div');
  document.body.replaceChildren(host);
  const b = {
    seq: 1,
    tasks: [],
    iteration: {
      id: 'i1', title: 'Goal It', state: 'running', host: 'local', root: '/repo',
      concurrency: 2, verification: 'all', acceptance: 'pick', stop: 'goal',
      counts: { total: 0, working: 0, waiting: 0, queued: 0, done: 0 }, createdAt: 0, updatedAt: 0,
    },
  };
  const part = settingsMod.mount({ ctx, iteration: 'i1', board: () => b, reload() {}, applied() {} }, host);
  part.update(b);
  part.shown?.();
  await flush();

  const text = host.textContent ?? '';
  assert.match(text, /Goal-driven/);
  assert.match(text, /10 consecutive green runs/);
  assert.match(text, /No skipped tests/);
});

test('create form edits per-candidate followUpPrefix for workers and reviewers with hint', async () => {
  const { memo } = await import('./memo.js');
  memo.createMeta = undefined;
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const client = {
    setTitle() {},
    call: async (method: string, params: unknown) => {
      calls.push({ method, params: (params ?? {}) as Record<string, unknown> });
      if (method === 'ui.create.meta') {
        return {
          agents: [{ agentId: 'lead', host: 'local' }, { agentId: 'worker', host: 'local' }],
          defaults: { workspace: 'dir', concurrency: 2, verification: 'all', acceptance: 'pick', planReview: 'first', reworkLimit: 3 },
          roots: [{ host: 'local', path: '/repo' }],
        };
      }
      if (method === 'ui.create.preview') {
        return { ok: true, iterationId: 'i-new', previewId: 'p1', issues: [], tasks: [] };
      }
      return {};
    },
  } as unknown as WebviewClient;

  const ctx = {
    client,
    ui: fakeUi(),
    api: new api.Api(client),
    t: i18n.translator('en'),
    locale: 'en',
    openIteration() {},
    openCreate() {},
    openDecisions() {},
  };

  const host = document.createElement('div');
  document.body.replaceChildren(host);
  const view = createMod.mount(ctx, host);
  await view.refresh();
  await flush();

  // Expand "More settings" to see reviewers
  const moreSummary = host.querySelector<HTMLElement>('details summary');
  if (moreSummary) moreSummary.click();
  await flush();

  const workerPrefix = host.querySelector<HTMLInputElement>('input.itp-pick-prefix[data-role="workers"]');
  const reviewerPrefix = host.querySelector<HTMLInputElement>('input.itp-pick-prefix[data-role="reviewers"]');
  assert.ok(workerPrefix, 'expected worker followUpPrefix input');
  assert.ok(reviewerPrefix, 'expected reviewer followUpPrefix input');
  assert.match(host.textContent ?? '', /existing session/i, 'expected one-sentence follow-up prefix explanation');

  workerPrefix.value = '  [w-prefix]  ';
  workerPrefix.dispatchEvent(new Event('input', { bubbles: true }));
  reviewerPrefix.value = '[r-prefix]';
  reviewerPrefix.dispatchEvent(new Event('input', { bubbles: true }));
  await flush();

  const previewBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === 'Preview')!;
  previewBtn.click();
  await flush();

  const sent = calls.filter((c) => c.method === 'ui.create.preview').at(-1)!.params;
  assert.deepEqual(sent.workers, [{ agent: 'lead', followUpPrefix: '[w-prefix]' }]);
  assert.deepEqual(sent.reviewers, [{ agent: 'worker', followUpPrefix: '[r-prefix]' }]);

  // Clearing the prefix omits followUpPrefix
  workerPrefix.value = '   ';
  workerPrefix.dispatchEvent(new Event('input', { bubbles: true }));
  await flush();
  previewBtn.click();
  await flush();
  const cleared = calls.filter((c) => c.method === 'ui.create.preview').at(-1)!.params;
  assert.deepEqual(cleared.workers, [{ agent: 'lead' }]);
});

test('create form configures, disables, and validates manager idleResetMinutes', async () => {
  const { memo } = await import('./memo.js');
  memo.createMeta = undefined;
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const client = {
    setTitle() {},
    call: async (method: string, params: unknown) => {
      calls.push({ method, params: (params ?? {}) as Record<string, unknown> });
      if (method === 'ui.create.meta') {
        return {
          agents: [{ agentId: 'lead', host: 'local' }, { agentId: 'worker', host: 'local' }],
          defaults: { workspace: 'dir', concurrency: 2, verification: 'all', acceptance: 'pick', planReview: 'first', reworkLimit: 3 },
          roots: [{ host: 'local', path: '/repo' }],
        };
      }
      if (method === 'ui.create.preview') {
        return { ok: true, iterationId: 'i-new', previewId: 'p1', issues: [], tasks: [] };
      }
      return {};
    },
  } as unknown as WebviewClient;

  const ctx = {
    client,
    ui: fakeUi(),
    api: new api.Api(client),
    t: i18n.translator('en'),
    locale: 'en',
    openIteration() {},
    openCreate() {},
    openDecisions() {},
  };

  const host = document.createElement('div');
  document.body.replaceChildren(host);
  const view = createMod.mount(ctx, host);
  await view.refresh();
  await flush();

  // Select a manager so manager fields appear.
  const selects = [...host.querySelectorAll<HTMLSelectElement>('select')];
  const mgrSelect = selects.find((s) => [...s.options].some((o) => o.value === 'lead'))!;
  mgrSelect.value = 'lead';
  mgrSelect.dispatchEvent(new Event('change', { bubbles: true }));
  await flush();

  const idleInput = host.querySelector<HTMLInputElement>('input[name="idleResetMinutes"]')!;
  assert.ok(idleInput, 'idleResetMinutes input should render when manager is selected');

  const previewBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === 'Preview')!;

  // Valid positive integer -> included in preview payload.
  idleInput.value = '30';
  idleInput.dispatchEvent(new Event('input', { bubbles: true }));
  await flush();
  previewBtn.click();
  await flush();
  const sent1 = calls.filter((c) => c.method === 'ui.create.preview').at(-1)!.params;
  assert.equal((sent1.manager as Record<string, unknown>).idleResetMinutes, 30);

  // 0 disables it -> omitted from payload.
  idleInput.value = '0';
  idleInput.dispatchEvent(new Event('input', { bubbles: true }));
  await flush();
  previewBtn.click();
  await flush();
  const sent2 = calls.filter((c) => c.method === 'ui.create.preview').at(-1)!.params;
  assert.equal((sent2.manager as Record<string, unknown>).idleResetMinutes, undefined);

  // Invalid input after previewing 0 -> shows inline error, disables Start, and blocks both preview and start.
  const startBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === 'Start')!;
  assert.equal(startBtn.disabled, false, 'Start should be enabled right after valid preview of 0');

  const countBefore = calls.filter((c) => c.method === 'ui.create.preview').length;
  const startBefore = calls.filter((c) => c.method === 'ui.create.start').length;
  idleInput.value = '-5';
  idleInput.dispatchEvent(new Event('input', { bubbles: true }));
  await flush();
  assert.ok(host.querySelector('[role="alert"]'), 'invalid idleResetMinutes should show inline alert');
  assert.equal(startBtn.disabled, true, 'invalid idleResetMinutes after previewing 0 must disable Start');
  startBtn.click();
  await flush();
  assert.equal(calls.filter((c) => c.method === 'ui.create.start').length, startBefore, 'invalid input must block start');
  previewBtn.click();
  await flush();
  assert.equal(calls.filter((c) => c.method === 'ui.create.preview').length, countBefore, 'invalid input must block preview');
});
