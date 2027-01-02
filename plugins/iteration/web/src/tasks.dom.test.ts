import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import type { FleetherdUI, WebviewClient } from 'fleetherd-webview-sdk';
import type { Board, TaskRow } from './api.js';

// lit-html reads `document` when it loads, so the DOM goes up before anything that imports it.
let tasks: typeof import('./tasks.js');
let card: typeof import('./card.js');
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
  tasks = await import('./tasks.js');
  card = await import('./card.js');
});

function fakeUi(toasts: string[], onMenuOpen?: (entries: readonly { id?: string }[], select: (id: string) => void) => void): FleetherdUI {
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
    createMenu: () => ({
      open(_anchor: HTMLElement, entries: readonly { id?: string }[], select: (id: string) => void) {
        onMenuOpen?.(entries, select);
      },
      close() {},
      dispose() {},
      isOpen: () => false,
      el: document.createElement('div'),
    }),
    showToast: (m: string) => {
      toasts.push(m);
      return { el: document.createElement('div'), dismiss() {}, dispose() {} };
    },
  } as unknown as FleetherdUI;
}

const row = (over: Partial<TaskRow> & { id: string }): TaskRow => ({ title: `task ${over.id}`, phase: 'work', approved: true, revision: 1, actions: [], ...over });

function board(rows: TaskRow[], seq = 1): Board {
  return {
    seq,
    tasks: rows,
    iteration: { id: 'i1', title: 'It', state: 'running', host: 'local', root: '/r', concurrency: 2, verification: 'none', acceptance: 'all', counts: { total: rows.length, working: 0, waiting: 0, queued: 0, done: 0 }, createdAt: 0, updatedAt: 0 },
  };
}

/** Like the plugin: a decision on an output that is no longer the task's current one is refused as stale. */
function mount(current: Record<string, number> = {}) {
  const toasts: string[] = [];
  const opened: string[] = [];
  const calls: { method: string; params: unknown }[] = [];
  let lastMenu: { entries: readonly { id?: string }[]; select: (id: string) => void } | undefined;
  const client = {
    call: async (method: string, params: unknown) => {
      calls.push({ method, params });
      const p = params as { task?: string; outputRev?: number };
      if (method === 'ui.iteration.task.reject' && p.task && current[p.task] !== undefined && current[p.task] !== p.outputRev) {
        throw Object.assign(new Error(`superseded by version ${current[p.task]}`), { rpcCode: -32602, data: { reason: 'stale' } });
      }
      if (method === 'ui.iteration.task') {
        const id = (params as { task: string }).task;
        return { ...row({ id }), spec: { title: `task ${id}`, body: `what ${id} is about`, criteria: `done when ${id}` }, outputs: [], runs: [] };
      }
      return {};
    },
    openTopic: (id: string) => opened.push(id),
  } as unknown as WebviewClient;
  const ctx = {
    client,
    ui: fakeUi(toasts, (entries, select) => {
      lastMenu = { entries, select };
    }),
    api: new api.Api(client),
    t: i18n.translator('en'),
    locale: 'en',
    openIteration() {},
    openCreate() {},
    openDecisions() {},
  };
  const host = document.createElement('div');
  document.body.replaceChildren(host);
  let reloads = 0;
  const tab = new tasks.TasksTab({ ctx, iteration: `i${Math.random()}`, reload: () => reloads++, applied: () => {} }, host);
  return { tab, host, ctx, opened, calls, toasts, reloads: () => reloads, menu: () => lastMenu };
}

const settle = () => new Promise((r) => setTimeout(r, 0));
const q = <E extends Element>(root: Element, sel: string): E => {
  const el = root.querySelector<E>(sel);
  assert.ok(el, `missing ${sel}`);
  return el;
};
const buttonNamed = (root: Element, text: string): HTMLButtonElement => {
  const b = [...root.querySelectorAll('button')].find((x) => x.textContent?.trim() === text);
  assert.ok(b, `no button "${text}"`);
  return b;
};

const first = [
  row({ id: 't1', phase: 'accept', waitReason: 'human_accept', outputRev: 1, workTopicId: 'topic-w1', reviewTopicId: 'topic-r1', review: { decision: 'pass', by: { kind: 'agent', id: 'c', agent: 'cx' }, at: 1 }, actions: ['accept', 'reject'] }),
  row({ id: 't2', runState: 'working', workTopicId: 'topic-w2' }),
  row({ id: 't3' }),
];

test('a push leaves a draft, an open row and a tick where they were', async () => {
  const current = { t1: 1 };
  const m = mount(current);
  m.tab.update(board(first));
  const t1 = () => q(m.host, '.itp-row-slot .itp-row[data-task="t1"]').parentElement!;
  buttonNamed(t1(), 'Send back').click();
  const area = q<HTMLTextAreaElement>(t1(), 'textarea');
  area.value = 'the endpoint list is missing';
  area.dispatchEvent(new Event('input'));
  q<HTMLInputElement>(t1(), 'input.itp-check').click();
  const t2 = q(m.host, '.itp-row[data-task="t2"]');
  q<HTMLButtonElement>(t2, 'button[aria-expanded]').click();
  await settle();
  assert.match(q(m.host, '.itp-row[data-task="t2"] .itp-more').textContent ?? '', /what t2 is about/);

  const moved = [{ ...first[0]!, revision: 2, outputRev: 2 }, first[1]!, row({ id: 't4' }), first[2]!];
  current.t1 = 2;
  m.tab.update(board(moved, 2));
  await settle();

  assert.equal(q<HTMLTextAreaElement>(t1(), 'textarea'), area, 'the same textarea, so focus and caret stay');
  assert.equal(area.value, 'the endpoint list is missing');
  assert.match(t1().textContent ?? '', /just changed; what you wrote is kept/);
  buttonNamed(q(t1(), '.itp-draft'), 'Send back').click();
  await settle();
  const sentOld = m.calls.filter((c) => c.method === 'ui.iteration.task.reject').at(-1)!.params as Record<string, unknown>;
  assert.deepEqual([sentOld.expectedRevision, sentOld.outputRev], [1, 1], 'the draft names the version it was written about');
  assert.equal(q<HTMLTextAreaElement>(t1(), 'textarea').value, 'the endpoint list is missing', 'a refused send-back keeps the text');
  assert.ok(m.toasts.some((x) => /just changed and was read again/.test(x)));
  buttonNamed(t1(), 'Make it about version 2').click();
  buttonNamed(q(t1(), '.itp-draft'), 'Send back').click();
  await settle();
  const sentNew = m.calls.filter((c) => c.method === 'ui.iteration.task.reject').at(-1)!.params as Record<string, unknown>;
  assert.deepEqual([sentNew.expectedRevision, sentNew.outputRev], [2, 2]);
  assert.equal(q<HTMLInputElement>(t1(), 'input.itp-check').checked, true);
  assert.match(q(m.host, '.itp-batchbar').textContent ?? '', /1 selected/);
  assert.equal(q(m.host, '.itp-row[data-task="t2"] button[aria-expanded]').getAttribute('aria-expanded'), 'true');
  const queued = [...m.host.querySelectorAll('.itp-group.is-queued .itp-row')].map((e) => e.getAttribute('data-task'));
  assert.deepEqual(queued, ['t4', 't3']);
});

test('the title opens the work chat, the verdict opens the review chat, an unstarted title opens in place', async () => {
  const m = mount();
  m.tab.update(board(first));
  q<HTMLButtonElement>(m.host, '.itp-row[data-task="t1"] .itp-title').click();
  q<HTMLButtonElement>(m.host, '.itp-row[data-task="t1"] .itp-chip').click();
  assert.deepEqual(m.opened, ['topic-w1', 'topic-r1']);
  assert.match(q(m.host, '.itp-row[data-task="t1"] .itp-chip').textContent ?? '', /Passed · another agent cx/);
  q<HTMLButtonElement>(m.host, '.itp-row[data-task="t3"] .itp-title').click();
  await settle();
  assert.equal(q(m.host, '.itp-row[data-task="t3"] button[aria-expanded]').getAttribute('aria-expanded'), 'true');
  assert.match(q(m.host, '.itp-row[data-task="t3"] .itp-more').textContent ?? '', /what t3 is about/);
  assert.deepEqual(m.opened, ['topic-w1', 'topic-r1']);
});

test('sending back carries the task and output version the person saw, and the reason as written', async () => {
  const m = mount();
  m.tab.update(board(first));
  const t1 = q(m.host, '.itp-row[data-task="t1"]').parentElement!;
  buttonNamed(t1, 'Send back').click();
  const area = q<HTMLTextAreaElement>(t1, 'textarea');
  area.value = '  list the deprecated endpoints  ';
  area.dispatchEvent(new Event('input'));
  buttonNamed(q(t1, '.itp-draft'), 'Send back').click();
  await settle();
  const sent = m.calls.find((c) => c.method === 'ui.iteration.task.reject');
  assert.ok(sent);
  const p = sent.params as Record<string, unknown>;
  assert.equal(p.task, 't1');
  assert.ok(p.iteration);
  assert.equal(p.expectedRevision, 1);
  assert.equal(p.outputRev, 1);
  assert.equal(p.reason, 'list the deprecated endpoints');
  assert.equal(typeof p.requestId, 'string');
});

test('only the actions the plugin offers are buttons', () => {
  const m = mount();
  m.tab.update(board([row({ id: 't1', phase: 'accept', waitReason: 'human_accept', outputRev: 1, actions: ['reject'] })]));
  const card = q(m.host, '.itp-row[data-task="t1"] .itp-card');
  const names = [...card.querySelectorAll('.itp-acts button')].map((b) => b.textContent?.trim());
  assert.deepEqual(names, ['Send back']);
  assert.equal(m.host.querySelector('input.itp-check'), null, 'nothing to accept, nothing to tick');
});

test('editing a task card from the menu pre-fills body and criteria and sends ui.iteration.task.edit', async () => {
  const m = mount();
  m.tab.update(board([row({ id: 't3', actions: ['edit'] })]));
  const t3 = () => q(m.host, '.itp-row[data-task="t3"]');
  q<HTMLButtonElement>(t3(), 'button[aria-haspopup="menu"]').click();
  const menu = m.menu();
  assert.ok(menu && menu.entries.some((e) => e.id === 'edit'), 'menu includes edit');
  menu.select('edit');
  await settle();

  const bodyArea = q<HTMLTextAreaElement>(t3(), 'textarea[data-field="body"]');
  const critArea = q<HTMLTextAreaElement>(t3(), 'textarea[data-field="criteria"]');
  assert.equal(bodyArea.value, 'what t3 is about');
  assert.equal(critArea.value, 'done when t3');

  bodyArea.value = '';
  bodyArea.dispatchEvent(new Event('input'));
  critArea.value = 'new acceptance criteria';
  critArea.dispatchEvent(new Event('input'));

  // Revision moves while editing -> notice shown, user rebinds, then saves.
  m.tab.update(board([row({ id: 't3', revision: 2, actions: ['edit'] })], 2));
  await settle();
  assert.match(t3().textContent ?? '', /just changed; what you wrote is kept/);
  buttonNamed(t3(), 'Use latest revision').click();
  buttonNamed(q(t3(), '.itp-draft'), 'Save').click();
  await settle();

  const sent = m.calls.find((c) => c.method === 'ui.iteration.task.edit');
  assert.ok(sent);
  const p = sent.params as Record<string, unknown>;
  assert.equal(p.task, 't3');
  assert.equal(p.body, '');
  assert.equal(p.criteria, 'new acceptance criteria');
  assert.equal(p.expectedRevision, 2);
  assert.equal(typeof p.requestId, 'string');
});

test('conflict resolution for a task or fallback branch shows progress without entering Needs you', () => {
  const m = mount();
  const b = board([
    row({
      id: 't1',
      phase: 'work',
      runState: 'working',
      workTopicId: 'topic-w1',
      delivery: { kind: 'conflict', target: 'main', conflict: { target: 'main', files: ['shared.txt'] } },
    }),
  ]);
  m.tab.update({
    ...b,
    iteration: {
      ...b.iteration,
      landing: { pending: 1, branch: 'iter/i1/landing', reason: 'merge_conflict', resolving: true, agent: 'cx', topicId: 'topic-land' },
    },
  });
  assert.equal(m.host.querySelectorAll('.itp-group.is-needs .itp-row').length, 0);
  assert.equal(m.host.querySelectorAll('.itp-group.is-working .itp-row').length, 1);
  assert.match(q(m.host, '.itp-row[data-task="t1"] .itp-standing').textContent ?? '', /Resolving merge conflict/);
  assert.match(q(m.host, '.itp-row[data-task="t1"] .itp-card.is-soft').textContent ?? '', /shared\.txt/);
  const landingCard = q(m.host, '.itp-itdec .itp-row.is-working');
  assert.equal(m.host.querySelector('.itp-itdec .itp-row.is-needs'), null);
  assert.match(landingCard.textContent ?? '', /cx resolving merge conflict/);
  buttonNamed(landingCard, 'Work chat').click();
  assert.deepEqual(m.opened, ['topic-land']);
});

test('adding and editing per-task agent, model, and method overrides and displaying effective config', async () => {
  const m = mount();
  const b: Board = {
    ...board([
      row({
        id: 't1',
        effectiveAgent: 'w2',
        effectiveModel: 'model-custom',
        effectiveMethod: 'do it fast',
        overrides: ['agent', 'model', 'method'],
        actions: ['edit'],
      }),
    ]),
    iteration: {
      ...board([]).iteration,
      workers: [
        { agent: 'w1', model: 'model-w1' },
        { agent: 'w2', model: 'model-w2' },
      ],
      method: 'default-method',
    },
  };
  m.tab.update(b);

  // Row badge displays overridden agent/model even before a run starts.
  assert.match(q(m.host, '.itp-row[data-task="t1"] .itp-agent.is-override').textContent ?? '', /w2 \/ model-custom/);

  // Add a task with execution overrides via toolbar.
  buttonNamed(m.host, 'Add tasks').click();
  const addText = q<HTMLTextAreaElement>(m.host, '.itp-add textarea');
  addText.value = 'new overridden task';
  addText.dispatchEvent(new Event('input'));
  const addAgent = q<HTMLSelectElement>(m.host, '.itp-add select[data-field="add-agent"]');
  addAgent.value = 'w2';
  addAgent.dispatchEvent(new Event('change'));
  const addModel = q<HTMLInputElement>(m.host, '.itp-add input[data-field="add-model"]');
  addModel.value = 'm-special';
  addModel.dispatchEvent(new Event('input'));
  const addMethod = q<HTMLTextAreaElement>(m.host, '.itp-add textarea[data-field="add-method"]');
  addMethod.value = 'verify first';
  addMethod.dispatchEvent(new Event('input'));
  buttonNamed(q(m.host, '.itp-add'), 'Add').click();
  await settle();

  const added = m.calls.find((c) => c.method === 'ui.iteration.tasks.add');
  assert.ok(added);
  const addParams = added.params as { tasks?: { title: string; agent?: string; model?: string; method?: string }[] };
  assert.deepEqual(addParams.tasks, [{ title: 'new overridden task', agent: 'w2', model: 'm-special', method: 'verify first' }]);

  // Edit task overrides via edit menu -> sends agent/model/method in ui.iteration.task.edit.
  const t1 = () => q(m.host, '.itp-row[data-task="t1"]');
  q<HTMLButtonElement>(t1(), 'button[aria-haspopup="menu"]').click();
  m.menu()!.select('edit');
  await settle();
  const editAgent = q<HTMLSelectElement>(t1(), 'select[data-field="agent"]');
  editAgent.value = 'w2';
  editAgent.dispatchEvent(new Event('change'));
  const editModel = q<HTMLInputElement>(t1(), 'input[data-field="model"]');
  editModel.value = 'm-edited';
  editModel.dispatchEvent(new Event('input'));
  const editMethod = q<HTMLTextAreaElement>(t1(), 'textarea[data-field="method"]');
  editMethod.value = 'edited-method';
  editMethod.dispatchEvent(new Event('input'));
  buttonNamed(q(t1(), '.itp-draft'), 'Save').click();
  await settle();

  const edited = m.calls.find((c) => c.method === 'ui.iteration.task.edit');
  assert.ok(edited);
  const editParams = edited.params as Record<string, unknown>;
  assert.equal(editParams.agent, 'w2');
  assert.equal(editParams.model, 'm-edited');
  assert.equal(editParams.method, 'edited-method');
});

test('pre-merge check failure on task or fallback branch shows soft progress card without entering Needs you', () => {
  const m = mount();
  const b = board([
    row({
      id: 't1',
      phase: 'work',
      runState: 'working',
      workTopicId: 'topic-w1',
      delivery: { kind: 'check_failed', target: 'main', checkFailure: { target: 'main', command: 'go test ./...', exitCode: 1, output: 'FAIL TestMerge' } },
    }),
  ]);
  m.tab.update({
    ...b,
    iteration: {
      ...b.iteration,
      landing: { pending: 1, branch: 'iter/i1/landing', reason: 'check_failed', resolving: true, agent: 'cx', topicId: 'topic-land' },
    },
  });
  assert.equal(m.host.querySelectorAll('.itp-group.is-needs .itp-row').length, 0);
  assert.equal(m.host.querySelectorAll('.itp-group.is-working .itp-row').length, 1);
  assert.match(q(m.host, '.itp-row[data-task="t1"] .itp-standing').textContent ?? '', /Fixing pre-merge check failure/);
  assert.match(q(m.host, '.itp-row[data-task="t1"] .itp-card.is-soft').textContent ?? '', /go test \.\/\.\.\./);
  const landingCard = q(m.host, '.itp-itdec .itp-row.is-working');
  assert.equal(m.host.querySelector('.itp-itdec .itp-row.is-needs'), null);
  assert.match(landingCard.textContent ?? '', /cx fixing pre-merge check failure/);
  buttonNamed(landingCard, 'Work chat').click();
  assert.deepEqual(m.opened, ['topic-land']);
});

test('editing needs and priority, moving a queued task, and cancelling a task send expected payloads', async () => {
  const m = mount();
  m.tab.update(
    board([
      row({ id: 't1', phase: 'work', priority: 0, actions: ['edit', 'move', 'cancel'] }),
      row({ id: 't2', phase: 'work', priority: 0, revision: 3, actions: ['edit', 'move', 'cancel'] }),
    ]),
  );
  const t2 = () => q(m.host, '.itp-row[data-task="t2"]');

  // 1. Move t2 to top via menu -> ui.iteration.task.move with before: 't1' and expectedRevision: 3.
  q<HTMLButtonElement>(t2(), 'button[aria-haspopup="menu"]').click();
  const mvMenu = m.menu();
  assert.ok(mvMenu && mvMenu.entries.some((e) => e.id === 'move:top'));
  mvMenu.select('move:top');
  await settle();
  const mvCall = m.calls.find((c) => c.method === 'ui.iteration.task.move');
  assert.ok(mvCall);
  assert.equal((mvCall.params as Record<string, unknown>).task, 't2');
  assert.equal((mvCall.params as Record<string, unknown>).before, 't1');
  assert.equal((mvCall.params as Record<string, unknown>).expectedRevision, 3);

  // 2. Edit needs and priority on t2 -> ui.iteration.task.edit includes needs & priority.
  q<HTMLButtonElement>(t2(), 'button[aria-haspopup="menu"]').click();
  m.menu()!.select('edit');
  await settle();
  const needsInput = q<HTMLInputElement>(t2(), 'input[data-field="needs"]');
  const prioInput = q<HTMLInputElement>(t2(), 'input[data-field="priority"]');
  needsInput.value = 't1';
  needsInput.dispatchEvent(new Event('input'));
  prioInput.value = '15';
  prioInput.dispatchEvent(new Event('input'));
  buttonNamed(q(t2(), '.itp-draft'), 'Save').click();
  await settle();
  const editCall = m.calls.find((c) => c.method === 'ui.iteration.task.edit');
  assert.ok(editCall);
  assert.deepEqual((editCall.params as Record<string, unknown>).needs, ['t1']);
  assert.equal((editCall.params as Record<string, unknown>).priority, 15);

  // 3. Cancel t2 via menu with reason -> ui.iteration.task.cancel with reason & expectedRevision.
  q<HTMLButtonElement>(t2(), 'button[aria-haspopup="menu"]').click();
  const canMenu = m.menu();
  assert.ok(canMenu && canMenu.entries.some((e) => e.id === 'cancel'));
  canMenu.select('cancel');
  await settle();
  const reasonInput = q<HTMLInputElement>(t2(), 'input[data-field="reason"]');
  reasonInput.value = 'superseded';
  reasonInput.dispatchEvent(new Event('input'));
  buttonNamed(q(t2(), '.itp-draft'), 'Cancel task').click();
  await settle();
  const canCall = m.calls.find((c) => c.method === 'ui.iteration.task.cancel');
  assert.ok(canCall);
  assert.equal((canCall.params as Record<string, unknown>).task, 't2');
  assert.equal((canCall.params as Record<string, unknown>).reason, 'superseded');
  assert.equal((canCall.params as Record<string, unknown>).expectedRevision, 3);
});

test('mergeBoard merges unchanged, incremental, and full board payloads', () => {
  const base = board(
    [
      row({ id: 't1', title: 'first', phase: 'done' }),
      row({ id: 't2', title: 'second', phase: 'work' }),
      row({ id: 't3', title: 'third', phase: 'work' }),
    ],
    10,
  );
  const same = api.mergeBoard(base, { iteration: base.iteration, tasks: [], seq: 10, unchanged: true });
  assert.equal(same, base);

  const inc = api.mergeBoard(base, {
    iteration: { ...base.iteration, counts: { ...base.iteration.counts, done: 2 } },
    tasks: [row({ id: 't2', title: 'second-updated', phase: 'done' })],
    taskOrder: ['t1', 't3', 't2'],
    seq: 12,
    incremental: true,
  });
  assert.equal(inc.seq, 12);
  assert.deepEqual(
    inc.tasks.map((r) => r.id),
    ['t1', 't3', 't2'],
  );
  assert.equal(inc.tasks[2]?.title, 'second-updated');
  assert.equal(inc.tasks[0]?.title, 'first');

  const full = api.mergeBoard(inc, board([row({ id: 't9', title: 'replaced' })], 15));
  assert.equal(full.seq, 15);
  assert.deepEqual(
    full.tasks.map((r) => r.id),
    ['t9'],
  );
});

test('expanding a slim board row loads full effectiveMethod and review basis via ui.iteration.task', async () => {
  const client = {
    call: async (method: string) => {
      if (method === 'ui.iteration.task') {
        return {
          ...row({
            id: 't1',
            title: 'slim row',
            phase: 'accept',
            outputRev: 1,
            effectiveAgent: 'cc',
            effectiveMethod: 'full step-by-step method from detail',
            review: { decision: 'pass', basis: 'complete review basis from detail', by: { kind: 'agent', id: 'web:rev', agent: 'cx' }, at: 1 },
          }),
          spec: { title: 'slim row', body: 'task body' },
          outputs: [
            {
              task: 't1',
              rev: 1,
              runId: 'r1',
              manifest: { reply: { status: 'ok', chars: 42 } },
              review: { decision: 'pass', basis: 'complete review basis from detail', by: { kind: 'agent', id: 'web:rev', agent: 'cx' }, at: 1 },
              createdAt: 1,
            },
          ],
          runs: [],
        };
      }
      return {};
    },
    openTopic() {},
  } as unknown as WebviewClient;
  const ctx = {
    client,
    ui: fakeUi([]),
    api: new api.Api(client),
    t: i18n.translator('en'),
    locale: 'en',
    openIteration() {},
    openCreate() {},
    openDecisions() {},
  };
  const host = document.createElement('div');
  document.body.replaceChildren(host);
  const tab = new tasks.TasksTab({ ctx, iteration: `i${Math.random()}`, reload: () => {}, applied: () => {} }, host);
  tab.update(
    board([
      row({
        id: 't1',
        title: 'slim row',
        phase: 'accept',
        waitReason: 'accept',
        outputRev: 1,
        review: { decision: 'pass', by: { kind: 'agent', id: 'web:rev', agent: 'cx' }, at: 1 },
        actions: ['accept', 'reject'],
      }),
    ]),
  );
  // Collapsed list row does not have full review basis or repeated method.
  assert.ok(!host.textContent?.includes('complete review basis from detail'));
  assert.ok(!host.textContent?.includes('full step-by-step method from detail'));

  q<HTMLButtonElement>(host, 'button[aria-expanded]').click();
  await settle();
  assert.ok(host.textContent?.includes('complete review basis from detail'));
  assert.ok(host.textContent?.includes('full step-by-step method from detail'));
});

test('incremental push preserves expanded row and draft while skipping stale seq and allowing full reconnect reload', async () => {
  const { IterationPage } = await import('./iteration.js');
  const { memo } = await import('./memo.js');
  memo.boards.delete('it-inc');
  memo.boardAt.delete('it-inc');

  const calls: Array<{ method: string; params: unknown }> = [];
  let boardReply: Board = board(
    [
      row({ id: 't1', title: 'first', phase: 'accept', waitReason: 'accept', revision: 1, outputRev: 1, actions: ['accept', 'reject'] }),
      row({ id: 't2', title: 'second', phase: 'work', revision: 1 }),
    ],
    10,
  );
  const client = {
    context: { view: 'iterations', instanceId: 'i1', plugin: 'iteration', params: { iteration: 'it-inc' } },
    locale: 'en-US',
    setTitle() {},
    openTopic() {},
    openView() {},
    call: async (method: string, params: unknown) => {
      calls.push({ method, params });
      if (method === 'ui.iteration.board') return boardReply;
      if (method === 'ui.iteration.task') {
        return { ...boardReply.tasks[0], spec: { title: 'first', body: 'detail body' }, outputs: [], runs: [] };
      }
      return {};
    },
  } as unknown as WebviewClient;
  const ui = {
    ...fakeUi([]),
    renderTabs: (o: { items: { id: string; label: string }[] }) => lit.html`<div>${o.items.map((x) => lit.html`<button>${x.label}</button>`)}</div>`,
    renderBadge: (o: { count: number }) => lit.html`<span>${o.count}</span>`,
    renderTag: (o: { label: string }) => lit.html`<span>${o.label}</span>`,
  } as unknown as FleetherdUI;
  const host = document.createElement('div');
  const ctx = {
    client,
    ui,
    api: new api.Api(client),
    t: i18n.translator('en-US'),
    locale: 'en-US',
    openIteration() {},
    openCreate() {},
    openDecisions() {},
  };
  const page = new IterationPage(ctx, host, 'it-inc', 'tasks');
  await page.refresh();
  await settle();

  // Expand t1 and open a reject draft with typed text.
  q<HTMLButtonElement>(host, 'button[aria-expanded]').click();
  await settle();
  buttonNamed(host, 'Send back').click();
  const area = q<HTMLTextAreaElement>(host, '.itp-draft textarea');
  area.value = 'keep my draft';
  area.dispatchEvent(new Event('input'));

  // Stale push (seq <= 10) is ignored.
  const beforeStale = calls.filter((c) => c.method === 'ui.iteration.board').length;
  page.pushed(['it-inc'], 10);
  await settle();
  assert.equal(calls.filter((c) => c.method === 'ui.iteration.board').length, beforeStale);

  // Newer push (seq 12) fetches with sinceSeq: 10 and merges incrementally without losing draft or expanded row.
  boardReply = {
    iteration: boardReply.iteration,
    tasks: [row({ id: 't2', title: 'second-changed', phase: 'work', revision: 2 })],
    taskOrder: ['t1', 't2'],
    seq: 12,
    incremental: true,
  };
  page.pushed(['it-inc'], 12);
  await settle();
  const boardCalls = calls.filter((c) => c.method === 'ui.iteration.board');
  assert.equal((boardCalls.at(-1)?.params as Record<string, unknown>).sinceSeq, 10);
  assert.ok(host.textContent?.includes('second-changed'));
  assert.equal(q<HTMLTextAreaElement>(host, '.itp-draft textarea').value, 'keep my draft');
  assert.ok(host.textContent?.includes('detail body'));

  // Reconnect full refresh omits sinceSeq.
  boardReply = board([row({ id: 't1', title: 'first', phase: 'accept', waitReason: 'accept', revision: 1, outputRev: 1, actions: ['accept', 'reject'] })], 15);
  await page.refresh({ full: true });
  await settle();
  const fullCall = calls.filter((c) => c.method === 'ui.iteration.board').at(-1);
  assert.equal((fullCall?.params as Record<string, unknown>).sinceSeq, undefined);
  assert.equal(q<HTMLTextAreaElement>(host, '.itp-draft textarea').value, 'keep my draft');
});

test('quota wait task and landing show waited agents and recovery time or unknown without entering Needs you', () => {
  const m = mount();
  const resetAt = Date.UTC(2026, 5, 1, 14, 30);
  const b = board([
    row({
      id: 't1',
      phase: 'work',
      waitReason: 'quota',
      waitDetail: { code: 'quota', params: { agents: 'fake' } },
      waitUntil: resetAt,
    }),
    row({
      id: 't2',
      phase: 'review',
      waitReason: 'quota',
      waitDetail: { code: 'quota', params: { agents: 'rev' } },
    }),
  ]);
  m.tab.update({
    ...b,
    iteration: {
      ...b.iteration,
      landing: { pending: 1, branch: 'iter/i1/landing', reason: 'quota', detail: { code: 'quota', params: { agents: 'fake' } } },
    },
  });
  assert.equal(m.host.querySelectorAll('.itp-group.is-needs .itp-row').length, 0);
  assert.match(q(m.host, '.itp-row[data-task="t1"] .itp-standing').textContent ?? '', /Waiting for quota · back around /);
  assert.match(q(m.host, '.itp-row[data-task="t1"] .itp-card.is-soft').textContent ?? '', /Waiting for quota: fake/);
  assert.match(q(m.host, '.itp-row[data-task="t2"] .itp-standing').textContent ?? '', /Waiting for quota · recovery time unknown/);
  assert.match(q(m.host, '.itp-row[data-task="t2"] .itp-card.is-soft').textContent ?? '', /Waiting for quota: rev/);
  const landingCard = q(m.host, '.itp-itdec .itp-row.is-working');
  assert.equal(m.host.querySelector('.itp-itdec .itp-row.is-needs'), null);
  assert.match(landingCard.textContent ?? '', /waiting for quota · recovery time unknown/);
  assert.match(landingCard.textContent ?? '', /Waiting for quota: fake/);
});

test('finished task with stale waitReason renders as done in list and never enters Needs you', () => {
  const m = mount();
  m.tab.update(
    board([
      row({
        id: 't1',
        phase: 'done',
        waitReason: 'run_failed',
        waitDetail: { code: 'run_error', params: { error: 'session dropped' } },
        outputRev: 1,
      }),
      row({
        id: 't2',
        phase: 'work',
        waitReason: 'run_failed',
        waitDetail: { code: 'run_error', params: { error: 'still broken' } },
      }),
    ]),
  );
  assert.equal(m.host.querySelectorAll('.itp-group.is-needs .itp-row').length, 1);
  q<HTMLButtonElement>(m.host, '.itp-group.is-done .itp-group-toggle').click();
  assert.equal(q(m.host, '.itp-row[data-task="t1"] .itp-standing').textContent, 'Done');
  assert.equal(m.host.querySelector('.itp-row[data-task="t1"] .itp-card'), null);
  assert.ok(!(m.host.querySelector('.itp-row[data-task="t1"]')?.textContent ?? '').includes('session dropped'));
  assert.equal(q(m.host, '.itp-row[data-task="t2"] .itp-standing').textContent, 'The run did not succeed');
  assert.ok((m.host.querySelector('.itp-row[data-task="t2"] .itp-card')?.textContent ?? '').includes('still broken'));

  // Even when rendered with card: true (e.g. a stale decision card), renderCard shows Done and hides waitDetail.
  const cardHost = document.createElement('div');
  const staleDone = row({
    id: 't1',
    phase: 'done',
    waitReason: 'run_failed',
    waitDetail: { code: 'run_error', params: { error: 'session dropped' } },
    outputRev: 1,
  });
  lit.render(
    card.renderRow(
      {
        ctx: m.ctx,
        state: new card.RowState(),
        byId: () => new Map([[staleDone.id, staleDone]]),
        redraw: () => {},
        changed: () => {},
        reload: () => {},
      },
      'i1',
      staleDone,
      { selectable: false, card: true },
    ),
    cardHost,
  );
  assert.equal(q(cardHost, '.itp-card .itp-reason').textContent, 'Done');
  assert.equal(cardHost.querySelector('.itp-card .itp-why'), null);
});

test('stuck task and blocked landing handled by main agent render under working with Main agent handling, then enter Needs you once settled', () => {
  const m = mount();
  const b = board([
    row({
      id: 't1',
      phase: 'work',
      waitReason: 'run_failed',
      waitDetail: { code: 'run_error', params: { error: 'boom' } },
      managerHandling: true,
    }),
  ]);
  m.tab.update({
    ...b,
    iteration: {
      ...b.iteration,
      needs: 0,
      landing: { pending: 1, branch: 'iter/i1/landing', reason: 'merge_blocked', managerHandling: true },
    },
  });
  assert.equal(m.host.querySelectorAll('.itp-group.is-needs .itp-row').length, 0);
  assert.equal(m.host.querySelectorAll('.itp-group.is-working .itp-row').length, 1);
  assert.equal(q(m.host, '.itp-row[data-task="t1"] .itp-standing').textContent, 'Main agent handling');
  assert.match(q(m.host, '.itp-row[data-task="t1"] .itp-card.is-soft').textContent ?? '', /The run did not succeed/);
  const landingSoft = q(m.host, '.itp-itdec .itp-row.is-working .itp-card.is-soft');
  assert.equal(m.host.querySelector('.itp-itdec .itp-row.is-needs'), null);
  assert.match(landingSoft.textContent ?? '', /Main agent handling/);

  // Once main agent settles without resolving: both move into Needs you.
  m.tab.update({
    ...b,
    tasks: [
      row({
        id: 't1',
        phase: 'work',
        waitReason: 'run_failed',
        waitDetail: { code: 'run_error', params: { error: 'boom' } },
        managerHandling: false,
      }),
    ],
    iteration: {
      ...b.iteration,
      needs: 2,
      actions: ['retry_landing'],
      landing: { pending: 1, branch: 'iter/i1/landing', reason: 'merge_blocked', managerHandling: false },
    },
  });
  assert.equal(m.host.querySelectorAll('.itp-group.is-needs .itp-row').length, 1);
  assert.equal(q(m.host, '.itp-row[data-task="t1"] .itp-standing').textContent, 'The run did not succeed');
  assert.ok(m.host.querySelector('.itp-itdec .itp-row.is-needs'));
});
