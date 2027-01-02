import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import type { FleetherdUI, UiListGroup, WebviewClient } from 'fleetherd-webview-sdk';
import type { Summary } from './api.js';
import type { Ctx } from './dom.js';

let side: typeof import('./side.js');
let apiMod: typeof import('./api.js');
let i18n: typeof import('./i18n.js');
let lit: typeof import('lit-html');

before(async () => {
  const { JSDOM } = await import('jsdom');
  const { window } = new JSDOM('<!doctype html><body></body>');
  const g = globalThis as Record<string, unknown>;
  for (const k of ['document', 'Node', 'HTMLElement', 'Event', 'DocumentFragment', 'Element', 'Comment', 'Text']) {
    g[k] = (window as unknown as Record<string, unknown>)[k];
  }
  g.window = window;
  lit = await import('lit-html');
  apiMod = await import('./api.js');
  i18n = await import('./i18n.js');
  side = await import('./side.js');
});

const summary = (id: string, state: string): Summary =>
  ({ id, title: id, state, counts: { total: 2, done: 1, working: 0, queued: 1, waiting: 0 } }) as unknown as Summary;

test('the list is headed by state, each with its number, in the order the plugin gave within one', async () => {
  let groups: readonly UiListGroup<Summary>[] = [];
  let listOpts: Record<string, unknown> | undefined;
  const ui = {
    html: lit.html,
    nothing: lit.nothing,
    render: lit.render,
    icon: () => '',
    renderStatusDot: () => '',
    renderBadge: () => '',
    createList: (opts: Record<string, unknown>) => {
      listOpts = opts;
      return {
        el: document.createElement('div'),
        setGroups: (next: readonly UiListGroup<Summary>[]) => (groups = next),
        setSelected: () => undefined,
        dispose: () => undefined,
      };
    },
  } as unknown as FleetherdUI;
  const iterations = [
    summary('run-1', 'running'),
    summary('ended', 'terminated'),
    summary('done', 'completed'),
    summary('run-2', 'draining'),
    summary('paused', 'paused'),
    summary('later-state', 'unheard_of'),
  ];
  const client = { call: async () => ({ iterations }) } as unknown as WebviewClient;
  const ctx = { ui, t: i18n.translator('zh-CN'), api: new apiMod.Api(client) } as unknown as Ctx;
  const list = side.mountList(ctx, document.createElement('div'));
  await list.refresh();
  assert.deepEqual(
    groups.map((g) => [g.label, g.items.map((i) => i.id)]),
    [
      ['进行中 3', ['run-1', 'run-2', 'later-state']],
      ['已暂停 1', ['paused']],
      ['已完成 1', ['done']],
      ['已终止 1', ['ended']],
    ],
  );
  assert.equal(listOpts?.framed, true);
});
