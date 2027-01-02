// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  GatewayPluginDetail,
  GatewayPluginListItem,
  GatewayPluginLogsResult,
  GatewayPluginSettingsUpdateResult,
  GatewayPluginSettingsView,
} from '../workbench.js';
import { html } from './client/base/html.js';
import { icon, type IconName } from './icons.js';
import { createGatewayPluginsPlugin } from './client/features/gateway-plugins/plugin.js';
import type { PluginViewDockAdapter } from './client/features/gateway-plugins/view-placement.js';
import { setLocale } from './client/i18n/index.js';
import { PluginManager } from './client/plugins/host.js';
import {
  createExtrasLoader,
  createLazyGatewayPluginsPlugin,
  type WorkbenchExtrasModule,
} from './client/plugins/lazy-extras.js';
import { ContributionRegistry, type PluginTopicsBridge, WebuiEventBus } from './client/plugins/registry.js';
import type { ApiClient } from './client/services/api.js';
import { StorageService, type StorageLike } from './client/services/storage.js';
import { mountWorkbench } from './client/workbench/shell.js';

function makeStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

function sampleListItem(overrides: Partial<GatewayPluginListItem> = {}): GatewayPluginListItem {
  return {
    id: 'demo.monitor',
    dirName: 'demo-monitor',
    name: 'Demo Monitor',
    version: '1.2.0',
    state: 'running',
    failureCount: 0,
    capabilities: {
      declared: { required: ['events.read'], optional: ['notify.send'] },
      granted: ['events.read'],
    },
    hasSettings: true,
    needsAttention: false,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function sampleSettings(revision = 3): GatewayPluginSettingsView {
  return {
    revision,
    groups: [
      {
        name: '基础设置',
        items: [
          {
            key: 'endpoint',
            title: 'Endpoint label',
            description: 'Display label for target',
            group: '基础设置',
            type: 'string',
            secret: false,
            isDefault: true,
            value: 'alpha',
            default: 'alpha',
          },
          {
            key: 'mode',
            title: 'Run mode',
            group: '基础设置',
            type: 'string',
            secret: false,
            isDefault: true,
            value: 'fast',
            default: 'fast',
            enum: ['fast', 'safe'],
          },
          {
            key: 'intervalSec',
            title: 'Interval (s)',
            group: '基础设置',
            type: 'integer',
            secret: false,
            isDefault: false,
            value: 30,
            default: 60,
            min: 5,
            max: 300,
          },
          {
            key: 'verbose',
            title: 'Verbose output',
            group: '基础设置',
            type: 'boolean',
            secret: false,
            isDefault: true,
            value: false,
            default: false,
          },
        ],
      },
      {
        name: 'Auth',
        items: [
          {
            key: 'apiToken',
            title: 'API Token',
            description: 'Token env reference',
            group: 'Auth',
            type: 'string',
            secret: true,
            isDefault: false,
            secretSet: true,
            secretState: 'set',
            envVar: 'DEMO_API_TOKEN',
          },
        ],
      },
    ],
  };
}

interface MockBackend {
  list: GatewayPluginListItem[];
  details: Map<string, GatewayPluginDetail>;
  logs: Map<string, GatewayPluginLogsResult>;
  postHandler: (body: Record<string, unknown>) => Promise<{ status: number; body: unknown }>;
  postCalls: Record<string, unknown>[];
  entries?: unknown[];
  modelsByAgent?: Record<
    string,
    { ok: true; options: { value: string; name?: string }[] } | { ok: false; reason?: string; text?: string }
  >;
  modelCalls?: string[];
}

function makeHarness(
  backend: MockBackend,
  opts: {
    lazy?: boolean;
    now?: () => number;
    extraSections?: boolean;
    withDock?: boolean;
    agentCatalog?: {
      current: string;
      groups: { name: string; agents: { id: string; kind?: string; harness: string; model?: string }[] }[];
    } | null;
  } = {},
) {
  document.body.innerHTML = '<div id="workbench-root"></div>';
  const registry = new ContributionRegistry();
  const events = new WebuiEventBus();
  const storage = new StorageService('', makeStorage());
  const shell = mountWorkbench(document, {
    storage,
    registry,
    resolveIcon: (name) => icon(name as IconName),
    initialWidth: 1400,
    initialHeight: 900,
  });
  if (!shell) throw new Error('Failed to mount workbench shell');
  registry.registerView({
    id: 'topics',
    title: 'Topics',
    part: 'sidebar',
    component: () => ({ element: document.createElement('div'), init() {}, dispose() {} }),
  });
  registry.registerActivity({
    id: 'topics',
    title: 'Topics',
    icon: 'chat',
    view: 'topics',
    order: 10,
  });

  const getJsonImpl = async <T>(path: string): Promise<T> => {
      if (path === '/api/gateway-plugins') {
        return { ok: true, plugins: backend.list } as unknown as T;
      }
      if (path === '/api/gateway-plugins/entries') {
        return { ok: true, entries: backend.entries ?? [] } as unknown as T;
      }
      if (path.startsWith('/api/gateway-plugins/detail?')) {
        const id = new URL(path, 'http://localhost/').searchParams.get('id') ?? '';
        const found = backend.details.get(id);
        if (!found) throw new Error('404');
        return { ok: true, ...found } as unknown as T;
      }
      if (path.startsWith('/api/gateway-plugins/logs?')) {
        const id = new URL(path, 'http://localhost/').searchParams.get('id') ?? '';
        const found = backend.logs.get(id) ?? { pluginId: id, entries: [] };
        return { ok: true, ...found } as unknown as T;
      }
      if (path.startsWith('/api/models?')) {
        const agent = new URL(path, 'http://localhost/').searchParams.get('agent') ?? '';
        backend.modelCalls?.push(agent);
        const reply = backend.modelsByAgent?.[agent] ?? { ok: false, reason: 'none', text: 'No models' };
        return reply as unknown as T;
      }
      throw new Error(`Unexpected GET ${path}`);
  };
  const api: ApiClient = {
    get: vi.fn(),
    post: vi.fn(),
    getJson: vi.fn(getJsonImpl) as unknown as ApiClient['getJson'],
    postJson: vi.fn() as unknown as ApiClient['postJson'],
  };

  const fetchFn: typeof fetch = vi.fn(async (input, init) => {
    const url = String(input);
    if (url === '/api/gateway-plugins/views/open' && init?.method === 'POST') {
      const parsed = JSON.parse(String(init.body ?? '{}')) as { view?: string };
      return new Response(
        JSON.stringify({
          ok: true,
          instance: 'inst-page-1',
          title: parsed.view ?? 'Board',
          place: 'page',
          assets: { html: '<div class="demo-page-view">Board content</div>' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url === '/api/gateway-plugins/views/close' && init?.method === 'POST') {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url === '/api/gateway-plugins/settings' && init?.method === 'POST') {
      const parsed = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
      backend.postCalls.push(parsed);
      const reply = await backend.postHandler(parsed);
      return new Response(JSON.stringify(reply.body), {
        status: reply.status,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`Unexpected fetch ${url}`);
  });

  const topics: PluginTopicsBridge = {
    list: () => [],
    active: () => undefined,
    open: vi.fn(),
    insertIntoComposer: vi.fn(),
  };

  const manager = new PluginManager({ registry, events, storage, api, topics });
  let extrasImportCount = 0;

  const dockAdapter: PluginViewDockAdapter | undefined = opts.withDock
    ? {
        getMode: () => shell.getMode(),
        isSolo: () => shell.isSolo(),
        getEditorWidth: () => 1000,
        getActiveGroupId: () => shell.dock.getActiveGroupId(),
        getActiveGroupPanel: () => shell.dock.getActiveGroupPanel(),
        getGroups: () => shell.dock.getGroups(),
        getPanel: (id) => shell.dock.getPanel(id),
        setActiveGroup: (groupId) => shell.dock.setActiveGroup(groupId),
        removePanel: (id) => shell.dock.removePanel(id),
        maximizeGroup: (groupId) => shell.dock.maximizeGroup(groupId),
        exitMaximized: () => shell.dock.exitMaximized(),
        getMaximizedGroup: () => shell.dock.getMaximizedGroup(),
        closeMobileDrawers: () => shell.closeMobileDrawers(),
        openEditor: (kind, input, o) => shell.editors.open(kind, input, o),
        revealView: (id) => shell.views.reveal(id) !== undefined,
        onDidLayoutChange: shell.dock.onDidLayoutChange,
      }
    : undefined;

  const pluginDeps = {
    doc: document,
    win: window,
    fetchFn,
    now: opts.now,
    onBadgeChange: () => registry.refreshActivityBadges(),
    isDesktop: () => true,
    ...(opts.agentCatalog !== undefined
      ? {
          getAgentCatalog: () =>
            opts.agentCatalog
              ? {
                  current: opts.agentCatalog.current,
                  groups: opts.agentCatalog.groups.map((g) => ({
                    name: g.name,
                    agents: g.agents.map((a) => ({
                      id: a.id,
                      kind: a.kind ?? 'local',
                      harness: a.harness ?? 'custom',
                      ...(a.model !== undefined ? { model: a.model } : {}),
                    })),
                  })),
                }
              : null,
        }
      : {}),
    ...(dockAdapter ? { dock: dockAdapter } : {}),
    ...(opts.extraSections
      ? {
          sections: [
            {
              id: 'memory-ext',
              order: 10,
              render: (d: GatewayPluginDetail) => html`<div class="ext-memory">Memory for ${d.plugin.id}</div>`,
            },
          ],
        }
      : {}),
  };

  if (opts.lazy) {
    const loader = createExtrasLoader({
      bundleUrl: 'assets/workbench-extras-test.js',
      doc: document,
      importModule: async () => {
        extrasImportCount++;
        return {
          createGatewayPluginsPlugin: (d?: Parameters<typeof createGatewayPluginsPlugin>[0]) =>
            createGatewayPluginsPlugin(d),
          createSchedulesPlugin: () => ({ id: 'schedules', activate() {} }),
        } as unknown as WorkbenchExtrasModule;
      },
    });
    manager.register(createLazyGatewayPluginsPlugin(loader, pluginDeps), { builtin: true });
  } else {
    manager.register(createGatewayPluginsPlugin(pluginDeps), { builtin: true });
  }

  return {
    registry,
    events,
    shell,
    manager,
    api,
    fetchFn,
    getExtrasImportCount: () => extrasImportCount,
    dispose: () => {
      manager.dispose();
      shell.dispose();
      events.dispose();
      registry.dispose();
    },
  };
}

describe('page.dom.plugins: gateway plugins management page', () => {
  afterEach(() => {
    setLocale('en');
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('hides the left activity entry completely when no gateway plugins are configured', async () => {
    const backend: MockBackend = {
      list: [],
      details: new Map(),
      logs: new Map(),
      postHandler: async () => ({ status: 200, body: { ok: true } }),
      postCalls: [],
    };
    const h = makeHarness(backend, { lazy: true });
    await h.manager.activateAll();
    h.events.emit('stream.state', { state: 'open' });
    await flush();

    expect(document.querySelector('.wb-activity-item[data-activity-id="gateway-plugins"]')).toBeNull();
    expect(h.getExtrasImportCount()).toBe(0);
    h.dispose();
  });

  it('shows the left entry and attention badge without loading workbench-extras, and clears badge on recovery', async () => {
    const rejected = sampleListItem({
      id: 'bad.plugin',
      name: 'Bad Plugin',
      state: 'rejected',
      reason: 'manifest signature mismatch',
      needsAttention: true,
    });
    const backend: MockBackend = {
      list: [sampleListItem(), rejected],
      details: new Map(),
      logs: new Map(),
      postHandler: async () => ({ status: 200, body: { ok: true } }),
      postCalls: [],
    };
    const h = makeHarness(backend, { lazy: true });
    await h.manager.activateAll();
    h.events.emit('stream.state', { state: 'open' });
    await flush();

    const btn = document.querySelector<HTMLButtonElement>('.wb-activity-item[data-activity-id="gateway-plugins"]');
    expect(btn).not.toBeNull();
    expect(btn!.querySelector('svg.ic')).not.toBeNull();
    expect(btn!.textContent).toContain('1');
    // Crucial: badge rendered without pulling down workbench-extras!
    expect(h.getExtrasImportCount()).toBe(0);

    // Recover the plugin and emit gatewayPlugins.changed
    backend.list = [sampleListItem(), sampleListItem({ id: 'bad.plugin', name: 'Bad Plugin', state: 'running', needsAttention: false })];
    h.events.emit('gatewayPlugins.changed', undefined);
    await flush();

    const badge = btn!.querySelector('.wb-activity-badge');
    expect(badge === null || badge.textContent?.trim() === '').toBe(true);
    expect(h.getExtrasImportCount()).toBe(0);
    h.dispose();
  });

  it('renders grouped settings, secret env-var handling, logs, extension sections, and forbids install/enable/restart buttons', async () => {
    const plugin = sampleListItem({
      state: 'disabled',
      reason: 'crashed 3 times',
      failureCount: 3,
      nextRetryAt: 1_700_000_045_000,
      needsAttention: true,
    });
    const detail: GatewayPluginDetail = { plugin, settings: sampleSettings(3) };
    const backend: MockBackend = {
      list: [plugin],
      details: new Map([[plugin.id, detail]]),
      logs: new Map([
        [
          plugin.id,
          {
            pluginId: plugin.id,
            entries: [
              { ts: 1_700_000_001_000, line: 'started plugin ok', truncated: false },
              { ts: 1_700_000_002_000, line: 'very long output...', truncated: true },
            ],
          },
        ],
      ]),
      postHandler: async () => ({ status: 200, body: { ok: true } }),
      postCalls: [],
    };
    const h = makeHarness(backend, { now: () => 1_700_000_000_000, extraSections: true });
    await h.manager.activateAll();
    h.events.emit('stream.state', { state: 'open' });
    await flush();

    const actBtn = document.querySelector<HTMLButtonElement>('.wb-activity-item[data-activity-id="gateway-plugins"]')!;
    actBtn.click();
    await flush();

    // Sidebar list shows plugin name and state, plus gateway-vs-webui subtitle
    expect(document.querySelector('.fh-gwp-view-sub')).toBeNull();
    expect(document.querySelector('[data-gwp-id="demo.monitor"]')?.textContent).toContain('Demo Monitor');

    // Detail page auto-opened on desktop
    const editor = document.querySelector('.fh-gwp-editor')!;
    expect(editor).not.toBeNull();
    expect(editor.textContent).toContain('Demo Monitor');
    expect(editor.textContent).toContain('1.2.0');
    expect(editor.textContent).toContain('crashed 3 times');
    expect(editor.textContent).toContain('Retrying in 45s');
    expect(editor.textContent).toContain('events.read');
    expect(editor.textContent).toContain('notify.send');

    // Settings grouped: ungrouped '基础设置' renders as 'General' in English, plus 'Auth'
    const groups = [...editor.querySelectorAll('.fh-gwp-group-title')].map((el) => el.textContent?.trim());
    expect(groups).toEqual(['General', 'Auth']);

    // Switch to zh-CN and verify '基础设置'
    setLocale('zh-CN');
    await flush();
    const zhGroups = [...editor.querySelectorAll('.fh-gwp-group-title')].map((el) => el.textContent?.trim());
    expect(zhGroups).toEqual(['基础设置', 'Auth']);
    setLocale('en');
    await flush();

    // Secret control shows status + envVar name + .env hint, never a real secret value
    const secretItem = editor.querySelector('[data-setting-key="apiToken"]')!;
    expect(secretItem.textContent).toContain('Set');
    expect(secretItem.textContent).toContain('.env');
    const secretInput = secretItem.querySelector<HTMLInputElement>('input')!;
    expect(secretInput.value).toBe('DEMO_API_TOKEN');

    // Extension section rendered between settings and logs
    expect(editor.querySelector('[data-gwp-section="memory-ext"]')?.textContent).toContain('Memory for demo.monitor');

    // Logs block shows entries and truncated marker
    const logsSection = editor.querySelector('[data-gwp-section="logs"]')!;
    expect(logsSection.textContent).toContain('started plugin ok');
    expect(logsSection.querySelector('[data-gwp-log-truncated]')).not.toBeNull();

    // NO install, enable, disable, or restart buttons: only config.yaml enables a plugin
    const buttonTexts = [...editor.querySelectorAll('button')].map((b) => (b.textContent ?? '').toLowerCase());
    for (const forbidden of ['install', 'enable', 'disable', 'restart', '安装', '启用', '停用', '重启']) {
      expect(buttonTexts.some((t) => t.trim() === forbidden)).toBe(false);
    }

    h.dispose();
  });

  it('sends diff-only payload with revision, blocks empty number as 0, and handles validation, rejection, conflict, network error, and live updates without clobbering drafts', async () => {
    const plugin = sampleListItem();
    const settingsV3 = sampleSettings(3);
    const backend: MockBackend = {
      list: [plugin],
      details: new Map([[plugin.id, { plugin, settings: settingsV3 }]]),
      logs: new Map([[plugin.id, { pluginId: plugin.id, entries: [] }]]),
      postHandler: async () => ({
        status: 200,
        body: {
          ok: true,
          status: 'applied',
          revision: 4,
          message: 'Settings saved and applied.',
          settings: sampleSettings(4),
        } satisfies GatewayPluginSettingsUpdateResult,
      }),
      postCalls: [],
    };
    const h = makeHarness(backend);
    await h.manager.activateAll();
    h.events.emit('stream.state', { state: 'open' });
    await flush();

    document.querySelector<HTMLButtonElement>('.wb-activity-item[data-activity-id="gateway-plugins"]')!.click();
    await flush();

    const editor = document.querySelector('.fh-gwp-editor')!;
    const endpointInput = editor.querySelector<HTMLInputElement>('input[name="endpoint"]')!;
    const intervalInput = editor.querySelector<HTMLInputElement>('input[name="intervalSec"]')!;
    const saveBtn = () => editor.querySelector<HTMLButtonElement>('[data-gwp-save]')!;

    // 1. Empty number input is NOT 0: client blocks save and shows inline error
    intervalInput.value = '';
    intervalInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();
    saveBtn().click();
    await flush();
    expect(backend.postCalls.length).toBe(0);
    expect(editor.querySelector('[data-setting-key="intervalSec"] .fh-field-msg--err')?.textContent).toContain('0');

    // Restore valid number and edit endpoint + secret env var + restore default on intervalSec
    editor.querySelector<HTMLButtonElement>('[data-gwp-reset="intervalSec"]')!.click();
    endpointInput.value = 'beta';
    endpointInput.dispatchEvent(new Event('input', { bubbles: true }));
    const secretInput = editor.querySelector<HTMLInputElement>('input[name="apiToken"]')!;
    secretInput.value = 'NEW_TOKEN_VAR';
    secretInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();

    // 2. Live SSE update while form is dirty must NOT clobber user's edits!
    backend.details.set(plugin.id, {
      plugin: sampleListItem({ state: 'failed', reason: 'transient error' }),
      settings: settingsV3,
    });
    h.events.emit('gatewayPlugins.changed', undefined);
    await flush();
    expect(editor.textContent).toContain('transient error');
    expect(editor.querySelector<HTMLInputElement>('input[name="endpoint"]')!.value).toBe('beta');
    expect(editor.querySelector<HTMLInputElement>('input[name="apiToken"]')!.value).toBe('NEW_TOKEN_VAR');

    // 3. Validation failed (422) highlights the specific field and keeps drafts
    backend.postHandler = async () => ({
      status: 422,
      body: {
        ok: false,
        status: 422,
        code: 'validation_failed',
        revision: 3,
        error: 'Invalid settings',
        errors: [{ key: 'endpoint', error: 'Endpoint cannot be beta' }],
      },
    });
    saveBtn().click();
    await flush();
    expect(backend.postCalls[0]).toEqual({
      id: 'demo.monitor',
      revision: 3,
      set: { endpoint: 'beta', apiToken: { $env: 'NEW_TOKEN_VAR' } },
      unset: ['intervalSec'],
    });
    expect(editor.querySelector('[data-setting-key="endpoint"] .fh-field-msg--err')?.textContent).toContain('Endpoint cannot be beta');
    expect(editor.querySelector<HTMLInputElement>('input[name="endpoint"]')!.value).toBe('beta');

    // 4. Plugin rejected (422) shows reason and keeps drafts
    backend.postHandler = async () => ({
      status: 422,
      body: {
        ok: false,
        status: 422,
        code: 'plugin_rejected',
        statusDetail: 'rejected_by_plugin',
        revision: 3,
        error: 'Plugin rejected: unsupported value',
      },
    });
    saveBtn().click();
    await flush();
    expect(editor.textContent).toContain('Plugin rejected: unsupported value');
    expect(editor.querySelector<HTMLInputElement>('input[name="endpoint"]')!.value).toBe('beta');

    // 5. Conflict (409) fetches latest values, shows current vs yours, and lets user Keep mine & save
    const serverV5 = sampleSettings(5);
    serverV5.groups[0]!.items[0]!.value = 'gamma';
    backend.details.set(plugin.id, { plugin: sampleListItem(), settings: serverV5 });
    backend.postHandler = async (body) => {
      if (body.revision === 3) {
        return {
          status: 409,
          body: { ok: false, status: 409, code: 'revision_mismatch', revision: 5, error: 'Stale revision' },
        };
      }
      return {
        status: 200,
        body: {
          ok: true,
          status: 'saved_restart_required',
          reason: 'unsupported',
          revision: 6,
          message: 'Saved; will apply on next start.',
          settings: sampleSettings(6),
        },
      };
    };
    saveBtn().click();
    await flush();
    expect(editor.querySelector('[data-conflict-key="endpoint"]')?.textContent).toContain('gamma');
    expect(editor.querySelector('[data-conflict-key="endpoint"]')?.textContent).toContain('beta');

    editor.querySelector<HTMLButtonElement>('[data-gwp-conflict-keep-mine]')!.click();
    await flush();
    expect(backend.postCalls[backend.postCalls.length - 1]).toMatchObject({
      id: 'demo.monitor',
      revision: 5,
      set: { endpoint: 'beta', apiToken: { $env: 'NEW_TOKEN_VAR' } },
    });
    expect(editor.textContent).toContain('Saved; will apply on next start.');
    expect(editor.querySelector('[data-gwp-save]')).toBeNull();

    // 6. Network error keeps draft and offers Retry
    endpointInput.value = 'delta';
    endpointInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();
    backend.postHandler = async () => {
      throw new Error('offline');
    };
    saveBtn().click();
    await flush();
    expect(editor.querySelector('[data-gwp-retry-save]')).not.toBeNull();
    expect(editor.querySelector<HTMLInputElement>('input[name="endpoint"]')!.value).toBe('delta');

    h.dispose();
  });

  it('escapes HTML/XSS payloads in manifest fields, reasons, and logs without executing scripts or creating links', async () => {
    const xssImg = '<img src=x onerror="window.__gwpXss=1">';
    const xssScript = '<script>window.__gwpXss=2</script>';
    const rawUrl = 'https://evil.example/phish';
    const plugin = sampleListItem({
      name: `Plugin ${xssImg}`,
      state: 'rejected',
      reason: `Failed ${xssScript} see ${rawUrl}`,
      needsAttention: true,
    });
    const settings: GatewayPluginSettingsView = {
      revision: 1,
      groups: [
        {
          name: `Group ${xssImg}`,
          items: [
            {
              key: 'k1',
              title: `Title ${xssScript}`,
              description: `Desc ${rawUrl} ${xssImg}`,
              group: `Group ${xssImg}`,
              type: 'string',
              secret: false,
              isDefault: true,
              value: 'ok',
              default: 'ok',
            },
          ],
        },
      ],
    };
    const backend: MockBackend = {
      list: [plugin],
      details: new Map([[plugin.id, { plugin, settings }]]),
      logs: new Map([
        [
          plugin.id,
          {
            pluginId: plugin.id,
            entries: [{ ts: 1_700_000_000_000, line: `log ${xssImg} ${xssScript} ${rawUrl}`, truncated: false }],
          },
        ],
      ]),
      postHandler: async () => ({ status: 200, body: { ok: true } }),
      postCalls: [],
    };
    const h = makeHarness(backend);
    await h.manager.activateAll();
    h.events.emit('stream.state', { state: 'open' });
    await flush();

    document.querySelector<HTMLButtonElement>('.wb-activity-item[data-activity-id="gateway-plugins"]')!.click();
    await flush();

    const view = document.querySelector('.fh-gwp-view')!;
    const editor = document.querySelector('.fh-gwp-editor')!;

    expect(view.querySelectorAll('img, script, a').length).toBe(0);
    expect(editor.querySelectorAll('img, script, a').length).toBe(0);
    expect(editor.textContent).toContain(xssImg);
    expect(editor.textContent).toContain(xssScript);
    expect(editor.textContent).toContain(rawUrl);
    expect((window as unknown as Record<string, unknown>).__gwpXss).toBeUndefined();

    h.dispose();
  });

  it('renders declared services and service diagnostics in detail view', async () => {
    const plugin = sampleListItem({ id: 'svc.ui', name: 'Service UI' });
    const backend: MockBackend = {
      list: [plugin],
      details: new Map([
        [
          plugin.id,
          {
            plugin,
            services: {
              provides: [
                {
                  id: 'notes.store',
                  version: '1.2.0',
                  title: 'Notes Store',
                  registered: true,
                  status: 'available',
                  actions: [{ id: 'get', title: 'Get', effect: false }],
                  events: [{ id: 'changed', title: 'Changed' }],
                },
              ],
              uses: [
                {
                  id: 'metrics.sink',
                  requiredVersion: '^2.0.0',
                  optional: false,
                  status: 'version_mismatch',
                  providerId: 'metrics-plugin',
                  version: '1.5.0',
                  reason: 'provider version 1.5.0 does not satisfy ^2.0.0',
                  actions: [],
                  events: [],
                },
              ],
              diagnostics: [
                {
                  kind: 'version_mismatch',
                  serviceId: 'metrics.sink',
                  providerId: 'metrics-plugin',
                  requiredVersion: '^2.0.0',
                  providerVersion: '1.5.0',
                  message: 'metrics.sink requires ^2.0.0 but metrics-plugin provides 1.5.0',
                },
              ],
            },
          },
        ],
      ]),
      logs: new Map(),
      postHandler: async () => ({ status: 200, body: { ok: true } }),
      postCalls: [],
    };

    const h = makeHarness(backend);
    await h.manager.activateAll();
    h.events.emit('stream.state', { state: 'open' });
    await flush();

    document.querySelector<HTMLButtonElement>('.wb-activity-item[data-activity-id="gateway-plugins"]')!.click();
    await flush();

    const editor = document.querySelector('.fh-gwp-editor')!;
    expect(editor.textContent).toContain('notes.store');
    expect(editor.textContent).toContain('1.2.0');
    expect(editor.textContent).toContain('Available');
    expect(editor.textContent).toContain('metrics.sink');
    expect(editor.textContent).toContain('metrics-plugin@1.5.0');
    expect(editor.textContent).toContain('metrics.sink requires ^2.0.0');
    h.dispose();
  });

  it('edits list settings (add/edit/delete, host select, missing host warning, row-tracked validation errors)', async () => {
    const plugin = sampleListItem({ id: 'browser-bridge', name: 'Browser Bridge' });
    const makeSettings = (revision: number, items: GatewayPluginSettingsView['groups'][0]['items'][0]['items']): GatewayPluginSettingsView => ({
      revision,
      hosts: ['worker-a', 'worker-b'],
      groups: [
        {
          name: '基础设置',
          items: [
            {
              key: 'connections',
              title: 'Connections',
              group: '基础设置',
              type: 'list',
              secret: false,
              isDefault: !items || items.length === 0,
              itemTitle: 'Connection',
              keyField: 'name',
              maxItems: 50,
              fields: [
                { key: 'name', title: 'Alias', type: 'string', required: true },
                { key: 'url', title: 'Endpoint URL', type: 'string', required: true },
                { key: 'host', title: 'Host', type: 'host' },
                { key: 'auth', title: 'Auth Header', type: 'string', secret: true },
              ],
              items: items ?? [],
            },
          ],
        },
      ],
    });

    const backend: MockBackend = {
      list: [plugin],
      details: new Map([
        [
          'browser-bridge',
          {
            plugin,
            settings: makeSettings(1, [
              {
                values: { name: 'legacy', url: 'http://127.0.0.1:9220', host: 'gone-host' },
                secrets: { auth: { secretState: 'missing_env', envVar: 'OLD_TOKEN' } },
                issues: [
                  { field: 'host', kind: 'missing_host', message: 'host "gone-host" is no longer in config.yaml' },
                  { field: 'oldKey', kind: 'unknown_field', message: 'unknown stored field "oldKey"' },
                ],
              },
            ]),
          },
        ],
      ]),
      logs: new Map(),
      postHandler: async () => ({
        status: 422,
        body: {
          ok: false,
          code: 'validation_failed',
          revision: 1,
          errors: [{ key: 'connections[1].url', error: 'required field is missing' }],
          error: 'Validation failed',
        },
      }),
      postCalls: [],
    };

    const h = makeHarness(backend);
    await h.manager.activateAll();
    h.events.emit('stream.state', { state: 'open' });
    await flush();
    document.querySelector<HTMLButtonElement>('.wb-activity-item[data-activity-id="gateway-plugins"]')!.click();
    await flush();

    const editor = document.querySelector('.fh-gwp-editor')!;
    expect(editor.textContent).toContain('legacy');
    expect(editor.textContent).toContain('Removed host: gone-host');
    expect(editor.textContent).toContain('Unset: Auth Header');

    // Add a second connection (row index 1) and fill only name so validation fails on connections[1].url
    editor.querySelector<HTMLButtonElement>('[data-list-add="connections"]')!.click();
    await flush();
    const rowsAfterAdd = editor.querySelectorAll<HTMLElement>('.fh-gwp-list-row');
    expect(rowsAfterAdd).toHaveLength(2);
    const secondRowId = rowsAfterAdd[1]!.dataset.listRowId!;
    const secondNameInput = rowsAfterAdd[1]!.querySelector<HTMLInputElement>('input[name="name"]')!;
    secondNameInput.value = 'second-conn';
    secondNameInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();

    // Trigger save -> server returns error on connections[1].url
    editor.querySelector<HTMLButtonElement>('[data-gwp-save]')!.click();
    await flush();
    const secondRowEl = editor.querySelector<HTMLElement>(`[data-list-row-id="${secondRowId}"]`)!;
    expect(secondRowEl.classList.contains('has-error')).toBe(true);
    expect(secondRowEl.textContent).toContain('required field is missing');

    // Delete row 0 (legacy) -> secondRow shifts to index 0, but error MUST stay attached to secondRow!
    const firstRowId = rowsAfterAdd[0]!.dataset.listRowId!;
    editor.querySelector<HTMLButtonElement>(`[data-list-remove="${firstRowId}"]`)!.click();
    await flush();
    const remainingRows = editor.querySelectorAll<HTMLElement>('.fh-gwp-list-row');
    expect(remainingRows).toHaveLength(1);
    expect(remainingRows[0]!.dataset.listRowId).toBe(secondRowId);
    expect(remainingRows[0]!.classList.contains('has-error')).toBe(true);
    expect(remainingRows[0]!.textContent).toContain('required field is missing');

    // Fix url, save succeeds with expected array payload
    const urlInput = remainingRows[0]!.querySelector<HTMLInputElement>('input[name="url"]')!;
    urlInput.value = 'http://127.0.0.1:9229';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();

    backend.postHandler = async () => ({
      status: 200,
      body: {
        ok: true,
        status: 'applied',
        revision: 2,
        message: 'Saved and applied.',
        settings: makeSettings(2, [
          { values: { name: 'second-conn', url: 'http://127.0.0.1:9229' }, secrets: {} },
        ]),
      },
    });
    editor.querySelector<HTMLButtonElement>('[data-gwp-save]')!.click();
    await flush();

    const lastPost = backend.postCalls[backend.postCalls.length - 1] as { set?: Record<string, unknown> };
    expect(lastPost.set?.connections).toEqual([{ name: 'second-conn', url: 'http://127.0.0.1:9229' }]);
    expect(editor.textContent).toContain('Saved and applied.');
    h.dispose();
  });

  it('keeps default right-split and explicit fullscreen/new-tab behavior for regular plugin views', async () => {
    const plugin = sampleListItem({
      id: 'demo.views',
      dirName: 'demo-views',
      name: 'Demo Views',
      hasSettings: false,
      views: [{ id: 'board', title: 'Board', place: 'page' }],
      entries: [
        {
          id: 'open-board',
          where: 'activity',
          title: 'Board',
          icon: 'plug',
          resolvedIcon: 'plug',
          iconFallback: false,
          show: 'always',
          view: 'board',
        },
      ],
    });
    const backend: MockBackend = {
      list: [plugin],
      details: new Map(),
      logs: new Map(),
      entries: [
        {
          pluginId: 'demo.views',
          id: 'open-board',
          where: 'activity',
          title: 'Board',
          icon: 'plug',
          show: 'always',
          visible: true,
          place: 'page',
          view: 'board',
        },
      ],
      postHandler: async () => ({ status: 200, body: { ok: true } }),
      postCalls: [],
    };

    const h = makeHarness(backend, { withDock: true });
    h.registry.registerEditor({
      kind: 'topic',
      title: () => 'Main Topic',
      component: () => ({ element: document.createElement('div'), init() {}, dispose() {} }),
    });
    await h.manager.activateAll();
    h.shell.editors.open('topic', { id: 't1' }, { id: 'topic:t1' });
    h.events.emit('stream.state', { state: 'open' });
    await flush();
    await flush();

    expect(h.shell.dock.getGroups()).toHaveLength(1);

    // Default sidebar click for a regular plugin splits right beside the topic on wide desktop
    const btn = document.querySelector<HTMLButtonElement>(
      '.wb-activity-item[data-activity-id="gw-plugin-entry:demo.views:open-board"]',
    );
    expect(btn).not.toBeNull();
    btn!.click();
    await flush();
    await flush();

    expect(h.shell.dock.getGroups()).toHaveLength(2);
    expect(h.shell.dock.getMaximizedGroup()).toBeUndefined();

    // Explicit mode: 'new-tab' opens a browser tab without adding a group or panel
    const openSpy = vi.spyOn(window, 'open').mockReturnValue({} as Window);
    await h.registry.executeCommand('gateway-plugins.openView', {
      plugin: 'demo.views',
      view: 'board',
      mode: 'new-tab',
    });
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(h.shell.dock.getGroups()).toHaveLength(2);

    // Explicit mode: 'fullscreen' maximizes the group without creating a 3rd split
    await h.registry.executeCommand('gateway-plugins.openView', {
      plugin: 'demo.views',
      view: 'board',
      key: 'fs-board',
      mode: 'fullscreen',
    });
    await flush();
    expect(h.shell.dock.getGroups()).toHaveLength(2);
    expect(h.shell.dock.getMaximizedGroup()).toBeDefined();

    openSpy.mockRestore();
    h.dispose();
  });

  it('opens fullscreen views without splitting (solo or existing split), reuses open views, and restores layout on close', async () => {
    const plugin = sampleListItem({
      id: 'iteration',
      dirName: 'iteration',
      name: 'Iteration',
      hasSettings: false,
      views: [
        { id: 'iterations', title: 'Iteration', place: 'page' },
        { id: 'iterations-side', title: 'Iterations', place: 'side' },
      ],
    });
    const backend: MockBackend = {
      list: [plugin],
      details: new Map(),
      logs: new Map(),
      entries: [],
      postHandler: async () => ({ status: 200, body: { ok: true } }),
      postCalls: [],
    };

    const h = makeHarness(backend, { withDock: true });
    h.registry.registerEditor({
      kind: 'topic',
      title: () => 'Topic',
      component: () => ({ element: document.createElement('div'), init() {}, dispose() {} }),
    });
    await h.manager.activateAll();
    h.shell.editors.open('topic', { id: 't1' }, { id: 'topic:t1' });
    h.events.emit('stream.state', { state: 'open' });
    await flush();

    // 1. No split: opening with mode: 'fullscreen' opens in active group and maximizes it
    expect(h.shell.dock.getGroups()).toHaveLength(1);
    const mainGroupId = h.shell.dock.getGroups()[0]!.id;
    await h.registry.executeCommand('gateway-plugins.openView', {
      plugin: 'iteration',
      view: 'iterations',
      key: 'detail:it1',
      params: { iterationId: 'it1' },
      mode: 'fullscreen',
    });
    await flush();
    expect(h.shell.dock.getGroups()).toHaveLength(1);
    expect(h.shell.dock.getMaximizedGroup()).toBe(mainGroupId);
    const detailPanelId = h.shell.dock.getActiveGroupPanel()!;
    expect(detailPanelId).toContain('detail:it1');

    // Reopening the same key does not create a duplicate tab and keeps fullscreen
    h.shell.dock.exitMaximized();
    expect(h.shell.dock.getMaximizedGroup()).toBeUndefined();
    await h.registry.executeCommand('gateway-plugins.openView', {
      plugin: 'iteration',
      view: 'iterations',
      key: 'detail:it1',
      params: { iterationId: 'it1' },
      mode: 'fullscreen',
    });
    await flush();
    expect(h.shell.dock.getGroups()[0]!.getPanels().filter((p) => p.id === detailPanelId)).toHaveLength(1);
    expect(h.shell.dock.getMaximizedGroup()).toBe(mainGroupId);

    // Closing the fullscreen tab restores non-maximized layout with the original topic intact
    h.shell.dock.removePanel(detailPanelId);
    await flush();
    expect(h.shell.dock.getMaximizedGroup()).toBeUndefined();
    expect(h.shell.dock.getPanel('topic:t1')).toBeDefined();

    // 2. Existing split: opening with mode: 'fullscreen' does not add a 3rd group, maximizes active group, and restores both splits on close
    h.shell.editors.open('topic', { id: 't2' }, { id: 'topic:t2', position: { referencePanel: 'topic:t1', direction: 'right' } });
    expect(h.shell.dock.getGroups()).toHaveLength(2);
    h.shell.dock.setActiveGroup(mainGroupId);

    await h.registry.executeCommand('gateway-plugins.openView', {
      plugin: 'iteration',
      view: 'iterations',
      key: 'create',
      params: { mode: 'create' },
      mode: 'fullscreen',
    });
    await flush();
    expect(h.shell.dock.getGroups()).toHaveLength(2);
    expect(h.shell.dock.getMaximizedGroup()).toBe(mainGroupId);
    const createPanelId = h.shell.dock.getActiveGroupPanel()!;
    expect(createPanelId).toContain('create');

    h.shell.dock.removePanel(createPanelId);
    await flush();
    expect(h.shell.dock.getMaximizedGroup()).toBeUndefined();
    expect(h.shell.dock.getGroups()).toHaveLength(2);
    expect(h.shell.dock.getPanel('topic:t1')).toBeDefined();
    expect(h.shell.dock.getPanel('topic:t2')).toBeDefined();

    h.dispose();
  });

  it('opens mode: tab views as active-group tabs preserving sidebars and splits, reuses open tabs, and keeps mobile return', async () => {
    const plugin = sampleListItem({
      id: 'iteration',
      dirName: 'iteration',
      name: 'Iteration',
      hasSettings: false,
      views: [
        { id: 'iterations', title: 'Iteration', place: 'page' },
        { id: 'iterations-side', title: 'Iterations', place: 'side' },
      ],
    });
    const backend: MockBackend = {
      list: [plugin],
      details: new Map(),
      logs: new Map(),
      entries: [],
      postHandler: async () => ({ status: 200, body: { ok: true } }),
      postCalls: [],
    };

    const h = makeHarness(backend, { withDock: true });
    h.registry.registerEditor({
      kind: 'topic',
      title: () => 'Topic',
      component: () => ({ element: document.createElement('div'), init() {}, dispose() {} }),
    });
    await h.manager.activateAll();
    h.shell.editors.open('topic', { id: 't1' }, { id: 'topic:t1' });
    h.events.emit('stream.state', { state: 'open' });
    await flush();

    const mainGroupId = h.shell.dock.getGroups()[0]!.id;

    // 1. No split, both left and right sidebars open -> opens tab in active group, both sidebars stay open
    h.shell.setPartVisible('sidebar', true);
    h.shell.setPartVisible('secondary', true);
    await h.registry.executeCommand('gateway-plugins.openView', {
      plugin: 'iteration',
      view: 'iterations',
      key: 'iteration:it1',
      params: { iteration: 'it1' },
      title: 'Iter 1',
      mode: 'tab',
    });
    await flush();
    expect(h.shell.dock.getGroups()).toHaveLength(1);
    expect(h.shell.dock.getMaximizedGroup()).toBeUndefined();
    expect(h.shell.isPartVisible('sidebar')).toBe(true);
    expect(h.shell.isPartVisible('secondary')).toBe(true);
    const iterPanelId = h.shell.dock.getActiveGroupPanel()!;
    expect(iterPanelId).toContain('iteration:it1');
    expect(h.shell.dock.getGroups()[0]!.getPanels()).toHaveLength(2);

    // Clicking same iteration again switches back to it without duplicating or touching sidebars
    h.shell.dock.getPanel('topic:t1')!.focus();
    await h.registry.executeCommand('gateway-plugins.openView', {
      plugin: 'iteration',
      view: 'iterations',
      key: 'iteration:it1',
      params: { iteration: 'it1' },
      title: 'Iter 1',
      mode: 'tab',
    });
    await flush();
    expect(h.shell.dock.getActiveGroupPanel()).toBe(iterPanelId);
    expect(h.shell.dock.getGroups()[0]!.getPanels()).toHaveLength(2);
    expect(h.shell.isPartVisible('sidebar')).toBe(true);
    expect(h.shell.isPartVisible('secondary')).toBe(true);

    // 2. Sidebars closed -> opening New and Needs you keeps sidebars closed and adds tabs in active group
    h.shell.setPartVisible('sidebar', false);
    h.shell.setPartVisible('secondary', false);
    await h.registry.executeCommand('gateway-plugins.openView', {
      plugin: 'iteration',
      view: 'iterations',
      key: 'create',
      params: { page: 'create' },
      title: 'New',
      mode: 'tab',
    });
    await h.registry.executeCommand('gateway-plugins.openView', {
      plugin: 'iteration',
      view: 'iterations',
      key: 'decisions',
      params: { page: 'decisions' },
      title: 'Needs you',
      mode: 'tab',
    });
    await flush();
    expect(h.shell.dock.getGroups()).toHaveLength(1);
    expect(h.shell.dock.getMaximizedGroup()).toBeUndefined();
    expect(h.shell.isPartVisible('sidebar')).toBe(false);
    expect(h.shell.isPartVisible('secondary')).toBe(false);
    expect(h.shell.dock.getGroups()[0]!.getPanels()).toHaveLength(4);

    // 3. Existing split with right sidebar open -> opens in active split group, keeps 2 groups & sidebar state
    h.shell.setPartVisible('secondary', true);
    h.shell.editors.open('topic', { id: 't2' }, { id: 'topic:t2', position: { referencePanel: 'topic:t1', direction: 'right' } });
    expect(h.shell.dock.getGroups()).toHaveLength(2);
    const rightGroupId = h.shell.dock.getGroups().find((g) => g.id !== mainGroupId)!.id;
    h.shell.dock.setActiveGroup(rightGroupId);

    await h.registry.executeCommand('gateway-plugins.openView', {
      plugin: 'iteration',
      view: 'iterations',
      key: 'iteration:it2',
      params: { iteration: 'it2' },
      title: 'Iter 2',
      mode: 'tab',
    });
    await flush();
    expect(h.shell.dock.getGroups()).toHaveLength(2);
    expect(h.shell.dock.getMaximizedGroup()).toBeUndefined();
    expect(h.shell.isPartVisible('sidebar')).toBe(false);
    expect(h.shell.isPartVisible('secondary')).toBe(true);
    const iter2PanelId = h.shell.dock.getActiveGroupPanel()!;
    expect(iter2PanelId).toContain('iteration:it2');
    expect(h.shell.dock.getPanel(iter2PanelId)?.group).toBe(rightGroupId);

    h.dispose();
  });

  it('places settings before collapsed dev-info, shows save bar only when dirty, and shows restore-default only on modified items', async () => {
    const plugin = sampleListItem({
      id: 'layout.demo',
      name: 'Layout Demo',
      views: [{ id: 'board', title: 'Board', place: 'page' }],
      capabilities: {
        granted: ['ui.views', 'events.read'],
        declared: { required: ['events.read'], optional: ['ui.views'] },
      },
    });
    const detail: GatewayPluginDetail = {
      plugin,
      settings: sampleSettings(3),
    };
    const backend: MockBackend = {
      list: [plugin],
      details: new Map([[plugin.id, detail]]),
      logs: new Map([[plugin.id, { pluginId: plugin.id, entries: [{ ts: 1_700_000_001_000, line: 'boot ok', truncated: false }] }]]),
      postHandler: async () => ({ status: 200, body: { ok: true } }),
      postCalls: [],
    };
    const h = makeHarness(backend);
    await h.manager.activateAll();
    h.events.emit('stream.state', { state: 'open' });
    await flush();
    document.querySelector<HTMLButtonElement>('.wb-activity-item[data-activity-id="gateway-plugins"]')!.click();
    await flush();

    const editor = document.querySelector('.fh-gwp-editor')!;
    const settingsSec = editor.querySelector('[data-gwp-section="settings"]')!;
    const devInfo = editor.querySelector<HTMLDetailsElement>('details[data-gwp-section="dev-info"]')!;
    expect(settingsSec).not.toBeNull();
    expect(devInfo).not.toBeNull();
    // Settings appear before developer info
    expect(settingsSec.compareDocumentPosition(devInfo) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    // Developer info is collapsed by default
    expect(devInfo.open).toBe(false);
    // Management note is inside developer info and reflects fh plugins
    expect(devInfo.textContent).toContain('fh plugins');
    // Page view open button appears above settings
    const openBtn = editor.querySelector<HTMLButtonElement>('[data-gwp-view-open="board"]')!;
    expect(openBtn).not.toBeNull();
    expect(openBtn.compareDocumentPosition(settingsSec) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);

    // No save bar when clean
    expect(editor.querySelector('[data-gwp-save-bar]')).toBeNull();
    expect(editor.querySelector('[data-gwp-save]')).toBeNull();

    // Restore default only appears on modified/non-default items (intervalSec is non-default, endpoint is default)
    expect(editor.querySelector('[data-gwp-reset="intervalSec"]')).not.toBeNull();
    expect(editor.querySelector('[data-gwp-reset="endpoint"]')).toBeNull();

    // Edit endpoint -> save bar appears and restore-default appears for endpoint
    const endpointInput = editor.querySelector<HTMLInputElement>('input[name="endpoint"]')!;
    endpointInput.value = 'gamma';
    endpointInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();
    expect(editor.querySelector('[data-gwp-save-bar]')).not.toBeNull();
    expect(editor.querySelector('[data-gwp-save]')).not.toBeNull();
    expect(editor.querySelector('[data-gwp-reset="endpoint"]')).not.toBeNull();

    // Discard -> save bar disappears and endpoint restore-default disappears
    editor.querySelector<HTMLButtonElement>('[data-gwp-discard]')!.click();
    await flush();
    expect(editor.querySelector('[data-gwp-save-bar]')).toBeNull();
    expect(editor.querySelector('[data-gwp-reset="endpoint"]')).toBeNull();

    h.dispose();
  });

  it('collapses declared setting groups with status summary and auto-expands on rejected save', async () => {
    const plugin = sampleListItem({ id: 'group.demo', name: 'Group Demo' });
    const settings: GatewayPluginSettingsView = {
      revision: 1,
      groups: [
        {
          name: 'Common',
          items: [
            { key: 'mainAgent', title: 'Main Agent', group: 'Common', type: 'string', secret: false, default: 'gwt', value: 'gwt', isDefault: true },
          ],
        },
        {
          name: 'Watches',
          collapsed: true,
          items: [
            { key: 'w1', title: 'Watch 1', group: 'Watches', type: 'boolean', secret: false, default: true, value: true, isDefault: true },
            { key: 'w2', title: 'Watch 2', group: 'Watches', type: 'boolean', secret: false, default: true, value: true, isDefault: true },
            { key: 'w3', title: 'Watch 3', group: 'Watches', type: 'boolean', secret: false, default: false, value: false, isDefault: true },
          ],
        },
        {
          name: 'Roles',
          collapsed: true,
          items: [
            { key: 'dutyAgent', title: 'Duty Agent', group: 'Roles', type: 'string', secret: false, default: '', value: '', isDefault: true },
            { key: 'workAgent', title: 'Work Agent', group: 'Roles', type: 'string', secret: false, default: '', value: '', isDefault: true },
          ],
        },
      ],
    };
    const backend: MockBackend = {
      list: [plugin],
      details: new Map([[plugin.id, { plugin, settings }]]),
      logs: new Map(),
      postHandler: async () => ({
        status: 422,
        body: {
          ok: false,
          status: 422,
          code: 'validation_failed',
          revision: 1,
          error: 'Invalid settings',
          errors: [{ key: 'dutyAgent', error: 'Unknown agent id' }],
        },
      }),
      postCalls: [],
    };
    const h = makeHarness(backend);
    await h.manager.activateAll();
    h.events.emit('stream.state', { state: 'open' });
    await flush();
    document.querySelector<HTMLButtonElement>('.wb-activity-item[data-activity-id="gateway-plugins"]')!.click();
    await flush();

    const editor = document.querySelector('.fh-gwp-editor')!;
    const commonGroup = editor.querySelector<HTMLElement>('[data-setting-group="Common"]')!;
    const watchesGroup = editor.querySelector<HTMLElement>('[data-setting-group="Watches"]')!;
    const rolesGroup = editor.querySelector<HTMLElement>('[data-setting-group="Roles"]')!;

    // Undeclared group starts expanded; declared collapsed groups start collapsed with status
    expect(commonGroup.dataset.groupCollapsed).toBe('false');
    expect(watchesGroup.dataset.groupCollapsed).toBe('true');
    expect(rolesGroup.dataset.groupCollapsed).toBe('true');
    expect(watchesGroup.querySelector('[data-gwp-group-status]')?.textContent).toContain('2 on');
    expect(rolesGroup.querySelector('[data-gwp-group-status]')?.textContent).toContain('Default');

    // Edit dutyAgent inside Roles, collapse Roles again, then save -> server rejects -> Roles auto-expands & shows error
    rolesGroup.querySelector<HTMLButtonElement>('[data-gwp-group-toggle]')!.click();
    await flush();
    expect(rolesGroup.dataset.groupCollapsed).toBe('false');
    const dutyInput = rolesGroup.querySelector<HTMLInputElement>('input[name="dutyAgent"]')!;
    dutyInput.value = 'bad-agent';
    dutyInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();
    rolesGroup.querySelector<HTMLButtonElement>('[data-gwp-group-toggle]')!.click();
    await flush();
    expect(rolesGroup.dataset.groupCollapsed).toBe('true');
    expect(rolesGroup.querySelector('[data-gwp-group-status]')?.textContent).toContain('1 modified');

    editor.querySelector<HTMLButtonElement>('[data-gwp-save]')!.click();
    await flush();
    expect(rolesGroup.dataset.groupCollapsed).toBe('false');
    expect(rolesGroup.querySelector('[data-setting-key="dutyAgent"] .fh-field-msg--err')?.textContent).toContain('Unknown agent id');

    h.dispose();
  });

  it('surfaces plugin failure reason, service diagnostics, and CLI diagnostics at the top outside dev-info', async () => {
    const plugin = sampleListItem({
      id: 'diag.demo',
      name: 'Diag Demo',
      state: 'failed',
      reason: 'process exited with code 1',
      needsAttention: true,
    });
    const backend: MockBackend = {
      list: [plugin],
      details: new Map([
        [
          plugin.id,
          {
            plugin,
            settings: sampleSettings(1),
            services: {
              provides: [],
              uses: [],
              diagnostics: [
                { kind: 'missing_provider', serviceId: 'auth.core', message: 'auth.core has no provider' },
              ],
            },
            cli: {
              name: 'demo-cli',
              status: 'shadowed',
              subcommands: [],
              notices: ['demo-cli collides with an existing command on PATH'],
            },
          },
        ],
      ]),
      logs: new Map(),
      postHandler: async () => ({ status: 200, body: { ok: true } }),
      postCalls: [],
    };
    const h = makeHarness(backend);
    await h.manager.activateAll();
    h.events.emit('stream.state', { state: 'open' });
    await flush();
    document.querySelector<HTMLButtonElement>('.wb-activity-item[data-activity-id="gateway-plugins"]')!.click();
    await flush();

    const editor = document.querySelector('.fh-gwp-editor')!;
    const settingsSec = editor.querySelector('[data-gwp-section="settings"]')!;
    const devInfo = editor.querySelector<HTMLDetailsElement>('details[data-gwp-section="dev-info"]')!;
    const reasonBanner = editor.querySelector('[data-gwp-reason-banner]')!;
    const svcDiag = editor.querySelector('[data-gwp-service-diagnostics]')!;
    const cliDiag = editor.querySelector('[data-gwp-cli-diagnostics]')!;

    expect(devInfo.open).toBe(false);
    expect(devInfo.contains(reasonBanner)).toBe(false);
    expect(devInfo.contains(svcDiag)).toBe(false);
    expect(devInfo.contains(cliDiag)).toBe(false);
    expect(reasonBanner.compareDocumentPosition(settingsSec) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(svcDiag.compareDocumentPosition(settingsSec) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(cliDiag.compareDocumentPosition(settingsSec) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(reasonBanner.textContent).toContain('process exited with code 1');
    expect(svcDiag.textContent).toContain('auth.core has no provider');
    expect(cliDiag.textContent).toContain('demo-cli collides');

    h.dispose();
  });

  it('selects single agent, multi-agent CSV, and linked model with manual fallback', async () => {
    const plugin = sampleListItem({ id: 'picker.demo', name: 'Picker Demo' });
    const settings: GatewayPluginSettingsView = {
      revision: 1,
      groups: [
        {
          name: 'Roles',
          items: [
            {
              key: 'roles.main.agent',
              title: 'Main Agent',
              group: 'Roles',
              type: 'string',
              kind: 'agent',
              secret: false,
              default: '',
              value: 'alpha',
              isDefault: false,
              emptyLabel: { default: 'Use default', 'zh-CN': '使用默认' },
            },
            {
              key: 'roles.main.model',
              title: 'Main Model',
              group: 'Roles',
              type: 'string',
              kind: 'model',
              agentSetting: 'roles.main.agent',
              secret: false,
              default: '',
              value: '',
              isDefault: true,
              emptyLabel: { default: 'Follow Main Agent', 'zh-CN': '跟随主 Agent' },
            },
            {
              key: 'proxy.allowed_agents',
              title: 'Allowed Agents',
              group: 'Roles',
              type: 'string',
              kind: 'agents',
              secret: false,
              default: '',
              value: '',
              isDefault: true,
            },
          ],
        },
      ],
    };
    const backend: MockBackend = {
      list: [plugin],
      details: new Map([[plugin.id, { plugin, settings }]]),
      logs: new Map(),
      postHandler: async () => ({
        status: 200,
        body: { ok: true, status: 'applied', revision: 2, message: 'Saved' },
      }),
      postCalls: [],
      modelCalls: [],
      modelsByAgent: {
        alpha: { ok: true, options: [{ value: 'model-a1', name: 'Model A1' }] },
        beta: { ok: false, reason: 'none', text: 'Not available' },
      },
    };
    const catalog = {
      current: 'alpha',
      groups: [
        {
          name: 'local',
          agents: [
            { id: 'alpha', harness: 'codex' },
            { id: 'beta', harness: 'claude' },
            { id: 'gamma', harness: 'gemini' },
          ],
        },
      ],
    };
    const h = makeHarness(backend, { agentCatalog: catalog });
    await h.manager.activateAll();
    h.events.emit('stream.state', { state: 'open' });
    await flush();
    document.querySelector<HTMLButtonElement>('.wb-activity-item[data-activity-id="gateway-plugins"]')!.click();
    await flush();

    const editor = document.querySelector('.fh-gwp-editor')!;
    // Empty model row shows emptyLabel in summary
    const modelRow = editor.querySelector('[data-setting-key="roles.main.model"]')!;
    expect(modelRow.querySelector('.fh-gwp-row-summary')?.textContent?.trim()).toBe('Follow Main Agent');

    // Open model row -> fetches models for alpha (linked via agentSetting)
    modelRow.querySelector<HTMLButtonElement>('[data-gwp-row-toggle]')!.click();
    await flush();
    expect(backend.modelCalls).toContain('alpha');
    expect(modelRow.querySelectorAll('datalist option').length).toBe(1);
    expect(modelRow.querySelector<HTMLOptionElement>('datalist option')?.value).toBe('model-a1');

    // Switch main agent to beta -> open model row fetches beta models (fails) -> manual input still works
    const mainRow = editor.querySelector('[data-setting-key="roles.main.agent"]')!;
    mainRow.querySelector<HTMLButtonElement>('[data-gwp-row-toggle]')!.click();
    await flush();
    mainRow.querySelector<HTMLButtonElement>('button[data-agent="beta"]')!.click();
    await flush();
    expect(backend.modelCalls).toContain('beta');
    expect(modelRow.querySelector('.fh-gwp-model-hint')?.textContent).toContain('manually');
    const modelInput = modelRow.querySelector<HTMLInputElement>('input[name="roles.main.model"]')!;
    modelInput.value = 'custom-beta-model';
    modelInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();

    // Pick two agents in multi-agent picker -> saves CSV string
    const multiRow = editor.querySelector('[data-setting-key="proxy.allowed_agents"]')!;
    multiRow.querySelector<HTMLButtonElement>('[data-gwp-row-toggle]')!.click();
    await flush();
    multiRow.querySelector<HTMLButtonElement>('button[data-agent="alpha"]')!.click();
    await flush();
    multiRow.querySelector<HTMLButtonElement>('button[data-agent="gamma"]')!.click();
    await flush();

    editor.querySelector<HTMLButtonElement>('[data-gwp-save]')!.click();
    await flush();
    expect(backend.postCalls).toHaveLength(1);
    expect(backend.postCalls[0]?.set).toEqual({
      'roles.main.agent': 'beta',
      'roles.main.model': 'custom-beta-model',
      'proxy.allowed_agents': 'alpha,gamma',
    });

    h.dispose();
  });

  it('preserves missing saved agents with warning marks instead of silently clearing them', async () => {
    const plugin = sampleListItem({ id: 'missing.demo', name: 'Missing Demo' });
    const settings: GatewayPluginSettingsView = {
      revision: 1,
      groups: [
        {
          name: 'Roles',
          items: [
            {
              key: 'roles.main.agent',
              title: 'Main Agent',
              group: 'Roles',
              type: 'string',
              kind: 'agent',
              secret: false,
              default: '',
              value: 'retired-bot',
              isDefault: false,
            },
            {
              key: 'proxy.excluded_agents',
              title: 'Excluded Agents',
              group: 'Roles',
              type: 'string',
              kind: 'agents',
              secret: false,
              default: '',
              value: 'ghost-a,alpha',
              isDefault: false,
            },
          ],
        },
      ],
    };
    const backend: MockBackend = {
      list: [plugin],
      details: new Map([[plugin.id, { plugin, settings }]]),
      logs: new Map(),
      postHandler: async () => ({
        status: 200,
        body: { ok: true, status: 'applied', revision: 2, message: 'Saved' },
      }),
      postCalls: [],
    };
    const catalog = {
      current: 'alpha',
      groups: [{ name: 'local', agents: [{ id: 'alpha', harness: 'claude' }, { id: 'beta', harness: 'codex' }] }],
    };
    const h = makeHarness(backend, { agentCatalog: catalog });
    await h.manager.activateAll();
    h.events.emit('stream.state', { state: 'open' });
    await flush();
    document.querySelector<HTMLButtonElement>('.wb-activity-item[data-activity-id="gateway-plugins"]')!.click();
    await flush();

    const editor = document.querySelector('.fh-gwp-editor')!;
    const mainRow = editor.querySelector('[data-setting-key="roles.main.agent"]')!;
    // Summary keeps retired-bot and shows Not found tag
    expect(mainRow.querySelector('.fh-gwp-row-summary')?.textContent).toContain('retired-bot');
    expect(mainRow.querySelector('.fh-gwp-row-summary')?.textContent).toContain('Not found');
    // Opening drawer shows warning without clearing value or marking form dirty
    mainRow.querySelector<HTMLButtonElement>('[data-gwp-row-toggle]')!.click();
    await flush();
    expect(mainRow.querySelector('[data-gwp-missing-agent="retired-bot"]')).not.toBeNull();
    expect(editor.querySelector('[data-gwp-save-bar]')).toBeNull();

    // Multi-agent preserves ghost-a when toggling beta
    const exclRow = editor.querySelector('[data-setting-key="proxy.excluded_agents"]')!;
    exclRow.querySelector<HTMLButtonElement>('[data-gwp-row-toggle]')!.click();
    await flush();
    expect(exclRow.querySelector('[data-gwp-missing-agent="ghost-a"]')).not.toBeNull();
    exclRow.querySelector<HTMLButtonElement>('button[data-agent="beta"]')!.click();
    await flush();
    editor.querySelector<HTMLButtonElement>('[data-gwp-save]')!.click();
    await flush();
    expect(backend.postCalls[0]?.set).toEqual({
      'proxy.excluded_agents': 'ghost-a,alpha,beta',
    });

    h.dispose();
  });

  it('localizes enumLabels and shows shared emptyLabel on collapsed groups', async () => {
    setLocale('zh-CN');
    const plugin = sampleListItem({ id: 'i18n.demo', name: { default: 'I18n Demo', 'zh-CN': '中文演示' } });
    const settings: GatewayPluginSettingsView = {
      revision: 1,
      groups: [
        {
          name: { default: 'Main Model & Effort', 'zh-CN': '主 Agent 的模型和思考强度' },
          collapsed: true,
          items: [
            {
              key: 'roles.main.model',
              title: { default: 'Model', 'zh-CN': '模型' },
              group: { default: 'Main Model & Effort', 'zh-CN': '主 Agent 的模型和思考强度' },
              type: 'string',
              kind: 'model',
              secret: false,
              default: '',
              value: '',
              isDefault: true,
              emptyLabel: { default: 'Follow Main Agent', 'zh-CN': '跟随主 Agent' },
            },
            {
              key: 'roles.main.effort',
              title: { default: 'Effort', 'zh-CN': '思考强度' },
              group: { default: 'Main Model & Effort', 'zh-CN': '主 Agent 的模型和思考强度' },
              type: 'string',
              enum: ['', 'low', 'medium', 'high'],
              enumLabels: {
                '': { default: 'Default', 'zh-CN': '默认' },
                low: { default: 'Low', 'zh-CN': '低' },
                medium: { default: 'Medium', 'zh-CN': '中' },
                high: { default: 'High', 'zh-CN': '高' },
              },
              secret: false,
              default: '',
              value: '',
              isDefault: true,
              emptyLabel: { default: 'Follow Main Agent', 'zh-CN': '跟随主 Agent' },
            },
          ],
        },
      ],
    };
    const backend: MockBackend = {
      list: [plugin],
      details: new Map([[plugin.id, { plugin, settings }]]),
      logs: new Map(),
      postHandler: async () => ({ status: 200, body: { ok: true } }),
      postCalls: [],
    };
    const h = makeHarness(backend);
    await h.manager.activateAll();
    h.events.emit('stream.state', { state: 'open' });
    await flush();
    document.querySelector<HTMLButtonElement>('.wb-activity-item[data-activity-id="gateway-plugins"]')!.click();
    await flush();

    const editor = document.querySelector('.fh-gwp-editor')!;
    const group = editor.querySelector<HTMLElement>('.fh-gwp-group')!;
    expect(group.dataset.settingGroup).toBe('Main Model & Effort');
    expect(group.dataset.groupCollapsed).toBe('true');
    // Collapsed group with all empty items sharing emptyLabel shows that label directly
    expect(group.querySelector('[data-gwp-group-status]')?.textContent?.trim()).toBe('跟随主 Agent');

    // Expand group and check localized enumLabels
    group.querySelector<HTMLButtonElement>('[data-gwp-group-toggle]')!.click();
    await flush();
    const options = Array.from(group.querySelectorAll<HTMLOptionElement>('[data-setting-key="roles.main.effort"] option')).map(
      (o) => [o.value, o.textContent?.trim()],
    );
    expect(options).toEqual([
      ['', '默认'],
      ['low', '低'],
      ['medium', '中'],
      ['high', '高'],
    ]);

    h.dispose();
  });

  it('renames to Plugins, sorts attention plugins first, shows description without running state/version, and hides empty settings', async () => {
    setLocale('zh-CN');
    const runningWithDesc = sampleListItem({
      id: 'iter',
      name: { default: 'Iteration', 'zh-CN': '迭代' },
      description: { default: 'Queues tasks', 'zh-CN': '把一批任务排队交给 agent 做，自动验收' },
      version: '0.7.0',
      state: 'running',
      hasSettings: false,
    });
    const runningNoDesc = sampleListItem({
      id: 'plain',
      name: 'Plain Plugin',
      version: '1.2.3',
      state: 'running',
      hasSettings: false,
    });
    const failedPlugin = sampleListItem({
      id: 'broken',
      name: 'Broken Plugin',
      description: 'Should sort to top',
      state: 'failed',
      reason: 'process crashed',
      needsAttention: true,
      hasSettings: false,
    });
    const backend: MockBackend = {
      list: [runningWithDesc, runningNoDesc, failedPlugin],
      details: new Map([
        [runningWithDesc.id, { plugin: runningWithDesc }],
        [runningNoDesc.id, { plugin: runningNoDesc }],
        [failedPlugin.id, { plugin: failedPlugin }],
      ]),
      logs: new Map(),
      postHandler: async () => ({ status: 200, body: { ok: true } }),
      postCalls: [],
    };
    const h = makeHarness(backend);
    await h.manager.activateAll();
    h.events.emit('stream.state', { state: 'open' });
    await flush();

    const activityBtn = document.querySelector<HTMLButtonElement>('.wb-activity-item[data-activity-id="gateway-plugins"]')!;
    expect(activityBtn.getAttribute('aria-label') || activityBtn.title).toBe('插件');
    activityBtn.click();
    await flush();

    expect(document.querySelector('.fh-gwp-view-title')?.textContent?.trim()).toBe('插件');
    expect(document.querySelector('.fh-gwp-view-sub')).toBeNull();

    const items = Array.from(document.querySelectorAll<HTMLElement>('.fh-gwp-list-item'));
    expect(items.map((el) => el.dataset.gwpId)).toEqual(['broken', 'iter', 'plain']);

    // Failed row shows state in error color
    const brokenRow = items[0]!;
    const brokenState = brokenRow.querySelector('[data-gwp-list-state]')!;
    expect(brokenState.textContent?.trim()).toBe('异常');
    expect(brokenState.classList.contains('is-error')).toBe(true);

    // Running row with description omits state text and version
    const iterRow = items[1]!;
    expect(iterRow.querySelector('[data-gwp-list-state]')).toBeNull();
    expect(iterRow.textContent).toContain('把一批任务排队交给 agent 做，自动验收');
    expect(iterRow.textContent).not.toContain('运行中');
    expect(iterRow.textContent).not.toContain('0.7.0');

    // Running row without description omits second line cleanly
    const plainRow = items[2]!;
    expect(plainRow.querySelector('.fh-gwp-list-row-sub')).toBeNull();

    // Open running plugin with description and no settings
    iterRow.click();
    await flush();
    const editors = Array.from(document.querySelectorAll('.fh-gwp-editor'));
    const editor = editors[editors.length - 1]!;
    const header = editor.querySelector('[data-gwp-section="header"]')!;
    expect(header.textContent).toContain('迭代');
    expect(header.querySelector('[data-gwp-description]')?.textContent?.trim()).toBe('把一批任务排队交给 agent 做，自动验收');
    expect(header.textContent).not.toContain('运行中');
    // No settings section rendered at all when plugin has no settings
    expect(editor.querySelector('[data-gwp-section="settings"]')).toBeNull();
    expect(editor.textContent).not.toContain('没有可配置的参数');

    h.dispose();
  });

  it('merges capabilities with descriptions, surfaces missing required capabilities, merges UI with right-sidebar placement, and makes logs collapsible with error count', async () => {
    setLocale('zh-CN');
    const plugin = sampleListItem({
      id: 'iter',
      name: { default: 'Iteration', 'zh-CN': '迭代' },
      capabilities: {
        declared: {
          required: ['sessions.actions', 'instructions.manage'],
          optional: ['ui.views', 'custom.future'],
        },
        granted: ['sessions.actions', 'ui.views'],
      },
      views: [
        { id: 'side', title: { default: 'Iterations', 'zh-CN': '迭代' }, place: 'side' },
        { id: 'board', title: { default: 'Board', 'zh-CN': '看板' }, place: 'page' },
      ],
      entries: [
        {
          id: 'iter-side',
          where: 'activity',
          title: { default: 'Iterations', 'zh-CN': '迭代' },
          icon: 'list',
          resolvedIcon: 'list',
          iconFallback: false,
          show: 'always',
          view: 'side',
        },
      ],
    });
    const backend: MockBackend = {
      list: [plugin],
      details: new Map([[plugin.id, { plugin }]]),
      logs: new Map([
        [
          plugin.id,
          {
            pluginId: plugin.id,
            entries: [
              { ts: 1700000000000, line: 'INFO plugin started', truncated: false },
              { ts: 1700000001000, line: 'ERROR failed to connect to upstream', truncated: false },
              { ts: 1700000002000, line: 'level=error msg="timeout"', truncated: false },
            ],
          },
        ],
      ]),
      postHandler: async () => ({ status: 200, body: { ok: true } }),
      postCalls: [],
    };
    const h = makeHarness(backend);
    await h.manager.activateAll();
    h.events.emit('stream.state', { state: 'open' });
    await flush();
    document.querySelector<HTMLButtonElement>('.wb-activity-item[data-activity-id="gateway-plugins"]')!.click();
    await flush();

    const editor = document.querySelector('.fh-gwp-editor')!;
    const devInfo = editor.querySelector<HTMLDetailsElement>('details[data-gwp-section="dev-info"]')!;
    const logsDetails = editor.querySelector<HTMLDetailsElement>('details[data-gwp-section="logs"]')!;

    // Missing required capability surfaces in top diagnostics outside dev-info
    const missingBanner = editor.querySelector('[data-gwp-missing-capabilities]')!;
    expect(missingBanner).not.toBeNull();
    expect(devInfo.contains(missingBanner)).toBe(false);
    expect(missingBanner.textContent).toContain('instructions.manage');
    expect(missingBanner.textContent).toContain('读写并下发 Agent 的指令文件');

    // Merged capabilities list in dev-info: known has description + raw ID, unknown has raw ID only, ungranted marked
    const capKnown = devInfo.querySelector('[data-gwp-cap="sessions.actions"]')!;
    expect(capKnown.getAttribute('data-gwp-cap-granted')).toBe('true');
    expect(capKnown.querySelector('.fh-gwp-cap-desc')?.textContent).toContain('注册供 Agent 调用的工具和 CLI 命令');
    expect(capKnown.querySelector('.fh-gwp-cap-id')?.textContent).toBe('sessions.actions');

    const capMissing = devInfo.querySelector('[data-gwp-cap="instructions.manage"]')!;
    expect(capMissing.getAttribute('data-gwp-cap-granted')).toBe('false');
    expect(capMissing.textContent).toContain('未授予');

    const capUnknown = devInfo.querySelector('[data-gwp-cap="custom.future"]')!;
    expect(capUnknown.querySelector('.fh-gwp-cap-desc')).toBeNull();
    expect(capUnknown.querySelector('.fh-gwp-cap-id')?.textContent).toBe('custom.future');
    expect(capUnknown.textContent).toContain('未授予');

    // Merged UI section: activity entry targeting side view shows 右侧栏 (not 左侧栏), standalone page view shows 页面：看板
    const uiSec = devInfo.querySelector('[data-gwp-section="ui"]')!;
    expect(uiSec).not.toBeNull();
    expect(devInfo.querySelector('[data-gwp-section="views"]')).toBeNull();
    expect(devInfo.querySelector('[data-gwp-section="entries"]')).toBeNull();
    const entryRow = uiSec.querySelector('[data-gwp-entry-item="iter-side"]')!;
    expect(entryRow.textContent).toContain('右侧栏：迭代');
    expect(entryRow.textContent).not.toContain('左侧栏');
    const pageRow = uiSec.querySelector('[data-gwp-view-item="board"]')!;
    expect(pageRow.textContent).toContain('页面：看板');

    // Logs is a collapsible <details> placed above dev-info, collapsed by default, showing error count on summary right
    expect(logsDetails).not.toBeNull();
    expect(logsDetails.open).toBe(false);
    expect(logsDetails.compareDocumentPosition(devInfo) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    const logsSummary = logsDetails.querySelector('[data-gwp-logs-summary]')!;
    expect(logsSummary.textContent?.trim()).toBe('2 条错误');
    expect(logsSummary.classList.contains('is-error')).toBe(true);

    h.dispose();
  });
});
