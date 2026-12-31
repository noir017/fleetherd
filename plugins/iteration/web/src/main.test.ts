import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WEBVIEW_UI_GLOBAL, WEBVIEW_UI_VERSION, type WebviewClient, type WebviewOpenViewOptions } from 'fleetherd-webview-sdk';
import { PAGE_VIEW } from './dom.js';
import { makeCtx } from './main.js';

test('openIteration, openCreate, and openDecisions open page views in tab mode', () => {
  const prev = (globalThis as Record<string, unknown>)[WEBVIEW_UI_GLOBAL];
  (globalThis as Record<string, unknown>)[WEBVIEW_UI_GLOBAL] = { version: WEBVIEW_UI_VERSION };
  try {
    const calls: Array<{ view: string; options?: WebviewOpenViewOptions }> = [];
    const client = {
      openView: (view: string, options?: WebviewOpenViewOptions) => calls.push({ view, options }),
    } as unknown as WebviewClient;
    const ctx = makeCtx(client, 'en-US');

    ctx.openIteration('it-1', 'Alpha');
    ctx.openCreate();
    ctx.openDecisions();

    assert.deepEqual(calls, [
      { view: PAGE_VIEW, options: { params: { iteration: 'it-1' }, key: 'iteration:it-1', title: 'Alpha', mode: 'tab' } },
      { view: PAGE_VIEW, options: { params: { page: 'create' }, key: 'create', title: ctx.t('new'), mode: 'tab' } },
      { view: PAGE_VIEW, options: { params: { page: 'decisions' }, key: 'decisions', title: ctx.t('decide'), mode: 'tab' } },
    ]);
  } finally {
    if (prev === undefined) delete (globalThis as Record<string, unknown>)[WEBVIEW_UI_GLOBAL];
    else (globalThis as Record<string, unknown>)[WEBVIEW_UI_GLOBAL] = prev;
  }
});
