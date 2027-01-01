import { Readable, Writable } from 'node:stream';
import { client, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import type {
  ActiveSession,
  ClientConnection,
  ClientContext,
  ContentBlock,
  CreateElicitationRequest,
  CreateElicitationResponse,
  InitializeResponse,
  McpServer,
  PromptResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionModeState,
  SessionUpdate,
} from '@agentclientprotocol/sdk';
import type { BackgroundTaskOutput, BackgroundTasksView, PermissionAnswer, SessionOption, SteerOutcome } from '../types.js';
import type { AgentDef, Config, PermissionLevel } from '../config/schema.js';
import type { HarnessQuota } from './harness/profile.js';
import { findAgent } from '../config/schema.js';
import { callerToolsFor } from '../config/mcp-callers.js';
import { localeOf, type Locale } from '../core/i18n/index.js';
import { formatPluginToolName } from '../ipc/plugin-tool-schema.js';
import { tRuntime } from '../core/i18n/runtime.js';
import { asksPerson } from '../core/permission-levels.js';
import type {
  AgentFactory,
  AgentSession,
  AgentStreamHandlers,
  EffortSelector,
  FollowUpSink,
  HandedOverAgent,
  ModelSelector,
  ReclaimState,
  RunTurnInput,
  SessionMemory,
  SessionModeSelector,
} from './agent.js';
import { asUndelivered, ForkRefused, SideQuestionDropped, SideQuestionRefused, TurnFailure, turnFactsOf } from './agent.js';
import { createHash } from 'node:crypto';
import { forkInto, forkRefusal, type ForkPoint } from './acp-fork.js';
import { relayCompactions } from './acp-compaction.js';
import { relayElicitations } from './acp-elicitation.js';
import { ACP_QUOTA_STATUS_METHOD, acpQuotaPools, relayQuotaUpdates } from './acp-quota.js';
import { agentOf, endAllRuns, readSubagentStamp, relayNativeSubagents, type SubagentRun } from './acp-native-subagents.js';
import {
  ASYNC_TASK_STOP_METHOD,
  isStopAcknowledgement,
  readAsyncTaskStamp,
  relayAsyncTasks,
} from './acp-async-tasks.js';
import { BackgroundTaskBoard, type AsyncTaskEvent, type BackgroundTaskBoardSnapshot } from '../core/background-tasks.js';
import { RemoteChild, type RemoteHost } from '../remote/host.js';
import { harnessRelay, openAgentRelay } from './relay.js';
import { RpcLedger, type RpcLedgerState } from './acp-rpc-ledger.js';
import { TurnMeter, type PromptEnd, type TurnMeterState } from './turn-meter.js';
import { readOutputTail } from './background-task-output.js';
import { workspaceFor } from './workspace.js';
import {
  askOnFork,
  forkSupportOf,
  NO_FORK,
  sideQuestionRefusal,
  sideQuestionWaits,
  type ForkSupport,
  type SideAskHandle,
} from './acp-side-question.js';
import { steeringModeOf, type SteeringMode } from './acp-steering.js';
import {
  describeSessionFailure,
  failureReasonOf,
  readPromptErrorFailure,
  readSessionFailure,
} from './session-failure.js';
import {
  killChildProcess,
  resolveConversationCwd,
  sessionDirectory,
  trimReason,
  watchRemoteLink,
  type AgentChild,
} from './agent-common.js';
import { PreLaunchCancelled, runPreLaunchHook } from './agent-hooks.js';
import { permissionLevelOf } from './config-reload.js';
import { remoteHosts } from './remote-hosts.js';
import { agyTurnWatch, agyWindow } from './agy-acp.js';
import { createQuotaHub, type QuotaHub } from './quota-hub.js';
import { hasQuotaSource } from './quota-meter.js';
import { SessionQuota } from './session-quota.js';
import {
  adoptAcpChild,
  AgyMeterHelper,
  announceSessionFailure,
  authRequiredFailure,
  buildTurnPromptInput,
  clientCapabilitiesFor,
  createSteerHandler,
  createTurnPromptDriver,
  type TurnPromptDriver,
  isAuthRequired,
  isNotSentRpcError,
  launchAcpChild,
  NATIVE_TOOLS_SERVER,
  placeOnHost,
  promptBlocks,
  reconnectBlocks,
  settlesFoldedPrompts,
  startupFailure,
  startupSlot,
  StartupTimeout,
  watchForFoldedPrompt,
  watchHarnessLog,
  type StartupProgress,
} from './agent-acp-harness.js';
import { type AgentProvision, provisionsFor } from './provision.js';
import {
  AcpOptionState,
  reportedModes,
} from './agent-acp-options.js';
import { HARNESS_PROFILES } from './harness/index.js';
import {
  AgentUnreachable,
  canPickUp,
  isAgentAnswer,
  NO_RESUME,
  promptFailed,
  promptGoes,
  readResumeSupport,
  Redialer,
  RECONNECT_INIT_TIMEOUT_MS,
  type OutageKind,
  type RedialTiming,
  type ResumeSupport,
} from './agent-reconnect.js';
import {
  decidePermission,
  failIfRefused,
  flushPendingTools,
  hasOpenToolCall,
  isRenderableUpdate,
  isReplayHeld,
  isResultUsage,
  nativeMcpToolOf,
  parseFormElicitation,
  permissionRequestOf,
  permissionResponse,
  toolCommandOf,
  trackVisibleOutput,
  translateUpdate,
  withdrawalOf,
  type TurnState,
} from './agent-acp-translate.js';

// Re-export split submodules so every existing caller and test import path stays unchanged.
export {
  acpMcpServers, FOLDED_PROMPT_GRACE_MS, isCursorAgent, NATIVE_TOOLS_SERVER, promptBlocks,
  remoteMcpServers, resolveHarness, startupFailureMessage, type StartupProgress,
} from './agent-acp-harness.js';
export {
  applyEffortPreference, applyModelPreference, applyPermissionLevel, applyPinnedOptions,
  customOptionsOf, effortSelectorOf, liveEffortName,
  liveModelName, modeControlOf, permissionModesOf, type ModeControl, type ModeState,
} from './agent-acp-options.js';
export {
  autonomousResultOrigin, decidePermission, isResultUsage, parseFormElicitation, PERMISSION_DECLINED_CODE,
  nativeMcpToolOf, permissionRequestOf, permissionResponse, toolLabel, translateUpdate, type TurnState,
} from './agent-acp-translate.js';

/**
 * AgentFactory's ACP (Agent Client Protocol) implementation on the official @agentclientprotocol/sdk.
 *
 * fleetherd daemon = ACP "client/host". Each (conversationId, agentId) spawns a resident ACP agent
 * child, translating ACP `session/update` notifications back to `AgentStreamHandlers`.
 *
 * Responsibility split:
 * - `agent-acp-harness.ts`: launch resolution, MCP wiring, startup diagnostics, and harness quirks.
 * - `agent-acp-options.ts`: model / effort / mode / custom options state & normalization.
 * - `agent-acp-translate.ts`: pure `session/update`, permission, and elicitation translation.
 * - `agent-acp.ts` (this file): factory, session lifecycle, pump, watchdogs, and permission answering.
 */

/** ACP protocol version: taken from the installed SDK's PROTOCOL_VERSION, auto-aligning on upgrade. */
const ACP_PROTOCOL_VERSION = PROTOCOL_VERSION;

/** Max wait for initialize + session/new after spawn; on timeout, treat spawn as failed instead of hanging. */
const START_TIMEOUT_MS = 30_000;

/** How long a connect agent's teardown waits for the `session/cancel` before it to be written. */
const CANCEL_FLUSH_MS = 1_000;

/**
 * How long a burst of out-of-turn output may stay silent before it is sealed and decorated.
 * A generous backstop behind `FOLLOW_UP_SEAL_GRACE_MS` so long background tool calls aren't split.
 */
export const FOLLOW_UP_QUIET_MS = 180_000;

/**
 * Grace period after the harness reports a completed result before a burst of out-of-turn output
 * is sealed and decorated (shortens `FOLLOW_UP_QUIET_MS` without fragmenting per-snapshot cost).
 */
export const FOLLOW_UP_SEAL_GRACE_MS = 1_500;

/**
 * Consecutive queue rejections the reader tolerates before tearing down the connection.
 * A failed prompt rejects once; a closed connection rejects forever (~1s bound before teardown).
 */
const MAX_QUEUE_REJECTIONS = 20;
const QUEUE_REJECT_BACKOFF_MS = 50;

/**
 * Extra silence a turn is allowed, as a multiple of `turnTimeoutMs`, while the harness has an
 * unfinished tool call open (Claude Code's Bash tool allows up to 600s, matching the default
 * watchdog; granted once per silence stretch so the ceiling stays finite at 30 minutes).
 */
export const TOOL_SILENCE_FACTOR = 2;

/**
 * How long a turn may run on after `/stop`'s `session/cancel` before its child is ended for it.
 * `session/cancel` is a cooperative notification; past this deadline a resumable child is ended
 * (`/kill`'s remedy) so the next message resumes via `session/load`.
 */
export const STOP_GRACE_MS = 20_000;

/** How long a requested task stop's acknowledgement line is watched for (see isStopAcknowledgement). */
const STOP_ACK_WAIT_MS = 15_000;

/**
 * How long after a background task ends, with no turn running, the harness is taken to be about to
 * answer it: Claude Code wakes the model with a task-notification when one completes or fails (not
 * when it is stopped), and until that reply renders nothing else says work is under way.
 */
export const TASK_WAKE_GRACE_MS = 60_000;

/** Thrown by the per-turn silence watchdog so runTurn can reap the hung subprocess before rethrowing. */
class TurnTimeoutError extends TurnFailure {
  constructor(message: string) {
    super(message, 'hung');
  }
}

export interface AcpFactoryOptions {
  /** Provisions delivered to each agent's machine on spawn (assembled by commands/start.ts). */
  provisions: readonly AgentProvision[];
  /** Replaces each harness's own quota source (HarnessProfile.quota) — for tests. */
  harnessQuota?: (def: AgentDef) => HarnessQuota | undefined;
  /** How long a lost agent is tried again, and how often (agent-reconnect.ts); for the tests. */
  redial?: RedialTiming;
  /** What the follow-up seal, the `/stop` grace and the silence watchdog wait on; for the tests. */
  clock?: AcpClock;
}

export interface AcpClock {
  /** Run `fn` after `ms`; returns its cancel. */
  schedule(fn: () => void, ms: number): () => void;
}

const REAL_CLOCK: AcpClock = {
  schedule: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  },
};

export function createAcpAgentFactory(
  cfg: Config,
  socketPath: string,
  store: SessionMemory | undefined,
  opts: AcpFactoryOptions
): AgentFactory {
  const sessions = new Map<string, AgentSession>();
  const turnTimeoutMs = cfg.session.turnTimeoutMs;
  const locale = localeOf(cfg);
  // One reading per quota source for the whole gateway, whichever conversation asked (quota-hub.ts).
  const quota = createQuotaHub({ harnessQuota: opts.harnessQuota });

  return {
    quota,
    getOrCreate(sessionId: string, agentId: string): AgentSession {
      let s = sessions.get(sessionId);
      if (!s) {
        const def = findAgent(cfg, agentId);
        if (!def) throw new Error(`unknown agent id: ${agentId} (check the routing and agents config)`);
        s = new AcpSession(
          def,
          () => permissionLevelOf(cfg, agentId),
          socketPath,
          sessionId,
          turnTimeoutMs,
          opts.provisions,
          store,
          hasQuotaSource(def) ? quota : undefined,
          opts.redial,
          locale,
          opts.clock,
          () => cfg.projectInstructions,
          () => callerToolsFor(def.id, cfg.mcp)
        );
        sessions.set(sessionId, s);
      }
      return s;
    },
    peek(sessionId: string): AgentSession | undefined {
      return sessions.get(sessionId);
    },
    dispose(sessionId: string): void {
      const s = sessions.get(sessionId);
      if (!s) return;
      s.dispose();
      sessions.delete(sessionId);
    },
    handOver(sessionId: string): HandedOverAgent | undefined {
      const s = sessions.get(sessionId);
      const handed = s instanceof AcpSession ? s.handOver() : undefined;
      if (handed) sessions.delete(sessionId);
      return handed;
    },
    takeBack(sessionId: string, agentId: string, handed: HandedOverAgent): boolean {
      const def = findAgent(cfg, agentId);
      if (!def || sessions.has(sessionId)) return false;
      if (!isReadableHandedOverAcp(handed.state)) {
        console.warn(`[handover] ${sessionId}: could not read handed-over state; starting fresh`);
        return false;
      }
      const redefined = agentFingerprint(def) !== handed.def;
      if (redefined && !worthFinishing(def, handed)) {
        console.log(`[handover] ${sessionId}: "${agentId}" was redefined during the restart; its process is not taken back`);
        return false;
      }
      const host = remoteHosts.get(handed.hostId);
      const child = host?.takeBack(handed.childId);
      if (!host || !child || child.exitCode !== null || child.signalCode !== null) return false;
      const s = new AcpSession(
        def,
        () => permissionLevelOf(cfg, agentId),
        socketPath,
        sessionId,
        turnTimeoutMs,
        opts.provisions,
        store,
        hasQuotaSource(def) ? quota : undefined,
        opts.redial,
        locale,
        opts.clock,
        () => cfg.projectInstructions,
        () => callerToolsFor(def.id, cfg.mcp)
      );
      try {
        s.takeBack(handed.state as unknown as HandedOverAcp, child, host, redefined ? handed.def : undefined);
      } catch (e) {
        s.dispose();
        child.kill();
        console.warn(`[handover] ${sessionId}: could not read handed-over state (${(e as Error).message}); starting fresh`);
        return false;
      }
      sessions.set(sessionId, s);
      return true;
    },
    async rewindInPlace(
      conversationId: string,
      agentId: string,
      input: { sessionId: string; sessionToken: string; forkPoint: ForkPoint; canCommit?: () => boolean }
    ): Promise<void> {
      const def = findAgent(cfg, agentId);
      if (!def) throw new Error(`unknown agent id: ${agentId} (check the routing and agents config)`);
      const candidate = new AcpSession(
        def,
        () => permissionLevelOf(cfg, agentId),
        socketPath,
        conversationId,
        turnTimeoutMs,
        opts.provisions,
        store,
        hasQuotaSource(def) ? quota : undefined,
        opts.redial,
        locale,
        opts.clock,
        () => cfg.projectInstructions,
        () => callerToolsFor(def.id, cfg.mcp)
      );
      try {
        await candidate.forkFrom(input);
        if (input.canCommit && !input.canCommit()) {
          throw new ForkRefused('Rewind aborted: conversation became busy while rewinding.');
        }
      } catch (e) {
        candidate.dispose();
        throw e;
      }
      const previous = sessions.get(conversationId);
      sessions.set(conversationId, candidate);
      previous?.dispose();
    },
  };
}

class AcpSession implements AgentSession {
  readonly conversationId: string;
  private cwd: string;

  /** Lazily-started connection handles; established on first turn, closed on dispose. */
  private proc: AgentChild | undefined;
  private conn: ClientConnection | undefined;
  private active: ActiveSession | undefined;
  /** Aborted once that process is gone: nobody is left to take the answer to what it asked. Handed over, it is not. */
  private gone: AbortController | undefined;
  /** The last `session/cancel` sent, until it is written: a connect agent's teardown waits for it. */
  private cancelSent: Promise<void> | undefined;
  private pump: Promise<void> | undefined;

  /** Active turn state and pump callbacks; undefined between turns. */
  private turnState: TurnState | undefined;
  private onTurnUpdate: ((update: SessionUpdate) => void) | undefined;
  private endTurnWait: ((response?: PromptResponse) => void) | undefined;

  /** Out-of-turn follow-up rendering state. */
  private followUpSink: FollowUpSink | undefined;
  private followUpState: { state: TurnState; sink: FollowUpSink } | undefined;
  private cancelFollowUpQuiet: (() => void) | undefined;
  private burstRendering = false;

  /** Shared in-flight startup promise and preLaunch hook abort controller. */
  private starting: Promise<void> | undefined;
  private launchHook: AbortController | undefined;

  /** Lifecycle / abort / user-wait flags. */
  private aborting = false;
  private disposed = false;
  private awaitingUser = 0;

  /** Cancel wreckage & session/load replay gate. */
  private cancelledTools = new Set<string>();
  private promptedYet = false;
  private replayFence: Promise<void> | undefined;
  private releaseReplayFence: (() => void) | undefined;
  private replayPending = false;

  /** Binary-level capabilities learned from `initialize` (kept across child rebuilds). */
  private loadSessionSupported = false;
  private resume: ResumeSupport = NO_RESUME;
  private steeringMode: SteeringMode = 'none';
  /** The agent ends a prompt folded into a cycle of its own by itself (settlesFoldedPrompts). */
  private settlesFolded = false;
  private imagePrompts = false;
  private embeddedContext = false;
  private forkSupport: ForkSupport = NO_FORK;
  private forkKnown = false;
  private forkSeed: { sessionId: string; forkPoint?: ForkPoint; canCommit?: () => boolean } | undefined;

  /** Active `/btw` side questions, keyed by fork session id. */
  private readonly sideAsks = new Map<string, SideAskHandle>();
  /** `/btw`s waiting for the running turn to end (sideQuestionWaits): woken at its end, dropped by `/stop` or dispose. */
  private readonly queuedAsks = new Set<{ wake(): void; drop(e: SideQuestionDropped): void }>();
  /** Session-scoped subagent names (background subagents outlive the turn that spawned them). */
  private readonly subagentNames = new Map<string, string>();
  /** The harness's subagents by session id (acp-native-subagents.ts); outlives the child, like their names. */
  private readonly subagentRuns = new Map<string, SubagentRun>();
  /** What it uses, turn by turn (onTurnUsage); outlives the child, like the session it counts. */
  private readonly meter = new TurnMeter();
  /** The definition its process was started by, when a restart found it changed since (takeBack). */
  private startedAs: string | undefined;

  /** Background tasks the harness reports (AIR asyncTasks): session-scoped, never cleared with a turn. */
  private readonly tasks = new BackgroundTaskBoard();
  private tasksListener: ((view: BackgroundTasksView) => void) | undefined;
  /** Stops asked for whose acknowledgement line has not been held back yet. */
  private readonly stopAcks = new Set<symbol>();
  /** Until when (epoch ms) a background task that just ended is waiting on the harness's reply. */
  private wakeBy = 0;
  /** When the agent last sent anything (epoch ms), for workingAlone. */
  private heardAt = 0;
  /** Ends holdRunning, while it holds; and what ends it by itself. */
  private releaseRunning: (() => void) | undefined;
  private cancelRunningLimit: (() => void) | undefined;

  /** Ends the line of a compaction still reported as running, if the agent goes away during it. */
  private cancelCompaction: (() => void) | undefined;

  /** Mid-turn steering & stop coordination. */
  private joinTurn: ((blocks: ContentBlock[]) => Promise<SteerOutcome>) | undefined;
  private promptSent: Promise<void> | undefined;
  private joinedStillQueued: (() => boolean) | undefined;
  private endChildAfterStop = false;
  private turnStopped: (() => void) | undefined;
  private stoppedWhileStarting = false;
  /** Trips on `/stop` or dispose: ends a wait to redial a lost agent (agent-reconnect.ts). */
  private stopRedial: AbortController | undefined;
  private readonly stopGraceMs: number;

  /** Composed collaborators for options/modes, agy's context metering and the quota. */
  private readonly options: AcpOptionState;
  private readonly agyMeter: AgyMeterHelper;
  private readonly quota: SessionQuota;
  /** Set when `initialize` advertised `agentCapabilities.quota` (observed on the wire by `relayQuotaUpdates`). */
  private acpQuotaSupported = false;
  private disposeRelay: (() => void) | undefined;
  /** Its relay's header-watcher tag, which the agent's environment names (relay.ts openAgentRelay). */
  private relayTag: string | undefined;
  /** Request ids on the wire (acp-rpc-ledger.ts): what lets a turn cross a gateway restart. */
  private ledger = new RpcLedger();
  /** Let go of mid-turn by a restart: the turn is the next process's now, so this one's never ends. */
  private handedOff = false;
  /** A turn taken back from the previous process that has not started here yet: asks wait for it. */
  private takeover: { ready: Promise<void>; release: () => void } | undefined;
  /** Lets those asks go once the turn taken over is this session's turn (runStartedTurn). */
  private releaseTakeoverAsks: (() => void) | undefined;
  /** Handed over while a `/stop` was waiting for the agent: the turn taken over is stopped again here. */
  private stopOnTakeover = false;
  /** A turn is running whose prompt has not gone to the agent yet (letGoOfTurnStart). */
  private notYetPrompted = false;
  private startHandlers: AgentStreamHandlers | undefined;

  constructor(
    /** As the config had it when this session was created: a reload does not reach it. */
    private readonly def: AgentDef,
    /** The one field of it that is followed (config-reload.ts permissionLevelOf); never read `def`'s own. */
    private readonly permissionLevel: () => PermissionLevel | undefined,
    private readonly socketPath: string,
    conversationId: string,
    private readonly turnTimeoutMs: number,
    private readonly provisions: readonly AgentProvision[],
    private readonly store?: SessionMemory,
    quota?: QuotaHub,
    private readonly redialTiming?: RedialTiming,
    private readonly locale: Locale = 'en',
    private readonly clock: AcpClock = REAL_CLOCK,
    private readonly projectInstructions?: () => readonly string[] | undefined,
    private readonly externalTools: () => ReadonlySet<string> = () => new Set()
  ) {
    this.conversationId = conversationId;
    this.cwd = resolveConversationCwd(def, conversationId, store);
    this.stopGraceMs = turnTimeoutMs > 0 ? Math.min(STOP_GRACE_MS, turnTimeoutMs / 2) : STOP_GRACE_MS;
    this.options = new AcpOptionState(def, conversationId, store, permissionLevel);
    this.agyMeter = new AgyMeterHelper(def, conversationId, this.options, () => this.disposed, () => this.active?.sessionId);
    this.quota = new SessionQuota(def, conversationId, this.options, quota, () => this.disposed);
  }

  // ───────────────────────── Elicitation & permission answering ─────────────────────────

  /**
   * Answer an ACP `elicitation/create`: put the agent's question to the user and block until they
   * pick, or the agent takes it back or goes away. Anything unrenderable (no turn open, url mode, no
   * options) is cancelled honestly.
   */
  private async answerElicitation(params: CreateElicitationRequest, withdrawn: AbortSignal): Promise<CreateElicitationResponse> {
    if (this.takeover) await this.takeover.ready;
    const side = this.sideAsks.get((params as { sessionId?: string }).sessionId ?? '');
    const ask = side ? side.state.handlers.onElicit : this.turnState?.handlers.onElicit;
    if (!ask) {
      console.warn(`[acp] ${this.conversationId}: elicitation arrived with no turn to ask in; cancelling`);
      return { action: 'cancel' };
    }
    const parsed = parseFormElicitation(params);
    if (!parsed) {
      console.warn(`[acp] ${this.conversationId}: cannot render this elicitation (mode=${params.mode}); cancelling`);
      return { action: 'cancel' };
    }
    this.awaitingUser++;
    try {
      const answer = await ask(parsed, withdrawn);
      if (withdrawn.aborted) console.log(`[acp] ${this.conversationId}: its question needs no answer any more: ${whyWithdrawn(withdrawn)}`);
      return answer.action === 'accept'
        ? { action: 'accept', content: answer.content }
        : { action: answer.action };
    } catch (e) {
      console.error(`[acp] ${this.conversationId}: failed to put an elicitation to the user:`, e instanceof Error ? e.message : e);
      return { action: 'cancel' };
    } finally {
      this.awaitingUser--;
    }
  }

  /**
   * Answer an ACP `session/request_permission` (Security invariant #1): approve under a level that
   * does not ask, or put it to the user under `plan` / `ask` / `edits`. A failure to ask, an unanswered
   * request and one whose agent took it back or went away are always declined, never approved.
   */
  private async answerPermission(params: RequestPermissionRequest, withdrawn: AbortSignal): Promise<RequestPermissionResponse> {
    if (!asksPerson(this.permissionLevel()) || this.isBoundPluginTool(params)) return decidePermission(params);
    // Asked between a restart and the turn it belongs to starting here: there is nobody to ask yet.
    if (this.takeover) await this.takeover.ready;
    const ask = (this.sideAsks.get(params.sessionId)?.state ?? this.turnState ?? this.followUp(false))?.handlers.onPermission;
    const request = permissionRequestOf(params);
    let answer: PermissionAnswer;
    if (!ask) {
      answer = { kind: 'unavailable', why: 'no chat to ask in' };
    } else {
      this.awaitingUser++;
      try {
        answer = await ask(request, withdrawn);
      } finally {
        this.awaitingUser--;
      }
    }
    if (withdrawn.aborted) answer = { kind: 'cancelled' };
    const became = withdrawn.aborted ? whyWithdrawn(withdrawn) : answer.kind;
    console.log(`[acp] ${this.conversationId}: permission for ${JSON.stringify(request.title)} → ${became}`);
    return permissionResponse(params, answer);
  }

  // Tools explicitly bound to a plugin-managed topic route solely to that owning plugin; auto-allow
  // avoids human prompts in unattended plugin sessions while keeping Security Invariant #1 for all others.
  private isBoundPluginTool(params: RequestPermissionRequest): boolean {
    const managed = this.store?.managedOf?.(this.conversationId);
    if (!managed?.tools?.length) return false;
    const tool = nativeMcpToolOf(params, NATIVE_TOOLS_SERVER);
    if (!tool) return false;
    return managed.tools.some((name) => formatPluginToolName(managed.pluginId, name) === tool);
  }

  // ───────────────────────── Replay fence, handles & teardown ─────────────────────────

  private armReplayFence(): void {
    this.replayPending = true;
    this.replayFence = new Promise<void>((resolve) => {
      this.releaseReplayFence = resolve;
    });
  }

  private clearReplayFence(): void {
    this.replayPending = false;
    this.releaseReplayFence?.();
    this.releaseReplayFence = undefined;
    this.replayFence = undefined;
  }

  private openPromptWindow(): () => void {
    let release: () => void = () => {};
    const sent = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.promptSent = sent;
    return () => {
      release();
      if (this.promptSent === sent) this.promptSent = undefined;
    };
  }

  private blocksOf(input: Pick<RunTurnInput, 'prompt' | 'images' | 'files'>): ContentBlock[] {
    if (input.images?.length && !this.imagePrompts) {
      console.log(
        `[acp] ${this.conversationId}: "${this.def.id}" does not take pictures in a prompt (initialize: promptCapabilities.image is not true); ${input.images.length} go by path only`
      );
    }
    return promptBlocks(input, this.imagePrompts, this.embeddedContext);
  }

  private resetHandles(): void {
    this.proc = undefined;
    this.conn = undefined;
    this.active = undefined;
    this.pump = undefined;
    this.gone?.abort(AGENT_GONE);
    this.gone = undefined;
    this.disposeRelay?.();
    this.disposeRelay = undefined;
    this.cancelCompaction?.();
    void this.closeFollowUp('stopped');
    this.letGoRunning();
    this.promptedYet = false;
    this.clearReplayFence();
    this.options.resetChild();
    this.stopAcks.clear();
    this.wakeBy = 0;
    this.startedAs = undefined;
    // The tasks lived in the child; with it gone, none of them runs.
    endAllRuns(this.subagentRuns);
    if (this.tasks.endAll(Date.now())) this.tasksChanged();
  }

  private canResume(): boolean {
    return this.loadSessionSupported && !!this.store?.agentSession(this.conversationId, this.def.id);
  }

  private disposeChild(): void {
    this.aborting = true;
    this.teardown();
  }

  private teardown(): void {
    this.launchHook?.abort();
    this.disposeRelay?.();
    this.disposeRelay = undefined;
    const child = this.proc;
    const [session, connection, cancel] = [this.active, this.conn, this.cancelSent];
    this.cancelSent = undefined;
    const close = (): void => {
      try {
        session?.dispose();
        connection?.close();
      } catch (e) {
        console.debug('[acp] teardown: ignoring error while closing connection:', e instanceof Error ? e.message : e);
      }
      if (child) killChildProcess(child);
    };
    if (this.def.connect && cancel) {
      void Promise.race([cancel, new Promise<void>((r) => setTimeout(r, CANCEL_FLUSH_MS).unref())]).then(close);
    } else {
      close();
    }
    this.resetHandles();
  }

  // ───────────────────────── Startup & session opening ─────────────────────────

  private async ensureStarted(sessionToken: string, topic?: string, initTimeoutMs?: number): Promise<void> {
    if (this.active) return;
    this.starting ??= (async () => {
      // An idle reclaim and `/kill` dispose the session but keep it: from here on it is in use again.
      this.disposed = false;
      const slot = startupSlot(remoteHosts.hostFor(this.def)?.id ?? 'local');
      await slot.acquire();
      try {
        await this.startSession(sessionToken, topic, initTimeoutMs);
      } finally {
        slot.release();
      }
    })().finally(() => {
      this.starting = undefined;
    });
    await this.starting;
  }

  private async runPreLaunchIfConfigured(): Promise<void> {
    if (!this.def.hooks?.preLaunch) return;
    const hook = new AbortController();
    this.launchHook = hook;
    try {
      await runPreLaunchHook(this.def, { cwd: this.cwd, signal: hook.signal });
    } finally {
      if (this.launchHook === hook) this.launchHook = undefined;
    }
  }

  private async startAsFork(
    ctx: ClientContext,
    seed: { sessionId: string; forkPoint?: ForkPoint; canCommit?: () => boolean },
    mcpServers: () => McpServer[],
    progress: StartupProgress
  ): Promise<void> {
    const { sessionId: sourceId, forkPoint } = seed;
    const refusal = forkRefusal(this.def.id, this.forkSupport);
    if (refusal) throw new ForkRefused(refusal);
    const forked = await forkInto(ctx, {
      sourceId,
      cwd: this.cwd,
      mcpServers: mcpServers(),
      support: this.forkSupport,
      ...(forkPoint ? { forkPoint } : {}),
      onStep: (step) => {
        progress.step = step;
      },
    });
    this.active = forked.session;
    this.options.captureOpened(forked.configOptions, forked.modes);
    this.armReplayFence();
    console.log(`[acp] ${this.conversationId}: started as a fork of ${sourceId} (${forked.session.sessionId})`);
    progress.step = 'session/set_config_option';
    await this.options.reapplyPreferences(ctx, forked.session.sessionId, this.options.initialModelHint());
    if (seed.canCommit && !seed.canCommit()) {
      throw new ForkRefused('Rewind aborted: conversation became busy while rewinding.');
    }
    this.store?.setAgentSession(this.conversationId, this.def.id, forked.session.sessionId);
  }

  private async resumeStoredSession(
    ctx: ClientContext,
    persistedId: string,
    mcpServers: () => McpServer[],
    progress: StartupProgress
  ): Promise<boolean> {
    const attach = (
      ctx as unknown as { attachSession(r: { sessionId: string }): ActiveSession }
    ).attachSession.bind(ctx);
    const resumed = attach({ sessionId: persistedId });
    try {
      progress.step = 'session/load';
      const loaded = await ctx.request('session/load', {
        sessionId: persistedId,
        cwd: this.cwd,
        mcpServers: mcpServers(),
      });
      this.active = resumed;
      this.options.captureOpened(loaded?.configOptions, reportedModes(loaded));
      this.armReplayFence();
      console.log(`[acp] resumed persisted session for "${this.def.id}" (${persistedId})`);
      await this.options.reapplyPreferences(ctx, persistedId, this.options.modelAfterLoad());
      return true;
    } catch (err) {
      resumed.dispose();
      console.warn(
        `[acp] session/load failed for "${this.def.id}" (${persistedId}); starting a fresh session:`,
        err instanceof Error ? err.message : err
      );
      return false;
    }
  }

  private async createNewSession(
    ctx: ClientContext,
    initResult: InitializeResponse,
    mcpServers: () => McpServer[],
    progress: StartupProgress
  ): Promise<void> {
    const hint = this.options.initialModelHint();
    try {
      progress.step = 'session/new';
      const session = await ctx
        .buildSession({
          cwd: this.cwd,
          mcpServers: mcpServers(),
          ...(hint
            ? {
                _meta: {
                  model: HARNESS_PROFILES[this.def.harness].encodeModelWire?.(hint) ?? hint,
                },
              }
            : {}),
        })
        .start();
      this.active = session;
      this.meter.sessionOpened(session.sessionId);
      this.options.captureOpened(session.newSessionResponse?.configOptions, reportedModes(session.newSessionResponse));
      progress.step = 'session/set_config_option';
      await this.options.reapplyPreferences(ctx, session.sessionId, hint);
      this.store?.setAgentSession(this.conversationId, this.def.id, session.sessionId);
    } catch (err) {
      if (isAuthRequired(err)) {
        throw authRequiredFailure(this.def, initResult);
      }
      throw err;
    }
  }

  private async initializeAndOpen(
    ctx: ClientContext,
    initExtra: { _meta?: Record<string, unknown> },
    mcpServers: () => McpServer[],
    progress: StartupProgress,
    onInitialized?: () => void
  ): Promise<void> {
    const initResult = await ctx.request('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: clientCapabilitiesFor(this.def),
      ...initExtra,
    });
    progress.answered = true;
    onInitialized?.();
    this.loadSessionSupported = initResult.agentCapabilities?.loadSession === true;
    this.resume = readResumeSupport(initResult.agentCapabilities);
    this.steeringMode = steeringModeOf(initResult, Boolean(HARNESS_PROFILES[this.def.harness].takesPromptMidTurn));
    this.settlesFolded = settlesFoldedPrompts(initResult.agentInfo);
    this.imagePrompts = initResult.agentCapabilities?.promptCapabilities?.image === true;
    this.embeddedContext = initResult.agentCapabilities?.promptCapabilities?.embeddedContext === true;
    [this.forkSupport, this.forkKnown] = [forkSupportOf(initResult), true];
    if (this.acpQuotaSupported && !this.def.quotaCommand) {
      void ctx
        .request(ACP_QUOTA_STATUS_METHOD, {})
        .then((res) => {
          const pools = acpQuotaPools(res);
          if (pools.length > 0) this.quota.record(pools);
        })
        .catch(() => {});
    }

    if (this.forkSeed !== undefined) {
      return this.startAsFork(ctx, this.forkSeed, mcpServers, progress);
    }
    const persistedId = this.store?.agentSession(this.conversationId, this.def.id);
    if (persistedId && this.loadSessionSupported) {
      const resumed = await this.resumeStoredSession(ctx, persistedId, mcpServers, progress);
      if (resumed) return;
    }
    await this.createNewSession(ctx, initResult, mcpServers, progress);
  }

  private async startSession(sessionToken: string, topic?: string, initTimeoutMs?: number): Promise<void> {
    if (this.active) return;

    const { cwd, owned } = sessionDirectory(this.def, this.conversationId, this.store);
    this.cwd = cwd;
    const provisions = provisionsFor(this.def, this.provisions);
    const placed = await placeOnHost(this.def, this.cwd, provisions, owned);
    if (placed) this.cwd = placed.cwd;
    const place = placed?.place;

    await this.runPreLaunchIfConfigured();

    const { command, args, initExtra, child, mcpServers, disposeRelay, relayTag } = await launchAcpChild({
      def: this.def,
      cwd: this.cwd,
      socketPath: this.socketPath,
      sessionToken,
      place,
      topic,
      projectInstructions: this.projectInstructions?.(),
      provisions,
      tools: this.externalTools(),
      onRelayHeaders: this.def.quotaAccountHeader ? (h) => this.quota.observeRelayHeaders(h) : undefined,
    });
    this.disposeRelay = disposeRelay;
    this.relayTag = relayTag;
    const { connection, spawnError, stderrTail } = this.connectChild(child);

    let timedOutMs = START_TIMEOUT_MS;
    const progress: StartupProgress = { answered: false, step: 'initialize' };
    try {
      await this.raceStartup(connection.agent, initExtra, mcpServers, progress, initTimeoutMs, (ms) => {
        timedOutMs = ms;
      });
    } catch (err) {
      // Not disposeChild: `aborting` reads as a person's `/stop`, and the turn would end as if it had one.
      this.teardown();
      throw this.classifyStartFailure(err, {
        spawnError: spawnError(),
        host: place?.host.id,
        launch: `${command} ${args.join(' ')}`.trim(),
        progress,
        stderr: stderrTail(),
        timeoutMs: timedOutMs,
        connectionAborted: connection.signal.aborted,
        retrySilentInit: initTimeoutMs !== undefined,
      });
    }

    this.beginPump();
  }

  /** Map a failed startup to `AgentUnreachable` when it is worth dialling again, else a `TurnFailure`. */
  private classifyStartFailure(
    err: unknown,
    ctx: {
      spawnError: Error | undefined;
      host: string | undefined;
      launch: string;
      progress: StartupProgress;
      stderr: string;
      timeoutMs: number;
      connectionAborted: boolean;
      retrySilentInit: boolean;
    }
  ): unknown {
    if (ctx.spawnError) {
      const where = ctx.host ? ` on host "${ctx.host}"` : '';
      const message = `agent "${this.def.id}" could not start${where}: ${ctx.spawnError.message}`;
      // A connect agent's dial is its spawn: refused or unreachable is the service being away.
      return this.def.connect ? new AgentUnreachable(message) : new TurnFailure(message, 'startup');
    }
    if (err instanceof TurnFailure || err instanceof ForkRefused) return err;
    const failure = startupFailure(this.def, err, { host: ctx.host, launch: ctx.launch, progress: ctx.progress, stderr: ctx.stderr, timeoutMs: ctx.timeoutMs });
    // Closed before it answered, or an unanswered `initialize` on a mid-turn reconnect (e.g. a
    // forwarded socket that accepted before the service listened): tear down and dial again.
    const dropped = ctx.connectionAborted && !isAgentAnswer(err) && !(err instanceof StartupTimeout);
    const silentInit = ctx.retrySilentInit && err instanceof StartupTimeout && !ctx.progress.answered;
    return (dropped || silentInit) && this.mayRedial() ? new AgentUnreachable(failure.message) : failure;
  }

  /** Run `initializeAndOpen` under `START_TIMEOUT_MS` plus an optional shorter deadline for `initialize` alone. */
  private async raceStartup(
    ctx: ClientContext,
    initExtra: { _meta?: Record<string, unknown> },
    mcpServers: () => McpServer[],
    progress: StartupProgress,
    initTimeoutMs: number | undefined,
    onTimeoutMs: (ms: number) => void
  ): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let initTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.initializeAndOpen(ctx, initExtra, mcpServers, progress, () => {
          if (initTimer) clearTimeout(initTimer);
          initTimer = undefined;
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new StartupTimeout()), START_TIMEOUT_MS);
          if (initTimeoutMs !== undefined && initTimeoutMs < START_TIMEOUT_MS) {
            initTimer = setTimeout(() => {
              onTimeoutMs(initTimeoutMs);
              reject(new StartupTimeout());
            }, initTimeoutMs);
          }
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (initTimer) clearTimeout(initTimer);
    }
  }

  /** Make `child` this session's process and open the ACP connection over its stdio. */
  private connectChild(
    child: AgentChild,
    ledger = new RpcLedger()
  ): {
    connection: ClientConnection;
    spawnError: () => Error | undefined;
    stderrTail: () => string;
  } {
    this.proc = child;
    this.ledger = ledger;
    const gone = new AbortController();
    this.gone = gone;
    // Its own per process: a request still read after the exit finds it aborted, and puts up no card.
    const withdrawnOf = (signal: AbortSignal): AbortSignal => AbortSignal.any([withdrawalOf(signal), gone.signal]);
    const { spawnError, stderrTail } = adoptAcpChild(
      this.def,
      child,
      () => this.proc === child,
      () => this.resetHandles()
    );
    this.acpQuotaSupported = false;
    const stream = relayQuotaUpdates(
      relayElicitations(
        relayAsyncTasks(
          relayCompactions(
            relayNativeSubagents(
              ledger.wrap(
                ndJsonStream(
                  Writable.toWeb(child.stdin) as unknown as WritableStream<Uint8Array>,
                  Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>
                )
              ),
              this.subagentRuns
            )
          )
        )
      ),
      {
        onQuota: (pools) => this.quota.record(pools),
        onCapability: () => {
          this.acpQuotaSupported = true;
        },
      }
    );
    const app = client()
      .onRequest('session/request_permission', ({ params, signal }): Promise<RequestPermissionResponse> => this.answerPermission(params, withdrawnOf(signal)))
      .onRequest('elicitation/create', ({ params, signal }): Promise<CreateElicitationResponse> => this.answerElicitation(params, withdrawnOf(signal)));
    const connection = app.connect(stream);
    this.conn = connection;
    return { connection, spawnError, stderrTail };
  }

  // ───────────────────────── A gateway restart ─────────────────────────

  /**
   * Let go of this session for the next gateway process, leaving its agent running: between turns,
   * or in a turn whose prompt the agent is working on, with nothing waiting on anyone, and only an
   * agent whose process lives on a host — a process here ends with this one. What it returns is
   * everything takeBack needs that the agent will not say again: it answered `initialize` and
   * opened its session once, and is not asked twice; and, in a turn, the prompt still unanswered
   * (acp-rpc-ledger.ts), whose answer ends that turn under the next process.
   *
   * Nothing is closed on the way out: closing the connection would end the agent's stdin, and with
   * it the agent. A connect agent's turn is not handed over but let go of the same way: the service
   * keeps it, and the next process reconnects to it (TurnOutcomes.recoverInterrupted).
   */
  handOver(): HandedOverAgent | undefined {
    const [child, active, hostId] = [this.proc, this.active, this.def.host];
    if (this.def.connect && this.turnSurvivesRestart()) this.handedOff = true;
    if (!hostId || !active || !this.canHandOver(child)) return undefined;
    const turn = this.turnState;
    // A side question's fork is not the turn: it is told it ends here, and its answer is not adopted.
    this.dropSideQuestionsForRestart();
    const rpc = this.ledger.snapshot(active.sessionId);
    this.ledger.seal();
    const state = this.handedOverState(active.sessionId, rpc, turn !== undefined);
    const flushed = turn?.handlers.onHandedOver?.();
    if (turn) {
      this.handedOff = true;
      console.log(`[handover] ${this.conversationId}: handing "${this.def.id}" over mid-turn (prompt ${rpc.prompts.join(', ')})`);
    }
    this.disposed = true;
    this.quota.dispose();
    this.cancelFollowUpQuiet?.();
    this.cancelRunningLimit?.();
    this.disposeRelay?.();
    [this.proc, this.conn, this.active, this.pump, this.disposeRelay] = [undefined, undefined, undefined, undefined, undefined];
    // Not aborted: what it asked is still waited for, and asked again by the next process.
    this.gone = undefined;
    return {
      hostId,
      childId: child.id,
      // With the level it was moved to: matched by the old one, a session put in `full` would be taken back as `ask`.
      def: this.startedAs ?? agentFingerprint({ ...this.def, permissions: this.permissionLevel() }),
      carriage: carriageFingerprint(this.def),
      state: state as unknown as Record<string, unknown>,
      ...(turn ? { inTurn: true } : {}),
      ...(flushed ? { flushed } : {}),
    };
  }

  /** What takeBack needs that the agent will not say again (handOver). */
  private handedOverState(sessionId: string, rpc: RpcLedgerState, inTurn: boolean): HandedOverAcp {
    return {
      sessionId,
      cwd: this.cwd,
      loadSession: this.loadSessionSupported,
      resume: this.resume,
      steering: this.steeringMode,
      ...(this.settlesFolded ? { settlesFolded: true } : {}),
      image: this.imagePrompts,
      embeddedContext: this.embeddedContext,
      fork: this.forkSupport,
      ...(this.options.liveConfigOptions ? { configOptions: this.options.liveConfigOptions } : {}),
      ...(this.options.liveModes ? { modes: this.options.liveModes } : {}),
      tasks: this.tasks.snapshot(),
      subagents: [...this.subagentNames],
      subagentRuns: [...this.subagentRuns],
      usage: this.meter.snapshot(),
      ...(this.relayTag ? { relayTag: this.relayTag } : {}),
      rpc,
      ...(inTurn ? { inTurn: true } : {}),
      ...(inTurn && this.aborting ? { stopping: true } : {}),
    };
  }

  survivesRestart(): boolean {
    const child = this.proc;
    return !this.disposed && !this.def.connect && child instanceof RemoteChild && child.exitCode === null && child.signalCode === null;
  }

  /**
   * Whether a restart now would leave the turn running for the next process: its prompt is with the
   * agent, nothing waits on the person, and the agent outlives this process — on a host, or a
   * connect agent whose service takes a reconnect by prompt id (agent-reconnect.ts).
   */
  turnSurvivesRestart(): boolean {
    if (!this.turnState || !this.ledger.promptPending) return false;
    if (this.def.connect) {
      return this.resume.promptId && !this.aborting && !this.disposed && this.conn !== undefined && !this.waitingOnPerson();
    }
    return this.canHandOver(this.proc);
  }

  /**
   * A turn is running whose prompt has not reached the agent — it is still starting, or its host
   * cannot be reached — so a restart carries the turn's input over instead (letGoOfTurnStart).
   */
  turnNotStarted(): boolean {
    return this.notYetPrompted && !this.handedOff;
  }

  /**
   * A restart while this turn's prompt has not gone out: the batch goes to the next process with
   * everything else the agent does not have yet (InboundMerger.handOff), and the turn never ends
   * here. Resolves once the chat has been told it carries on.
   */
  letGoOfTurnStart(): Promise<void> | undefined {
    if (!this.turnNotStarted()) return undefined;
    this.handedOff = true;
    this.stopRedial?.abort();
    this.launchHook?.abort();
    console.log(`[handover] ${this.conversationId}: "${this.def.id}" had not been prompted yet; the turn goes to the next process`);
    return this.startHandlers?.onHandedOver?.();
  }

  private waitingOnPerson(): boolean {
    return this.awaitingUser > 0 || this.sideAsks.size > 0 || this.queuedAsks.size > 0;
  }

  private canHandOver(child: AgentChild | undefined): child is RemoteChild {
    if (this.disposed || this.def.connect || !this.conn || !(child instanceof RemoteChild)) return false;
    if (child.exitCode !== null || child.signalCode !== null) return false;
    if (this.starting) return false;
    // Between turns an ask has no turn to go to under the next process; in one, it is read again there (acp-rpc-ledger.ts).
    if (!this.turnState) return this.awaitingUser === 0 && this.sideAsks.size === 0;
    return this.ledger.promptPending;
  }

  /** A restart is no reason to keep a side question going: it is ended, and says so (conversation-commands.ts). */
  private dropSideQuestionsForRestart(): void {
    if (this.sideAsks.size === 0 && this.queuedAsks.size === 0) return;
    console.log(`[handover] ${this.conversationId}: ending ${this.sideAsks.size + this.queuedAsks.size} side question(s) for the restart`);
    this.dropQueuedAsks('ended');
    for (const handle of this.sideAsks.values()) handle.cancel();
  }

  /** Carry on with an agent a previous gateway process handed over (handOver): no `initialize`, no load. */
  takeBack(state: HandedOverAcp, child: RemoteChild, host: RemoteHost, startedAs?: string): void {
    this.startedAs = startedAs;
    this.cwd = state.cwd;
    this.loadSessionSupported = state.loadSession;
    this.resume = state.resume;
    this.steeringMode = state.steering;
    this.settlesFolded = state.settlesFolded === true;
    this.imagePrompts = state.image;
    this.embeddedContext = state.embeddedContext;
    [this.forkSupport, this.forkKnown] = [state.fork, true];
    this.options.captureOpened(state.configOptions, state.modes);
    this.tasks.restore(state.tasks);
    this.heardAt = Date.now();
    for (const [id, name] of state.subagents) this.subagentNames.set(id, name);
    for (const [id, run] of state.subagentRuns ?? []) this.subagentRuns.set(id, run);
    this.meter.restore(state.usage ?? uncountedTurn(state));
    const ledger = new RpcLedger(state.rpc);
    if (state.inTurn && ledger.inheritsTurn) {
      let release: () => void = () => {};
      const ready = new Promise<void>((r) => (release = r));
      this.takeover = { ready, release };
      this.stopOnTakeover = state.stopping === true;
    }
    // Its relay, if its harness has one, answered by this process now: the same id and spec give
    // the same relay on the host, and the transform is registered at once (host.ts relay). A
    // response shown to this process before that — it starts before any platform does — is served
    // as it came. A header watcher goes back under the tag the agent's URL names.
    const onHeaders = this.def.quotaAccountHeader ? (h: Record<string, string>) => this.quota.observeRelayHeaders(h) : undefined;
    void openAgentRelay(this.def, host, onHeaders, state.relayTag).then((r) => {
      if (this.proc !== child) r.dispose();
      else [this.disposeRelay, this.relayTag] = [r.dispose, r.tag];
    });
    const { connection } = this.connectChild(child, ledger);
    const attach = (connection.agent as unknown as { attachSession(r: { sessionId: string }): ActiveSession }).attachSession.bind(
      connection.agent
    );
    this.active = attach({ sessionId: state.sessionId });
    // It has been prompted before: what it says now is live, not a session/load replay.
    this.promptedYet = true;
    console.log(
      `[handover] ${this.conversationId}: took back "${this.def.id}" (${state.sessionId}) on host "${host.id}", pid ${child.pid ?? '?'}` +
        (this.takeover ? ', mid-turn' : '')
    );
    // Mid-turn, what it says now belongs to the turn taken over: read once that turn runs here.
    if (!this.takeover) this.beginPump();
  }

  /** A turn handed over is the next process's to end (neverEnds); any other goes on. */
  private async holdIfHandedOff(): Promise<void> {
    if (this.handedOff) await neverEnds();
  }

  runsOldDefinition(): boolean {
    return this.startedAs !== undefined;
  }

  /** Taken back mid-turn, and that turn has not run here yet (ConversationRegistry.takeBack). */
  takesOverTurn(): boolean {
    return this.takeover !== undefined;
  }

  /** Begin the turn taken over, or give it up for one of the person's: either way asks go to a turn now. */
  private startTakeover(input: RunTurnInput): boolean {
    const t = this.takeover;
    if (!t) return false;
    this.takeover = undefined;
    const session = this.active?.sessionId ?? '';
    const adopting =
      input.reconnect === true &&
      this.ledger.armAdopt(() => {
        const ended = this.meter.sent(session);
        return (result) => ended(result as PromptEnd);
      });
    if (!adopting) {
      this.ledger.abandon();
      this.meter.lost();
      console.log(`[handover] ${this.conversationId}: the turn taken over was not picked up; its answer is dropped`);
    }
    this.beginPump();
    // Asks wait until the turn's handlers are set (runStartedTurn), or they would go to a follow-up.
    this.releaseTakeoverAsks = t.release;
    if (!adopting) this.stopOnTakeover = false;
    return adopting;
  }

  // ───────────────────────── Translation state, follow-up & update pump ─────────────────────────

  private newTranslationState(handlers: AgentStreamHandlers, inTurn: boolean): TurnState {
    const announced = new Set<string>();
    return {
      handlers: {
        ...handlers,
        onCompaction: (c) => {
          this.cancelCompaction =
            c.status === 'in_progress'
              ? () => {
                  this.cancelCompaction = undefined;
                  handlers.onCompaction?.({ id: c.id, status: 'cancelled' });
                }
              : undefined;
          handlers.onCompaction?.(c);
        },
      },
      lastSegment: 'none',
      toolLedger: new Map(),
      toolIndexSeq: 0,
      onConfigOptions: (options) => {
        if (!options) return;
        this.options.onConfigOptions(options);
        this.quota.report();
      },
      onModeChanged: (modeId) => this.options.onModeChanged(modeId),
      onQuotaReport: (pools) => this.quota.record(pools),
      onSessionFailure: (failure) =>
        announceSessionFailure({
          def: this.def,
          conversationId: this.conversationId,
          promptedYet: this.promptedYet,
          failure,
          handlers,
          announced,
        }),
      contextWindow: this.def.contextWindow,
      compactionTokens: HARNESS_PROFILES[this.def.harness].compactionTokens,
      subagents: this.subagentNames,
      agy:
        HARNESS_PROFILES[this.def.harness].usesAgyTurnWatch
          ? agyTurnWatch(this.def.id, (text) => handlers.onNotice?.(text), inTurn, {
              onModelCall: () => this.agyMeter.refreshAgyContext(handlers),
              window: (reported) => agyWindow(this.def, this.options.currentModelValue(), reported),
            }, this.locale)
          : undefined,
    };
  }

  private followUp(renderable: boolean): TurnState | undefined {
    if (!this.followUpSink) return undefined;
    if (!this.followUpState) {
      const handlers = this.followUpSink.handlers();
      this.followUpState = { state: this.newTranslationState(handlers, false), sink: this.followUpSink };
      this.options.reportSessionFacts(handlers);
    }
    if (!renderable) return this.followUpState.state;
    if (!this.burstRendering) {
      this.burstRendering = true;
      this.wakeBy = 0;
      console.log(`[acp] ${this.conversationId}: output arrived outside a turn; rendering it as a follow-up`);
    }
    this.armFollowUpQuiet(FOLLOW_UP_QUIET_MS);
    return this.followUpState.state;
  }

  private armFollowUpQuiet(ms: number): void {
    this.cancelFollowUpQuiet?.();
    this.cancelFollowUpQuiet = this.clock.schedule(() => {
      console.log(`[acp] ${this.conversationId}: follow-up output went quiet; closing it`);
      void this.closeFollowUp();
    }, ms);
  }

  /**
   * Read as running while the agent works with no turn open, output or not: for as long as it says it
   * runs a turn of its own, or, from one that never says so, while a task that ended is taken to wake it.
   */
  private holdRunning(): void {
    this.releaseRunning ??= this.followUpSink?.holdRunning?.();
    this.cancelRunningLimit?.();
    this.cancelRunningLimit = undefined;
    const left = this.tasks.inOwnTurn() ? this.ownTurnLeft() : TASK_WAKE_GRACE_MS;
    if (!this.releaseRunning || left === Infinity) return;
    this.cancelRunningLimit = this.clock.schedule(() => {
      if (this.tasks.inOwnTurn() && this.ownTurnLeft() > 0) this.holdRunning();
      else {
        this.wakeBy = 0;
        this.letGoRunning();
        if (!this.turnState && !this.burstRendering && this.tasks.view().tasks.length === 0) {
          this.tasksChanged();
        }
      }
    }, left);
  }

  private letGoRunning(): void {
    this.cancelRunningLimit?.();
    this.cancelRunningLimit = undefined;
    this.releaseRunning?.();
    this.releaseRunning = undefined;
  }

  /** The answer a task that ended was to bring is here, or a turn is; the agent's own turn goes on. */
  private endWakeWait(): void {
    if (!this.tasks.inOwnTurn()) this.letGoRunning();
  }

  /** How long the agent's own turn may still be silent before its end is taken for lost. */
  private ownTurnLeft(): number {
    if (this.turnTimeoutMs <= 0) return Infinity;
    return this.heardAt + this.turnTimeoutMs * (1 + TOOL_SILENCE_FACTOR) - Date.now();
  }

  private isWreckage(update: SessionUpdate): boolean {
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return false;
    if (this.turnState?.stopped) return false;
    if (this.aborting) return true;
    return typeof update.toolCallId === 'string' && this.cancelledTools.has(update.toolCallId);
  }

  private async closeFollowUp(reason: 'done' | 'stopped' = 'done'): Promise<void> {
    this.cancelFollowUpQuiet?.();
    this.cancelFollowUpQuiet = undefined;
    this.endWakeWait();
    const burst = this.followUpState;
    this.followUpState = undefined;
    if (this.burstRendering) console.log(`[acp] ${this.conversationId}: follow-up closed (${reason})`);
    this.burstRendering = false;
    if (!burst) return;
    if (this.meter.workedAlone) this.reportUsage(burst.state.handlers);
    flushPendingTools(burst.state);
    try {
      await burst.sink.close(reason);
    } catch (e) {
      console.error('[acp] follow-up sink failed to close:', e instanceof Error ? e.message : e);
    }
  }

  /**
   * One read from the session queue; also detects when a `session/load` replay prefix has been
   * drained by racing against `setImmediate` (AsyncQueue resolves buffered items on microtasks).
   */
  private async readNext(
    session: ActiveSession
  ): Promise<Awaited<ReturnType<ActiveSession['nextUpdate']>>> {
    const read = session.nextUpdate();
    if (!this.replayPending) return read;

    const IDLE = Symbol('idle');
    const idle = new Promise<typeof IDLE>((resolve) => setImmediate(() => resolve(IDLE)));
    const first = await Promise.race([read, idle]);
    if (first !== IDLE) return first;

    console.log(`[acp] ${this.conversationId}: session/load replay consumed; rendering resumes`);
    this.clearReplayFence();
    return read;
  }

  private dispatchPumpUpdate(update: SessionUpdate): void {
    this.heardAt = Date.now();
    // Before anything that would pick a destination: a task's lifecycle is not output, so it must
    // never be what opens a follow-up bubble, nor re-arm a turn's silence watchdog.
    if (this.takeTaskEvent(update)) return;
    if (this.stopAcks.size > 0 && isStopAcknowledgement(update)) {
      const first = this.stopAcks.values().next().value;
      if (first !== undefined) this.stopAcks.delete(first);
      console.debug(`[acp] ${this.conversationId}: holding back the harness's "task stopped" line`);
      return;
    }
    const renderable = isRenderableUpdate(update);
    if (renderable && this.isWreckage(update)) {
      console.debug(`[acp] ${this.conversationId}: dropping a trailing update for a tool the cancel killed`);
      return;
    }
    if (isReplayHeld(update) && !this.promptedYet) {
      console.debug(`[acp] ${this.conversationId}: not rendering a ${update.sessionUpdate} from before the first prompt`);
      return;
    }
    if (this.promptedYet) this.meter.heard(update, this.turnState !== undefined);
    const dest = this.turnState ?? this.followUp(renderable);
    if (!dest) {
      console.debug(
        `[acp] ${this.conversationId}: dropping a ${update.sessionUpdate} — no turn is running and no follow-up sink is installed`
      );
      return;
    }
    try {
      translateUpdate(update, dest);
    } catch (err) {
      console.error(
        `[acp] ${this.conversationId}: failed to render a ${update.sessionUpdate}:`,
        err instanceof Error ? err.stack ?? err.message : err
      );
      return;
    }
    if (this.turnState) {
      this.onTurnUpdate?.(update);
      return;
    }
    if (isResultUsage(update)) this.armFollowUpQuiet(FOLLOW_UP_SEAL_GRACE_MS);
  }

  /** Put what an update says of background work on the board; true when that is all it says. */
  private takeTaskEvent(update: SessionUpdate): boolean {
    const task = readAsyncTaskStamp(update);
    // Subagents a session/load replays ended with the process that ran them.
    const subagent = this.promptedYet ? readSubagentStamp(update._meta)?.task : undefined;
    const ev = task ?? subagent;
    if (ev) this.recordAsyncTask(ev);
    return task !== undefined;
  }

  private recordAsyncTask(ev: AsyncTaskEvent): void {
    const command = toolCommandOf(this.turnState, ev.toolCallId) ?? toolCommandOf(this.followUpState?.state, ev.toolCallId);
    // The adapter may close a task as `stopped` from its level of running tasks, then correct it with
    // the real end a moment later (async-tasks.js backgroundTasksChanged): that correction wakes too.
    const wakes =
      ev.kind === 'state' &&
      (ev.state === 'completed' || ev.state === 'failed') &&
      (this.tasks.isLive(ev.id) || this.tasks.endedAs(ev.id) === 'stopped');
    const wasInOwnTurn = this.tasks.inOwnTurn();
    const changed = this.tasks.apply(ev, Date.now(), command);
    if (this.tasks.inOwnTurn() !== wasInOwnTurn) {
      if (wasInOwnTurn) {
        this.letGoRunning();
        if (!this.turnState && !this.burstRendering && this.tasks.view().tasks.length === 0) {
          this.tasksChanged();
        }
      } else this.holdRunning();
    }
    if (!changed) return;
    if (wakes && !this.turnState) {
      this.wakeBy = Date.now() + TASK_WAKE_GRACE_MS;
      if (!this.tasks.reportsOwnTurns()) this.holdRunning();
    }
    if (ev.kind === 'spawned') {
      console.log(`[acp] ${this.conversationId}: background task ${ev.id} (${ev.taskType}) started: ${JSON.stringify(ev.name)}`);
    } else if (ev.kind === 'state') {
      console.log(`[acp] ${this.conversationId}: background task ${ev.id} is ${ev.state}`);
    }
    this.tasksChanged();
  }

  private tasksChanged(): void {
    if (!this.tasksListener) return;
    try {
      this.tasksListener(this.tasks.view());
    } catch (e) {
      console.warn(`[acp] ${this.conversationId}: background task listener failed:`, e instanceof Error ? e.message : e);
    }
  }

  private async pumpUpdates(session: ActiveSession): Promise<void> {
    let rejections = 0;
    for (;;) {
      if (this.active !== session) return;
      let msg: Awaited<ReturnType<ActiveSession['nextUpdate']>>;
      try {
        msg = await this.readNext(session);
        rejections = 0;
      } catch (e) {
        if (this.active !== session) return;
        this.endTurnWait?.();
        if (++rejections > MAX_QUEUE_REJECTIONS) {
          console.warn(
            `[acp] update queue for "${this.def.id}" keeps rejecting (${e instanceof Error ? e.message : e}); dropping the connection so the next turn rebuilds it`
          );
          this.teardown();
          return;
        }
        await new Promise((r) => setTimeout(r, QUEUE_REJECT_BACKOFF_MS));
        continue;
      }
      if (this.active !== session) return;
      if (msg.kind === 'stop') {
        this.endTurnWait?.(msg.response);
        continue;
      }
      this.dispatchPumpUpdate(msg.update);
    }
  }

  private beginPump(): void {
    if (!this.active || this.pump) return;
    const session = this.active;
    this.pump = this.pumpUpdates(session).catch((e) => {
      console.error('[acp] update reader stopped unexpectedly:', e instanceof Error ? e.stack ?? e.message : e);
    });
  }

  // ───────────────────────── Turn execution helpers ─────────────────────────

  private endIfStoppedWhileStarting(): void {
    if (!this.stoppedWhileStarting) return;
    console.log(`[acp] ${this.conversationId}: stopped while the agent was starting; not sending the prompt`);
    throw new Error('stopped before the prompt was sent');
  }

  private watchStop(
    state: TurnState,
    handlers: AgentStreamHandlers,
    endTurn: (err: Error) => void
  ): { stopped: () => void; clear: () => void } {
    let deadline: (() => void) | undefined;
    const onIgnored = (): void => {
      const secs = Math.max(1, Math.round(this.stopGraceMs / 1000));
      if (!this.canResume()) {
        console.warn(
          `[acp] ${this.conversationId}: "${this.def.id}" is still running ${this.stopGraceMs}ms after the cancel and cannot resume a stored session; leaving its process up`
        );
        handlers.onNotice?.(
          tRuntime(this.locale, 'noticeStillRunningUnresumable', { agent: this.def.id, secs })
        );
        return;
      }
      console.warn(
        `[acp] ${this.conversationId}: "${this.def.id}" is still running ${this.stopGraceMs}ms after the cancel; ending its process (the next message resumes the session)`
      );
      handlers.onNotice?.(
        tRuntime(this.locale, 'noticeStillRunningKilled', { agent: this.def.id, secs })
      );
      this.disposeChild();
      endTurn(new Error(`"${this.def.id}" did not stop in time`));
    };
    return {
      stopped: () => {
        state.stopped = true;
        deadline ??= this.clock.schedule(onIgnored, this.stopGraceMs);
      },
      clear: () => {
        deadline?.();
      },
    };
  }

  private createSilenceWatchdog(state: TurnState, host: ReturnType<typeof remoteHosts.hostFor>): {
    timedOut: Promise<never>;
    rearm: () => void;
    trigger: (err: Error) => void;
    clear: () => void;
  } {
    let hung: ((err: Error) => void) | undefined;
    let watchdog: (() => void) | undefined;
    let toolGraceUsed = false;
    const arm = (ms: number): void => {
      watchdog?.();
      watchdog = this.clock.schedule(() => onSilence(ms), ms);
    };
    const onSilence = (waited: number): void => {
      if (host && !host.isUp) {
        arm(waited);
        return;
      }
      if (this.awaitingUser > 0) {
        arm(waited);
        return;
      }
      if (this.tasks.agents() > 0) {
        arm(waited);
        return;
      }
      if (!toolGraceUsed && hasOpenToolCall(state)) {
        toolGraceUsed = true;
        const extra = this.turnTimeoutMs * TOOL_SILENCE_FACTOR;
        console.log(
          `[acp] ${this.conversationId}: quiet for ${waited}ms but a tool call is still open; allowing it ${extra}ms more`
        );
        arm(extra);
        return;
      }
      hung?.(
        new TurnTimeoutError(
          `agent "${this.def.id}" sent no update for ${waited}ms${
            toolGraceUsed ? ' with a tool call still open' : ''
          }; treating it as hung and aborting this turn`
        )
      );
    };
    const timedOut = new Promise<never>((_, reject) => {
      hung = reject;
    });
    return {
      timedOut,
      rearm: () => {
        if (this.turnTimeoutMs <= 0) return;
        toolGraceUsed = false;
        arm(this.turnTimeoutMs);
      },
      trigger: (err: Error) => hung?.(err),
      clear: () => {
        watchdog?.();
      },
    };
  }

  private async settleTurnResponse(
    state: TurnState,
    response: PromptResponse,
    sawOutput: boolean
  ): Promise<void> {
    const failure = readSessionFailure(response._meta);
    if (failure?.severity === 'error') {
      throw new TurnFailure(describeSessionFailure(failure), failureReasonOf(failure));
    }
    await this.agyMeter.settleAgyTurn(state, response, this.aborting);
    const refused = failIfRefused(response, sawOutput);
    flushPendingTools(state);
    if (refused) state.handlers.onRefused?.(refused.message);
  }

  private async prepareTurnStart(input: RunTurnInput, closePromptWindow: () => void, redial: Redialer): Promise<boolean> {
    const before = this.active?.sessionId ?? this.store?.agentSession(this.conversationId, this.def.id);
    try {
      await this.startReachable(input, redial, 'start');
      if (input.reconnect) this.checkSameSession(before);
      await this.closeFollowUp('stopped');
      return true;
    } catch (err) {
      await this.holdIfHandedOff();
      closePromptWindow();
      // A `/stop` while it waited to dial again: the person stopped it, nothing failed.
      if (err instanceof PreLaunchCancelled || (err instanceof AgentUnreachable && this.stopRedial?.signal.aborted)) return false;
      throw asUndelivered(err);
    }
  }

  /** Whether a failed start is worth dialling again: a connect agent, or one that can pick a turn up. */
  private mayRedial(): boolean {
    return this.def.connect !== undefined || this.resume.reconnect || this.resume.promptId;
  }

  /** ensureStarted, trying an agent it cannot reach again until the window closes (agent-reconnect.ts). */
  private async startReachable(input: RunTurnInput, redial: Redialer, kind: OutageKind): Promise<void> {
    const stop = this.stopRedial?.signal ?? new AbortController().signal;
    const initTimeoutMs = kind === 'turn' ? (this.redialTiming?.initTimeoutMs ?? RECONNECT_INIT_TIMEOUT_MS) : undefined;
    for (;;) {
      try {
        // A `/stop` (or a restart) must not wait for a start that may never finish — a host that
        // cannot be reached keeps it pending for as long as it is gone (2026-12-14).
        await untilAborted(this.ensureStarted(input.sessionToken, input.topic, initTimeoutMs), stop);
        redial.back();
        return;
      } catch (err) {
        if (!(err instanceof AgentUnreachable)) throw err;
        console.warn(`[acp] ${this.conversationId}: "${this.def.id}" is unreachable (${err.message})`);
        if (await redial.next(stop, kind)) continue;
        if (stop.aborted) throw err;
        throw new AgentUnreachable(`${err.message} (tried again for ${Math.round(redial.elapsedMs() / 1000)}s)`);
      }
    }
  }

  /**
   * After a prompt failed: what to send next when the turn can go on (agent-reconnect.ts), or
   * undefined to fail it. Throws when the connection was lost and could not be got back.
   */
  private async pickUpAfter(
    err: unknown,
    t: { conn: ClientConnection | undefined; pickingUp: boolean; original: ContentBlock[]; promptId?: string; sawText: boolean; input: RunTurnInput; redial: Redialer }
  ): Promise<{ blocks: ContentBlock[]; pickingUp: boolean } | undefined> {
    if (this.aborting || this.stopRedial?.signal.aborted) return undefined;
    // Never for a reconnect somebody asked for: it was given no message to send.
    if (t.pickingUp && t.promptId && !t.input.reconnect && isNotSentRpcError(err)) {
      console.log(`[acp] ${this.conversationId}: "${this.def.id}" never took this turn's prompt; sending it now, under the same id`);
      return { blocks: t.original, pickingUp: false };
    }
    const lost = t.conn?.signal.aborted === true && !isAgentAnswer(err);
    if (!lost || !canPickUp(this.resume, t.sawText)) return undefined;
    await this.reconnectMidTurn(err, t.input, t.redial);
    return { blocks: reconnectBlocks(t.promptId), pickingUp: true };
  }

  /** Get the same session back after the connection went away mid-turn, or throw why not. */
  private async reconnectMidTurn(err: unknown, input: RunTurnInput, redial: Redialer): Promise<void> {
    const sessionId = this.active?.sessionId ?? this.store?.agentSession(this.conversationId, this.def.id);
    console.warn(
      `[acp] ${this.conversationId}: lost the connection to "${this.def.id}" mid-turn (${err instanceof Error ? err.message : String(err)}); reconnecting`
    );
    this.teardown();
    try {
      await this.startReachable(input, redial, 'turn');
    } catch (e) {
      if (this.stopRedial?.signal.aborted) throw e;
      const why = e instanceof Error ? e.message : String(e);
      throw new TurnFailure(`agent "${this.def.id}" lost its connection mid-turn and could not get it back: ${why}`, 'other');
    }
    // Picking up is asking the same session; a fresh one has no turn to pick up.
    if (this.active?.sessionId !== sessionId) {
      throw new TurnFailure(`agent "${this.def.id}" came back without this conversation's session, so the interrupted turn could not be picked up`, 'other');
    }
    console.log(`[acp] ${this.conversationId}: reconnected to "${this.def.id}"; picking the turn up`);
  }

  // ───────────────────────── Public AgentSession methods ─────────────────────────

  async runTurn(input: RunTurnInput, incomingHandlers: AgentStreamHandlers): Promise<void> {
    this.startTakeover(input);
    this.aborting = false;
    this.stoppedWhileStarting = false;
    const stop = new AbortController();
    this.stopRedial = stop;
    const output = trackVisibleOutput(incomingHandlers, () => this.quota.firstOutput(this.cwd));
    // A turn taken over is with the agent already; any other has nothing there until its prompt goes.
    this.notYetPrompted = input.reconnect !== true;
    this.startHandlers = output.handlers;
    const redial = new Redialer({ agent: this.def.id, notice: (text) => output.handlers.onNotice?.(text), locale: this.locale, ...this.redialTiming });
    const closePromptWindow = this.openPromptWindow();
    try {
      if (!(await this.prepareTurnStart(input, closePromptWindow, redial))) return;
      await this.runStartedTurn(input, output, closePromptWindow, redial);
    } finally {
      redial.clear();
      if (this.stopRedial === stop) this.stopRedial = undefined;
      this.notYetPrompted = false;
      this.startHandlers = undefined;
      this.releaseTakeoverAsks?.();
      this.releaseTakeoverAsks = undefined;
    }
  }

  /** A reconnect in a session that came back new would ask it about a turn it never had. */
  private checkSameSession(before: string | undefined): void {
    if (!this.store || this.active?.sessionId === before) return;
    throw new TurnFailure(`agent "${this.def.id}" came back without this conversation's session, so there is no turn to pick up`, 'other', true, { notSent: true });
  }

  /** The id the turn's prompt goes under, for an agent that takes one: a reconnect's is that of the turn it picks up. */
  private promptIdFor(input: RunTurnInput): string | undefined {
    if (!this.resume.promptId) return undefined;
    return input.reconnect ? this.store?.pickUp?.(this.conversationId, this.def.id)?.promptId : input.promptId;
  }

  /** On disk before the prompt goes: a restart right after it has this one to pick up. */
  private notePrompt(input: RunTurnInput, sessionId: string, promptId: string | undefined): void {
    if (input.reconnect || !this.resume.reconnect) return;
    this.store?.setPickUp?.(this.conversationId, promptGoes(this.store.pickUp?.(this.conversationId, this.def.id), sessionId, promptId));
  }

  private notePromptFailed(input: RunTurnInput, err: unknown): void {
    const was = this.store?.pickUp?.(this.conversationId, this.def.id);
    if (was) this.store?.setPickUp?.(this.conversationId, promptFailed(was, err, input.reconnect === true));
  }

  private async runStartedTurn(
    input: RunTurnInput,
    output: ReturnType<typeof trackVisibleOutput>,
    closePromptWindow: () => void,
    redial: Redialer
  ): Promise<void> {
    const handlers = output.handlers;
    const state = this.newTranslationState(handlers, true);
    this.options.reportSessionFacts(handlers);
    this.quota.turnStarted(this.cwd);

    const host = remoteHosts.hostFor(this.def);
    const watchdog = this.createSilenceWatchdog(state, host);
    const newDriver = (): TurnPromptDriver => createTurnPromptDriver(this.conversationId, (id) => this.meter.sent(id));
    let driver = newDriver();
    const logWatch = watchHarnessLog(this.def, this.conversationId, () => this.active?.sessionId, handlers, this.locale);
    const unwatchLink = watchRemoteLink(host, handlers, watchdog.rearm, this.locale);
    const fold = watchForFoldedPrompt(
      this.conversationId,
      this.turnTimeoutMs,
      state,
      () => this.awaitingUser > 0,
      () => this.tasks.agents() > 0,
      (fn, ms) => this.clock.schedule(fn, ms)
    );
    const stopWatch = this.watchStop(state, handlers, watchdog.trigger);

    this.turnState = state;
    // A task that ended while the turn before it was being sealed: this turn holds for itself.
    this.endWakeWait();
    this.releaseTakeoverAsks?.();
    this.releaseTakeoverAsks = undefined;
    this.onTurnUpdate = (update) => {
      watchdog.rearm();
      if (driver.promptDone() && !this.settlesFolded) fold.observe(update);
    };
    watchdog.rearm();

    const promptId = this.promptIdFor(input);
    const original = buildTurnPromptInput(this.def, input, (i) => this.blocksOf(i), promptId, this.externalTools());
    let next = { blocks: original, pickingUp: false };
    try {
      for (;;) {
        this.endTurnWait = driver.onStop;
        this.joinedStillQueued = driver.hasQueuedPrompt;
        // Gone between the start and the prompt: nothing was sent, so it goes once the agent is back.
        if ((!this.active || !this.conn) && this.mayRedial()) await this.startReachable(input, redial, 'start').catch((e: unknown) => Promise.reject(asUndelivered(e)));
        const conn = this.conn;
        try {
          if (this.replayFence) await this.replayFence;
          await this.holdIfHandedOff();
          this.promptedYet = true;
          this.endIfStoppedWhileStarting();
          const session = this.active!;
          this.notePrompt(input, session.sessionId, promptId);
          this.sendPrompt(driver, session, next.blocks, handlers);
          this.turnStopped = stopWatch.stopped;
          if (this.stopOnTakeover) {
            this.stopOnTakeover = false;
            console.log(`[handover] ${this.conversationId}: the turn taken over was being stopped; stopping it again here`);
            this.abort();
          }
          this.joinTurn = createSteerHandler({
            conversationId: this.conversationId,
            steeringMode: this.steeringMode,
            session,
            agentCtx: this.conn!.agent,
            driver,
            canSteer: () => !this.aborting && this.active === session,
          });
          closePromptWindow();

          const outcome = await Promise.race([driver.settled, watchdog.timedOut, driver.promptFailed, fold.folded]);
          await this.holdIfHandedOff();
          if (outcome === 'folded') {
            flushPendingTools(state);
            return;
          }
          const response = await driver.promptDone()!;
          await this.settleTurnResponse(state, response, output.sawOutput());
          return;
        } catch (err) {
          await this.holdIfHandedOff();
          if (err instanceof TurnTimeoutError) throw err;
          const after = await this.pickUpAfter(err, { conn, ...next, original, promptId, sawText: output.sawText(), input, redial });
          if (!after) throw err;
          next = after;
          driver = newDriver();
          watchdog.rearm();
        }
      }
    } catch (err) {
      await this.holdIfHandedOff();
      this.notePromptFailed(input, err);
      if (this.aborting) return;
      if (err instanceof TurnTimeoutError) {
        const reason = await logWatch.lastReason();
        this.disposeChild();
        if (reason) {
          throw new TurnTimeoutError(`${err.message}. ${this.def.harness} last logged: ${trimReason(reason)}`);
        }
      }
      if (isNotSentRpcError(err)) throw asUndelivered(err);
      throw classifyPromptError(err);
    } finally {
      watchdog.clear();
      stopWatch.clear();
      logWatch.stop();
      unwatchLink();
      fold.stop();
      emitTurnAnchor(state, handlers);
      this.reportUsage(handlers);
      this.cleanupTurnState(closePromptWindow);
      this.quota.turnEnded(this.cwd);
    }
  }

  private sendPrompt(driver: TurnPromptDriver, session: ActiveSession, blocks: ContentBlock[], handlers: AgentStreamHandlers): void {
    this.notYetPrompted = false;
    driver.send(session, blocks);
    handlers.onPrompted?.();
  }

  /** Before the turn reads as over, so that whoever acts on its end has the numbers. */
  private reportUsage(handlers: AgentStreamHandlers): void {
    const used = this.meter.end();
    if (used) handlers.onTurnUsage?.(used);
  }

  private cleanupTurnState(closePromptWindow: () => void): void {
    this.turnStopped = undefined;
    this.turnState = undefined;
    for (const q of [...this.queuedAsks]) q.wake();
    this.onTurnUpdate = undefined;
    this.endTurnWait = undefined;
    this.joinTurn = undefined;
    this.joinedStillQueued = undefined;
    closePromptWindow();
    if (this.endChildAfterStop) {
      this.endChildAfterStop = false;
      console.log(
        `[acp] ${this.conversationId}: stopped with a joined message still queued in the harness; ending the child so it cannot run it (the next message resumes the session)`
      );
      this.disposeChild();
    }
  }

  async steer(input: Pick<RunTurnInput, 'prompt' | 'images' | 'files'>): Promise<SteerOutcome> {
    if (this.promptSent) await this.promptSent;
    if (!this.joinTurn || this.aborting) return 'refused';
    return this.joinTurn(this.blocksOf(input));
  }

  canSteer(): boolean {
    return this.steeringMode !== 'none' || !this.active;
  }

  setFollowUpSink(sink: FollowUpSink): void {
    const first = !this.followUpSink;
    this.followUpSink = sink;
    // Taken back during a turn of its own (takeBack). Never at a later one, whose turn may have lost its end.
    if (first && this.tasks.inOwnTurn()) this.holdRunning();
  }

  abort(): void {
    this.aborting = true;
    this.stopRedial?.abort();
    this.launchHook?.abort();
    if (this.joinedStillQueued?.()) this.endChildAfterStop = true;
    this.cancelledTools = new Set(this.turnState?.toolLedger.keys() ?? []);
    if (this.conn && this.active) {
      this.cancelSent = this.conn.agent.notify('session/cancel', { sessionId: this.active.sessionId }).catch(() => {});
    }
    if (this.turnStopped) this.turnStopped();
    else this.stoppedWhileStarting = true;
  }

  backgroundActive(): boolean {
    return !this.turnState && (this.burstRendering || Date.now() < this.wakeBy);
  }

  /** Silent for longer than any turn may be, its end was lost: it must not hold the process for good. */
  workingAlone(): boolean {
    return !this.turnState && this.tasks.inOwnTurn() && this.ownTurnLeft() > 0;
  }

  supportsReconnect(): boolean | undefined {
    return this.resume.reconnect || (this.active ? false : undefined);
  }

  backgroundTasks(): BackgroundTasksView {
    return this.tasks.view();
  }

  reportsBackgroundTasks(): boolean {
    return HARNESS_PROFILES[this.def.harness].reportsBackgroundTasks === true || this.tasks.heardOfAny();
  }

  watchBackgroundTasks(listener: (view: BackgroundTasksView) => void): void {
    this.tasksListener = listener;
  }

  async stopBackgroundTask(taskId: string): Promise<boolean> {
    const [conn, active] = [this.conn, this.active];
    if (!this.tasks.isStoppable(taskId) || !conn || !active) return false;
    const ack = Symbol(taskId);
    this.stopAcks.add(ack);
    const forget = this.clock.schedule(() => this.stopAcks.delete(ack), STOP_ACK_WAIT_MS);
    let stopped = false;
    try {
      const res: unknown = await conn.agent.request(ASYNC_TASK_STOP_METHOD, { sessionId: active.sessionId, asyncTaskId: taskId });
      stopped = !!res && typeof res === 'object' && (res as { stopped?: unknown }).stopped === true;
    } finally {
      if (!stopped) {
        this.stopAcks.delete(ack);
        forget();
      }
    }
    console.log(`[acp] ${this.conversationId}: stop of background task ${taskId} → ${stopped ? 'stopped' : 'not stopped'}`);
    return stopped;
  }

  async backgroundTaskOutput(taskId: string): Promise<BackgroundTaskOutput | undefined> {
    const file = this.tasks.outputPathOf(taskId);
    if (!file) return undefined;
    return readOutputTail(workspaceFor(this.def, this.cwd), file);
  }

  stopBackground(): boolean {
    if (this.turnState || !this.conn || !this.active) return false;
    if (!this.burstRendering && !this.releaseRunning && !this.workingAlone()) return false;
    const burst = this.followUpState?.state;
    if (burst) this.cancelledTools = new Set(burst.toolLedger.keys());
    console.log(`[acp] ${this.conversationId}: stopping background output on request`);
    this.conn.agent.notify('session/cancel', { sessionId: this.active.sessionId }).catch(() => {});
    if (burst) flushPendingTools(burst, false);
    this.wakeBy = 0;
    void this.closeFollowUp('stopped');
    this.letGoRunning();
    return true;
  }

  async sideQuestion(
    input: { prompt: string; sessionToken: string; onQueued?: () => void },
    handlers: AgentStreamHandlers
  ): Promise<'done' | 'stopped'> {
    if (!this.active && !this.store?.agentSession(this.conversationId, this.def.id)) {
      throw new SideQuestionRefused(`Nothing to ask ${this.def.id} about yet: it has no conversation here. Send it a message first.`);
    }
    await this.ensureStarted(input.sessionToken);
    const refusal = sideQuestionRefusal(this.def.id, this.forkSupport);
    if (refusal) throw new SideQuestionRefused(refusal);
    if (sideQuestionWaits(this.def.harness, this.turnState !== undefined)) {
      console.log(`[acp] ${this.conversationId}: /btw queued until the running turn ends (a ${this.def.harness} fork would carry on with it)`);
      input.onQueued?.();
      await this.untilBetweenTurns();
      await this.ensureStarted(input.sessionToken);
    }
    const [connection, parent] = [this.conn, this.active];
    if (!connection || !parent) throw new Error(`agent "${this.def.id}" went away before the question could be asked`);
    return askOnFork({
      ctx: connection.agent,
      parentId: parent.sessionId,
      cwd: this.cwd,
      support: this.forkSupport,
      prompt: this.blocksOf({ prompt: input.prompt }),
      state: { handlers, lastSegment: 'none', toolLedger: new Map(), toolIndexSeq: 0, subagents: new Map() },
      translate: translateUpdate,
      silenceMs: this.turnTimeoutMs,
      label: this.conversationId,
      track: (forkId, handle) => {
        if (handle) this.sideAsks.set(forkId, handle);
        else this.sideAsks.delete(forkId);
      },
    });
  }

  stopSideQuestions(): number {
    const queued = this.dropQueuedAsks('stopped');
    for (const handle of this.sideAsks.values()) handle.cancel();
    return this.sideAsks.size + queued;
  }

  /** Wait until no turn runs; another turn starting first is waited out too. */
  private async untilBetweenTurns(): Promise<void> {
    while (this.turnState !== undefined) {
      await new Promise<void>((resolve, reject) => {
        const entry = {
          wake: () => {
            this.queuedAsks.delete(entry);
            resolve();
          },
          drop: (e: SideQuestionDropped) => {
            this.queuedAsks.delete(entry);
            reject(e);
          },
        };
        this.queuedAsks.add(entry);
      });
    }
    if (this.disposed) throw new SideQuestionDropped('ended');
  }

  private dropQueuedAsks(why: SideQuestionDropped['why']): number {
    const queued = [...this.queuedAsks];
    for (const q of queued) q.drop(new SideQuestionDropped(why));
    return queued.length;
  }

  async forkFrom(input: {
    sessionId: string;
    sessionToken: string;
    forkPoint?: ForkPoint;
    canCommit?: () => boolean;
  }): Promise<void> {
    if (this.active || this.starting || this.proc) {
      throw new Error(`agent "${this.def.id}" already has a session here; a fork must be its first`);
    }
    this.forkSeed = {
      sessionId: input.sessionId,
      ...(input.forkPoint ? { forkPoint: input.forkPoint } : {}),
      ...(input.canCommit ? { canCommit: input.canCommit } : {}),
    };
    try {
      await this.ensureStarted(input.sessionToken);
    } finally {
      this.forkSeed = undefined;
    }
  }

  canFork(): boolean | undefined {
    return this.forkKnown ? this.forkSupport.fork : undefined;
  }

  async ensureSession(sessionToken: string): Promise<void> {
    await this.ensureStarted(sessionToken);
  }

  private liveTarget(): { ctx: ClientContext; sessionId: string } | undefined {
    return this.conn && this.active ? { ctx: this.conn.agent, sessionId: this.active.sessionId } : undefined;
  }

  modelSelector(): ModelSelector | undefined {
    return this.options.modelSelector();
  }

  setModel(value: string): Promise<string> {
    return this.options.setModel(value, this.liveTarget());
  }

  effortSelector(): EffortSelector | undefined {
    return this.options.effortSelector();
  }

  setEffort(value: string): Promise<string> {
    return this.options.setEffort(value, this.liveTarget());
  }

  sessionOptions(): SessionOption[] | undefined {
    return this.options.sessionOptions();
  }

  setOption(id: string, value: string): Promise<SessionOption[]> {
    return this.options.setOption(id, value, this.liveTarget());
  }

  permissionModes(): SessionModeSelector | undefined {
    return this.options.permissionModes();
  }

  async applyPermissions(): Promise<void> {
    const live = this.liveTarget();
    if (!live) return;
    await this.options.reapplyPermissionLevel(live.ctx, live.sessionId);
  }

  reclaimState(): ReclaimState {
    if (!this.proc || !this.active) return 'no-child';
    return this.canResume() ? 'resumable' : 'unresumable';
  }

  processSignal(): AbortSignal | undefined {
    return this.gone?.signal;
  }

  dispose(): void {
    this.disposed = true;
    this.quota.dispose();
    this.dropQueuedAsks('ended');
    this.stopRedial?.abort();
    this.disposeChild();
  }
}

/** What an agent's asks are withdrawn with when its process ends (AcpSession.gone), as the log says it. */
const AGENT_GONE = 'the agent went away';

const whyWithdrawn = (withdrawn: AbortSignal): string => (withdrawn.reason === AGENT_GONE ? AGENT_GONE : 'taken back by the agent');

/** `work`, or a PreLaunchCancelled as soon as `signal` trips; `work` itself goes on. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new PreLaunchCancelled('stopped while starting'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new PreLaunchCancelled('stopped while starting'));
    signal.addEventListener('abort', onAbort, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * A turn handed over mid-way (AcpSession.handOver) is the next process's to end: this one's must
 * not report it failed, stopped or done, nor clear the conversation's in-flight mark.
 */
function neverEnds(): Promise<never> {
  return new Promise<never>(() => {});
}

/** What an AcpSession hands over (handOver / takeBack): JSON, read only by this file. */
interface HandedOverAcp {
  sessionId: string;
  cwd: string;
  loadSession: boolean;
  resume: ResumeSupport;
  steering: SteeringMode;
  /** Absent when it does not, and from 3.105.0 or before: the watch for a folded prompt stays on. */
  settlesFolded?: boolean;
  image: boolean;
  embeddedContext: boolean;
  fork: ForkSupport;
  configOptions?: SessionConfigOption[];
  modes?: SessionModeState;
  tasks: BackgroundTaskBoardSnapshot;
  subagents: Array<[string, string]>;
  /** Absent in a handover from before 3.100.2. */
  subagentRuns?: Array<[string, SubagentRun]>;
  /** Absent in a handover from 3.113.0 or before. */
  usage?: TurnMeterState;
  relayTag?: string;
  /** Absent in a handover from before 3.88.0: that process's connection numbered from 0. */
  rpc?: RpcLedgerState;
  inTurn?: boolean;
  /** A `/stop` had been sent and its turn had not ended yet. */
  stopping?: boolean;
}

/** From a process that did not count: the sub-agents there are by now are not this turn's. */
function uncountedTurn(state: HandedOverAcp): TurnMeterState {
  const agents = [...new Set((state.subagentRuns ?? []).map(([id]) => agentOf(id)))];
  return { session: state.sessionId, agents, calls: [], counted: agents.length };
}

/** An agent's definition as a fingerprint: a handed-over process is taken back only by the same one. */
export function agentFingerprint(def: AgentDef): string {
  return createHash('sha256').update(JSON.stringify(def)).digest('hex').slice(0, 16);
}

/** The part of a definition a process already running still depends on (HandedOverAgent.carriage). */
function carriageFingerprint(def: AgentDef): string {
  const relay = harnessRelay(def);
  const { id, upstream, paths, observeHeaders } = relay?.spec ?? {};
  return createHash('sha256')
    .update(JSON.stringify([def.harness, relay?.envVar, id, upstream, paths, observeHeaders]))
    .digest('hex')
    .slice(0, 16);
}

function isReadableHandedOverAcp(state: Record<string, unknown>): boolean {
  return (
    typeof state['sessionId'] === 'string' &&
    state['sessionId'].length > 0 &&
    typeof state['cwd'] === 'string' &&
    Array.isArray(state['subagents']) &&
    typeof state['tasks'] === 'object' &&
    state['tasks'] !== null
  );
}

/**
 * Whether a process whose agent was redefined is taken back all the same, to finish what it is on: a
 * reload lets it (ConversationTurns.respawnAgents), and so does a restart. With nothing under way, the
 * next message starts the new definition.
 */
function worthFinishing(def: AgentDef, handed: HandedOverAgent): boolean {
  if (handed.carriage !== carriageFingerprint(def) || def.host !== handed.hostId) return false;
  // The turn's mark beside the state stays with the registry (ConversationRegistry.handOver).
  const { inTurn, tasks } = handed.state as unknown as Partial<HandedOverAcp>;
  return inTurn === true || (Array.isArray(tasks?.live) && tasks.live.length > 0) || tasks?.ownTurn !== undefined;
}

function emitTurnAnchor(state: TurnState, handlers: AgentStreamHandlers): void {
  if (!state.textMessageId) return;
  const sha256 = `sha256:${createHash('sha256').update(state.textMessageBody ?? '').digest('hex')}`;
  handlers.onTurnAnchor?.({ messageId: state.textMessageId, sha256 });
}

function classifyPromptError(err: unknown): unknown {
  if (err instanceof TurnFailure) return err;
  const classified = readPromptErrorFailure(err);
  if (!classified) return err;
  const failure = new TurnFailure(classified.message, classified.reason, false, turnFactsOf(err));
  if (err instanceof Error && err.stack) failure.stack = err.stack;
  return failure;
}
