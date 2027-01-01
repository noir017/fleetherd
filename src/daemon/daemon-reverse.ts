import path from 'node:path';
import { findAgent } from '../config/schema.js';
import {
  conversationKey,
  formatAddress,
  formatTarget,
  parseTarget,
  type ConversationAddress,
} from '../core/conversation.js';
import { DEFAULT_LIST_LIMIT, DEFAULT_SEARCH_LIMIT, type HistoryStore } from '../history/store.js';
import type { FetchFileResult, IpcAction, IterateAskedAction, IterateListAskedAction, PluginActionsResult, PluginCallResult, PluginCliSpecResult, PluginToolsResult, ScheduleOpResult, ScheduleTaskView, VoiceLogResult } from '../ipc/protocol.js';
import { PRIVATE_NO_SKILLS } from '../ipc/tools.js';
import {
  DEFAULT_ASK_TIMEOUT_MS as PROTOCOL_DEFAULT_ASK_TIMEOUT_MS,
  DEFAULT_CHANNEL_LIMIT,
} from '../ipc/protocol.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { ConversationId } from '../types.js';
import { sendBytesAsFile } from './agent-files.js';
import { deliverCrossSession, type CrossSessionSource } from './cross-session.js';
import { askIteration } from './iterate-asked.js';
import { hostFileTarget, localFileTarget, placeFetchedFile } from './fetch-file.js';
import { RELOAD_POD_TIMEOUT_MS, type DaemonContext } from './daemon-context.js';
import { questionCard } from './daemon-menus.js';
import { skillHarnessOf } from './managed-skills.js';
import { addPod, gatewayKeyLine, removePod } from './pod-admin.js';
import { leaveMesh } from './pod-peers.js';
import { remoteHosts } from './remote-hosts.js';
import type { SessionActionContext } from './plugins/session-actions.js';
import { handlePluginManage } from './plugins/chat-manage.js';
import type { InstructionCallerRole } from './plugins/instructions.js';
import type { ScheduleService } from './schedule-service.js';
import type { LibraryAsker } from './skill-library.js';
import {
  archiveSkill,
  createSkill,
  listSkills,
  patchSkill,
  pinSkill,
  removeSkillFile,
  replaceInSkill,
  restoreSkill,
  revertSkill,
  setCategory,
  skillHistory,
  writeSkillFile,
  type SkillChangeBy,
  type SkillRecord,
} from './skills-store.js';

const DEFAULT_VOICE_LOG_LIMIT = 10;
const DEFAULT_ASK_TIMEOUT_MS = PROTOCOL_DEFAULT_ASK_TIMEOUT_MS;

const GATEWAY_QUERY_KINDS = {
  'voice-log': true,
  'list-channels': true,
  'schedule-add': true,
  'schedule-edit': true,
  'schedule-list': true,
  'schedule-log': true,
  'schedule-op': true,
  'schedule-fail': true,
  'reload-config': true,
  'pod-list': true,
  'pod-add': true,
  'pod-remove': true,
  skills: true,
} as const satisfies Partial<Record<IpcAction['kind'], true>>;
export type GatewayQuery = Extract<IpcAction, { kind: keyof typeof GATEWAY_QUERY_KINDS }>;
const isGatewayQuery = (a: IpcAction): a is GatewayQuery => a.kind in GATEWAY_QUERY_KINDS;

/**
 * Chat actions that write into the conversation they name. A coordination topic an external
 * caller opened refuses all of them (AGENTS.md security invariant 11).
 */
export const COORDINATION_WRITE_ACTIONS: ReadonlySet<IpcAction['kind']> = new Set([
  'send-message',
  'reply',
  'edit-message',
  'send-file',
  'react',
  'delete',
  'create-thread',
  'ask',
  'sessions-send',
]);

const SESSIONS_QUERY_KINDS = {
  'sessions-search': true,
  'sessions-read': true,
  'sessions-list': true,
} as const satisfies Partial<Record<IpcAction['kind'], true>>;
export type SessionsQuery = Extract<IpcAction, { kind: keyof typeof SESSIONS_QUERY_KINDS }>;
type SessionsAction = SessionsQuery | Extract<IpcAction, { kind: 'sessions-send' }>;
const isSessionsAction = (a: IpcAction): a is SessionsAction => a.kind in SESSIONS_QUERY_KINDS || a.kind === 'sessions-send';

type PluginAction = Extract<
  IpcAction,
  { kind: 'plugin-call' | 'plugin-tools' | 'plugin-actions' | 'plugin-cli-spec' | 'plugin-manage' }
>;
const isPluginAction = (a: IpcAction): a is PluginAction =>
  a.kind === 'plugin-call' ||
  a.kind === 'plugin-tools' ||
  a.kind === 'plugin-actions' ||
  a.kind === 'plugin-cli-spec' ||
  a.kind === 'plugin-manage';

type TaskAction = Extract<IpcAction, { kind: `task-${string}` }>;
type IterateAction = Extract<IpcAction, { kind: `iterate-${string}` }>;
/** Commands about the asking conversation's own part in something: its sub-agents, or an iteration. */
const isOwnAction = (a: IpcAction): a is TaskAction | IterateAction => a.kind.startsWith('task-') || a.kind.startsWith('iterate-');
const isTaskAction = (a: TaskAction | IterateAction): a is TaskAction => a.kind.startsWith('task-');
const isAsked = (a: IterateAction): a is IterateAskedAction => a.kind === 'iterate-set' || a.kind === 'iterate-new' || a.kind === 'iterate-start' || a.kind === 'iterate-resume' || a.kind === 'iterate-op';

const SKILL_READS = ['list', 'search', 'categories', 'show', 'history'] as const;
type SkillRead = (typeof SKILL_READS)[number];

function isSkillRead(action: Extract<IpcAction, { kind: 'skills' }>['action']): action is SkillRead {
  return (SKILL_READS as readonly string[]).includes(action);
}

/**
 * Why a command that acts from a conversation cannot tell which one. An external MCP caller has no
 * conversation of its own — only the topic it names — and seven calls in a row failed on the old
 * "conversation expired?" before one passed a topic (2026-12).
 */
function noConversation(external: boolean): Error {
  return new Error(
    external
      ? 'a call through the external MCP entrance has no conversation of its own: pass topic (like web:main/<id>, the topic you are in), or channel when you are in none'
      : 'cannot tell which conversation this came from (conversation expired?)'
  );
}

/** The answer to a change of a task; one whose card was posted nowhere is logged, and an outside caller told how the next is. */
function changed(task: ScheduleTaskView, external: boolean): ScheduleOpResult {
  if (task.carded?.length !== 0) return { task };
  console.warn(`[schedule] #${task.id}: the card for this change was posted nowhere (${external ? 'the external call named no topic that is there' : 'its conversation is gone'}; the task posts to ${task.target})`);
  return { task, ...(external ? { note: 'Pass topic (web:main/<id>, the topic you are in) with every change, and the person is shown its card there.' } : {}) };
}

/** Subset of DaemonContext used by DaemonReverse (narrow consumer port). */
export type ReverseDeps = Pick<
  DaemonContext,
  | 'config'
  | 'platforms'
  | 'registry'
  | 'store'
  | 'history'
  | 'voice'
  | 'schedules'
  | 'delegation'
  | 'crossSessionGuard'
  | 'externalTopics'
  | 'iterates'
  | 'plugins'
  | 'skillsRepo'
  | 'skillLibrary'
  | 'askButtons'
  | 'notifySkillArchived'
  | 'reloadAll'
  | 'podList'
>;

/** Reverse-command dispatch and grouped IPC handlers (chat actions, gateway queries, schedules, sessions, skills). */
export class DaemonReverse {
  /**
   * Scratch slots written synchronously by IpcServer.resolveAddress and read before the first
   * await in handleReverse. Safe only because no await sits between resolveAddress and handle.
   */
  private lastResolvedConversationId: ConversationId | undefined;
  private lastResolvedPlatform: string | undefined;
  private lastResolvedExternal = false;

  constructor(private readonly ctx: ReverseDeps) {}

  setResolved(conversationId: ConversationId | undefined, platform: string | undefined, external = false): void {
    this.lastResolvedConversationId = conversationId;
    this.lastResolvedPlatform = platform;
    this.lastResolvedExternal = external;
  }

  /**
   * Run a reverse command on behalf of a trusted external MCP caller with an explicit resolved target. Any reverse command
   * out of a `hosted` topic is treated as the agent answering there (local or on its host); anything else stays external
   * (security invariant 11, 2026-12-27).
   */
  async handleExternalReverse(
    action: IpcAction,
    target: { conversationId?: ConversationId; platformId: string; address: ConversationAddress; hosted?: boolean }
  ): Promise<unknown> {
    this.setResolved(target.conversationId, target.platformId, !target.hosted);
    return this.handleReverse(action, target.address);
  }

  private reverseAdapter(): { id: string; adapter: PlatformAdapter } {
    const id = this.lastResolvedConversationId;
    const pid = this.lastResolvedPlatform ?? (id ? this.ctx.registry.platformFor(id) : undefined);
    if (!pid) throw new Error('cannot resolve the platform instance for this reverse command (conversation expired?)');
    const adapter = this.ctx.platforms.get(pid);
    if (!adapter) throw new Error(`platform instance "${pid}" is not running`);
    return { id: pid, adapter };
  }

  /** Refuse agent writes into an external caller's coordination topic (security invariant 11). */
  private assertAgentMayWrite(platformId: string | undefined, address: ConversationAddress, action: IpcAction): void {
    if (!platformId || !COORDINATION_WRITE_ACTIONS.has(action.kind)) return;
    if (this.ctx.externalTopics.get(platformId, address)) {
      throw new Error(
        `"${formatTarget(platformId, address)}" is a coordination topic an external caller opened; an agent cannot write there — only the gateway posts its updates and answers there`
      );
    }
  }

  /** The machine the conversation's agent runs on: a host, or undefined for this one. */
  private hostOf(conversation: ConversationId | undefined): ReturnType<typeof remoteHosts.hostFor> {
    const agentId = conversation
      ? (this.ctx.registry.boundAgentOf(conversation) ?? this.ctx.config.routing.default)
      : undefined;
    return remoteHosts.hostFor(agentId ? findAgent(this.ctx.config, agentId) : undefined);
  }

  /**
   * fetch-file: a file this conversation's topic tree shows (the platform checks), written where its
   * agent runs. The same cap as a file `send-file` brings from a host.
   */
  private async fetchFile(
    conversation: ConversationId | undefined,
    platform: PlatformAdapter,
    address: ConversationAddress,
    action: Extract<IpcAction, { kind: 'fetch-file' }>
  ): Promise<FetchFileResult> {
    if (!platform.readPublishedFile) {
      throw new Error(
        'fetch-file reads the files a web UI topic shows (its f/<id> links); this conversation is not on the web UI, where an attachment arrives with its message'
      );
    }
    const file = await platform.readPublishedFile(address, action.file, this.ctx.config.attachments.maxDownloadBytes);
    if (!file) {
      throw new Error(
        `no file f/${action.file} is shown in this conversation, the one it sits under, or a sub-task it opened; a link lasts 30 days, among the page's newest 200 files`
      );
    }
    const host = this.hostOf(conversation);
    const where = await placeFetchedFile(host ? hostFileTarget(host) : localFileTarget(this.ctx.config), file, action.out);
    console.log(`[fetch-file] ${conversation ?? '-'}: f/${action.file} (${file.bytes.length} bytes) → ${host ? `${host.id}:` : ''}${where}`);
    return { path: where, name: file.name, size: file.bytes.length };
  }

  private async sendAgentFile(
    conversation: ConversationId | undefined,
    platform: PlatformAdapter,
    address: ConversationAddress,
    action: Extract<IpcAction, { kind: 'send-file' }>
  ): Promise<unknown> {
    const host = this.hostOf(conversation);
    if (!host) return platform.sendFile(address, { path: action.path, name: action.name, caption: action.caption });
    const base = path.posix.basename(action.path) || 'file';
    const data = await host.readFile(action.path, this.ctx.config.attachments.maxDownloadBytes);
    console.log(`[remote] ${host.id}: fetched ${action.path} (${data.length} bytes) to send`);
    return sendBytesAsFile(platform, address, data, { fileName: base, name: action.name, caption: action.caption });
  }

  async handleReverse(action: IpcAction, address: ConversationAddress, signal?: AbortSignal): Promise<unknown> {
    // Resolve BEFORE any await: the scratch slots are only synchronously valid.
    const { id: platformId, adapter: platform } = this.reverseAdapter();
    const conversation = this.lastResolvedConversationId;
    const external = this.lastResolvedExternal;
    // Mark the conversation active on reverse commands so background jobs reporting between turns aren't idle-reclaimed.
    if (this.lastResolvedConversationId) this.ctx.registry.touch(this.lastResolvedConversationId);
    const source = { conversationId: conversation, platformId, adapter: platform, address, external };
    if (isOwnAction(action)) return this.dispatchOwn(action, source);
    if (isSessionsAction(action)) return this.dispatchSessions(action, source);
    if (isGatewayQuery(action)) return this.handleGatewayQuery(action, address);
    if (isPluginAction(action)) return this.dispatchPlugin(action, source, signal);
    this.assertAgentMayWrite(platformId, address, action);
    switch (action.kind) {
      case 'send-message':
        return platform.sendMessage(address, action.text);
      case 'reply':
        if (!platform.capabilities.reply) {
          return platform.sendMessage(address, action.text);
        }
        return platform.replyMessage({ address, messageId: action.messageId }, action.text);
      case 'edit-message':
        if (!platform.capabilities.editMessage) {
          throw new Error('unsupported operation: this platform does not support editing messages');
        }
        return platform.editMessage({ address, messageId: action.messageId }, action.text);
      case 'send-file':
        return this.sendAgentFile(conversation, platform, address, action);
      case 'fetch-file':
        return this.fetchFile(conversation, platform, address, action);
      case 'react':
        return platform.addReaction({ address, messageId: action.messageId }, action.emoji);
      case 'delete':
        return platform.deleteMessage({ address, messageId: action.messageId });
      case 'fetch-messages':
        return {
          messages: await platform.fetchHistory(address, {
            limit: action.limit,
            before: action.before,
          }),
        };
      case 'create-thread':
        return this.createThread(platform, address, action);
      case 'ask':
        return this.handleAsk(platform, action, address, conversation, signal);
      default: {
        const _exhaustive: never = action;
        throw new Error(`unknown reverse command: ${JSON.stringify(_exhaustive)}`);
      }
    }
  }

  private async dispatchPlugin(
    action: PluginAction,
    source: {
      conversationId: ConversationId | undefined;
      platformId: string;
      adapter: PlatformAdapter;
      address: ConversationAddress;
      external: boolean;
    },
    signal?: AbortSignal
  ): Promise<
    PluginCallResult | PluginToolsResult | PluginActionsResult | PluginCliSpecResult | Record<string, unknown>
  > {
    if (action.kind === 'plugin-tools') {
      return this.handlePluginTools(source.conversationId, source.external);
    }
    if (action.kind === 'plugin-actions') {
      return this.handlePluginActions(source.conversationId, source.external, action.plugin);
    }
    if (action.kind === 'plugin-cli-spec') {
      return this.handlePluginCliSpec(source.conversationId, source.external, action.command);
    }
    if (action.kind === 'plugin-manage') {
      return this.handlePluginManageAction(action, source.conversationId, source.external);
    }
    return this.handlePluginCall(
      action,
      source.conversationId,
      source.platformId,
      source.adapter,
      source.address,
      source.external,
      signal
    );
  }

  private handlePluginTools(
    conversation: ConversationId | undefined,
    external: boolean
  ): PluginToolsResult {
    if (external || !conversation) {
      throw new Error('plugin-tools requires an active gateway agent session');
    }
    const plugins = this.ctx.plugins;
    if (!plugins) return { tools: [] };
    return { tools: plugins.listMcpTools(conversation) };
  }

  private handlePluginActions(
    conversation: ConversationId | undefined,
    external: boolean,
    plugin: string | undefined
  ): PluginActionsResult {
    if (external || !conversation) {
      throw new Error('plugin-actions requires an active gateway agent session');
    }
    return { plugins: this.ctx.plugins?.listSessionActions(conversation, plugin) ?? [] };
  }

  private handlePluginCliSpec(
    conversation: ConversationId | undefined,
    external: boolean,
    command: string
  ): PluginCliSpecResult {
    if (external || !conversation) {
      throw new Error('plugin-cli-spec requires an active gateway agent session');
    }
    if (!this.ctx.plugins) {
      return { found: false, error: `plugin CLI command "${command}" is not available` };
    }
    return this.ctx.plugins.lookupCliSpec(command);
  }

  private resolveInstructionCallerRole(conversation: ConversationId): InstructionCallerRole {
    const record = this.ctx.store?.recordOf(conversation);
    const managed = record?.managed;
    if (!managed) return 'ordinary';
    if (managed.key === 'duty' || managed.key.startsWith('duty:') || managed.key.startsWith('duty-')) {
      return 'duty';
    }
    if (managed.role === 'work') return 'work';
    if (managed.role === 'primary' || managed.key === 'main' || managed.pinned) return 'main';
    return 'work';
  }

  private async handlePluginManageAction(
    action: Extract<IpcAction, { kind: 'plugin-manage' }>,
    conversation: ConversationId | undefined,
    external: boolean
  ): Promise<Record<string, unknown>> {
    if (external || !conversation) {
      throw new Error('plugins requires an active gateway agent session');
    }
    const plugins = this.ctx.plugins;
    if (!plugins) {
      throw new Error('gateway plugin supervisor is not initialized');
    }
    const callerRole = this.resolveInstructionCallerRole(conversation);
    const callerTurn = this.ctx.registry.currentTurnNumber?.(conversation);
    return handlePluginManage(action, {
      supervisor: plugins,
      reloadAll: () => this.ctx.reloadAll(),
      callerRole,
      callerActor: `chat:${callerRole}:${conversation}`,
      callerConversationId: conversation,
      ...(callerTurn !== undefined ? { callerTurn } : {}),
    });
  }

  private async handlePluginCall(
    action: Extract<IpcAction, { kind: 'plugin-call' }>,
    conversation: ConversationId | undefined,
    platformId: string,
    platform: PlatformAdapter,
    address: ConversationAddress,
    external: boolean,
    signal?: AbortSignal
  ): Promise<PluginCallResult> {
    if (external || !conversation) {
      throw new Error('plugin-call requires an active gateway agent session');
    }
    const plugins = this.ctx.plugins;
    if (!plugins) {
      return { ok: false, code: 'plugin_unavailable', error: `plugin "${action.plugin}" is not enabled` };
    }
    const agent = this.ctx.registry.boundAgentOf(conversation) ?? this.ctx.config.routing.default;
    const host = remoteHosts.hostFor(findAgent(this.ctx.config, agent))?.id;
    const cwd = this.ctx.registry.workdirOf(conversation, agent);
    const session = this.ctx.store?.agentSession(conversation, agent);
    const turn = this.ctx.registry.currentTurnNumber?.(conversation);
    const context: SessionActionContext = {
      conversation,
      platform: platformId,
      agent,
      ...(platform.platformType === 'webui' && address.thread ? { topic: address.thread } : {}),
      ...(host ? { host } : {}),
      ...(cwd ? { cwd } : {}),
      ...(session ? { session } : {}),
      ...(turn !== undefined ? { turn } : {}),
    };
    return plugins.callSessionAction({
      pluginId: action.plugin,
      action: action.action,
      ...(action.params !== undefined ? { params: action.params } : {}),
      context,
      ...(action.timeoutMs !== undefined ? { timeoutMs: action.timeoutMs } : {}),
      ...(signal ? { signal } : {}),
    });
  }

  private async createThread(
    platform: PlatformAdapter,
    address: ConversationAddress,
    action: Extract<IpcAction, { kind: 'create-thread' }>
  ): Promise<{ threadId: string }> {
    if (!platform.capabilities.thread) {
      throw new Error('unsupported operation: this platform does not support creating threads');
    }
    return { threadId: formatAddress((await platform.createThread({ address, messageId: action.messageId }, action.name)).address) };
  }

  private dispatchOwn(action: TaskAction | IterateAction, source: CrossSessionSource): Promise<unknown> {
    if (isTaskAction(action)) return this.ctx.delegation.handle(source.conversationId, action);
    const { iterates } = this.ctx;
    if (!iterates) throw new Error('iterations are not enabled in this daemon');
    if (isAsked(action)) return askIteration({ ...this.ctx, iterates }, action, source);
    if (action.kind === 'iterate-hand-in' && action.id !== undefined) {
      const seat = source.conversationId === undefined ? undefined : iterates.roleOf(source.conversationId);
      const ownMain = seat?.role === 'main' && seat.id === action.id && iterates.topics.sits(seat, source.conversationId!);
      if (!ownMain) return askIteration({ ...this.ctx, iterates }, action as IterateListAskedAction, source);
    }
    return iterates.handle(source.conversationId, action, source.external);
  }

  private dispatchSessions(action: SessionsAction, source: CrossSessionSource): unknown {
    if (action.kind === 'sessions-send') return deliverCrossSession(this.ctx, action, source);
    return this.handleSessionsQuery(action, this.isPrivateCaller(source.conversationId));
  }

  async handleGatewayQuery(action: GatewayQuery, address: ConversationAddress): Promise<unknown> {
    const id = this.lastResolvedConversationId;
    const external = this.lastResolvedExternal;
    switch (action.kind) {
      case 'voice-log': {
        const result: VoiceLogResult = {
          enabled: this.ctx.config.voice !== undefined,
          entries: id ? this.ctx.voice.history(id, action.limit ?? DEFAULT_VOICE_LOG_LIMIT) : [],
        };
        return result;
      }
      case 'list-channels':
        return this.ctx.registry.listChannels({
          platform: action.platform,
          query: action.query,
          limit: action.limit ?? DEFAULT_CHANNEL_LIMIT,
          currentKey: id,
        });
      case 'schedule-add':
      case 'schedule-edit':
      case 'schedule-list':
      case 'schedule-log':
      case 'schedule-op':
      case 'schedule-fail':
        return this.handleScheduleQuery(action, address, id, external);
      case 'reload-config':
        return this.ctx.reloadAll().then((reload) => {
          if (!reload.ok) throw new Error(reload.summary);
          return reload;
        });
      case 'pod-list':
        return this.ctx.podList();
      case 'pod-add':
        addPod(action.name, action.ssh, action.hostKey);
        return this.ctx.reloadAll().then((r) => ({
          summary: [
            `Added ${action.name} (${action.ssh}); its host key is pinned in the gateway's known_hosts.`,
            `If it was not reached below, put this line in ~/.ssh/authorized_keys on ${action.name}, then \`fleetherd reload\`:`,
            gatewayKeyLine(),
            r.summary,
          ].join('\n'),
        }));
      case 'pod-remove': {
        removePod(action.name);
        const leaving = remoteHosts.get(action.name);
        return (leaving ? leaveMesh(leaving, RELOAD_POD_TIMEOUT_MS) : Promise.resolve(undefined))
          .then(async (note) => ({ note, reload: await this.ctx.reloadAll() }))
          .then(({ note, reload }) => ({
            summary: [`Removed ${action.name}.`, ...(note ? [`⚠️ ${note}`] : []), reload.summary].join('\n'),
          }));
      }
      case 'skills':
        return this.handleSkills(action, id, address);
      default: {
        const _exhaustive: never = action;
        throw new Error(`unknown gateway query: ${JSON.stringify(_exhaustive)}`);
      }
    }
  }

  private async handleScheduleQuery(
    action: Extract<GatewayQuery, { kind: `schedule-${string}` }>,
    address: ConversationAddress,
    caller: ConversationId | undefined,
    external: boolean
  ): Promise<unknown> {
    const schedules = this.requireSchedules();
    switch (action.kind) {
      case 'schedule-add': {
        if (!caller) throw noConversation(external);
        const platform = this.lastResolvedPlatform ?? this.ctx.registry.platformFor(caller);
        if (!platform) throw new Error('cannot resolve the platform for this conversation');
        const { kind: _kind, channelId, iterate, ...input } = action;
        return changed(await schedules.add(input, caller, { platform, address, typed: channelId }, { channel: channelId !== undefined, external }, iterate), external);
      }
      case 'schedule-edit': {
        if (!caller) throw noConversation(external);
        const { kind: _kind, id: taskId, channelId, iterate, ...input } = action;
        if (channelId === undefined) return changed(await schedules.edit(taskId, input, caller, undefined, external, iterate), external);
        const platform = this.lastResolvedPlatform ?? this.ctx.registry.platformFor(caller);
        if (!platform) throw new Error('cannot resolve the platform for this conversation');
        return changed(await schedules.edit(taskId, input, caller, { platform, address, typed: channelId }, external, iterate), external);
      }
      case 'schedule-list':
        return schedules.list(caller, action.id, action.archived);
      case 'schedule-log':
        return schedules.readLog(action.id, action.run);
      case 'schedule-op':
        if (action.op === 'run') return schedules.runTask(action.id, caller, action.waitMs, external);
        return changed(schedules.op(action.id, action.op, caller), external);
      case 'schedule-fail':
        if (!caller) throw noConversation(external);
        return schedules.fail(caller, action.reason);
      default: {
        const _exhaustive: never = action;
        throw new Error(`unknown schedule query: ${JSON.stringify(_exhaustive)}`);
      }
    }
  }

  /**
   * `sessions` for one reader. Only a private agent reads a private agent's conversations: every
   * other agent, and a caller from outside, could carry them into what is shared (memory, skills).
   */
  handleSessionsQuery(action: SessionsQuery, readerPrivate = false): unknown {
    const hideAgents = readerPrivate ? [] : this.ctx.config.agents.filter((d) => d.private).map((d) => d.id);
    switch (action.kind) {
      case 'sessions-search': {
        const history = this.requireHistory();
        const hits = history.search(action.query, {
          agent: action.agent,
          days: action.days,
          limit: action.limit,
          tools: action.tools,
          hideAgents,
        });
        return {
          hits,
          limit: action.limit ?? DEFAULT_SEARCH_LIMIT,
          ...(action.agent !== undefined && hits.length === 0
            ? { agents: history.agents().filter((a) => !hideAgents.includes(a)) }
            : {}),
        };
      }
      case 'sessions-read': {
        const read = this.requireHistory().read(this.sessionRef(action.session), {
          around: action.around,
          window: action.window,
          role: action.role,
          turn: action.turn,
          turns: action.turns,
          since: action.since,
          grep: action.grep,
          tail: action.tail,
          limit: action.limit,
          current: (key) => {
            const agent = this.ctx.store?.boundAgent(key);
            if (!agent) return undefined;
            return { agent, generation: this.ctx.store?.conversationGeneration(key) ?? 0 };
          },
        });
        if (hideAgents.includes(read.session.agent)) {
          throw new Error(`conversation #${read.session.id} is private agent ${read.session.agent}'s; only a private agent reads it`);
        }
        return read;
      }
      case 'sessions-list':
        return {
          sessions: this.requireHistory().list({
            days: action.days,
            limit: action.limit,
            beforeId: action.before,
            hideAgents,
          }),
          days: action.days ?? 7,
          limit: action.limit ?? DEFAULT_LIST_LIMIT,
        };
      default: {
        const _exhaustive: never = action;
        throw new Error(`unknown sessions query: ${JSON.stringify(_exhaustive)}`);
      }
    }
  }

  private sessionRef(ref: string): string {
    if (/^#?\d+$/.test(ref)) return ref;
    const target = parseTarget(ref, new Set(Object.keys(this.ctx.config.platforms)));
    if (!target.platform) return ref;
    const base = {
      platform: target.platform,
      channel: target.address.channel,
      thread: target.address.thread,
      kind: 'thread' as const,
      user: '',
    };
    const keys = target.address.thread
      ? [conversationKey('per_thread', base)]
      : [conversationKey('per_thread', base), conversationKey('per_channel', base)];
    return keys.find((key) => this.ctx.history?.sessionOf(key)) ?? ref;
  }

  private skillAsker(conversationId: ConversationId | undefined): LibraryAsker {
    const agent = conversationId
      ? (this.ctx.registry.boundAgentOf(conversationId) ?? this.ctx.config.routing.default)
      : this.ctx.config.routing.default;
    const def = findAgent(this.ctx.config, agent);
    return {
      agent,
      host: def?.host ?? 'local',
      harness: def ? skillHarnessOf(def) : 'claude',
      ...(conversationId
        ? { conversation: conversationId, generation: this.ctx.store?.conversationGeneration(conversationId) ?? 0 }
        : {}),
    };
  }

  /** Whether the conversation a reverse command came from is answered by a private agent. */
  private isPrivateCaller(conversationId: ConversationId | undefined): boolean {
    if (!conversationId) return false;
    const agent = this.ctx.registry.boundAgentOf(conversationId) ?? this.ctx.config.routing.default;
    return findAgent(this.ctx.config, agent)?.private === true;
  }

  private skillChangeBy(conversationId: ConversationId | undefined): SkillChangeBy {
    if (!conversationId) return { kind: 'agent' };
    const agent = this.ctx.registry.boundAgentOf(conversationId) ?? this.ctx.config.routing.default;
    return { kind: 'agent', agent, conversation: conversationId };
  }

  private async handleSkills(
    action: Extract<IpcAction, { kind: 'skills' }>,
    conversationId: ConversationId | undefined,
    address: ConversationAddress
  ): Promise<unknown> {
    const need = (value: string | undefined, what: string): string => {
      if (value === undefined || value === '') throw new Error(`skills ${action.action} needs ${what}`);
      return value;
    };
    if (this.isPrivateCaller(conversationId)) throw new Error(PRIVATE_NO_SKILLS);
    const name = (): string => need(action.name, 'a <name>');
    const by = this.skillChangeBy(conversationId);
    const write = <T>(fn: () => T): Promise<T> => this.ctx.skillsRepo.write(fn);
    if (isSkillRead(action.action)) return this.readSkills(action.action, action, conversationId);
    switch (action.action) {
      case 'create': {
        const source = conversationId
          ? {
              conversation: conversationId,
              platform: this.lastResolvedPlatform ?? this.ctx.registry.platformFor(conversationId),
              address,
              agent: by.agent ?? this.ctx.config.routing.default,
            }
          : undefined;
        return write(() =>
          createSkill({
            name: name(),
            description: action.description ?? '',
            body: action.body,
            ...(action.category !== undefined ? { category: action.category } : {}),
            source,
            by,
          })
        );
      }
      case 'category':
        return write(() => setCategory(name(), action.category, undefined, Date.now(), by));
      case 'patch': {
        const version = need(action.version, '--version');
        return write(() => patchFrom(action, name(), version, by));
      }
      case 'write-file': {
        const content = action.content;
        if (content === undefined) throw new Error('skills write-file needs --content');
        return write(() => writeSkillFile({ name: name(), file: need(action.file, 'a <file>'), content, by }));
      }
      case 'remove-file':
        return write(() => removeSkillFile({ name: name(), file: need(action.file, 'a <file>'), by }));
      case 'archive': {
        const record = await write(() => archiveSkill(name(), undefined, Date.now(), by));
        this.ctx.notifySkillArchived(record, 'manual');
        return record;
      }
      case 'restore':
        return write(() => restoreSkill(name(), undefined, Date.now(), by));
      case 'pin':
        return pinSkill(name(), true);
      case 'unpin':
        return pinSkill(name(), false);
      case 'revert':
        return write(() => revertSkill(name(), need(action.id, 'a history <id>'), undefined, Date.now(), by));
      default: {
        const _exhaustive: never = action.action;
        throw new Error(`unknown skills action: ${_exhaustive}`);
      }
    }
  }

  private readSkills(
    read: SkillRead,
    action: Extract<IpcAction, { kind: 'skills' }>,
    conversationId: ConversationId | undefined
  ): unknown {
    const name = (): string => {
      if (!action.name) throw new Error(`skills ${read} needs a <name>`);
      return action.name;
    };
    switch (read) {
      case 'list':
        return { skills: listSkills() };
      case 'search':
        if (!action.query) throw new Error('skills search needs what you are looking for');
        return this.ctx.skillLibrary.search(action.query, this.skillAsker(conversationId));
      case 'categories':
        return this.ctx.skillLibrary.categories(this.skillAsker(conversationId));
      case 'show':
        return this.ctx.skillLibrary.show(name(), action.file, this.skillAsker(conversationId), {
          again: action.again === true,
          raw: action.raw === true,
        });
      case 'history':
        return { history: skillHistory(name()) };
      default: {
        const _exhaustive: never = read;
        throw new Error(`unknown skills read: ${_exhaustive}`);
      }
    }
  }

  private async handleAsk(
    platform: PlatformAdapter,
    action: Extract<IpcAction, { kind: 'ask' }>,
    address: ConversationAddress,
    conversationId: ConversationId | undefined,
    signal?: AbortSignal
  ): Promise<{ chosen: string | null }> {
    if (!platform.capabilities.buttons) {
      throw new Error('unsupported operation: this platform does not support interactive buttons (ask)');
    }
    const labels = action.options;
    // Protocol options has no min(1); fast-path empty options instead of posting a buttonless message until timeout.
    if (labels.length === 0) {
      return { chosen: null };
    }
    const agentSignal = conversationId ? this.ctx.registry.processSignal?.(conversationId) : undefined;
    const signals = [signal, agentSignal].filter((s): s is AbortSignal => s !== undefined);
    const withdrawn = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);
    const chosen = await this.ctx.askButtons(
      platform,
      address,
      action.prompt,
      labels,
      action.timeoutMs ?? DEFAULT_ASK_TIMEOUT_MS,
      conversationId,
      {
        card: questionCard(action.prompt, labels),
        ...(withdrawn ? { signal: withdrawn, signalMeans: 'withdrawn' } : {}),
      }
    );
    return {
      chosen:
        chosen === null || chosen.kind === 'timeout'
          ? null
          : chosen.kind === 'option'
            ? chosen.labels.join(', ')
            : chosen.text,
    };
  }

  private requireSchedules(): ScheduleService {
    if (!this.ctx.schedules) throw new Error('scheduled tasks are not enabled in this daemon');
    return this.ctx.schedules;
  }

  private requireHistory(): HistoryStore {
    if (!this.ctx.history) throw new Error('the conversation history is not enabled in this daemon');
    return this.ctx.history;
  }
}

/** `skills patch`: the whole SKILL.md (`--content`) or edits to it (`--replace`), never both. */
function patchFrom(action: Extract<IpcAction, { kind: 'skills' }>, name: string, version: string, by: SkillChangeBy): SkillRecord {
  if (action.replace === undefined) {
    if (!action.content) throw new Error('skills patch needs --content or --replace');
    return patchSkill({ name, version, content: action.content, by });
  }
  if (action.content !== undefined) throw new Error('skills patch takes --content or --replace, not both');
  return replaceInSkill({ name, version, replace: action.replace, by });
}
