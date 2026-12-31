import type { AgentDef, Config } from '../config/schema.js';
import { findAgent } from '../config/schema.js';
import { formatCost, formatElapsed } from '../core/busy-snapshot.js';
import { needsConfirm } from '../core/confirm.js';
import { formatTarget, parseTarget, type ConversationAddress } from '../core/conversation.js';
import type { Locale } from '../core/i18n/index.js';
import { localeOf } from '../core/i18n/index.js';
import { tWorkflows } from '../core/i18n/workflows.js';
import { stopInputNote, type SoloOutcome } from '../core/inbound-merger.js';
import { subjectOf } from '../core/lane-title.js';
import { formatRuntimeFooter } from '../core/runtime-footer.js';
import { LINE_MAX, topicStage } from '../core/topic-stage.js';
import { READ_CHAR_BUDGET, type HistoryReadOptions, type HistoryStore, type HistoryTurnRow } from '../history/store.js';
import type {
  IpcAction,
  ListChannelsResult,
  TaskActionResult,
  TaskAgentDetail,
  TaskAgentRow,
  TaskAgentsResult,
  TaskListResult,
  TaskNewResult,
  TaskReadResult,
  TaskRow,
  TaskStatusResult,
  TaskVerdict,
} from '../ipc/protocol.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type {
  AgentStatus,
  ConversationId,
  InboundMessage,
  ModelSelector,
  SessionOption,
  TopicActivity,
  TopicKillResult,
  TopicStage,
} from '../types.js';
import { CARD_ITEM_CHARS, CARD_TOTAL_CHARS, commandSurface } from './delegation-surface.js';
import { resolveAgentCwd } from './agent-common.js';
import type { CallOffReason } from './conversation-context.js';
import { type Resolved, type TaskChoice, taskDirectory } from './conversation-delegation.js';
import type { GitHead } from './git-head.js';
import type { LiveTurn } from './turn-progress.js';
import { UPDATE_SENDER, type PersonWords } from './turn-senders.js';
import { workspaceFor, type Workspace } from './workspace.js';
import {
  checkWorktreeCleanup,
  createWorktree,
  inspectWorktreePlan,
  removeWorktree,
  resolveWorktreeName,
  rollbackWorktree,
  waitsForIdle,
  WORKTREE_SWEEP_MS,
  type WorktreePlan,
} from './worktree-git.js';
import { WorktreeStore, type ManagedWorktree } from './worktree-store.js';
import { ReviewLoopStore, type ReviewLoop, type ReviewPlan } from './review-loop-store.js';

/**
 * Sub-agents: an agent in one conversation hands parts of its job to other agents, each in a topic
 * of its own nested under it, running in parallel — once the person has confirmed them. That gate
 * has three tiers (`delegation.confirm`): wait every time, wait once per agent per conversation,
 * or never. `/super` (the bundled skill of that name) is the person asking for exactly that; any
 * agent may do it unprompted, because by default nothing starts without the person's say-so.
 *
 * ── Why ─────────────────────────────────────────────────────────────────────────────────────────
 * One person watching their agents is the ceiling on how many they can run: on this deployment's own
 * month (2026-10-03 – 11-02), the conversations written to per active hour were 2 at the median and
 * 4 at p90 (project-reports/talkcode-借鉴-super-agent-20261102.md). Splitting a job across agents
 * without the person in the middle of every hand-off is the part of that an agent can take over.
 * 2.18.0 tried it as a standing router topic (DeepSeek's Super-agent shape) and it was removed the
 * same day: a router earns its keep triaging a team's inbox, and one person has no inbox to triage —
 * they already know which topic a message belongs in. What one person does not have is a second pair
 * of hands that splits a job, hands the pieces out and reads what comes back. That is this.
 *
 * ── What is structure and what is instruction ────────────────────────────────────────────────────
 * Structure, enforced here: by default nothing starts until the person taps Start on the card that
 * lists every sub-task in full (the agent cannot start one itself, whatever it is told). With
 * `delegation.confirm: 'first'`, only an agent's first sub-task in a conversation goes on that
 * card; once the person has confirmed it there, later ones start at once. With
 * `delegation.confirm: false`, `task-new` opens each sub-task at once and a card — the same list,
 * without buttons — is posted for the record. Both relaxed tiers reach the person's own conversation
 * and the parts it opened, not further (SWITCH_DEPTH), and under `'first'` a confirmation holds for
 * the whole tree. A conversation acts only on topics it opened; a
 * sub-agent's topic is an ordinary topic the person can walk into; and the relation is the
 * platform's own record (`TopicTree.parentOf`), so deleting a topic ends it. The switch is a
 * person's decision only: `/setting delegation` writes it, and no reverse command reaches it.
 * Instruction, in the skills (`skill/`): how to split a job, which agent to prefer, what to do with
 * the updates.
 *
 * ── The exception to "nothing of the gateway's in the prompt" ───────────────────────────────────
 * The `[sub-agent updates]` card. It is how the agent that opened the topics learns what happened in
 * them, and no harness mechanism can carry another conversation's state into a session. It goes only
 * to the conversation that opened those topics, and is shown there (folded) before it is sent, so the
 * person sees exactly what the agent was told. What a sub-agent receives is the task text and nothing
 * else.
 *
 * It covers the turns the parent handed out and, since 2026-11-06, the turns the person starts or
 * joins by writing in a sub-agent's topic, with what they wrote quoted above the result. Until then
 * a turn the person started there was theirs alone, and the parent went on from a picture of its
 * sub-agent that the person had already changed — it would report, review or redo work on the
 * strength of a reply the person had since corrected.
 *
 * Since 2026-12-15 it also covers the turns a card wakes in a sub-agent's own topic: a part that
 * opened parts of its own goes on with its parent's job in the turns their news wakes it into, so
 * those turns' ends are its parent's news. Before, the parent heard of its part's first turn only,
 * and a three-level tree (chapter coordinators handing writing and review to parts of their own)
 * finished every chapter without the top ever being told.
 *
 * Since 2026-12-21 it also covers the turn a sub-agent's own one-shot background command wakes
 * (`schedule background`, or `schedule add --at … --bash … --wake` in its own topic): the part put
 * the rest of its job behind that command, and the parent heard only "started in the background" —
 * an hour-long training run finished, was evaluated and written up in the sub-agent's topic, and
 * the parent sat idle until the person asked it to go on. A recurring task's wakes stay the
 * sub-agent's own: they would wake the parent on every run of a monitor.
 *
 * And an end is not reported while the sub-agent's background work still runs (stage `monitoring`,
 * what the web UI shows as running): the same day the parent was woken twice in a row by "restarted
 * the batch in the background, will carry on when it wakes me", and twice could only answer "progress
 * noted". It goes once that work ends without waking the sub-agent, or after BACKGROUND_HOLD_MS with
 * the work said to be still running; a turn the work wakes reports for itself (`carryOn`). The hold
 * is this process's: after a restart the end waits for the wake (the topic's activity is not kept).
 *
 * ── A caller from outside ───────────────────────────────────────────────────────────────────────
 * The external MCP entrance (daemon/external-calls.ts) runs the same commands from a coordination
 * topic a caller outside the gateway opened (`externalOf`). That topic has no agent: its proposals
 * always wait on the card, whatever the tier (`startsAtOnce`), `task-send` is refused
 * (`handleExternal`), and its updates are shown there and never sent as a turn (`tell`) — the
 * caller asks for them. AGENTS.md security invariant 11.
 *
 * ── The review loop ─────────────────────────────────────────────────────────────────────────────
 * `task-new --review-by <agent> --review "<what to check>"` attaches a review that runs without the
 * agent that asked. In the week to 2026-11-20, of the 218 turns an update card woke a coordinator
 * into, 126 did nothing but pass a review to its author or a fix back to its reviewer — a third of
 * the context those coordinators read, counted from their own transcripts — and every re-review
 * began with the coordinator looking up commit ids to write "only the increment a..b".
 *
 * So the hops a coordinator only relayed are the gateway's now. When a turn of the work ends
 * normally with new commits in its directory, the reviewer gets the work's reply under a heading
 * naming the commit range — in a topic of its own beside the work, opened with the --review text the
 * first time. The reviewer answers with `task-verdict`: `pass` ends the loop, `nits` sends its reply
 * to the author with no further review, `changes` sends it back and the next commits return to the
 * same reviewer, at most `rounds` times. The asking agent is told once, when the loop ends — or
 * earlier, whenever it cannot go on by itself: a turn with no new commits or no reply, a review with
 * no verdict, a failure or a question (those reach it as they always did), the person writing in
 * either topic, a stop.
 *
 * What the gateway adds to those messages is a source label and nothing else — the heading
 * `task-send --forward` already uses, plus the commit range or the verdict (AGENTS.md, "Nothing of
 * the gateway's in the agent's prompt", decided with the operator 2026-11-20). The person confirms
 * the reviewer and its text on the same card as the work (invariant 6), so a reviewer the loop opens
 * later was already started by that tap. Nothing of this is offered to an external caller: sending a
 * verdict into a running author is `task-send`, which invariant 11 keeps from it. The loops live in
 * `<configDir>/review-loops.json` (0600, atomic rename on every change) and are restored at startup,
 * dropping any loop whose topics no longer exist: after a restart, a reviewer's `task-verdict` is
 * still accepted, the work's next commits still go to the reviewer, and `tasks` still shows the loop.
 * A turn cut off by a restart is handled as any cut-off turn is today.
 */

/**
 * How long the first `task-new` of a burst waits for its siblings: an agent proposing three makes
 * three calls, and the card should go up once rather than three times. Only the FIRST card waits —
 * once it is on screen, a later `task-new` re-renders the same card instead of starting a second one,
 * and nothing is lost if the agent takes a minute between calls.
 */
export const PROPOSAL_GATHER_MS = 3_000;

/**
 * How long a card waits for the person. A day, not the hour a question gets: nothing is blocked on
 * it (the agent's turn has ended), and the person may well come back to it tomorrow.
 */
export const PROPOSAL_TIMEOUT_MS = 24 * 60 * 60 * 1000;

/** How long sub-agent updates are gathered before the agent is told: a burst is one card. */
export const CARD_DELAY_MS = 5_000;

/**
 * Sub-agents started within this long of the first of a burst are one batch, and the agent that
 * started them hears of their ordinary ends together, once none of them is still at work — woken once
 * for the lot rather than once per part (decided with the operator, 2026-11-28).
 */
export const BATCH_WINDOW_MS = 60_000;

/** How long an end held for the rest of its batch waits before it is sent anyway, ending the batch. */
export const BATCH_HOLD_MS = 30 * 60_000;

/**
 * How long a sub-agent's ordinary end is held while its background work still runs (`monitoring`)
 * before the parent is told anyway, that the work is still running (decided with the operator,
 * 2026-12-21).
 */
export const BACKGROUND_HOLD_MS = 30 * 60_000;

/**
 * How far below the person's own conversation `delegation.confirm` reaches: proposals made there and
 * in the parts it opened follow the tier; a part deeper down proposes on a card whatever the tier, so
 * a chain of agents still stops at a tap (AGENTS.md invariant 6, decided with the operator 2026-12-15).
 */
export const SWITCH_DEPTH = 2;

/**
 * How much of what the person wrote in a sub-agent's topic one card entry carries, above the result.
 * Less than a reply's CARD_ITEM_CHARS: the reply is what the parent acts on, the person's words are
 * what it needs to read that reply right, and a pasted log should not crowd the reply off the card.
 * A cut says so and where the whole is read, as every other cut on the card does.
 */
export const CARD_SAID_CHARS = 2_000;

/** How many attachment names one entry lists after the person's words; the rest are counted. */
const SAID_ATTACHMENTS_SHOWN = 10;

/**
 * How many sub-agents one card lists. A card has no fixed frame size — every entry's heading and
 * link is its own length — so an unbounded burst could spend the whole budget on headings. The
 * rest is one line pointing at `fleetherd tasks`, where every topic is listed.
 */
export const CARD_MAX_ENTRIES = 20;

/** How much of each sub-task's text the confirmation card shows. */
const PROPOSAL_TEXT_CHARS = 1_500;

/**
 * How many times a review may send the work back on its own (`task-new --rounds`). Of the 32
 * author/reviewer pairs coordinators relayed in the week to 2026-11-20, 18 went back and forth more
 * than once and one six times; three settles most, and a loop still asking for changes after that is
 * worth the asking agent's look.
 */
export const REVIEW_ROUNDS = 3;

/** How much of each message `task-read` returns. */
const READ_CHARS = 1_500;

/** How much of a reply `task-status` previews; the card and `task-read` carry the rest. */
const STATUS_REPLY_CHARS = 600;

/**
 * How much `task-read --full` returns per message, and in all.
 *
 * The per-message cut is what the tool bubble needs: in accumulate mode it holds a whole turn's
 * commands, and 1500 characters is the first dozen of them. The total is the guard that keeps a
 * `--full` read from becoming a second runaway turn — a hundred messages at 20k each is a quarter of
 * a context window.
 */
const READ_FULL_CHARS = 20_000;
const READ_TOTAL_CHARS = 80_000;

/** Narrow port over ConversationRegistry; satisfied structurally at wiring time. */
export interface DelegationRegistry {
  openTask: (opts: {
    platform: string;
    parent: ConversationAddress;
    agentId: string;
    text: string;
    header: string;
    cwd?: string;
    title?: string;
    model?: string;
    options?: Record<string, string>;
    forward?: { heading: string; text: string };
  }) => Promise<{ key: ConversationId; address: ConversationAddress; title: string }>;
  handTo: (
    key: ConversationId,
    platformId: string,
    address: ConversationAddress,
    text: string,
    header: string,
    opts?: { queue?: boolean; forward?: { heading: string; text: string } }
  ) => Promise<'started' | 'joined' | 'queued'>;
  isBusy: (key: ConversationId) => boolean;
  isAsking: (key: ConversationId) => boolean;
  workdirChoices: (agentId: string) => { root: string; dirs: string[] } | undefined;
  listChannels: (opts: { platform?: string; query?: string; limit: number; currentKey?: ConversationId }) => ListChannelsResult;
  conversationAt: (platform: string, address: ConversationAddress) => { key: ConversationId; agent?: string } | undefined;
  laneFor: (key: ConversationId) => { address: ConversationAddress; platformId: string } | undefined;
  activityOf: (id: ConversationId) => TopicActivity | undefined;
  replyOf: (id: ConversationId) => { text: string; total: number; turn?: number } | undefined;
  failureOf: (id: ConversationId) => { text: string; total: number; turn?: number } | undefined;
  coolingDown: (agentId: string) => boolean;
  progressOf: (id: ConversationId) => LiveTurn | undefined;
  runningSince: (id: ConversationId) => number | undefined;
  statusOf: (id: ConversationId) => AgentStatus | undefined;
  stopConversation: (id: ConversationId) => 'running' | 'collecting' | 'background' | 'idle';
  interruptConversation: (id: ConversationId) => {
    outcome: 'running' | 'collecting' | 'background' | 'idle';
    kept: InboundMessage[];
    dropped: InboundMessage[];
  };
  stopWithPending: (
    key: ConversationId,
    reason: CallOffReason
  ) => {
    outcome: 'running' | 'collecting' | 'background' | 'idle';
    kept: InboundMessage[];
    dropped: InboundMessage[];
    calledOff: number;
    transcripts: number;
  };
  killConversation: (id: ConversationId) => 'running' | 'collecting' | 'background' | 'idle' | 'no-child' | 'unresumable';
  runScheduledPrompt: (opts: {
    key: ConversationId;
    platform: string;
    address: ConversationAddress;
    agentId: string;
    prompt: string;
    user?: string;
  }) => Promise<SoloOutcome | { refused: string }>;
  workdirOf: (id: ConversationId, agentId?: string) => string | undefined;
  boundAgentOf: (key: ConversationId) => string | undefined;
  conversationTitle: (key: ConversationId) => string | undefined;
  scheduledChoices: (agentId: string, choice: TaskChoice, from: ConversationId | undefined) => Promise<Resolved<TaskChoice>>;
  agentLists: (agentId: string) => Promise<{ models?: ModelSelector; settings?: SessionOption[]; error?: string }>;
  runningOn: (agentId: string) => number;
}

export interface DelegationDeps {
  config: Config;
  platforms: Map<string, PlatformAdapter>;
  registry: DelegationRegistry;
  clock: { now(): number; schedule(fn: () => void, ms: number): () => void };
  /**
   * The conversation library `task-read` reads. Absent means no `history.db` (a Node without
   * node:sqlite, or a daemon started without one), and the command says so rather than answering
   * from a different source with different rows.
   */
  history?: Pick<HistoryStore, 'read' | 'turnRecord' | 'lastAskedTurn' | 'sessionOf'>;
  /**
   * The conversation's live context — the agent bound now and the generation `/new`/`/cd` last
   * set — which `--turn done` is defined against. The library cannot infer it from its own rows
   * (see HistoryReadOptions.current); absent, it falls back to the newest turn's.
   */
  currentContext?: (id: ConversationId) => { agent: string; generation: number } | undefined;
  /** The question waiting on the person in a conversation, when there is one (the daemon's asks). */
  questionOf?(id: ConversationId): string | undefined;
  /**
   * The coordination topic an external caller opened, at this address (daemon/external-topics.ts):
   * a topic with no agent, run by a caller outside the gateway through the external MCP entrance.
   * Its sub-tasks always wait on the card, and their news is shown there rather than sent to an
   * agent — there is none to send it to (see `tell`). Asked by address, never by conversation id:
   * under per_channel the id is shared with ordinary threads.
   */
  externalOf?(platform: string, address: ConversationAddress): ExternalOwner | undefined;
  /**
   * The commit a conversation's working directory is on, on the machine its agent runs on — what the
   * review loop compares to tell whether a turn committed anything. Undefined when it cannot say (no
   * repository there, the machine did not answer), and the loop then starts no review and says why.
   */
  headOf?(key: ConversationId): Promise<GitHead | undefined>;
  /**
   * Background work is still going in this topic — its agent's own background tasks, or a scheduled
   * bash run posting there: what the web UI counts as running (`bg`). Absent = never.
   */
  waitingOnBackground?(at: { key: ConversationId; platform: string; address: ConversationAddress }): boolean;
  /** This conversation is one of an iteration's three agents (iterate-service.ts), whose work only the iteration hands out. */
  iterating?(key: ConversationId): boolean;
  /** … and of one whose agents hand out work of their own like any other conversation (`IterateService.freeHand`). */
  freeHand?(key: ConversationId): boolean;
  /** Path to `<configDir>/worktrees.json` for persisting gateway-created worktrees; in-memory when omitted. */
  worktreesFile?: string;
  /** Path to `<configDir>/review-loops.json` for persisting active/ended review loops; in-memory when omitted. */
  reviewLoopsFile?: string;
  /** Workspace factory for git worktree operations on local or remote machines (defaults to `workspaceFor`). */
  workspaceFor?(def: AgentDef, root: string): Workspace;
  /**
   * Put the card up as a question with buttons, in the conversation that proposed it, and resolve
   * with the label tapped — null when it was called off (`signal`, `/stop`, `/new`) or ran out of time.
   */
  confirm(opts: {
    adapter: PlatformAdapter;
    address: ConversationAddress;
    conversation: ConversationId;
    text: string;
    labels: string[];
    timeoutMs: number;
    signal: AbortSignal;
  }): Promise<string | null>;
}

/** A conversation where it lives, with its platform. */
interface Place {
  key: ConversationId;
  platformId: string;
  address: ConversationAddress;
  adapter: PlatformAdapter;
}

/**
 * Where an external caller's coordination topic is. Carried explicitly from the entrance (which
 * knows the address it validated) rather than derived from the conversation id, which under
 * per_channel names the whole channel.
 */
export interface TopicAt {
  platform: string;
  address: ConversationAddress;
}

/** Who opened a coordination topic from outside, and where it is (DelegationDeps.externalOf). */
export interface ExternalOwner {
  caller: string;
  platform: string;
  address: ConversationAddress;
  title: string;
}

/** How a card or a mark names an external caller: never as an agent of this gateway. */
function externalName(o: ExternalOwner): string {
  return `${o.caller} (external)`;
}

/** The id the platform's topic list knows a place by: its lane, or the channel when it has none. */
function topicIdOf(p: Place): string {
  return p.address.thread ?? p.address.channel;
}

/** One proposed sub-task. */
interface Item {
  agent: string;
  text: string;
  cwd?: string;
  title?: string;
  model?: string;
  /** `--option`: the agent's own settings, shown after the model on both cards. */
  options?: Record<string, string>;
  review?: ReviewPlan;
  /** `--worktree [name]`: resolved at proposal time (read-only); created only when the part starts. */
  worktree?: WorktreePlan;
}

/** What `task-send --forward` (and the review loop) attaches: a reply under the heading naming it. */
interface Forward {
  heading: string;
  text: string;
  /** What the answer to `task-send` says about it. */
  note: string;
}

/** One sub-task that has started, as the card that stands in for a confirmation lists it. */
interface OpenedTask {
  /** The topic's name, without the `[agent] ` prefix. */
  title: string;
  /** The id `tasks` and `task-read` take (`web:main/3a9f0c12`). */
  topic: string;
  /** `?t=…`, what opens it in place. */
  link?: string;
  agent: string;
  host?: string;
  cwd?: string;
  model?: string;
  options?: Record<string, string>;
  /** The agent reviewing it, when it has a review loop. */
  review?: string;
  /** Gateway-created worktree path and branch (`task-new --worktree`). */
  worktree?: { path: string; branch: string };
}

/** What one sub-agent said — or the person said to it — as the card quotes it. */
interface CardQuote {
  /** `person`: what the person wrote in the topic themselves, quoted above the sub-agent's result. */
  label: 'question' | 'failure' | 'reply' | 'person';
  /** What the card prints before the text, when that is not the label itself. */
  heading?: string;
  /** The head kept for the card; `total` may be larger (see turn-outcomes.ts KeptText). */
  text: string;
  /** The length of the whole text, before the head was cut. */
  total: number;
  /** The library's number for the turn it came from, so a cut can name that turn. */
  turn?: number;
}

/** One sub-agent's entry on an update card, before the card's budgets are applied. */
interface CardEntry {
  /** The topic id, as `task-read` takes it; also what a cut points at. */
  topic: string;
  /** The `- topic … · stage` line. */
  head: string;
  /** What the person wrote in the topic since the last card, shown first (Delegation.said). */
  said?: CardQuote;
  /** What the sub-agent said, whole; the card cuts it (quotedBlock). */
  quote?: CardQuote;
  link?: string;
}

/**
 * What the person wrote directly in one sub-agent's topic since its parent was last told: every
 * message, in order, as the agent read them. Bounded like a kept reply — the head the card can show
 * and the whole length — because nothing else bounds what a person may paste.
 */
export interface Said {
  text: string;
  total: number;
  /** Attachment names, the first SAID_ATTACHMENTS_SHOWN of them; `moreAttachments` counts the rest. */
  attachments: string[];
  moreAttachments: number;
  /** The library's numbers for the turns the words went into, distinct, oldest first. */
  turns: number[];
  /** Some went in with no number (no library, or a harness that took them outside a turn). */
  unnumbered: boolean;
}

/** Sub-agents started together (BATCH_WINDOW_MS), whose ordinary ends reach their parent together. */
interface Batch {
  /** The `cardKey` of the conversation that started them. */
  key: ConversationId;
  at: TopicAt;
  startedAt: number;
  members: Set<ConversationId>;
  /** Members (or their reviewers) whose turn ended normally, waiting for the rest. */
  held: Set<ConversationId>;
  cancelHold?: () => void;
  /** When `cancelHold` was armed: a restart re-arms it for what is left of BATCH_HOLD_MS. */
  heldSince?: number;
  /** BATCH_HOLD_MS ran out with members still at work: what is held goes, and the batch is over. */
  expired?: boolean;
}

/**
 * What the parents are still owed when the gateway restarts, carried to the next process in its
 * handover (handover.ts): the turns a restart hands over end there, and without this their ends were
 * nobody's news. Cards held for a usage limit travel as cards to send, since the limit is this
 * process's to know. `confirmedOnce` is never in it: a restart asks again (security invariant 6).
 */
export interface CarriedDelegation {
  owed: ConversationId[];
  said: Array<{ id: ConversationId; said: Said }>;
  readTurn: Array<{ id: ConversationId; turn: number }>;
  updates: Array<{ key: ConversationId; at: TopicAt; children: ConversationId[]; fromLoop: ConversationId[] }>;
  batches: Array<{
    key: ConversationId;
    at: TopicAt;
    startedAt: number;
    members: ConversationId[];
    held: ConversationId[];
    heldSince?: number;
    expired?: true;
  }>;
}

type TaskAction = Extract<IpcAction, { kind: `task-${string}` }>;

export class Delegation {
  /**
   * Sub-tasks proposed and not yet confirmed, per proposing conversation. Kept until the person
   * answers: a `task-new` arriving while the card is up joins this list and re-renders the card,
   * rather than starting a second one that would replace the first.
   */
  private readonly gathering = new Map<ConversationId, { items: Item[]; cancel: () => void; card?: AbortController; at: TopicAt }>();
  /** The card on screen per proposing conversation: a newer one replaces it. */
  private readonly onScreen = new Map<ConversationId, AbortController>();
  /**
   * Sub-tasks started without a confirmation (`delegation.confirm: false`, or `'first'` once this
   * conversation has confirmed that agent), per conversation, gathered for PROPOSAL_GATHER_MS so a
   * burst is one card. Nothing waits on it — the work is already running — so unlike `gathering` it
   * is never dropped by the person writing.
   */
  private readonly started = new Map<ConversationId, { opened: OpenedTask[]; failed: string[]; cancel: () => void; at: TopicAt }>();
  /**
   * Agents the person has confirmed at least once in a tree of topics, for `delegation.confirm:
   * 'first'`, keyed by the conversation at its top (`rootOf`). In memory only: a restart asks again,
   * and another tree asks for itself. A change of tier clears it (see syncConfirmMode). A topic at
   * SWITCH_DEPTH or deeper never reads it — it asks every time.
   */
  private readonly confirmedOnce = new Map<ConversationId, Set<string>>();
  /** The tier `confirmedOnce` was gathered under. Kept so a change made behind our back — /reload — is noticed. */
  private confirmMode: Config['delegation']['confirm'] | undefined;
  /** Sub-agent topics with news, per conversation to tell, gathered for CARD_DELAY_MS. */
  private readonly updates = new Map<
    ConversationId,
    {
      children: Set<ConversationId>;
      cancel: () => void;
      at: TopicAt;
      /** Children the review loop itself is reporting: never taken back by it (see `sendUpdates`). */
      fromLoop: Set<ConversationId>;
    }
  >();
  /**
   * Updates held back because the agent that would read them is over its usage limit (TurnOutcomes'
   * cooldown), per conversation to tell, with that agent. A card is a turn on the same account: sent
   * now it fails too, and its failure is one more continue on a limit that is already being waited
   * out. On 2026-11-07 that is how two parents were dragged into their sub-agents' rate limit. Sent
   * when the cooldown ends (cooldownOver).
   */
  private readonly held = new Map<ConversationId, { agent: string; children: Set<ConversationId>; at: TopicAt }>();
  /**
   * Sub-agent topics whose turn the parent is told about when it ends: one the parent handed them
   * (task-new, task-send), one the person started or joined by writing there (personWrote), one an
   * update card woke (tell), or one the sub-agent's own one-shot background command woke (carryOn).
   * Kept while a question holds the turn open, and dropped once the end is on a card. Any other turn
   * there — a scheduled prompt, a recurring task's wake, a burst of background output — is nobody's
   * news.
   *
   * Until 2026-11-06 only handed-out turns counted, on the view that a turn the person starts in a
   * sub-agent's topic is theirs and telling the parent would wake an agent to read a conversation it
   * is not in. It is in it, though: it opened that topic for a part of its job and reports on it, and
   * a parent that never hears the person redirect its sub-agent goes on to summarise, review or redo
   * work from a reply the person already corrected.
   *
   * A restart carries it to the next process (`carry`), where a turn handed over ends and a turn cut
   * off fails; a crash loses it. What the person writes after a restart is reported either way: the
   * relation is the platform's record, not this set.
   */
  private readonly owed = new Set<ConversationId>();
  /** Owed ends held for background work (`monitoring`), each with its BACKGROUND_HOLD_MS timer. */
  private readonly waits = new Map<ConversationId, () => void>();
  /**
   * What the person wrote in each sub-agent topic and no card has carried yet. Shown on the next card
   * from that topic, above its result, and then dropped — including on a card about a question, so
   * the end of the same turn does not repeat it. A turn the person stops is not reported (nothing is
   * left of it to act on), but what they wrote stays here for the next card: the sub-agent's session
   * still holds it, and so whatever it does next was asked for partly in those words.
   */
  private readonly said = new Map<ConversationId, Said>();
  /**
   * Batches still open, per conversation that started them, oldest first; the last one is what a
   * part started within BATCH_WINDOW_MS joins. Carried by a restart like `owed`; after a crash every
   * end goes as it comes, which is what it did before batches.
   */
  private readonly batches = new Map<ConversationId, Batch[]>();
  /** The open batch each sub-agent topic belongs to. */
  private readonly batchOf = new Map<ConversationId, Batch>();
  /**
   * The newest finished turn of each sub-agent topic its parent has read with `task-read`. A card
   * leaves out an end the parent has already read: a coordinator that had read all eight results
   * itself was then woken eight more times, a card each, to read them again (reported 2026-11-28).
   */
  private readonly readTurn = new Map<ConversationId, number>();
  /** Review loops by the work's topic (`task-new --review-by`). */
  private readonly loops = new Map<ConversationId, ReviewLoop>();
  /** A reviewer's topic → the work it reviews, the key `loops` is under. */
  private readonly reviewerOf = new Map<ConversationId, ConversationId>();
  /** Persisted review loops (`<configDir>/review-loops.json`), when configured. */
  private readonly reviewLoopsStore?: ReviewLoopStore;
  /** Persisted worktrees created by `task-new --worktree`, or an in-memory map when no file is given. */
  private readonly worktreesStore?: WorktreeStore;
  private readonly worktreesMem = new Map<ConversationId, ManagedWorktree>();
  /** Why the last sweep kept a worktree that was otherwise due, for `tasks`. */
  private readonly worktreeKept = new Map<ConversationId, string>();
  private worktreeSweepCancel?: () => void;
  private sweepingWorktrees = false;
  private disposed = false;

  constructor(private readonly deps: DelegationDeps) {
    if (deps.worktreesFile) {
      this.worktreesStore = new WorktreeStore(deps.worktreesFile);
    }
    if (deps.reviewLoopsFile) {
      this.reviewLoopsStore = new ReviewLoopStore(deps.reviewLoopsFile);
      this.restoreLoops();
    }
  }

  /** Start background maintenance (periodic worktree cleanup sweep). */
  startSweep(): void {
    if (this.disposed || this.worktreeSweepCancel) return;
    this.scheduleWorktreeSweep();
  }

  private scheduleWorktreeSweep(): void {
    if (this.disposed) return;
    this.worktreeSweepCancel = this.deps.clock.schedule(() => {
      this.worktreeSweepCancel = undefined;
      void this.sweepWorktrees().finally(() => this.scheduleWorktreeSweep());
    }, WORKTREE_SWEEP_MS);
  }

  /** A restart, before `dispose`: what the next process is to keep telling the parents. */
  carry(): CarriedDelegation | undefined {
    const updates = [...this.updates].map(([key, u]) => ({ key, at: u.at, children: [...u.children], fromLoop: [...u.fromLoop] }));
    for (const [key, h] of this.held) updates.push({ key, at: h.at, children: [...h.children], fromLoop: [] });
    const batches = [...this.batches.values()].flat().map((b) => ({
      key: b.key,
      at: b.at,
      startedAt: b.startedAt,
      members: [...b.members],
      held: [...b.held],
      ...(b.cancelHold && b.heldSince !== undefined ? { heldSince: b.heldSince } : {}),
      ...(b.expired ? { expired: true as const } : {}),
    }));
    const carried: CarriedDelegation = {
      owed: [...this.owed],
      said: [...this.said].map(([id, said]) => ({ id, said })),
      readTurn: [...this.readTurn].map(([id, turn]) => ({ id, turn })),
      updates,
      batches,
    };
    return Object.values(carried).some((list) => list.length > 0) ? carried : undefined;
  }

  /** The next process, once the platforms are up and before any carried turn can end: `carry`'s state back. */
  restore(c: CarriedDelegation): void {
    for (const id of c.owed) this.owed.add(id);
    for (const { id, said } of c.said) this.said.set(id, said);
    for (const { id, turn } of c.readTurn) this.markRead(id, [turn]);
    const now = this.deps.clock.now();
    for (const cb of c.batches) {
      const b: Batch = { key: cb.key, at: cb.at, startedAt: cb.startedAt, members: new Set(), held: new Set(cb.held), ...(cb.expired ? { expired: true } : {}) };
      for (const m of cb.members) this.joinBatch(b, m);
      if (b.held.size === 0) continue;
      if (!b.expired) this.armHold(b, cb.heldSince ?? now);
      // Its last members may have ended in the meantime: looked at again like any end.
      this.queueUpdates(b.key, [], b.at);
    }
    for (const u of c.updates) {
      this.queueUpdates(u.key, u.children.filter((id) => !u.fromLoop.includes(id)), u.at);
      if (u.fromLoop.length > 0) this.queueUpdates(u.key, u.fromLoop, u.at, true);
    }
    console.log(
      `[handover] sub-agent reports: ${c.owed.length} turn(s) owed to a parent, ${c.updates.length} card(s) to send, ${c.batches.length} batch(es) kept`
    );
  }

  /** Shutdown: drop what is gathering, and take every card off the screen. */
  dispose(): void {
    this.disposed = true;
    this.worktreeSweepCancel?.();
    this.worktreeSweepCancel = undefined;
    for (const g of this.gathering.values()) g.cancel();
    for (const s of this.started.values()) s.cancel();
    for (const u of this.updates.values()) u.cancel();
    for (const list of this.batches.values()) for (const b of list) b.cancelHold?.();
    for (const cancel of this.waits.values()) cancel();
    this.waits.clear();
    for (const c of this.onScreen.values()) c.abort();
    this.gathering.clear();
    this.started.clear();
    this.confirmedOnce.clear();
    this.updates.clear();
    this.held.clear();
    this.onScreen.clear();
    this.owed.clear();
    this.said.clear();
    this.batches.clear();
    this.batchOf.clear();
    this.readTurn.clear();
    this.loops.clear();
    this.reviewerOf.clear();
  }

  // ── The task commands ─────────────────────────────────────────────────────────────────────────

  /**
   * One task command from conversation `from`. `at` is where that conversation is when the caller
   * is outside the gateway (a coordination topic the entrance opened): it is passed in because the
   * conversation id alone cannot name the topic under every session scope.
   */
  async handle(
    from: ConversationId | undefined,
    action: TaskAction,
    at?: TopicAt,
    opts?: { externalCall?: boolean; allowReview?: boolean }
  ): Promise<unknown> {
    const here = from ? this.place(from, at) : undefined;
    if (!here) throw new Error(`${action.kind} runs from a conversation's own turn, and this call came from none`);
    if (!commandSurface(here.adapter).nested) {
      throw new Error(
        `sub-agents are opened as topics nested under the one that asked, which only the web UI can show; ` +
          `this conversation is on "${here.platformId}" (${this.deps.config.platforms[here.platformId]?.type ?? 'unknown'})`
      );
    }
    switch (action.kind) {
      case 'task-agents':
        return action.agent ? this.agentDetail(action.agent, this.externalOf(here) ? undefined : this.hostOf(here.key)) : this.agents(here);
      case 'task-list':
        return this.list(here, action.limit ?? 30);
      case 'task-new':
        return this.propose(here, action, opts?.externalCall === true, opts?.allowReview === true);
      case 'task-send':
        return this.send(here, action.topic, action.text, action.interrupt === true, action.forward);
      case 'task-read':
        return this.read(here, action);
      case 'task-status':
        return this.status(here, action.topic);
      case 'task-stop':
        return this.stop(here, action.topic);
      case 'task-verdict':
        return this.verdict(here, action.verdict);
      default: {
        const _exhaustive: never = action;
        throw new Error(`unknown task command: ${JSON.stringify(_exhaustive)}`);
      }
    }
  }

  /**
   * A task command from an external caller, acting from coordination topic `key` (which the daemon
   * has already found to be that caller's). The same commands as a conversation's, through the same
   * code, minus `task-send`: a caller reading untrusted pages must not be able to reach a sub-agent's
   * running turn without a tap (AGENTS.md security invariant 11). The tool surface never offers it;
   * this is the second lock. A review loop is refused for the same reason: it sends a reviewer's words
   * into the author's session, which is `task-send` by the gateway's hand — and `task-verdict`
   * belongs to a reviewer's own topic, never a coordination topic.
   */
  async handleExternal(
    key: ConversationId,
    action: TaskAction,
    at: TopicAt,
    opts?: { hosted?: boolean; trusted?: boolean }
  ): Promise<unknown> {
    if (!opts?.hosted && !this.deps.externalOf?.(at.platform, at.address)) {
      throw new Error('not a coordination topic an external caller opened');
    }
    const trusted = opts?.trusted === true;
    if (!trusted && action.kind === 'task-send') throw new Error('task-send is not offered to an external caller');
    if (action.kind === 'task-verdict' && !(trusted && opts?.hosted)) {
      throw new Error('task-verdict is not offered to an external caller');
    }
    if (!trusted && action.kind === 'task-new' && (action.reviewBy !== undefined || action.review !== undefined)) {
      throw new Error('an automatic review is not offered to an external caller');
    }
    // Trusted callers acting in a hosted topic (bound to an allowed agent) follow /setting delegation
    // and review loops like a local agent; untrusted or coordination topics stay card-gated.
    return this.handle(key, action, at, { externalCall: !(trusted && opts?.hosted), allowReview: trusted });
  }

  /** The caller that opened this coordination topic, at the place it is. */
  private externalOf(here: Pick<Place, 'platformId' | 'address'>): ExternalOwner | undefined {
    return this.deps.externalOf?.(here.platformId, here.address);
  }

  /**
   * Every agent, the one answering this conversation first, then the ones on its own machine.
   *
   * The order mirrors the default: without --agent, `task-new` uses the agent bound to this
   * conversation, and that agent also leads this list. The first row used to be whatever the config
   * listed first — `cc` here, on 2026-11-03, even in conversations cbc was answering. The current
   * agent is the safest default: already running on this machine, with the same checkouts and tools.
   *
   * An external caller runs on no machine of the gateway's, so no row is `here` for it.
   */
  private agents(here: Place): TaskAgentsResult {
    const mine = this.externalOf(here) ? undefined : this.hostOf(here.key);
    return this.agentRows(mine, this.deps.registry.boundAgentOf(here.key));
  }

  /** `task-agents` for an external caller, which needs no topic of its own to ask it. */
  externalAgents(): TaskAgentsResult {
    return this.agentRows(undefined, undefined);
  }

  /** `task-agents <id>` for an external caller: on no machine of the gateway's, so never `here`. */
  externalAgent(id: string): Promise<TaskAgentDetail> {
    return this.agentDetail(id, undefined);
  }

  /** The agent rows, `current` first, then the ones on machine `mine` (none when it is undefined). */
  private agentRows(mine: string | undefined, current: string | undefined): TaskAgentsResult {
    const rows = this.deps.config.agents.map((def) => this.agentRow(def, mine));
    const rest = rows.filter((r) => r.id !== current);
    // Stable: within each half, the configuration's own order.
    return {
      agents: [...rows.filter((r) => r.id === current), ...rest.filter((r) => r.here), ...rest.filter((r) => !r.here)],
    };
  }

  private agentRow(def: AgentDef, mine: string | undefined): TaskAgentRow {
    const choices = this.deps.registry.workdirChoices(def.id);
    return {
      id: def.id,
      harness: def.harness,
      where: def.host ?? 'gateway',
      here: mine !== undefined && (def.host ?? '') === mine,
      model: def.model ?? '',
      root: choices?.root ?? '',
      // Short names for the column; `task-new --cwd` takes one of these or an absolute path
      // (a worktree the coordinator made), which this list cannot know about.
      dirs: (choices?.dirs ?? []).slice(0, 24).map((d) => d.split('/').pop() ?? d),
    };
  }

  /** One agent in full (`task-agents <id>`): its row, how busy it is, and what a fresh session of it offers. */
  private async agentDetail(id: string, mine: string | undefined): Promise<TaskAgentDetail> {
    const def = findAgent(this.deps.config, id);
    if (!def) throw new Error(`no agent "${id}"; task-agents lists them: ${this.deps.config.agents.map((d) => d.id).join(', ')}`);
    const lists = await this.deps.registry.agentLists(id);
    const model = lists.models?.current;
    return {
      agent: {
        ...this.agentRow(def, mine),
        permissions: def.permissions ?? '',
        running: this.deps.registry.runningOn(id),
        cooling: this.deps.registry.coolingDown(id),
      },
      models: (lists.models?.options ?? []).map((o) => ({ value: o.value, name: o.name, default: o.value === model })),
      settings: (lists.settings ?? []).flatMap((s) =>
        s.options.map((c) => ({ id: s.id, label: s.name, value: c.value, name: c.name, note: c.description ?? '', default: c.value === s.current }))
      ),
      ...(lists.error !== undefined ? { error: lists.error } : {}),
    };
  }

  /** The machine a conversation's agent runs on: its `host`, or '' for the gateway's own. */
  private hostOf(key: ConversationId): string {
    const agent = this.deps.registry.boundAgentOf(key);
    return (agent ? findAgent(this.deps.config, agent)?.host : undefined) ?? '';
  }

  /** The topics this conversation opened. */
  private list(here: Place, limit: number): TaskListResult {
    const rows = this.childrenOf(here).map((c) => this.row(c));
    return { tasks: rows.slice(0, limit), total: rows.length };
  }

  /**
   * Add one sub-task to the proposal waiting in this conversation — or start it at once when this
   * agent needs no confirmation here.
   *
   * With confirmation on, the proposal lives until the person answers it: while the card is on
   * screen, another `task-new` re-renders that same card with the new item on it. Batching used to be
   * a 3-second window, so an agent that made its three calls a few seconds apart — the normal case,
   * one tool call per step — got three cards, each replacing the one before, and the person's Start
   * covered only the last.
   *
   * A sub-task starts at once in two cases, and the answer says it is running. `delegation.confirm:
   * false` starts all of them; `'first'` starts the ones whose agent this conversation has already
   * confirmed, so a batch of mixed agents both starts some and puts the rest on a card. In either
   * case the card is still posted, without buttons, so the person sees what an agent started on its
   * own; it gathers a burst the same way, only for the record.
   */
  private async propose(
    here: Place,
    a: Extract<TaskAction, { kind: 'task-new' }>,
    externalCall = false,
    allowReview = false
  ): Promise<TaskNewResult> {
    this.syncConfirmMode();
    const ext = this.externalOf(here);
    const item = await this.itemOf(here, a, externalCall || ext !== undefined, allowReview);
    const key = this.cardKey(here);
    const review = item.review;
    const reviewed = review
      ? ` Its review by ${review.agent} starts on its own whenever one of its turns ends with new commits; you are told once it passes, or when the loop stops and needs you.`
      : '';
    if (!externalCall && this.startsAtOnce(here, review ? [item.agent, review.agent] : [item.agent])) {
      const { opened, failed } = await this.start(here, [item]);
      this.queueStartedCard(key, opened, failed, { platform: here.platformId, address: here.address });
      // The card's position, the same fact `item` carries when a confirmation card is gathering.
      const card = this.started.get(key);
      return {
        item: card ? card.opened.length + card.failed.length : 1,
        result: startedResult(opened, failed) + (opened.length ? reviewed : ''),
      };
    }
    const g = this.gathering.get(key) ?? {
      items: [],
      cancel: () => undefined,
      at: { platform: here.platformId, address: here.address },
    };
    g.cancel();
    g.items.push(item);
    g.at = { platform: here.platformId, address: here.address };
    this.gathering.set(key, g);
    if (this.onScreen.has(key)) {
      // A card is up and unanswered: re-render it now, so it shows every item proposed so far.
      void this.putUp(key);
    } else {
      g.cancel = this.deps.clock.schedule(() => void this.putUp(key), PROPOSAL_GATHER_MS);
    }
    if (ext) {
      return {
        item: g.items.length,
        result:
          `Sub-task ${g.items.length} is on a card in your topic, waiting for the person to tap Start; more new calls ` +
          `join the same card while it waits. Nothing starts until they tap it, and nobody tells you when it does or ` +
          `when it ends: check with list, and read a sub-task once its stage is review.`,
      };
    }
    return {
      item: g.items.length,
      result:
        `Sub-task ${g.items.length} is on the card the person is about to be asked to confirm; more task-new calls ` +
        `join the same card while it waits. Nothing starts until they confirm. Then each gets a topic nested under ` +
        `this one, all start at once, and you are told here as each finishes, fails or asks something.` +
        reviewed,
    };
  }

  /** One `task-new` as the sub-task it proposes, refused while the asking agent can still fix it. */
  private async itemOf(here: Place, a: Extract<TaskAction, { kind: 'task-new' }>, ext: boolean, allowReview = false): Promise<Item> {
    // An external topic has no agent of its own to default to; the caller names one.
    const agent = a.agent ?? (ext ? undefined : this.deps.registry.boundAgentOf(here.key));
    if (!agent) {
      throw new Error(
        ext ? 'name the agent that does the work: an id from the agents action' : 'this conversation has no agent to use by default; give task-new --agent <id>'
      );
    }
    const def = findAgent(this.deps.config, agent);
    if (!def) {
      throw new Error(`no agent "${agent}"; task-agents lists them: ${this.deps.config.agents.map((d) => d.id).join(', ')}`);
    }
    if (!ext) this.assertPrivateHandOff(here, def, a.reviewBy);
    let model = a.model;
    if (a.model || a.options) {
      // Refuse a typo while the asking agent can still retry in this turn, using the same lists
      // /model and the settings switch use; a display name is stored as the id it names. Applying
      // them later is strict too (openTask).
      const choice = { ...(a.model ? { model: a.model } : {}), ...(a.options ? { options: a.options } : {}) };
      const resolved = await this.deps.registry.scheduledChoices(agent, choice, here.key);
      if (!resolved.ok) throw new Error(resolved.error);
      model = resolved.value.model;
    }
    const review = !ext || allowReview ? this.reviewPlanOf(a, def) : undefined;
    const worktree = a.worktree !== undefined ? await this.worktreePlanOf(here, a, def) : undefined;
    return buildProposedItem(agent, model === a.model ? a : { ...a, model }, review, worktree);
  }

  /** A private agent's task text and topics go only to private agents: the worker and its reviewer. */
  private assertPrivateHandOff(here: Place, worker: AgentDef, reviewBy: string | undefined): void {
    const asker = this.deps.registry.boundAgentOf(here.key);
    if (!asker || !findAgent(this.deps.config, asker)?.private) return;
    if (!worker.private) throw new Error(privateHandOff(asker, worker.id, 'a sub-task'));
    const reviewer = reviewBy ? findAgent(this.deps.config, reviewBy) : undefined;
    if (reviewer && !reviewer.private) throw new Error(privateHandOff(asker, reviewer.id, 'its review'));
  }

  /** Read-only validation for `--worktree [name]`; nothing is created until the sub-task starts. */
  private async worktreePlanOf(
    here: Place,
    a: Extract<TaskAction, { kind: 'task-new' }>,
    def: AgentDef
  ): Promise<WorktreePlan> {
    const name = resolveWorktreeName(a.worktree!, a.title);
    const baseCwd = a.cwd ? taskDirectory(def, a.cwd) : resolveAgentCwd(def);
    const ws = (this.deps.workspaceFor ?? workspaceFor)(def, baseCwd);
    const plan = await inspectWorktreePlan(ws, name, def.host);
    const pending = this.gathering.get(this.cardKey(here))?.items ?? [];
    if (pending.some((p) => p.worktree && (p.worktree.host ?? '') === (plan.host ?? '') && p.worktree.repoRoot === plan.repoRoot && p.worktree.name === plan.name)) {
      throw new Error(`worktree "${plan.name}" is already proposed for ${plan.repoRoot}; choose a different --worktree name`);
    }
    return plan;
  }

  /**
   * `--review-by` / `--review` / `--rounds`, checked while the asking agent can still fix them.
   *
   * The reviewer must be on the work's machine: it is started in the work's own directory, which on
   * any other machine is a different checkout or none. And the review text must ask for
   * `task-verdict` — the loop's only way to learn the outcome; a reviewer that never sends one stops
   * the loop at its first review, which is a card the agent could have avoided here.
   */
  private reviewPlanOf(a: Extract<TaskAction, { kind: 'task-new' }>, worker: AgentDef): ReviewPlan | undefined {
    if (a.reviewBy === undefined && a.review === undefined) {
      if (a.rounds !== undefined) throw new Error('--rounds applies only with --review-by');
      return undefined;
    }
    if (!a.reviewBy || !a.review) throw new Error('--review-by and --review go together: who reviews, and the whole of what it checks');
    const reviewer = findAgent(this.deps.config, a.reviewBy);
    if (!reviewer) {
      throw new Error(`no agent "${a.reviewBy}" to review; task-agents lists them: ${this.deps.config.agents.map((d) => d.id).join(', ')}`);
    }
    const machine = (d: AgentDef): string => d.host ?? 'the gateway';
    if ((reviewer.host ?? '') !== (worker.host ?? '')) {
      throw new Error(
        `the review runs in the work's own directory, so --review-by must be an agent on ${machine(worker)} (where ${worker.id} runs); ` +
          `${reviewer.id} runs on ${machine(reviewer)}`
      );
    }
    if (!a.review.includes('task-verdict')) {
      throw new Error(
        '--review must ask the reviewer to end with `fleetherd task-verdict pass|nits|changes`: that is how the loop learns the outcome, ' +
          'and a review without one stops it at the first round'
      );
    }
    return { agent: reviewer.id, text: a.review, rounds: a.rounds ?? REVIEW_ROUNDS };
  }

  /**
   * The topics above this one, nearest first, as the platform records them. Bounded: SWITCH_DEPTH is
   * all any caller reads past, and a record that loops must not hang a proposal.
   */
  private ancestors(here: Place, limit = 64): ConversationAddress[] {
    const out: ConversationAddress[] = [];
    let at = here.adapter.topics?.parentOf(here.address);
    while (at !== undefined && out.length < limit) {
      out.push(at);
      at = here.adapter.topics?.parentOf(at);
    }
    return out;
  }

  /** The nearest of an iteration's agents, itself or above it, and how many topics down from that it is. */
  private iterationOver(here: Place): { key: ConversationId; down: number } | undefined {
    const { iterating, registry } = this.deps;
    if (!iterating) return undefined;
    if (iterating(here.key)) return { key: here.key, down: 0 };
    for (const [i, a] of this.ancestors(here).entries()) {
      const key = registry.conversationAt(here.platformId, a)?.key;
      if (key !== undefined && iterating(key)) return { key, down: i + 1 };
    }
    return undefined;
  }

  /** The conversation at the top of this one's tree: itself, for the person's own. */
  private rootOf(here: Place): ConversationId {
    const top = this.ancestors(here).at(-1);
    return (top && this.deps.registry.conversationAt(here.platformId, top)?.key) ?? here.key;
  }

  /**
   * Whether this proposal starts without a card: the switch is `false`, or it is `'first'` and the
   * person has already confirmed every one of these agents somewhere in this tree.
   *
   * Never in an external caller's coordination topic (invariant 11). When `delegation.confirm` is
   * `false`, own agents start at once regardless of depth or iteration (decided 2026-12-27); under
   * `true` or `'first'`, SWITCH_DEPTH and merging iterations still wait on the card (invariant 6).
   */
  private startsAtOnce(here: Place, agents: readonly string[]): boolean {
    if (this.externalOf(here)) return false;
    const over = this.iterationOver(here);
    const blocked = (over !== undefined && !this.deps.freeHand?.(over.key))
      || (over?.down ?? this.ancestors(here, SWITCH_DEPTH).length) >= SWITCH_DEPTH;
    const confirm = this.deps.config.delegation.confirm;
    const known = this.confirmedOnce.get(this.rootOf(here));
    const whenOn = blocked || confirm === true || (confirm === 'first' && !agents.every((a) => known?.has(a) === true));
    return !needsConfirm(confirm, whenOn);
  }

  /**
   * The person tapped Start on a card that included these agents: under `'first'`, this tree will not
   * ask about them again. Recorded only in this tier — switching back to `on` restores the tap for
   * everything, and the set is consulted only while the tier is `'first'`.
   */
  private rememberConfirmed(here: Place, items: Item[]): void {
    // The reviewer was on the card too, text and all: the tap started it as much as the work.
    this.rememberAgents(here, items.flatMap((item) => (item.review ? [item.agent, item.review.agent] : [item.agent])));
  }

  private rememberAgents(here: Place, agents: readonly string[]): void {
    if (this.deps.config.delegation.confirm !== 'first' || this.externalOf(here)) return;
    const root = this.rootOf(here);
    const known = this.confirmedOnce.get(root) ?? new Set<string>();
    for (const agent of agents) known.add(agent);
    this.confirmedOnce.set(root, known);
  }

  /**
   * A plugin asks for a scope grant inside a `sessions.call` this conversation made (invariant 6):
   * it goes without a card exactly when a sub-task for these agents would start at once here.
   */
  grantStartsAtOnce(key: ConversationId, agents: readonly string[]): boolean {
    this.syncConfirmMode();
    const here = this.place(key);
    return here !== undefined && this.startsAtOnce(here, agents);
  }

  /** The person approved such a grant on its card: under `'first'` the same record a Start tap makes. */
  grantConfirmed(key: ConversationId, agents: readonly string[]): void {
    const here = this.place(key);
    if (here) this.rememberAgents(here, agents);
  }

  /**
   * Clear what was confirmed under a tier the operator has since left. Called by the settings store
   * the moment `/setting delegation` lands — including a change away and back with no `task-new` in
   * between, which `syncConfirmMode` could not see — and by `propose` for a `/reload`.
   */
  forgetConfirmations(): void {
    this.confirmedOnce.clear();
    this.confirmMode = this.deps.config.delegation.confirm;
  }

  /** Forget confirmations when the tier read at this proposal differs from the one they were gathered under. */
  private syncConfirmMode(): void {
    const mode = this.deps.config.delegation.confirm;
    if (this.confirmMode === mode) return;
    this.confirmedOnce.clear();
    this.confirmMode = mode;
  }

  /**
   * Put the proposal up as one card, and start what it lists if the person says so.
   *
   * A newer card replaces this one (a `task-new` arrived, or the person wrote and `personSpoke` dropped
   * the proposal), and an aborted confirm must not settle a list that is no longer its own — hence the
   * two identity checks after the await. Items proposed while this card was up are not on it: they go
   * on the next card, so a tap can never start something the person did not see.
   */
  private async putUp(key: ConversationId): Promise<void> {
    // A tier change while the card waited still invalidates the old confirmations before this tap
    // is recorded.
    this.syncConfirmMode();
    const g = this.gathering.get(key);
    const here = this.place(key, g?.at);
    if (!g?.items.length || !here) return;
    const items = g.items.slice();
    g.cancel();
    this.onScreen.get(key)?.abort();
    const abort = new AbortController();
    g.card = abort;
    this.onScreen.set(key, abort);
    const n = items.length;
    const locale = localeOf(this.deps.config);
    const start =
      n === 1
        ? tWorkflows(locale, 'delegation.confirm.startOne')
        : tWorkflows(locale, 'delegation.confirm.startAll', { count: n });
    const cancel = tWorkflows(locale, 'delegation.confirm.cancel');
    let picked: string | null = null;
    try {
      picked = await this.deps.confirm({
        adapter: here.adapter,
        address: here.address,
        conversation: key,
        text: this.cardText(here, items, locale),
        labels: [start, cancel],
        timeoutMs: PROPOSAL_TIMEOUT_MS,
        signal: abort.signal,
      });
    } catch (e) {
      console.warn(`[delegation] ${key}: could not put the sub-agents up for confirmation:`, e instanceof Error ? e.message : e);
    } finally {
      if (this.onScreen.get(key) === abort) this.onScreen.delete(key);
    }
    // Superseded: a newer card owns the gathering now, or the person wrote and dropped it.
    if (this.gathering.get(key) !== g || g.card !== abort) return;
    if (picked !== start) {
      this.gathering.delete(key);
      console.log(`[delegation] ${key}: ${n} sub-agent(s) not started (${picked ?? 'called off'})`);
      return;
    }
    // Confirmed. Anything proposed while this card was up was not on it, so it gets its own card.
    this.rememberConfirmed(here, items);
    g.items = g.items.filter((item) => !items.includes(item));
    if (g.items.length) void this.putUp(key);
    else this.gathering.delete(key);
    const { opened, failed } = await this.start(here, items);
    await this.announceStarted(here, items.length, opened, failed);
  }

  /**
   * The person wrote in this conversation: the card on screen is not the proposal to confirm any more.
   *
   * A typed reply is never a yes (the card's buttons are the only answer), and it is how a proposal is
   * changed — "use cbc instead". So the pending list is dropped here, before the agent reads the
   * message and proposes again; without this, the re-proposal would append to the very items it means
   * to replace. `/stop` and `/new` already reach this through the question they call off; a plain
   * message does not, because the card refuses text.
   */
  personSpoke(key: ConversationId): void {
    const g = this.gathering.get(key);
    if (!g) return;
    this.gathering.delete(key);
    g.cancel();
    this.onScreen.get(key)?.abort();
    console.log(`[delegation] ${key}: ${g.items.length} sub-agent(s) not started (the person wrote instead)`);
  }

  /**
   * What the person is asked to confirm: every sub-task, whole enough to judge.
   *
   * Not the record card's layout, deliberately: this one asks, so it is numbered and quotes the task
   * text, and there is no topic to link yet. Its items already open with the agent's name in bold —
   * the record card's whole fix — and both cards put the model straight after that name, because it
   * is the fact that decides what the part costs.
   */
  private cardText(here: Place, items: Item[], locale = localeOf(this.deps.config)): string {
    const ext = this.externalOf(here);
    const asker = this.askerOf(here);
    const targets =
      items.length === 1
        ? tWorkflows(locale, 'delegation.confirm.targetOne')
        : tWorkflows(locale, 'delegation.confirm.targetMany', { count: items.length });
    const lines = [tWorkflows(locale, 'delegation.confirm.ask', { asker, targets })];
    items.forEach((item, i) => {
      const def = findAgent(this.deps.config, item.agent);
      const where = def?.host ? ` @ ${def.host}` : '';
      const model = item.model ? ` · model \`${item.model}\`` : '';
      const options = item.options ? ` · ${optionsLabel(item.options)}` : '';
      const dir = item.worktree
        ? ` · worktree \`${item.worktree.path}\` (branch \`${item.worktree.branch}\`)`
        : item.cwd
          ? ` · \`${item.cwd}\``
          : '';
      const title = item.title ? ` — ${item.title}` : '';
      lines.push('', `${i + 1}. **${item.agent}**${model}${where}${options}${dir}${title}`, ...quoteLines(item.text));
      if (item.review) {
        // In full, like the task: the reviewer starts later without another card, on this tap.
        const r = item.review;
        lines.push(
          tWorkflows(locale, 'delegation.confirm.review', {
            agent: r.agent,
            rounds: r.rounds,
            s: r.rounds === 1 ? '' : 's',
          }),
          ...quoteLines(r.text)
        );
      }
    });
    // Nobody reads a reply typed into an external topic: Cancel is the only way to say no.
    lines.push(
      '',
      ext
        ? tWorkflows(locale, 'delegation.confirm.extFooter', { caller: ext.caller })
        : tWorkflows(locale, 'delegation.confirm.footer')
    );
    return lines.join('\n');
  }

  /** Who a card says is asking: the agent answering here, or the external caller. */
  private askerOf(here: Place): string {
    const ext = this.externalOf(here);
    return ext ? externalName(ext) : (this.deps.registry.boundAgentOf(here.key) ?? 'this agent');
  }

  /** Open every sub-task, returning what started and what could not; the caller says so. */
  private async start(here: Place, items: Item[]): Promise<{ opened: OpenedTask[]; failed: string[] }> {
    const header = this.headerOf(here);
    const opened: OpenedTask[] = [];
    const failed: string[] = [];
    // Chosen once: everything one card starts is one batch, however long the opens below take.
    const batch = this.batchToJoin(here);
    // One after another, not all at once: each is a topic created, named and bound, and the order
    // they appear in under the parent is the order on the card. Their turns run in parallel all the
    // same — handTo starts one and returns.
    for (const [i, item] of items.entries()) {
      try {
        opened.push(await this.startOne(here, item, header, batch));
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e);
        failed.push(`- ${i + 1}. ${item.agent}: ${why}`);
        console.warn(`[delegation] ${here.key}: sub-task ${i + 1} for "${item.agent}" could not start: ${why}`);
      }
    }
    return { opened, failed };
  }

  private async startOne(here: Place, item: Item, header: string, batch: Batch | undefined): Promise<OpenedTask> {
    const created = item.worktree ? await this.createItemWorktree(item.agent, item.worktree) : undefined;
    const openOpts = {
      platform: here.platformId,
      parent: here.address,
      agentId: item.agent,
      text: item.text,
      header,
      cwd: created ? created.wt.path : item.cwd,
      title: item.title,
      model: item.model,
      options: item.options,
    };
    let openedTask: { key: ConversationId; address: ConversationAddress; title: string };
    try {
      openedTask = await this.deps.registry.openTask(openOpts);
    } catch (e) {
      if (created) {
        await rollbackWorktree(created.ws, created.wt.repoRoot, created.wt.path, created.wt.branch).catch(() => undefined);
      }
      throw e;
    }
    const { key, address, title: named } = openedTask;
    this.owed.add(key);
    if (batch) this.joinBatch(batch, key);
    const title = subjectOf(named);
    const host = findAgent(this.deps.config, item.agent)?.host;
    const topic = topicOf(here.platformId, address);
    if (created && item.worktree) {
      this.saveWorktree({
        topicKey: key,
        topic,
        agent: item.agent,
        ...(host ? { host } : {}),
        repoRoot: created.wt.repoRoot,
        path: created.wt.path,
        name: item.worktree.name,
        branch: created.wt.branch,
        ...(created.wt.baseBranch ? { baseBranch: created.wt.baseBranch } : {}),
        baseSha: created.wt.baseSha,
        createdAt: this.deps.clock.now(),
      });
    }
    if (item.review) this.arm(key, topic, item.review);
    console.log(`[delegation] ${here.key} opened ${key} for "${item.agent}"`);
    return buildOpenedTask(title, topic, address, item, host, created?.wt);
  }

  private async createItemWorktree(
    agentId: string,
    plan: WorktreePlan
  ): Promise<{ ws: Workspace; wt: Awaited<ReturnType<typeof createWorktree>> }> {
    const def = findAgent(this.deps.config, agentId);
    if (!def) throw new Error(`no agent "${agentId}" is configured`);
    const ws = (this.deps.workspaceFor ?? workspaceFor)(def, plan.repoRoot);
    return { ws, wt: await createWorktree(ws, plan) };
  }

  /** The confirmed card's answer: where every sub-task went, and the agent told of any that failed. */
  private async announceStarted(here: Place, total: number, opened: OpenedTask[], failed: string[]): Promise<void> {
    // The same first line and rows as the record card: this is the path the default tier takes on
    // every Start, so a card that read one way here and another way with confirmation off would be
    // two layouts for one fact.
    const locale = localeOf(this.deps.config);
    const asker = this.askerOf(here);
    const couldNotStart = tWorkflows(locale, 'delegation.started.couldNotStart', { count: failed.length });
    const said = [
      ...startedSection(asker, opened, locale),
      ...(failed.length ? [`${opened.length ? '\n' : ''}${couldNotStart}`, ...failed] : []),
    ].join('\n');
    await here.adapter
      .sendMessage(here.address, said, { kind: 'dispatch' })
      .catch((e) => console.warn('[delegation] could not say which sub-agents started:', e instanceof Error ? e.message : e));
    if (failed.length) this.tell(here, [`[sub-agent updates] ${failed.length} of ${total} could not be started:`, ...failed], [], failed.length);
  }

  /**
   * Add a started sub-task to the card this conversation will get, and schedule that card.
   *
   * Nothing is waiting on it — the work is already running — so this gathers only long enough to
   * name a burst in one message, exactly as the proposal card does. A person writing in between
   * does not drop it (`personSpoke` only touches `gathering`): the record of what started still
   * belongs in the chat.
   */
  private queueStartedCard(key: ConversationId, opened: OpenedTask[], failed: string[], at: TopicAt): void {
    if (!opened.length && !failed.length) return;
    const s = this.started.get(key) ?? { opened: [], failed: [], cancel: () => undefined, at };
    s.cancel();
    s.opened.push(...opened);
    s.failed.push(...failed);
    s.at = at;
    s.cancel = this.deps.clock.schedule(() => this.postStartedCard(key), PROPOSAL_GATHER_MS);
    this.started.set(key, s);
  }

  private postStartedCard(key: ConversationId): void {
    const s = this.started.get(key);
    this.started.delete(key);
    const here = this.place(key, s?.at);
    if (!s || !here) return;
    void here.adapter
      .sendMessage(here.address, this.startedCardText(here, s.opened, s.failed), { kind: 'dispatch' })
      .catch((e) => console.warn('[delegation] could not post the started card:', e instanceof Error ? e.message : e));
  }

  /**
   * What the person sees when confirmation is off: the same list a confirmation card carries, with
   * the topics already open and no buttons. The last line says how to put the gate back.
   *
   * The head and the rows are `startedSection`'s, the same ones the answer to Start uses.
   */
  private startedCardText(here: Place, opened: OpenedTask[], failed: string[]): string {
    const locale = localeOf(this.deps.config);
    const asker = this.deps.registry.boundAgentOf(here.key) ?? 'this agent';
    const lines = startedSection(asker, opened, locale);
    if (!lines.length) {
      lines.push(tWorkflows(locale, 'delegation.started.failedDirect', { asker }));
    }
    if (failed.length) {
      lines.push('', tWorkflows(locale, 'delegation.started.couldNotStart', { count: failed.length }), ...failed);
    }
    lines.push(
      '',
      this.deps.config.delegation.confirm === 'first'
        ? tWorkflows(locale, 'delegation.started.confirmFooterFirst')
        : tWorkflows(locale, 'delegation.started.confirmFooterOther')
    );
    return lines.join('\n');
  }

  private async send(
    here: Place,
    topic: string,
    text: string,
    interrupt: boolean,
    forward?: string
  ): Promise<TaskActionResult> {
    const c = this.child(here, topic);
    // Resolved before anything is sent: a source topic with nothing to forward must leave the
    // target as it was, not with a message whose attachment is missing.
    const attached = forward === undefined ? undefined : this.forwardOf(here, forward);
    const header = this.headerOf(here);
    // Stop first, and queue the message behind the stop: the dying turn must not be offered it
    // (InboundMerger.queueBehind). `idle` means there was nothing to stop, and the send is ordinary.
    const stopped = interrupt ? this.deps.registry.stopConversation(c.key) !== 'idle' : false;
    const how = await this.deps.registry.handTo(
      c.key,
      c.platformId,
      c.address,
      text,
      header,
      { ...(interrupt ? { queue: true } : {}), ...(attached ? { forward: attached } : {}) }
    );
    this.owed.add(c.key);
    const result = sendResult(how, stopped);
    return { topic, result: attached ? `${result} ${attached.note}` : result };
  }

  /**
   * What `task-send --forward` attaches: the last reply a topic's turn ended normally on, whole.
   *
   * The turn is chosen by `replyOfTurn`, the same one `task-read --reply` answers with, so the two
   * cannot disagree about which reply "the last" is — including after `/new` in the source topic,
   * where a reply from before the reset is not the one to carry.
   *
   * Both topics go through `child()`, so a source this conversation did not open is refused with
   * the same sentence as a target it did not open (security invariant 6).
   */
  private forwardOf(here: Place, topic: string): Forward {
    const got = this.forwardable(this.child(here, topic), topic);
    if ('problem' in got) throw new Error(got.problem);
    return got;
  }

  /**
   * The forward for one topic, or why there is none — `forwardOf`'s, and the review loop's, which
   * passes the commit range or the verdict as `label`: a source label like the rest of the heading,
   * not words of the gateway's about the work (see "The review loop"). The loop acts on the end of
   * one turn, so it also asks for `latest`: a turn that ended without a reply has none to forward,
   * and an earlier one's would go out as the answer to this round.
   */
  private forwardable(c: Place, topic: string, label?: string, latest = false): Forward | { problem: string } {
    const history = this.deps.history;
    if (!history) {
      return { problem: 'the conversation library is unavailable, and --forward reads it; `task-status` shows the live turn' };
    }
    // A topic with no session row yet would otherwise throw the library's own "no conversation",
    // which reads like a wrong topic id rather than a topic that has not run (as `read` guards).
    if (!history.sessionOf(c.key)) return { problem: `nothing to forward from "${topic}": no turn has run there yet` };
    const got = this.replyOfTurn(c, topic, history);
    if (!got.reply) {
      return {
        problem: `nothing to forward from "${topic}": no turn there has ended normally with a reply in the current generation yet — \`task-read ${topic} --reply\` says why`,
      };
    }
    const asked = latest ? history.lastAskedTurn(c.key) : undefined;
    if (asked?.outcome === 'done' && got.reply.turn < asked.turn) {
      return { problem: `nothing to forward from "${topic}": turn ${asked.turn} there ended normally without a reply` };
    }
    const title = subjectOf(this.titleOf(c.key, c));
    const id = topicOf(c.platformId, c.address);
    // A topic that is still working, retrying, or holding a question will report again; the reply
    // forwarded here is its last one that finished, and saying so keeps the parent from treating
    // it as that topic's latest word.
    const stage = this.stageOf(c);
    const more =
      stage === 'working'
        ? 'is still working'
        : stage === 'retrying'
          ? 'failed and is continuing automatically'
          : stage === 'answer'
            ? 'is waiting on a question'
            : stage === 'monitoring'
              ? 'is waiting on its background work'
              : undefined;
    // Plain text, not markdown: the topic shows this as a report bubble, which is rendered one
    // escaped line per row so it can fold — asterisks and links would arrive as themselves.
    return {
      heading: `↳ Forwarded from "${title}" · ${id} · turn ${got.reply.turn}${label ? ` · ${label}` : ''}`,
      text: got.reply.text,
      note:
        `Forwarded "${title}" (turn ${got.reply.turn}) with it.` +
        (more ? ` "${title}" ${more}; this is turn ${got.reply.turn}, not what it is doing now.` : ''),
    };
  }

  /**
   * A sub-agent topic's messages, as the agent that opened it reads them — from the conversation
   * library (`history.db`), the same rows and the same filters `sessions read` uses, so a
   * `--turn`/`--role`/`--since` means the same thing in both commands.
   *
   * `full` and `tail` answer the two ways the default cut fails. A tool bubble in accumulate mode is
   * one message holding the turn's commands, so a head cut shows the oldest of them and hides what it
   * is doing now; `tail` keeps the end, `full` raises the cap. The total budget is the guard against
   * a `--full` read of a hundred messages: the newest whole messages are kept and the rest is said
   * in `note`, never silently dropped.
   */
  private read(here: Place, a: Extract<TaskAction, { kind: 'task-read' }>): TaskReadResult {
    const c = this.child(here, a.topic);
    const history = this.deps.history;
    if (!history) {
      throw new Error('the conversation library is unavailable, and task-read reads it; `task-status` shows the live turn');
    }
    // A topic that has not run a turn yet has no session row, and the store would answer with
    // "no conversation" — which reads like a wrong topic id rather than a topic that just started.
    if (!history.sessionOf(c.key)) {
      return { topic: a.topic, messages: [], note: 'nothing has been recorded in this topic yet — no turn has run there' };
    }
    if (a.reply) {
      const got = this.replyOfTurn(c, a.topic, history, this.externalOf(here) !== undefined);
      if (got.reply) this.markRead(c.key, [got.reply.turn]);
      return got;
    }
    const current = this.deps.currentContext;
    const result = history.read(c.key, taskReadOptions(a, current));
    const { cap, total } = readCuts(a);
    const shaped = result.messages.map((m) => ({
      id: m.id,
      role: roleOf(m.role),
      at: m.at,
      text: clip(m.text, cap, a.tail),
      ...(m.turn !== undefined ? { turn: m.turn } : {}),
      ...(m.outcome !== undefined ? { outcome: m.outcome } : {}),
    }));
    let used = 0;
    let from = shaped.length;
    for (let i = shaped.length - 1; i >= 0; i--) {
      const size = shaped[i]!.text.length;
      if (used + size > total && from !== shaped.length) break;
      used += size;
      from = i;
    }
    const dropped = from;
    const notes = [
      result.note,
      dropped > 0
        ? `the ${dropped} oldest of ${shaped.length} messages were left out to keep this under ` +
          `${total} characters; ask for fewer messages (--limit) or fewer lines (--tail) to fit the rest`
        : undefined,
    ].filter((n): n is string => n !== undefined);
    // Only a read scoped to ONE turn has a record worth carrying: it is where a failed turn's whole
    // error lives, and what the update card points at when it cuts the error it quotes.
    const record = a.turn !== undefined ? history.turnRecord(c.key, a.turn, current) : undefined;
    // Only while nothing runs there: a turn still going was read only up to where it had got.
    if (!this.deps.registry.isBusy(c.key)) {
      const turns = shaped.slice(from).flatMap((m) => (m.role === 'agent' && typeof m.turn === 'number' ? [m.turn] : []));
      this.markRead(c.key, record ? [...turns, record.turn] : turns);
    }
    return {
      topic: a.topic,
      messages: shaped.slice(from),
      ...(record ? { turn: turnRecordOf(record) } : {}),
      ...(notes.length > 0 ? { note: notes.join(' ') } : {}),
    };
  }

  /**
   * `--reply`: the last turn that ended normally and said something, and the reply it ended on —
   * whole, because the card that sent the parent here carried only its first 4,000 characters.
   *
   * The turn is selected the way `sessions read --turn done` selects it (this agent, this
   * generation, so a `/new` in the topic does not answer with the answer it discarded). The reply
   * is the last thing the agent said in that turn — the segment the turn ended on.
   */
  private replyOfTurn(
    c: Place,
    topic: string,
    history: Pick<HistoryStore, 'read' | 'turnRecord' | 'lastAskedTurn' | 'sessionOf'>,
    external = false
  ): TaskReadResult {
    const record = history.turnRecord(c.key, 'done', this.deps.currentContext);
    const asked = history.lastAskedTurn(c.key);
    if (!record) {
      const none = external
        ? 'no turn in this topic has ended normally yet — nothing to reply with; status shows where it is, and read reply: true again once it has answered'
        : 'no turn in this topic has ended normally in the current generation yet — nothing to reply with; ' +
          '--turn last is not scoped to the generation, so after /new it may show the turn before the reset';
      return { topic, messages: [], note: [askedSince(asked), none].filter(Boolean).join(' ') };
    }
    const read = history.read(c.key, { turn: String(record.turn), role: 'agent' });
    const last = read.messages[read.messages.length - 1];
    if (!last) {
      const none = `turn ${record.turn} ended normally without a reply`;
      return { topic, messages: [], note: [askedSince(asked), none].filter(Boolean).join(' ') };
    }
    const note = askedSince(asked, record);
    return { topic, messages: [], reply: { turn: record.turn, at: last.at, text: last.text }, ...(note ? { note } : {}) };
  }

  /** One sub-agent topic in detail: its live row, its last tool calls, and its last reply. */
  private status(here: Place, topic: string): TaskStatusResult {
    const c = this.child(here, topic);
    const live = this.deps.registry.progressOf(c.key);
    const reply = this.deps.registry.replyOf(c.key)?.text ?? '';
    return {
      task: this.row(c),
      recent: (live?.recent ?? []).map((t) => ({ at: new Date(t.at).toISOString(), tool: t.tool, detail: t.detail })),
      reply: previewOf(reply),
    };
  }

  private stop(here: Place, topic: string): TaskActionResult {
    const c = this.child(here, topic);
    // A stop is the asking agent taking the work back: the loop must not hand it on behind it.
    this.disarm(c.key, 'stopped with task-stop');
    // What the stop kept or dropped goes under the mark, in the topic, where the person who may have
    // typed it reads (see InboundMerger.interrupt) — and is counted for the agent that asked.
    const { outcome, kept, dropped } = this.deps.registry.interruptConversation(c.key);
    const note = stopInputNote(kept, dropped);
    const locale = localeOf(this.deps.config);
    if (outcome !== 'idle' || note) {
      const ext = this.externalOf(here);
      const by = ext ? externalName(ext) : (locale === 'zh-CN' ? '该 Agent' : 'the agent');
      const mark = tWorkflows(locale, 'delegation.stop.by', {
        by,
        title: subjectOf(this.titleOf(here.key, here)),
        thread: here.address.thread ?? '',
      });
      void c.adapter
        .sendMessage(c.address, note ? `${mark}\n${note}` : mark)
        .catch((e) => console.warn('[delegation] could not mark a stop:', e instanceof Error ? e.message : e));
    }
    const held = kept.length
      ? tWorkflows(locale, 'delegation.stop.held', { count: kept.length })
      : '';
    const resText =
      outcome === 'idle'
        ? tWorkflows(locale, 'delegation.stop.nothingRunning')
        : tWorkflows(locale, 'delegation.stop.stoppedKept');
    return {
      topic,
      result: resText + held,
    };
  }

  /**
   * `/stop` in a conversation: stop every sub-agent it opened that is still at work, and the ones
   * those opened, saying so in each. Returns how many were stopped.
   *
   * The person stopping a /super job means the job. Its own turn ends as soon as the parts are
   * handed out, so a `/stop` that reached only that turn stopped nothing while every sub-agent ran
   * on — and the only way to stop them was to open each one. Each is stopped as its own `/stop`
   * would (questions called off too); its conversation is kept.
   */
  stopOpened(key: ConversationId, seen: Set<ConversationId> = new Set(), at?: TopicAt): number {
    const here = this.place(key, at);
    if (!here || seen.has(key) || !commandSurface(here.adapter).nested) return 0;
    seen.add(key);
    let stopped = 0;
    for (const c of this.childrenOf(here)) {
      this.disarm(c.key, 'stopped with /stop');
      const { outcome, calledOff, transcripts, kept, dropped } = this.deps.registry.stopWithPending(c.key, 'stopped from the topic that opened it');
      const note = stopInputNote(kept, dropped);
      if (outcome !== 'idle' || calledOff + transcripts > 0 || note) {
        if (outcome !== 'idle' || calledOff + transcripts > 0) stopped++;
        const locale = localeOf(this.deps.config);
        const mark = tWorkflows(locale, 'delegation.stop.withSlash', {
          title: subjectOf(this.titleOf(here.key, here)),
          thread: here.address.thread ?? '',
        });
        void c.adapter
          .sendMessage(c.address, note ? `${mark}\n${note}` : mark)
          .catch((e) => console.warn('[delegation] could not mark a stop:', e instanceof Error ? e.message : e));
      }
      stopped += this.stopOpened(c.key, seen, { platform: c.platformId, address: c.address });
    }
    return stopped;
  }

  /** Whether `key` has any unfinished sub-agent topic under it (running, retrying, awaiting answer, or active review loop). */
  hasActiveSubAgents(key: ConversationId, seen: Set<ConversationId> = new Set(), at?: TopicAt): boolean {
    const here = this.place(key, at);
    if (!here || seen.has(key) || !commandSurface(here.adapter).nested) return false;
    seen.add(key);
    for (const c of this.childrenOf(here)) {
      if (this.atWork(c.key)) return true;
      if (this.hasActiveSubAgents(c.key, seen, { platform: c.platformId, address: c.address })) return true;
    }
    return false;
  }

  /**
   * It will have a turn of its own again for the sake of its sub-agents: one is at work, or the card on what became of
   * it is on its way (gathered, or kept for a batch or a usage limit), or the person has yet to say yes to one.
   */
  awaitsSubAgents(key: ConversationId): boolean {
    const here = this.place(key);
    if (!here) return false;
    const card = this.cardKey(here);
    if (this.updates.has(card) || this.held.has(card) || this.gathering.has(card) || this.batches.get(card)?.some((b) => b.held.size > 0)) return true;
    return this.hasActiveSubAgents(key);
  }

  /**
   * End the agent process behind this conversation and every sub-agent topic under it — the web
   * UI's "End agent" (`WorkbenchHost.useTopicKill`). `/kill` applied to a tree.
   *
   * The walk is `stopOpened`'s, for the same reason: the relation is the platform's record
   * (`childrenOf`), and a topic acts only on the topics under it. Unlike `/stop`, which records a
   * stop and leaves the process up, each conversation here goes through `killConversation`: a turn
   * running there is interrupted, a question is called off, and the child process is disposed.
   * The conversation itself is kept in every case.
   *
   * `only` is the list the page held when "End agent" was clicked, and the kill is the
   * INTERSECTION of it with the tree walked now. A sub-agent opened since is not in it, so it is
   * not ended; an id in it that the tree no longer holds is not ended either. Omit it to mean the
   * whole tree (the direct path in tests); the daemon always passes that list.
   *
   * `ended` runs BEFORE the first kill, and that ordering is load-bearing. A turn interrupted here
   * ends as 'stopped' and tells nobody (TurnOutcomes), but a turn that ended NORMALLY a moment
   * earlier may still be waiting in `updates` for its card — and that card runs a turn in the
   * parent this call is about to end, waking it again. Silencing first means a turn that ends
   * during the kills already finds no mark that makes it news.
   *
   * Answers root first, one row per topic actually ended or refused. An address this process knows
   * nothing about answers no rows, which the page reads as "nothing was done".
   */
  endTopic(key: ConversationId, only?: ReadonlySet<string>, at?: TopicAt): TopicKillResult[] {
    const here = this.place(key, at);
    if (!here) return [];
    const tree = this.treeOf(here);
    const targets = only ? tree.places.filter((p) => only.has(topicIdOf(p))) : tree.places;
    const ending = new Set(targets.map((p) => p.key));
    // A child whose parent is also ending has nobody left to tell. A child whose parent survives —
    // the topic being ended is itself a sub-agent, or it was not in the confirmed list — keeps its
    // `owed`/`said`, so the live parent still gets its result. `updates` is cancelled per
    // RECIPIENT: a card waiting for an ending conversation would only restart it.
    const silenced = tree.places.filter((p) => {
      const parent = tree.parentOf.get(p.key);
      return parent !== undefined && ending.has(parent);
    });
    this.ended(ending, silenced.map((p) => p.key));
    for (const key of ending) this.disarm(key, 'its agent was ended');
    const results: TopicKillResult[] = [];
    // Children before the parent: an interrupt of the parent's own turn cannot then race the
    // children it was waiting on. The answer is put back in root-first order below.
    for (const c of [...targets].reverse()) {
      const outcome = this.deps.registry.killConversation(c.key);
      results.push({
        topic: topicIdOf(c),
        outcome: outcome === 'no-child' || outcome === 'unresumable' ? outcome : 'ended',
      });
    }
    return results.reverse();
  }

  /** `here` and every topic under it, depth first, each once, with who opened each one. */
  private treeOf(here: Place): { places: Place[]; parentOf: Map<ConversationId, ConversationId> } {
    const places: Place[] = [];
    const parentOf = new Map<ConversationId, ConversationId>();
    const seen = new Set<ConversationId>();
    const walk = (p: Place, parent?: ConversationId): void => {
      if (seen.has(p.key)) return;
      seen.add(p.key);
      places.push(p);
      if (parent !== undefined) parentOf.set(p.key, parent);
      for (const child of this.topicsUnder(p)) walk(child, p.key);
    };
    walk(here);
    return { places, parentOf };
  }

  /**
   * A subset of these conversations is ending. `recipients` are the ones whose card would run a
   * turn in a conversation that is going: their gathered card is cancelled outright. `ids` are the
   * ones whose queued news has no reader left — a child of an ending conversation — and only their
   * `owed`/`said` are dropped.
   *
   * A turn the person stops is already silent — TurnOutcomes records 'stopped' and calls nobody —
   * but `updates` and `owed` outlive a turn: a card gathered for CARD_DELAY_MS, or a child marked
   * as worth reporting when its next end comes. Firing after the recipient's process was ended
   * would run a turn in it and bring it back, the one thing "End agent" must not do.
   *
   * Nothing is dropped for a conversation that survives: a sub-agent ended on its own still owes
   * its live parent the result of a turn that ended normally, and `sendUpdates` re-checks the
   * stage before it sends, so an interrupted turn is skipped there anyway. Not a permanent mute
   * either: a person who writes in a topic later is re-marked by personWrote.
   */
  ended(recipients: ReadonlySet<ConversationId>, ids: Iterable<ConversationId>): void {
    for (const id of ids) {
      this.owed.delete(id);
      this.said.delete(id);
    }
    for (const key of recipients) {
      // A batch's hold timer would queue a card for it too.
      for (const b of [...(this.batches.get(key) ?? [])]) this.dissolve(b);
      const u = this.updates.get(key);
      if (!u) continue;
      u.cancel();
      this.updates.delete(key);
    }
  }

  /**
   * Drop pending delegation state for a sub-agent topic promoted to a main topic so no stale
   * `[sub-agent updates]` card reaches its former parent and no review loop keeps driving it.
   */
  promoteTopic(key: ConversationId): void {
    const batch = this.batchFor(key);
    this.owed.delete(key);
    this.said.delete(key);
    this.readTurn.delete(key);
    this.detachLoop(key);
    this.detachBatch(key, batch);
    this.detachPendingUpdates(key);
  }

  private detachLoop(key: ConversationId): void {
    const loop = this.loopOf(key);
    if (!loop) return;
    this.loops.delete(loop.work);
    if (loop.review) this.reviewerOf.delete(loop.review.key);
    this.persistLoops();
  }

  private detachBatch(key: ConversationId, batch?: Batch): void {
    for (const list of this.batches.values()) {
      for (const b of list) b.held.delete(key);
    }
    const b = this.batchOf.get(key) ?? batch;
    if (!b) return;
    if (this.batchOf.get(key) === b) {
      this.batchOf.delete(key);
      b.members.delete(key);
    }
    if (b.members.size === 0) {
      this.dissolve(b);
    } else if (b.held.size > 0 && this.batchDone(b)) {
      this.queueUpdates(b.key, [], b.at);
    }
  }

  private detachPendingUpdates(key: ConversationId): void {
    for (const [parentKey, u] of this.updates) {
      if (!u.children.delete(key)) continue;
      u.fromLoop.delete(key);
      if (u.children.size === 0 && !this.batches.get(parentKey)?.some((b) => b.held.size > 0)) {
        u.cancel();
        this.updates.delete(parentKey);
      }
    }
    for (const [parentKey, h] of this.held) {
      if (!h.children.delete(key)) continue;
      if (h.children.size === 0) this.held.delete(parentKey);
    }
  }

  /**
   * What a sub-agent's topic shows above what it is handed: whose words these are, linked. For an
   * external caller's sub-task, the caller is named before the link — the topic's title alone would
   * read as one the person opened.
   */
  private headerOf(here: Place): string {
    const ext = this.externalOf(here);
    const from = ext ? `${externalName(ext)} · ` : '';
    return `**↳ From ${from}[${subjectOf(this.titleOf(here.key, here))}](?t=${here.address.thread ?? ''})**`;
  }

  /**
   * One of this conversation's sub-agent topics, named the way `tasks` and the updates name it
   * (`web:main/3a9f0c12`), or by its bare topic id. Refused when it is not one this conversation
   * opened: a conversation acts on its own sub-agents and nobody else's.
   */
  private child(here: Place, topic: string): Place {
    let address: ConversationAddress | undefined = /^[0-9a-f]{8}$/.test(topic) ? { channel: here.address.channel, thread: topic } : undefined;
    if (!address) {
      try {
        const target = parseTarget(topic, new Set(Object.keys(this.deps.config.platforms)));
        if ((target.platform ?? here.platformId) === here.platformId) address = target.address;
      } catch {
        address = undefined;
      }
    }
    const parent = address ? here.adapter.topics?.parentOf(address) : undefined;
    if (!address || !parent || parent.channel !== here.address.channel || parent.thread !== here.address.thread) {
      throw new Error(
        this.externalOf(here)
          ? `"${topic}" is not a sub-task under a topic you opened; list without a topic shows yours`
          : `"${topic}" is not a topic this conversation opened; \`fleetherd tasks\` lists the ones it did. ` +
            'To read any other conversation (a topic someone else opened, a scheduled task\'s run), use ' +
            '`fleetherd sessions read <id>`; the conversation of each run of a scheduled task is in the history of `fleetherd schedule show <task id>`.'
      );
    }
    const conv = this.deps.registry.conversationAt(here.platformId, address);
    if (!conv?.agent) throw new Error(`nothing has happened in "${topic}" yet`);
    // Through here the main agent would brief the worker and the checker past the program (invariant 6).
    if (this.deps.iterating?.(conv.key)) {
      throw new Error(`"${topic}" is one of the iteration's own agents: a job reaches it only through \`fleetherd iterate next\``);
    }
    return { key: conv.key, platformId: here.platformId, address, adapter: here.adapter };
  }

  /** The topics a conversation opened, as places; not an iteration's own, which no command here acts on. */
  private childrenOf(here: Place): Place[] {
    return this.topicsUnder(here).filter((c) => !this.deps.iterating?.(c.key));
  }

  /** Every topic under this one, an iteration's included: for what the person does to the whole tree. */
  private topicsUnder(here: Place): Place[] {
    const out: Place[] = [];
    for (const address of here.adapter.topics?.childrenOf(here.address) ?? []) {
      const conv = this.deps.registry.conversationAt(here.platformId, address);
      if (conv) out.push({ key: conv.key, platformId: here.platformId, address, adapter: here.adapter });
    }
    return out;
  }

  /** One sub-agent topic as the agent that opened it sees it. */
  private row(c: Place): TaskRow {
    const stage = this.stageOf(c);
    const activity = this.deps.registry.activityOf(c.key);
    const agent = this.deps.registry.boundAgentOf(c.key) ?? '';
    const host = agent ? findAgent(this.deps.config, agent)?.host : undefined;
    // Live only while it works: after the turn ends the outcome is the honest answer, and a tool
    // line left over from it would describe something that is no longer happening.
    const live = stage === 'working' ? this.deps.registry.progressOf(c.key) : undefined;
    const since = stage === 'working' ? this.deps.registry.runningSince(c.key) : undefined;
    const status = this.deps.registry.statusOf(c.key);
    return {
      topic: `${c.platformId}:${c.address.channel}${c.address.thread ? `/${c.address.thread}` : ''}`,
      title: subjectOf(this.titleOf(c.key, c)),
      agent: host ? `${agent} @ ${host}` : agent,
      cwd: shortenHome(this.deps.registry.workdirOf(c.key) ?? ''),
      stage: refusedEnd(stage, activity) ? 'refused' : stage,
      line: this.lineOf(c.key, stage, activity, live),
      step: live?.steps ?? 0,
      elapsed: since !== undefined ? formatElapsed(this.deps.clock.now() - since) : '',
      context: contextOf(status),
      cost: status?.cost ? formatCost(status.cost) : '',
      lastAt: lastAtOf(activity, live),
      review: this.reviewLine(c.key),
      worktree: this.worktreeLine(c.key),
      ...(c.address.thread ? { link: `?t=${c.address.thread}` } : {}),
    };
  }

  /** What to put beside the stage: the question, what it is doing now, or how its last turn ended. */
  private lineOf(
    key: ConversationId,
    stage: TopicStage,
    activity: TopicActivity | undefined,
    live: LiveTurn | undefined
  ): string {
    if (stage === 'answer') {
      const question = this.deps.questionOf?.(key);
      return question ? oneLine(question) : 'a question is waiting';
    }
    if (live?.current) return `${live.current.tool}: ${live.current.detail}`;
    return activity?.outcome?.line ?? '';
  }

  /**
   * Where a sub-agent topic stands for the agent that opened it. Not read through `seenAt`: that the
   * person has looked at a finished reply does not mean the agent that is waiting on it has. Never
   * `decide`: a sub-agent's proposal is a reply for that agent to read, not one for the person.
   */
  private stageOf(c: Place): TopicStage {
    const activity = this.deps.registry.activityOf(c.key);
    const outcome = activity?.outcome;
    return topicStage({
      running: this.deps.registry.isBusy(c.key),
      asking: this.deps.registry.isAsking(c.key),
      activity,
      // Only over an ordinary end: a failure or a refusal is the parent's news at once.
      monitoring:
        outcome?.kind === 'done' &&
        !outcome.refused &&
        this.deps.waitingOnBackground?.({ key: c.key, platform: c.platformId, address: c.address }) === true,
    });
  }

  /** A `monitoring` end held BACKGROUND_HOLD_MS: told now, with its work said to be still running. */
  private heldLongEnough(id: ConversationId): boolean {
    const at = this.deps.registry.activityOf(id)?.outcome?.at;
    return at !== undefined && this.deps.clock.now() - at >= BACKGROUND_HOLD_MS;
  }

  /** Whether this stage is the parent's news now; a `monitoring` end not yet due is held for its timer. */
  private newsNow(id: ConversationId, stage: TopicStage | undefined): boolean {
    if (stage !== 'monitoring') return isNews(stage);
    if (this.heldLongEnough(id)) return true;
    if (!this.waits.has(id)) {
      const at = this.deps.registry.activityOf(id)?.outcome?.at ?? this.deps.clock.now();
      const cancel = this.deps.clock.schedule(() => {
        this.waits.delete(id);
        this.requeue(id);
      }, Math.max(0, at + BACKGROUND_HOLD_MS - this.deps.clock.now()));
      this.waits.set(id, cancel);
      console.log(`[delegation] ${id}: turn ended with background work still running; its parent is told when that work ends`);
    }
    return false;
  }

  // ── Sub-agent updates ────────────────────────────────────────────────────────────────────────

  /**
   * A conversation has something for the person (TurnOutcomes, or a question was asked). When it is
   * a sub-agent's topic, the agent that opened it is told — gathered for CARD_DELAY_MS, so a burst of
   * finishes is one card rather than one turn each.
   */
  childChanged(id: ConversationId): void {
    this.recordWorktreeTurnEnd(id);
    this.requeue(id);
  }

  /**
   * Background work in conversation `id` ended without waking its agent (ScheduleService, or the
   * harness's own tasks all settled): an end held for it (`monitoring`) is news now.
   */
  backgroundSettled(id: ConversationId): void {
    this.requeue(id);
  }

  /** The parent has this topic's end: nothing more is owed, and nothing is held for it. */
  private paid(id: ConversationId): void {
    this.owed.delete(id);
    this.waits.get(id)?.();
    this.waits.delete(id);
  }

  /** Look at an owed sub-agent topic again for its parent's next card. */
  private requeue(id: ConversationId): void {
    if (!this.owed.has(id)) return;
    const parent = this.parentOf(id);
    if (!parent) return;
    this.queueUpdates(this.cardKey(parent), [id], { platform: parent.platformId, address: parent.address });
  }

  /** Gather news from `children` for one card to `key`, CARD_DELAY_MS from the first. */
  private queueUpdates(key: ConversationId, children: Iterable<ConversationId>, at: TopicAt, fromLoop = false): void {
    const u = this.updates.get(key) ?? {
      children: new Set<ConversationId>(),
      cancel: this.deps.clock.schedule(() => this.sendUpdates(key), CARD_DELAY_MS),
      at,
      fromLoop: new Set<ConversationId>(),
    };
    for (const c of children) {
      u.children.add(c);
      if (fromLoop) u.fromLoop.add(c);
    }
    u.at = at;
    this.updates.set(key, u);
  }

  /**
   * A turn in conversation `id` was stopped (TurnOutcomes). Nobody is told of a stop, but a stopped
   * part is no longer at work, so its batch may now be done. Looked at after CARD_DELAY_MS, like any
   * end: the turn still reads as running when this is called.
   */
  childStopped(id: ConversationId): void {
    const b = this.batchFor(id);
    if (b) this.queueUpdates(b.key, [], b.at);
  }

  /** The batch a part started now from `here` joins: the last one, if it began within BATCH_WINDOW_MS. */
  private batchToJoin(here: Place): Batch | undefined {
    // A coordination topic runs no turn to save: its cards are only shown, and shown as they come.
    if (this.externalOf(here)) return undefined;
    const key = this.cardKey(here);
    const now = this.deps.clock.now();
    const last = this.batches.get(key)?.at(-1);
    if (last && now - last.startedAt < BATCH_WINDOW_MS) return last;
    return { key, at: { platform: here.platformId, address: here.address }, startedAt: now, members: new Set(), held: new Set() };
  }

  private joinBatch(b: Batch, id: ConversationId): void {
    const list = this.batches.get(b.key) ?? [];
    if (!list.includes(b)) list.push(b);
    this.batches.set(b.key, list);
    b.members.add(id);
    this.batchOf.set(id, b);
  }

  /** A part's batch — for a reviewer the loop opened, its work's, so a loop's end is held as one. */
  private batchFor(id: ConversationId): Batch | undefined {
    return this.batchOf.get(id) ?? this.batchOf.get(this.reviewerOf.get(id) ?? '');
  }

  /**
   * Still at work, for its batch: a turn running or about to be retried, a question open, or a
   * review loop not yet over — the loop's end, not the work's, is what the parent is waiting for.
   */
  private atWork(id: ConversationId): boolean {
    const c = this.place(id);
    if (!c) return false;
    const stage = this.stageOf(c);
    if (stage === 'working' || stage === 'retrying' || stage === 'answer') return true;
    if (stage === 'monitoring' && !this.heldLongEnough(id)) return true;
    const loop = this.loops.get(id);
    return loop !== undefined && !loop.outcome;
  }

  private batchDone(b: Batch): boolean {
    return b.expired === true || ![...b.members].some((m) => this.atWork(m));
  }

  /**
   * News the parent is to have now, whatever its batch: anything but an ordinary end (the caller
   * checks the stage), what the person wrote in the topic, and a review loop that needs the parent.
   */
  private urgent(id: ConversationId): boolean {
    if (this.said.has(id)) return true;
    // A refusal is no result to wait for the rest of the batch with: it has to be handed out again.
    if (this.deps.registry.activityOf(id)?.outcome?.refused) return true;
    const loop = this.loopOf(id);
    return loop !== undefined && (loop.note !== undefined || loop.outcome?.passed === false);
  }

  private holdInBatch(b: Batch, id: ConversationId): void {
    b.held.add(id);
    if (!b.cancelHold) this.armHold(b, this.deps.clock.now());
  }

  /** BATCH_HOLD_MS from `since`, which is earlier than now only for a hold a restart carried. */
  private armHold(b: Batch, since: number): void {
    b.heldSince = since;
    b.cancelHold = this.deps.clock.schedule(() => {
      b.cancelHold = undefined;
      b.expired = true;
      console.log(`[delegation] ${b.key}: ${b.held.size} update(s) waited ${BATCH_HOLD_MS / 60_000} min for the rest of their batch; sending them`);
      this.queueUpdates(b.key, [], b.at);
    }, Math.max(0, since + BATCH_HOLD_MS - this.deps.clock.now()));
  }

  private dissolve(b: Batch): void {
    b.cancelHold?.();
    b.cancelHold = undefined;
    for (const m of b.members) if (this.batchOf.get(m) === b) this.batchOf.delete(m);
    const list = (this.batches.get(b.key) ?? []).filter((x) => x !== b);
    if (list.length) this.batches.set(b.key, list);
    else this.batches.delete(b.key);
  }

  private markRead(id: ConversationId, turns: number[]): void {
    const top = Math.max(-1, ...turns);
    if (top > (this.readTurn.get(id) ?? -1)) this.readTurn.set(id, top);
  }

  /**
   * The end of this turn is one the parent read itself (`readTurn`), so a card would only repeat it.
   * Not when the person wrote there: what they wrote is what the reply answers, and `--reply` does
   * not show it.
   */
  private alreadyRead(id: ConversationId, stage: TopicStage | undefined): boolean {
    if (this.said.has(id) || (stage !== 'review' && stage !== 'monitoring' && stage !== 'failed')) return false;
    const turn = (stage === 'failed' ? this.deps.registry.failureOf(id) : this.deps.registry.replyOf(id))?.turn;
    return turn !== undefined && turn <= (this.readTurn.get(id) ?? -1);
  }

  /**
   * Which of these topics' news goes to conversation `key` now. An ordinary end of a part whose batch
   * is still at work is held in the batch instead. Anything that does go wakes the agent anyway, so
   * it takes everything its batches hold along; and a batch with nobody left at work lets go of what
   * it held and is over.
   */
  private release(key: ConversationId, children: Set<ConversationId>): Set<ConversationId> {
    const out = new Set<ConversationId>();
    let wakes = false;
    for (const id of children) {
      const c = this.place(id);
      const stage = c ? this.stageOf(c) : undefined;
      const b = this.batchFor(id);
      // Read already: let through, to be left off the card and settled there, waking nobody.
      const read = this.alreadyRead(id, stage);
      if (b && !read && stage === 'review' && !this.urgent(id)) {
        this.holdInBatch(b, id);
        continue;
      }
      out.add(id);
      if (!read && this.newsNow(id, stage)) wakes = true;
    }
    for (const b of [...(this.batches.get(key) ?? [])]) {
      const done = this.batchDone(b);
      if (!done && !wakes) continue;
      for (const id of b.held) out.add(id);
      b.held.clear();
      b.cancelHold?.();
      b.cancelHold = undefined;
      if (done) this.dissolve(b);
    }
    return out;
  }

  /**
   * An agent's usage-limit cooldown is over (TurnOutcomes): the cards held for the conversations it
   * answers go now — gathered again, so a sub-agent that has since started over is left out the way
   * sendUpdates always leaves it out.
   */
  cooldownOver(agentId: string): void {
    for (const [key, h] of this.held) {
      if (h.agent !== agentId) continue;
      this.held.delete(key);
      console.log(`[delegation] ${agentId} is past its usage limit; sending ${key} the ${h.children.size} update(s) held for it`);
      this.queueUpdates(key, h.children, h.at);
    }
  }

  /**
   * Hold a card for later (see `held`), saying so in the parent's topic once — without a turn, which
   * is the whole point.
   */
  private holdUpdates(here: Place, agentId: string, children: Set<ConversationId>): void {
    const key = this.cardKey(here);
    const at = { platform: here.platformId, address: here.address };
    const h = this.held.get(key);
    if (h) {
      for (const c of children) h.children.add(c);
      h.at = at;
      return;
    }
    this.held.set(key, { agent: agentId, children: new Set(children), at });
    const n = children.size;
    console.log(`[delegation] ${agentId} is over its usage limit; holding ${n} update(s) for ${here.key}`);
    const locale = localeOf(this.deps.config);
    const updates =
      n === 1
        ? tWorkflows(locale, 'delegation.limit.updateSingular')
        : tWorkflows(locale, 'delegation.limit.updatePlural');
    const msg = tWorkflows(locale, 'delegation.limit.exceeded', {
      agentId,
      updates,
      count: n,
      s: n === 1 ? '' : 's',
    });
    void here.adapter
      .sendMessage(here.address, msg, { kind: 'report' })
      .catch((e) => console.warn('[delegation] could not say updates are held:', e instanceof Error ? e.message : e));
  }

  /**
   * The person's own messages reached the agent in conversation `id` (TurnRunnerDeps.recordPersonWords).
   * In a sub-agent's topic that turn becomes the parent's news, and the words go on its card.
   *
   * Only the topic's own parent is told: in a topic a sub-agent opened in turn, the person's words
   * reach that sub-agent, never the agent above it. A topic with no parent — the person's own, or one
   * whose parent was deleted — keeps nothing.
   */
  personWrote(id: ConversationId, words: PersonWords): void {
    if (!words.text.trim() && words.attachments.length === 0) return;
    const parent = this.parentOf(id);
    if (!parent) return;
    // The person took this part over: what they asked for is not what the loop was set up to check.
    const at = this.place(id);
    this.disarm(id, `the person wrote in ${at ? topicOf(at.platformId, at.address) : id}`);
    const s = this.said.get(id) ?? { text: '', total: 0, attachments: [], moreAttachments: 0, turns: [], unnumbered: false };
    if (words.text) {
      const sep = s.total > 0 ? '\n' : '';
      // The head stays the head: once it is full, later words count toward `total` and nothing else.
      s.text = `${s.text}${sep}${words.text}`.slice(0, CARD_SAID_CHARS);
      s.total += sep.length + words.text.length;
    }
    const room = Math.max(0, SAID_ATTACHMENTS_SHOWN - s.attachments.length);
    s.attachments.push(...words.attachments.slice(0, room));
    s.moreAttachments += Math.max(0, words.attachments.length - room);
    if (words.turn === undefined) s.unnumbered = true;
    else if (s.turns[s.turns.length - 1] !== words.turn) s.turns.push(words.turn);
    this.said.set(id, s);
    this.owed.add(id);
    console.log(`[delegation] ${id}: the person wrote in a sub-agent's topic; ${parent.key} is told when the turn ends`);
  }

  /**
   * A one-shot background command a sub-agent started is waking it (ScheduleService.runBashWake):
   * that turn carries on the job its parent handed it, so its end is the parent's news, like a turn
   * an update card wakes (`tell`). Marked as the turn starts, not when the command was registered,
   * so a restart while the command runs loses nothing.
   */
  carryOn(id: ConversationId): void {
    if (!this.parentOf(id)) return;
    this.owed.add(id);
    console.log(`[delegation] ${id}: woken by its own background command; its parent is told when the turn ends`);
  }

  /** The conversation that opened this one, while both are still there. */
  private parentOf(id: ConversationId): Place | undefined {
    const lane = this.deps.registry.laneFor(id);
    const adapter = lane ? this.deps.platforms.get(lane.platformId) : undefined;
    const address = lane && adapter?.topics?.parentOf(lane.address);
    const conv = address && lane ? this.deps.registry.conversationAt(lane.platformId, address) : undefined;
    if (!lane || !adapter || !address || !conv) return undefined;
    return { key: conv.key, platformId: lane.platformId, address, adapter };
  }

  /** Tell one conversation what its sub-agents did since it was last told. */
  private sendUpdates(key: ConversationId): void {
    const u = this.updates.get(key);
    this.updates.delete(key);
    const here = this.place(key, u?.at);
    if (!u || !here) return;
    this.takeLoopEnds(u.children, u.fromLoop, here);
    // A loop that ended just now (a review passed) has reported already: on this card, not the next,
    // or its batch would be read as done without it.
    const late = this.updates.get(key);
    if (late) {
      late.cancel();
      this.updates.delete(key);
      for (const id of late.children) u.children.add(id);
      for (const id of late.fromLoop) u.fromLoop.add(id);
    }
    // A card sent now would wait behind the agent's turn as it reads now, and every end after it
    // would queue one more. Gather on, and write one card once the agent is free.
    if (!this.externalOf(here) && this.deps.registry.isBusy(here.key)) {
      const again = [...u.children];
      this.queueUpdates(key, again.filter((id) => !u.fromLoop.has(id)), u.at);
      this.queueUpdates(key, again.filter((id) => u.fromLoop.has(id)), u.at, true);
      return;
    }
    const children = this.release(key, u.children);
    if (children.size === 0) return;
    const reader = this.deps.registry.boundAgentOf(key);
    if (reader && this.deps.registry.coolingDown(reader)) {
      this.holdUpdates(here, reader, children);
      return;
    }
    const { entries, shown } = this.entriesOf(here, children);
    if (entries.length === 0) return;
    const visible = entries.slice(0, CARD_MAX_ENTRIES);
    const extra = entries.length - visible.length;
    const folded = shown.slice(0, CARD_MAX_ENTRIES);
    if (extra) {
      const locale = localeOf(this.deps.config);
      folded.push(tWorkflows(locale, 'delegation.report.extra', { count: extra }));
    }
    this.tell(here, this.card(`[sub-agent updates] ${this.tally(here)}`, visible, extra), folded, entries.length);
  }

  /** The card's entries for these topics, and the folded line the person sees for each. */
  private entriesOf(here: Place, children: Set<ConversationId>): { entries: CardEntry[]; shown: string[] } {
    const entries: CardEntry[] = [];
    const shown: string[] = [];
    const locale = localeOf(this.deps.config);
    for (const id of children) {
      const c = this.childrenOf(here).find((x) => x.key === id);
      if (!c) continue;
      const stage = this.stageOf(c);
      // Started again since (someone wrote there): what it is doing now is news only when it ends.
      // What the person wrote is kept for that card.
      if (!this.newsNow(c.key, stage)) continue;
      if (this.alreadyRead(c.key, stage)) {
        this.paid(c.key);
        console.log(`[delegation] ${here.key}: ${c.key} left off the card — that turn was read with task-read`);
        continue;
      }
      // A question leaves the turn open; an end closes it.
      if (stage !== 'answer') this.paid(c.key);
      const said = this.said.get(c.key);
      this.said.delete(c.key);
      const row = this.row(c);
      const afterWrote = said ? tWorkflows(locale, 'delegation.report.afterWrote') : '';
      entries.push(this.entry(c, row, stage, said));
      const how = describeEnd(stage, this.deps.registry.activityOf(c.key), this.deps.clock.now(), locale);
      shown.push(`🔔 ${row.title || row.topic} (${row.agent}) — ${how}${afterWrote}${row.line ? `: ${row.line}` : ''}`);
    }
    return { entries, shown };
  }

  /**
   * Take out of a gathered card the ends the review loop is waiting for, and act on them.
   *
   * Here rather than in `childChanged`: TurnRunner reports a turn's end before it unwinds and before
   * the library has closed the turn, so at that moment the topic still reads as working and its reply
   * is not there to forward (measured against a real gateway, 2026-11-20). After CARD_DELAY_MS both
   * are settled — the reason the card re-reads every stage anyway. Ahead of the cooldown hold, too:
   * the loop does not wake the reader, so a reader over its limit is no reason to keep the work
   * waiting. What the loop itself queued (`fromLoop`) is never taken back.
   */
  private takeLoopEnds(children: Set<ConversationId>, fromLoop: Set<ConversationId>, here: Place): void {
    for (const id of children) {
      const loop = fromLoop.has(id) ? undefined : this.takenByLoop(id);
      if (!loop) continue;
      children.delete(id);
      void this.advance(loop, id, here);
    }
  }

  /**
   * One sub-agent on the card: where it is, how it stands, and what it said — after what the person
   * wrote to it directly, when they did.
   *
   * The body is the whole of what the sub-agent said — the reply the turn ended on, the question it
   * is waiting on, the error the turn failed with — because the parent agent is meant to act on the
   * card without opening the topic. A reply is not accompanied by its first line: that line is
   * already in it. The person's words come first because they are what the reply answers.
   */
  private entry(c: Place, row: TaskRow, stage: TopicStage, said: Said | undefined): CardEntry {
    const quote = this.quoteOf(c, row, stage);
    // `row.review` already carries the one-off note (no commit, no reply); this card is where it is said.
    const loop = this.loopOf(c.key);
    if (loop && loop.note !== undefined) {
      loop.note = undefined;
      this.persistLoops();
    }
    return {
      topic: row.topic,
      head: `- topic ${row.topic} · "${row.title}" · ${row.agent}${row.cwd ? ` in ${row.cwd}` : ''} · ${describeEnd(stage, this.deps.registry.activityOf(c.key), this.deps.clock.now())}${
        row.review ? ` · ${row.review}` : ''
      }`,
      ...(said ? { said: saidQuote(said) } : {}),
      ...(quote ? { quote } : {}),
      ...(row.link ? { link: row.link } : {}),
    };
  }

  /** What this stage makes worth quoting: the question, the reply or the error. */
  private quoteOf(c: Place, row: TaskRow, stage: TopicStage): CardQuote | undefined {
    if (stage === 'answer') {
      const text = this.deps.questionOf?.(c.key) ?? row.line;
      return text ? { label: 'question', text, total: text.length } : undefined;
    }
    if (stage !== 'review' && stage !== 'monitoring' && stage !== 'failed') return undefined;
    const label = stage === 'failed' ? 'failure' : 'reply';
    const kept = stage === 'failed' ? this.deps.registry.failureOf(c.key) : this.deps.registry.replyOf(c.key);
    if (kept) {
      return { label, text: kept.text, total: kept.total, ...(kept.turn !== undefined ? { turn: kept.turn } : {}) };
    }
    // A reply's first line is not a stand-in for the reply. The text is absent either because the
    // turn ended without one (turn-outcomes deletes an empty reply) or because a released
    // scheduled conversation dropped it; "no reply" is true of both and claims less than either.
    if (stage !== 'failed') {
      const text = 'no reply';
      return { label, text, total: text.length };
    }
    return row.line ? { label, text: row.line, total: row.line.length } : undefined;
  }

  /**
   * The card's lines, with the sub-agent text cut to what one card can carry.
   *
   * Headings and links are the frame and are counted, but the frame is bounded: at most
   * CARD_MAX_ENTRIES entries are listed, and any beyond that are one line pointing at
   * `fleetherd tasks`. Within that frame, quote blocks share CARD_TOTAL_CHARS and one may take at
   * most CARD_ITEM_CHARS (CARD_SAID_CHARS for the person's words). Every later quote's notice is
   * reserved before an earlier one takes the rest — the result under the person's words as much as
   * the entries below — so a quote keeps at least its notice. The frame is not itself capped by
   * CARD_TOTAL_CHARS — twenty very long titles or cwds can still fill it — and when it does,
   * blocks are dropped and the card can pass the budget on the headings alone.
   */
  private card(header: string, entries: CardEntry[], extra: number): string[] {
    const lines = [header];
    const tail = extra ? `- ${extra} more sub-agent${extra === 1 ? '' : 's'} — see fleetherd tasks` : '';
    // Overcounts the joined string by one newline; the slack is what keeps it inside the budget.
    const frame = entries.reduce(
      (n, e) => n + e.head.length + 1 + (e.link ? `  link: ${e.link}`.length + 1 : 0),
      header.length + 1 + (tail ? tail.length + 1 : 0)
    );
    let left = CARD_TOTAL_CHARS - frame;
    const needs = entries.flatMap((e) => quotesOf(e).map((q) => quoteNeed(q, e.topic)));
    let next = 0;
    for (const e of entries) {
      lines.push(e.head);
      for (const q of quotesOf(e)) {
        next++;
        const reserved = needs.slice(next).reduce((n, need) => n + need, 0);
        const block = quotedBlock(q, e.topic, Math.max(0, left - reserved));
        if (block) {
          lines.push(block);
          left -= block.length + 1;
        }
      }
      if (e.link) lines.push(`  link: ${e.link}`);
    }
    if (tail) lines.push(tail);
    return lines;
  }

  /** "2 of 3 sub-agents have ended their turn; 1 is still working." — so the agent knows whether to wait. */
  private tally(here: Place): string {
    const stages = this.childrenOf(here).map((c) => this.stageOf(c));
    const busy = stages.filter((s) => s === 'working' || s === 'retrying').length;
    const asking = stages.filter((s) => s === 'answer').length;
    const waiting = stages.filter((s) => s === 'monitoring').length;
    const done = stages.length - busy - asking - waiting;
    return (
      `${done} of ${stages.length} sub-agent${stages.length === 1 ? ' has' : 's have'} ended ${
        stages.length === 1 ? 'its' : 'their'
      } turn or stopped` +
      (busy ? `; ${busy} still working` : '') +
      (waiting ? `; ${waiting} waiting on ${waiting === 1 ? 'its' : 'their'} own background work` : '') +
      (asking ? `; ${asking} waiting on a question for the person` : '') +
      '.'
    );
  }

  /**
   * One card to one conversation: shown folded there, then put in front of its agent as a turn.
   *
   * An external caller's topic has no agent, and the caller is not told anything: it asks, with
   * `tasks list` and `read`. So there the card is only shown — the folded lines the person reads in
   * every parent topic — and no turn is run. Running one would bind the topic's default agent and
   * hand it a card about work it never asked for.
   */
  private tell(here: Place, lines: string[], shown: string[], count = shown.length): void {
    if (this.externalOf(here)) {
      if (shown.length) {
        void here.adapter
          .sendMessage(here.address, shown.join('\n'), { kind: 'report' })
          .catch((e) => console.warn('[delegation] could not show a sub-agent update:', e instanceof Error ? e.message : e));
      }
      console.log(`[delegation] showed ${here.key} ${count} sub-agent update(s); its external caller reads them itself`);
      return;
    }
    const agentId = this.deps.registry.boundAgentOf(here.key);
    if (!agentId || !findAgent(this.deps.config, agentId)) return;
    // A part with parts of its own carries on with its parent's job in the turn this wakes, so that
    // turn's end is its parent's news (childChanged): without it a nested tree never reports its end.
    if (this.parentOf(here.key)) this.owed.add(here.key);
    if (shown.length) {
      void here.adapter
        .sendMessage(here.address, shown.join('\n'), { kind: 'report' })
        .catch((e) => console.warn('[delegation] could not show a sub-agent update:', e instanceof Error ? e.message : e));
    }
    void this.deps.registry
      .runScheduledPrompt({ key: here.key, platform: here.platformId, address: here.address, agentId, prompt: lines.join('\n'), user: UPDATE_SENDER })
      .then((outcome) => {
        if (typeof outcome === 'object') console.warn(`[delegation] sub-agent updates not delivered to ${here.key}: ${outcome.refused}`);
      })
      .catch((e) => console.warn('[delegation] sub-agent updates failed:', e instanceof Error ? e.message : e));
    console.log(`[delegation] told ${here.key} about ${count} sub-agent(s)`);
  }

  // ── The review loop ───────────────────────────────────────────────────────────────────────────

  /**
   * Set up the loop for a work topic that has just opened, and read the commit it starts from.
   *
   * Read after `openTask` has handed the task over, not before: the directory is the topic's only
   * once openTask has set it. No harness here commits within the seconds its session takes to come
   * up (a cbc child needs about 4.5 s, agent-acp.ts), so the read lands before the work's first
   * commit; if it fails, the first review is of the commit the work ends on, without a range.
   */
  private arm(work: ConversationId, workTopic: string, plan: ReviewPlan): void {
    const loop: ReviewLoop = { work, workTopic, plan, sentBack: 0, phase: 'work' };
    this.loops.set(work, loop);
    this.persistLoops();
    void this.deps
      .headOf?.(work)
      .then((head) => {
        if (head && loop.reviewed === undefined) {
          loop.reviewed = head.sha;
          this.persistLoops();
        }
      })
      .catch(() => undefined);
  }

  private persistLoops(): void {
    this.reviewLoopsStore?.save(this.loops.values());
  }

  private restoreLoops(): void {
    const loaded = this.reviewLoopsStore?.load() ?? [];
    let dropped = 0;
    for (const loop of loaded) {
      if (!this.loopTopicsExist(loop)) {
        dropped++;
        console.log(`[delegation] dropped stale review loop for ${loop.workTopic}: topic no longer exists`);
        continue;
      }
      this.loops.set(loop.work, loop);
      if (loop.review) this.reviewerOf.set(loop.review.key, loop.work);
      if (!loop.outcome) {
        // Keep the active loop's topics owed across restart so a continued/next turn still advances it.
        this.owed.add(loop.work);
        if (loop.review) this.owed.add(loop.review.key);
      }
    }
    if (dropped > 0) this.persistLoops();
  }

  private loopTopicsExist(loop: ReviewLoop): boolean {
    if (!this.place(loop.work) || !this.parentOf(loop.work)) return false;
    if (loop.review && (!this.place(loop.review.key) || !this.parentOf(loop.review.key))) return false;
    return true;
  }

  /** The loop a topic is part of — as the work or as its reviewer. */
  private loopOf(id: ConversationId): ReviewLoop | undefined {
    return this.loops.get(id) ?? this.loops.get(this.reviewerOf.get(id) ?? '');
  }

  /**
   * The loop this end of a turn belongs to, when it is one the loop is waiting for: a turn of the
   * work or of its reviewer that ended normally, at the step it expects. Anything else — a question,
   * a failure, the work ending while its review runs (the asking agent sent it something) — is news
   * for the asking agent as it always was, and the loop stays where it is.
   */
  private takenByLoop(id: ConversationId): ReviewLoop | undefined {
    const loop = this.loopOf(id);
    if (!loop || loop.outcome) return undefined;
    const at = this.place(id);
    const stage = at ? this.stageOf(at) : undefined;
    // A verdict belongs to the turn that gave it; one that failed takes it along.
    if (stage === 'failed' && id !== loop.work && loop.verdict !== undefined) {
      loop.verdict = undefined;
      this.persistLoops();
    }
    if (stage !== 'review') return undefined;
    if (id === loop.work ? loop.phase === 'review' : loop.phase !== 'review') return undefined;
    return loop;
  }

  /** Act on an end the loop was waiting for; a failure to act stops it and tells the asking agent. */
  private async advance(loop: ReviewLoop, id: ConversationId, parent: Place): Promise<void> {
    try {
      if (id !== loop.work) await this.reviewEnded(loop, parent);
      else if (loop.phase === 'finish') this.finish(loop, parent, true, 'passed, with the small fixes it asked for made');
      else await this.workEnded(loop, parent);
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      console.warn(`[delegation] ${loop.work}: the review loop stopped: ${why}`);
      this.finish(loop, parent, false, `stopped: ${why}`);
    }
  }

  /**
   * The work's turn ended normally. New commits since the last review go to the reviewer — opened
   * now if this is the first — under a heading naming the range. No new commit, no commit that can
   * be read, or no reply to send: the asking agent is told why, and the loop waits for the next end,
   * so a `task-send` that gets the work to commit picks it up again.
   */
  private async workEnded(loop: ReviewLoop, parent: Place): Promise<void> {
    const work = this.place(loop.work);
    if (!work) throw new Error('the work\'s topic is gone');
    const head = await this.deps.headOf?.(loop.work);
    if (loop.outcome) return this.report(parent, [loop.work]);
    if (!head) return this.hold(loop, parent, 'no review started — no git commit could be read in its directory');
    if (head.sha === loop.reviewed) return this.hold(loop, parent, `no review started — no new commit since ${short(head.sha)}`);
    const range = loop.reviewed ? `${short(loop.reviewed)}..${short(head.sha)}` : short(head.sha);
    const forward = this.forwardable(work, loop.workTopic, `commits ${range}${head.branch ? ` on ${head.branch}` : ''}`, true);
    if ('problem' in forward) return this.hold(loop, parent, `no review started — ${forward.problem}`);
    loop.pending = head.sha;
    loop.phase = 'review';
    this.persistLoops();
    const header = this.loopHeaderOf(parent);
    const round = loop.sentBack + 1;
    const worked = subjectOf(this.titleOf(work.key, work));
    if (!loop.review) {
      // Where the work is now, as its next session would start: the reviewer reads the same tree.
      const cwd = this.deps.registry.workdirOf(loop.work);
      const opened = await this.deps.registry.openTask({
        platform: parent.platformId,
        parent: parent.address,
        agentId: loop.plan.agent,
        text: loop.plan.text,
        header,
        forward,
        title: `Review: ${worked}`,
        ...(cwd ? { cwd } : {}),
      });
      loop.review = { key: opened.key, address: opened.address, topic: topicOf(parent.platformId, opened.address) };
      this.reviewerOf.set(opened.key, loop.work);
      this.persistLoops();
    } else {
      await this.deps.registry.handTo(loop.review.key, parent.platformId, loop.review.address, '', header, { forward });
    }
    this.owed.add(loop.review.key);
    this.showLoop(parent, `🔁 "${worked}" committed ${range} — review round ${round} by ${loop.plan.agent} started`);
  }

  /**
   * The reviewer's turn ended normally: act on its verdict. `pass` ends the loop; `nits` sends its
   * reply to the work, whose next end ends the loop; `changes` sends it back while rounds are left.
   * No verdict, or the rounds used up, ends the loop with the asking agent told. A reply that cannot
   * be forwarded holds the loop instead, so a continue in the reviewer's topic picks it up again.
   */
  private async reviewEnded(loop: ReviewLoop, parent: Place): Promise<void> {
    const review = loop.review ? this.place(loop.review.key) : undefined;
    if (!review || !loop.review) throw new Error('the reviewer\'s topic is gone');
    const verdict = loop.verdict;
    // The reply first: a turn cut off before it said anything (an upstream stream that broke — the
    // cbc "no reply" ends of 2026-11-14..20) is held for a continue, not judged as a missing verdict.
    const reply = this.forwardable(review, loop.review.topic, verdict ? `verdict: ${verdict}` : undefined, true);
    if ('problem' in reply) return this.hold(loop, parent, `its verdict was not acted on — ${reply.problem}`, loop.review.key);
    if (!verdict) return this.finish(loop, parent, false, 'stopped: the review ended without `fleetherd task-verdict`');
    loop.verdict = undefined;
    const round = loop.sentBack + 1;
    if (loop.pending) loop.reviewed = loop.pending;
    this.persistLoops();
    if (verdict === 'pass') return this.finish(loop, parent, true, round === 1 ? 'passed' : `passed in round ${round}`);
    if (verdict === 'changes' && loop.sentBack >= loop.plan.rounds) {
      return this.finish(loop, parent, false, `stopped: the review still asks for changes after ${loop.plan.rounds} round${loop.plan.rounds === 1 ? '' : 's'} sent back`);
    }
    const work = this.place(loop.work);
    if (!work) throw new Error('the work\'s topic is gone');
    if (verdict === 'changes') loop.sentBack++;
    loop.phase = verdict === 'nits' ? 'finish' : 'work';
    this.persistLoops();
    await this.deps.registry.handTo(loop.work, work.platformId, work.address, '', this.loopHeaderOf(parent), { forward: reply });
    this.owed.add(loop.work);
    const names = `"${subjectOf(this.titleOf(review.key, review))}"`;
    const worked = `"${subjectOf(this.titleOf(work.key, work))}"`;
    this.showLoop(
      parent,
      verdict === 'nits'
        ? `🔁 ${names} passed it with small fixes — sent to ${worked} to make, with no further review`
        : `🔁 ${names} asked for changes — sent back to ${worked} (${loop.sentBack} of ${loop.plan.rounds})`
    );
  }

  /** The loop is over: say how, and tell the asking agent about the work and its review together. */
  private finish(loop: ReviewLoop, parent: Place, passed: boolean, line: string): void {
    loop.outcome = { passed, line };
    this.persistLoops();
    console.log(`[delegation] ${loop.work}: the review loop ended — ${line}`);
    this.report(parent, loop.review ? [loop.work, loop.review.key] : [loop.work]);
  }

  /** The loop cannot move on by itself this time: the asking agent is told why, and it stays armed. */
  private hold(loop: ReviewLoop, parent: Place, note: string, about: ConversationId = loop.work): void {
    loop.note = note;
    this.persistLoops();
    this.report(parent, [about]);
  }

  /** The asking agent is told about these topics, as it is about any end of a turn. */
  private report(parent: Place, ids: ConversationId[]): void {
    this.queueUpdates(this.cardKey(parent), ids, { platform: parent.platformId, address: parent.address }, true);
  }

  /**
   * Stop a topic's loop, when it is part of one still running. Says nothing by itself: the turn that
   * is running or comes next is reported the ordinary way, and its card names the reason.
   */
  private disarm(id: ConversationId, why: string): void {
    const loop = this.loopOf(id);
    if (!loop || loop.outcome) return;
    loop.outcome = { passed: false, line: `stopped: ${why}` };
    this.persistLoops();
    console.log(`[delegation] ${loop.work}: the review loop stopped — ${why}`);
  }

  /**
   * `task-verdict`, from a reviewer's own topic: recorded for the turn now running, and acted on
   * when it ends — so the verdict and the reply it is about leave together.
   */
  private verdict(here: Place, verdict: TaskVerdict): TaskActionResult {
    const loop = this.loopOf(here.key);
    if (!loop || loop.work === here.key) {
      throw new Error('task-verdict is for a reviewer the gateway started (task-new --review-by), and this topic is not one');
    }
    if (loop.outcome) {
      throw new Error(`the review this topic was part of has ended (${loop.outcome.line}); say your verdict in your reply instead`);
    }
    if (loop.phase !== 'review') {
      throw new Error('no review of yours is waiting on a verdict: the work has not come back to you since your last one');
    }
    loop.verdict = verdict;
    this.persistLoops();
    const topic = topicOf(here.platformId, here.address);
    const last = loop.sentBack >= loop.plan.rounds;
    const result =
      verdict === 'pass'
        ? 'Recorded: pass. When this turn ends, the agent that set up the review is told the work passed, with your reply.'
        : verdict === 'nits'
          ? 'Recorded: nits. When this turn ends, your reply goes to the author to fix, with no further review — put every fix it needs in it.'
          : last
            ? `Recorded: changes. The work has been sent back ${loop.plan.rounds} time${loop.plan.rounds === 1 ? '' : 's'} already, so when this turn ends the agent that set up the review is told instead.`
            : 'Recorded: changes. When this turn ends, your reply goes to the author, and the commits it makes next come back to you — put every fix it needs in it.';
    return { topic, result };
  }

  /** A topic's part in a review loop, for `tasks` and the card; empty when it has none. */
  private reviewLine(id: ConversationId): string {
    const loop = this.loopOf(id);
    if (!loop) return '';
    const state = loop.outcome?.line ?? this.loopState(loop);
    const note = loop.note ? ` (${loop.note})` : '';
    return id === loop.work
      ? `review by ${loop.plan.agent}${loop.review ? ` in ${loop.review.topic}` : ''}: ${state}${note}`
      : `reviews ${loop.workTopic}: ${state}${note}`;
  }

  /** Where a running loop is waiting. */
  private loopState(loop: ReviewLoop): string {
    switch (loop.phase) {
      case 'review':
        return `round ${loop.sentBack + 1} under review`;
      case 'finish':
        return 'passed with small fixes, being made; no further review';
      case 'work':
        return loop.sentBack
          ? `sent back ${loop.sentBack} of ${loop.plan.rounds}; the fix is reviewed once it is committed`
          : 'reviewed once a turn ends with new commits';
      default: {
        const _exhaustive: never = loop.phase;
        return String(_exhaustive);
      }
    }
  }

  /**
   * What the loop's messages show above what they carry in the topic: that the gateway sent them,
   * for the review set up in the asking conversation. Shown to the person only — the agent gets the
   * forwarded reply under its heading (handTo).
   */
  private loopHeaderOf(parent: Place): string {
    return `**↳ Automatic review, set up in [${subjectOf(this.titleOf(parent.key, parent))}](?t=${parent.address.thread ?? ''})**`;
  }

  /**
   * A step of the loop, shown in the asking conversation's topic for the person, as a report: no
   * turn runs for it — the asking agent hears of the loop only when it needs to.
   */
  private showLoop(parent: Place, line: string): void {
    void parent.adapter
      .sendMessage(parent.address, line, { kind: 'report' })
      .catch((e) => console.warn('[delegation] could not show a review step:', e instanceof Error ? e.message : e));
  }

  // ── Managed worktrees ─────────────────────────────────────────────────────────────────────────

  private getWorktree(id: ConversationId): ManagedWorktree | undefined {
    return this.worktreesStore ? this.worktreesStore.get(id) : this.worktreesMem.get(id);
  }

  private allWorktrees(): ManagedWorktree[] {
    return this.worktreesStore ? this.worktreesStore.all() : [...this.worktreesMem.values()];
  }

  private saveWorktree(wt: ManagedWorktree): void {
    if (this.worktreesStore) this.worktreesStore.set(wt);
    else this.worktreesMem.set(wt.topicKey, { ...wt });
  }

  private touchWorktreeEnded(id: ConversationId, at: number): void {
    if (this.worktreesStore) this.worktreesStore.touchEnded(id, at);
    else {
      const wt = this.worktreesMem.get(id);
      if (wt) wt.lastEndedAt = at;
    }
  }

  private deleteWorktree(id: ConversationId): void {
    this.worktreeKept.delete(id);
    if (this.worktreesStore) this.worktreesStore.remove(id);
    else this.worktreesMem.delete(id);
  }

  private recordWorktreeTurnEnd(id: ConversationId): void {
    if (!this.getWorktree(id)) return;
    if (this.deps.registry.isBusy(id) || this.deps.registry.isAsking(id)) return;
    const endedAt = this.deps.registry.activityOf(id)?.outcome?.at;
    if (endedAt !== undefined) this.touchWorktreeEnded(id, endedAt);
  }

  private worktreeLine(id: ConversationId): string {
    const wt = this.getWorktree(id);
    if (!wt) return '';
    const kept = this.worktreeKept.get(id);
    return `${shortenHome(wt.path)} (${wt.branch}${kept ? `; kept: ${kept}` : ''})`;
  }

  /** Record why a worktree stays, and log it once: the sweep comes round every 15 minutes. */
  private noteWorktreeKept(wt: ManagedWorktree, reason: string): void {
    if (waitsForIdle(reason)) {
      this.worktreeKept.delete(wt.topicKey);
      return;
    }
    if (this.worktreeKept.get(wt.topicKey) === reason) return;
    this.worktreeKept.set(wt.topicKey, reason);
    console.log(`[delegation] kept worktree ${wt.path} (topic ${wt.topic}): ${reason}`);
  }

  private backgroundIn(key: ConversationId): boolean {
    const lane = this.deps.registry.laneFor(key);
    if (!lane) return false;
    return this.deps.waitingOnBackground?.({ key, platform: lane.platformId, address: lane.address }) === true;
  }

  /** Check every gateway-created worktree and remove those `checkWorktreeCleanup` finds nothing to lose in. */
  async sweepWorktrees(): Promise<{ removed: string[]; kept: Array<{ path: string; reason: string }>; pruned: string[] }> {
    const out: { removed: string[]; kept: Array<{ path: string; reason: string }>; pruned: string[] } = {
      removed: [],
      kept: [],
      pruned: [],
    };
    if (this.sweepingWorktrees) return out;
    this.sweepingWorktrees = true;
    try {
      const now = this.deps.clock.now();
      for (const wt of this.allWorktrees()) {
        await this.sweepOneWorktree(wt, now, out);
      }
    } finally {
      this.sweepingWorktrees = false;
    }
    return out;
  }

  private async sweepOneWorktree(
    wt: ManagedWorktree,
    now: number,
    out: { removed: string[]; kept: Array<{ path: string; reason: string }>; pruned: string[] }
  ): Promise<void> {
    const liveEnded = this.deps.registry.activityOf(wt.topicKey)?.outcome?.at;
    if (liveEnded !== undefined && liveEnded !== wt.lastEndedAt) {
      this.touchWorktreeEnded(wt.topicKey, liveEnded);
    }
    const def = findAgent(this.deps.config, wt.agent);
    if (wt.host && (!def || def.host !== wt.host)) {
      const reason = `host ${wt.host} not configured`;
      out.kept.push({ path: wt.path, reason });
      this.noteWorktreeKept(wt, reason);
      return;
    }
    const targetDef: AgentDef = def ?? ({ id: wt.agent, harness: 'claude' } as AgentDef);
    const ws = (this.deps.workspaceFor ?? workspaceFor)(targetDef, wt.repoRoot);
    const decision = await checkWorktreeCleanup(ws, wt, {
      busy: this.deps.registry.isBusy(wt.topicKey),
      asking: this.deps.registry.isAsking(wt.topicKey),
      background: this.backgroundIn(wt.topicKey),
      lastEndedAt: liveEnded ?? wt.lastEndedAt,
      now,
    });
    if (decision.action === 'prune-missing') {
      this.deleteWorktree(wt.topicKey);
      out.pruned.push(wt.path);
      console.log(`[delegation] pruned missing worktree record ${wt.path} (topic ${wt.topic})`);
      return;
    }
    if (decision.action === 'keep') {
      out.kept.push({ path: wt.path, reason: decision.reason });
      this.noteWorktreeKept(wt, decision.reason);
      return;
    }
    const res = await removeWorktree(ws, wt);
    if (res.removed) {
      this.deleteWorktree(wt.topicKey);
      out.removed.push(wt.path);
      const branchNote = res.branchDeleted ? ' deleted' : ` kept: ${res.error ?? 'not deleted'}`;
      console.log(`[delegation] removed worktree ${wt.path} (branch ${wt.branch}${branchNote}, merged into ${wt.baseBranch}, topic ${wt.topic})`);
    } else {
      const reason = res.error ?? 'git worktree remove failed';
      out.kept.push({ path: wt.path, reason });
      this.worktreeKept.set(wt.topicKey, reason);
      console.warn(`[delegation] could not remove worktree ${wt.path}: ${res.error ?? 'unknown error'}`);
    }
  }

  // ── Lookups ───────────────────────────────────────────────────────────────────────────────────

  /**
   * Where a conversation is. `at` is the address the caller gave when it is one outside the
   * gateway; otherwise the registry's lane for the id. Nothing here asks whether the address is a
   * coordination topic: an ordinary thread's commands must never be judged by that record.
   */
  private place(key: ConversationId, at?: TopicAt): Place | undefined {
    const lane = at !== undefined ? { platformId: at.platform, address: at.address } : this.deps.registry.laneFor(key);
    const adapter = lane ? this.deps.platforms.get(lane.platformId) : undefined;
    return lane && adapter ? { key, platformId: lane.platformId, address: lane.address, adapter } : undefined;
  }

  /**
   * The key the per-topic bookkeeping uses (`gathering`, `started`, `updates`, `held`). An
   * external caller's topic is keyed by its own id, because under per_channel its conversation id
   * is shared with the whole channel — two callers would otherwise merge their cards. An ordinary
   * conversation keeps its id.
   */
  private cardKey(here: Place): ConversationId {
    return this.externalOf(here) ? formatTarget(here.platformId, here.address) : here.key;
  }

  /**
   * A conversation's name: the store's own record first, `channels` after it.
   *
   * The store is the only source that knows a name written a moment ago. `channels` lists the newest
   * 200 topics and sorts a topic with no `lastAt` last (core/channel-list.ts), so a topic whose first
   * turn has not run — a sub-agent opened seconds ago — falls out of it and the caller was left with
   * `web#main#5e94945d` where the title belonged. `channels` stays for the records older than the
   * title field, and for a channel root, which belongs to no single conversation.
   */
  private titleOf(id: ConversationId, place: { platformId: string; address: ConversationAddress }): string {
    const named = this.deps.registry.conversationTitle(id);
    if (named) return named;
    // A coordination topic runs no turn, so nothing names it in the store: its record does.
    const external = this.externalOf(place)?.title;
    if (external) return external;
    const want = `${place.platformId}:${place.address.channel}${place.address.thread ? `/${place.address.thread}` : ''}`;
    const ch = this.deps.registry.listChannels({ platform: place.platformId, limit: 200 }).channels.find((c) => c.id === want);
    return ch?.title || id;
  }
}

/** The context column, in the form the footer and `/context` already use; empty when unreported. */
function contextOf(status: AgentStatus | undefined): string {
  if (!status?.context) return '';
  return formatRuntimeFooter({ contextTokens: status.context.used, contextLength: status.context.size }, ['context']);
}

/** When it last did anything: the last turn's outcome, else the tool it is running now. */
function lastAtOf(activity: TopicActivity | undefined, live: LiveTurn | undefined): string {
  const at = activity?.outcome?.at ?? live?.current?.at;
  return at === undefined ? '' : new Date(at).toISOString();
}

/**
 * What `task-new` answers when confirmation is off: the sub-task is already running, so the answer
 * says where — never that it waits. A failure is the honest exception, and it is returned to the
 * agent here rather than through an update, because the agent is still in the turn that asked.
 */
function startedResult(opened: OpenedTask[], failed: string[]): string {
  const parts: string[] = [];
  const first = opened[0];
  if (first) {
    parts.push(`Started in topic ${first.topic} ("${first.title}") — it is running now.`);
    parts.push('The person sees a card listing what started; you are told here as it finishes, fails or asks something.');
  }
  if (failed.length) parts.push(`Could not start: ${failed.map((f) => f.replace(/^- \d+\. /, '')).join('; ')}`);
  return parts.join(' ');
}

/**
 * What to say after `task-send`, from what actually happened rather than from "it looked busy".
 *
 * `queued` used to be reported as `joined`, which told the agent its correction had been seen while
 * the sub-agent was still running the commands it was told to stop (reported 2026-11-03).
 */
function sendResult(how: 'started' | 'joined' | 'queued', stopped: boolean): string {
  if (stopped) {
    return how === 'queued'
      ? 'Stopped the turn it was running. This is next in line: it runs as soon as the stopped turn unwinds, with its context kept.'
      : 'Stopped the turn it was running and sent this as the next one.';
  }
  switch (how) {
    case 'joined':
      return 'Sent to its agent, which was already working: it takes it into the turn it is running.';
    case 'queued':
      return 'Sent to its agent, which is already working and cannot take input mid-turn: it runs as its next turn, once this one ends. If it is going the wrong way, `task-send --interrupt` stops it first.';
    case 'started':
      return 'Sent to its agent, which is starting on it now.';
    default: {
      const _exhaustive: never = how;
      return String(_exhaustive);
    }
  }
}

/**
 * One message as `task-read` returns it.
 *
 * `tail` is the half that matters for a tool bubble: accumulate mode keeps the turn's newest lines
 * in the bubble, so a head cut shows the oldest of what is still there — the commands it ran ten
 * minutes ago, not the one it is running now. `cap` is raised whenever either flag is used, and what
 * was left out is said in the text rather than silently gone.
 */
function clip(text: string, cap: number, tail: number | undefined): string {
  let out = text;
  let droppedLines = 0;
  if (tail !== undefined) {
    const lines = out.split('\n');
    if (lines.length > tail) {
      droppedLines = lines.length - tail;
      out = lines.slice(-tail).join('\n');
    }
  }
  let droppedChars = 0;
  if (out.length > cap) {
    droppedChars = out.length - (cap - 1);
    out = `${out.slice(0, cap - 1)}…`;
  }
  if (droppedLines) out = `…[${droppedLines} earlier lines]\n${out}`;
  // The default cut keeps its bare ellipsis; a raised cap says how much it still could not fit,
  // because there the caller asked for the whole thing and deserves to know it did not get it.
  if (droppedChars && cap !== READ_CHARS) out = `${out}\n…[${droppedChars} later characters]`;
  return out;
}

/**
 * One quote as the card shows it, cut after `cut` characters of its head.
 *
 * The notice is part of what the card says, not decoration: a parent agent that cannot tell a cut
 * review from a short one will act on half a conclusion, which is the bug the whole quote is for.
 * No harness mechanism carries "this is truncated" beside a message — the note is the gateway's
 * only way to say it — so it is the one line added to the prompt, and only when something was cut.
 */
function renderQuote(q: CardQuote, topic: string, cut: number): string {
  // Empty only for the person's words when they sent files and no text: the heading names the files.
  const body = quoteBody(q, topic, cut);
  return `  ${q.heading ?? q.label}${body ? `: ${body}` : ''}`.replace(/\n/g, '\n  ');
}

/** The quoted text itself, cut after `cut` characters, with its notice when anything was left out. */
function quoteBody(q: CardQuote, topic: string, cut: number): string {
  return q.total <= q.text.length && cut >= q.total ? q.text : `${q.text.slice(0, cut)}${cutNote(q, topic, cut)}`;
}

/** The most of one quote's body a card carries. */
function capOf(q: CardQuote): number {
  return q.label === 'person' ? CARD_SAID_CHARS : CARD_ITEM_CHARS;
}

/** The quotes an entry carries, in the order the card shows them: the person's words, then the result. */
function quotesOf(e: CardEntry): CardQuote[] {
  return [e.said, e.quote].filter((q): q is CardQuote => q !== undefined);
}

/**
 * The person's words as the card quotes them. The heading says whose they are and that they went to
 * the sub-agent directly — not through the parent, which otherwise reads a reply to something it never
 * asked. Attachments go in the heading, by name, so a cut of the text cannot take them with it; their
 * contents stay in the topic, as the library keeps them.
 */
function saidQuote(s: Said): CardQuote {
  const more = s.moreAttachments ? ` and ${s.moreAttachments} more` : '';
  const attached = s.attachments.length ? `, attaching ${s.attachments.join(', ')}${more}` : '';
  const turn = s.turns.length === 1 && !s.unnumbered ? s.turns[0] : undefined;
  return {
    label: 'person',
    heading: `the person wrote to it directly${attached}`,
    text: s.text,
    total: s.total,
    ...(turn !== undefined ? { turn } : {}),
  };
}

/**
 * What a cut leaves out, and where the rest is.
 *
 * A reply and a failure name the turn they were quoted from, by number. "The last turn" is a
 * different turn by the time the parent reads it whenever the topic runs again — a background
 * burst is the usual case — and `--reply` would then answer with the burst instead of the reply the
 * card quoted. A turn number is the same turn however much ran after it.
 *
 * A question names no turn and no command: it is the ask waiting on the person, which the gateway
 * sends itself, so it is not a row the library keeps and `task-read` cannot show it. The topic is
 * where it waits.
 *
 * The person's words are the user rows of the turn they went into; words spread over several turns
 * are every user row there, which the newest-first `--full` read keeps.
 */
function cutNote(q: CardQuote, topic: string, cut: number): string {
  return `\n…[${q.total} chars total, cut at ${cut}; ${whereTheRestIs(q, topic)}]`;
}

function whereTheRestIs(q: CardQuote, topic: string): string {
  switch (q.label) {
    case 'question':
      return 'the question is waiting in this topic for the person to answer it';
    case 'person':
      return q.turn !== undefined
        ? `all of it is in this topic's turn ${q.turn} — task-read ${topic} --turn ${q.turn} --role user --full`
        : `all of it is in this topic — task-read ${topic} --role user --full`;
    case 'reply':
      return q.turn !== undefined
        ? `the rest is in this topic's turn ${q.turn} — task-read ${topic} --turn ${q.turn} --full`
        : `the whole reply is in this topic — task-read ${topic} --reply`;
    case 'failure':
      return q.turn !== undefined
        ? `the whole error is in this topic's turn ${q.turn} — task-read ${topic} --turn ${q.turn}`
        : `the whole error is in this topic's record — task-read ${topic} --turn last`;
    default: {
      const _exhaustive: never = q.label;
      return String(_exhaustive);
    }
  }
}

/**
 * The library options `task-read`'s flags name.
 *
 * The default 10 is "the newest 10 messages", so it applies only to an unfiltered read: a
 * `--turn`/`--turns` read is about those turns, and a `--role`/`--grep` read is a search over the
 * whole log — cutting either at ten rows would answer a question nobody asked. `--since` resumes
 * forward from a cursor and carries no default limit; an explicit `--limit` makes it a page.
 */
function taskReadOptions(
  a: Extract<TaskAction, { kind: 'task-read' }>,
  current?: (key: string) => { agent: string; generation: number } | undefined
): HistoryReadOptions {
  const filtered =
    a.role !== undefined || a.turn !== undefined || a.turns !== undefined || a.grep !== undefined;
  const limit = a.limit ?? (filtered ? undefined : 10);
  return {
    ...(a.since !== undefined ? { since: a.since, ...(a.limit !== undefined ? { limit: a.limit } : {}) } : limit !== undefined ? { limit } : {}),
    ...(a.role !== undefined ? { role: a.role } : {}),
    ...(a.turn !== undefined ? { turn: a.turn } : {}),
    ...(a.turns !== undefined ? { turns: a.turns } : {}),
    ...(a.grep !== undefined ? { grep: a.grep } : {}),
    ...(current ? { current } : {}),
  };
}

/**
 * The text cuts one `task-read` answer uses: per message, and in all.
 *
 * A card points at one turn's reply with `--turn <n> --full` and promises the rest of that
 * message, so a single-turn `--full` read is bounded by the library's own answer budget instead of
 * the 20k/80k that keeps a `--full` log readable — a 30k reply would otherwise be cut twice, once
 * by each. `--turns` is not this case: it is a log read, and keeps the smaller bound.
 */
function readCuts(a: Extract<TaskAction, { kind: 'task-read' }>): { cap: number; total: number } {
  if (a.turn !== undefined && a.full === true) return { cap: READ_CHAR_BUDGET, total: READ_CHAR_BUDGET };
  return a.full || a.tail !== undefined
    ? { cap: READ_FULL_CHARS, total: READ_TOTAL_CHARS }
    : { cap: READ_CHARS, total: READ_TOTAL_CHARS };
}

/** A turn's record as `task-read` returns it: the failure detail only when there is one. */
function turnRecordOf(record: HistoryTurnRow): NonNullable<TaskReadResult['turn']> {
  return {
    turn: record.turn,
    at: record.at,
    outcome: record.outcome,
    agent: record.agent,
    ...(record.detail ? { detail: record.detail } : {}),
  };
}

/** A stage a card has something to say about; the others are skipped there (sendUpdates). */
function isNews(stage: TopicStage | undefined): boolean {
  return stage !== undefined && stage !== 'working' && stage !== 'idle' && stage !== 'retrying';
}

/** The library's roles, narrowed for the result (writes are typed; nothing else is stored). */
function roleOf(role: string): 'user' | 'agent' | 'tool' | 'error' {
  return role === 'user' || role === 'tool' || role === 'error' ? role : 'agent';
}

/** The least a quote needs to say anything at all: its cut notice (or its whole text, if short). */
function quoteNeed(q: CardQuote, topic: string): number {
  const full = renderQuote(q, topic, Math.min(q.text.length, q.total));
  const noteOnly = renderQuote(q, topic, 0);
  // +1 for the newline the joined card puts after it.
  return Math.min(full.length, noteOnly.length) + 1;
}

/**
 * One quote block no longer than `budget` and no longer than its cap (capOf), cutting the text as
 * far as both allow.
 *
 * Empty when even the notice does not fit: CARD_TOTAL_CHARS is a hard cap. The reservation in
 * `card` means that only happens when the frame itself has filled the card.
 */
function quotedBlock(q: CardQuote, topic: string, budget: number): string {
  if (budget <= 0) return '';
  const cap = capOf(q);
  const fits = (cut: number): boolean =>
    renderQuote(q, topic, cut).length <= budget && quoteBody(q, topic, cut).length <= cap;
  let lo = 0;
  let hi = Math.min(q.text.length, cap);
  let best = fits(0) ? renderQuote(q, topic, 0) : '';
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (fits(mid)) {
      best = renderQuote(q, topic, mid);
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

/** `task-status` keeps its old one-value preview; the card and `task-read` carry the whole reply. */
function previewOf(text: string): string {
  return text.length > STATUS_REPLY_CHARS ? `${text.slice(0, STATUS_REPLY_CHARS - 1)}…` : text;
}

/** A multi-line text on one row: a sidebar line, not a summary (see core/topic-stage.ts LINE_MAX). */
function oneLine(text: string, max = LINE_MAX): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/**
 * What `--reply` says when the last turn asked for has no reply in it — refused, or over without a
 * word: `--turn done` skips both, so without this the parent reads an older answer, or none, as the
 * topic's last word.
 */
function askedSince(asked: HistoryTurnRow | undefined, replied?: HistoryTurnRow): string | undefined {
  if (!asked || (replied && replied.turn >= asked.turn)) return undefined;
  if (asked.outcome === 'refused') {
    return `turn ${asked.turn} was refused by the model — not a failure of the work; hand it out again (task-send, or task-new to another agent).`;
  }
  if (replied && asked.outcome === 'done') return `turn ${asked.turn} ended normally without a reply; this one is from before it`;
  return undefined;
}

/** A turn that ended normally on the model declining (TurnOutcome.refused): `review` to the stage, `refused` to the parent. */
function refusedEnd(stage: TopicStage, activity: TopicActivity | undefined): boolean {
  return stage === 'review' && activity?.outcome?.refused === true;
}

/**
 * A stage in a sentence, naming a refusal for what it is. On a card `monitoring` is an end held
 * BACKGROUND_HOLD_MS, so it says how long ago the turn ended and that its work still runs.
 */
function describeEnd(stage: TopicStage, activity: TopicActivity | undefined, now: number, locale: Locale = 'en'): string {
  if (refusedEnd(stage, activity)) return tWorkflows(locale, 'delegation.stage.refused');
  const at = activity?.outcome?.at;
  if (stage === 'monitoring' && at !== undefined) {
    return tWorkflows(locale, 'delegation.stage.stillRunning', { minutes: Math.max(0, Math.round((now - at) / 60_000)) });
  }
  return describeStage(stage, locale);
}

/** A stage in a sentence. */
function describeStage(stage: TopicStage, locale: Locale = 'en'): string {
  switch (stage) {
    case 'answer':
      return tWorkflows(locale, 'delegation.stage.answer');
    case 'decide':
      return tWorkflows(locale, 'delegation.stage.decide');
    case 'failed':
      return tWorkflows(locale, 'delegation.stage.failed');
    case 'review':
      // Its turn ended normally — that is all the gateway knows. "finished" claimed the job was
      // done, and a reply that says it is waiting for a background command is exactly the case
      // where the parent read that as done and stopped waiting (2026-11-07, three times).
      return tWorkflows(locale, 'delegation.stage.review');
    case 'retrying':
      return tWorkflows(locale, 'delegation.stage.retrying');
    case 'working':
      return tWorkflows(locale, 'delegation.stage.working');
    case 'monitoring':
      return tWorkflows(locale, 'delegation.stage.monitoring');
    case 'idle':
      return tWorkflows(locale, 'delegation.stage.idle');
    default: {
      const _exhaustive: never = stage;
      return String(_exhaustive);
    }
  }
}

/**
 * The first line and one row per started sub-agent — the shape both cards use, so the answer to
 * Start and the record card cannot drift apart.
 *
 * Who got the work leads: the name is what a person scans a card for, and the old row put the topic
 * first, leaving the agent in the middle of a line of ids. The first line names every started agent
 * once (several parts can go to one agent, so the list is deduplicated while the count is not); each
 * row of a batch names its own again, because a row has to be readable on its own. A lone part is
 * already named by the first line, so its row leaves the name out — repeating it there is the same
 * word twice in two lines.
 */
function startedSection(asker: string, opened: OpenedTask[], locale: Locale = 'en'): string[] {
  if (!opened.length) return [];
  const names = [...new Set(opened.map((o) => o.agent))].join(', ');
  const many = opened.length !== 1;
  // "started by cc" under a line that already names cc reads as a stutter — in a batch that mixed
  // agents, the asker is still one of the names.
  const by = opened.some((o) => o.agent === asker)
    ? ''
    : tWorkflows(locale, 'delegation.started.by', { asker });
  const target =
    many
      ? tWorkflows(locale, 'delegation.confirm.targetMany', { count: opened.length })
      : tWorkflows(locale, 'delegation.confirm.targetOne');
  const topicDesc =
    many
      ? tWorkflows(locale, 'delegation.started.topicMany')
      : tWorkflows(locale, 'delegation.started.topicOne');
  const head = tWorkflows(locale, 'delegation.started.head', {
    names,
    target,
    by,
    topicDesc,
  });
  return [head, ...opened.map((t) => startedRow(t, many, locale))];
}

/** One started sub-agent's row; `lead` puts its name first, for a card carrying several parts. */
function startedRow(t: OpenedTask, lead: boolean, locale: Locale = 'en'): string {
  const model = t.model ? tWorkflows(locale, 'delegation.started.model', { model: t.model }) : '';
  const options = t.options ? optionsLabel(t.options) : '';
  // A host names its own agents `<id>@<host>` (daemon/pods.ts), so that id already says the machine.
  const machine = t.host && !t.agent.endsWith(`@${t.host}`) ? ` @ ${t.host}` : '';
  const dir = t.worktree
    ? `worktree \`${t.worktree.path}\` (branch \`${t.worktree.branch}\`)`
    : t.cwd
      ? `\`${t.cwd}\``
      : '';
  const name = t.link ? `[${t.title}](${t.link})` : t.title;
  const review = t.review ? tWorkflows(locale, 'delegation.started.reviewedBy', { reviewer: t.review }) : '';
  // The machine hangs off whichever of name/model comes first, so no row ever starts with "@ host".
  const fields = lead
    ? [`**${t.agent}**${model ? '' : machine}`, model ? `${model}${machine}` : '', options, name, dir, review, t.topic]
    : [`${name}${model ? '' : machine}`, model ? `${model}${machine}` : '', options, dir, review, t.topic];
  return `- ${fields.filter(Boolean).join(' · ')}`;
}

/** A sub-task's `--option` settings as both cards show them: `account=alice@example.com`, as typed. */
function optionsLabel(options: Record<string, string>): string {
  return Object.entries(options)
    .map(([id, value]) => `\`${id}=${value}\``)
    .join(' · ');
}

/** `/home/user/workspace/x` → `~/workspace/x`, for a column that is read, not used. */
function shortenHome(p: string): string {
  return p.replace(/^\/(home\/[^/]+|root)(?=\/|$)/, '~');
}

/** The id every task command takes for a topic (`web:main/3a9f0c12`). */
function topicOf(platformId: string, address: ConversationAddress): string {
  return `${platformId}:${address.channel}${address.thread ? `/${address.thread}` : ''}`;
}

/** A commit as the review loop names it: the 12 characters `git diff a..b` takes as well as the whole. */
function short(sha: string): string {
  return sha.slice(0, 12);
}

/** Why a private agent's conversation cannot hand `what` to `to`. */
function privateHandOff(asker: string, to: string, what: string): string {
  return (
    `${asker} is a private agent, so ${what} goes to a private agent too: "${to}" is not, and would read the task ` +
    'and the topic with everything it shares (skills, memory). Name a private agent (docs/agents.md#private-agents)'
  );
}

/** A text quoted on the confirmation card, cut to what the card shows of one. */
function quoteLines(text: string): string[] {
  const shown = text.length > PROPOSAL_TEXT_CHARS ? `${text.slice(0, PROPOSAL_TEXT_CHARS - 1)}…` : text;
  return shown.split('\n').map((l) => `> ${l}`);
}

function buildProposedItem(
  agent: string,
  a: Extract<TaskAction, { kind: 'task-new' }>,
  review: ReviewPlan | undefined,
  worktree: WorktreePlan | undefined
): Item {
  return {
    agent,
    text: a.text,
    ...(a.cwd ? { cwd: a.cwd } : {}),
    ...(a.title ? { title: a.title } : {}),
    ...(a.model ? { model: a.model } : {}),
    ...(a.options ? { options: a.options } : {}),
    ...(review ? { review } : {}),
    ...(worktree ? { worktree } : {}),
  };
}

function buildOpenedTask(
  title: string,
  topic: string,
  address: ConversationAddress,
  item: Item,
  host: string | undefined,
  createdWt: { path: string; branch: string } | undefined
): OpenedTask {
  return {
    title,
    topic,
    ...(address.thread ? { link: `?t=${address.thread}` } : {}),
    agent: item.agent,
    ...(host ? { host } : {}),
    ...(createdWt ? { worktree: { path: createdWt.path, branch: createdWt.branch } } : item.cwd ? { cwd: item.cwd } : {}),
    ...(item.model ? { model: item.model } : {}),
    ...(item.options ? { options: item.options } : {}),
    ...(item.review ? { review: item.review.agent } : {}),
  };
}
