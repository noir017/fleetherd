import { describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../config/schema.js';
import type { SchedulePanel, WorkbenchHost } from '../platform/workbench.js';
import { attachWorkbench, filesMachines, type WorkbenchWiringDeps } from './workbench-wiring.js';

function makeWorkbench() {
  const wb = {
    useWorkdirLookup: vi.fn(),
    refreshWorkdir: vi.fn(),
    useLivenessLookup: vi.fn(),
    useGitPanel: vi.fn(),
    useScheduleLookup: vi.fn(),
    useSchedulePanel: vi.fn(),
    useSkillsPanel: vi.fn(),
    useHistoryPanel: vi.fn(),
    useFilesPanel: vi.fn(),
    useInstructionsPanel: vi.fn(),
    useIdleReclaim: vi.fn(),
    useTopicKill: vi.fn(),
    useTopicPromote: vi.fn(),
    useAgentCatalog: vi.fn(),
    useTopicSetup: vi.fn(),
    useWorkdirBrowser: vi.fn(),
    useWorkdirCreator: vi.fn(),
    useModelPicker: vi.fn(),
    useOptionPicker: vi.fn(),
    useTurnChanges: vi.fn(),
    useVoiceTranscriber: vi.fn(),
    attachTurnChanges: vi.fn(),
  } satisfies WorkbenchHost;
  return wb;
}

function makeDeps(instance: string, rawConfig: Record<string, unknown>): WorkbenchWiringDeps {
  const cfg = parseConfig(rawConfig);
  return {
    instance,
    config: () => cfg,
    registry: {} as WorkbenchWiringDeps['registry'],
    schedules: undefined,
    history: undefined,
    skillsRepo: { write: vi.fn() } as unknown as WorkbenchWiringDeps['skillsRepo'],
    voice: { isConfigured: () => false, transcribeBuffer: vi.fn() } as unknown as WorkbenchWiringDeps['voice'],
    killTopicTree: vi.fn(() => []),
    promoteTopic: vi.fn(),
    notifySkillArchived: vi.fn(),
  };
}

describe('attachWorkbench — opt-in write panels (security invariants 9 & 10)', () => {
  it('does not wire files or instructions panels when disabled by default', () => {
    const wb = makeWorkbench();
    attachWorkbench(
      wb,
      makeDeps('web', {
        platforms: { web: { type: 'webui', token: 'secret-token-for-test' } },
        agents: [{ id: 'cc', harness: 'claude' }],
        routing: { default: 'cc' },
      })
    );
    expect(wb.useFilesPanel).not.toHaveBeenCalled();
    expect(wb.useInstructionsPanel).not.toHaveBeenCalled();
    expect(wb.useGitPanel).toHaveBeenCalledTimes(1);
    expect(wb.useSkillsPanel).toHaveBeenCalledTimes(1);
  });

  it('wires only files panel when files.enabled is true and instructions.enabled is false', () => {
    const wb = makeWorkbench();
    attachWorkbench(
      wb,
      makeDeps('web', {
        platforms: { web: { type: 'webui', token: 'secret-token-for-test', files: { enabled: true } } },
        agents: [{ id: 'cc', harness: 'claude' }],
        routing: { default: 'cc' },
      })
    );
    expect(wb.useFilesPanel).toHaveBeenCalledTimes(1);
    expect(wb.useInstructionsPanel).not.toHaveBeenCalled();
  });

  it('wires only instructions panel when instructions.enabled is true and files.enabled is false', () => {
    const wb = makeWorkbench();
    attachWorkbench(
      wb,
      makeDeps('web', {
        platforms: { web: { type: 'webui', token: 'secret-token-for-test', instructions: { enabled: true } } },
        agents: [{ id: 'cc', harness: 'claude' }],
        routing: { default: 'cc' },
      })
    );
    expect(wb.useFilesPanel).not.toHaveBeenCalled();
    expect(wb.useInstructionsPanel).toHaveBeenCalledTimes(1);
  });

  it('wires both write panels when files.enabled and instructions.enabled are true', () => {
    const wb = makeWorkbench();
    attachWorkbench(
      wb,
      makeDeps('web', {
        platforms: {
          web: {
            type: 'webui',
            token: 'secret-token-for-test',
            files: { enabled: true },
            instructions: { enabled: true },
          },
        },
        agents: [{ id: 'cc', harness: 'claude' }],
        routing: { default: 'cc' },
      })
    );
    expect(wb.useFilesPanel).toHaveBeenCalledTimes(1);
    expect(wb.useInstructionsPanel).toHaveBeenCalledTimes(1);
  });

  it('does not wire write panels when the platform type is not webui', () => {
    const wb = makeWorkbench();
    attachWorkbench(
      wb,
      makeDeps('discord', {
        platforms: { discord: { type: 'discord', token: 't' } },
        agents: [{ id: 'cc', harness: 'claude' }],
        routing: { default: 'cc' },
      })
    );
    expect(wb.useFilesPanel).not.toHaveBeenCalled();
    expect(wb.useInstructionsPanel).not.toHaveBeenCalled();
  });
});

describe('the task form', () => {
  it('has the limit on long gaps as it is set now', () => {
    const wb = makeWorkbench();
    const deps = makeDeps('web', {
      platforms: { web: { type: 'webui', token: 'secret-token-for-test' } },
      agents: [{ id: 'cc', harness: 'claude' }],
      routing: { default: 'cc' },
    });
    attachWorkbench(wb, {
      ...deps,
      registry: { listChannels: () => ({ channels: [] }) } as unknown as WorkbenchWiringDeps['registry'],
      schedules: { defaultZone: () => 'UTC' } as unknown as WorkbenchWiringDeps['schedules'],
    });
    const panel = wb.useSchedulePanel.mock.calls[0]?.[0] as SchedulePanel;
    expect(panel.form().keepContextMs).toBe(3_000_000);
    deps.config().schedule.keepContextMs = 4 * 3_600_000;
    expect(panel.form().keepContextMs).toBe(14_400_000);
  });
});

describe('filesMachines — what the file window can name (security invariant 9)', () => {
  it('names this machine and every configured host, with the agents working on each and whether it is up', () => {
    const cfg = parseConfig({
      platforms: { web: { type: 'webui', token: 'secret-token-for-test', files: { enabled: true } } },
      agents: [
        { id: 'cc', harness: 'claude', cwd: '/home/me/projects' },
        { id: 'oc', harness: 'opencode', host: 'myhost', cwd: '~/work', group: 'gpu' },
        { id: 'cx', harness: 'codex', host: 'myhost', group: 'gpu' },
      ],
      hosts: { myhost: { ssh: 'me@myhost.example' }, spare: { ssh: 'me@spare.example' } },
      routing: { default: 'cc' },
    });
    expect(filesMachines(cfg, (id) => id !== 'myhost')).toEqual([
      { id: 'local', label: 'local', up: true, agents: [{ id: 'cc', dir: '/home/me/projects' }] },
      {
        id: 'myhost',
        // The name the topic list gives the machine, when its agents agree on one.
        label: 'gpu',
        up: false,
        agents: [
          { id: 'oc', dir: '~/work' },
          { id: 'cx', dir: '~/.fleetherd/agents/cx' },
        ],
      },
      { id: 'spare', label: 'spare', up: true, agents: [] },
    ]);
  });
});

describe('attachWorkbench — managed topic display grouping metadata', () => {
  it('derives group, groupRoot, and createdAt from persisted ManagedTopicRecord without mutating parent', () => {
    const useManagedTopicLookup = vi.fn();
    const wb = { ...makeWorkbench(), useManagedTopicLookup };
    const records = new Map([
      [
        'mgr',
        {
          pluginId: 'iteration',
          key: 'iter:i1:manager',
          role: 'work' as const,
          scopeId: 'i1',
          purpose: 'manager',
          createdAt: 1000,
        },
      ],
      [
        'work',
        {
          pluginId: 'iteration',
          key: 'iter:i1:t1:work',
          role: 'work' as const,
          scopeId: 'i1',
          purpose: 'work',
          createdAt: 2000,
        },
      ],
      [
        'plain',
        {
          pluginId: 'other',
          key: 'solo',
          role: 'work' as const,
          createdAt: 3000,
        },
      ],
    ]);
    const deps = makeDeps('web', {
      platforms: { web: { type: 'webui', token: 'secret-token-for-test' } },
      agents: [{ id: 'cc', harness: 'claude' }],
      routing: { default: 'cc' },
    });
    attachWorkbench(wb, {
      ...deps,
      registry: {
        managedForRef: (ref: { thread?: string }) => (ref.thread ? records.get(ref.thread) : undefined),
      } as unknown as WorkbenchWiringDeps['registry'],
    });

    const lookup = useManagedTopicLookup.mock.calls[0]?.[0] as (ref: { channel: string; thread?: string }) => unknown;
    expect(lookup({ channel: 'main', thread: 'mgr' })).toMatchObject({
      pluginId: 'iteration',
      group: 'iteration:i1',
      groupRoot: true,
      createdAt: 1000,
    });
    expect(lookup({ channel: 'main', thread: 'work' })).toMatchObject({
      pluginId: 'iteration',
      group: 'iteration:i1',
      createdAt: 2000,
    });
    expect((lookup({ channel: 'main', thread: 'work' }) as { groupRoot?: boolean }).groupRoot).toBeUndefined();
    expect((lookup({ channel: 'main', thread: 'plain' }) as { group?: string }).group).toBeUndefined();
  });

  it('derives managed.section from plugin manifest contributes.topicSection for existing and post-restart sessions', () => {
    const useManagedTopicLookup = vi.fn();
    const wb = { ...makeWorkbench(), useManagedTopicLookup };
    const records = new Map([
      [
        'iter-main',
        {
          pluginId: 'iteration',
          key: 'iter:i1:main',
          role: 'primary' as const,
          scopeId: 'i1',
          purpose: 'main',
          createdAt: 1000,
        },
      ],
      [
        'iter-legacy-work',
        {
          pluginId: 'iteration',
          key: 'iter:i2:t1:work',
          role: 'work' as const,
          scopeId: 'i2',
          purpose: 'work',
          createdAt: 2000,
        },
      ],
      [
        'other-work',
        {
          pluginId: 'other-plugin',
          key: 'job:1',
          role: 'work' as const,
          scopeId: 's1',
          purpose: 'work',
          createdAt: 3000,
        },
      ],
    ]);
    const deps = makeDeps('web', {
      platforms: { web: { type: 'webui', token: 'secret-token-for-test' } },
      agents: [{ id: 'cc', harness: 'claude' }],
      routing: { default: 'cc' },
    });
    attachWorkbench(wb, {
      ...deps,
      registry: {
        managedForRef: (ref: { thread?: string }) => (ref.thread ? records.get(ref.thread) : undefined),
      } as unknown as WorkbenchWiringDeps['registry'],
      plugins: {
        isPluginReady: () => false,
        topicSectionOf: (pluginId: string) => (pluginId === 'iteration' ? 'iterate' : undefined),
        topics: () => undefined,
        subscribe: () => () => {},
        subscribeEntries: () => () => {},
      } as unknown as WorkbenchWiringDeps['plugins'],
    });

    const lookup = useManagedTopicLookup.mock.calls[0]?.[0] as (ref: { channel: string; thread?: string }) => {
      section?: string;
      pluginActive?: boolean;
    };
    // Even while plugin is inactive (e.g. during restart or disabled), section is still derived from manifest
    expect(lookup({ channel: 'main', thread: 'iter-main' })).toMatchObject({
      section: 'iterate',
      pluginActive: false,
    });
    expect(lookup({ channel: 'main', thread: 'iter-legacy-work' })).toMatchObject({
      section: 'iterate',
      pluginActive: false,
    });
    expect(lookup({ channel: 'main', thread: 'other-work' }).section).toBeUndefined();
  });

  it('exposes managed.status only while the owning plugin is active', () => {
    const useManagedTopicLookup = vi.fn();
    const wb = { ...makeWorkbench(), useManagedTopicLookup };
    let ready = true;
    const record = {
      pluginId: 'iteration',
      key: 'iter:i1:main',
      role: 'primary' as const,
      scopeId: 'i1',
      createdAt: 1000,
      status: { text: '2/30', tooltip: { default: 'Remaining: 2', 'zh-CN': '剩余：2' } },
    };
    const deps = makeDeps('web', {
      platforms: { web: { type: 'webui', token: 'secret-token-for-test' } },
      agents: [{ id: 'cc', harness: 'claude' }],
      routing: { default: 'cc' },
    });
    attachWorkbench(wb, {
      ...deps,
      registry: {
        managedForRef: () => record,
      } as unknown as WorkbenchWiringDeps['registry'],
      plugins: {
        isPluginReady: () => ready,
        topicSectionOf: () => 'iterate',
        topics: () => undefined,
        subscribe: () => () => {},
        subscribeEntries: () => () => {},
      } as unknown as WorkbenchWiringDeps['plugins'],
    });

    const lookup = useManagedTopicLookup.mock.calls[0]?.[0] as (ref: { channel: string; thread?: string }) => {
      status?: { text: unknown; tooltip?: unknown };
      pluginActive: boolean;
    };
    expect(lookup({ channel: 'main', thread: 'iter-main' })).toMatchObject({
      pluginActive: true,
      status: { text: '2/30', tooltip: { default: 'Remaining: 2', 'zh-CN': '剩余：2' } },
    });

    ready = false;
    const inactive = lookup({ channel: 'main', thread: 'iter-main' });
    expect(inactive.pluginActive).toBe(false);
    expect(inactive.status).toBeUndefined();
  });
});
