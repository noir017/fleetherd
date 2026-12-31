import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import type { FleetherdUI, WebviewClient } from 'fleetherd-webview-sdk';
import type { MemoryNote, MemoryRevision, Summary } from './api.js';

let memory: typeof import('./memory.js');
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
  memory = await import('./memory.js');
});

function fakeUi(toasts: string[]): FleetherdUI {
  const { html, nothing, render } = lit;
  return {
    html,
    nothing,
    render,
    renderNotice: (o: { message: unknown }) => html`<div class="fh-notice">${o.message}</div>`,
    showToast: (m: string) => {
      toasts.push(m);
      return { el: document.createElement('div'), dismiss() {}, dispose() {} };
    },
  } as unknown as FleetherdUI;
}

const summary: Summary = {
  id: 'i1',
  title: 'Iter 1',
  state: 'running',
  host: 'local',
  root: '/r',
  concurrency: 1,
  verification: 'none',
  acceptance: 'all',
  counts: { total: 1, working: 0, waiting: 0, queued: 1, done: 0 },
  createdAt: 0,
  updatedAt: 0,
};

const flush = () => new Promise((r) => setTimeout(r, 0));

function setup(initial: MemoryNote[], revisions: Record<string, MemoryRevision[]> = {}) {
  const toasts: string[] = [];
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  let store = [...initial];
  const client = {
    call: async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === 'ui.iteration.memory.list') {
        if (typeof params.key === 'string') {
          const note = store.find((n) => n.key === params.key);
          if (!note) throw new Error('not found');
          return { iteration: 'i1', space: 'iter:i1', note, revisions: revisions[note.key] ?? [] };
        }
        const q = typeof params.query === 'string' ? params.query.toLowerCase() : '';
        const inc = Boolean(params.includeArchived);
        const notes = store.filter((n) => (inc || !n.archived) && (!q || n.key.toLowerCase().includes(q) || n.content.toLowerCase().includes(q)));
        return { iteration: 'i1', space: 'iter:i1', notes, total: notes.length, hasMore: false };
      }
      if (method === 'ui.iteration.memory.put') {
        const key = String(params.key);
        const prev = store.find((n) => n.key === key);
        const next: MemoryNote = {
          space: 'iter:i1',
          key,
          title: typeof params.title === 'string' ? params.title : prev?.title,
          category: typeof params.category === 'string' ? params.category : prev?.category,
          tags: Array.isArray(params.tags) ? (params.tags as string[]) : prev?.tags,
          content: String(params.content),
          pinned: Boolean(params.pinned),
          priority: 0,
          archived: false,
          version: (prev?.version ?? 0) + 1,
          createdBy: prev?.createdBy ?? 'human',
          updatedBy: 'human',
          humanProtected: false,
          source: { kind: String(params.sourceKind ?? 'human'), ref: 'web', note: typeof params.sourceNote === 'string' ? params.sourceNote : undefined },
          createdAt: prev?.createdAt ?? 1000,
          updatedAt: 2000,
        };
        store = prev ? store.map((n) => (n.key === key ? next : n)) : [next, ...store];
        return { iteration: 'i1', space: 'iter:i1', note: next, created: !prev };
      }
      if (method === 'ui.iteration.memory.delete') {
        const key = String(params.key);
        const mode = String(params.mode ?? 'delete');
        if (mode === 'delete') {
          store = store.filter((n) => n.key !== key);
          return { iteration: 'i1', space: 'iter:i1', key, mode, version: 2 };
        }
        store = store.map((n) => (n.key === key ? { ...n, archived: mode === 'archive', version: n.version + 1 } : n));
        return { iteration: 'i1', space: 'iter:i1', key, mode, version: 2 };
      }
      return {};
    },
  } as unknown as WebviewClient;
  const ctx = {
    client,
    ui: fakeUi(toasts),
    api: new api.Api(client),
    t: i18n.translator('en'),
    locale: 'en',
    openIteration() {},
    openCreate() {},
    openDecisions() {},
  };
  const host = document.createElement('div');
  document.body.replaceChildren(host);
  const part = memory.mountMemory({ ctx, iteration: 'i1', reload() {}, applied() {}, board: () => undefined }, host);
  part.update(summary, 1);
  return { host, calls, toasts, part };
}

test('memory section renders provenance, creates/edits notes, views revisions, and archives/deletes', async () => {
  const seed: MemoryNote = {
    space: 'iter:i1',
    key: 'decision/api',
    title: 'API format',
    category: 'decision',
    tags: ['api'],
    content: 'Use JSON-RPC',
    pinned: true,
    priority: 10,
    archived: false,
    version: 1,
    createdBy: 'agent',
    updatedBy: 'agent',
    updatedById: 'codex',
    humanProtected: false,
    source: { kind: 'review', ref: 't1:r1', note: 'confirmed in review' },
    createdAt: 1000,
    updatedAt: 1500,
  };
  const rev: MemoryRevision = {
    id: 1,
    space: 'iter:i1',
    key: 'decision/api',
    version: 1,
    op: 'put',
    content: 'Use JSON-RPC',
    pinned: true,
    priority: 10,
    archived: false,
    author: 'agent',
    authorId: 'codex',
    source: { kind: 'review', ref: 't1:r1', note: 'confirmed in review' },
    createdAt: 1500,
  };
  const { host, calls } = setup([seed], { 'decision/api': [rev] });
  await flush();

  assert.match(host.textContent ?? '', /API format/);
  assert.match(host.textContent ?? '', /review · t1:r1 · confirmed in review/);

  // Toggle revisions
  const revBtn = host.querySelector<HTMLButtonElement>('[data-mem-revs="decision/api"]');
  assert.ok(revBtn);
  revBtn.click();
  await flush();
  assert.ok(host.querySelector('.itp-mem-revs'));
  assert.match(host.querySelector('.itp-mem-revs')?.textContent ?? '', /v1/);

  // Edit existing note (sends expectedVersion: 1)
  const editBtn = host.querySelector<HTMLButtonElement>('[data-mem-edit="decision/api"]');
  assert.ok(editBtn);
  editBtn.click();
  const textarea = host.querySelector<HTMLTextAreaElement>('textarea');
  assert.ok(textarea);
  textarea.value = 'Use JSON-RPC v2';
  textarea.dispatchEvent(new Event('input'));
  host.querySelector<HTMLButtonElement>('[data-mem-save]')?.click();
  await flush();
  const putCall = calls.find((c) => c.method === 'ui.iteration.memory.put');
  assert.ok(putCall);
  assert.equal(putCall.params.key, 'decision/api');
  assert.equal(putCall.params.expectedVersion, 1);
  assert.equal(putCall.params.content, 'Use JSON-RPC v2');

  // Archive note
  host.querySelector<HTMLButtonElement>('[data-mem-toggle="decision/api"]')?.click();
  await flush();
  const archCall = calls.find((c) => c.method === 'ui.iteration.memory.delete');
  assert.ok(archCall);
  assert.equal(archCall.params.mode, 'archive');
  assert.equal(archCall.params.expectedVersion, 2);
});

test('memory section creates a new note via add form', async () => {
  const { host, calls } = setup([]);
  await flush();
  assert.match(host.textContent ?? '', /No memory notes yet/);

  host.querySelector<HTMLButtonElement>('[data-mem-add]')?.click();
  const inputs = host.querySelectorAll<HTMLInputElement>('.itp-mem-form input[type="text"]');
  const keyInput = inputs[0];
  const titleInput = inputs[1];
  const catInput = inputs[2];
  const tagsInput = inputs[3];
  const srcInput = inputs[4];
  assert.ok(keyInput && titleInput && catInput && tagsInput && srcInput);
  keyInput.value = 'pitfall/lock';
  keyInput.dispatchEvent(new Event('input'));
  titleInput.value = 'SQLite lock';
  titleInput.dispatchEvent(new Event('input'));
  catInput.value = 'pitfall';
  catInput.dispatchEvent(new Event('input'));
  tagsInput.value = 'db, retry';
  tagsInput.dispatchEvent(new Event('input'));
  srcInput.value = 'from test run';
  srcInput.dispatchEvent(new Event('input'));
  const textarea = host.querySelector<HTMLTextAreaElement>('.itp-mem-form textarea');
  assert.ok(textarea);
  textarea.value = 'Keep busy_timeout enabled.';
  textarea.dispatchEvent(new Event('input'));

  host.querySelector<HTMLButtonElement>('[data-mem-save]')?.click();
  await flush();

  const putCall = calls.find((c) => c.method === 'ui.iteration.memory.put');
  assert.ok(putCall);
  assert.equal(putCall.params.key, 'pitfall/lock');
  assert.deepEqual(putCall.params.tags, ['db', 'retry']);
  assert.equal(putCall.params.sourceNote, 'from test run');
  assert.match(host.textContent ?? '', /SQLite lock/);
});
