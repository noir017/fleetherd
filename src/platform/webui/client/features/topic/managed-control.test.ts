// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ManagedTopicMeta } from '../../../../workbench.js';
import { DisposableStore } from '../../base/lifecycle.js';
import { setLocale } from '../../i18n/index.js';
import type { PluginContext, TopicInfo, TopicToolContribution } from '../../plugins/api.js';
import { ApiError } from '../../services/api.js';
import { OverlayManager } from '../../services/overlays.js';
import {
  isManagedControlActionAvailable,
  managedControlToolId,
  registerManagedTopicControls,
} from './managed-control.js';

function makeTopic(id: string, managed?: ManagedTopicMeta): TopicInfo {
  return {
    id,
    title: `Topic ${id}`,
    lastAt: 1000,
    ...(managed ? { managed } : {}),
  };
}

function createHarness(postImpl?: (path: string, body: unknown) => Promise<unknown>) {
  const tools = new Map<string, TopicToolContribution>();
  const post = vi.fn(postImpl ?? (async () => ({ ok: true, controlStatus: 'paused', pausedAll: false })));
  const notify = vi.fn<(message: string) => void>();
  const overlays = new OverlayManager();
  const subscriptions = new DisposableStore();
  const activeHandlers: Array<(ev: { topic?: TopicInfo }) => void> = [];

  const ctx = {
    id: 'topic',
    subscriptions,
    topicTools: {
      register: (tool: TopicToolContribution) => {
        tools.set(tool.id, tool);
        return { dispose: () => tools.delete(tool.id) };
      },
    },
    api: {
      get: vi.fn(),
      post,
    },
    events: {
      on: (ev: string, fn: (payload: { topic?: TopicInfo }) => void) => {
        if (ev === 'topic.active') activeHandlers.push(fn);
        return { dispose: () => {} };
      },
    },
  } as unknown as PluginContext;

  registerManagedTopicControls(ctx, { overlays, notify, doc: document });

  const availableIds = (topic: TopicInfo): string[] =>
    Array.from(tools.values())
      .filter((t) => t.available(topic))
      .map((t) => t.id);

  const activateTopic = (topic: TopicInfo): void => {
    for (const fn of activeHandlers) fn({ topic });
  };

  return { tools, post, notify, overlays, subscriptions, availableIds, activateTopic };
}

describe('managed-topic toolbar controls', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    setLocale('en');
  });

  it('shows only clickable actions per state and leaves ordinary topics untouched', () => {
    const h = createHarness();
    expect(h.availableIds(makeTopic('plain'))).toEqual([]);

    const activeWork = makeTopic('w1', {
      pluginId: 'demo',
      key: 'w1',
      role: 'work',
      pluginActive: true,
      controlStatus: 'active',
    });
    expect(h.availableIds(activeWork)).toEqual([
      managedControlToolId('pause'),
      managedControlToolId('takeover'),
      managedControlToolId('terminate'),
    ]);

    const activePrimary = makeTopic('p1', {
      pluginId: 'demo',
      key: 'main',
      role: 'primary',
      pinned: true,
      pluginActive: true,
      controlStatus: 'active',
      pausedAll: false,
    });
    expect(h.availableIds(activePrimary)).toEqual([
      managedControlToolId('pause'),
      managedControlToolId('takeover'),
      managedControlToolId('pause-all'),
      managedControlToolId('terminate'),
    ]);

    const pausedAllPrimary = makeTopic('p2', {
      pluginId: 'demo',
      key: 'main',
      role: 'primary',
      pluginActive: false,
      controlStatus: 'paused',
      pausedAll: true,
    });
    expect(h.availableIds(pausedAllPrimary)).toEqual([
      managedControlToolId('resume'),
      managedControlToolId('takeover'),
      managedControlToolId('resume-all'),
      managedControlToolId('terminate'),
    ]);

    const takenOverWork = makeTopic('w2', {
      pluginId: 'demo',
      key: 'w2',
      role: 'work',
      pluginActive: false,
      controlStatus: 'taken_over',
    });
    expect(h.availableIds(takenOverWork)).toEqual([
      managedControlToolId('handback'),
      managedControlToolId('terminate'),
    ]);

    const terminatedPrimary = makeTopic('p3', {
      pluginId: 'demo',
      key: 'main',
      role: 'primary',
      pluginActive: true,
      controlStatus: 'terminated',
      pausedAll: false,
    });
    expect(h.availableIds(terminatedPrimary)).toEqual([]);
    expect(isManagedControlActionAvailable(terminatedPrimary.managed, 'pause-all')).toBe(false);
    h.overlays.dispose();
  });

  it('triggers non-destructive actions immediately, works when plugin is offline, and deduplicates in-flight clicks', async () => {
    let resolveFirst!: () => void;
    const firstDone = new Promise<void>((r) => {
      resolveFirst = r;
    });
    const h = createHarness(async () => {
      await firstDone;
      return { ok: true, controlStatus: 'paused', pausedAll: false };
    });

    const offlineTopic = makeTopic('m-offline', {
      pluginId: 'demo',
      key: 'main',
      role: 'primary',
      pluginActive: false,
      controlStatus: 'active',
      pausedAll: false,
    });

    const pauseTool = h.tools.get(managedControlToolId('pause'))!;
    pauseTool.onClick!(offlineTopic);
    pauseTool.onClick!(offlineTopic);
    expect(h.post).toHaveBeenCalledTimes(1);
    expect(h.post).toHaveBeenCalledWith('/api/topics/managed-control', {
      topic: 'm-offline',
      action: 'pause',
    });

    resolveFirst();
    await Promise.resolve();
    await Promise.resolve();

    const pauseAllTool = h.tools.get(managedControlToolId('pause-all'))!;
    pauseAllTool.onClick!(offlineTopic);
    expect(h.post).toHaveBeenCalledTimes(2);
    expect(h.post).toHaveBeenLastCalledWith('/api/topics/managed-control', {
      topic: 'm-offline',
      action: 'pause-all',
    });
    h.overlays.dispose();
  });

  it('requires confirmation before terminating and cancels cleanly without sending a request', async () => {
    const h = createHarness();
    const topic = makeTopic('t-term', {
      pluginId: 'demo',
      key: 'job-1',
      role: 'work',
      pluginActive: true,
      controlStatus: 'active',
    });
    const terminateTool = h.tools.get(managedControlToolId('terminate'))!;
    expect(terminateTool.danger).toBe(true);

    terminateTool.onClick!(topic);
    const cancelBtn = document.querySelector<HTMLButtonElement>('[data-dialog-action="cancel"]');
    expect(cancelBtn).not.toBeNull();
    cancelBtn!.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.post).not.toHaveBeenCalled();

    terminateTool.onClick!(topic);
    const confirmBtn = document.querySelector<HTMLButtonElement>('[data-dialog-action="confirm"]');
    expect(confirmBtn).not.toBeNull();
    confirmBtn!.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.post).toHaveBeenCalledTimes(1);
    expect(h.post).toHaveBeenCalledWith('/api/topics/managed-control', {
      topic: 't-term',
      action: 'terminate',
    });
    h.overlays.dispose();
  });

  it('surfaces backend rejection errors via notify without crashing', async () => {
    const h = createHarness(async () => {
      throw new ApiError('Conflict', 409, { ok: false, error: 'Topic is already terminated.' });
    });
    const topic = makeTopic('t-err', {
      pluginId: 'demo',
      key: 'job-2',
      role: 'work',
      pluginActive: true,
      controlStatus: 'active',
    });

    h.tools.get(managedControlToolId('takeover'))!.onClick!(topic);
    await Promise.resolve();
    await Promise.resolve();
    expect(h.notify).toHaveBeenCalledWith('Topic control failed: Topic is already terminated.');
    h.overlays.dispose();
  });

  it('does not auto-uncollapse finished managed work sessions when opened, while still revealing plain collapsed ones', () => {
    const handlers: Array<(ev: { topic?: TopicInfo }) => void> = [];
    const post = vi.fn(async () => ({ ok: true }));
    const overlays = new OverlayManager();
    const tools = new Map<string, TopicToolContribution>();
    registerManagedTopicControls({
      topicTools: {
        register: (tool: TopicToolContribution) => {
          tools.set(tool.id, tool);
          return { dispose: () => tools.delete(tool.id) };
        },
      },
      api: { post },
      events: {
        on: (ev: string, fn: (payload: { topic?: TopicInfo }) => void) => {
          if (ev === 'topic.active') handlers.push(fn);
          return { dispose: () => {} };
        },
      },
    } as unknown as Parameters<typeof registerManagedTopicControls>[0], { overlays, notify: vi.fn(), doc: document });

    const finishedTopic = makeTopic('w-fin', {
      pluginId: 'iteration',
      key: 'iter:i1:t1:work',
      role: 'work',
      visibility: 'collapsed',
      finished: { badge: 'work', title: 't1 Task', finishedAt: 1000 },
      pluginActive: true,
    });
    for (const fn of handlers) fn({ topic: finishedTopic });
    expect(post).not.toHaveBeenCalled();

    const plainCollapsed = makeTopic('w-plain', {
      pluginId: 'demo',
      key: 'job-plain',
      role: 'work',
      visibility: 'collapsed',
      pluginActive: true,
    });
    for (const fn of handlers) fn({ topic: plainCollapsed });
    expect(post).toHaveBeenCalledWith('/api/topics/managed-visibility', {
      topic: 'w-plain',
      visibility: 'visible',
    });
    overlays.dispose();
  });

  it('exposes super-agent control actions and click-to-reopen on narrow screens (390px)', () => {
    const prevWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    try {
      const h = createHarness();
      const activeWork = makeTopic('sa-w1', {
        pluginId: 'super-agent',
        key: 'w1',
        role: 'work',
        controlStatus: 'active',
        visibility: 'visible',
        pluginActive: true,
      });
      expect(h.availableIds(activeWork)).toEqual([
        managedControlToolId('pause'),
        managedControlToolId('takeover'),
        managedControlToolId('terminate'),
      ]);

      const activePrimary = makeTopic('sa-primary', {
        pluginId: 'super-agent',
        key: 'primary',
        role: 'primary',
        pinned: true,
        controlStatus: 'active',
        pluginActive: true,
      });
      expect(h.availableIds(activePrimary)).toContain(managedControlToolId('pause-all'));

      const takenOverWork = makeTopic('sa-w1', {
        pluginId: 'super-agent',
        key: 'w1',
        role: 'work',
        controlStatus: 'taken_over',
        visibility: 'visible',
        pluginActive: true,
      });
      const visibleTakenOver = h.availableIds(takenOverWork);
      expect(visibleTakenOver).toContain(managedControlToolId('handback'));
      expect(visibleTakenOver).not.toContain(managedControlToolId('takeover'));

      // Execute takeover on narrow screen -> posts managed-control
      h.tools.get(managedControlToolId('takeover'))!.onClick!(activeWork);
      expect(h.post).toHaveBeenCalledWith('/api/topics/managed-control', {
        topic: 'sa-w1',
        action: 'takeover',
      });

      // Click an archived (plain collapsed) super-agent work topic on narrow screen -> reopens via managed-visibility
      const archivedWork = makeTopic('sa-archived', {
        pluginId: 'super-agent',
        key: 'w-arch',
        role: 'work',
        visibility: 'collapsed',
        pluginActive: true,
      });
      h.activateTopic(archivedWork);
      expect(h.post).toHaveBeenCalledWith('/api/topics/managed-visibility', {
        topic: 'sa-archived',
        visibility: 'visible',
      });

      // Finished collapsed topic does NOT auto-uncollapse on click
      h.post.mockClear();
      const finishedWork = makeTopic('sa-finished', {
        pluginId: 'super-agent',
        key: 'w-fin',
        role: 'work',
        visibility: 'collapsed',
        finished: { badge: 'work', title: 'Done', finishedAt: 1000 },
        pluginActive: true,
      });
      h.activateTopic(finishedWork);
      expect(h.post).not.toHaveBeenCalled();

      h.overlays.dispose();
      h.subscriptions.dispose();
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: prevWidth });
    }
  });
});
