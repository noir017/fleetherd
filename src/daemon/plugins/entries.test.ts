import { describe, expect, it, vi } from 'vitest';
import {
  PluginEntryManager,
  resolveEntryIcon,
  summarizeDeclaredEntries,
  UI_ACTION_METHOD,
  UI_ENTRIES_CAPABILITY,
  UI_SET_ENTRIES_METHOD,
  type PluginEntryRuntime,
} from './entries.js';
import { GatewayPluginManifestSchema, type GatewayPluginManifest } from './manifest.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';
import type { PluginSession } from './session.js';

function baseManifest(
  id: string,
  entries: Record<string, unknown>[],
  views?: { id: string; title: string; place?: 'page' | 'topic' | 'side' }[]
): GatewayPluginManifest {
  return GatewayPluginManifestSchema.parse({
    apiVersion: 1,
    id,
    name: id,
    version: '1.0.0',
    entry: { runtime: 'node', path: 'plugin.js' },
    capabilities: { required: [UI_ENTRIES_CAPABILITY] },
    contributes: {
      ...(views ? { views: views.map((v) => ({ place: 'page' as const, ...v })) } : {}),
      entries,
    },
  });
}

function fakeRuntime(
  manifest: GatewayPluginManifest,
  overrides: Partial<PluginEntryRuntime> = {}
): PluginEntryRuntime {
  const session = {
    request: vi.fn(async () => ({ message: 'done' })),
  } as unknown as PluginSession;
  return {
    id: manifest.id,
    state: 'running',
    manifest,
    capabilities: [UI_ENTRIES_CAPABILITY],
    session,
    ...overrides,
  };
}

describe('contributes.entries manifest validation', () => {
  it('accepts valid entries with view or action and rejects invalid shapes', () => {
    const ok = baseManifest(
      'demo',
      [
        {
          id: 'board',
          where: 'activity',
          title: 'Board',
          icon: 'browser',
          show: 'always',
          view: 'board-view',
        },
        {
          id: 'ping',
          where: 'message-menu',
          title: 'Inspect',
          icon: 'plug',
          show: 'set',
          action: 'inspect',
        },
      ],
      [{ id: 'board-view', title: 'Board' }]
    );
    expect(ok.contributes?.entries).toHaveLength(2);

    const reject = (entries: Record<string, unknown>[], views?: { id: string; title: string }[]) =>
      GatewayPluginManifestSchema.safeParse({
        apiVersion: 1,
        id: 'bad',
        name: 'Bad',
        version: '1.0.0',
        entry: { runtime: 'node', path: 'p.js' },
        contributes: {
          ...(views ? { views: views.map((v) => ({ place: 'page' as const, ...v })) } : {}),
          entries,
        },
      }).success;

    // Duplicate IDs
    expect(
      reject([
        { id: 'dup', where: 'activity', title: 'A', icon: 'plug', show: 'always', action: 'a' },
        { id: 'dup', where: 'topic-menu', title: 'B', icon: 'plug', show: 'always', action: 'b' },
      ])
    ).toBe(false);

    // Neither view nor action
    expect(
      reject([{ id: 'x', where: 'activity', title: 'X', icon: 'plug', show: 'always' }])
    ).toBe(false);

    // Both view and action
    expect(
      reject(
        [
          {
            id: 'x',
            where: 'activity',
            title: 'X',
            icon: 'plug',
            show: 'always',
            view: 'v1',
            action: 'a1',
          },
        ],
        [{ id: 'v1', title: 'V1' }]
      )
    ).toBe(false);

    // Undeclared view
    expect(
      reject([
        { id: 'x', where: 'activity', title: 'X', icon: 'plug', show: 'always', view: 'missing' },
      ])
    ).toBe(false);

    // Unsafe icons: SVG, URL, HTML
    for (const badIcon of [
      '<svg><path/></svg>',
      'https://example.com/icon.png',
      'data:image/svg+xml;base64,abc',
      '<b>plug</b>',
      '../plug',
    ]) {
      expect(
        reject([
          { id: 'x', where: 'activity', title: 'X', icon: badIcon, show: 'always', action: 'a' },
        ])
      ).toBe(false);
    }
  });

  it('falls back unknown plain icon names to plug and marks iconFallback in summary', () => {
    expect(resolveEntryIcon('browser')).toEqual({ resolved: 'browser', fallback: false });
    expect(resolveEntryIcon('nonexistent-icon')).toEqual({ resolved: 'plug', fallback: true });

    const manifest = baseManifest('demo', [
      { id: 'e1', where: 'activity', title: 'One', icon: 'mystery-icon', show: 'always', action: 'go' },
    ]);
    const summary = summarizeDeclaredEntries(manifest.contributes?.entries);
    expect(summary).toHaveLength(1);
    expect(summary[0]).toMatchObject({
      id: 'e1',
      icon: 'mystery-icon',
      resolvedIcon: 'plug',
      iconFallback: true,
    });
  });
});

describe('PluginEntryManager', () => {
  it("tells where an entry's view shows, so a side view's activity sits on the right edge", () => {
    const m = baseManifest(
      'plugin-s',
      [
        { id: 'nav', where: 'activity', title: 'Nav', icon: 'iterate', show: 'always', view: 'side-list' },
        { id: 'page', where: 'activity', title: 'Page', icon: 'iterate', show: 'always', view: 'whole' },
        { id: 'act', where: 'activity', title: 'Act', icon: 'plug', show: 'always', action: 'go' },
      ],
      [
        { id: 'side-list', title: 'List', place: 'side' },
        { id: 'whole', title: 'Whole' },
      ]
    );
    const mgr = new PluginEntryManager({ getPlugin: () => fakeRuntime(m), listPlugins: () => [fakeRuntime(m)] });
    const byId = new Map(mgr.listEntries().map((e) => [e.id, e]));
    expect(byId.get('nav')?.place).toBe('side');
    expect(byId.get('page')?.place).toBe('page');
    expect(byId.get('act')?.place).toBeUndefined();
  });

  it('resolves always vs set visibility, global vs conversation scopes, and config order', () => {
    const mA = baseManifest(
      'plugin-a',
      [
        { id: 'act', where: 'activity', title: 'Alpha', icon: 'browser', show: 'always', view: 'v-a' },
        { id: 'tool', where: 'topic-tool', title: 'Tool', icon: 'plug', show: 'set', action: 'run' },
      ],
      [{ id: 'v-a', title: 'Alpha' }]
    );
    const mB = baseManifest('plugin-b', [
      { id: 'act-b', where: 'activity', title: 'Beta', icon: 'plug', show: 'always', action: 'go' },
    ]);
    const plugins = new Map<string, PluginEntryRuntime>([
      ['plugin-a', fakeRuntime(mA)],
      ['plugin-b', fakeRuntime(mB)],
    ]);
    const granted = new Set(['web#main#t1', 'web#main#t2']);
    const onChanged = vi.fn();

    const mgr = new PluginEntryManager({
      getPlugin: (id) => plugins.get(id),
      listPlugins: () => [...plugins.values()],
      isKnownConversation: (_pid, conv) => granted.has(conv),
      onChange: onChanged,
    });

    // Initial: declared entries returned in config order; always=visible, show:set=hidden
    const initial = mgr.listEntries();
    expect(initial.map((e) => `${e.pluginId}:${e.id}:${e.visible}`)).toEqual([
      'plugin-a:act:true',
      'plugin-a:tool:false',
      'plugin-b:act-b:true',
    ]);

    // Global set-entries adds badge to always entry
    mgr.setEntries('plugin-a', {
      items: [{ id: 'act', visible: true, badge: 3 }],
    });
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(mgr.listEntries().find((e) => e.id === 'act')?.badge).toBe(3);

    // Conversation-scoped set-entries enables tool only in t1
    mgr.setEntries('plugin-a', {
      conversation: 'web#main#t1',
      items: [{ id: 'tool', visible: true, title: 'T1 Tool', badge: 'dot' }],
    });
    const listAfter = mgr.listEntries();
    const toolEntry = listAfter.find((e) => e.id === 'tool');
    expect(toolEntry?.visible).toBe(false);
    expect(toolEntry?.topics?.['web#main#t1']).toEqual({
      visible: true,
      title: 'T1 Tool',
      badge: 'dot',
    });
    expect(mgr.isEntryVisible('plugin-a', 'tool', 'web#main#t1')).toBe(true);
    expect(mgr.isEntryVisible('plugin-a', 'tool', 'web#main#t2')).toBe(false);

    // Full replacement clears previous item in that scope
    mgr.setEntries('plugin-a', {
      conversation: 'web#main#t1',
      items: [],
    });
    expect(mgr.listEntries().find((e) => e.id === 'tool')?.topics).toBeUndefined();

    // Ungranted conversation rejected
    expect(() =>
      mgr.setEntries('plugin-a', {
        conversation: 'web#main#secret',
        items: [{ id: 'tool', visible: true }],
      })
    ).toThrowError(PluginRpcError);
    try {
      mgr.setEntries('plugin-a', {
        conversation: 'web#main#secret',
        items: [{ id: 'tool', visible: true }],
      });
    } catch (err) {
      expect((err as PluginRpcError).code).toBe(PROTOCOL_ERROR_CODES.PERMISSION_DENIED);
    }

    // Clear plugin removes dynamic state
    mgr.setEntries('plugin-a', { items: [{ id: 'act', visible: true, badge: 9 }] });
    expect(mgr.listEntries().find((e) => e.id === 'act')?.badge).toBe(9);
    mgr.clearPlugin('plugin-a');
    expect(mgr.listEntries().find((e) => e.id === 'act')?.badge).toBeNull();
  });

  it('dispatches ui.action with gateway-minted context and validates openView / visibility / running state', async () => {
    const manifest = baseManifest(
      'demo',
      [
        { id: 'act', where: 'message-menu', title: 'Inspect', icon: 'plug', show: 'set', action: 'inspect' },
        { id: 'view-only', where: 'activity', title: 'View', icon: 'plug', show: 'always', view: 'main' },
      ],
      [{ id: 'main', title: 'Main View' }]
    );
    const requestMock = vi.fn(async () => ({
      message: 'Inspected',
      openView: { view: 'main', params: { msg: 'm-1' } },
    }));
    const rt = fakeRuntime(manifest, {
      session: { request: requestMock } as unknown as PluginSession,
    });
    let current: PluginEntryRuntime | undefined = rt;

    const mgr = new PluginEntryManager({
      getPlugin: (id) => (id === 'demo' ? current : undefined),
      listPlugins: () => (current ? [current] : []),
      isKnownConversation: () => true,
    });

    // Hidden show:set entry cannot be triggered
    const hiddenRes = await mgr.invokeAction({
      plugin: 'demo',
      entry: 'act',
      conversation: 'web#main#t1',
      topic: 't1',
      message: 'm-1',
    });
    expect(hiddenRes).toMatchObject({ ok: false, status: 403, code: 'entry_not_visible' });

    // Make visible in t1 and trigger
    mgr.setEntries('demo', {
      conversation: 'web#main#t1',
      items: [{ id: 'act', visible: true }],
    });
    const okRes = await mgr.invokeAction({
      plugin: 'demo',
      entry: 'act',
      conversation: 'web#main#t1',
      topic: 't1',
      message: 'm-1',
    });
    expect(okRes).toEqual({
      ok: true,
      message: 'Inspected',
      openView: {
        plugin: 'demo',
        view: 'main',
        title: 'Main View',
        params: { msg: 'm-1' },
      },
    });
    expect(requestMock).toHaveBeenCalledWith(
      UI_ACTION_METHOD,
      {
        entry: 'act',
        action: 'inspect',
        context: {
          operator: 'owner',
          actor: 'operator',
          pluginId: 'demo',
          conversation: 'web#main#t1',
          topic: 't1',
          message: 'm-1',
        },
      },
      expect.any(Object)
    );

    // Undeclared openView rejected
    requestMock.mockResolvedValueOnce({ openView: { view: 'unknown-view' } } as never);
    const badView = await mgr.invokeAction({
      plugin: 'demo',
      entry: 'act',
      conversation: 'web#main#t1',
    });
    expect(badView).toMatchObject({ ok: false, status: 502, code: 'invalid_response' });

    // Non-action (view-only) entry rejected
    const notAction = await mgr.invokeAction({ plugin: 'demo', entry: 'view-only' });
    expect(notAction).toMatchObject({ ok: false, status: 400 });

    // Stopped plugin rejected with 409
    current = { ...rt, state: 'stopped', session: undefined };
    const stoppedRes = await mgr.invokeAction({
      plugin: 'demo',
      entry: 'act',
      conversation: 'web#main#t1',
    });
    expect(stoppedRes).toMatchObject({ ok: false, status: 409, code: 'plugin_not_running' });

    expect(UI_SET_ENTRIES_METHOD).toBe('ui.set-entries');
  });

  it('accepts localized titles in dynamic ui.set-entries and rejects malformed ones', async () => {
    const manifest = baseManifest(
      'demo',
      [
        {
          id: 'board',
          where: 'activity',
          title: { default: 'Board', 'zh-CN': '看板' },
          icon: 'plug',
          show: 'set',
          view: 'board-view',
        },
      ],
      [{ id: 'board-view', title: 'Board' }]
    );
    const rt = fakeRuntime(manifest);
    const mgr = new PluginEntryManager({
      listPlugins: () => [rt],
      getPlugin: (id) => (id === 'demo' ? rt : undefined),
    });

    mgr.setEntries('demo', {
      items: [{ id: 'board', visible: true, title: { default: 'Board (2)', 'zh-CN': '看板 (2)' }, badge: 2 }],
    });
    const listed = mgr.listEntries();
    expect(listed[0]?.title).toEqual({ default: 'Board (2)', 'zh-CN': '看板 (2)' });

    expect(() =>
      mgr.setEntries('demo', {
        items: [{ id: 'board', visible: true, title: { 'zh-CN': '缺默认' } }],
      })
    ).toThrow(PluginRpcError);
  });
});
