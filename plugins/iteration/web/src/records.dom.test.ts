import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import type { FleetherdUI, WebviewClient } from 'fleetherd-webview-sdk';

let recordsMod: typeof import('./records.js');
let apiMod: typeof import('./api.js');
let i18nMod: typeof import('./i18n.js');
let lit: typeof import('lit-html');

before(async () => {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><body></body>');
  const g = globalThis as Record<string, unknown>;
  for (const k of [
    'window',
    'document',
    'Node',
    'HTMLElement',
    'HTMLInputElement',
    'HTMLTextAreaElement',
    'HTMLSelectElement',
    'Event',
    'MouseEvent',
    'KeyboardEvent',
    'DocumentFragment',
    'Element',
    'Comment',
    'Text',
  ]) {
    g[k] = k === 'window' ? dom.window : (dom.window as unknown as Record<string, unknown>)[k];
  }
  lit = await import('lit-html');
  apiMod = await import('./api.js');
  i18nMod = await import('./i18n.js');
  recordsMod = await import('./records.js');
});

function fakeUi(): FleetherdUI {
  const { html, nothing, render } = lit;
  return {
    html,
    nothing,
    render,
    renderNotice: ({ message }: { message: string }) => html`<div class="fh-notice">${message}</div>`,
    renderButton: ({ label, onClick }: { label: string; onClick?: () => void }) =>
      html`<button @click=${onClick}>${label}</button>`,
  } as unknown as FleetherdUI;
}

const flush = () => new Promise<void>((r) => setTimeout(r, 15));

test('records tab renders legacy memory history entries cleanly alongside normal entries', async () => {
  const methods: string[] = [];
  const client = {
    call: async (method: string) => {
      methods.push(method);
      if (method === 'ui.iteration.history.list') {
        return {
          items: [
            { id: 1, at: 1700000000000, kind: 'created', text: 'iteration created' },
            { id: 2, at: 1700000001000, kind: 'memory_put', text: 'saved note alpha' },
            { id: 3, at: 1700000002000, kind: 'memory_archived', text: 'archived note alpha' },
            { id: 4, at: 1700000003000, kind: 'memory_restored', text: 'restored note alpha' },
            { id: 5, at: 1700000004000, kind: 'memory_deleted', text: 'deleted note alpha' },
            { id: 6, at: 1700000005000, kind: 'session_taken_over', text: 'manual check' },
            { id: 7, at: 1700000006000, kind: 'session_handed_back', text: 'back to auto' },
          ],
        };
      }
      throw new Error(`unexpected ${method}`);
    },
  } as unknown as WebviewClient;

  const host = document.createElement('div');
  document.body.replaceChildren(host);
  const ctx = {
    client,
    ui: fakeUi(),
    api: new apiMod.Api(client),
    t: i18nMod.translator('en'),
    locale: 'en',
    openIteration() {},
    openCreate() {},
    openDecisions() {},
  };
  recordsMod.mount(
    {
      ctx,
      iteration: 'i-legacy',
      board: () => undefined,
      reload() {},
      applied() {},
    },
    host,
  );
  await flush();

  assert.deepEqual(methods, ['ui.iteration.history.list']);
  const text = host.textContent ?? '';
  assert.match(text, /Memory saved/);
  assert.match(text, /Memory archived/);
  assert.match(text, /Memory restored/);
  assert.match(text, /Memory deleted/);
  assert.match(text, /Session taken over/);
  assert.match(text, /Session handed back/);
  assert.match(text, /saved note alpha/);
  assert.match(text, /deleted note alpha/);
  assert.match(text, /manual check/);
  assert.match(text, /back to auto/);
});
