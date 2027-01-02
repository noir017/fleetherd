// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { groupHistoryByDate, historyAgentClass } from './client/features/history/helpers.js';
import { createHistoryPlugin } from './client/features/history/plugin.js';
import { collectScheduledSessionTree, harnessClass } from './client/features/schedules/helpers.js';
import { createSchedulesPlugin } from './client/features/schedules/plugin.js';
import { createSkillsPlugin } from './client/features/skills/plugin.js';
import { setLocale } from './client/i18n/index.js';
import type { TopicInfo } from './client/plugins/api.js';
import { PluginManager } from './client/plugins/host.js';
import { ContributionRegistry, type PluginTopicsBridge, WebuiEventBus } from './client/plugins/registry.js';
import type { ApiClient } from './client/services/api.js';
import { StorageService, type StorageLike } from './client/services/storage.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { WorkbenchShell } from './client/workbench/shell.js';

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

describe('wb2-sched workbench alignment', () => {
  afterEach(() => {
    setLocale('en');
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('collects scheduled session trees with sub-agent depth and harness classes', () => {
    const topics: TopicInfo[] = [
      { id: 'normal', title: 'Normal', lastAt: 500 },
      { id: 'run-1', title: 'nightly-ci', lastAt: 400, scheduled: true, agent: { id: 'codex', harness: 'codex' } },
      { id: 'sub-1', title: 'sub-task', lastAt: 450, parent: 'run-1', agent: { id: 'claude', harness: 'claude' } },
      { id: 'sub-2', title: 'nested', lastAt: 460, parent: 'sub-1' },
    ];
    const tree = collectScheduledSessionTree(topics);
    expect(tree.map((e) => [e.topic.id, e.depth])).toEqual([
      ['run-1', 0],
      ['sub-1', 1],
      ['sub-2', 2],
    ]);
    expect(harnessClass('claude')).toBe('fh-hc fh-hc--claude');
    expect(harnessClass('codex')).toBe('fh-hc fh-hc--codex');
    expect(harnessClass(undefined)).toBe('fh-hc');
  });

  it('groups history records by today, yesterday, and month with agent badges', () => {
    const now = new Date(2026, 10, 25, 14, 0, 0).getTime();
    const items = [
      { id: 1, at: new Date(2026, 10, 25, 10, 24, 0).getTime() },
      { id: 2, at: new Date(2026, 10, 24, 18, 12, 0).getTime() },
      { id: 3, at: new Date(2026, 9, 12, 9, 0, 0).getTime() },
    ];
    const groups = groupHistoryByDate(items, (x) => x.at, now);
    expect(groups.map((g) => g.key)).toEqual(['today', 'yesterday', 'm:2026-10']);
    expect(historyAgentClass('claude')).toContain('fh-hc--claude');
    expect(historyAgentClass('codex')).toContain('fh-hc--codex');
  });

  it('hosts History, Schedules, and Skills actions in their side bar title bar with no in-view header/count rows', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const registry = new ContributionRegistry();
    const events = new WebuiEventBus();
    const storage = new StorageService('', makeStorage());
    const api: ApiClient = {
      get: vi.fn(async () => new Response('{}')),
      post: vi.fn(async () => new Response('{}')),
      getJson: vi.fn(async (path: string) => {
        if (path.startsWith('/api/history')) return { enabled: true, sessions: [], next: null };
        if (path.startsWith('/api/schedules')) return { enabled: true, tasks: [] };
        if (path.startsWith('/api/skills')) return { enabled: true, skills: [], searches: null };
        return {};
      }) as ApiClient['getJson'],
      postJson: vi.fn(async () => ({})) as ApiClient['postJson'],
    };
    const topics: PluginTopicsBridge = {
      list: () => [],
      active: () => undefined,
      open: vi.fn(),
      insertIntoComposer: vi.fn(),
    };
    const manager = new PluginManager({ registry, events, storage, api, topics });
    manager.register(createHistoryPlugin({ doc: document }), { builtin: true });
    manager.register(createSchedulesPlugin({ doc: document }), { builtin: true });
    manager.register(createSkillsPlugin({ doc: document }), { builtin: true });
    await manager.activateAll();

    const shell = new WorkbenchShell({
      root,
      initialWidth: 1280,
      initialHeight: 800,
      autoSaveLayout: false,
    });
    shell.attachRegistry(registry);
    await flush();

    const actionIds = (): string[] =>
      Array.from(root.querySelectorAll<HTMLElement>('.wb-sidebar-head > .wb-part-actions [data-action-id]')).map(
        (el) => el.dataset.actionId ?? '',
      );

    const secondaryActionIds = (): string[] =>
      Array.from(root.querySelectorAll<HTMLElement>('.wb-secondary-head > .wb-part-actions [data-action-id]')).map(
        (el) => el.dataset.actionId ?? '',
      );

    // Schedules opens in the secondary side bar and shows Refresh + New in its title bar, with no
    // in-view header or count row; the primary side bar keeps whatever it was showing.
    shell.views.reveal('schedules');
    await flush();
    expect(shell.isPartVisible('secondary')).toBe(true);
    expect(secondaryActionIds()).toEqual(['schedules.refresh', 'schedules.new']);
    expect(root.querySelector('.fh-schedules-header')).toBeNull();
    expect(root.querySelector('.sched-summary')).toBeNull();
    shell.setPartVisible('secondary', false);
    await flush();
    expect(secondaryActionIds()).toEqual([]);

    // Switching from Schedules to History leaves ONLY History's Refresh button in the title bar.
    shell.views.reveal('history');
    await flush();
    expect(actionIds()).toEqual(['history.refresh']);
    expect(root.querySelector('.wb-history-header')).toBeNull();
    expect(root.querySelector('.wb-history-refresh')).toBeNull();

    // Skills shows Refresh + New in title bar, with no in-view header or count badge.
    shell.views.reveal('skills');
    await flush();
    expect(actionIds()).toEqual(['skills.refresh', 'skills.new']);
    expect(root.querySelector('.fh-skills-view-head')).toBeNull();

    // Works on phone (<640px) drawer too when sidebar is visible.
    shell.layout(360, 740);
    shell.setPartVisible('sidebar', true);
    await flush();
    expect(root.dataset.wbMode).toBe('mobile');
    expect(actionIds()).toEqual(['skills.refresh', 'skills.new']);

    // Closing the mobile drawer keeps only the active view's title-bar actions (no reflow on reopen).
    shell.setPartVisible('sidebar', false);
    expect(actionIds()).toEqual(['skills.refresh', 'skills.new']);

    // Switching views while closed or open replaces title-bar actions instead of accumulating them.
    shell.views.reveal('history');
    await flush();
    expect(actionIds()).toEqual(['history.refresh']);
    shell.setPartVisible('sidebar', false);
    expect(actionIds()).toEqual(['history.refresh']);

    // Right drawer on phone keeps only its active view's actions too.
    shell.views.reveal('schedules');
    await flush();
    expect(secondaryActionIds()).toEqual(['schedules.refresh', 'schedules.new']);
    shell.setPartVisible('secondary', false);
    expect(secondaryActionIds()).toEqual(['schedules.refresh', 'schedules.new']);

    shell.dispose();
    manager.dispose();
    events.dispose();
    registry.dispose();
  });

  it('gives .sched-empty comfortable horizontal padding in schedules view without altering other views', () => {
    const css = readFileSync(resolve(import.meta.dirname, 'client/styles/schedules.css'), 'utf8');
    // Base .sched-empty stays unchanged so other callers keep their existing spacing.
    expect(css).toContain('.sched-empty{padding:8px 2px;');

    // Desktop schedules view aligns .sched-empty with .sched-row (14px) while excluding .it-view.
    expect(css).toMatch(/\.fh-schedules-view:not\(\.it-view\)\s+\.sched-empty\{[^}]*padding:\s*12px\s+14px/);

    // Mobile drawer aligns .sched-empty with mobile .sched-row (16px) inside @media(max-width:639px).
    const mobileIdx = css.indexOf('@media(max-width:639px){');
    expect(mobileIdx).toBeGreaterThan(-1);
    const mobileBlock = css.slice(mobileIdx);
    expect(mobileBlock).toMatch(/\.fh-schedules-view:not\(\.it-view\)\s+\.sched-empty\{[^}]*padding:\s*14px\s+16px/);

    // Verify selector matching: matches schedules view empty state, does not match iterate.
    const host = document.createElement('div');
    host.innerHTML =
      '<div class="fh-schedules-view"><div class="fh-schedules-body"><div class="sched-empty" id="s"></div></div></div>' +
      '<div class="fh-schedules-view it-view"><div class="fh-schedules-body"><div class="sched-empty it-pad" id="i"></div></div></div>';
    document.body.appendChild(host);
    const matched = Array.from(host.querySelectorAll('.fh-schedules-view:not(.it-view) .sched-empty')).map((el) => el.id);
    expect(matched).toEqual(['s']);
  });
});
