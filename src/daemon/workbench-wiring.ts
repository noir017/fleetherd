import os from 'node:os';
import path from 'node:path';

import type { AgentDef, Config } from '../config/schema.js';
import { conversationKey, type ConversationRef } from '../core/conversation.js';
import { controlStatusOf } from '../core/managed-topic-control.js';
import { localeOf } from '../core/i18n/index.js';
import { ScheduleRefusalError } from '../core/schedule.js';
import type { HistoryStore } from '../history/store.js';
import type {
  HistoryPanel,
  ManagedTopicControlActionName,
  ManagedTopicControlResult,
  ReviewPanel,
  SchedulePanel,
  SchedulePanelDetailResult,
  SchedulePanelFormContext,
  SchedulePanelTask,
  SchedulePanelTaskDetail,
  WorkbenchHost,
} from '../platform/workbench.js';
import type { TopicKillResult } from '../types.js';
import { expandHome, remoteAgentRoot } from './agent-common.js';
import { buildBackgroundTasksPanel } from './background-tasks-panel.js';
import type { ConversationRegistry } from './conversation.js';
import { buildFilesPanel, type FilesMachine } from './file-panel.js';
import { buildGitPanel } from './git-panel.js';
import { buildHistoryPanel } from './history-panel.js';
import { standingInstructions } from './instructions.js';
import { buildInstructionsPanel } from './instructions-panel.js';
import { buildIteratePanel } from './iterate-panel.js';
import type { IterateService } from './iterate-service.js';
import {
  buildGatewayPluginEntriesPanel,
  buildGatewayPluginsPanel,
  buildGatewayPluginViewsPanel,
} from './plugins/panel.js';
import type { GatewayPluginSupervisor } from './plugins/supervisor.js';
import type { ReviewService } from './review.js';
import { remoteHosts } from './remote-hosts.js';
import { buildReviewPanel } from './review-panel.js';
import type { ReviewStateStore } from './review-state.js';
import { panelEditInput, panelForm, panelNewInput, panelTarget, panelTask, panelTaskDetail, panelTasks, type IterationOf } from './schedule-panel.js';
import type { ScheduleService } from './schedule-service.js';
import { buildSkillsPanel } from './skills-panel.js';
import type { SkillsRepo } from './skills-repo.js';
import { activeSkillNames, type SkillRecord } from './skills-store.js';
import type { VoiceIntake } from './voice.js';
import { workspaceOn } from './workspace.js';

const PANEL_CHANNEL_LIMIT = 50;
/** Archived tasks sent at a time: the panel asks for more. */
const ARCHIVE_PAGE = 100;

export interface WorkbenchWiringDeps {
  readonly instance: string;
  readonly config: () => Config;
  readonly registry: ConversationRegistry;
  readonly schedules: ScheduleService | undefined;
  readonly iterates?: IterateService;
  readonly plugins?: GatewayPluginSupervisor;
  readonly history: HistoryStore | undefined;
  readonly reviews: ReviewService | undefined;
  readonly reviewState: ReviewStateStore | undefined;
  readonly skillsRepo: SkillsRepo;
  readonly voice: VoiceIntake;
  readonly killTopicTree: (ref: ConversationRef, confirmed: ReadonlySet<string>) => TopicKillResult[];
  readonly promoteTopic: (ref: ConversationRef) => void;
  readonly notifySkillArchived: (skill: SkillRecord) => void;
  /**
   * Whether a configured host can be reached now (host-availability.ts, not the connection: an idle
   * connection is closed, which says nothing about the host). Every host counts as reachable when absent.
   */
  readonly hostUp?: (id: string) => boolean;
}

/** Wire all workbench lookup/panel hooks for one platform instance. */
export function attachWorkbench(wb: WorkbenchHost, deps: WorkbenchWiringDeps): void {
  wb.useWorkdirLookup((ref) => deps.registry.workdirForRef(ref));
  wb.useLivenessLookup((ref) => deps.registry.liveForRef(ref));
  wb.useIdleReclaim((ref) => deps.registry.reclaimIdleForRef(ref));
  wb.useBackgroundTasks?.(buildBackgroundTasksPanel((ref) => deps.registry.sessionForRef(ref), deps.schedules));
  wb.useTopicKill((ref, confirmed) => deps.killTopicTree(ref, confirmed));
  wb.useTopicPromote((ref) => deps.promoteTopic(ref));
  // A topic something will still post to is not one to push out of the list.
  wb.useScheduleLookup((ref) => (deps.schedules?.targets(ref) ?? false) || (deps.iterates?.topics.owns(ref) ?? false));
  wb.useQuietGone?.((ref) => deps.registry.forgetUnused(ref));
  wb.useTopicDeleted?.((ref) => {
    const conv = deps.registry.conversationAt(ref.platform, {
      channel: ref.channel,
      ...(ref.thread !== undefined ? { thread: ref.thread } : {}),
    });
    if (conv) deps.plugins?.notifyConversationEnded(conv.key, 'deleted');
  });
  if (deps.iterates) wb.useIteratePanel?.(buildIteratePanel(deps.iterates, deps.instance, (id) => deps.schedules?.get(id)?.name));
  wireGatewayPlugins(wb, deps);

  const schedulePanel = buildSchedulePanel(deps);
  if (schedulePanel) wb.useSchedulePanel(schedulePanel);
  wb.useSkillsPanel(
    buildSkillsPanel({
      notifyArchived: (skill) => deps.notifySkillArchived(skill),
      write: (fn) => deps.skillsRepo.write(fn),
      agents: () => deps.config().agents.filter((a) => !a.private).map((a) => a.id),
    })
  );
  const reviewPanel = buildReviewPanelFor(deps);
  if (reviewPanel) wb.useReviewPanel(reviewPanel);
  const historyPanel = buildHistoryPanelFor(deps);
  if (historyPanel) wb.useHistoryPanel(historyPanel);
  wb.useAgentCatalog((ref) => deps.registry.agentCatalogForRef(ref));
  wb.useTopicSetup((ref, opts) => deps.registry.setupTopicForRef(ref, opts));
  wb.useWorkdirBrowser((ref, opts) => deps.registry.browseWorkdirForRef(ref, opts));
  wb.useWorkdirCreator((ref, opts) => deps.registry.createWorkdirForRef(ref, opts));
  wb.useModelPicker({
    list: (ref) => deps.registry.modelPickerForRef(ref),
    listForAgent: (agent) => deps.registry.modelPickerForAgent(agent),
    choose: (ref, value) => deps.registry.chooseModelForRef(ref, value),
  });
  wb.useOptionPicker({
    peek: (ref, agent) => deps.registry.optionStatusForRef(ref, agent),
    list: (ref) => deps.registry.optionsForRef(ref),
    choose: (ref, optId, value) => deps.registry.chooseOptionForRef(ref, optId, value),
  });
  wb.useTurnChanges({
    status: (ref, turn) => deps.registry.turnChangesStatusForRef(ref, turn),
    file: (ref, turn, filePath) => deps.registry.turnChangesFileForRef(ref, turn, filePath),
    forget: (ref) => deps.registry.turnChangesForgetForRef(ref),
  });
  wb.useGitPanel(buildGitPanel((ref) => deps.registry.workspaceForRef(ref)));
  wb.useVoiceTranscriber({
    enabled: () => deps.voice.isConfigured(),
    transcribe: (bytes, mime) => deps.voice.transcribeBuffer(bytes, mime),
  });
  wireWritingPanels(wb, deps);
}

function wireGatewayPlugins(wb: WorkbenchHost, deps: WorkbenchWiringDeps): void {
  if (deps.plugins) {
    const locale = () => localeOf(deps.config());
    wb.useGatewayPlugins?.(buildGatewayPluginsPanel(deps.plugins, { locale }));
    wb.useGatewayPluginViews?.(buildGatewayPluginViewsPanel(deps.plugins, { locale }));
    wb.useGatewayPluginEntries?.(buildGatewayPluginEntriesPanel(deps.plugins, { locale }));
    if (wb.gatewayPluginsChanged) deps.plugins.subscribe(() => wb.gatewayPluginsChanged?.());
    if (wb.gatewayPluginEntriesChanged) deps.plugins.subscribeEntries(() => wb.gatewayPluginEntriesChanged?.());
    const topicsMgr = deps.plugins.topics();
    if (topicsMgr && wb.managedTopicsChanged) topicsMgr.subscribeControlChange(() => wb.managedTopicsChanged?.());
  }
  wb.useManagedTopicLookup?.((ref) => {
    const managed = deps.registry.managedForRef(ref);
    return managed ? buildManagedTopicMeta(deps, managed) : undefined;
  });
  wb.useManagedTopicControl?.((ref, action) => applyManagedTopicControl(deps, ref, action));
  wb.useManagedTopicReveal?.((ref) => applyManagedTopicReveal(deps, ref));
}

function buildManagedTopicMeta(
  deps: WorkbenchWiringDeps,
  managed: NonNullable<ReturnType<WorkbenchWiringDeps['registry']['managedForRef']>>
) {
  const group = managed.scopeId ? `${managed.pluginId}:${managed.scopeId}` : undefined;
  const groupRoot = group !== undefined && (managed.role === 'primary' || managed.purpose === 'manager');
  const section = deps.plugins?.topicSectionOf?.(managed.pluginId);
  return {
    pluginId: managed.pluginId,
    key: managed.key,
    role: managed.role,
    ...(group ? { group } : {}),
    ...(groupRoot ? { groupRoot: true } : {}),
    ...(section ? { section } : {}),
    ...(managed.createdAt ? { createdAt: managed.createdAt } : {}),
    ...(managed.pinned ? { pinned: true } : {}),
    visibility: managed.visibility ?? 'visible',
    ...(managed.finished ? { finished: managed.finished } : {}),
    pluginActive: deps.plugins?.isPluginReady(managed.pluginId) ?? false,
    controlStatus: controlStatusOf(managed.control),
    pausedAll: deps.plugins?.topics()?.isPluginPausedAll(managed.pluginId) ?? false,
  };
}

function applyManagedTopicControl(
  deps: WorkbenchWiringDeps,
  ref: ConversationRef,
  action: ManagedTopicControlActionName
): ManagedTopicControlResult {
  const managed = deps.registry.managedForRef(ref);
  if (!managed) return { ok: false, status: 404, error: 'Not a plugin-managed topic.' };
  const topicsMgr = deps.plugins?.topics();
  if (!topicsMgr) return { ok: false, status: 503, error: 'Plugin topics manager unavailable.' };
  const topicId = conversationKey('per_thread', ref);
  try {
    if (action === 'pause-all' || action === 'resume-all') {
      if (managed.role !== 'primary') {
        return { ok: false, status: 400, error: 'Pause all is only available on the primary topic.' };
      }
      if (action === 'pause-all') topicsMgr.humanPauseAll(managed.pluginId);
      else topicsMgr.humanResumeAll(managed.pluginId);
    } else {
      topicsMgr.humanControlTopic(topicId, action);
    }
    const latest = deps.registry.managedForRef(ref);
    return {
      ok: true,
      controlStatus: controlStatusOf(latest?.control),
      pausedAll: topicsMgr.isPluginPausedAll(managed.pluginId),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Control action failed.';
    return { ok: false, status: 409, error: message };
  }
}

function applyManagedTopicReveal(
  deps: WorkbenchWiringDeps,
  ref: ConversationRef
): { ok: true; visibility: 'visible' | 'collapsed'; changed: boolean } | { ok: false; status: number; error: string } {
  const managed = deps.registry.managedForRef(ref);
  if (!managed) return { ok: false, status: 404, error: 'Not a plugin-managed topic.' };
  const topicsMgr = deps.plugins?.topics();
  if (!topicsMgr) return { ok: false, status: 503, error: 'Plugin topics manager unavailable.' };
  const topicId = conversationKey('per_thread', ref);
  const res = topicsMgr.humanRevealTopic(topicId, 'human_opened');
  return { ok: true, visibility: res.visibility, changed: res.changed };
}

/** Opt-in write panels: never injected while disabled (security invariants 9 & 10). */
function wireWritingPanels(wb: WorkbenchHost, deps: WorkbenchWiringDeps): void {
  const platform = deps.config().platforms[deps.instance];
  if (platform?.type !== 'webui') return;
  if (platform.files.enabled) {
    wb.useFilesPanel(
      buildFilesPanel({
        instance: deps.instance,
        roots: platform.files.roots,
        workspaceForRef: (ref) => deps.registry.workspaceForRef(ref),
        // From the live config on every request: the panel forgets what it resolved when these change.
        machines: () => filesMachines(deps.config(), deps.hostUp ?? (() => true)),
        machine: (host) => workspaceOn(host, host === 'local' ? os.homedir() : '~'),
        maxTransferBytes: deps.config().attachments.maxDownloadBytes,
      })
    );
  }
  if (platform.instructions.enabled) {
    wb.useInstructionsPanel(buildInstructionsPanel({ instance: deps.instance, agents: () => deps.config().agents }));
  }
}

/**
 * The machines the file window can name: this one as `local`, then every configured host, each with
 * the agents that work there. A host id `local` would be ambiguous with this machine and is left out.
 */
export function filesMachines(cfg: Pick<Config, 'agents' | 'hosts'>, hostUp: (id: string) => boolean): FilesMachine[] {
  const ids = ['local', ...Object.keys(cfg.hosts ?? {}).filter((id) => id !== 'local')];
  return ids.map((id) => {
    const agents = cfg.agents.filter((a) => (a.host ?? 'local') === id);
    const groups = new Set(agents.map((a) => a.group));
    const group = groups.size === 1 ? [...groups][0] : undefined;
    return {
      id,
      // The name the topic list gives the machine (core/agent-menu.ts agentPlaceOf) when its agents agree on one.
      label: group ?? id,
      up: id === 'local' || hostUp(id),
      agents: agents.map((a) => ({ id: a.id, dir: agentDir(a) })),
    };
  });
}

/** An agent's own directory as `resolveAgentCwd` names it, without making it: a listing writes nothing. */
function agentDir(def: AgentDef): string {
  if (def.host) return remoteAgentRoot(def, remoteHosts.get(def.host)?.conn.welcome?.home);
  return def.cwd ? path.resolve(expandHome(def.cwd)) : path.join(os.homedir(), '.fleetherd', 'agents', def.id);
}

function buildSchedulePanel(deps: WorkbenchWiringDeps): SchedulePanel | undefined {
  const schedules = deps.schedules;
  if (!schedules) return undefined;
  const { instance } = deps;
  const iterationOf: IterationOf = (id) => deps.iterates?.get(id);
  const list = (): SchedulePanelTask[] =>
    panelTasks(schedules.tasks(), schedules.now(), (id) => schedules.scheduler.isRunning(id), instance, iterationOf);
  const form = (): SchedulePanelFormContext => {
    const cfg = deps.config();
    return panelForm({
      agents: cfg.agents,
      hosts: Object.keys(cfg.hosts ?? {}),
      channels: deps.registry.listChannels({ limit: PANEL_CHANNEL_LIMIT }).channels,
      instance,
      iterations: deps.iterates?.deps.store.list() ?? [],
      tz: schedules.defaultZone(),
      agent: cfg.routing.default,
      keepContextMs: cfg.schedule.keepContextMs,
    });
  };
  const detail = (id: string): SchedulePanelTaskDetail | undefined => {
    const task = schedules.get(id);
    if (!task) return undefined;
    const page = panelTaskDetail(task, {
      now: schedules.now(),
      running: schedules.scheduler.isRunning(id),
      instance,
      form: form(),
      laneOf: (key) => deps.registry.placeOf(key),
      iterationOf,
    });
    return schedules.scheduler.get(id) ? page : { ...page, archived: true };
  };
  const instances = new Set(Object.keys(deps.config().platforms));
  const answer = async (write: () => Promise<{ id: string }>): Promise<SchedulePanelDetailResult> => {
    try {
      const { id } = await write();
      const page = detail(id);
      if (!page) return { ok: false, error: `#${id} was removed just after this change` };
      return { ok: true, detail: page, tasks: list() };
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      return e instanceof ScheduleRefusalError ? { ok: false, error, refusal: e.refusal } : { ok: false, error };
    }
  };
  return {
    list,
    op: (id, action, tags) => {
      try {
        if (action === 'tags') schedules.setTags(id, tags ?? []);
        else schedules.op(id, action, undefined, false);
        return { ok: true, tasks: list() };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
    detail,
    form,
    add: (task) => answer(() => schedules.addFromPanel(panelNewInput(task), panelTarget(task.target, instance, instances), task.iterate)),
    edit: (id, change) =>
      answer(() =>
        schedules.editFromPanel(
          id,
          panelEditInput(change),
          change.target !== undefined ? panelTarget(change.target, instance, instances) : undefined,
          change.iterate
        )
      ),
    log: (id, stamp) => {
      const res = schedules.readRunLogFile(id, stamp);
      if (res.ok) return { ok: true, content: res.content.toString('utf8') };
      const status = res.reason === 'invalid' ? 400 : res.reason === 'error' ? 500 : 404;
      return { ok: false, status, error: res.error };
    },
    archive: {
      count: () => schedules.archive.count,
      page: (offset) => schedules.archive.page(offset, ARCHIVE_PAGE).map((t) => panelTask(t, schedules.now(), false, instance, iterationOf)),
      name: (id) => {
        const t = schedules.archive.brief(id);
        return t && { id: t.id, name: t.name, kind: t.kind, ...(t.priority ? { priority: t.priority } : {}) };
      },
    },
  };
}

function buildReviewPanelFor(deps: WorkbenchWiringDeps): ReviewPanel | undefined {
  const { history, reviews, reviewState, instance } = deps;
  if (!history || !reviews) return undefined;
  return buildReviewPanel({
    history,
    instance,
    enabled: () => reviews.enabled(),
    dismissed: () => reviewState?.dismissedPreferences() ?? new Set<string>(),
    dismiss: (text) => reviewState?.dismissPreference(text),
    standing: () => standingInstructions(),
    activeSkills: () => new Set(activeSkillNames()),
    writeSkills: (fn) => deps.skillsRepo.write(fn),
  });
}

function buildHistoryPanelFor(deps: WorkbenchWiringDeps): HistoryPanel | undefined {
  if (!deps.history) return undefined;
  return buildHistoryPanel({ history: deps.history, instance: deps.instance });
}
