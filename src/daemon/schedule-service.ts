import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { findAgent, type Config } from '../config/schema.js';
import { needsConfirm } from '../core/confirm.js';
import { formatTarget, parseTarget, type ConversationAddress, type ConversationRef } from '../core/conversation.js';
import { localeOf, type Locale } from '../core/i18n/index.js';
import { tWorkflows } from '../core/i18n/workflows.js';
import {
  bashResultText,
  bashStatus,
  bashWakeText,
  buildTask,
  countsAsFailure,
  editTask,
  formatDay,
  formatDuration,
  formatInZone,
  HOST_WAIT_MS,
  hostAwayText,
  LOG_STAMP_RE,
  nextRunOf,
  normalizeTags,
  rebaseEdit,
  runNoticeText,
  runView,
  sameDailyTopicScope,
  sameWork,
  shouldNotifyBash,
  shouldWake,
  targetId,
  taskWakeCapText,
  runningText,
  taskView,
  truncateTailUtf8,
  withAddDefaults,
  type BashOutcome,
  type EditTaskInput,
  type HostAway,
  type NewTaskContext,
  type NewTaskInput,
  type ScheduleDaySession,
  type ScheduleGoing,
  type ScheduleRunRecord,
  type ScheduleRunStatus,
  type ScheduleTarget,
  type ScheduleTask,
} from '../core/schedule.js';
import { cardText, taskCard, type TaskCardVerb } from '../core/schedule-card.js';
import { commandResult, replyResult } from '../core/schedule-result.js';
import type { SoloOutcome } from '../core/inbound-merger.js';
import { TopicsFullError } from '../core/outbound-errors.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { RemoteHost, RunResult } from '../remote/host.js';
import type { ConversationId } from '../types.js';
import type { ScheduleListResult, ScheduleOpResult, ScheduleTaskView } from '../ipc/protocol.js';
import type { ScheduleLogResult } from '../ipc/protocol.js';
import type { ConversationRegistry } from './conversation.js';
import type { CarriedRun } from './handover.js';
import type { IterateService } from './iterate-service.js';
import { cutBashResult, resumeRemoteBashCommand, runBashCommand, runRemoteBashCommand, type BashRunResult } from './shell-run.js';
import { ScheduledRunBoard } from './scheduled-runs.js';
import { remoteHosts } from './remote-hosts.js';
import { reachable, ScheduleOutbox, type Destination, type Outgoing } from './schedule-outbox.js';
import { ScheduleArchive } from './schedule-archive.js';
import type { ScheduleStore } from './schedule-store.js';
import { capped, Scheduler, STILL_GOING, type ScheduleExecutor, type ScheduleNotice, type ScheduleRunResult } from './scheduler.js';

export type { Destination } from './schedule-outbox.js';

/** Max UTF-8 bytes returned inline by `schedule log`; larger logs return the end with a note. */
const CLI_LOG_MAX_BYTES = 64 * 1024;

/**
 * Scheduled tasks, wired to the rest of the daemon: how a run is carried out (a bash process, or a
 * turn in a conversation), what the agent's `schedule` commands do, and the cards posted when a
 * task changes. Its own file so daemon.ts stays the switchboard it is; the decisions are
 * core/schedule.ts and the timing is scheduler.ts.
 *
 * Every run posts before it does anything visible — a notice for an agent run, the result for a
 * bash one — so output that arrives unasked always says which task produced it.
 */

/** Who gives a task, as the rule on long gaps tells them apart (core/schedule.ts withReason). */
type Asker = NonNullable<NewTaskContext['longGap']>['asker'];

/** Where a command sends a task; `typed` is the `--channel` that named it, as it was given. */
type AskedTarget = Destination & { typed?: string };

/** What the service needs from the registry: the scheduled-run entry points and a few read views. */
type Registry = Pick<
  ConversationRegistry,
  | 'conversationAt'
  | 'runScheduledPrompt'
  | 'scheduledModel'
  | 'applyScheduledModel'
  | 'openScheduledConversation'
  | 'releaseScheduled'
  | 'boundAgentOf'
  | 'laneFor'
  | 'platformFor'
  | 'workdirOf'
  | 'scheduledTurnRunning'
>;

/** The iterations, as far as the results of tasks go to them. */
export type ScheduleIterates = Pick<IterateService, 'get' | 'bring' | 'hasBrought'> & Partial<Pick<IterateService, 'roleOf' | 'topics'>>;

/** A scheduled run's turn on its way, and what its agent reported about it (`schedule fail`). */
interface TurnInFlight {
  task: ScheduleTask;
  reported?: string;
}

/** How the runs a fixed-session bash task makes in its own topic reach Delegation. */
export interface ScheduleSubAgentHooks {
  /** A one-shot command is waking the conversation that started it: its parent hears how that turn ends. */
  carryOn(key: ConversationId): void;
  /** A run in this conversation's topic ended and woke nobody there: an end held for it is news now. */
  ranOut(key: ConversationId): void;
}

/** What `schedule fail` answers with. */
export interface ScheduleFailResult {
  task: string;
  name: string;
  recorded: 'failed';
  reason: string;
}

/** A carried run claimed from its host (undefined: it could not be), until the scheduler takes it on. */
interface ClaimedRun {
  run: CarriedRun;
  answer: Promise<RunResult> | undefined;
  abort: AbortController;
}

/** A command here that was cut off with the gateway that ran it: there is only its end to tell. */
interface CutRun {
  cut: BashEnd;
  woke: boolean;
}

export class ScheduleService {
  readonly scheduler: Scheduler;
  private readonly defaultTz: string;
  /**
   * Scheduled turns handed to a conversation and not yet ended, oldest first. A conversation runs
   * them one at a time in that order, so while a scheduled turn is running there the first is it.
   */
  private readonly inFlight = new Map<ConversationId, TurnInFlight[]>();
  /** Bash runs in flight, as background tasks of the topics they post to. */
  private readonly runBoard: ScheduledRunBoard;
  /** Every card, result and notice leaves through it. */
  private readonly outbox: ScheduleOutbox;
  /** Tasks whose run in flight a person stopped (stopRun), until that run ends. */
  private readonly stoppedHere = new Set<string>();
  /** Fixed-session waking bash runs per conversation: from command start until its wake turn starts or the run ends. */
  private readonly wakingRuns = new Map<ConversationId, Set<symbol>>();
  /**
   * Bash runs whose request is on their host, by task: the host times them and keeps their output,
   * so a restart hands them over instead of waiting for them (letGoOfRuns). A run on this machine
   * ends with the process, and a restart still waits for it.
   */
  private readonly onHost = new Map<string, { host: string; rid: string; planned: number }>();
  /** Prompt runs waiting for their agent's host: no turn yet, so a restart has to be told of them here. */
  private waitingForHost = 0;
  /** Runs that were cut off and are being told: a restart now would lose the wake they owe. */
  private tellingCut = 0;
  /** Task → the last wake it has for an agent whose host is away, until that is back (wakeOrHold). In memory only. */
  private readonly heldWakes = new Map<string, { host: RemoteHost; wake: () => Promise<unknown>; release: () => void }>();
  /** What the previous process handed over (takeBack), until resumeCarried() puts it in flight. */
  private claimed: ClaimedRun[] = [];
  /** Tasks that ended more than a day ago, to read and delete only. */
  readonly archive: ScheduleArchive;

  constructor(
    private readonly config: Config,
    private readonly platforms: Map<string, PlatformAdapter>,
    private readonly registry: Registry,
    private readonly clock: { now(): number; schedule(fn: () => void, ms: number): () => void },
    private readonly store: ScheduleStore,
    /** `<configDir>/schedule-runs` — one directory of bash logs per task, and of the task once archived. */
    private readonly runsDir: string,
    /**
     * Whether a target is a coordination topic an external caller opened (daemon.ts
     * externalOwner). Such a topic belongs to the caller and runs no turn (AGENTS.md security
     * invariant 11), so nothing a schedule does — a run or a notice — may be written into it.
     */
    private readonly coordinationTopic: (platform: string, address: ConversationAddress) => boolean = () => false,
    /**
     * The reply the scheduled turn that just ended there ended on, from the conversation library — what a prompt
     * run keeps the end of (its record's `tail`), as a bash run keeps its output's. Nothing from before `since`: a turn
     * whose agent never got to it said nothing, whoever spoke there last. Absent = no library.
     */
    private readonly lastReplyOf?: (key: ConversationId, since: number) => string | undefined,
    /** What a sub-agent's parent hears of the runs in the sub-agent's own topic (Delegation). */
    private readonly subAgents?: ScheduleSubAgentHooks,
    /** The conversation of an iteration's topic, and since when it is on its present piece of work (IterateService.at). */
    private readonly iterationAt: (platform: string, address: ConversationAddress) => { key: ConversationId; since: number } | undefined = () => undefined,
    private readonly iterates: () => ScheduleIterates | undefined = () => undefined,
    private readonly onRunFailed?: (info: {
      taskId: string;
      taskName: string;
      kind: string;
      error: string;
      plannedAt: string;
      topicId?: string;
      platform?: string;
      channel?: string;
      thread?: string;
    }) => void
  ) {
    // The daemon's own zone (TZ, else the host's) is what "8 o'clock" means to whoever set it up.
    this.defaultTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    this.runBoard = new ScheduledRunBoard((id, address, view) => {
      try {
        this.platforms.get(id)?.presence?.setBackgroundTasks?.(address, view, 'schedule');
      } catch (e) {
        // A topic deleted while its task ran: there is nothing left to show the run in.
        console.warn(`[schedule] could not show a run in ${formatTarget(id, address)}: ${e instanceof Error ? e.message : e}`);
      }
    });
    this.outbox = new ScheduleOutbox(platforms, store, coordinationTopic, () => localeOf(this.config), () => this.clock.now());
    this.archive = new ScheduleArchive(runsDir);
    const executor: ScheduleExecutor = {
      run: async (task, planned, signal) => {
        const res = await this.run(task, planned, signal);
        if (res.status === 'failed') {
          this.notifyRunFailed(task, planned, res.error ?? 'scheduled run failed', res.conversation);
        }
        return res;
      },
      notify: (task, notice) => {
        if (notice.event === 'wake-cap') {
          this.sayWakeCap(task);
          return;
        }
        // Skipped and missed: the run that never was. Nothing else in the gateway says a word about
        // it — before this, a trader task could miss a whole slot and the chat only showed the
        // slot's silence, with `last` still reading ok from an earlier run (2026-11-13).
        void this.reportMissed(task, notice.event, notice.error ?? 'no reason recorded', notice);
      },
    };
    this.scheduler = new Scheduler(store, clock, executor, this.archive);
  }

  private notifyRunFailed(task: ScheduleTask, planned: number, error: string, conversation?: ConversationId): void {
    if (!this.onRunFailed) return;
    try {
      this.onRunFailed({
        taskId: task.id,
        taskName: task.name,
        kind: task.run.kind,
        error,
        plannedAt: new Date(planned).toISOString(),
        ...(conversation ? { topicId: conversation } : {}),
        platform: task.target.platform,
        channel: task.target.channel,
        ...(task.target.thread ? { thread: task.target.thread } : {}),
      });
    } catch {
      // Hook failure must never break scheduled execution bookkeeping.
    }
  }

  // ─────────────────────────────── the agent's commands ───────────────────────────────

  /**
   * `schedule add`. Throws a sentence the agent can act on when the task is refused. `asked.external`:
   * a program on the external MCP entrance asked, not the conversation's own agent.
   */
  async add(
    given: NewTaskInput,
    caller: ConversationId,
    target: AskedTarget,
    asked: { channel: boolean; external?: boolean } = { channel: true },
    iterate?: string | null
  ): Promise<ScheduleTaskView> {
    const input = withAddDefaults(this.withMachine(given), asked);
    const platform = this.runningPlatform(target.platform);
    const from = {
      key: caller,
      platform: this.registry.platformFor(caller) ?? target.platform,
      agent: this.registry.boundAgentOf(caller) ?? this.config.routing.default,
      ...optional('cwd', this.registry.workdirOf(caller)),
    };
    const host = this.hostOfCaller(caller);
    if (host) Object.assign(from, { host });
    const notifyTargets = this.resolveNotifyTargets(input.notifyChannels, target.platform);
    const built = buildTask(input, this.newContext(from, target, platform, asked.external ? 'external' : 'agent', notifyTargets));
    if (!built.ok) throw new Error(built.error);
    const hostProblem = this.hostProblem(input.host, built.task);
    if (hostProblem) throw new Error(hostProblem);
    const cwdProblem = this.cwdHostProblem(built.task, caller, { verb: 'add' }, input.cwd, input.host);
    if (cwdProblem) throw new Error(cwdProblem);
    const dirProblem = await this.dirOnHostProblem(input.host, input.cwd);
    if (dirProblem) throw new Error(dirProblem);
    const { task, carded } = await this.commitAdd(built.task, { caller, external: asked.external === true }, iterate);
    return { ...this.viewOf(task, this.clock.now(), { detail: true, here: caller }), carded };
  }

  /**
   * The web UI's add: a person on the task panel rather than an agent in a conversation. Every rule
   * is `add`'s — the same `buildTask`, the same model check, the same card in the conversation the
   * task posts to — except the two things a conversation would have supplied:
   *
   * - Defaults. There is no registering conversation, so there is no "this agent" or "this
   *   directory" to fall back on: the agent is the routing default unless one is chosen (the form
   *   always chooses), and nothing else is inferred. A bash task runs on the gateway's machine
   *   unless the form names another.
   * - Directories, read as `editFromPanel` reads them (panelDirProblem): an absolute path on the
   *   machine the task runs on, checked there.
   *
   * `createdBy` names the conversation the task posts to, or the target itself when that is not one:
   * a task made on the page was made FOR that conversation, and it is the one `schedule list` there
   * should mark as its own.
   *
   * `iterate`: the iteration its results go to as well. On the page any person can set it; via CLI
   * (`schedule add|edit --iterate`), eligible own agents may set it only when `delegation.confirm: false`
   * (security invariant 6).
   */
  async addFromPanel(input: NewTaskInput, target: Destination, iterate?: string | null): Promise<ScheduleTask> {
    this.assertOpenIteration(iterate);
    const platform = this.runningPlatform(target.platform);
    const conv = this.registry.conversationAt(target.platform, target.address);
    const from = {
      key: conv?.key ?? formatTarget(target.platform, target.address),
      platform: target.platform,
      agent: this.config.routing.default,
    };
    const notifyTargets = this.resolveNotifyTargets(input.notifyChannels, target.platform);
    const built = buildTask(input, this.newContext(from, target, platform, 'person', notifyTargets));
    if (!built.ok) throw new Error(built.error);
    const hostProblem = this.hostProblem(input.host, built.task);
    if (hostProblem) throw new Error(hostProblem);
    const dirProblem = await this.panelDirProblem(undefined, built.task, input.cwd);
    if (dirProblem) throw new Error(dirProblem);
    return (await this.commitAdd(built.task, PERSON, iterate)).task;
  }

  /** What `buildTask` needs for a new task: the registering side, the target, and what it can do. */
  private newContext(
    from: NewTaskContext['from'],
    target: AskedTarget,
    platform: PlatformAdapter,
    asker: Asker,
    notifyTargets?: Destination[]
  ): NewTaskContext {
    const targetConversation = this.registry.conversationAt(target.platform, target.address);
    return {
      now: this.clock.now(),
      id: this.newId(),
      defaultTz: this.defaultTz,
      agents: this.config.agents.map((a) => a.id),
      from,
      target,
      ...(notifyTargets ? { notifyTargets } : {}),
      canOpenTopic: canOpenTopic(platform),
      ...(targetConversation ? { targetConversation } : {}),
      longGap: this.longGap(asker, target.typed, from.key),
    };
  }

  /** Read from the config each time, so `/setting` and a reload hold for the next task. */
  private longGap(asker: Asker, channel?: string, caller?: string): NonNullable<NewTaskContext['longGap']> {
    const given = channel !== undefined && caller !== undefined ? { channel, caller } : undefined;
    return { limitMs: this.config.schedule.keepContextMs, asker, ...optional('given', given) };
  }

  private resolveNotifyTargets(rawChannels: readonly string[] | undefined, defaultPlatform: string): Destination[] | undefined {
    if (rawChannels === undefined) return undefined;
    const instances = new Set(this.platforms.keys());
    const out: Destination[] = [];
    for (const raw of rawChannels) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const parsed = parseTarget(trimmed, instances);
      const platform = parsed.platform ?? defaultPlatform;
      this.runningPlatform(platform);
      out.push({ platform, address: parsed.address });
    }
    return out;
  }

  /**
   * A platform a task is about to be pointed at. A configured platform that failed to start is a
   * different failure from one that cannot open a topic, and saying "cannot open a topic" would send
   * the agent looking for a `--session` workaround for what is really an outage.
   */
  private runningPlatform(id: string): PlatformAdapter {
    const platform = this.platforms.get(id);
    if (!platform) throw new Error(`platform instance "${id}" is not running`);
    return platform;
  }

  /**
   * Refuse any scheduled task whose target is a coordination topic an external caller opened. That
   * topic belongs to the caller and runs no turn, so nothing an agent schedules — an agent run or a
   * bash result — may be written into it (AGENTS.md security invariant 11).
   */
  private assertNotCoordinationTopic(task: ScheduleTask): void {
    if (this.coordinationTopic(task.target.platform, targetAddress(task))) {
      throw new Error(
        `"${targetId(task.target)}" is a coordination topic an external caller opened; a scheduled task cannot run or post there`
      );
    }
    for (const extra of task.notifyChannels ?? []) {
      const addr = extra.thread ? { channel: extra.channel, thread: extra.thread } : { channel: extra.channel };
      if (this.coordinationTopic(extra.platform, addr)) {
        throw new Error(
          `"${targetId(extra)}" is a coordination topic an external caller opened; a scheduled task cannot run or post there`
        );
      }
    }
  }

  /**
   * Refuse a task that would run or post in an iteration's topic: its agents take work from it alone,
   * and words timed into the checker's would defeat the check (AGENTS.md security invariant 6). But what
   * the agent there arranges for itself, a command it waits for above all. `by` is whoever asks now; a
   * run that falls due has only the task to go by.
   */
  private assertNotIteration(task: ScheduleTask, by?: ChangedBy): void {
    const places = [{ platform: task.target.platform, address: targetAddress(task) }];
    for (const n of task.notifyChannels ?? []) places.push({ platform: n.platform, address: n.thread ? { channel: n.channel, thread: n.thread } : { channel: n.channel } });
    for (const { platform, address } of places) {
      const its = this.iterationAt(platform, address);
      if (!its || (task.createdBy.conversation === its.key && (!by || (by.caller === its.key && !by.external)))) continue;
      throw new Error(`"${formatTarget(platform, address)}" belongs to an iteration, whose agents get their work from it alone; no scheduled task of anybody else's can run or post there`);
    }
  }

  /**
   * Refuse a command on the gateway's own machine to anyone but a person, an agent that runs there,
   * or (when `delegation.confirm: false`) an own agent on a remote host (AGENTS.md security invariant 5).
   * Non-hosted external callers and removed agents are always refused. Judged by the machine the finished
   * task names, so an explicit `--host gateway` and every default that ends there are one case.
   * `before` is the task an edit starts from: a change that leaves what runs, and where, alone passes.
   */
  private assertMayRunOnGateway(after: ScheduleTask, by: ChangedBy, before?: ScheduleTask): void {
    if (after.run.kind !== 'bash' || after.run.host !== undefined || by.caller === undefined) return;
    const agent = findAgent(this.config, this.registry.boundAgentOf(by.caller) ?? this.config.routing.default);
    // An agent the config no longer has is refused too: nothing says it ran here. When delegation.confirm is false
    // (2026-12-27), an own agent on a host may register/edit a gateway command; unhosted external callers are still refused.
    if (!by.external && agent !== undefined && (agent.host === undefined || !needsConfirm(this.config.delegation.confirm, true))) return;
    if (before && sameWork(before, after)) return;
    throw new Error(gatewayBashRefusal(agent?.host, Object.keys(this.config.hosts ?? {}), before));
  }

  /** The page offers only those that are not over; one may have ended since it was read. */
  private assertOpenIteration(id: string | null | undefined, now?: string): void {
    if (!id || id === now) return;
    const it = this.iterates()?.get(id);
    if (!it || it.status === 'ended') throw new Error(tWorkflows(localeOf(this.config), 'schedule.iterate.noSuch', { id }));
  }

  /** The iteration role of `caller`, or of its nearest ancestor topic (sub-agents of workers/reviewers/pickers). */
  private iterationRoleOf(caller: ConversationId): ReturnType<IterateService['roleOf']> {
    const iterates = this.iterates();
    if (!iterates?.roleOf) return undefined;
    const direct = iterates.roleOf(caller);
    if (direct) return direct;
    const lane = this.registry.laneFor(caller);
    const topics = lane ? this.platforms.get(lane.platformId)?.topics : undefined;
    if (!lane || !topics) return undefined;
    for (let at = topics.parentOf(lane.address), n = 0; at !== undefined && n < 64; at = topics.parentOf(at), n++) {
      const key = this.registry.conversationAt(lane.platformId, at)?.key;
      const role = key === undefined ? undefined : iterates.roleOf(key);
      if (role) return role;
    }
    return undefined;
  }

  /**
   * Whether `by` may connect/disconnect a task's iteration or change what a connected task runs (security invariant 6,
   * 2026-12-27): always allowed for a person on the web UI; for an agent only when delegation.confirm is false and the
   * caller is not an unhosted external caller, a private agent, or an iteration picker/worker/reviewer (or its sub-agent).
   */
  private canTouchIteration(by: ChangedBy): boolean {
    if (by.caller === undefined) return true;
    if (by.external || needsConfirm(this.config.delegation.confirm, true)) return false;
    const agent = findAgent(this.config, this.registry.boundAgentOf(by.caller) ?? this.config.routing.default);
    if (agent?.private) return false;
    const role = this.iterationRoleOf(by.caller);
    return role === undefined || role.role === 'main';
  }

  /** Refuse `--iterate` unless the caller is allowed to connect/disconnect a task's iteration. */
  private assertMaySetIterate(iterate: string | null | undefined, by: ChangedBy): void {
    if (iterate === undefined || this.canTouchIteration(by)) return;
    throw new Error(
      "only the person, on the web UI's Scheduled page, can connect or disconnect a scheduled task from an iteration (or an authorized agent when delegation.confirm is false). Nothing was changed."
    );
  }

  /**
   * Once a task is connected to an iteration, changing what it runs requires a person on the page or
   * an eligible own agent under `delegation.confirm: false` (`canTouchIteration`, security invariant 6).
   * When it runs, its name, its limits and who hears of it are not gated.
   */
  private assertMayChangeWork(after: ScheduleTask, by: ChangedBy, before: ScheduleTask): void {
    if (by.caller === undefined || before.iterate === undefined || sameWork(before, after)) return;
    if (this.canTouchIteration(by)) return;
    throw new Error(
      `#${before.id} sends its results to the iteration ${this.iterationName(before.iterate)}, so what it runs (its command or prompt, agent, model, session, directory and machine) is only changed by the person, ` +
        `on the web UI's Scheduled page. Nothing was changed; its time, name, notifications, priority and tags can still be changed from here, and it can be paused or deleted.`
    );
  }

  /** Post an audit note in the affected iteration main topic(s) when an agent connects, disconnects, or changes connected work. */
  private noteIterationChange(before: ScheduleTask | undefined, after: ScheduleTask, by: ChangedBy): void {
    if (by.caller === undefined) return;
    const iterates = this.iterates();
    if (!iterates?.topics) return;
    const locale = localeOf(this.config);
    const lane = this.registry.laneFor(by.caller);
    const agent = this.registry.boundAgentOf(by.caller) ?? this.config.routing.default;
    const who = `${agent} (${lane ? formatTarget(lane.platformId, lane.address) : by.caller})`;
    const task = `#${after.id} ${after.name}`;
    const postTo = (id: string, text: string): void => {
      const it = iterates.get(id);
      if (it) iterates.topics!.post(it, text);
    };
    if (before?.iterate !== undefined && before.iterate !== after.iterate) {
      postTo(before.iterate, tWorkflows(locale, 'schedule.iterate.note.disconnected', { who, task }));
    }
    if (after.iterate !== undefined && after.iterate !== before?.iterate) {
      postTo(after.iterate, tWorkflows(locale, 'schedule.iterate.note.connected', { who, task, work: workSummary(after) }));
    } else if (before !== undefined && after.iterate !== undefined && !sameWork(before, after)) {
      postTo(after.iterate, tWorkflows(locale, 'schedule.iterate.note.updated', { who, task, was: workSummary(before), now: workSummary(after) }));
    }
  }

  /** The model check, then the write and the card — the end of both adds. */
  private async commitAdd(given: ScheduleTask, by: ChangedBy, iterate?: string | null): Promise<Committed> {
    this.assertNotCoordinationTopic(given);
    this.assertNotIteration(given, by);
    this.assertMayRunOnGateway(given, by);
    this.assertMaySetIterate(iterate, by);
    this.assertOpenIteration(iterate);
    const task = await this.withListedModel(given, by.caller);
    this.assertOpenIteration(iterate);
    const saved: ScheduleTask = iterate ? { ...task, iterate } : task;
    this.scheduler.add(saved);
    this.noteIterationChange(undefined, saved, by);
    return { task: saved, carded: this.card(by.caller, saved, 'registered') };
  }

  /**
   * The task with its model as the agent lists it. The list is the agent's own (`/model` shows the
   * same one), so a typo is refused HERE, while the registering agent can still retry in this turn,
   * and a display name typed for it is stored as the id it names.
   */
  private async withListedModel(task: ScheduleTask, caller: ConversationId | undefined): Promise<ScheduleTask> {
    const target = taskModelTarget(task);
    if (!target) return task;
    const resolved = await this.registry.scheduledModel(target.agent, target.model, caller);
    if (!resolved.ok) throw new Error(resolved.error);
    return withTaskModel(task, resolved.value);
  }

  /**
   * `schedule edit`. Every rule is `buildTask`'s (core/schedule.ts editTask merges the task with
   * what was given and runs it through the same builder), so a change `schedule add` would refuse
   * is refused here in the same words, and nothing is written until it passes — including the
   * model list, which is read only after the shape is valid. `target` is the `--channel` the edit
   * gave, when it moves the task; without one the task keeps posting where it did. `external` as add's.
   */
  async edit(
    id: string,
    given: EditTaskInput,
    caller: ConversationId,
    target?: AskedTarget,
    external = false,
    iterate?: string | null
  ): Promise<ScheduleTaskView> {
    const input = this.withMachine(given);
    const task = this.editableTask(id);
    const built = editTask(task, input, this.editContext(task, target, external ? 'external' : 'agent', input.notifyChannels, caller));
    if (!built.ok) throw new Error(built.error);
    const hostProblem = this.hostProblem(input.host, built.task);
    if (hostProblem) throw new Error(hostProblem);
    const cwd = input.cwd ?? undefined;
    const cwdProblem = this.cwdHostProblem(built.task, caller, { verb: 'edit', before: task }, cwd, input.host);
    if (cwdProblem) throw new Error(cwdProblem);
    const dirProblem = await this.dirOnHostProblem(input.host, cwd);
    if (dirProblem) throw new Error(dirProblem);
    const { task: saved, carded } = await this.commitEdit(task, built.task, input, { caller, external }, iterate);
    return { ...this.viewOf(saved, this.clock.now(), { detail: true, here: caller }), carded };
  }

  /**
   * The web UI's edit: a person on the task's page rather than an agent in a conversation. Every
   * rule is `edit`'s — the same `editTask`, the same model check, the same race guard, the same
   * card in the conversation the task posts to — except where a directory belongs.
   *
   * A browser is on none of the gateway's machines, so there is no "this machine" for a path to be
   * read on, and `--host` as a declaration would be a question the page could only answer one way.
   * A directory typed there is a path on the machine the task runs on after the edit — the one
   * reading under which it can work — and `panelDirProblem` checks it is there before anything is
   * stored. `host` is still taken, as what it is for a bash task: the machine it runs on. No card
   * goes to a conversation of the editor's: the page is the acknowledgement, as it is for `op`.
   * `iterate` as addFromPanel's: absent it stays, `null` takes it away.
   */
  async editFromPanel(id: string, input: EditTaskInput, target?: Destination, iterate?: string | null): Promise<ScheduleTask> {
    const task = this.editableTask(id);
    this.assertOpenIteration(iterate, task.iterate);
    const built = editTask(task, input, this.editContext(task, target, 'person', input.notifyChannels));
    if (!built.ok) throw new Error(built.error);
    const hostProblem = this.hostProblem(input.host, built.task);
    if (hostProblem) throw new Error(hostProblem);
    const dirProblem = await this.panelDirProblem(task, built.task, input.cwd);
    if (dirProblem) throw new Error(dirProblem);
    return (await this.commitEdit(task, built.task, input, PERSON, iterate)).task;
  }

  /**
   * `--host gateway` as the input's `null`: the gateway's own machine has no `hosts:` id, and an
   * agent reads it as "gateway" in `task-agents`. A host actually configured under that name keeps
   * it, so this never changes what a working config means.
   */
  private withMachine<T extends { host?: string | null }>(input: T): T {
    if (input.host !== GATEWAY_MACHINE || this.config.hosts?.[GATEWAY_MACHINE] !== undefined) return input;
    return { ...input, host: null };
  }

  /** `Scheduler.missing`, pointing an agent that has the wrong id at the list. */
  private noTask(id: string): string {
    return `${this.scheduler.missing(id)}${this.archive.has(id) ? '' : '; `fleetherd schedule list` shows them all'}`;
  }

  /** The task an edit starts from, or the reason it cannot start. */
  private editableTask(id: string): ScheduleTask {
    const task = this.scheduler.get(id);
    if (!task) throw new Error(this.noTask(id));
    return task;
  }

  /**
   * The last check, then the write: the model against the agent's own list, the race guard, and the
   * card.
   *
   * The model is asked about only when this edit names a model or an agent. It was checked when it
   * was set, and asking means starting a session of that agent — a cold process, an ssh round trip
   * for a remote one — which a rename or a new prompt has no reason to pay for. A model the agent
   * has since dropped is still caught: the run that uses it fails with the reason (applyScheduledModel).
   */
  private async commitEdit(
    task: ScheduleTask,
    given: ScheduleTask,
    input: Pick<EditTaskInput, 'model' | 'agent'>,
    by: ChangedBy,
    iterate?: string | null
  ): Promise<Committed> {
    this.assertNotCoordinationTopic(given);
    this.assertNotIteration(given, by);
    this.assertMaySetIterate(iterate, by);
    this.assertOpenIteration(iterate, task.iterate);
    const named = input.model !== undefined || input.agent !== undefined;
    const next = named ? await this.withListedModel(given, by.caller) : given;
    const current = this.scheduler.get(task.id);
    if (current === undefined) {
      throw new Error(`#${task.id} was removed while this edit was being checked; nothing was changed`);
    }
    const rebased = rebaseEdit(task, next, current);
    if (!rebased.ok) throw new Error(rebased.error);
    // Against the task as it is now: a person may have moved it off the gateway while the model was asked.
    this.assertMayRunOnGateway(rebased.task, by, current);
    this.assertMayChangeWork(rebased.task, by, current);
    this.assertOpenIteration(iterate, current.iterate);
    const { iterate: now, ...rest } = rebased.task;
    const to = iterate === undefined ? now : (iterate ?? undefined);
    const saved: ScheduleTask = { ...rest, ...optional('iterate', to) };
    if (!this.scheduler.update(saved)) {
      throw new Error(`#${task.id} was removed while this edit was being checked; nothing was changed`);
    }
    this.noteIterationChange(current, saved, by);
    return { task: saved, carded: this.card(by.caller, saved, 'updated', task.target, task) };
  }

  /**
   * What `editTask` needs to validate the change: the task's own values as every default, the
   * target it will post to, and the conversation a fixed-session run would happen in there.
   *
   * `from` is the task's, not the caller's — no cwd, and the agent and machine the task runs with
   * now — so an edit keeps what it does not name: a bash task stays on its machine, and a prompt
   * task turned into a bash one runs where its agent did.
   */
  private editContext(
    task: ScheduleTask,
    moveTo: AskedTarget | undefined,
    asker: Asker,
    notifyChannels?: readonly string[],
    caller?: ConversationId
  ): NewTaskContext {
    const own = { platform: task.target.platform, address: targetAddress(task) };
    const target = moveTo ?? own;
    const moved = moveTo !== undefined && !(moveTo.platform === own.platform && sameAddress(moveTo.address, own.address));
    // A target the edit names has to be up, as add's does. The task's own may be down: a platform
    // that is not running must not make its tasks uneditable, and the check add makes was passed.
    const platform = moved ? this.runningPlatform(target.platform) : this.platforms.get(target.platform);
    const host = this.hostOfTask(task);
    const notifyTargets =
      notifyChannels !== undefined
        ? this.resolveNotifyTargets(notifyChannels, target.platform)
        : task.notifyChannels?.map((t) => ({
            platform: t.platform,
            address: t.thread ? { channel: t.channel, thread: t.thread } : { channel: t.channel },
          }));
    return {
      now: this.clock.now(),
      id: task.id,
      // The task's own zone is the default an edit means by "8 o'clock", not the gateway's.
      defaultTz: task.when.tz,
      agents: this.config.agents.map((a) => a.id),
      from: {
        key: task.createdBy.conversation,
        platform: task.createdBy.platform,
        agent: task.run.kind === 'agent' ? task.run.agent : (task.run.wake?.agent ?? this.config.routing.default),
        ...(host !== undefined ? { host } : {}),
      },
      target,
      ...(notifyTargets ? { notifyTargets } : {}),
      canOpenTopic: platform !== undefined ? canOpenTopic(platform) : true,
      ...optional('targetConversation', this.fixedConversation(task, moved, target)),
      longGap: this.longGap(asker, moveTo?.typed, caller),
    };
  }

  /**
   * The conversation a fixed-session run would happen in after the edit. A fixed task that stays
   * where it is keeps the conversation it was registered with — the one its window is counted in —
   * with the agent bound there now; anything else is asked of the target, as add asks.
   */
  private fixedConversation(task: ScheduleTask, moved: boolean, target: Destination): NewTaskContext['targetConversation'] {
    const boundToConv =
      task.conversation !== undefined &&
      ((task.run.kind === 'agent' && task.run.session === 'fixed') ||
        (task.run.kind === 'bash' && task.run.wake !== undefined && (task.run.session ?? 'fixed') === 'fixed'));
    if (!moved && boundToConv && task.conversation !== undefined) {
      const bound = this.registry.boundAgentOf(task.conversation);
      return { key: task.conversation, ...(bound !== undefined ? { agent: bound } : {}) };
    }
    return this.registry.conversationAt(target.platform, target.address);
  }

  /**
   * A task's directory is a path on one machine, and the task has to run on that machine: anywhere
   * else the same path names a different place, or nothing. A task whose directory belongs to one
   * machine and whose runs happen on another is refused, not stored. Where the directory belongs:
   *
   * - a `--cwd` with `--host <id>`, to that machine — the caller's own declaration, the explicit
   *   way to register a task for an agent on another machine (see dirOnHostProblem for the check
   *   that the directory is really there);
   * - a `--cwd` without one, to the machine the command was typed on — the CLI resolved a relative
   *   path there, and an absolute one is still that machine's;
   * - the one `add` takes by default, to the registering conversation's machine, whose directory it
   *   is — so `add --agent <an agent on another host>` would hand that agent a path from here;
   * - the one an edit keeps, to the machine the task ran on before the edit — `--agent` moving the
   *   task to another host leaves its directory behind.
   *
   * Every refusal says how the path was read and names both ways out: `--host` when the path is the
   * other machine's, and a conversation on that machine otherwise. Before `--host` existed the
   * message said "a path on this machine" to an agent that had meant the other one, and the only
   * way through was to send a sub-agent there (2026-11-07 → 2026-11-13).
   */
  private cwdHostProblem(
    task: ScheduleTask,
    caller: ConversationId,
    how: { verb: 'add' } | { verb: 'edit'; before: ScheduleTask },
    given: string | undefined,
    givenHost: string | null | undefined
  ): string | undefined {
    const dir = task.run.cwd;
    if (dir === undefined) return undefined;
    const callerHost = this.hostOfCaller(caller);
    const taskHost = this.hostOfTask(task);
    // A --host vouches for a --cwd given in this same command, and nothing else: a directory the
    // task already had came from the machine it ran on, whatever the caller says about a path it
    // did not give. (`null` is --host gateway: the gateway's machine, which has no id.)
    const dirHost =
      givenHost !== undefined && given !== undefined
        ? (givenHost ?? undefined)
        : given !== undefined || how.verb === 'add'
          ? callerHost
          : this.hostOfTask(how.before);
    if (dirHost === taskHost) return undefined;
    // Named from the reader's side: the agent reading this may itself be on a host, where "this
    // machine" for the gateway's would point at the wrong one.
    const name = (host: string | undefined): string => (host === callerHost ? 'this machine' : (host ?? "the gateway's machine"));
    const runs = `this task runs on ${name(taskHost)}`;
    const flag = `--host ${taskHost ?? GATEWAY_MACHINE}`;
    if (given !== undefined) {
      return (
        `--cwd ${given} is read as a path on ${name(dirHost)}, the machine this command ran on, but ${runs}; ` +
        `if it is a path on ${name(taskHost)}, pass ${flag}, or run the ${how.verb} from a conversation there`
      );
    }
    if (how.verb === 'add') {
      return (
        `${runs}, but would start in ${dir}, this conversation's directory on ${name(dirHost)}; ` +
        `pass ${flag} with no --cwd to start in ${name(taskHost)}'s own default directory, or run the add from a conversation there`
      );
    }
    return (
      `${runs} after this edit, but keeps its directory ${dir}, a path on ${name(dirHost)}; ` +
      (callerHost === taskHost
        ? 'give the edit a --cwd on this machine as well'
        : `give it a --cwd on ${name(taskHost)} with ${flag}, or run the edit from a conversation there`)
    );
  }

  /**
   * `--host` says which machine a task's `--cwd` is on — and, for a bash task, which machine runs
   * it. It has to be a configured host (or `gateway`), and the machine the task actually runs on —
   * an agent's host, or the gateway for a local agent — or the declaration would move the
   * directory's meaning without moving the task. A bash task always passes the second check: its
   * machine is the one named.
   */
  private hostProblem(host: string | null | undefined, task: ScheduleTask): string | undefined {
    if (host === undefined) return undefined;
    const known = Object.keys(this.config.hosts ?? {});
    if (host !== null && !known.includes(host)) {
      return `unknown host "${host}"; configured: ${[...known, `${GATEWAY_MACHINE} (the gateway's own machine)`].join(', ')}`;
    }
    const runs = this.hostOfTask(task);
    if (runs === (host ?? undefined)) return undefined;
    return `--host ${host ?? GATEWAY_MACHINE} names the machine a --cwd is on, but this task runs on ${runs ?? "the gateway's machine"}; --host has to be the machine the task runs on`;
  }

  /**
   * The `--host` a caller gives is a claim about a path it cannot see from here, so the one thing
   * worth doing with it is checking: `test -d` on that machine, through the same link the run will
   * use. A path that is not there is refused while the agent can still retype it, rather than
   * discovered at the next run ("working directory … does not exist"). `null` is the gateway's own
   * machine, checked here.
   */
  private async dirOnHostProblem(host: string | null | undefined, dir: string | undefined, label = `--cwd ${dir}`): Promise<string | undefined> {
    if (host === undefined || dir === undefined) return undefined;
    if (host === null) return localDirProblem(dir, label);
    const remote = remoteHosts.get(host);
    if (!remote) return `host "${host}" is not connected right now, so ${label} could not be checked; nothing was stored — try again once it is back`;
    try {
      const r = await remote.run({ argv: ['test', '-d', dir], timeoutMs: DIR_CHECK_TIMEOUT_MS });
      if (r.code === 0) return undefined;
      return `${label} is not a directory on ${host}; nothing was stored`;
    } catch (e) {
      return `could not check ${label} on ${host} (${e instanceof Error ? e.message : String(e)}); nothing was stored`;
    }
  }

  /**
   * `cwdHostProblem` and `dirOnHostProblem` for the web UI's page (see `editFromPanel`). A directory
   * typed there must be absolute — there is no shell directory to resolve it against, and `~` would
   * be expanded nowhere — and is checked on the machine the task runs on. A directory the edit keeps
   * belongs to the machine the task ran on before, and an edit that moves the task to another (an
   * agent on another host, or a bash task sent to another machine) is refused rather than stored
   * with a path that means nothing there. `before` is absent for an add, which keeps nothing.
   */
  private async panelDirProblem(
    before: ScheduleTask | undefined,
    after: ScheduleTask,
    given: string | null | undefined
  ): Promise<string | undefined> {
    const dir = after.run.cwd;
    if (dir === undefined) return undefined;
    const host = this.hostOfTask(after);
    const where = host ?? "the gateway's machine";
    if ((given === undefined || given === null) && before !== undefined) {
      const was = this.hostOfTask(before);
      if (was === host) return undefined;
      return (
        `this task runs on ${where} after this edit, but keeps its directory ${dir}, a path on ${was ?? "the gateway's machine"}; ` +
        `give it a directory on ${where} as well, or empty the directory to start in the default one`
      );
    }
    if (!path.isAbsolute(dir)) return `the directory has to be an absolute path on ${where}; "${dir}" is not`;
    return this.dirOnHostProblem(host ?? null, dir, `the directory ${dir}`);
  }

  /** The host the caller's agent runs on, which is where its `fleetherd` command ran. Undefined = here. */
  private hostOfCaller(caller: ConversationId): string | undefined {
    return findAgent(this.config, this.registry.boundAgentOf(caller) ?? this.config.routing.default)?.host;
  }

  /** The host a task's runs happen on: a bash task's own host, else its agent's. Undefined = here. */
  private hostOfTask(task: ScheduleTask): string | undefined {
    if (task.run.kind === 'bash') return task.run.host;
    return findAgent(this.config, task.run.agent)?.host;
  }

  /** `schedule list`, `show <id>` and `list --archived <newest>`. */
  list(caller: ConversationId | undefined, id?: string, newest?: number): ScheduleListResult {
    const now = this.clock.now();
    if (id !== undefined) {
      const task = this.get(id);
      if (!task) throw new Error(this.noTask(id));
      const view = this.viewOf(task, now, { detail: true, here: caller });
      return { tasks: [this.scheduler.get(id) ? view : { ...view, archived: true }] };
    }
    const tasks = newest === undefined ? this.scheduler.list() : this.archive.page(0, newest);
    return { tasks: tasks.map((t) => this.viewOf(t, now, { here: caller })), archived: this.archive.count };
  }

  /**
   * Read one recorded bash run's log file off disk. Enforces three invariants:
   * (1) stamp matches LOG_STAMP_RE, (2) stamp is recorded in the task's own run history,
   * and (3) the resolved path stays inside `<runsDir>/<task.id>/` with no symlink escape.
   */
  readRunLogFile(
    id: string,
    stamp: string
  ):
    | { ok: true; content: Buffer; bytes: number }
    | { ok: false; reason: 'invalid' | 'not-found' | 'rotated' | 'error'; error: string } {
    if (!LOG_STAMP_RE.test(stamp)) {
      return { ok: false, reason: 'invalid', error: 'invalid log stamp' };
    }
    const task = this.get(id);
    if (!task) {
      return { ok: false, reason: 'not-found', error: `no scheduled task #${id}` };
    }
    if (!task.history?.some((r) => r.log === stamp)) {
      return { ok: false, reason: 'not-found', error: `log "${stamp}" is not recorded in #${id}'s run history` };
    }
    const taskDir = path.resolve(this.runsDir, task.id);
    const filePath = path.resolve(taskDir, `${stamp}.log`);
    if (!filePath.startsWith(taskDir + path.sep)) {
      return { ok: false, reason: 'invalid', error: 'invalid log path' };
    }
    try {
      const stat = fs.lstatSync(filePath);
      if (!stat.isFile()) {
        return { ok: false, reason: 'invalid', error: 'log path is not a regular file' };
      }
      const realDir = fs.realpathSync(taskDir);
      const realFile = fs.realpathSync(filePath);
      if (!realFile.startsWith(realDir + path.sep)) {
        return { ok: false, reason: 'invalid', error: 'log path escapes runs directory' };
      }
      const content = fs.readFileSync(realFile);
      return { ok: true, content, bytes: content.length };
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        return { ok: false, reason: 'rotated', error: 'log file is no longer on disk (rotated out after 20 runs)' };
      }
      return { ok: false, reason: 'error', error: e instanceof Error ? e.message : String(e) };
    }
  }

  /** `schedule log <id> [--run <n>]`: full bash run log (n=1 latest), capped for CLI output. */
  readLog(id: string, runIndex = 1): ScheduleLogResult {
    const task = this.get(id);
    if (!task) throw new Error(this.noTask(id));
    const history: readonly ScheduleRunRecord[] = task.history ?? (task.lastRun ? [task.lastRun] : []);
    const now = this.clock.now();
    const since = this.scheduler.runningSince(task.id);
    const running = since !== undefined ? runningText(task, since, now) : undefined;
    if (history.length === 0) {
      if (since === undefined || running === undefined) throw new Error(`#${id} ("${task.name}") has no recorded runs yet`);
      return {
        id: task.id,
        name: task.name,
        run: 0,
        total: 0,
        at: formatInZone(since, task.when.tz),
        status: 'running',
        took: formatDuration(now - since),
        running,
        note: `#${id}'s first run is going now; its log is kept when it ends`,
      };
    }
    if (runIndex < 1 || runIndex > history.length) {
      throw new Error(`#${id} has ${history.length} recorded run(s); --run must be between 1 and ${history.length}`);
    }
    const rec = history[runIndex - 1]!;
    const base: ScheduleLogResult = {
      id: task.id,
      name: task.name,
      run: runIndex,
      total: history.length,
      at: formatInZone(rec.at, task.when.tz),
      status: rec.status,
      took: rec.durationMs !== undefined ? formatDuration(rec.durationMs) : '',
      ...optional('exitCode', rec.exitCode),
      ...optional('error', rec.error),
      ...optional('conversation', rec.conversation),
      ...optional('running', running),
    };
    if (rec.status === 'missed' || rec.status === 'skipped') {
      return { ...base, note: `run #${runIndex} was ${rec.status} (${rec.error ?? 'did not execute'}), so no log was written` };
    }
    if (!rec.log) {
      return this.readLogWithoutFile(task, rec, base, runIndex);
    }
    const file = this.readRunLogFile(task.id, rec.log);
    if (!file.ok) {
      return this.readLogFileError(base, rec, file);
    }
    return formatCliLogBody(base, rec.log, file.content, file.bytes);
  }

  private readLogWithoutFile(
    task: ScheduleTask,
    rec: ScheduleRunRecord,
    base: ScheduleLogResult,
    runIndex: number
  ): ScheduleLogResult {
    if (task.run.kind === 'agent') {
      const where = rec.conversation ? `the whole run is conversation ${rec.conversation} (fleetherd sessions read ${rec.conversation})` : 'check its conversation transcript';
      if (rec.tail) return { ...base, content: rec.tail, note: `#${task.id} is a prompt task, which keeps no log file: below is the end of this run's reply; ${where}` };
      return { ...base, note: `#${task.id} is an agent task (no bash log file); ${where}` };
    }
    if (rec.tail) {
      return { ...base, content: rec.tail, note: 'no full log file was recorded for this run; showing saved output tail' };
    }
    return { ...base, note: `no log file was recorded for run #${runIndex}${rec.error ? ` (${rec.error})` : ''}` };
  }

  private readLogFileError(
    base: ScheduleLogResult,
    rec: ScheduleRunRecord,
    file: { reason: 'invalid' | 'not-found' | 'rotated' | 'error'; error: string }
  ): ScheduleLogResult {
    if (file.reason === 'rotated') {
      return {
        ...base,
        log: rec.log,
        ...optional('content', rec.tail),
        note: rec.tail ? `${file.error}; showing saved output tail` : file.error,
      };
    }
    return { ...base, log: rec.log, note: file.error };
  }

  /**
   * remove / pause / resume / run. Throws when nothing changed, with the reason. `announce` posts the
   * task's card — on for the agent's commands (the user should read what changed in the daemon's
   * words), off for the `/setting` menu, whose own message already says. A call from outside may name
   * no `caller`: the card then goes to the task's target alone.
   */
  op(
    id: string,
    op: 'remove' | 'pause' | 'resume' | 'run',
    caller: ConversationId | undefined,
    announce = true
  ): ScheduleTaskView {
    const now = this.clock.now();
    const said = (task: ScheduleTask, verb: TaskCardVerb): ScheduleTaskView => ({
      ...this.viewOf(task, now, { here: caller }),
      ...(announce ? { carded: this.card(caller, task, verb) } : {}),
    });
    if (op === 'remove') {
      const archived = this.scheduler.get(id) ? undefined : this.archive.get(id);
      if (archived) this.archive.remove(id);
      const removed = archived ?? this.scheduler.remove(id);
      if (!removed) throw new Error(this.scheduler.missing(id));
      return said(removed, 'removed');
    }
    if (op === 'run') {
      const task = this.scheduler.get(id);
      if (task) this.assertNotCoordinationTopic(task);
      if (task) this.assertNotIteration(task);
      const started = this.scheduler.runNow(id);
      if (typeof started === 'string') throw new Error(started);
      return this.viewOf(started.task, now, { here: caller });
    }
    if (op === 'resume') {
      const task = this.scheduler.get(id);
      if (task && isMissedPausedOneShot(task, now)) {
        throw new Error(tWorkflows(localeOf(this.config), 'schedule.service.resumePastOnce', { id }));
      }
    }
    const result = this.scheduler.setPaused(id, op === 'pause');
    if (typeof result === 'string') throw new Error(result);
    return said(result, op === 'pause' ? 'paused' : 'resumed');
  }

  /**
   * `schedule run <id> [--wait]`. Starts it — the card and the run itself are the same as `/setting`'s
   * run now — and, with a wait, answers once the run has ended: the status, exit code and duration,
   * and for an agent run the conversation the output went to.
   *
   * Before `--wait`, an agent that wanted the result wrote `until …; do sleep 5; done` loops and
   * `fetch-messages` (observed twice, 2026-11-13) — polling a thing the gateway already knows the
   * end of. A wait that runs out answers with a note and leaves the run going: the result still
   * arrives in the conversation, and the record is in the task's history either way.
   */
  async runTask(id: string, caller: ConversationId | undefined, waitMs: number | undefined, external = false): Promise<ScheduleOpResult> {
    const before = this.scheduler.get(id);
    if (before) this.assertNotCoordinationTopic(before);
    if (before) this.assertNotIteration(before, { caller, external });
    const started = this.scheduler.runNow(id);
    if (typeof started === 'string') throw new Error(started);
    if (waitMs === undefined) return { task: this.viewOf(started.task, this.clock.now(), { here: caller }) };
    const record = await settledWithin(started.done, waitMs);
    const task = this.scheduler.get(id) ?? started.task;
    if (record === 'timeout') {
      return {
        task: this.viewOf(task, this.clock.now(), { here: caller }),
        note: `still running after ${formatDuration(waitMs)}; its output is posted to ${targetId(task.target)} when it ends, and the task's history keeps the result`,
      };
    }
    return {
      task: this.viewOf(task, this.clock.now(), { here: caller }),
      ...(record !== undefined ? { run: runView(record, task.when.tz) } : {}),
      ...(task.run.kind === 'agent' && record?.tail ? { reply: lastLines(record.tail) } : {}),
    };
  }

  /**
   * `schedule fail "<why>"`: the agent of a scheduled run says the run could not do its job. A turn
   * that ends with a reply is otherwise recorded ok, whatever the reply says — a stock-watch task
   * answered "tools unavailable, no trade" eight runs in a row over two days and its history read
   * ok every time (2026-12). The run is found by the conversation the command came from, and only
   * while the turn running there is a scheduled one: a person's turn in the same topic is not it.
   */
  fail(caller: ConversationId, reason: string): ScheduleFailResult {
    const queued = this.inFlight.get(caller);
    const run = queued?.[0];
    if (!run || !this.registry.scheduledTurnRunning(caller)) {
      throw new Error(
        queued?.length
          ? `the turn running here is not a scheduled run — #${queued[0]!.task.id}'s run is waiting behind it; call schedule fail from inside that run's own turn`
          : 'no scheduled run is going on in this conversation — schedule fail reports the run whose turn you are in, from inside it'
      );
    }
    run.reported = reason.trim();
    console.log(`[schedule] #${run.task.id}: its agent reported the run failed: ${run.reported}`);
    return { task: run.task.id, name: run.task.name, recorded: 'failed', reason: run.reported };
  }

  /**
   * Replace a task's tags — the web UI's tag editor. No card is posted (the panel is the
   * acknowledgement, as with its other operations) and the scheduler is not re-armed: a label
   * does not change when the task runs. Expired and finished tasks can still be tagged while the
   * list keeps them, because filtering it is what the tags are for.
   */
  setTags(id: string, tags: readonly string[]): ScheduleTaskView {
    const task = this.scheduler.get(id);
    if (!task) throw new Error(this.scheduler.missing(id));
    const normalized = normalizeTags(tags);
    if (!normalized.ok) throw new Error(normalized.error);
    const { tags: _old, ...rest } = task;
    const next: ScheduleTask = normalized.tags.length ? { ...rest, tags: normalized.tags } : rest;
    this.store.put(next);
    console.log(`[schedule] #${id} tagged ${normalized.tags.join(', ') || '(none)'}`);
    return this.viewOf(next, this.clock.now(), {});
  }

  /** One task by id, archived or not. */
  get(id: string): ScheduleTask | undefined {
    return this.scheduler.get(id) ?? this.archive.get(id);
  }

  now(): number {
    return this.clock.now();
  }

  /** The zone a task given no `--tz` is read in: the gateway's own. */
  defaultZone(): string {
    return this.defaultTz;
  }

  /** Every task, for `/setting schedule`. */
  tasks(): ScheduleTask[] {
    return this.scheduler.list();
  }

  /**
   * Whether a task that can still run posts into the conversation at `ref` — what keeps the web
   * UI from evicting that topic (`WorkbenchHost.useScheduleLookup`).
   *
   * Paused counts: resuming it would otherwise find its topic gone. Expired and done do not; an
   * expired task has already posted its notice and runs no more.
   */
  targets(ref: ConversationRef): boolean {
    return this.scheduler.list().some((t) => {
      if (t.state !== 'active' && t.state !== 'paused') return false;
      if (t.target.platform !== ref.platform) return false;
      if (t.target.channel === ref.channel && t.target.thread === ref.thread) return true;
      if (t.alertTopic?.platform === ref.platform && t.alertTopic.channel === ref.channel && t.alertTopic.thread === ref.thread) return true;
      // A daily task's topic for today is not its target — it is the conversation the day's runs
      // join, and evicting it would lose the day's context (and force a fresh topic next run).
      return (
        t.daySession !== undefined &&
        t.daySession.address.channel === ref.channel &&
        t.daySession.address.thread === ref.thread
      );
    });
  }

  nextRun(task: ScheduleTask): number | undefined {
    return nextRunOf(task, this.clock.now());
  }

  /** A task as the CLI prints it, with the run going now, if one is. */
  private viewOf(task: ScheduleTask, now: number, opts: { detail?: boolean; here?: string }): ScheduleTaskView {
    return taskView(task, now, { ...opts, ...optional('runningSince', this.scheduler.runningSince(task.id)), ...optional('iterate', this.iterateCell(task)) });
  }

  /** `abc123 app`, and that it is over where it is. */
  private iterateCell({ iterate: id }: ScheduleTask): string | undefined {
    if (id === undefined || !this.iterates()) return undefined;
    const it = this.iterates()?.get(id);
    return it ? `${id} ${it.name}${it.status === 'ended' ? ' (ended)' : ''}` : `${id} (deleted)`;
  }

  /** An iteration in a sentence. */
  private iterationName(id: string): string {
    const name = this.iterates()?.get(id)?.name;
    return name === undefined ? id : tWorkflows(localeOf(this.config), 'schedule.iterate.named', { name });
  }

  // ─────────────────────────────── a restart ───────────────────────────────

  /** Whether the run of `id` in flight goes on through a restart (a bash run on a host). */
  crossesRestart(id: string): boolean {
    return this.onHost.has(id);
  }

  /** Runs a restart has to wait for: a command on this machine or not yet on its host, a prompt whose agent's host is away. */
  runsHoldingRestart(): number {
    return this.scheduler.inFlightBash((id) => !this.onHost.has(id)) + this.waitingForHost + this.tellingCut;
  }

  /**
   * The runs to leave going on their hosts for the next process (daemon.ts stop): after the hosts
   * stopped taking anything in, so an answer that has not arrived is the next process's to receive.
   */
  letGoOfRuns(): CarriedRun[] {
    const out: CarriedRun[] = [];
    for (const [task, at] of this.onHost) {
      const run = this.scheduler.runOf(task);
      if (run) out.push({ task, planned: at.planned, startedAt: run.startedAt, manual: run.manual, host: at.host, rid: at.rid });
    }
    return out;
  }

  /**
   * Claim the runs the previous process left (handover.ts), before the hosts stop what nobody took
   * (RemoteHosts.endUntaken). One its host cannot give back is still carried: it ends lost, which
   * records it and wakes whoever was waiting on it, instead of leaving it to vanish.
   */
  takeBack(runs: readonly CarriedRun[]): void {
    for (const run of runs) {
      const abort = new AbortController();
      const answer = remoteHosts.get(run.host)?.takeBackRun(run.rid, abort.signal, this.carriedWait(run));
      // It can fail (a replaced host daemon) before resumeCarried() awaits it; that is read there.
      answer?.catch(() => undefined);
      this.claimed.push({ run, answer, abort });
    }
    if (runs.length > 0) {
      const taken = this.claimed.filter((c) => c.answer).length;
      console.log(`[handover] took back ${taken} of the ${runs.length} scheduled run(s) the previous process left running`);
    }
  }

  /**
   * How long a carried run's answer may still take: what it had left, its wait for the host before it
   * was sent included, and HOST_WAIT_MS at least, for the host to come to this process.
   */
  private carriedWait(run: CarriedRun): number {
    const task = this.store.get(run.task);
    const timeoutMs = task?.run.kind === 'bash' ? task.run.timeoutMs : 0;
    return Math.max(HOST_WAIT_MS, run.startedAt + HOST_WAIT_MS + timeoutMs + HOST_WAIT_MS - this.clock.now());
  }

  /** Put what takeBack claimed in flight: once the platforms are up, before the scheduler starts. */
  resumeCarried(): void {
    for (const c of this.claimed.splice(0)) {
      const task = this.store.get(c.run.task);
      if (!task || task.run.kind !== 'bash') {
        console.warn(`[schedule] #${c.run.task}: carried over from the previous process, but the task is gone; stopping its run`);
        c.abort.abort();
        continue;
      }
      this.scheduler.adopt(task, c.run, (signal) => {
        signal.addEventListener('abort', () => c.abort.abort(), { once: true });
        return this.runCarried(task, c, signal);
      });
    }
    this.recordCutRuns();
  }

  /**
   * The runs no gateway saw the end of, of commands here (`going`) and of connected tasks (`bringing`): what they came to
   * is lost, and their record says so. One that is on the list all the same was cut off right after that.
   */
  private recordCutRuns(): void {
    const t = (key: 'schedule.iterate.cut' | 'schedule.iterate.stopped', iteration = ''): string => tWorkflows(localeOf(this.config), key, { iteration });
    for (const task of this.store.list()) {
      const { bringing, going, iterate: id } = task;
      const at = going?.at ?? bringing;
      if (at === undefined || this.scheduler.isRunning(task.id)) continue;
      if (going?.ended) {
        const last = this.scheduler.recordCut(task, going.ended, { manual: going.manual === true, woke: going.woke === true });
        if (last) this.sayWakeCap(this.store.get(task.id)!);
        continue;
      }
      const owed = bringing !== undefined && id !== undefined;
      const there = owed && this.iterates()?.hasBrought(id, task.id, at) === true;
      const unsent = owed && !there ? t('schedule.iterate.stopped', this.iterationName(id)) : undefined;
      if (going && !there) void this.settleCut(task, going, unsent);
      else this.scheduler.recordCut(task, unsent === undefined ? undefined : { at, status: 'interrupted', error: `${t('schedule.iterate.cut')}; ${unsent}` });
    }
  }

  /**
   * A command here that was cut off. On record before anybody is told, so that another restart neither says it nor wakes
   * an agent again; and outside `Scheduler.running`, so that a time that fell due meanwhile is run and not skipped.
   */
  private async settleCut(task: ScheduleTask, going: ScheduleGoing, unsent: string | undefined): Promise<void> {
    const { run } = task;
    const stamp = logStamp(going.planned);
    const outcome = cutBashResult(path.join(this.runsDir, task.id), stamp);
    const { status, error: why = '' } = bashStatus(outcome, 0, localeOf(this.config));
    const woke = run.kind === 'bash' && run.wake !== undefined && shouldWake(run.wake.on, outcome);
    const record = { at: going.at, status, error: withNote(why, unsent), ...bashRunOutputFields(outcome, stamp, outcome.logFile) };
    const last = this.scheduler.recordCut(task, record, { manual: going.manual === true, woke });
    const platform = this.platforms.get(task.target.platform);
    // An edit can have made it a prompt while it ran: nothing says any more who was to hear of a command.
    if (run.kind !== 'bash' || !platform) return;
    this.tellingCut++;
    try {
      this.assertNotCoordinationTopic(task);
      this.assertNotIteration(task);
      const cut: CutRun = { cut: { outcome, stamp, logFile: outcome.logFile }, woke };
      const told = await this.runBash(task, run, platform, going.planned, new AbortController().signal, cut);
      const said = told.error?.endsWith(why) ? told.error : withNote(told.error, why);
      this.amendRun(task.id, going.at, { error: capped([said, unsent, told.note].filter(Boolean).join('; ')), ...optional('conversation', told.conversation) });
    } catch (e) {
      warn('end of a run that was cut off', e);
    } finally {
      this.tellingCut--;
    }
    if (last) this.sayWakeCap(this.store.get(task.id) ?? task);
  }

  private sayWakeCap(task: ScheduleTask): void {
    void this.outbox.send(task, destinationOf(task), { kind: 'notice', what: 'wake-cap notice', text: taskWakeCapText(task, localeOf(this.config)) });
  }

  /** Adds to a run already on record what came of telling it. */
  private amendRun(id: string, at: number, { error, conversation }: { error: string; conversation?: string }): void {
    const current = this.store.get(id);
    if (!current) return;
    const { lastRun, history } = current;
    this.store.put({
      ...current,
      ...(lastRun?.at === at ? { lastRun: { ...lastRun, error } } : {}),
      ...(history ? { history: history.map((r) => (r.at === at ? { ...r, error, ...optional('conversation', conversation) } : r)) } : {}),
    });
  }

  private async runCarried(task: ScheduleTask, claimed: ClaimedRun, signal: AbortSignal): Promise<ScheduleRunResult> {
    const platform = this.platforms.get(task.target.platform);
    if (!platform || task.run.kind !== 'bash') {
      claimed.abort.abort();
      return { status: 'failed', error: `platform instance "${task.target.platform}" is not configured any more` };
    }
    try {
      return await this.runBash(task, task.run, platform, claimed.run.planned, signal, claimed);
    } catch (e) {
      return { status: 'failed', error: e instanceof Error ? e.message : String(e) };
    }
  }

  // ─────────────────────────────── running ───────────────────────────────

  /**
   * What a run came to goes on the list of the iteration its task is connected to, whatever the chat hears of it: at
   * once, and before anything else is done about it, so that it is there or the record says it is not (`bringing`).
   * `text` undefined: there was nothing to it; `stopped`: it was cut short. Answers what the record has to say.
   */
  private bring(id: string, end: { text: string | undefined; stopped: boolean }): string | undefined {
    // As it is now: a person may have connected it elsewhere, or not at all, while it ran.
    const task = this.store.get(id);
    if (task?.iterate === undefined) return undefined;
    const say = (key: 'schedule.iterate.ended' | 'schedule.iterate.deleted' | 'schedule.iterate.stopped'): string =>
      tWorkflows(localeOf(this.config), key, { iteration: this.iterationName(task.iterate!) });
    if (end.stopped) return say('schedule.iterate.stopped');
    const how = end.text === undefined ? undefined : (this.iterates()?.bring(task.iterate, { task: id, name: task.name, at: this.clock.now(), text: end.text }) ?? 'gone');
    const { bringing: _there, ...rest } = task;
    this.store.put(rest);
    if (how !== 'gone') return undefined;
    return say(this.iterates()?.get(task.iterate) ? 'schedule.iterate.ended' : 'schedule.iterate.deleted');
  }

  private async run(task: ScheduleTask, planned: number, signal: AbortSignal): Promise<ScheduleRunResult> {
    const platform = this.platforms.get(task.target.platform);
    if (!platform) return { status: 'failed', error: `platform instance "${task.target.platform}" is not configured any more` };
    try {
      // A task written before its target became a coordination topic, or one whose topic was
      // opened after it was added: refuse at the run too, never only at add/edit — for a bash task
      // as well, whose output must not be written into the caller's topic either.
      this.assertNotCoordinationTopic(task);
      this.assertNotIteration(task);
      if (task.run.kind === 'bash') return await this.runBash(task, task.run, platform, planned, signal);
      return await this.runAgent(task, task.run, platform, planned, signal);
    } catch (e) {
      return { status: 'failed', error: e instanceof Error ? e.message : String(e) };
    }
  }

  private async runBash(
    task: ScheduleTask,
    run: Extract<ScheduleTask['run'], { kind: 'bash' }>,
    platform: PlatformAdapter,
    planned: number,
    signal: AbortSignal,
    prior?: ClaimedRun | CutRun
  ): Promise<ScheduleRunResult> {
    const releaseWaking = this.trackWakingRun(task, run, platform);
    const wake: BashProgress = { started: false, onWakeStart: releaseWaking };
    try {
      const ended =
        prior && 'cut' in prior
          ? await this.announce(task, run, platform, prior.cut, { planned, signal, wake, woke: prior.woke })
          : await this.bashRun(task, run, platform, planned, signal, prior, wake);
      const result = { ...ended, ...optional('note', wake.note) };
      const day = this.store.get(task.id)?.daySession;
      if (result.status === 'ok' && day?.day === formatDay(planned, task.when.tz)) {
        this.outbox.recovered({ platform: task.target.platform, address: day.address });
      }
      return result;
    } finally {
      releaseWaking();
      // A run that woke its conversation is reported by that turn's end; one that did not lets go
      // of a sub-agent's end held while it ran — after any wake would have started, never before.
      if (!wake.started && (run.session ?? 'fixed') === 'fixed' && task.conversation) this.subAgents?.ranOut(task.conversation);
    }
  }

  private async bashRun(
    task: ScheduleTask,
    run: Extract<ScheduleTask['run'], { kind: 'bash' }>,
    platform: PlatformAdapter,
    planned: number,
    signal: AbortSignal,
    claimed: ClaimedRun | undefined,
    wake: BashProgress
  ): Promise<ScheduleRunResult> {
    const started = claimed?.run.startedAt ?? this.clock.now();
    const stamp = logStamp(planned);
    const ran = await this.execBash(task, run, { stamp, planned, started, signal, claimed });
    if ('error' in ran) return { status: 'failed', error: ran.error };
    const { result: r, stoppedHere } = ran;
    const durationMs = this.clock.now() - started;
    const outcome: BashOutcome = { ...r, durationMs, ...(stoppedHere ? { stoppedHere } : {}) };
    wake.note = this.bring(task.id, { text: commandResult(r, run.timeoutMs, localeOf(this.config)), stopped: r.aborted });
    const woke = !stoppedHere && run.wake !== undefined && shouldWake(run.wake.on, outcome);
    const { status, error } = this.endOf(outcome, run);
    this.scheduler.commandOver(task.id, { status, durationMs, ...optional('error', withNote(error, wake.note)), ...bashRunOutputFields(r, stamp, r.logFile) }, woke);
    return this.announce(task, run, platform, { outcome, stamp, logFile: r.logFile }, { planned, signal, wake, woke });
  }

  /** How a command's run stands on record. */
  private endOf(outcome: BashOutcome, run: Extract<ScheduleTask['run'], { kind: 'bash' }>): Pick<ScheduleRunResult, 'status' | 'error'> {
    return bashStatus(outcome, run.timeoutMs, localeOf(this.config));
  }

  /** Tell whoever is to hear of a command's end, or leave it where it can be looked up; the run's result from that. */
  private async announce(
    task: ScheduleTask,
    run: Extract<ScheduleTask['run'], { kind: 'bash' }>,
    platform: PlatformAdapter,
    end: BashEnd,
    at: { planned: number; signal: AbortSignal; wake: BashProgress; woke: boolean }
  ): Promise<ScheduleRunResult> {
    const { outcome, stamp } = end;
    const { planned, signal, wake, woke } = at;
    // The person who stopped it is looking at it: no result card, and no turn for the agent.
    const notify = !outcome.stoppedHere && shouldNotifyBash(run.notify, outcome, woke, run.wake !== undefined);
    if (notify || woke) {
      return { ...(await this.tellBash(task, run, platform, end, { planned, signal, wake, notify, woke })), ...bashRunOutputFields(outcome, stamp, end.logFile) };
    }
    // Stopped by the gateway's own shutdown, the page may be closed already: its topic would stay empty.
    const closing = outcome.aborted && !outcome.lost && !outcome.stoppedHere;
    const kept = closing ? undefined : await this.keepQuietly(task, run, platform, { planned, wake }, end);
    return { ...this.endOf(outcome, run), ...optional('conversation', kept), ...bashRunOutputFields(outcome, stamp, end.logFile) };
  }

  /** Post a command's result, wake whom it wakes, or both; the run's result from that. */
  private async tellBash(
    task: ScheduleTask,
    run: Extract<ScheduleTask['run'], { kind: 'bash' }>,
    platform: PlatformAdapter,
    end: BashEnd,
    at: { planned: number; signal: AbortSignal; wake: BashProgress; notify: boolean; woke: boolean }
  ): Promise<ScheduleRunResult> {
    const { outcome } = end;
    const { status, error } = this.endOf(outcome, run);
    const { planned, signal, wake, notify, woke } = at;
    const dest = await this.openBashDestination(task, run, platform, planned);
    if ('error' in dest) return { status: 'failed', error: dest.error };
    const opened = !sameAddress(dest.address, targetAddress(task));
    const marks = commandMarks(task, run, outcome, { opened, stopped: false, woke }, localeOf(this.config));
    try {
      let lost: string | undefined;
      if (notify) lost = await this.deliverBashOutput(task, run, dest.address, end, marks.result);
      else if (opened && platform.capabilities.quietTopics === true) await this.leaveQuietly(task, run, dest.address, end);
      if (woke) {
        const wakeResult = await this.wakeOrHold(task, run, dest, { gone: outcome.hostAway, planned, signal, wake }, () =>
          this.runBashWake(task, run, dest, outcome, planned, marks.unwoken, wake.onWakeStart)
        );
        if (wakeResult.modelError) return { status: 'failed', error: withNote(lost, wakeResult.modelError), conversation: dest.key };
        if (wakeResult.reported !== undefined) {
          return { status: 'failed', error: withNote(lost, wakeResult.reported), conversation: dest.key, woke: true };
        }
        return { status, ...optional('error', withNote(lost ?? wakeResult.lost, error)), conversation: dest.key, woke: wake.held !== 'again' };
      }
      const copy = opened ? undefined : await this.keepQuietly(task, run, platform, { planned, wake }, end);
      return { status, ...optional('error', withNote(lost, error)), ...optional('conversation', copy ?? dest.key ?? this.saidIn(task, platform, dest.address)) };
    } finally {
      if (dest.ephemeral && dest.key && !wake.held) this.registry.releaseScheduled(dest.key);
    }
  }

  /**
   * The command itself, shown as a background task of the topic it posts to while it runs
   * (ScheduledRunBoard) — or, `claimed`, the end of one the previous process started.
   * `stoppedHere`: it ended because a person stopped it there (stopRun).
   */
  private async execBash(
    task: ScheduleTask,
    run: Extract<ScheduleTask['run'], { kind: 'bash' }>,
    at: { stamp: string; planned: number; started: number; signal: AbortSignal; claimed: ClaimedRun | undefined }
  ): Promise<{ result: BashRunResult; stoppedHere: boolean } | { error: string }> {
    const host = run.host ? remoteHosts.get(run.host) : undefined;
    if (!at.claimed && run.host && !host) return { error: `host "${run.host}" is not configured any more` };
    const opts = {
      command: run.command,
      ...optional('cwd', run.cwd),
      timeoutMs: run.timeoutMs,
      logDir: path.join(this.runsDir, task.id),
      stamp: at.stamp,
      signal: at.signal,
    };
    const onHost = (hostId: string, rid: string): void => void this.onHost.set(task.id, { host: hostId, rid, planned: at.planned });
    this.runBoard.start(task, at.started);
    let result: BashRunResult | undefined;
    try {
      if (at.claimed) {
        const { run: carried, answer } = at.claimed;
        if (answer) onHost(carried.host, carried.rid);
        result = await resumeRemoteBashCommand(answer, { ...opts, lostWhy: { host: carried.host } });
      } else if (host) {
        result = await runRemoteBashCommand(host, { ...opts, onSent: (rid) => onHost(host.id, rid), hostWaitMs: HOST_WAIT_MS });
      } else {
        result = await runBashCommand(opts);
      }
      return { result, stoppedHere: this.stoppedHere.has(task.id) };
    } finally {
      this.onHost.delete(task.id);
      const stoppedHere = this.stoppedHere.delete(task.id);
      this.runBoard.end(task.id, rowState(result, stoppedHere), this.clock.now());
    }
  }

  /** Scheduled runs going now in the topic at this address (the ones its background tray shows). */
  runsIn(platform: string, address: ConversationAddress): number {
    return this.runBoard.view(platform, address).tasks.length;
  }

  /**
   * Fixed-session waking bash runs in `key` whose wake turn has not started yet (imminent one-shot
   * like `schedule background`'s `+1s`, running, or finished and waiting to wake the session).
   */
  wakingRunsIn(key: ConversationId): number {
    let count = this.wakingRuns.get(key)?.size ?? 0;
    const now = this.clock.now();
    for (const task of this.store.list()) {
      if (
        task.conversation === key &&
        task.state === 'active' &&
        task.run.kind === 'bash' &&
        task.run.wake !== undefined &&
        'at' in task.when &&
        !task.lastRun &&
        !task.going &&
        !this.scheduler.isRunning(task.id) &&
        task.when.at - now <= 2_000
      ) {
        const platform = this.platforms.get(task.target.platform);
        if (platform && this.sessionNow(task, platform) === 'fixed') count++;
      }
    }
    return count;
  }

  private trackWakingRun(
    task: ScheduleTask,
    run: Extract<ScheduleTask['run'], { kind: 'bash' }>,
    platform: PlatformAdapter
  ): () => void {
    const key = run.wake !== undefined && this.sessionNow(task, platform) === 'fixed' ? task.conversation : undefined;
    if (!key) return () => {};
    const token = Symbol(task.id);
    let set = this.wakingRuns.get(key);
    if (!set) {
      set = new Set();
      this.wakingRuns.set(key, set);
    }
    set.add(token);
    return () => {
      const current = this.wakingRuns.get(key);
      if (!current) return;
      current.delete(token);
      if (current.size === 0) this.wakingRuns.delete(key);
    };
  }

  /**
   * Stop a scheduled run from the topic it shows in (the web UI's Stop on its row): only a run that
   * posts into that topic, and only while it runs. It ends `interrupted`, and wakes nobody.
   */
  stopRun(ref: ConversationRef, rowId: string): { ok: true; stopped: boolean } | { ok: false; error: string } {
    const id = this.runBoard.liveIn(ref, rowId);
    if (!id) return { ok: false, error: 'no such scheduled run is going in this topic' };
    this.stoppedHere.add(id);
    if (!this.scheduler.abortRun(id)) {
      this.stoppedHere.delete(id);
      return { ok: true, stopped: false };
    }
    console.log(`[schedule] #${id}: run stopped from ${formatTarget(ref.platform, ref)}`);
    return { ok: true, stopped: true };
  }

  private async openBashDestination(
    task: ScheduleTask,
    run: Extract<ScheduleTask['run'], { kind: 'bash' }>,
    platform: PlatformAdapter,
    planned: number
  ): Promise<BashPlace | { error: string }> {
    const session = this.sessionNow(task, platform);
    if (session === 'new') return this.openRunTopic(task, platform, this.bashTopicAgent(task, run), run.cwd, planned);
    if (session === 'daily') {
      try {
        return await this.bashDayTopic(task, run, platform, planned);
      } catch (e) {
        const why = `could not open a topic for today's session: ${e instanceof Error ? e.message : String(e)}`;
        return { error: withNote(await this.reportFailure(task, targetAddress(task), 'failed', why, planned), why) };
      }
    }
    return { address: targetAddress(task), ...optional('key', task.conversation) };
  }

  /** The topic a command's runs of one day share; opened with the first of them, `quiet` when nobody is told of that one. */
  private async bashDayTopic(
    task: ScheduleTask,
    run: Extract<ScheduleTask['run'], { kind: 'bash' }>,
    platform: PlatformAdapter,
    planned: number,
    quiet = false
  ): Promise<BashPlace> {
    const day = formatDay(planned, task.when.tz);
    const stored = this.store.get(task.id)?.daySession;
    if (stored?.day === day && (platform.topics?.hasThread(stored.address) ?? true)) {
      return { address: stored.address, key: stored.conversation, reusedDay: stored };
    }
    const opened = await this.registry.openScheduledConversation({
      platform: task.target.platform,
      address: targetAddress(task),
      agentId: run.wake?.agent ?? this.config.routing.default,
      title: `⏰ ${task.name} · ${day}`,
      ...optional('cwd', run.cwd),
      ephemeralKey: `schedule#${task.id}#${planned}`,
      task: task.id,
      mustOpen: true,
      ...(quiet ? { quiet } : {}),
    });
    this.rememberDay(task, { day, conversation: opened.key, address: opened.address });
    return { address: opened.address, key: opened.key };
  }

  /**
   * Leave a run nobody is told of where it can be looked up, on a page that can take it unannounced: in
   * the run's topic or the day's, and for a task that posts into a topic somebody named, in a copy a day.
   * Answers the conversation for the record. A run its own conversation waits for opens nothing.
   *
   * Without a topic to be had there is still the record, with its log, and `at.wake.note` says there why: that
   * is no failure of the run, and nobody is told.
   */
  private async keepQuietly(
    task: ScheduleTask,
    run: Extract<ScheduleTask['run'], { kind: 'bash' }>,
    platform: PlatformAdapter,
    at: { planned: number; wake: BashProgress },
    end: BashEnd
  ): Promise<string | undefined> {
    if (platform.capabilities.quietTopics !== true) return undefined;
    const session = this.sessionNow(task, platform);
    if (session === 'fixed' && run.wake) return task.conversation;
    try {
      const to =
        session === 'new'
          ? await this.newRunTopic(task, this.bashTopicAgent(task, run), run.cwd, at.planned, { mustOpen: true, quiet: true })
          : await this.bashDayTopic(task, run, platform, at.planned, true);
      await this.leaveQuietly(task, run, to.address, end);
      return to.key;
    } catch (e) {
      warn('result nobody is told of', e);
      const locale = localeOf(this.config);
      const why = e instanceof TopicsFullError ? tWorkflows(locale, 'schedule.noTopic.full') : e instanceof Error ? e.message : String(e);
      at.wake.note = withNote(at.wake.note, tWorkflows(locale, 'schedule.noTopic', { why }));
      return undefined;
    }
  }

  /**
   * How a task's run happens now. One bound to a place that takes no messages (`web:main`, a topic
   * since deleted) runs as `new` instead of talking to nobody; decided at the run, so a task
   * registered before this needs no change, and one whose topic is there is as it was.
   */
  private sessionNow(task: ScheduleTask, platform: PlatformAdapter): 'fixed' | 'new' | 'daily' {
    const session = task.run.session ?? 'fixed';
    return session === 'fixed' && !reachable(platform, targetAddress(task)) ? 'new' : session;
  }

  /** Who answers in a topic a bash run opens: the agent named, else the one a fixed-session wake was for. */
  private bashTopicAgent(task: ScheduleTask, run: Extract<ScheduleTask['run'], { kind: 'bash' }>): string {
    const own = run.wake && task.conversation !== undefined ? this.registry.boundAgentOf(task.conversation) : undefined;
    return run.wake?.agent ?? own ?? this.config.routing.default;
  }

  /**
   * A new topic for one run. Where a channel takes messages, a topic that cannot be opened leaves a
   * throwaway conversation that posts there; where it does not, that would be talking to nobody, so
   * the run fails and says so.
   */
  private async openRunTopic(
    task: ScheduleTask,
    platform: PlatformAdapter,
    agentId: string,
    cwd: string | undefined,
    planned: number
  ): Promise<{ address: ConversationAddress; key: string; ephemeral: boolean } | { error: string }> {
    const topicOnly = platform.capabilities.topicOnly === true;
    try {
      return await this.newRunTopic(task, agentId, cwd, planned, topicOnly ? { mustOpen: true } : {});
    } catch (e) {
      if (!topicOnly) throw e;
      const why = `could not open a topic for this run: ${e instanceof Error ? e.message : String(e)}`;
      return { error: withNote(await this.reportFailure(task, targetAddress(task), 'failed', why, planned), why) };
    }
  }

  private newRunTopic(
    task: ScheduleTask,
    agentId: string,
    cwd: string | undefined,
    planned: number,
    how: { mustOpen?: true; quiet?: true }
  ): ReturnType<Registry['openScheduledConversation']> {
    return this.registry.openScheduledConversation({
      platform: task.target.platform,
      address: targetAddress(task),
      agentId,
      title: `⏰ ${task.name} · ${formatInZone(planned, task.when.tz)}`,
      ...optional('cwd', cwd),
      ephemeralKey: `schedule#${task.id}#${planned}`,
      task: task.id,
      ...how,
    });
  }

  /** Post a command's result, there and in every `--notify-channel`; answers the note for the record when it reached nobody there. */
  private async deliverBashOutput(
    task: ScheduleTask,
    run: Extract<ScheduleTask['run'], { kind: 'bash' }>,
    address: ConversationAddress,
    end: BashEnd,
    mark: Pick<Outgoing, 'failed' | 'own'>
  ): Promise<string | undefined> {
    const { text, file } = this.resultOf(task, run, end);
    const to = { platform: task.target.platform, address };
    const lost = await this.outbox.send(task, to, { kind: 'result', what: 'bash result', text, ...mark, ...optional('file', file) });
    await this.fanOutNotify(task, text, file);
    return lost;
  }

  /** The same words, for nobody: in a topic of the task's own, and in no `--notify-channel`. */
  private async leaveQuietly(
    task: ScheduleTask,
    run: Extract<ScheduleTask['run'], { kind: 'bash' }>,
    address: ConversationAddress,
    end: BashEnd
  ): Promise<void> {
    const { text, file } = this.resultOf(task, run, end);
    await this.outbox.send(task, { platform: task.target.platform, address }, { kind: 'result', what: 'quiet bash result', text, quiet: true, ...optional('file', file) });
  }

  private resultOf(
    task: ScheduleTask,
    run: Extract<ScheduleTask['run'], { kind: 'bash' }>,
    { outcome, stamp, logFile }: BashEnd
  ): { text: string; file?: { path: string; name: string } } {
    const { text, attach } = bashResultText(task, outcome, run.timeoutMs, localeOf(this.config));
    return { text, ...(attach && logFile ? { file: { path: logFile, name: `${task.id}-${stamp}.log` } } : {}) };
  }

  private async fanOutNotify(
    task: ScheduleTask,
    text: string,
    filePayload?: { path: string; name: string }
  ): Promise<void> {
    if (!task.notifyChannels?.length) return;
    await Promise.all(
      task.notifyChannels.map(async (extra) => {
        const extraPlatform = this.platforms.get(extra.platform);
        if (!extraPlatform) {
          console.warn(`[schedule] #${task.id}: notify channel ${targetId(extra)} skipped — platform "${extra.platform}" is not running`);
          return;
        }
        const addr = extra.thread ? { channel: extra.channel, thread: extra.thread } : { channel: extra.channel };
        if (this.coordinationTopic(extra.platform, addr)) return;
        await extraPlatform.sendMessage(addr, text).catch((e) => warn(`notify ${targetId(extra)}`, e));
        if (filePayload) {
          await extraPlatform.sendFile(addr, filePayload).catch((e) => warn(`notify file ${targetId(extra)}`, e));
        }
      })
    );
  }

  /** The turn that is a prompt task's run, and what it came to. */
  private async runPrompt(task: ScheduleTask, opts: Parameters<Registry['runScheduledPrompt']>[0]): Promise<ScheduleRunResult> {
    const { result, reply, reported } = await this.runScheduledTurn(task, opts);
    const { status } = result;
    const text = replyResult(reply, { status, ...optional('reported', reported) }, localeOf(this.config));
    return { ...result, ...optional('note', this.bring(task.id, { text, stopped: status === 'interrupted' })) };
  }

  /**
   * One scheduled turn, with what its agent reported (`fail`) taken into the result: a reported
   * failure turns a reply or a refusal into `failed`, with the agent's reason as the error.
   * `reply` is what it said last, whole.
   */
  private async runScheduledTurn(
    task: ScheduleTask,
    opts: Parameters<Registry['runScheduledPrompt']>[0]
  ): Promise<{ result: ScheduleRunResult; reply?: string; reported?: string; refused?: true }> {
    const its = this.iterationAt(opts.platform, opts.address);
    if (its?.key === opts.key && task.createdAt < its.since) {
      return { result: toResult({ refused: 'the agent there is on another piece of work by now, and knows nothing of the one this was for' }), refused: true };
    }
    const run: TurnInFlight = { task };
    const queue = this.inFlight.get(opts.key) ?? [];
    queue.push(run);
    this.inFlight.set(opts.key, queue);
    const since = this.clock.now();
    try {
      const outcome = await this.registry.runScheduledPrompt(opts);
      const refused = typeof outcome === 'string' ? {} : { refused: true as const };
      const ended = toResult(outcome);
      const reply = this.lastReplyOf?.(opts.key, since);
      const result = reply ? { ...ended, tail: truncateTailUtf8(reply) } : ended;
      const said = optional('reply', reply);
      return run.reported === undefined ? { result, ...said, ...refused } : { result: withReport(result, run.reported), ...said, reported: run.reported };
    } finally {
      const left = (this.inFlight.get(opts.key) ?? []).filter((r) => r !== run);
      if (left.length) this.inFlight.set(opts.key, left);
      else this.inFlight.delete(opts.key);
    }
  }

  /** Who a matching command wakes in the conversation at `key`. */
  private wakeAgent(run: Extract<ScheduleTask['run'], { kind: 'bash' }>, key: string): string {
    return run.wake?.agent ?? this.registry.boundAgentOf(key) ?? this.config.routing.default;
  }

  /** The host `agentId` runs on, once it stayed away for `ms`. One never reached is not away: a turn fails on it at once, saying why. */
  private async awayHost(agentId: string, ms: number, signal: AbortSignal): Promise<RemoteHost | undefined> {
    const host = remoteHosts.hostFor(findAgent(this.config, agentId));
    const there = !host || (await host.answers(ms, signal).catch(() => true));
    return there || signal.aborted ? undefined : host;
  }

  /**
   * Wake the agent, or, with its host away, leave that for when the host is back: the run would
   * otherwise last as long as the outage and have every later one skipped. Usually it is the host the
   * command was for, waited for already. One wake a task, its latest, counted once; the topic asks for
   * the person meanwhile.
   */
  private async wakeOrHold(
    task: ScheduleTask,
    run: Extract<ScheduleTask['run'], { kind: 'bash' }>,
    dest: { address: ConversationAddress; key?: string; ephemeral?: boolean },
    at: { gone: HostAway | undefined; planned: number; signal: AbortSignal; wake: BashProgress },
    wakeUp: () => ReturnType<ScheduleService['runBashWake']>
  ): ReturnType<ScheduleService['runBashWake']> {
    const agentId = this.wakeAgent(run, dest.key!);
    const before = this.heldWakes.get(task.id);
    const id = findAgent(this.config, agentId)?.host;
    const waited = id !== undefined && (id === at.gone?.host || id === before?.host.id);
    const host = await this.awayHost(agentId, waited ? 0 : HOST_WAIT_MS, at.signal);
    if (!host) {
      at.wake.started = dest.key === task.conversation;
      return wakeUp();
    }
    const release = (): void => {
      if (dest.ephemeral && dest.key) this.registry.releaseScheduled(dest.key);
    };
    before?.release();
    this.heldWakes.set(task.id, { host, wake: wakeUp, release });
    at.wake.held = before?.host === host ? 'again' : 'first';
    if (at.wake.held === 'again') return {};
    void this.wakeOnceBack(task, host);
    if (run.notify === 'never') return {};
    const locale = localeOf(this.config);
    const say = (l: Locale): string => tWorkflows(l, 'schedule.host.wakeWaits', { host: host.id, agent: agentId });
    const also = locale === 'en' ? undefined : say('en');
    return optional('lost', await this.reportFailure(task, dest.address, 'failed', say(locale), at.planned, { own: true, ...optional('also', also) }));
  }

  private async wakeOnceBack(task: ScheduleTask, host: RemoteHost): Promise<void> {
    const back = await host.answers(undefined).catch(() => false);
    const held = this.heldWakes.get(task.id);
    if (held?.host !== host) return;
    this.heldWakes.delete(task.id);
    try {
      if (!back || !this.get(task.id)) return;
      // Hours may have passed: the topic can have become another's meanwhile.
      this.assertNotCoordinationTopic(task);
      this.assertNotIteration(task);
      await held.wake();
    } catch (e) {
      warn('wake its agent was owed', e);
    } finally {
      held.release();
    }
  }

  /** `unwoken`: whether to mark the topic failed when no turn runs to report the command's failure, by what stopped it. */
  private async runBashWake(
    task: ScheduleTask,
    run: Extract<ScheduleTask['run'], { kind: 'bash' }>,
    dest: { address: ConversationAddress; key?: string; reusedDay?: ScheduleDaySession },
    outcome: Parameters<typeof bashWakeText>[1],
    planned: number,
    unwoken: { noModel: boolean; refused: boolean },
    onStart?: () => void
  ): Promise<{ modelError?: string; reported?: string; lost?: string }> {
    const key = dest.key!;
    const agentId = this.wakeAgent(run, key);
    if (run.wake?.model && (run.session === 'new' || (run.session === 'daily' && !dest.reusedDay?.personModel))) {
      const why = await this.registry.applyScheduledModel(key, task.target.platform, agentId, run.wake.model);
      if (why) return { modelError: withNote(await this.reportFailure(task, dest.address, 'failed', why, planned, { own: unwoken.noModel }), why) };
    }
    if ('at' in task.when && (run.session ?? 'fixed') === 'fixed' && key === task.conversation) this.subAgents?.carryOn(key);
    const turn = await this.runScheduledTurn(task, {
      key,
      platform: task.target.platform,
      address: dest.address,
      agentId,
      prompt: bashWakeText(task, outcome, run.timeoutMs),
      ...(onStart ? { onStart } : {}),
    });
    const { result: turnResult, reported } = turn;
    const lost = await this.reportTurn(task, dest.address, turn, planned, unwoken.refused);
    return reported !== undefined ? { reported: withNote(lost, turnResult.error ?? reported) } : optional('lost', lost);
  }

  /**
   * A prompt run's wait for its agent's host, before anything is opened, said or sent for it; the
   * run's result when it ends there. The failure is said where the run would have been: a fixed
   * session's conversation or the day's topic, else as one with no topic of its own.
   */
  private async waitForAgentHost(
    task: ScheduleTask,
    run: Extract<ScheduleTask['run'], { kind: 'agent' }>,
    platform: PlatformAdapter,
    planned: number,
    signal: AbortSignal
  ): Promise<ScheduleRunResult | undefined> {
    this.waitingForHost++;
    const host = await this.awayHost(run.agent, HOST_WAIT_MS, signal).finally(() => this.waitingForHost--);
    const locale = localeOf(this.config);
    if (signal.aborted) return { status: 'interrupted', error: tWorkflows(locale, 'schedule.bash.stopped') };
    // Ten minutes on, the topic can have become another's.
    this.assertNotCoordinationTopic(task);
    this.assertNotIteration(task);
    if (!host) return undefined;
    const away: HostAway = { host: host.id, sent: false };
    const why = hostAwayText(away, locale);
    const own = this.ownTopicNow(task, platform, planned);
    const address = own ?? (platform.capabilities.topicOnly === true ? { channel: task.target.channel } : targetAddress(task));
    const also = locale === 'en' ? undefined : hostAwayText(away, 'en');
    const error = withNote(await this.reportFailure(task, address, 'failed', why, planned, { own: own !== undefined, ...optional('also', also) }), why);
    return { status: 'failed', error, ...optional('conversation', this.saidIn(task, platform, own)) };
  }

  /** Where a run with no topic of its own was spoken of, for its record: `own`, else the alert topic. */
  private saidIn(task: ScheduleTask, platform: PlatformAdapter, own: ConversationAddress | undefined): string | undefined {
    if (platform.capabilities.topicOnly !== true) return undefined;
    const alerts = this.store.get(task.id)?.alertTopic;
    const at = own ?? (alerts && { channel: alerts.channel, ...optional('thread', alerts.thread) });
    return at && this.registry.conversationAt(task.target.platform, at)?.key;
  }

  /** The conversation a prompt run would join: its own, or the day's topic if there is one. A `new` one has none yet. */
  private ownTopicNow(task: ScheduleTask, platform: PlatformAdapter, planned: number): ConversationAddress | undefined {
    const session = this.sessionNow(task, platform);
    if (session === 'fixed') return targetAddress(task);
    const day = session === 'daily' ? this.store.get(task.id)?.daySession : undefined;
    return day?.day === formatDay(planned, task.when.tz) && reachable(platform, day.address) ? day.address : undefined;
  }

  private async runAgent(
    task: ScheduleTask,
    run: Extract<ScheduleTask['run'], { kind: 'agent' }>,
    platform: PlatformAdapter,
    planned: number,
    signal: AbortSignal
  ): Promise<ScheduleRunResult> {
    if (this.sessionNow(task, platform) === 'fixed') {
      const bound = this.registry.boundAgentOf(task.conversation!);
      if (bound !== undefined && bound !== run.agent) {
        // A topic keeps its agent; after /new the user may have given it another on purpose.
        const why = `this topic is now answered by ${bound}, not ${run.agent}`;
        return { status: 'failed', error: withNote(await this.reportFailure(task, targetAddress(task), 'skipped', why, planned), why) };
      }
    }
    const missing = await this.waitForAgentHost(task, run, platform, planned, signal);
    if (missing) return missing;
    // Sent exactly as it was registered, with nothing marking it as scheduled: the agent wrote this
    // prompt itself when it added the task, so it already says what to do, and a gateway preamble
    // would be the only text in the conversation the agent did not get from a person or itself.
    // The user is told the run started by its own notice (runNoticeText), outside the agent's view.
    const prompt = run.prompt;
    const session = this.sessionNow(task, platform);
    if (session === 'fixed') {
      const key = task.conversation!;
      const locale = localeOf(this.config);
      await platform.sendMessage(targetAddress(task), runNoticeText(task, planned, locale)).catch((e) => warn('run notice', e));
      const result = await this.runPrompt(task, {
        key,
        platform: task.target.platform,
        address: targetAddress(task),
        agentId: run.agent,
        prompt,
      });
      return { ...(await this.reported(task, targetAddress(task), result, planned)), conversation: key };
    }

    if (session === 'daily') return this.runDaily(task, run, platform, planned);

    // A fixed-session task has no directory of its own: it worked in its conversation's.
    const cwd = run.cwd ?? (run.session === 'fixed' ? this.registry.workdirOf(task.conversation!, run.agent) : undefined);
    const opened = await this.openRunTopic(task, platform, run.agent, cwd, planned);
    if ('error' in opened) return { status: 'failed', error: opened.error };
    try {
      if (run.model) {
        // Before the notice: a run that cannot use the model it was given must not announce
        // itself as started. Strict by design — see applyScheduledModel.
        const locale = localeOf(this.config);
        const why = await this.registry.applyScheduledModel(opened.key, task.target.platform, run.agent, run.model);
        if (why) {
          const text = tWorkflows(locale, 'schedule.service.failedNotice', { id: task.id, name: task.name, why });
          const to = { platform: task.target.platform, address: opened.address };
          const failed = saidLastTime(task, why) ? undefined : why;
          return { status: 'failed', error: withNote(await this.outbox.send(task, to, { kind: 'notice', what: 'model failure notice', text, ...optional('failed', failed) }), why), conversation: opened.key };
        }
      }
      const locale = localeOf(this.config);
      await platform.sendMessage(opened.address, runNoticeText(task, planned, locale)).catch((e) => warn('run notice', e));
      const result = await this.runPrompt(task, {
        key: opened.key,
        platform: task.target.platform,
        address: opened.address,
        agentId: run.agent,
        prompt,
      });
      return { ...(await this.reported(task, opened.address, result, planned)), conversation: opened.key };
    } finally {
      if (opened.ephemeral) this.registry.releaseScheduled(opened.key);
    }
  }

  /**
   * One session a day: the first run of the task's local day opens a topic, and every later run
   * that day — including a catch-up whose PLANNED time was before midnight — joins it. The topic is
   * recorded with the task (`daySession`), so a restart in the middle of the day does not open a
   * second one; a topic deleted meanwhile is reopened on the next run.
   *
   * There is deliberately no throwaway fallback here. A conversation the person cannot reply into
   * would hide the output instead of delivering it, so a platform that cannot open a topic — or a
   * create that fails — makes the run fail, and the chat is told why.
   */
  private async runDaily(
    task: ScheduleTask,
    run: Extract<ScheduleTask['run'], { kind: 'agent' }>,
    platform: PlatformAdapter,
    planned: number
  ): Promise<ScheduleRunResult> {
    const day = formatDay(planned, task.when.tz);
    const stored = this.store.get(task.id)?.daySession;
    // Ask the platform whether the topic is still there when it can answer; one that cannot is
    // assumed to have kept it, which is the only honest guess a chat app allows. A platform that
    // cannot answer is caught below, when posting into the topic fails.
    const reuse = stored?.day === day && (platform.topics?.hasThread(stored.address) ?? true) ? stored : undefined;
    const reused = reuse !== undefined;

    let key: string;
    let address: ConversationAddress;
    if (reuse) {
      key = reuse.conversation;
      address = reuse.address;
      const bound = this.registry.boundAgentOf(key);
      if (bound !== undefined && bound !== run.agent) {
        // The day's topic was given another agent on purpose; a schedule must not undo that.
        const why = `this topic is now answered by ${bound}, not ${run.agent}`;
        return { status: 'failed', error: withNote(await this.reportFailure(task, targetAddress(task), 'skipped', why, planned), why) };
      }
    } else {
      let opened: { key: string; address: ConversationAddress };
      try {
        opened = await this.registry.openScheduledConversation({
          platform: task.target.platform,
          address: targetAddress(task),
          agentId: run.agent,
          title: `⏰ ${task.name} · ${day}`,
          ...optional('cwd', run.cwd),
          ephemeralKey: `schedule#${task.id}#${planned}`,
          task: task.id,
          mustOpen: true,
        });
      } catch (e) {
        const why = `could not open a topic for today's session: ${e instanceof Error ? e.message : String(e)}`;
        return { status: 'failed', error: withNote(await this.reportFailure(task, targetAddress(task), 'failed', why, planned), why) };
      }
      key = opened.key;
      address = opened.address;
      this.rememberDay(task, { day, conversation: key, address });
    }

    const modelWhy = await this.applyDailyModel(task, run, key, address, reuse, planned);
    if (modelWhy) return { status: 'failed', error: modelWhy, conversation: key };
    try {
      const locale = localeOf(this.config);
      await platform.sendMessage(address, runNoticeText(task, planned, locale));
    } catch (e) {
      // A topic we only reused and cannot write to is gone: forget it so the next run opens a
      // new one rather than failing here for the rest of the day. A platform without `hasThread`
      // has no other way to learn this, and one with it can still be wrong (deleted between the
      // check and the post). A topic opened moments ago is kept — a failed first post is more
      // likely transient than a create that lied.
      const why = `could not post into today's topic: ${e instanceof Error ? e.message : String(e)}`;
      if (reused) this.forgetDay(task.id);
      return { status: 'failed', error: withNote(await this.reportFailure(task, targetAddress(task), 'failed', why, planned), why) };
    }
    const result = await this.runPrompt(task, { key, platform: task.target.platform, address, agentId: run.agent, prompt: run.prompt });
    return { ...(await this.reported(task, address, result, planned)), conversation: key };
  }

  /**
   * Apply a daily task's model to the topic it is about to run in, unless a person set this
   * topic's model by hand today.
   *
   * The in-memory override alone is not enough: it is gone after a restart, while the day's topic
   * and the `personModel` marker are on disk. Returns the reason the run must fail, else undefined.
   */
  private async applyDailyModel(
    task: ScheduleTask,
    run: Extract<ScheduleTask['run'], { kind: 'agent' }>,
    key: string,
    address: ConversationAddress,
    day: ScheduleDaySession | undefined,
    planned: number
  ): Promise<string | undefined> {
    if (!run.model || day?.personModel) return undefined;
    const why = await this.registry.applyScheduledModel(key, task.target.platform, run.agent, run.model);
    return why && withNote(await this.reportFailure(task, address, 'failed', why, planned), why);
  }

  /**
   * Tell the chat a run did not deliver — failed, skipped, missed — unless the previous run gave
   * the same reason.
   *
   * Keyed on the reason alone, not the status: two of the paths that skip a run (a topic now
   * answered by another agent, a daily topic that moved) record `failed` because that is what the
   * run's record is, so comparing statuses let the "skipped" line through every single time — the
   * opposite of what the help and the changelog promise.
   *
   * A five-minute task whose topic cannot be opened would otherwise post hundreds of identical
   * lines a day. The first one says everything, and the task's record and history keep every
   * outcome either way; a run that ends differently in between resets this, so a recurrence is
   * news again.
   *
   * The time is the planned one where there is one, so a catch-up says when it was meant to run.
   *
   * Answers the note for the run's record when nobody could be told. With it in front, the record's
   * reason is not the next run's, so the next one tries again.
   *
   * `mark.status` is how the run's record reads where `verb` does not say: a run not made because its
   * topic has another agent is `skipped` to the chat and `failed` on record. `mark.own` as Outgoing's.
   * `mark.also` is the English phrasing of `why` when the gateway uses another locale, so upgrading from an older English record does not repeat an alert.
   */
  private async reportFailure(
    task: ScheduleTask,
    address: ConversationAddress,
    verb: 'failed' | 'refused' | 'skipped' | 'missed' | 'interrupted',
    why: string,
    at: number,
    mark: { status?: ScheduleRunStatus; own?: boolean; also?: string } = {}
  ): Promise<string | undefined> {
    if (saidLastTime(task, why, mark.also)) return undefined;
    const locale = localeOf(this.config);
    const verbKey =
      verb === 'failed'
        ? 'schedule.status.failedVerb'
        : verb === 'refused'
        ? 'schedule.status.refusedVerb'
        : verb === 'skipped'
        ? 'schedule.status.skippedVerb'
        : 'schedule.status.missedVerb';
    const time = formatInZone(at, task.when.tz);
    const text = tWorkflows(locale, 'schedule.service.missedNotice', { id: task.id, name: task.name, verb: tWorkflows(locale, verbKey), time, why });
    const status = mark.status ?? (verb === 'skipped' ? 'failed' : verb);
    const line = status === 'missed' ? tWorkflows(locale, 'schedule.missedLine', { time }) : why;
    const failed = countsAsFailure(task.run, { kind: 'notice', status }) ? line : undefined;
    const to = { platform: task.target.platform, address };
    return this.outbox.send(task, to, { kind: 'notice', what: `${verb} notice`, text, ...optional('failed', failed), ...optional('own', mark.own) });
  }

  /** A run that did not happen at all (skipped, missed): the scheduler recorded it, the chat hears it. */
  private async reportMissed(task: ScheduleTask, verb: 'failed' | 'skipped' | 'missed', why: string, notice: ScheduleNotice): Promise<void> {
    const lost = await this.reportFailure(task, targetAddress(task), verb, why, notice.planned ?? notice.at, { status: verb });
    if (lost !== undefined) this.amendRun(task.id, notice.at, { error: capped(withNote(lost, why)) });
  }

  /**
   * A turn that did not end ok posts nothing of its own — the person saw the notice that the run
   * started, and then silence, which is indistinguishable from a run that is still thinking
   * (observed on a trader task whose five tools all failed, 2026-11-11). Say so where its output
   * was expected, in the same words a skipped or missed run uses.
   */
  private async reportTurn(
    task: ScheduleTask,
    address: ConversationAddress,
    { result, refused }: { result: ScheduleRunResult; refused?: true },
    planned: number,
    ownIfRefused = false
  ): Promise<string | undefined> {
    if (result.status === 'ok') return undefined;
    return this.reportFailure(task, address, result.status, result.error ?? 'no reason recorded', planned, { own: ownIfRefused && refused === true });
  }

  /** A turn's result for the run's record, once the chat was told about it (reportTurn). */
  private async reported(task: ScheduleTask, address: ConversationAddress, result: ScheduleRunResult, planned: number): Promise<ScheduleRunResult> {
    const lost = await this.reportTurn(task, address, { result }, planned);
    return lost === undefined ? result : { ...result, error: withNote(lost, result.error) };
  }

  /**
   * A person changed this conversation's model with `/model`. If it is a daily task's topic for
   * today, remember that in the task: the conversation's override lives in memory, so a restart
   * would otherwise let the next run apply the task's model over the person's choice. The value
   * itself is not kept — a `/model` choice does not survive a restart for any conversation — but
   * the task can leave the topic alone for the rest of the day.
   */
  notePersonModel(conversation: ConversationId): void {
    for (const task of this.scheduler.list()) {
      const day = task.daySession;
      if (day?.conversation !== conversation || day.personModel) continue;
      this.store.put({ ...task, daySession: { ...day, personModel: true } });
      console.log(`[schedule] #${task.id}: today's topic was set by hand; the task will leave its model alone`);
    }
  }

  /** Record which topic today's daily runs join — before the turn, so a crash mid-run keeps it. */
  private rememberDay(task: ScheduleTask, day: ScheduleDaySession): void {
    const current = this.store.get(task.id);
    // Removed or edited off this daily topic's scope while opening: do not attach a stale topic.
    if (current && sameDailyTopicScope(task, current)) this.store.put({ ...current, daySession: day });
  }

  /** Forget today's topic, so the next run opens a new one: the one it names is gone or unwritable. */
  private forgetDay(id: string): void {
    const current = this.store.get(id);
    if (!current?.daySession) return;
    const { daySession: _gone, ...rest } = current;
    this.store.put(rest);
  }

  // ─────────────────────────────── helpers ───────────────────────────────

  /**
   * Post the task's card where the change was asked for — the daemon's word, not the agent's — and
   * in the conversation the task posts into.
   *
   * The second copy is the point: a sub-agent rewrote a task's prompt from a conversation the task
   * never talks in, and the conversation that would run the new text at 18:00 saw nothing at all
   * (2026-11-13). Whoever will read the output is told what changed — pause, resume and delete
   * included, since a target that stops, starts or stops for good receiving the task is the one
   * that notices. A manual run posts no card: its output is the run's own.
   *
   * `was` is where the task posted before an edit that moved it: that conversation stops receiving
   * the task, and is told so by the same card, which names where it posts now. `before` is the task
   * the edit started from, which the card is told against: what changed, and only that in full.
   *
   * A target that takes no messages gets no copy and no warning: the conversation the change was
   * made in has the card, and the web UI's page shows the task itself.
   *
   * Answers where it was posted. A change asked for from outside without its topic can have no such
   * place (2026-12-25: a task on `web:main`), and then the one who asked is the only one to tell the person.
   */
  card(conversation: ConversationId | undefined, task: ScheduleTask, verb: TaskCardVerb, was?: ScheduleTarget, before?: ScheduleTask): string[] {
    const locale = localeOf(this.config);
    const platform = this.platforms.get(task.target.platform);
    const card = taskCard(task, verb, this.clock.now(), locale, platform === undefined || canOpenTopic(platform), before, (id) => this.iterates()?.get(id)?.name ?? id);
    const text = cardText(card, locale);
    const lane = conversation !== undefined ? this.registry.laneFor(conversation) : undefined;
    const tried: Destination[] = [];
    const postedIn: string[] = [];
    const postOnce = (to: Destination): void => {
      if (tried.some((p) => p.platform === to.platform && sameAddress(p.address, to.address))) return;
      tried.push(to);
      if (this.outbox.takesCard(to)) postedIn.push(formatTarget(to.platform, to.address));
      void this.outbox.send(task, to, { kind: 'card', what: `${verb} card`, text, card });
    };
    if (lane) postOnce({ platform: lane.platformId, address: lane.address });
    postOnce(destinationOf(task));
    if (was) postOnce({ platform: was.platform, address: was.thread ? { channel: was.channel, thread: was.thread } : { channel: was.channel } });
    return postedIn;
  }

  private newId(): string {
    for (;;) {
      const id = randomBytes(3).toString('hex');
      if (!this.scheduler.get(id) && !this.archive.has(id)) return id;
    }
  }
}

/** A command's end, as its result is written from it. */
interface BashEnd {
  outcome: BashOutcome;
  stamp: string;
  logFile: string | undefined;
}

/** Where a command's result goes, and the conversation there. */
interface BashPlace {
  address: ConversationAddress;
  key?: string;
  ephemeral?: boolean;
  reusedDay?: ScheduleDaySession;
}

/** What of a bash run is known before it is over: whether it woke its conversation or that waits for the agent's host, and `ScheduleRunResult.note`. */
interface BashProgress {
  started: boolean;
  held?: 'first' | 'again';
  note?: string;
  onWakeStart?: () => void;
}

/** Combine an agent's own background task count with waking scheduled commands for the same session. */
export function combineBackgroundTasks(agentLeft: number | undefined, wakingRuns: number): number | undefined {
  return wakingRuns > 0 ? (agentLeft ?? 0) + wakingRuns : agentLeft;
}

/** How a run's row ends: as its command did, or stopped when it threw or a person stopped it. */
function rowState(r: BashRunResult | undefined, stoppedHere: boolean): 'completed' | 'failed' | 'stopped' {
  if (!r || stoppedHere || (r.aborted && !r.lost)) return 'stopped';
  return r.exitCode === 0 && !r.timedOut && !r.spawnError ? 'completed' : 'failed';
}

function targetAddress(task: ScheduleTask): ConversationAddress {
  return task.target.thread ? { channel: task.target.channel, thread: task.target.thread } : { channel: task.target.channel };
}

function destinationOf(task: ScheduleTask): Destination {
  return { platform: task.target.platform, address: targetAddress(task) };
}

/**
 * `--host gateway`: the gateway's own machine, which has no `hosts:` id. The same word `task-agents`
 * prints for an agent that runs there.
 */
export const GATEWAY_MACHINE = 'gateway';

/**
 * Who asked for a change: the conversation it came from, or none for a person on the web UI's page;
 * `external` when a program on the external MCP entrance acted from that conversation.
 */
interface ChangedBy {
  caller?: ConversationId;
  external?: boolean;
}

/** The task as it was written, and where its card was posted (`ScheduleTaskView.carded`). */
interface Committed {
  task: ScheduleTask;
  carded: string[];
}

/** The web UI's page: a person, held to no rule about which machine a command runs on. */
const PERSON: ChangedBy = {};

/** One-line summary of what a task runs, for iteration main-topic audit records. */
function workSummary(task: ScheduleTask): string {
  const raw = task.run.kind === 'bash'
    ? `bash: ${task.run.command}${task.run.host ? ` @${task.run.host}` : ''}`
    : `${task.run.agent}: ${task.run.prompt}`;
  const flat = raw.replace(/\s+/g, ' ').trim();
  return flat.length <= 160 ? flat : `${flat.slice(0, 159)}…`;
}

/** Why assertMayRunOnGateway refused, and the ways out: another machine, or the person on the web UI's page. */
function gatewayBashRefusal(callerHost: string | undefined, hosts: readonly string[], before: ScheduleTask | undefined): string {
  const instead = callerHost
    ? before
      ? `With --host ${callerHost} it runs on this conversation's own machine`
      : `Leave out --host gateway and it runs on ${callerHost}, this conversation's own machine`
    : hosts.length > 0
      ? `Name the machine that should run it with --host (${hosts.join(', ')})`
      : 'No other machine is configured to run it';
  const kept =
    before === undefined
      ? 'Nothing was stored'
      : before.run.kind === 'bash' && before.run.host === undefined
        ? `Nothing was changed; #${before.id}'s time, name, notifications, priority and tags can still be changed from here`
        : 'Nothing was changed';
  return (
    `this command would run on the gateway's own machine, where only a person, or an agent that runs on that machine, may put one. ` +
    `${instead}. If it has to be the gateway's machine, ask the person to ${before ? 'change' : 'add'} the task on the web UI's Scheduled page. ${kept}.`
  );
}

/** A daily session needs a topic opened with no message to hang it on. */
function canOpenTopic(platform: PlatformAdapter): boolean {
  return platform.capabilities.thread === true && platform.capabilities.standaloneThread === true;
}

/** A directory on the gateway's own machine, checked here; the sentence when it is not one. */
async function localDirProblem(dir: string, label: string): Promise<string | undefined> {
  try {
    if ((await fs.promises.stat(dir)).isDirectory()) return undefined;
  } catch {
    // Missing or unreadable: either way the run could not start there.
  }
  return `${label} is not a directory on the gateway's machine; nothing was stored`;
}

function sameAddress(a: ConversationAddress, b: ConversationAddress): boolean {
  return a.channel === b.channel && a.thread === b.thread;
}

/** How long `--host`'s `test -d` may take before the answer is "could not check". */
const DIR_CHECK_TIMEOUT_MS = 15_000;

/**
 * The run's record, or `'timeout'` when the wait runs out first. The timer is cleared either way:
 * a finished run must not keep a ten-minute timer alive in the daemon.
 */
function settledWithin(done: Promise<ScheduleRunRecord | undefined>, waitMs: number): Promise<ScheduleRunRecord | undefined | 'timeout'> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve('timeout'), waitMs);
    void done.then((record) => {
      clearTimeout(timer);
      resolve(record);
    });
  });
}

/** What a run's record says when the model declined it: why, and that running it again is fine. */
export const REFUSED_RUN_ERROR =
  'the model refused this request (stopReason: refusal); nothing failed — run it again or reword the prompt';

function toResult(r: SoloOutcome | { refused: string }): ScheduleRunResult {
  if (typeof r !== 'string') return { status: 'failed', error: r.refused };
  switch (r) {
    case 'ok':
      return { status: 'ok' };
    case 'refused':
      return { status: 'refused', error: REFUSED_RUN_ERROR };
    case 'interrupted':
      return { status: r, error: 'the turn was stopped' };
    case 'failed':
      return { status: r, error: 'the turn failed without a reply' };
    default: {
      const _exhaustive: never = r;
      return { status: 'failed', error: String(_exhaustive) };
    }
  }
}

/**
 * A run's result once its agent reported it failed (`schedule fail`): a turn that ended normally
 * becomes `failed` with the agent's reason; a turn that failed or was stopped keeps its own cause,
 * with the report beside it.
 */
function withReport(result: ScheduleRunResult, reported: string): ScheduleRunResult {
  const said = `reported by the agent: ${reported}`;
  if (result.status === 'ok' || result.status === 'refused') return { ...result, status: 'failed', error: said };
  return { ...result, error: result.error ? `${result.error}; ${said}` : said };
}

/** The last lines of a reply, for `run --wait`: where a prompt run ended, not all of it. */
function lastLines(text: string, lines = 8, chars = 1_000): string {
  const end = text.trimEnd().split('\n').slice(-lines).join('\n');
  return end.length > chars ? `…${end.slice(end.length - chars + 1)}` : end;
}

/** `{ [key]: value }` when value is defined, else `{}` — for optional fields under strict types. */
function optional<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return value === undefined ? {} : ({ [key]: value } as { [P in K]?: V });
}

function warn(what: string, e: unknown): void {
  console.warn(`[schedule] failed to post the ${what}:`, e instanceof Error ? e.message : e);
}

/** A run's error with the note that nobody could be told in front of it, where the record's cap cannot cut it off. */
function withNote(note: string | undefined, error: string): string;
function withNote(note: string | undefined, error: string | undefined): string | undefined;
function withNote(note: string | undefined, error: string | undefined): string | undefined {
  return note !== undefined && error !== undefined ? `${note}; ${error}` : (note ?? error);
}

/**
 * Whether the previous run gave this very reason: the chat was told then, and its topic marked.
 *
 * A task due more often than HOST_WAIT_MS alternates two reasons for as long as its host is away, the
 * run that waited and the ones skipped meanwhile: each is news once, not every time after the other.
 */
function saidLastTime(task: ScheduleTask, why: string | undefined, also?: string): boolean {
  if (why === undefined) return false;
  const same = (error: string | undefined): boolean =>
    error !== undefined && (error === capped(why) || (also !== undefined && error === capped(also)));
  if (same(task.lastRun?.error)) return true;
  const ofOutage = (error: string | undefined): boolean => error === STILL_GOING || (error !== undefined && HOST_OFFLINE_RE.test(error));
  const runs = task.history ?? [];
  const before = runs.findIndex((r) => !ofOutage(r.error));
  return ofOutage(capped(why)) && runs.slice(0, before < 0 ? undefined : before).some((r) => same(r.error));
}

/** `hostAwayText` of a run that was not made, as a record keeps it (in any gateway locale). */
const HOST_OFFLINE_RE = /^(?:host ".+" is offline: |主机 .+ 离线，)/;

/**
 * What a command's end marks failed: the topic its result lands in, and why; and, should no turn run
 * on it after all, the topic opened for that turn. There the notice says what stopped the turn: `noModel`
 * is that run's recorded reason, which reportFailure holds to the last one itself; `refused` is not.
 */
function commandMarks(
  task: ScheduleTask,
  run: Extract<ScheduleTask['run'], { kind: 'bash' }>,
  outcome: BashOutcome,
  at: { opened: boolean; stopped: boolean; woke: boolean },
  locale: Locale
): { result: Pick<Outgoing, 'failed' | 'own'>; unwoken: { noModel: boolean; refused: boolean } } {
  const fails = (woke: boolean): boolean => countsAsFailure(run, { kind: 'command', outcome, stopped: at.stopped, woke });
  const error = bashStatus(outcome, run.timeoutMs, locale).error;
  const also = locale === 'en' ? undefined : bashStatus(outcome, run.timeoutMs, 'en').error;
  const isNews = !saidLastTime(task, error, also);
  const why = isNews && fails(at.woke) ? error : undefined;
  const unwoken = at.opened && fails(false);
  return { result: { own: at.opened, ...optional('failed', why) }, unwoken: { noModel: unwoken, refused: unwoken && isNews } };
}

/** `task` naming `model` where taskModelTarget found the one it named. */
function withTaskModel(task: ScheduleTask, model: string): ScheduleTask {
  if (task.run.kind === 'agent') return task.run.model === model ? task : { ...task, run: { ...task.run, model } };
  const wake = task.run.wake;
  if (!wake || wake.model === model) return task;
  return { ...task, run: { ...task.run, wake: { ...wake, model } } };
}

function taskModelTarget(task: ScheduleTask): { agent: string; model: string } | undefined {
  if (task.run.kind === 'agent' && task.run.model !== undefined) {
    return { agent: task.run.agent, model: task.run.model };
  }
  if (task.run.kind === 'bash' && task.run.wake?.model !== undefined && task.run.wake.agent !== undefined) {
    return { agent: task.run.wake.agent, model: task.run.wake.model };
  }
  return undefined;
}

/** What the log of the run planned for `planned` is called. */
const logStamp = (planned: number): string => new Date(planned).toISOString().replace(/[:.]/g, '-');

function bashRunOutputFields(
  r: Pick<BashRunResult, 'exitCode' | 'tail'>,
  stamp: string,
  logFile: string | undefined
): { exitCode?: number; log?: string; tail?: string } {
  const rawTail = r.tail.replace(/\s+$/, '');
  return {
    ...optional('exitCode', r.exitCode ?? undefined),
    ...optional('log', logFile ? stamp : undefined),
    ...optional('tail', rawTail ? truncateTailUtf8(rawTail) : undefined),
  };
}

function formatCliLogBody(base: ScheduleLogResult, log: string, content: Buffer, bytes: number): ScheduleLogResult {
  if (bytes === 0) {
    return { ...base, log, bytes: 0, note: 'command produced no output' };
  }
  if (bytes > CLI_LOG_MAX_BYTES) {
    let start = bytes - CLI_LOG_MAX_BYTES;
    while (start < bytes && (content[start]! & 0xc0) === 0x80) start++;
    const shown = content.subarray(start);
    return {
      ...base,
      log,
      bytes,
      truncated: true,
      content: shown.toString('utf8'),
      note: `output truncated to the last ${shown.length} of ${bytes} bytes`,
    };
  }
  return { ...base, log, bytes, content: content.toString('utf8') };
}

function isMissedPausedOneShot(task: ScheduleTask, now: number): boolean {
  return task.state === 'paused' && 'at' in task.when && task.when.at <= now;
}
