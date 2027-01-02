import type {
  AgentCommand,
  AgentElicitation,
  AgentGoal,
  AgentPermissionRequest,
  ContextCompaction,
  EffortSelector,
  ElicitAnswer,
  ModelSelector,
  PermissionAnswer,
  PlanStep,
  QuotaPool,
  SessionModeSelector,
  SessionOption,
  SteerOutcome,
  ToolEvent,
  ToolFinishEvent,
  TurnFailureReason,
} from '../types.js';
import type { BackgroundTaskOutput, BackgroundTasksView, TurnUsage } from '../types.js';
import type { PromptImageType } from '../core/attachment-ingest.js';
import type { AgentDef } from '../config/schema.js';
// ModelSelector lives in types.ts rather than here: core/model-menu.ts renders it into a paginated
// button menu, and core may not import daemon/. Re-exported so the runtimes keep one import site.
// EffortSelector likewise, for core/effort-menu.ts; SteerOutcome for core/inbound-merger.ts;
// SessionModeSelector for core/settings.ts.
export type { EffortSelector, ModelSelector, SessionModeSelector, SteerOutcome };

/** Truncation point passed to ACP `session/fork` via `_meta.jetbrains.air.fork` (inclusive of this assistant message). */
export interface ForkPoint {
  messageId: string;
  messageFingerprint?: string;
  messageOccurrence?: number;
}

/** Main agent's last assistant text anchor reported at turn end for `/rewind` and `/fork <N>`. */
export interface TurnAnchor {
  messageId: string;
  sha256?: string;
}

/**
 * Thin wrapper over the agent runtime (ACP implementation in agent-acp.ts). One AgentSession per session
 * key, context retained across turns. Under the ACP resident process the token is a per-session stable
 * value, injected into the child env at spawn so the session's reverse CLI (fleetherd) can connect back to
 * the daemon and locate "current session → current channel".
 */

export interface AgentStreamHandlers {
  /** Text delta → StreamBuffer.push */
  onText(delta: string): void;
  /** Tool start → ToolRenderer.onToolStart */
  onToolStart(evt: ToolEvent): void;
  /** Tool finish → ToolRenderer.onToolFinish (accumulate mode marks the bubble ✓/✗ + duration) */
  onToolFinish(evt: ToolFinishEvent): void;
  /** Body segment switch (around tools) → flush current buffer and start a new segment */
  onSegmentBreak(): void;
  /** An ended subagent was set going again (acp-native-subagents.ts); its tools may never be reported. */
  onSubagentResume?(parent: string, name: string): void;
  /**
   * A subagent ended, named by the call that started it (`ToolEvent.parent`) — claude's native
   * subagent sessions (acp-native-subagents.ts). Optional: without it a card ends with its call or turn.
   * `since`: it started then, under a previous gateway process, which drew its card.
   */
  onSubagentEnd?(parent: string, ok: boolean, name?: string): void;
  /**
   * Agent dynamically reports its available-commands list (ACP `available_commands_update`).
   * Optional: not every harness / turn sends it (usually once after first-turn startup, then on change).
   * The daemon registers native platform slash from it.
   */
  onAvailableCommands?(cmds: AgentCommand[]): void;
  /**
   * Agent reports live context usage (ACP `usage_update`): tokens currently in context and the
   * window size. Optional — a harness that never sends it leaves the footer's context segment
   * absent rather than showing a guessed number.
   *
   * Sent repeatedly within a turn (claude-agent-acp emits one mid-stream per assistant message and
   * one at turn end); each is a full snapshot, so consumers overwrite rather than accumulate.
   */
  onUsage?(usage: AgentUsage): void;
  /**
   * A turn of the agent's is over, however it ended: what it used (turn-meter.ts). Once for a turn
   * the agent got, and once for each stretch it works by itself with no turn open.
   */
  onTurnUsage?(used: TurnUsage): void;
  /**
   * The model actually serving this session, as the harness reports it (ACP session config option
   * `model`). More accurate than config: the `claude` harness takes its model from ANTHROPIC_MODEL
   * and resolves aliases like `opus[1m]` internally, so only the harness knows the concrete model.
   * Fired once after session startup and again on any `config_option_update`.
   */
  onModel?(model: string): void;
  /**
   * The session's reasoning effort (ACP config option in the `thought_level` category), for the
   * footer. Fired at turn start when there is one, and on every `config_option_update` — with
   * undefined when the update no longer carries a level, so a stale one is cleared, not kept.
   */
  onEffort?(effort: string | undefined): void;
  /**
   * The agent's own session settings (SessionOption — ACP select options in a `_` category), for
   * the status strip. Fired when onModel is, and on every `config_option_update` with the whole set,
   * empty included, so a setting the agent stopped offering is cleared rather than kept.
   */
  onOptions?(options: SessionOption[]): void;
  /**
   * The main agent's task list (ACP `plan`), the whole list each time — empty when the harness
   * cleared it. A subagent's own list never arrives here (agent-acp-translate.ts ingestPlan).
   */
  onPlan?(steps: PlanStep[]): void;
  /**
   * The agent stopped mid-turn to ask the user something (ACP `elicitation/create`), and is
   * blocked on the answer. Resolve with the user's choice, `decline`, or `cancel`.
   *
   * Turn-scoped rather than session-scoped because the question needs somewhere to be asked: the
   * turn is what knows the platform and address the conversation is currently answering in. A
   * question arriving with no turn open has no such lane, and is cancelled by the runtime.
   *
   * Optional, and absent means "cancel it": a client that cannot render the question must say so
   * rather than answer for the user. On the `claude` harness the model then reports the question
   * as unanswered instead of proceeding on a guess.
   *
   * `withdrawn` aborts when the agent takes the question back, or its process ends: the card is
   * closed as no longer needed, and the answer is `cancel`.
   */
  onElicit?(request: AgentElicitation, withdrawn?: AbortSignal): Promise<ElicitAnswer>;
  /**
   * The agent asks leave to run a tool, and its permission level asks (`plan`, `ask`, `edits`): put
   * it to the user and resolve with what became of it (see PermissionAnswer). Same lane, same
   * blocking contract and same `withdrawn` as onElicit.
   *
   * Absent means nobody can be asked, and the runtime declines with the agent told why — never
   * approves, since a level that asks is a promise that nothing it asks about runs unseen.
   */
  onPermission?(request: AgentPermissionRequest, withdrawn?: AbortSignal): Promise<PermissionAnswer>;
  /**
   * Something worth saying about this turn that is not part of the agent's reply: the harness
   * logged an error and is retrying (see harness-log.ts), or reported a retry, an advisory or a
   * failure over ACP itself (see session-failure.ts).
   *
   * Sent as its own message rather than pushed into the streaming body, because the body belongs to
   * the agent: folding a gateway diagnostic into it would leave a sentence the agent never wrote
   * sitting inside its answer, and the footer would then count it as output.
   *
   * Optional, and absent means the runtime stays quiet — a client with nowhere to put an aside is
   * not a reason to fail the turn.
   */
  onNotice?(text: string): void;
  /**
   * The gateway is restarting and this turn goes on under its next process (handover.ts): put what
   * the turn has said so far on screen, say that it carries on, and resolve once that is out.
   */
  onHandedOver?(): Promise<void>;
  /**
   * A picture in the agent's reply (an ACP `image` block in `agent_message_chunk`), to be shown in
   * the chat between the text around it. As the wire carries it: `mimeType` is the agent's claim,
   * not yet checked against the bytes — the consumer sniffs them (see agent-image.ts).
   *
   * Optional, and absent means the picture is not shown: a render with nowhere to put one (a `/btw`
   * answer) says so in the log rather than failing the turn.
   */
  onImage?(image: AgentImage): void;
  /**
   * A file attachment in the agent's reply (an ACP `resource` block in `agent_message_chunk`),
   * sent into the chat as a downloadable file between the text around it.
   */
  onFile?(file: AgentFile): void;
  /**
   * The goal the agent is pursuing changed (claude's `/goal`, daemon/claude-goal.ts); `null` when it
   * was cleared. A full snapshot each time, like onUsage. For the status strip only.
   */
  onGoal?(goal: AgentGoal | null): void;
  /**
   * A piece of the agent's thinking (ACP `agent_thought_chunk`), shown as a folded row in the tool
   * bubble. Given only by a render whose platform shows thoughts (PlatformCapabilities.thoughts);
   * absent, a thought is dropped where it is read and nothing else about the turn changes.
   */
  onThought?(delta: string): void;
  /**
   * The agent is compacting its context, or that ended (ACP `compaction_update`). Every report of
   * one compaction has the same id; an end may come twice, the second time with its numbers.
   */
  onCompaction?(compaction: ContextCompaction): void;
  /** Main agent's last text message anchor for rewind / truncated fork, emitted at turn end. */
  onTurnAnchor?(anchor: TurnAnchor): void;
  /** The prompt is with the agent: from here on a restart does not send it again (`turnNotStarted`). More than once when it had to be sent anew. */
  onPrompted?(): void;
  /**
   * The turn ended on a refusal that explained itself (ACP `stopReason: "refusal"` after visible
   * output — see session-failure.ts): not a failure in the chat, but not an answer either. What
   * the turn is filed as, and what a sub-agent's parent and a scheduled task's history are told.
   */
  onRefused?(message: string): void;
}

/** One picture an agent sent back (AgentStreamHandlers.onImage). */
export interface AgentImage {
  /** base64, no `data:` prefix — ACP `ImageContent.data`. */
  data: string;
  /** What the agent says it is. Never trusted: the bytes are sniffed before anything is sent. */
  mimeType: string;
  /** A file name the agent gave it (the last segment of ACP `ImageContent.uri`), when it gave one. */
  name?: string;
}

/** One file an agent sent back (AgentStreamHandlers.onFile, from an ACP `resource` block). */
export interface AgentFile {
  /** Base64-encoded bytes (ACP `BlobResourceContents.blob`), mutually exclusive with `text`. */
  data?: string;
  /** UTF-8 text payload (ACP `TextResourceContents.text`), mutually exclusive with `data`. */
  text?: string;
  /** Optional MIME type claimed by the agent. */
  mimeType?: string;
  /** A file name the agent gave it (the last segment of ACP `resource.uri`), when it gave one. */
  name?: string;
}

/**
 * Where output that arrives OUTSIDE a turn goes.
 *
 * ── Why a harness produces output with no turn open ─────────────────────────────────────────────
 * Because Claude Code's background work outlives the turn that started it, by design. A
 * `run_in_background` Bash call, or a background Task, returns immediately; the agent ends its turn
 * saying it will report back; and when the process exits the SDK re-invokes the model on its own
 * with a task-notification. claude-agent-acp settles the ACP prompt at the turn's terminal `result`
 * precisely so the client unlocks instead of waiting on that background work (its own comment cites
 * issue #773), and then keeps emitting the followup's `session/update` notifications with no prompt
 * in flight — stating outright that "the consumer keeps draining afterward (absorbing idle and
 * forwarding any background output)".
 *
 * fleetherd used to break that contract: the read loop stopped at `stop`, so every character
 * the agent produced after a long script finished landed in the SDK's queue unread and was cleared
 * as residue at the start of the next turn. From the chat side the conversation simply went silent
 * after "I've started it in the background, I'll let you know" — the exact bug this seam exists for.
 *
 * ── The lazy shape, and what it protects ────────────────────────────────────────────────────────
 * `handlers()` is asked for once per burst and must always answer, because the metadata half
 * (title / usage / model) has to be recorded whether or not anything is rendered. The RENDERING
 * half opens a fresh message only when text or a tool actually arrives — otherwise a lone
 * `session_info_update`, which claude-agent-acp sends after every single turn, would post an empty
 * "background update" bubble to every conversation forever.
 */
export interface FollowUpSink {
  /**
   * Handlers for one burst of out-of-turn output. Called once when the burst starts; the same set
   * is reused until `close()`.
   */
  handlers(): AgentStreamHandlers;
  /**
   * The burst is over — finalize whatever was opened (flush the tail, append the footer).
   *
   * Called when the harness reports a completed result, when a new turn takes over, or when the
   * burst goes quiet. `stopped` when it was cut off instead of finishing: `/stop`, a new turn
   * taking the lane, or the child exiting mid-burst. That is the difference between a turn the
   * library can call `done` and one it must call `stopped` — the words on screen are the same,
   * the answer to "did it finish" is not. Idempotent, and a no-op when nothing was ever rendered.
   *
   * Returns a promise so a caller that is about to write into the SAME lane can order itself
   * behind the flush. That is not a nicety: in the default `once` delivery mode the burst's entire
   * body is sent by this call, so a new turn's reply streaming concurrently would leave the
   * background report printed underneath an answer it has nothing to do with — with its own `⏱`
   * marker orphaned above both.
   */
  close(reason?: 'done' | 'stopped'): void | Promise<void>;
  /**
   * The agent is at work with no turn open and perhaps nothing to show: the conversation reads as
   * running until the returned release is called. Held beside a burst's own and a turn's, so whichever
   * ends last is what stops it. Undefined when there is nowhere to show it.
   */
  holdRunning?(): (() => void) | undefined;
}

/** Live context usage from the agent (ACP UsageUpdate: `used` / `size`). */
export interface AgentUsage {
  /** Tokens currently in context. */
  used: number;
  /** Total context window size in tokens. */
  size: number;
  /**
   * Cumulative session cost, when the harness reports one (ACP `UsageUpdate.cost`). Absent on most
   * snapshots: claude-agent-acp sends it only with the one tied to a finished result, and codex-acp
   * never does. Probed on claude-agent-acp 0.81.0 (2026-09-30): it grows across turns ($0.319 →
   * $0.327) and carries on from there after the child is killed and the session reloaded ($0.337),
   * so it is the SESSION's total, not the process's — which is what lets the gateway quote it.
   */
  cost?: { amount: number; currency: string };
}

/** One picture as a runtime sends it: core's `PromptImage`, base64'd for the wire. */
export interface TurnImage {
  name: string;
  /** Sniffed from the bytes, never the platform's claim (see core `sniffImageType`). */
  mimeType: PromptImageType;
  /** base64, no `data:` prefix — the shape ACP's `ImageContent.data` takes. */
  data: string;
}

/** One non-image file as a runtime sends it: base64'd for ACP's `EmbeddedResource.blob`. */
export interface TurnFile {
  name: string;
  /** `file://` URI carrying the saved path (basename is the original filename). */
  uri: string;
  mimeType: string;
  /** base64, no `data:` prefix — the shape ACP's `BlobResourceContents.blob` takes. */
  data: string;
}

export interface RunTurnInput {
  /** Merged user input (already assembled into one segment). */
  prompt: string;
  /**
   * Pictures the user sent, for a runtime that can put them in front of the agent as pictures.
   * `prompt` names every one of them by its saved path regardless, so a runtime that cannot (agy,
   * or an ACP harness whose `initialize` does not claim `promptCapabilities.image`) drops these,
   * logs that it did, and still leaves the agent a file it can open.
   */
  images?: TurnImage[];
  /**
   * Non-image files the user sent, for a runtime whose ACP `initialize` claims
   * `promptCapabilities.embeddedContext`. Dropped silently for runtimes that do not claim it
   * (they still have the saved paths in `prompt`).
   */
  files?: TurnFile[];
  /**
   * per-session stable token (injected into the agent child env as FLEETHERD_TURN_TOKEN at spawn).
   * Reverse commands use it to connect back; the daemon resolves it to the current turn's channel. Same value every turn.
   */
  sessionToken: string;
  /** Per-turn model override; defaults to agent.model. Under ACP, model is usually fixed at newSession, so overrides typically apply next session. */
  model?: string;
  /** Reconnect to an already-submitted turn to stream/fetch its latest reply without resending input. */
  reconnect?: boolean;
  /**
   * The same for the same input, a Retry of it included (failed-input.ts promptIdOf): sent to an agent
   * that declares `promptId`, which takes a prompt at most once (agent-reconnect.ts).
   */
  promptId?: string;
  /**
   * The topic this turn runs in (`<platform>:<channel>[/<thread>]`), when the platform supports
   * nested sub-agent topics. Handed to `connect` agents so they can attach sub-tasks to this topic
   * through the external MCP entrance instead of opening a separate coordination topic.
   */
  topic?: string;
}

export interface AgentSession {
  /** The conversation this agent instance serves (the factory's key). */
  readonly conversationId: string;
  /**
   * Run one turn, translating runtime stream events to handlers.
   * resolve = turn ended naturally; reject = error; abort() can interrupt.
   */
  runTurn(input: RunTurnInput, handlers: AgentStreamHandlers): Promise<void>;
  /**
   * Hand a message to the turn that is running right now, for the harness to take in at its own next
   * natural point — between tool calls, before its next request to the model — the way a coding
   * agent's CLI treats what is typed while it works. Nothing is cancelled: the tool running now
   * finishes, and the turn's reply answers the new message too. The turn ends only once it has.
   *
   * `refused` whenever that cannot be promised: no turn running, the turn already ending, a cancel
   * under way, or a harness with no way to take input mid-turn. The caller still owns the message
   * then, and sends it as the next turn.
   *
   * Optional: a runtime with no notion of it omits it, which reads as `refused` every time.
   */
  steer?(input: Pick<RunTurnInput, 'prompt' | 'images' | 'files'>): Promise<SteerOutcome>;
  /** Whether this session can currently take a message mid-turn (false for `steeringMode === 'none'`). */
  canSteer?(): boolean;
  /** Interrupt the current turn (`/stop`). */
  abort(): void;
  /**
   * Install the destination for output this session produces outside any turn (see FollowUpSink).
   *
   * Optional so a runtime with no notion of out-of-turn output simply omits it, and idempotent —
   * TurnRunner installs the same sink at the top of every turn rather than tracking whether this
   * session has one yet, because a session can be rebuilt underneath it (crash, `/cd`, idle
   * reclaim) and a sink installed once would then be attached to a dead child.
   */
  setFollowUpSink?(sink: FollowUpSink): void;
  /**
   * Cancel background work that is producing output right now — a follow-up burst (see
   * FollowUpSink) — and report whether there was any.
   *
   * `abort()` cannot do this, because it is scoped to a turn and a burst has none: the harness
   * re-invoked itself when a background task finished, so from the gateway's side the merger is
   * idle and `/stop` used to answer "Nothing is running here" while tool bubbles were still
   * appearing above it. The cancel itself does reach that work — claude-agent-acp's `cancel()`
   * interrupts the SDK query whether or not a prompt is in flight (verified in 0.81.0,
   * acp-agent.js `cancel`, 2026-09-24).
   *
   * True as well before the first output, for as long as the conversation reads as running for it
   * (FollowUpSink.holdRunning) or the harness says it is in a turn of its own (workingAlone).
   *
   * False otherwise, including the stretch BETWEEN bursts where the agent is waiting on a background
   * process: no model cycle is running then, so there is nothing a cancel could interrupt and saying
   * otherwise would be untrue. Also false while a turn is running — that is `abort()`'s job, and the
   * merger already routes `/stop` there.
   *
   * Optional so a runtime with no out-of-turn output simply omits it; `/stop` then reports idle.
   */
  stopBackground?(): boolean;
  /**
   * Whether a follow-up burst is putting output on screen right now, with no turn running — the
   * work stopBackground stops — or is about to: a background task just ended and the harness has
   * not answered it yet (claude: TASK_WAKE_GRACE_MS, cleared as soon as the answer renders).
   *
   * Read by a restart's wait for the work in progress (ConversationRegistry.turnsInProgress): the
   * merger is idle during a burst, so the gateway used to count nothing in progress and stop at
   * once, cutting the agent off mid-work. On 2026-11-18 that agent was running the gateway's own
   * update over ssh, and the update died with it, leaving the gateway down for nine hours.
   *
   * Optional, like stopBackground: a runtime with no out-of-turn output never has one.
   */
  backgroundActive?(): boolean;
  /**
   * Whether the agent is running a turn nobody prompted, by its harness's own word (claude-agent-acp's
   * `turn` task: answering a finished background task, a wakeup it scheduled), output or not. It says
   * more than backgroundActive while the agent thinks or a tool of its runs long. Apart from it because
   * a restart that hands the agent over cuts nothing off here, where output being drawn is.
   */
  workingAlone?(): boolean;
  /**
   * Whether a restart would hand this session's agent to the next gateway process instead of
   * stopping it (handover.ts): its background tasks then go on running, and a restart need not wait
   * for the ones it is waiting on. A turn, or output being put on screen, is still waited for.
   */
  survivesRestart?(): boolean;
  /**
   * Whether a restart now would leave the turn in progress running for the next gateway process
   * instead of cutting it off, so a restart need not wait for it (AcpSession.turnSurvivesRestart).
   */
  turnSurvivesRestart?(): boolean;
  /** Taken back mid-turn from the previous gateway process, and that turn has not run here yet. */
  takesOverTurn?(): boolean;
  /**
   * Its process was started by a definition that has changed since, and a restart took it back to
   * finish what it is on (ConversationRegistry.takeBack).
   */
  runsOldDefinition?(): boolean;
  /**
   * A turn is running whose prompt has not reached the agent yet (it is starting, or its host cannot
   * be reached): a restart carries that turn's input to the next process instead of waiting.
   */
  turnNotStarted?(): boolean;
  /**
   * The restart's half of turnNotStarted: the turn never ends in this process, and the chat is told
   * it carries on; resolves once that is out.
   */
  letGoOfTurnStart?(): Promise<void> | undefined;
  /**
   * The background tasks the harness reports on its own (claude's AIR `asyncTasks`: background Bash,
   * Monitor, workflows): the ones still going and the last few that ended. Kept per session, not per
   * turn — a background task outlives the turn that started it — and ended as `stopped` when the
   * child goes. Undefined for a runtime whose harness reports none.
   */
  backgroundTasks?(): BackgroundTasksView | undefined;
  /** Whether its harness says what it leaves running, so that none in backgroundTasks() means that there is none. */
  reportsBackgroundTasks?(): boolean;
  /**
   * Be told whenever backgroundTasks() changes, with the new view. Re-installed every turn, like
   * setFollowUpSink, and the last one installed is the one called. Never called with a turn's
   * handlers: a task's progress is not output, and must never open a follow-up bubble.
   */
  watchBackgroundTasks?(listener: (view: BackgroundTasksView) => void): void;
  /**
   * Stop one background task without touching the turn (claude: `_session/async_task/stop`). False
   * when it is not a live task the harness said it can stop, or the harness answered it did not.
   */
  stopBackgroundTask?(taskId: string): Promise<boolean>;
  /**
   * The end of one task's output, read on the agent's machine from the file the harness named for
   * it. The id is all a caller gives: the path is the harness's, never the caller's. Undefined when
   * the task is unknown or named no file.
   */
  backgroundTaskOutput?(taskId: string): Promise<BackgroundTaskOutput | undefined>;
  /**
   * Whether this agent supports reconnecting to an interrupted turn to fetch its latest output
   * without resending the user's message (advertised in ACP `agentCapabilities._meta.fleetherd.reconnectTurn`).
   * Undefined while it has not said.
   */
  supportsReconnect?(): boolean | undefined;
  /**
   * Ask a side question (`/btw`): answered from everything the conversation holds, without
   * stopping the turn that may be running, and without the question or its answer becoming part of
   * the conversation's context.
   *
   * Under ACP that is `session/fork` — a copy of the session in the same child, asked once and
   * deleted. The handlers get the copy's text, tools and any permission it asks for; nothing it
   * reports about the session (usage, model, title) is passed on, since it describes the copy.
   *
   * Resolves `stopped` when `/stop` cut the answer off (stopSideQuestions), `done` otherwise. Rejects
   * with a SideQuestionRefused, whose message is written for the user, when it cannot be asked here
   * at all — nothing to fork yet, an agent that declares no fork — and with an ordinary error when
   * the asking failed.
   *
   * Where a fork taken mid-turn would carry on with the turn (opencode), it waits for the turn to
   * end instead, calling `onQueued` once when it starts waiting, and rejects with a
   * SideQuestionDropped if `/stop` or the end of the session drops it before then.
   *
   * Optional: a runtime that has no notion of it omits it, and the gateway says so.
   */
  sideQuestion?(
    input: { prompt: string; sessionToken: string; onQueued?: () => void },
    handlers: AgentStreamHandlers
  ): Promise<'done' | 'stopped'>;
  /** Cancel every side question still being answered or waiting to be (`/stop`), returning how many there were. */
  stopSideQuestions?(): number;
  /**
   * Begin this conversation as a copy of another one's session (`/fork`): the child is started, and
   * instead of `session/new` it asks `session/fork` of `sessionId` — the other conversation's stored
   * session — and keeps the copy as its own, recorded like any session so a reclaim or restart
   * reloads it. It must be the first thing this conversation's session does; a session already up
   * is refused rather than replaced.
   *
   * The copy is made in THIS conversation's child, not in the source's, because that is the only
   * arrangement every probed harness takes (acp-fork.ts): codex will not load a fork while the
   * process that made it is alive, and every one of them forks a session another process holds.
   *
   * Rejects with ForkRefused when the agent declares no fork, and with an ordinary error when the
   * fork could not be made. Optional: a runtime with no notion of it omits it, and `/fork` says so.
   */
  forkFrom?(input: {
    sessionId: string;
    sessionToken: string;
    forkPoint?: ForkPoint;
    canCommit?: () => boolean;
  }): Promise<void>;
  /**
   * Whether this session's agent declares `session/fork` — undefined until a child of it has answered
   * `initialize`, since that answer is the only place it is said. Non-spawning, like modelSelector.
   */
  canFork?(): boolean | undefined;
  /**
   * The live session's model selector, or undefined when the harness exposes none.
   *
   * Non-spawning: reports what is already known and never starts a child. A caller that wants an
   * answer for a conversation which has not run yet must ask for one with `ensureSession` first —
   * see the note there for why that used to be refused outright.
   */
  modelSelector?(): ModelSelector | undefined;
  /**
   * Bring the session up — spawn the child, `session/new` or `session/load` — without running a turn.
   *
   * Exists because a model list is not knowable without it. Under ACP the selector arrives as part
   * of the `session/new` response, so before a conversation's first turn there is genuinely nothing
   * to show; `modelSelector()` used to answer undefined and the gateway told the user to "send a
   * message, then /model".
   *
   * That was the wrong trade, and the flow it broke is the common one: pick a directory with `/cd`,
   * pick a model, then start work. `/cd` even makes it worse than a fresh conversation — it drops
   * the session so the next `/model` has nothing to read either. The child being started here is
   * the same child the next message would have started anyway, so the cost is bounded to bringing
   * it forward; the reason to keep this separate from `runTurn` is that no prompt is sent and no
   * context is consumed.
   *
   * Resolving means "a selector may now be available", not that one is — a harness with no model
   * selector at all is a normal outcome, and callers must still handle `modelSelector()` returning
   * undefined. Rejects when the session cannot be established (harness missing, auth required), and
   * that rejection is worth surfacing: it is the real reason, where "no selector yet" was a guess.
   *
   * Optional so a runtime with nothing to warm up (or nothing to warm it with) simply omits it.
   */
  ensureSession?(sessionToken: string): Promise<void>;
  /**
   * Switch the live session's model, returning the name the harness reports afterwards.
   *
   * Applies to the RUNNING session (ACP `session/set_config_option`), and is remembered so a later
   * restart of the same conversation's child re-applies it instead of falling back to config.
   * Rejects when there is no session, no selector, or the harness refuses the value.
   */
  setModel?(value: string): Promise<string>;
  /**
   * The live session's reasoning-effort selector, or undefined when its current model offers none.
   *
   * Non-spawning, like modelSelector — `ensureSession` first for a conversation that has not run.
   * Undefined is a per-MODEL answer, not a per-harness one: opencode and codex both offer levels
   * for some models and not others, so it can change with a `/model`.
   */
  effortSelector?(): EffortSelector | undefined;
  /**
   * Switch the live session's reasoning effort, returning the level the harness reports afterwards.
   *
   * Remembered like setModel's choice, and re-applied on every rebuilt child — which, unlike the
   * model, is not optional: probed 2026-09-23, claude-agent-acp 0.81.0 and codex-acp 1.13.0 both
   * answer `session/load` at their DEFAULT level, not the one the session was left on (opencode
   * 2.0.14 keeps it). So an idle reclaim would otherwise quietly undo the user's choice.
   * Rejects when the live session offers no levels or the harness refuses the value.
   */
  setEffort?(value: string): Promise<string>;
  /**
   * The session's own settings (SessionOption) as the agent last reported them, or undefined when no
   * session has reported any config yet. Non-spawning, like modelSelector.
   */
  sessionOptions?(): SessionOption[] | undefined;
  /**
   * Set one of those settings on the live session, returning the whole set as the agent reports it
   * afterwards. Rejects when there is no live session, the option is not one of them, or the agent
   * refuses — its error message is the sentence to show, since only the agent knows why (a setting
   * it has locked, a value it no longer has).
   *
   * Unlike setModel and setEffort, nothing is remembered or re-applied: the agent keeps these across
   * a reload itself, and a gateway that put back what it last saw would overrule the agent's own
   * later changes to it.
   */
  setOption?(id: string, value: string): Promise<SessionOption[]>;
  /**
   * The live session's modes, or undefined when there is no session or its harness reports none.
   * Non-spawning, like modelSelector; the settings screen reads it to offer the permission levels
   * this agent's harness can honour (core/permission-levels.ts offeredLevels).
   */
  permissionModes?(): SessionModeSelector | undefined;
  /**
   * Put the live session in the mode its agent's permission level means, after `/setting` or
   * `/reload` changed the level (agent-acp.ts applyPermissionLevel). A no-op without a live child — the next start
   * applies it — and best-effort: it never rejects.
   */
  applyPermissions?(): Promise<void>;
  /**
   * Whether this session's resident child could be shut down right now without losing anything.
   *
   * Answers exactly one question, asked only by the registry's idle sweeper: is there a process
   * worth reclaiming here, and would the NEXT turn be able to pick the conversation back up?
   *
   * Absent (a runtime that does not implement it) is read as `unresumable` — never reclaimed.
   * Silently restarting a user's task is the one degradation this gateway refuses, so a runtime
   * that cannot state its own resumability does not get guessed at.
   */
  reclaimState?(): ReclaimState;
  /** Aborts when the current child process exits or is torn down; undefined when no child is running. */
  processSignal?(): AbortSignal | undefined;
  /**
   * Release the session: abort the running turn and drop continuation context (shut down the ACP
   * child). Called on idle reclaim and on shutdown.
   *
   * Not a terminal operation on the handle: both runtimes reset their connection handles and
   * respawn on the next turn (the same self-healing path a crashed child takes), which is what lets
   * the sweeper reclaim a process while keeping the session object — and with it, the conversation's
   * runtime model choice.
   */
  dispose(): void;
}

/**
 * Whether a session's resident child can be reclaimed (killed) without costing the user anything.
 *
 * - `no-child`   — nothing is running; reclaiming would free nothing.
 * - `resumable`  — a child is up AND its context id is recorded where the next turn can replay it
 *                  (ACP `session/load`, agy `--conversation`). Killing it costs a respawn, not a
 *                  conversation. This is the same path a daemon restart already takes.
 * - `unresumable`— a child is up but its context exists only inside that process. Never reclaimed.
 */
export type ReclaimState = 'no-child' | 'resumable' | 'unresumable';

/**
 * A session's agent left running across a gateway restart (daemon/handover.ts): where its process
 * runs, and the runtime's own state, which only the runtime that wrote it reads. Plain JSON — it
 * crosses from one gateway process to the next in a file.
 */
export interface HandedOverAgent {
  hostId: string;
  childId: string;
  /** The agent's definition when it was handed over (agentFingerprint). */
  def: string;
  /**
   * What its running process needs unchanged to go on under a new definition: its harness and its
   * relay (carriageFingerprint). Absent from a gateway before 3.105.0.
   */
  carriage?: string;
  state: Record<string, unknown>;
  /** Handed over mid-turn: the next process runs a turn that only waits for that one's answer. */
  inTurn?: boolean;
  /** Not written to the file: resolves once the turn's output so far is on screen (onHandedOver). */
  flushed?: Promise<void>;
}

/**
 * A turn failure the runtime could put a reason to (see TurnFailureReason for the vocabulary).
 *
 * Thrown by the runtimes in place of a plain Error wherever they know WHY, so that
 * `hooks.turnFailed` can tell an upstream 5xx worth continuing after from a missing login that no
 * amount of continuing fixes. The message is unchanged: it is still the sentence the chat shows.
 * Anything thrown that is not one of these reads as `other` (turnFailureReason).
 *
 * Here, in the interfaces file, because both runtimes and the agent hooks throw it and the turn
 * runner reads it — and this file imports nothing they could cycle through.
 */
export class TurnFailure extends Error {
  constructor(
    message: string,
    readonly reason: TurnFailureReason,
    /**
     * The turn ended before its prompt was sent: the agent never received what it was asked. Set by
     * a runtime that knows (a startup that failed), and read by the registry, which keeps such a
     * turn's input for the next one rather than letting it fall between them (TurnOutcomes).
     */
    readonly undelivered = false,
    readonly facts?: TurnFacts
  ) {
    super(message);
    this.name = 'TurnFailure';
  }
}

/** Refused only because the gateway is about to restart: the same call will do later. */
export class GatewayRestarting extends Error {}

/** What a message a plugin's topic had taken fails with when the topic is closed. */
export const CLOSED_BEFORE_DONE = 'the topic was closed before this message was answered';

/** What an agent's error says of its turn (`error.data`; README "An agent that goes away mid-turn"). */
export interface TurnFacts {
  /** This prompt did not go out. */
  notSent?: true;
  /** A task is, or may be, at work there with nobody following it: `promptId` names its message. */
  mayBeRunning?: true;
  promptId?: string;
}

const PROMPT_ID_MAX = 200;

export function turnFactsOf(err: unknown): TurnFacts | undefined {
  if (err instanceof TurnFailure) return err.facts;
  const data = err && typeof err === 'object' ? (err as { data?: unknown }).data : undefined;
  if (!data || typeof data !== 'object') return undefined;
  const { notSent, mayBeRunning, promptId } = data as Record<string, unknown>;
  if (notSent !== true && mayBeRunning !== true) return undefined;
  return {
    ...(notSent === true ? { notSent } : {}),
    ...(mayBeRunning === true ? { mayBeRunning } : {}),
    ...(typeof promptId === 'string' && promptId && promptId.length <= PROMPT_ID_MAX ? { promptId } : {}),
  };
}

/** The reason a turn failed with, `other` for anything a runtime did not classify. */
export function turnFailureReason(err: unknown): TurnFailureReason {
  return err instanceof TurnFailure ? err.reason : 'other';
}

/** Whether a turn's failure happened before its prompt reached the agent (TurnFailure.undelivered). */
export function promptUndelivered(err: unknown): boolean {
  return err instanceof TurnFailure && err.undelivered;
}

/**
 * The same failure, marked as one the agent never saw the prompt of. Keeps the reason and the
 * message; anything a runtime did not classify stays `other`.
 */
export function asUndelivered(err: unknown): TurnFailure {
  if (err instanceof TurnFailure && err.undelivered) return err;
  const marked = new TurnFailure(err instanceof Error ? err.message : String(err), turnFailureReason(err), true, turnFactsOf(err));
  if (err instanceof Error && err.stack) marked.stack = err.stack;
  return marked;
}

/**
 * A side question (`/btw`) that cannot be asked here, with the reason in words for the user: an agent
 * that declares no `session/fork`, a conversation with nothing to fork yet. Told apart from a failure
 * so the gateway can send the sentence as it stands rather than as "could not answer".
 */
export class SideQuestionRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SideQuestionRefused';
  }
}

/**
 * A side question that was waiting for the turn to end (AgentSession.sideQuestion) and never got
 * asked: `/stop` dropped it (`stopped`), or the session it was to fork went away (`ended`).
 */
export class SideQuestionDropped extends Error {
  constructor(readonly why: 'stopped' | 'ended') {
    super(why === 'stopped' ? 'the queued side question was dropped by /stop' : 'the session ended before the side question was asked');
    this.name = 'SideQuestionDropped';
  }
}

/**
 * A `/fork` the agent cannot make, with the reason in words for the user — its agent declares no
 * `session/fork`. Like SideQuestionRefused, told apart from a failure so the sentence is sent as it
 * stands, and so a startup that ends in one is not reported as an agent that could not start.
 */
export class ForkRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ForkRefused';
  }
}

/**
 * What a reconnect picks up: the last prompt an agent that can pick a turn up took, and in which of
 * its sessions. `before` is the one it had until then, should this one turn out to be refused.
 */
export interface PickUp {
  session: string;
  promptId?: string;
  before?: string;
}

/** The runtime choices persisted per conversation for its bound agent. */
export type ConversationChoice = 'model' | 'effort';

/** Narrow port over persisted conversation state covering what the agent runtime reads and writes. */
export interface SessionMemory {
  agentSession: (key: string, agentId: string) => string | undefined;
  setAgentSession: (key: string, agentId: string, sessionId: string) => void;
  conversationCwd: (key: string) => string | undefined;
  conversationChoice?: (key: string, agentId: string, which: ConversationChoice) => string | undefined;
  /** What a reconnect picks up in that agent's present session (agent-reconnect.ts). */
  pickUp?: (key: string, agentId: string) => PickUp | undefined;
  setPickUp?: (key: string, pickUp: PickUp) => void;
  managedOf?: (key: string) => { readonly pluginId: string; readonly tools?: readonly string[] } | undefined;
}

/**
 * Session factory. getOrCreate gets/builds a session by (sessionId, agentId) — agentId selects which
 * agent def (harness/cwd/model/env). The same sessionId reuses the same session handle.
 */
/** The side of an agent's quota the conversations see (QuotaHub, quota-hub.ts, has the rest). */
export interface QuotaReadout {
  /** The source an agent reads from — the key `subscribe` announces — or undefined when it has none. */
  sourceOf(def: AgentDef): string | undefined;
  /** What this conversation shows: its share of the latest reading; undefined before there is one. */
  view(def: AgentDef, conversationId: string, now: number): QuotaPool[] | undefined;
  /** Latest cached reading for `def` (refill-adjusted for `now`), without triggering any read; undefined if none. */
  cachedPools?(def: AgentDef, now: number): QuotaPool[] | undefined;
  /** Called with a source's key whenever what its conversations show may have changed. */
  subscribe(listener: (source: string) => void): () => void;
  /** A conversation the gateway has let go of. */
  forget(conversationId: string): void;
  /** A whole reading taken elsewhere (`/usage`). */
  offer(def: AgentDef, pools: readonly QuotaPool[]): void;
}

export interface AgentFactory {
  getOrCreate(sessionId: string, agentId: string): AgentSession;
  /** Every agent's quota, shared by its conversations (quota-hub.ts); absent where nothing reads one. */
  readonly quota?: QuotaReadout;
  /**
   * The session serving this conversation, or undefined — WITHOUT creating one.
   *
   * getOrCreate would defeat its only caller: the idle sweeper asks "is there a child here worth
   * stopping", and building a session handle in order to answer is the opposite of the question.
   */
  peek(sessionId: string): AgentSession | undefined;
  /** Release and remove a session (called on shutdown / `/new`); no-op if absent. */
  dispose(sessionId: string): void;
  /**
   * A restart: remove the session WITHOUT stopping its agent, and say how to pick it up again — or
   * undefined, leaving it in place for `dispose`, when it cannot be: it is mid-turn or waiting on
   * someone, or its process would not outlive this one (an agent on this machine).
   */
  handOver?(sessionId: string): HandedOverAgent | undefined;
  /** The other half of handOver, in the next gateway process: true when the agent was taken back. */
  takeBack?(sessionId: string, agentId: string, handed: HandedOverAgent): boolean;
  /**
   * Rewind an existing conversation in place by forking `input.sessionId` at `input.forkPoint` in a
   * fresh child process, swapping the live session on success and disposing the old child.
   */
  rewindInPlace?(
    conversationId: string,
    agentId: string,
    input: { sessionId: string; sessionToken: string; forkPoint: ForkPoint; canCommit?: () => boolean }
  ): Promise<void>;
}

/** The agent is at work with no turn open: ending its process now would cut it off. */
export function atWorkUnasked(session: AgentSession | undefined): boolean {
  return session?.backgroundActive?.() === true || session?.workingAlone?.() === true;
}
