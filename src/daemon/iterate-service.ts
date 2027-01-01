import path from 'node:path';
import type { Config } from '../config/schema.js';
import { formatTarget, type ConversationAddress } from '../core/conversation.js';
import { localeOf, type Locale } from '../core/i18n/index.js';
import { tIterate } from '../core/i18n/iterate.js';
import {
  DESKS,
  handedAt,
  inPlace,
  ITERATE,
  jobOf,
  lineNo,
  lineOf,
  linesOf,
  owedAt,
  owedOf,
  placeOf,
  postOf,
  resolveRole,
  roleAt,
  several,
  shelfOf,
  turnOf,
  waitingItems,
  type Desk,
  type FurtherLine,
  type HandIn,
  type IterateEntry,
  type IterateItem,
  type Iteration,
  type JobRole,
  type Post,
  type ResolvedRole,
  type Role,
  type RoleDefault,
  type TurnKind,
} from '../core/iterate.js';
import { afterOwed } from '../core/iterate-after.js';
import { judged } from '../core/iterate-check.js';
import { CANDIDATES, type Brought } from '../core/iterate-entries.js';
import { holdsOf, landingOf, quotaHold, quotaNear, quotaResetAt, stepsIn, stepsOf, waitFacts, type Facts, type IterateHold, type Step, type Steps } from '../core/iterate-due.js';
import { endsUnnamed, handInBlock, handInBlocks, listRefusal, noCheckText, pageBlock, parseHandIn, refusalOf, sameDeed, tookText, withoutSent } from '../core/iterate-hand-in.js';
import { foundIn, jobsText, jobText, type ListOptions } from '../core/iterate-list-text.js';
import { landHold } from '../core/iterate-merging.js';
import { cardDue, cardText, headerFor, messageFor, sayText, type MessageContext } from '../core/iterate-messages.js';
import { chatBrief, chatMessage, pickContext, pickMessage, pickNudge, shownPage, type PickContext } from '../core/iterate-pick.js';
import { beyondRoom, pickedAll, repeats } from '../core/iterate-picking.js';
import { committed, handedIn, reduce, type IterateEvent, type MergeResult, type Say, type TurnEndFact } from '../core/iterate-reduce.js';
import { dueNow, routinesOf } from '../core/iterate-routine.js';
import { closedUntil, goalOf, nextOf } from '../core/iterate-when.js';
import { titleOf } from '../core/iterate-text.js';
import { typedRole } from '../core/iterate-typed.js';
import type { IterateAskedAction, IterateListResult, IterateShowResult, IterateTextResult, IpcAction } from '../ipc/protocol.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { RemoteHost } from '../remote/host.js';
import type { ConversationId, QuotaPool, TurnUsage, TurnOutcome } from '../types.js';
import type { ConversationRegistry } from './conversation.js';
import { QuotaCoordinator } from './iterate-quota.js';
import type { CallOffReason } from './conversation-context.js';
import { BACKGROUND_HOLD_MS } from './delegation.js';
import { EVIDENCE_KEEP_MS, pruneEvidence, takeEvidence } from './iterate-evidence.js';
import { oneGateway } from './iterate-gateway.js';
import { CalledOff, COMMAND_MS, commandRunner, IterateCopies, scrub, type CopyName, type RunCommand } from './iterate-git.js';
import { IteratePlace } from './iterate-place.js';
import type { Beside, IterateSite, MergingSite } from './iterate-site.js';
import { copyDir, LINES } from './iterate-tree.js';
import { pageResult, recordsResult, savePage, writePageResult } from './iterate-page.js';
import type { IterateStore } from './iterate-store.js';
import { IterateTopics, jobAt, type Seat } from './iterate-topics.js';
import { listResult, showResult } from './iterate-view.js';
import type { Introduction, PersonWords, WordsOf } from './turn-senders.js';
import type { Workspace } from './workspace.js';

/**
 * Runs the iterations (core/iterate.ts): asks `stepsOf` what is due, does it, and feeds the answer
 * back to `reduce`. It keeps nothing of its own that matters: a restart loads the state and asks again.
 *
 * How it works, and why it waits where it does, is in README.md under "Iterations".
 *
 * The messages to the three agents are the gateway's own words (AGENTS.md, "Nothing of the gateway's
 * in the agent's prompt"): all of them are in core/i18n/iterate.ts, go out through `deliver` below,
 * and are shown whole in the topic.
 */

type IterateAction = Exclude<Extract<IpcAction, { kind: `iterate-${string}` }>, IterateAskedAction>;
type DueStep = Exclude<Step, { do: 'wait' }>;
type SendStep = Extract<Step, { do: 'send' }>;
/** Whose turn it is with a step: the job's it is for, or 0 where it is for none under way. */
const laneOf = (step: Step): number => (step.do === 'prepare' || step.do === 'merge' || (step.do === 'send' && step.n !== undefined) ? step.n! : 0);
type EndedEvent = Extract<IterateEvent, { type: 'ended' }>;

/** A turn's hooks fire before it has unwound. */
const SETTLE_MS = 3_000;
/** How long after a message went out an agent that looks idle, with no end reported, is still taken to be starting. */
const STARTING_MS = 30_000;
/** Everything is looked at again without being told to: for a hook that was missed, a machine that came back, a results card that fell due. */
const SWEEP_MS = 60_000;
/** Before a job the person took is tried again after something got in its way. */
const LAND_AGAIN_MS = 15_000;
/** How long the copies may be unreadable at the end of a turn before that counts as trouble: a link takes a moment to be known as down. */
const UNREAD_MS = 5 * 60_000;
/** No round takes this many steps without waiting for somebody: past them something is not getting through. */
const MAX_STEPS = 40;
/** How long a deletion waits for the turns it stopped to unwind. */
const UNWIND_MS = 10_000;
/** So many texts with a command in them are remembered. */
const COMMANDING = 20;

/** The status page of before may be as long as anybody made it: all of it is kept. */
const OLD_PAGE_BYTES = 4 * 1024 * 1024;

/** A machine by the name an iteration keeps for it. */
export interface IterateMachine {
  ws(root: string): Workspace;
  home(): Promise<string>;
  remote?: RemoteHost;
}

export type IterateRegistry = Pick<
  ConversationRegistry,
  | 'activityOf'
  | 'backgroundActive'
  | 'conversationAt'
  | 'handTo'
  | 'hasSession'
  | 'isAsking'
  | 'isBusy'
  | 'killConversation'
  | 'quotaOf'
  | 'releaseScheduled'
  | 'renewTask'
  | 'stopWithPending'
>;

export interface IterateDeps {
  config: Config;
  platforms: ReadonlyMap<string, PlatformAdapter>;
  registry: IterateRegistry;
  clock: { now(): number; schedule(fn: () => void, ms: number): () => void };
  store: IterateStore;
  machine(host: string): IterateMachine | undefined;
  hostUp(host: string): boolean;
  /** The whole of the last reply a conversation gave since then, if it gave one: a block at its end may be the hand-in. */
  replySince(key: ConversationId, since: number): string | undefined;
  /** Work going on there with no turn running: something the agent waits for and is woken by, or only something it left running. */
  backgroundOf(at: { key: ConversationId; platform: string; address: ConversationAddress }): 'awaited' | 'left' | undefined;
  /** It handed out work of its own, and will be told of the end of that. */
  awaitsSubAgents?(key: ConversationId): boolean;
  tz: string;
  /** Tests only. */
  runner?: (it: Iteration) => RunCommand;
}

interface Pump {
  running: boolean;
  again: boolean;
  /** The steps that are being done beside it, each by its lane (`laneOf`), and how many each lane has had without waiting for anybody. */
  doing: Map<number, DueStep['do']>;
  inARow: Map<number, number>;
  timer?: { cancel(): void; at: number };
}

/** What this process saw of a conversation's turn. A restart loses it, and the state alone has to do. */
interface Seen {
  /** When the message went out, or the person began to talk there. */
  since?: number;
  /** A hook reported the end; `stopped` is somebody's /stop. */
  end?: 'ended' | 'stopped';
  /** Handed in by command: a block at the end of the reply only repeats it. */
  handed?: HandIn[];
  /** … and so for the status page. */
  paged?: true;
}

/** What came of the blocks a reply ended with. */
interface Blocks {
  /** Why the hand-in was not taken. */
  refused?: string;
  /** A page was taken, or why it was not saved. */
  paged?: true;
  unsaved?: string;
  /** Of whoever may hand in several things at once: what each that was taken was answered, and why the others were not. */
  took?: string[];
  wrong?: string[];
}

const allTaken = ({ refused, unsaved, wrong }: Blocks): boolean => !refused && !unsaved && !wrong?.length;

/** One of an iteration's desks, with the job for one of a job's two, and the line that is on. */
interface Place {
  desk: Desk;
  n?: number;
  line: 1 | FurtherLine;
}

/** Every desk there is now. */
const placesOf = (it: Iteration): Place[] => [
  { desk: 'main', line: 1 },
  { desk: 'pick', line: 1 },
  ...it.lines.flatMap(({ n }) => (['worker', 'reviewer'] as const).map((desk) => ({ desk, n, line: lineNo(jobOf(it, n)) }))),
];

const ofJob = ({ n }: Pick<Place, 'n'>): { n?: number } => (n === undefined ? {} : { n });

/** Where somebody sits, or sat: a job that is over is on no line. */
function placeAt(it: Iteration, seat: Seat): Place {
  if (seat.role === 'main' || seat.role === 'pick') return { desk: seat.role, line: 1 };
  const n = jobAt(it, seat);
  return { desk: seat.role, n, line: lineNo(jobOf(it, n)) };
}

/** The job on a line, by the line's number. */
const onLine = (it: Iteration, line: 1 | FurtherLine): IterateEntry | undefined => it.lines.flatMap((l) => jobOf(it, l.n) ?? []).find((e) => lineNo(e) === line);

/** Who gets a message, and how. */
interface Lane {
  who: RoleDefault;
  /** In a cleared conversation, which knows only what the message says. */
  fresh: boolean;
}

/** Whose directory each copy is; in `merge` nobody works but the gateway. */
const SITS_IN: Record<CopyName, readonly Desk[]> = { main: ['main', 'pick'], merge: [], work: ['worker'], check: ['reviewer'] };

/** The project's branch holds something from a copy that nobody but the program should have put there: the iteration has been paused. */
class ForeignCommits extends Error {}

export class IterateService {
  readonly topics: IterateTopics;
  private readonly pumps = new Map<string, Pump>();
  private readonly copies = new Map<string, { made: IterateSite; remote: RemoteHost | undefined }>();
  /** What goes on, or is to, in each copy of an iteration (`inCopy`), and with its project: one thing at a time in each. */
  private readonly locks = new Map<string, Promise<unknown>>();
  /** What runs in a copy, and the step it is for: absent for what the loop moving on does not call off, a job being landed above all. */
  private readonly aborts = new Map<string, { id: string; ctl: AbortController; gen?: number }>();
  private readonly listeners = new Set<() => void>();
  private readonly seen = new Map<ConversationId, Seen>();
  /** Since when a conversation has had nothing but background work going. */
  private readonly background = new Map<ConversationId, number>();
  /** Since when what a turn left could not be read. */
  private readonly unread = new Map<ConversationId, number>();
  private readonly landing = new Set<string>();
  /** The accepted job that did not get through, how often, and when it is tried again. */
  private readonly landTries = new Map<string, { n: number; fails: number; at: number }>();
  /** The same of the person's command for once work is in, while it could not be started. */
  private readonly afterTries = new Map<string, { fails: number; at: number }>();
  /** By iteration, what scheduled tasks sent that has a command in it, the last few: an agent may show one it read when the next has taken its place. */
  private readonly commanding = new Map<string, string[]>();
  private readonly removing = new Set<string>();
  /** Iterations whose merge waits for one of another iteration of the same project (`inProject`). */
  private readonly queued = new Set<string>();
  /** Iterations in whose project something went in that the main agent's copy does not have yet. */
  private readonly behind = new Set<string>();
  /** Iterations that may have copies of lines there are no more of. */
  private readonly spare = new Set<string>();
  /** The jobs that wait and are known to go onto a commit of the project's, and which; and the iterations where that is being looked at. */
  private readonly fits = new Map<string, string>();
  private readonly shelfChecks = new Set<string>();
  /** When each iteration's project was last looked at, and where that is being done for the sake of the shelf alone: one that is slow must not have others line up behind it. */
  private readonly synced = new Map<string, number>();
  private readonly watching = new Set<string>();
  /** Iterations whose results were seen to by this process. */
  private readonly lookedAt = new Set<string>();
  /** Iterations whose main topic is just being cleared. */
  private readonly clearing = new Set<string>();
  /** The conversation each desk last had, by iteration: what that knows of its agent's quota is all the next one has to go by. */
  private readonly lastRan = new Map<string, ConversationId>();
  /** Conversations to forget once they are no longer that. */
  private readonly kept = new Set<ConversationId>();
  /** Nothing new begins; what ends is still taken in. */
  private held = false;
  private stopped = false;
  /** Aborted with that, for what goes on in the copies. */
  private readonly stopping = new AbortController();
  private stopSweep?: () => void;
  private readonly quota: QuotaCoordinator;

  constructor(readonly deps: IterateDeps) {
    this.topics = new IterateTopics({ ...deps, dispatch: (id, ev) => this.dispatch(id, ev) });
    this.quota = new QuotaCoordinator({
      list: () => this.deps.store.list(),
      get: (id) => this.deps.store.get(id),
      clock: this.deps.clock,
      offline: (it) => this.offline(it),
      isRunning: (it, desk, n) => this.busy(it, desk, n, lineNo(jobOf(it, n ?? 0))),
      resolveAgent: (it, desk) => {
        const who = this.resolve(it, roleAt(desk));
        return who.ok ? who.value.agent : undefined;
      },
      quotaOf: (it, desk, n) => this.quotaOfAt(it, desk, n),
      dispatch: (id, ev) => this.dispatch(id, ev),
      poke: (id) => this.poke(id),
    });
  }

  // ── what the daemon tells it ──

  /**
   * The clearings a restart got in the way of. Before the platforms are up: the first words sent there would reach the
   * old conversation, and have the clearing down as done.
   */
  clearAsked(): void {
    for (const it of this.deps.store.list()) if (it.chat === 'clear') void this.clearChat(it.id, 'loop');
  }

  start(): void {
    this.quota.adoptRunningProbes();
    for (const it of this.deps.store.list()) {
      // First in line for the copy it runs in.
      if (it.after?.ran !== undefined) void this.afterLeft(it, it.after.ran);
      this.keepOnce(it);
      this.spare.add(it.id);
      this.poke(it.id);
      void this.topics.paint(it.id);
    }
    const sweep = (): void => {
      this.stopSweep = this.deps.clock.schedule(sweep, SWEEP_MS);
      this.quota.reconcileAll();
      for (const it of this.deps.store.list()) {
        this.keepOnce(it);
        // One that is over still lands what the person takes, and answers them.
        if (it.status !== 'ended' || it.talk !== undefined || it.after || shelfOf(it).some((i) => i.shelf === 'accepted')) this.poke(it.id);
        else this.clearAway(it.id);
        this.watchProject(it);
        void this.topics.paint(it.id);
        this.card(it);
      }
    };
    this.stopSweep = this.deps.clock.schedule(sweep, SWEEP_MS);
  }

  /** The gateway is about to restart: nothing new begins. */
  hold(): void {
    this.held = true;
  }

  stop(): void {
    this.held = true;
    this.stopped = true;
    this.stopping.abort();
    this.stopSweep?.();
    this.quota.stop();
    this.topics.stop();
    for (const p of this.pumps.values()) p.timer?.cancel();
    for (const a of this.aborts.values()) a.ctl.abort();
  }

  /** Live output arrived on a conversation: if it is a quota probe, release the pool immediately. */
  output(key: ConversationId): void {
    const seat = this.roleOf(key);
    if (!seat) return;
    this.quota.onProgress(seat.id, seat.role, seat.n);
  }

  /** The person's commands for once work is in that run now: a restart waits for them, since they cannot be done over like a check. */
  commandsRunning(): number {
    return this.deps.store.list().filter((it) => it.after?.ran !== undefined).length;
  }

  /** What a conversation is to an iteration, or was: also when its job is long over. */
  roleOf(key: ConversationId): Seat | undefined {
    return this.topics.of(key);
  }

  /**
   * Why another agent's message may not go into one of its topics; undefined where it may (security invariant 6): to
   * the main agent alone, where the person talks with it, from the first Start until it is over. `from` is where it comes from.
   */
  notHeard(key: ConversationId, from: ConversationId | undefined): string | undefined {
    const at = this.topics.of(key);
    const it = at && this.deps.store.get(at.id);
    if (!at || !it) return 'it is gone';
    if (from !== undefined && this.topics.of(from)?.id === at.id) return 'its own agents hand in with `fleetherd iterate`';
    if (it.status === 'ended') return 'that is over';
    if (it.status === 'draft' || it.mainSince === undefined || !it.topics.main) return 'the person has not started that yet';
    if (at.role !== 'main' || !this.topics.sits(at, key)) return `no other agent may write in this topic of it; its main agent hears you in ${formatTarget(it.platform, it.topics.main)}`;
    return undefined;
  }

  /**
   * The conversation at one of its topics, and since when its agent is on what it is on. What it
   * arranged for itself before that was for work it has been cleared of, and is not its own any more.
   */
  at(platform: string, address: ConversationAddress): { key: ConversationId; since: number } | undefined {
    const key = this.deps.registry.conversationAt(platform, address)?.key;
    const seat = key === undefined ? undefined : this.topics.of(key);
    const it = seat && this.deps.store.get(seat.id);
    if (key === undefined || !it) return undefined;
    if (seat.role === 'main') return { key, since: it.mainSince ?? it.createdAt };
    return { key, since: (this.topics.sits(seat, key) ? (seat.role === 'pick' ? it.round.at : jobOf(it, jobAt(it, seat))?.startedAt) : undefined) ?? Infinity };
  }

  /** Something about a conversation changed: its turn ended, asks a question, or its background work is over. */
  changed(key: ConversationId, how: 'ended' | 'stopped' = 'ended'): void {
    const at = this.topics.of(key);
    if (!at) return;
    const seen = this.seen.get(key);
    if (this.topics.sits(at, key) && seen?.end !== 'stopped') this.seen.set(key, { ...seen, end: how });
    this.poke(at.id, SETTLE_MS);
  }

  /** What a turn in a conversation came to, at its end: on record at once, whoever it was for and whether or not that is over. */
  used(key: ConversationId, used: TurnUsage): void {
    const at = this.topics.of(key);
    if (at) this.dispatch(at.id, { type: 'used', role: at.role, ...(at.n !== undefined ? { n: at.n } : {}), used, tz: this.deps.tz });
  }

  /** What a person wrote in one of its topics, as a turn takes it up. True: it is the iteration's, and nobody else is told. */
  personWrote(key: ConversationId, words: PersonWords): boolean {
    const at = this.topics.of(key);
    if (!at) return false;
    if (at.role === 'main' || at.role === 'pick') this.takesUp(key);
    this.pass(key, at, words);
    this.poke(at.id, SETTLE_MS);
    return true;
  }

  /** A turn that nobody asked for here has words to answer: its end is looked at. */
  private takesUp(key: ConversationId): void {
    const { end: _over, ...seen } = this.seen.get(key) ?? {};
    this.seen.set(key, { ...seen, since: seen.since ?? this.deps.clock.now() });
  }

  /** On record for the main agent, and for the worker's job while it is under way. False: there was nothing in it. */
  private pass(key: ConversationId, at: Seat, words: PersonWords): boolean {
    const text = [words.text.trim(), ...words.attachments.map((a) => `[${a}]`)].filter(Boolean).join('\n');
    if (!text) return false;
    const job = at.role !== 'main' && at.role !== 'pick';
    const over = job && !this.topics.sits(at, key) ? { over: at.n !== undefined ? { n: at.n } : {} } : {};
    this.dispatch(at.id, { type: 'said', role: at.role, ...(job && at.n !== undefined ? { n: at.n } : {}), text, ...over });
    return true;
  }

  /**
   * Why no agent may start in this conversation, for the person; undefined where one may. The copies
   * belong to the next job as soon as one is done, so whoever worked on that must not come back to
   * them, whatever the topic is asked for.
   */
  overIn(key: ConversationId): string | undefined {
    return this.overText(key, 'job.overCommand');
  }

  private overText(key: ConversationId, then: 'job.overWords' | 'job.overCommand'): string | undefined {
    const at = this.topics.of(key);
    if (!at || at.role === 'main' || this.topics.sits(at, key)) return undefined;
    const locale = localeOf(this.deps.config);
    const link = `?t=${this.deps.store.get(at.id)?.topics.main?.thread ?? ''}`;
    return tIterate(locale, at.n === undefined || at.role === 'pick' ? 'job.overOld' : 'job.over', { n: at.n ?? '' }) + tIterate(locale, then, { link });
  }

  /** What a person wrote in the topic of a job that is done: no turn, but the main agent hears of it, and they are told. */
  wroteInOver(key: ConversationId, words: PersonWords): void {
    const at = this.topics.of(key);
    const it = at && this.deps.store.get(at.id);
    const text = this.overText(key, 'job.overCommand');
    if (!it || !text) return;
    const passed = this.pass(key, at, words);
    const topic = this.topics.former(it).find((f) => f.key === key);
    if (!topic) return;
    const answer = passed ? (this.overText(key, 'job.overWords') ?? text) : text;
    // The web UI puts the message itself into the topic once this returns, and the answer goes under it.
    queueMicrotask(() => this.topics.post(it, answer, topic.at));
  }

  /** `/clear` was typed in one of its topics, and done: what that agent was told is gone. */
  contextCleared(key: ConversationId): boolean {
    const at = this.topics.of(key);
    if (!at) return false;
    this.seen.delete(key);
    if (!this.topics.sits(at, key)) return true;
    if (at.role === 'main') {
      // As the page clears it, so that the next words go to the agent and the settings the role has now.
      void this.clearChat(at.id, 'command').then((why) => {
        const it = this.deps.store.get(at.id);
        if (why && it) this.topics.post(it, why);
      });
    } else this.dispatch(at.id, { type: 'forgot', role: at.role, ...(at.n !== undefined ? { n: at.n } : {}) });
    this.poke(at.id, SETTLE_MS);
    return true;
  }

  /**
   * The person cleared the main agent's talk with them. No turn is run for it: what counts is on the list and the
   * direction page, and goes with their next words (`introduce`). `by`: `/clear` has done it already, and told them;
   * `loop`, that a gateway before this one did not get to. Answers why it is not cleared, or not with the role's settings.
   */
  async clearChat(id: string, by: 'page' | 'command' | 'loop'): Promise<string | undefined> {
    const was = this.deps.store.get(id);
    if (!was) return undefined;
    const key = this.keyOf(was, 'main');
    const who = this.resolve(was, 'main');
    // Nobody could answer there.
    if (!who.ok && by !== 'command' && was.status !== 'draft') return this.resolveText(who, was, 'main');
    const it = this.dispatch(id, { type: 'clear', ...(by === 'command' ? { done: true } : {}) })!;
    // A draft is begun again by the loop; and a topic nobody was put in yet is, with the first picking.
    if (!key || it.status === 'draft' || it.mainSince === undefined) return undefined;
    const tells = by === 'page' || (by === 'loop' && this.deps.registry.hasSession(key));
    // With nothing going on there, a stop would only drop what an earlier one kept of the person's words.
    if (by !== 'command' && (this.turning(key) || this.deps.registry.activityOf(key)?.retry)) this.stopTurn(key, 'its conversation is cleared');
    const why = await this.beginAnew(it, who);
    // Left as asked for: the next gateway process does it (`take`).
    if (this.held) return undefined;
    if (tells) this.topics.post(it, tIterate(localeOf(this.deps.config), 'say.cleared'));
    return why;
  }

  /** The main topic with a new conversation; why it is without the role's settings, if it is. */
  private async beginAnew(it: Iteration, who: ResolvedRole): Promise<string | undefined> {
    this.clearing.add(it.id);
    try {
      if (!who.ok) throw new Error(this.resolveText(who, it, 'main'));
      await this.renew(it, 'main', who.value);
      return undefined;
    } catch (e) {
      if (this.held) return undefined;
      console.warn(`[iterate] ${it.id}: the main agent's conversation was cleared without its settings: ${messageOf(e)}`);
      this.dispatch(it.id, { type: 'renewed', role: 'main' });
      return tIterate(localeOf(this.deps.config), 'err.cleared', { why: messageOf(e) });
    } finally {
      this.clearing.delete(it.id);
    }
  }

  /**
   * What goes before the words in the main topic, for its agent alone: how things stand, once after the
   * conversation began anew. Undefined where nothing does. On record as told only when the agent has it, so that a
   * gateway that goes away before that tells it again and one that goes away after that does not.
   * Another agent's words have none of what the person's have (`personWrote`), only an end that is looked at.
   */
  introduce(key: ConversationId, says: string, of: WordsOf): Introduction | undefined {
    const at = this.topics.of(key);
    const it = at?.role === 'main' && this.topics.sits(at, key) ? this.deps.store.get(at.id) : undefined;
    if (!it || it.mainSince === undefined || it.status === 'draft') return undefined;
    const { id } = it;
    const passed = (): void => {
      if (of === 'person') return;
      this.takesUp(key);
      this.dispatch(id, { type: 'passed' });
      this.poke(id, SETTLE_MS);
    };
    if (!it.chat) return of === 'person' ? undefined : { prompt: says, went: passed, lost: () => {} };
    const all = this.contextFor(it);
    const dir = this.cwdOf(it, 'main');
    return {
      prompt: chatMessage(all, { dir, says, of }),
      went: () => {
        passed();
        if (!this.deps.store.get(id)?.chat) return;
        this.dispatch(id, { type: 'briefed' });
        const text = `${tIterate(all.locale, 'header.brief')}\n\n${chatBrief(all, dir)}`;
        this.topics.post(it, text, it.topics.main, { kind: 'dispatch' });
      },
      lost: () => void this.dispatch(id, { type: 'briefed', lost: true }),
    };
  }

  // ── state ──

  get(id: string): Iteration | undefined {
    return this.deps.store.get(id);
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const l of this.listeners) l();
  }

  /** Every change goes through here: records first, then the state, then the world is told. */
  dispatch(id: string, ev: IterateEvent): Iteration | undefined {
    const before = this.deps.store.get(id);
    if (!before) return undefined;
    const r = reduce(before, ev, this.deps.clock.now());
    this.deps.store.save(r.it, r.records);
    for (const e of r.dropped) console.log(`[iterate] ${id}: #${e.n} "${e.title}" is off the list: more than ${CANDIDATES} small things from checks are on it, and this was the oldest`);
    for (const a of this.aborts.values()) if (a.id === id && a.gen !== undefined && !owedAt(r.it, a.gen)) a.ctl.abort();
    this.partsOver(before, r.it);
    this.quota.reconcileAll();
    for (const say of r.say) this.say(r.it, say);
    if ((r.it.gone?.length ?? 0) > (before.gone?.length ?? 0)) this.poke(id, SETTLE_MS);
    this.notify();
    void this.topics.paint(id);
    return r.it;
  }

  /** The result of a scheduled task goes on the list (security invariant 6: connected on the page, or via `--iterate` under `delegation.confirm: false`). `gone`: this one is over, or deleted. */
  bring(id: string, from: Brought): 'added' | 'updated' | 'gone' {
    const was = this.deps.store.get(id);
    if (!was || was.status === 'ended') return 'gone';
    if (/\biterate\b/i.test(from.text)) this.commanding.set(id, [...(this.commanding.get(id) ?? []).filter((text) => text !== from.text), from.text].slice(-COMMANDING));
    const it = this.dispatch(id, { type: 'bring', ...from }) ?? was;
    this.poke(id);
    return it.entries.length > was.entries.length ? 'added' : 'updated';
  }

  /** Something that task brought since then is on the list as it came. */
  hasBrought(id: string, task: string, since: number): boolean {
    return this.deps.store.get(id)?.entries.some((e) => e.task === task && e.at >= since) === true;
  }

  /** Clears away after whoever's part a change ended, and lets go what was kept for the person of a job that is over. */
  private partsOver(before: Iteration, it: Iteration): void {
    for (const { n, phase } of before.lines) {
      const line = lineNo(jobOf(before, n));
      const now = lineOf(it, n);
      // Before its agent is ended, which waits for a turn: this one is for nothing now.
      if (phase === 'check' && now?.phase === 'merge' && !judged(before, jobOf(before, n)!)) this.callOff(it, n);
      if (!now || (phase === 'check' && now.phase !== 'check')) this.tidy(it.id, 'reviewer', line);
      if (!now) this.tidy(it.id, 'worker', line);
    }
    if (linesOf(it) < LINES && (linesOf(it) < linesOf(before) || before.lines.some((l) => !lineOf(it, l.n) && lineNo(jobOf(before, l.n)) > linesOf(it)))) this.spare.add(it.id);
    if (before.entries.some((e) => e.commit !== undefined && !it.entries.some((x) => x.n === e.n))) this.letResultsGo(it.id);
  }

  /** Its check was called off: whatever its agent still says is about nothing. */
  private callOff(it: Iteration, n: number): void {
    const key = this.keyOf(it, 'reviewer', n);
    if (key && (this.turning(key) || this.deps.registry.activityOf(key)?.retry)) this.stopTurn(key, 'its check is called off');
  }

  add(it: Iteration): void {
    this.deps.store.save(it);
    this.notify();
  }

  keyOf(it: Iteration, desk: Desk, n?: number): ConversationId | undefined {
    return this.topics.keyOf(it, desk, n);
  }

  /** Where the jobs of an iteration are merged from. There is none for one that has them done in place. */
  copiesOf(it: Iteration): MergingSite {
    if (inPlace(it)) throw new Error(`${it.id} has its jobs done in place`);
    return this.siteOf(it) as MergingSite;
  }

  siteOf(it: Iteration): IterateSite {
    const machine = this.machineOf(it);
    const had = this.copies.get(it.id);
    // A reload that changed the host's entry connects to it anew: the old link never comes back.
    if (had && had.remote === machine.remote) return had.made;
    const ws = oneGateway(machine.ws(it.project.dir), { stopping: this.stopping.signal, running: path.join(this.deps.store.dirOf(it.id), 'running') });
    const { branch } = it.project;
    const made = branch === undefined ? new IteratePlace({ ws, project: it.project, home: it.home }) : new IterateCopies({
      id: it.id,
      ws,
      project: { ...it.project, branch },
      main: (this.deps.store.get(it.id) ?? it).mainSha,
      home: it.home,
      // Project commands (from page or `iterate set`), run without the gateway's secrets (security invariant 5).
      run: this.deps.runner?.(it) ?? commandRunner(machine.remote, path.join(this.deps.store.dirOf(it.id), 'commands')),
      locale: () => localeOf(this.deps.config),
      jobs: () => this.resultsOf(it.id),
      atWork: () => this.anyBusy(this.deps.store.get(it.id) ?? it),
      // Its process works in the directory that was put aside: it is started again with its next message.
      replaced: (name, line) => {
        for (const desk of SITS_IN[name]) this.putDown(it.id, desk, line as 1 | FurtherLine);
      },
      adrift: () => {
        this.behind.add(it.id);
        this.poke(it.id, SETTLE_MS);
      },
    });
    this.copies.set(it.id, { made, remote: machine.remote });
    return made;
  }

  private machineOf(it: Iteration): IterateMachine {
    const machine = this.deps.machine(it.project.host);
    if (!machine) throw new Error(tIterate(localeOf(this.deps.config), 'err.noMachine', { host: it.project.host }));
    return machine;
  }

  workspaceAt(it: Iteration, root: string): Workspace {
    return this.machineOf(it).ws(root);
  }

  /** The project's machine cannot be reached, or is not configured any more. */
  offline(it: Iteration): boolean {
    const { host } = it.project;
    return host !== 'local' && (this.deps.machine(host) === undefined || !this.deps.hostUp(host));
  }

  resolve(it: Pick<Iteration, 'roles' | 'project'>, role: Role): ResolvedRole {
    const { config } = this.deps;
    return resolveRole(role, it.roles[role], {
      defaults: config.iterate,
      fallback: config.routing.default,
      agents: config.agents,
      host: it.project.host,
    });
  }

  /** Who a role is now, as `iterate set` takes one, or why nobody. */
  roleNow(it: Pick<Iteration, 'roles' | 'project'>, role: Role): string {
    const r = this.resolve(it, role);
    return r.ok ? typedRole({ follow: false, ...r.value }) : this.resolveText(r, it, role);
  }

  resolveText(r: Extract<ResolvedRole, { ok: false }>, it: Pick<Iteration, 'project'>, role: Role): string {
    const locale = localeOf(this.deps.config);
    return tIterate(locale, `agent.${r.why}`, { role: tIterate(locale, `role.${role}`), agent: r.agent, host: it.project.host });
  }

  // ── what is due ──

  facts(it: Iteration): Facts {
    const busy: Facts['busy'] = {};
    for (const { desk, n, line } of placesOf(it)) if (this.busy(it, desk, n, line)) busy[postOf(desk, line)] = true;
    const quotaUntil: Partial<Record<Post, number>> = {};
    const free = it.lines.length < linesOf(it);
    for (const { desk, n, line } of placesOf(it)) {
      const owed = owedOf(it, desk, n);
      const turn = owed?.turn?.role === desk ? owed.turn : undefined;
      if (turn?.sent !== false || !owed) continue;
      const until = maxTime(this.quotaUntilAt(it, desk, n), this.quota.holdForTurn(it, desk, n, owed.gen));
      if (until !== undefined) quotaUntil[postOf(desk, line)] = until;
    }
    const quotaBeginUntil = free ? maxTime(this.quotaUntil(it, 'worker'), this.quota.holdForNew(it, 'worker')) : undefined;
    const quotaPickUntil = !it.pick ? maxTime(this.quotaUntil(it, 'pick'), this.quota.holdForNew(it, 'pick')) : undefined;
    return {
      busy,
      offline: this.offline(it),
      quotaUntil,
      ...(quotaBeginUntil !== undefined ? { quotaBeginUntil } : {}),
      ...(quotaPickUntil !== undefined ? { quotaPickUntil } : {}),
      tz: this.deps.tz,
      ...(this.quotaNear(it) ? { quotaNear: true } : {}),
    };
  }

  /** All active holds on `it` right now, checking every desk's quota so coexisting holds are shown together. */
  holdsNow(it: Iteration): IterateHold[] {
    const quotaUntil: Partial<Record<Post, number>> = {};
    for (const desk of DESKS) {
      const until = maxTime(this.quotaUntil(it, desk), this.quota.holdForNew(it, desk));
      if (until !== undefined) quotaUntil[desk] = until;
    }
    return holdsOf(it, { offline: this.offline(it), quotaUntil, tz: this.deps.tz }, this.deps.clock.now());
  }

  private quotaUntil(it: Iteration, desk: Desk): number | undefined {
    return quotaHold(this.quotaOf(it, desk), it.settings.quotaFloor, this.deps.clock.now());
  }

  private quotaUntilAt(it: Iteration, desk: Desk, n: number | undefined): number | undefined {
    return quotaHold(this.quotaOfAt(it, desk, n), it.settings.quotaFloor, this.deps.clock.now());
  }

  /** Of those that do the jobs, and check them where that is done. With one line nothing hangs on it. */
  private quotaNear(it: Iteration): boolean {
    const desks: Desk[] = it.settings.verify === 'none' ? ['worker'] : ['worker', 'reviewer'];
    return linesOf(it) > 1 && desks.some((desk) => quotaNear(this.quotaOf(it, desk), it.settings.quotaFloor));
  }

  private quotaOf(it: Iteration, desk: Desk): readonly QuotaPool[] {
    return this.quotaOfAt(it, desk, undefined);
  }

  private quotaOfAt(it: Iteration, desk: Desk, n: number | undefined): readonly QuotaPool[] {
    const who = this.resolve(it, roleAt(desk));
    if (!who.ok) return [];
    // A new job has no conversation yet. Without what one knows of its account and its model, every window of the agent's counts.
    const key = (n !== undefined ? this.keyOf(it, desk, n) : undefined) ?? this.lastRan.get(`${it.id}/${desk}`) ?? this.keyOf(it, desk) ?? (`iterate#${it.id}#${desk}` as ConversationId);
    return this.deps.registry.quotaOf(key, who.value.agent) ?? [];
  }

  /**
   * A turn is running or about to, a question is open, or it waits for something that will wake it;
   * at the desk as it is now, for one of a job's two with the job `n` on that `line`, and where it was
   * before: the person may still be talking there.
   */
  private busy(it: Iteration, desk: Desk, n: number | undefined, line: 1 | FurtherLine): boolean {
    const key = this.keyOf(it, desk, n ?? 0);
    if (key && this.occupied(it, desk, n, key)) return true;
    return desk !== 'main' && this.topics.former(it, desk).some((f) => f.line === line && (this.turning(f.key) || this.backgroundOf(it, f.at, f.key) === 'awaited'));
  }

  /** At a desk that is no line's. */
  private busyAt(it: Iteration, desk: 'main' | 'pick'): boolean {
    return this.busy(it, desk, undefined, 1);
  }

  private anyBusy(it: Iteration): boolean {
    const lines = Array.from({ length: LINES }, (_, i) => (i + 1) as 1 | FurtherLine);
    return this.busyAt(it, 'main') || this.busyAt(it, 'pick') || lines.some((line) => (['worker', 'reviewer'] as const).some((desk) => this.busy(it, desk, onLine(it, line)?.n, line)));
  }

  private occupied(it: Iteration, desk: Desk, n: number | undefined, key: ConversationId): boolean {
    if (this.turning(key) || this.deps.registry.activityOf(key)?.retry) {
      this.background.delete(key);
      return true;
    }
    // Whoever picks hands in one job after another: what it waits for may bring the next.
    const done = desk === 'pick' ? pickedAll(it, goalOf(it.settings.look, linesOf(it))) : handedIn(it, desk, n);
    return !done && this.backgroundOf(it, placeOf(it, desk, n)!, key) === 'awaited';
  }

  private turning(key: ConversationId): boolean {
    const { registry } = this.deps;
    return registry.isBusy(key) || registry.isAsking(key) || registry.backgroundActive(key) || this.deps.awaitsSubAgents?.(key) === true;
  }

  /** What still goes on in the background there, for as long as that is waited for. */
  private backgroundOf(it: Iteration, address: ConversationAddress, key: ConversationId): 'awaited' | 'left' | undefined {
    const now = this.deps.clock.now();
    const what = this.deps.backgroundOf({ key, platform: it.platform, address });
    if (!what) {
      this.background.delete(key);
      return undefined;
    }
    const since = this.background.get(key) ?? now;
    this.background.set(key, since);
    return now - since < BACKGROUND_HOLD_MS ? what : undefined;
  }

  stepsNow(it: Iteration): Steps {
    return stepsOf(it, this.facts(it), this.deps.clock.now());
  }

  /** The one thing every hook, command, click and timer does. */
  poke(id: string, delay = 0): void {
    if (this.stopped) return;
    const p = this.pumpOf(id);
    if (p.running) {
      p.again = true;
      // What came in may only be readable once the turn has unwound.
      if (delay === 0) return;
    }
    p.timer?.cancel();
    p.timer = undefined;
    this.wake(id, delay);
  }

  /** Look again in `ms`, or sooner if that is due already. */
  private wake(id: string, ms: number): void {
    const p = this.pumpOf(id);
    const at = this.deps.clock.now() + ms;
    if (this.stopped || (p.timer && p.timer.at <= at)) return;
    p.timer?.cancel();
    const cancel = this.deps.clock.schedule(() => {
      p.timer = undefined;
      void this.pump(id, p);
    }, ms);
    p.timer = { cancel, at };
  }

  private pumpOf(id: string): Pump {
    const p = this.pumps.get(id) ?? { running: false, again: false, doing: new Map(), inARow: new Map() };
    this.pumps.set(id, p);
    return p;
  }

  private async pump(id: string, p: Pump): Promise<void> {
    if (p.running) {
      p.again = true;
      return;
    }
    p.running = true;
    try {
      do {
        p.again = false;
        void this.land(id);
        await this.goOn(id);
      } while (p.again && !this.stopped);
      this.catchUp(id);
      this.clearAway(id);
      void this.checkShelf(id);
    } catch (e) {
      console.error(`[iterate] ${id}:`, e instanceof Error ? e.message : e);
      this.wake(id, SWEEP_MS);
    } finally {
      p.running = false;
    }
  }

  private async goOn(id: string): Promise<void> {
    for (let i = 0; i < MAX_STEPS; i++) if (this.stopped || !(await this.advance(id))) return;
    console.error(`[iterate] ${id}: ${MAX_STEPS} steps and still not waiting for anybody; looking again in a minute`);
    this.wake(id, SWEEP_MS);
  }

  /** Do one thing. False: there is nothing to do until something happens. */
  private async advance(id: string): Promise<boolean> {
    const it = this.deps.store.get(id);
    if (!it) return false;
    const over = this.offline(it) ? undefined : placesOf(it).find((p) => this.ended(it, p));
    if (over) return this.collect(it, over);
    if (this.held || it.status === 'ended') return false;
    if (this.takeDue(id)) return true;
    if (it.status === 'running' && this.lostTopic(it)) {
      this.dispatch(id, { type: 'problem', why: 'topic' });
      return true;
    }
    if (it.status === 'running' && this.deps.machine(it.project.host) === undefined) {
      // Not a machine that is away: nothing brings this one back but the person.
      this.dispatch(id, { type: 'problem', why: 'agent', note: tIterate(localeOf(this.deps.config), 'err.noMachine', { host: it.project.host }) });
      return true;
    }
    const steps = this.stepsNow(it);
    if (await this.takeNext(it, steps)) return true;
    const until = Math.min(this.nextRoutine(it), ...stepsIn(steps).map((s) => (s.do === 'wait' ? (s.until ?? Infinity) : Infinity)));
    if (until < Infinity) this.wake(id, Math.max(1_000, Math.min(until - this.deps.clock.now(), 6 * 60 * 60_000)));
    return false;
  }

  /**
   * With one line what is due is done one after another, but for a merge, which can wait for another iteration's and
   * have checks that take half an hour: whoever picks or talks has nothing to do with that. With several each line has
   * its own, and holds up neither the others nor what is no line's. False: there is nothing to begin now.
   */
  private async takeNext(it: Iteration, steps: Steps): Promise<boolean> {
    const { doing, inARow } = this.pumpOf(it.id);
    const all = stepsIn(steps);
    for (const lane of [0, ...it.lines.map((l) => l.n)]) if (!doing.has(lane) && all.every((s) => laneOf(s) !== lane || s.do === 'wait')) inARow.delete(lane);
    const next = all.find((s): s is DueStep => s.do !== 'wait' && !doing.has(laneOf(s)));
    if (!next) return false;
    // What is left of several lines is let finish first.
    if (!several(it) && next.do !== 'merge') return [...doing.values()].every((d) => d === 'merge') && this.take(it, next);
    if (next.do === 'begin' || next.do === 'pick') return this.take(it, next);
    this.takeBeside(it, next);
    return true;
  }

  private takeBeside(it: Iteration, step: DueStep): void {
    const p = this.pumpOf(it.id);
    const lane = laneOf(step);
    const times = (p.inARow.get(lane) ?? 0) + 1;
    p.inARow.set(lane, times);
    p.doing.set(lane, step.do);
    const over = (more: boolean): void => {
      p.doing.delete(lane);
      if (more && this.deps.store.get(it.id)) this.poke(it.id);
    };
    if (times > MAX_STEPS) {
      console.error(`[iterate] ${it.id}: ${MAX_STEPS} steps ${lane ? `for job ${lane} ` : ''}and still not waiting for anybody; looking again in a minute`);
      p.inARow.delete(lane);
      this.deps.clock.schedule(() => over(true), SWEEP_MS);
      return;
    }
    void this.take(it, step).then(over, (e: unknown) => {
      console.error(`[iterate] ${it.id}:`, messageOf(e));
      this.deps.clock.schedule(() => over(true), SWEEP_MS);
    });
  }

  /** Puts on record what has come due, and what comes of it on the list with it. False: nothing has. */
  takeDue(id: string): boolean {
    const it = this.deps.store.get(id);
    const due = it && dueNow(it, this.deps.tz, this.deps.clock.now(), localeOf(this.deps.config));
    if (due) this.dispatch(id, { type: 'due', due });
    return due !== undefined;
  }

  private nextRoutine(it: Iteration): number {
    const now = this.deps.clock.now();
    return Math.min(...(it.status === 'running' ? (it.routines ?? []) : []).map((r) => (r.off ? undefined : nextOf(r.cron, this.deps.tz, now)) ?? Infinity));
  }

  private lostTopic(it: Iteration): boolean {
    const topics = this.deps.platforms.get(it.platform)?.topics;
    return topics !== undefined && it.topics.main !== undefined && !topics.hasThread(it.topics.main);
  }

  // ── the end of a turn ──

  /** Whether anything is to be taken from the turn at that desk: it owes an answer, talked with the person, or handed something in. */
  private due(it: Iteration, { desk, n }: Place): boolean {
    const turn = turnOf(it, desk, n);
    const asked = turn?.sent === true;
    // Over, it still answers the person.
    if (desk === 'main') return it.talk !== undefined || (asked && it.status !== 'ended');
    // Handed in by a turn nobody asked for: something of its own woke it before it was reminded.
    return it.status !== 'ended' && (asked || (desk === 'pick' && it.pick?.took === 'now' && turn?.kind === 'nudge'));
  }

  /** … and it is done. */
  private ended(it: Iteration, at: Place): boolean {
    const key = this.keyOf(it, at.desk, at.n);
    if (!key) return false;
    const seen = this.seen.get(key);
    if (!this.due(it, at)) return false;
    if (this.busy(it, at.desk, at.n, at.line)) return false;
    return seen?.since === undefined || seen.end !== undefined || this.deps.clock.now() - seen.since > STARTING_MS;
  }

  private async collect(it: Iteration, at: Place): Promise<boolean> {
    const { desk: role, n } = at;
    const key = this.keyOf(it, role, n)!;
    // Taken off first: what begins while the copies are read is another turn's.
    const seen = this.seen.get(key) ?? {};
    this.seen.delete(key);
    const facts = await this.factsOf(it, at, key);
    if (!facts) {
      this.seen.set(key, { ...seen, ...this.seen.get(key) });
      this.wake(it.id, SWEEP_MS);
      return false;
    }
    const since = seen.since ?? this.askedAt(it, at);
    const end = this.endOf(it, at, key, seen, since);
    const { outcome, line, reply } = this.saidIn(key, since);
    const blocks = await this.takeBlocks(it, at, reply, seen, end);
    const { refused, unsaved, paged, took, wrong = [] } = blocks;
    // What could not be looked at any more is no fault of the turn's: the next process does all of it again.
    if (this.stopped) return false;
    // In-place hand-ins parsed from reply blocks update `item.handed` after `factsOf` ran: refresh `head` so valid delivery is never lost.
    this.refreshInPlaceHead(it, role, n, facts);
    // The file as it was before the block: what is on it now is on record.
    if (paged || unsaved) delete facts.page;
    if (end.kind === 'done' && allTaken(blocks) && this.carriesOn(this.deps.store.get(it.id) ?? it, at, key, facts)) {
      this.seen.set(key, { ...seen, ...this.seen.get(key) });
      this.wake(it.id, SWEEP_MS);
      return false;
    }
    const why = refused ?? (seen.handed ? undefined : this.unnamedBlock(this.deps.store.get(it.id) ?? it, at, reply));
    const not = [unsaved, ...wrong, why].filter((w) => w !== undefined);
    this.answerChat(it, role, took, not);
    const after = this.dispatch(it.id, { type: 'ended', role, ...ofJob(at), end, at: outcome?.at, reply, line, ...(role === 'pick' ? { took, wrong: not } : { refused: why, unsaved }), ...facts });
    this.afterTurnEnded(it.id, role, n, end, after, this.turnHadProgress(outcome, reply, seen));
    return true;
  }

  private turnHadProgress(outcome: TurnOutcome | undefined, reply: string | undefined, seen: Seen): boolean {
    return outcome?.at !== undefined || Boolean(reply) || Boolean(seen.handed?.length);
  }

  private afterTurnEnded(id: string, role: Desk, n: number | undefined, end: TurnEndFact, after: Iteration | undefined, ran: boolean): void {
    if (end.kind === 'failed' && end.limit) {
      const owed = after && (role === 'main' ? after : role === 'pick' ? after.pick : lineOf(after, n));
      const limit = owed?.limit?.why === 'quota' ? owed.limit : undefined;
      this.quota.onProbeLimitFailed(id, role, n, limit?.until, limit?.known);
      return;
    }
    if (end.kind === 'done' && ran) {
      this.quota.onProgress(id, role, n);
      return;
    }
    this.quota.onProbeEnded(id, role, n);
  }

  private refreshInPlaceHead(it: Iteration, role: Desk, n: number | undefined, facts: Partial<EndedEvent>): void {
    if (!inPlace(it) || role !== 'worker') return;
    const fresh = jobOf(this.deps.store.get(it.id) ?? it, n);
    if (fresh) facts.head = handedAt(fresh) ?? '';
  }

  /** How the turn that began then came out, and what was said in it. */
  private saidIn(key: ConversationId, since: number | undefined): { outcome?: TurnOutcome; line?: string; reply?: string } {
    const outcome = this.outcomeOf(key, since);
    return { outcome, line: outcome?.kind === 'done' ? outcome.line : undefined, reply: since === undefined ? undefined : this.deps.replySince(key, since) };
  }

  /** It has nothing to show yet and something of its own still running, a build perhaps: a reminder now would only interrupt that. */
  private carriesOn(it: Iteration, { desk, n }: Place, key: ConversationId, facts: Partial<EndedEvent>): boolean {
    if (turnOf(it, desk, n)?.sent !== true || handedIn(it, desk, n) || (desk === 'worker' && committed(jobOf(it, n), facts) && !facts.dirty?.length)) return false;
    return this.backgroundOf(it, placeOf(it, desk, n)!, key) !== undefined;
  }

  /** What the turn left behind; undefined while the machine does not answer, which is no fault of the turn's. */
  private async factsOf(it: Iteration, { desk: role, n, line }: Place, key: ConversationId): Promise<Partial<EndedEvent> | undefined> {
    try {
      const job = jobOf(it, n);
      const facts = role === 'main' || role === 'pick' ? await this.pageFacts(it) : job ? await this.siteOf(it).work(job, line) : {};
      this.unread.delete(key);
      return facts;
    } catch (e) {
      if (e instanceof CalledOff) return undefined;
      const now = this.deps.clock.now();
      const since = this.unread.get(key) ?? now;
      this.unread.set(key, since);
      if (this.offline(it) || now - since < UNREAD_MS) return undefined;
      this.unread.delete(key);
      console.warn(`[iterate] ${it.id}: what the ${role} left could not be read: ${messageOf(e)}`);
      return {};
    }
  }

  private endOf(it: Iteration, { desk }: Place, key: ConversationId, seen: Seen, since: number | undefined): TurnEndFact {
    if (seen.end === 'stopped') return { kind: 'stopped' };
    const outcome = this.outcomeOf(key, since);
    if (outcome?.kind !== 'failed') return { kind: 'done' };
    if (outcome.reason !== 'limit') return { kind: 'failed', note: outcome.line ?? '' };
    const who = this.resolve(it, roleAt(desk));
    const resetAt = who.ok ? quotaResetAt(this.deps.registry.quotaOf(key, who.value.agent) ?? [], this.deps.clock.now()) : undefined;
    return { kind: 'failed', note: outcome.line ?? '', limit: true, ...(resetAt !== undefined ? { resetAt } : {}) };
  }

  /** When its turn began, as far as the state knows. */
  private askedAt(it: Iteration, { desk, n }: Place): number | undefined {
    return turnOf(it, desk, n)?.at ?? (desk === 'main' ? it.talk : undefined);
  }

  /** How the turn that began then came out; an older one's end is not this one's. */
  private outcomeOf(key: ConversationId, since: number | undefined): TurnOutcome | undefined {
    const outcome = this.deps.registry.activityOf(key)?.outcome;
    return outcome && (since === undefined || outcome.at >= since) ? outcome : undefined;
  }

  /** The blocks a reply ended with, each taken as its command would have, the page first: the hand-in may end the picking. */
  private async takeBlocks(it: Iteration, at: Place, reply: string | undefined, seen: Seen, end: TurnEndFact): Promise<Blocks> {
    if (!reply || end.kind === 'stopped') return {};
    const { desk } = at;
    const broke = end.kind === 'failed';
    const { page, rest } = pageBlock(withoutSent(reply, this.sentTo(it)), desk === 'main' && it.status !== 'draft');
    const writes = desk === 'main' || desk === 'pick' ? desk : undefined;
    const out: Blocks = page && writes && !seen.paged && (page.closed || !broke) ? await this.takePage(it.id, page.body, writes) : {};
    // Kept with what was seen of this turn: its end can be looked at more than once.
    if (out.paged) seen.paged = true;
    if (desk === 'pick' || (desk === 'main' && it.status !== 'draft')) return { ...out, ...(await this.takeAll(it, desk, rest, broke, seen)) };
    return seen.handed ? out : { ...out, refused: await this.takeBlock(it, at, rest, broke) };
  }

  /** All that scheduled tasks sent and an agent of this one can have read: on the list, on record, or neither any more. */
  private sentTo(it: Iteration): string[] {
    const known = [...it.entries, ...this.deps.store.records(it.id)].flatMap((e) => (e.task !== undefined && e.words ? [e.words] : []));
    return [...new Set([...known, ...(this.commanding.get(it.id) ?? [])])];
  }

  private async takePage(id: string, text: string, by: 'main' | 'pick'): Promise<Blocks> {
    const saved = await savePage(this, id, text, by);
    if (saved.ok) return { paged: true };
    console.warn(`[iterate] ${id}: the page in the main agent's reply was not saved: ${saved.now === undefined ? saved.why : 'it had been changed since'}`);
    return { unsaved: saved.why };
  }

  /**
   * Every hand-in there is in a picking's reply, and in one to the person those at its very end: further up it shows them
   * something, often a command it ran. What the turn did by command is neither done again nor said to be undone.
   */
  private async takeAll(it: Iteration, desk: 'main' | 'pick', reply: string, broke: boolean, seen: Seen): Promise<Pick<Blocks, 'took' | 'wrong'>> {
    const chat = desk === 'main';
    const { hands, wrong, shown = [] } = handInBlocks(reply, localeOf(this.deps.config), broke, chat, inPlace(it));
    const did = (hand: HandIn): boolean =>
      (seen.handed ?? []).some((h) => sameDeed(h, hand)) || repeats(this.deps.store.get(it.id) ?? it, hand, this.deps.store.records(it.id), !chat);
    const took: string[] = [];
    const done = ({ hand, page }: (typeof shown)[number]): boolean =>
      page ? seen.paged === true : hand !== undefined && (did(hand) || hands.some((h) => sameDeed(h, hand)));
    const not = [...shown.filter((s) => !done(s)).map((s) => s.why), ...wrong];
    const beyond: HandIn[] = [];
    for (const hand of hands) {
      if (did(hand)) continue;
      const r = await this.accept(it, { desk, line: 1 }, hand).catch((e: unknown) => ({ refused: messageOf(e), beyond: undefined }));
      if (r.refused !== undefined && r.beyond) beyond.push(hand);
      else if (r.refused !== undefined) not.push(r.refused);
      // The person has the question already, and hears of the pause.
      else if (!chat || (hand.kind !== 'ask' && hand.kind !== 'pause')) took.push(r.text);
      // It may be over with this, and be told nothing any more: then whoever reads its topic is.
      if ('not' in r && r.not && !chat) this.topics.post(it, r.not, placeOf(it, desk));
    }
    // Nothing it could put right: it is not asked for once more, and the topic says what became of them.
    if (beyond.length) this.topics.post(it, tIterate(localeOf(this.deps.config), 'say.beyond', { list: beyond.map((hand) => `- ${titleOf(textIn(hand))}`).join('\n') }), placeOf(it, desk));
    return { ...(took.length ? { took } : {}), ...(not.length ? { wrong: not } : {}) };
  }

  /** What came of the blocks a reply to the person ended with, for them to read: the main agent is asked nothing there. */
  private answerChat(it: Iteration, desk: Desk, took: readonly string[] | undefined, wrong: readonly string[]): void {
    if (desk !== 'main' || it.status === 'draft') return;
    const locale = localeOf(this.deps.config);
    const list = (key: 'say.took' | 'say.notTaken', items: readonly string[]): string[] =>
      items.length ? [tIterate(locale, key, { list: items.map((text) => `- ${text.replace(/\n/g, '\n  ')}`).join('\n') })] : [];
    const text = [...list('say.took', took ?? []), ...list('say.notTaken', wrong)].join('\n\n');
    if (text) this.topics.post(it, text);
  }

  /** The hand-in a reply ended with, or why it was not taken. Half a block is none when the turn broke off. */
  private async takeBlock(it: Iteration, at: Place, reply: string, broke: boolean): Promise<string | undefined> {
    const block = handInBlock(reply);
    if (!block || (broke && !block.closed)) return undefined;
    const parsed = parseHandIn(block.words, block.body, localeOf(this.deps.config), inPlace(it));
    if (!parsed.ok) return parsed.error;
    return this.accept(it, at, parsed.hand).then(
      (r) => r.refused,
      (e: unknown) => messageOf(e)
    );
  }

  /** What to tell an agent that owes a hand-in and ended with a block nobody can name; without it the reminder brings the same again. */
  private unnamedBlock(it: Iteration, { desk: role, n }: Place, reply: string | undefined): string | undefined {
    // Talking with the person it owes nothing, and shows them code like anybody.
    if (!reply || role === 'worker' || (role === 'main' && it.status !== 'draft') || handedIn(it, role, n) || !endsUnnamed(pageBlock(reply).rest)) return undefined;
    const example = role === 'reviewer' ? 'verdict pass' : role === 'main' ? 'ask' : 'next';
    return tIterate(localeOf(this.deps.config), 'refuse.unnamed', { example });
  }

  private async pageFacts(it: Iteration): Promise<Pick<EndedEvent, 'page'>> {
    const { text, version } = await this.siteOf(it).statusPage();
    // As it was last seen by now: the person may have saved it from the page meanwhile.
    const before = this.deps.store.get(it.id)?.page?.text ?? '';
    return 'missing' in version ? {} : { page: { text, changed: text !== before } };
  }

  // ── handing in ──

  /** Take a hand-in, or say why not. */
  private async accept(it: Iteration, at: Place, hand: HandIn): Promise<{ text: string; not?: string; refused?: undefined } | { refused: string; beyond?: true }> {
    const locale = localeOf(this.deps.config);
    const { desk, n } = at;
    const { item, evidenceDir, proof } = await this.proofOf(it, at, hand);
    const commits = hand.kind === 'unneeded' && desk === 'worker' && (await this.hasCommits(it, at));
    const now = this.deps.store.get(it.id);
    if (!now) return { refused: tIterate(locale, 'refuse.ended') };
    const still = jobOf(now, n);
    // Called off, or on to the next check, while its copy was looked at: this is about neither.
    const was = item ?? (hand.kind === 'unneeded' ? jobOf(it, n) : undefined);
    if (was && (still?.n !== was.n || still.checks !== was.checks)) return { refused: tIterate(locale, item ? 'refuse.noVerdictDue' : 'refuse.noJobDue') };
    const refused = refusalOf(now, desk, hand, { evidence: proof.files.length, evidenceDir, locale, commits, n });
    const not = refused === undefined ? this.refusedByList(now, desk, hand) : { refused };
    if (not) return not;
    const after = this.dispatch(it.id, { type: 'handIn', hand: withJob(hand, item, locale), from: desk === 'main' ? 'main' : 'pick', ...ofJob(at), evidence: proof.files }) ?? now;
    this.quota.onProgress(it.id, desk, n);
    // It is on its way at once, whatever else this turn is still for.
    if (desk === 'pick' || desk === 'main') this.poke(it.id);
    return this.answerTo(after, now, hand, still?.n, proof.left);
  }

  /** `not`: a part of it did not count. */
  private answerTo(it: Iteration, was: Iteration, hand: HandIn, job: number | undefined, left: readonly string[]): { text: string; not?: string } {
    const locale = localeOf(this.deps.config);
    const waived = noCheckText(was, hand, locale);
    const n = hand.kind === 'unneeded' || hand.kind === 'done' || hand.kind === 'verdict' ? job : 'n' in hand ? hand.n : undefined;
    const more = left.length ? [tIterate(locale, 'took.evidenceLeft', { files: left.join(', ') })] : [];
    return { text: [tookText(it, hand, n ?? it.items, locale, was), ...more].join('\n'), ...(waived?.not ? { not: waived.text } : {}) };
  }

  /** What a verdict comes with, copied to the gateway. */
  private async proofOf(it: Iteration, { desk, n }: Place, hand: HandIn): Promise<{ item?: IterateItem; evidenceDir: string; proof: Awaited<ReturnType<typeof takeEvidence>> }> {
    const item = hand.kind === 'verdict' && desk === 'reviewer' && lineOf(it, n)?.phase === 'check' ? jobOf(it, n) : undefined;
    if (!item) return { evidenceDir: '', proof: { files: [], left: [] } };
    const evidenceDir = this.siteOf(it).evidenceDir(item.n, item.checks);
    return { item, evidenceDir, proof: await this.takeEvidence(it, item, evidenceDir) };
  }

  /** `beyond`: there is nothing wrong with it, but it is one more than the person lets it find this time. */
  private refusedByList(it: Iteration, desk: Desk, hand: HandIn): { refused: string; beyond?: true } | undefined {
    if (it.status === 'draft' || (desk !== 'main' && desk !== 'pick')) return undefined;
    const locale = localeOf(this.deps.config);
    const refused = listRefusal(hand, it.entries, desk === 'main' ? 'chat' : 'pick', locale, this.deps.config.delegation.confirm);
    if (refused) return { refused };
    return desk === 'pick' && beyondRoom(it, hand) ? { refused: tIterate(locale, 'refuse.room'), beyond: true } : undefined;
  }

  /** Whether its agents may hand out work of their own as the setting for sub-agents has it (security invariant 6). */
  freeHand(key: ConversationId): boolean {
    const seat = this.roleOf(key);
    const it = seat && this.deps.store.get(seat.id);
    return it !== undefined && inPlace(it);
  }

  /** Whether its worker's copy is past where the job began: with that the job is handed in as done. */
  private async hasCommits(it: Iteration, { n, line }: Place): Promise<boolean> {
    const job = jobOf(it, n);
    return job !== undefined && (await this.siteOf(it).work(job, line)).head !== job.base;
  }

  private evidenceAt(id: string): string {
    return path.join(this.deps.store.dirOf(id), 'evidence');
  }

  private takeEvidence(it: Iteration, item: IterateItem, from: string): ReturnType<typeof takeEvidence> {
    return takeEvidence(this.workspaceAt(it, from), from, this.evidenceAt(it.id), `${item.n}/${item.checks}`, this.deps.config.attachments.maxDownloadBytes);
  }

  /**
   * `fleetherd iterate …`, from an agent: what is due from it now, the list of jobs as far as `mayDo` lets it,
   * the main agent's own page, or a look at what is going on. Never more, and nothing written for another of the
   * three: what an agent does with one for the person who asks for it is iterate-asked.ts's, which has them tap where it
   * must (AGENTS.md security invariant 6).
   */
  async handle(
    conversation: ConversationId | undefined,
    action: IterateAction,
    external: boolean
  ): Promise<IterateTextResult | IterateListResult | IterateShowResult> {
    const locale = localeOf(this.deps.config);
    if (external) throw new Error(tIterate(locale, 'refuse.notHere'));
    const at = conversation === undefined ? undefined : this.topics.of(conversation);
    if (action.kind === 'iterate-list') return listResult(this);
    if (action.kind === 'iterate-show' || action.kind === 'iterate-page' || action.kind === 'iterate-records' || action.kind === 'iterate-jobs') return this.look(at, action);
    return this.takeFrom(conversation, at, action);
  }

  private async takeFrom(
    conversation: ConversationId | undefined,
    at: Seat | undefined,
    action: Extract<IterateAction, { kind: 'iterate-hand-in' | 'iterate-page-write' }>
  ): Promise<IterateTextResult> {
    const locale = localeOf(this.deps.config);
    const sits = conversation !== undefined && this.topics.sits(at, conversation);
    if (action.kind === 'iterate-page-write') return this.writePage(conversation, sits ? at : undefined, action.text);
    const { it, seat } = this.requireHandInSeat(at, sits, locale);
    if (action.each) return this.takeEach(conversation!, it, seat, action.text);
    const parsed = parseHandIn(action.words, action.text, locale, inPlace(it));
    if (!parsed.ok) throw new Error(parsed.error);
    // The job under way now is another's to say this of.
    if (!sits && parsed.hand.kind === 'unneeded') throw new Error(tIterate(locale, 'refuse.noJobDue'));
    const taken = await this.accept(it, placeAt(it, seat), parsed.hand);
    if (taken.refused !== undefined) throw new Error(taken.refused);
    const seen = this.seen.get(conversation!);
    this.seen.set(conversation!, { ...seen, handed: [...(seen?.handed ?? []), parsed.hand] });
    return { text: taken.text };
  }

  private requireHandInSeat(at: Seat | undefined, sits: boolean, locale: Locale): { it: Iteration; seat: Seat } {
    const it = at && this.deps.store.get(at.id);
    if (!at || !it || (at.role === 'main' && !sits)) throw new Error(tIterate(locale, 'refuse.notHere'));
    // Its verdict was about a job that is over; the one under check now is another's to judge. Nor is a picking open any more once the next has begun.
    if (!sits && at.role !== 'worker') throw new Error(tIterate(locale, at.role === 'pick' ? 'refuse.notAsked' : 'refuse.noVerdictDue'));
    return { it, seat: at };
  }

  private async takeEach(conversation: ConversationId, it: Iteration, at: Seat, raw: string): Promise<IterateTextResult> {
    const locale = localeOf(this.deps.config);
    const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
    if (!lines.length) throw new Error(tIterate(locale, 'refuse.empty'));
    const added: number[] = [];
    const hands: HandIn[] = [];
    let lastText = '';
    for (const line of lines) {
      const parsed = parseHandIn(['add'], line, locale, inPlace(it));
      if (!parsed.ok) throw new Error(parsed.error);
      const now = this.deps.store.get(it.id) ?? it;
      const taken = await this.accept(now, placeAt(now, at), parsed.hand);
      if (taken.refused !== undefined) throw new Error(taken.refused);
      added.push((this.deps.store.get(it.id) ?? now).items);
      hands.push(parsed.hand);
      lastText = taken.text;
    }
    const seen = this.seen.get(conversation);
    this.seen.set(conversation, { ...seen, handed: [...(seen?.handed ?? []), ...hands] });
    if (added.length === 1) return { text: lastText };
    return { text: tIterate(locale, 'took.addedMany', { count: added.length, ids: added.map((n) => `#${n}`).join(', ') }) };
  }

  /** Its own page, from the main agent alone, at either of its desks. */
  private async writePage(conversation: ConversationId | undefined, at: Seat | undefined, text: string): Promise<IterateTextResult> {
    if (conversation === undefined || (at?.role !== 'main' && at?.role !== 'pick')) throw new Error(tIterate(localeOf(this.deps.config), 'refuse.role.page'));
    const result = await writePageResult(this, at.id, text, at.role);
    if (!result.refused) this.seen.set(conversation, { ...this.seen.get(conversation), paged: true });
    return result;
  }

  /**
   * One iteration, or a part of it. The agent doing the job is not shown the direction, the page,
   * the list or the records of its own: the person may have written there what only its check goes by, and a
   * record says how its job is checked, also while a worker has one back that collided later.
   * That keeps it from coming across them and stops nobody, since it can read the same files.
   */
  private async look(
    at: { id: string; role: Desk } | undefined,
    action: Extract<IterateAction, { kind: 'iterate-show' | 'iterate-page' | 'iterate-records' | 'iterate-jobs' }>
  ): Promise<IterateTextResult | IterateShowResult> {
    const locale = localeOf(this.deps.config);
    const it = this.deps.store.get(action.id ?? at?.id ?? '');
    if (!it) throw new Error(tIterate(locale, action.id ? 'err.gone' : 'refuse.notHere'));
    const role = at?.id === it.id ? at.role : undefined;
    if (action.kind === 'iterate-show') return showResult(this, it, role === 'worker' ? tIterate(locale, 'show.withheld') : undefined);
    if (role === 'worker') throw new Error(tIterate(locale, action.kind === 'iterate-jobs' ? 'refuse.role.jobs' : 'refuse.role.reader'));
    if (action.kind === 'iterate-jobs') return this.jobs(it, action);
    return action.kind === 'iterate-page' ? pageResult(this, it, role === 'main' || role === 'pick' ? role : undefined) : recordsResult(this, it, action);
  }

  private jobs(it: Iteration, { id, n }: { id?: string; n?: number }): IterateTextResult {
    const o = { ...this.listOptions(it), ...(id !== undefined ? { id } : {}) };
    if (n === undefined) return { text: jobsText(it.entries, o) };
    const entry = it.entries.find((e) => e.n === n);
    if (!entry) throw new Error(tIterate(o.locale, 'refuse.entry.gone', { n }));
    return { text: jobText(entry, it.entries, o) };
  }

  /** What each job on the list waits for goes by this, on the page and in what the agents are told alike. */
  listFacts(it: Iteration): ListOptions['facts'] {
    return waitFacts(it, this.deps.clock.now(), maxTime(this.quotaUntil(it, 'worker'), this.quota.holdForNew(it, 'worker')), this.deps.tz, this.quotaNear(it));
  }

  /** How the list of jobs is told of, with what each waits for as things stand now. */
  private listOptions(it: Iteration): Omit<ListOptions, 'id'> {
    return { facts: this.listFacts(it), verify: it.settings.verify, branch: it.project.branch, locale: localeOf(this.deps.config), tz: this.deps.tz, routines: routinesOf(it, this.deps.tz, this.deps.clock.now()) };
  }

  // ── doing what is due ──

  private async take(it: Iteration, step: DueStep): Promise<boolean> {
    if (step.do === 'pick' || step.do === 'begin') {
      this.dispatch(it.id, step.do === 'pick' ? { type: 'pick', ...(step.may ? { may: step.may } : {}) } : { type: 'begin', n: step.n });
      return true;
    }
    if (step.do === 'clear') {
      if (!this.clearing.has(it.id)) await this.clearChat(it.id, 'loop');
      return this.deps.store.get(it.id)?.chat !== 'clear';
    }
    if (step.do === 'seat') return this.seat(it);
    try {
      if (step.do === 'send') return await this.sendClaimed(it, step);
      if (step.do === 'prepare') await this.inCopy(it.id, copyDir('work', lineNo(jobOf(it, step.n))), step.gen, (signal) => this.prepare(it, step, signal));
      else await this.inMerge(it.id, step.gen, (signal) => this.merge(it, step, signal));
      return true;
    } catch (e) {
      if (this.held) return false;
      if (e instanceof ForeignCommits || e instanceof CalledOff) return true;
      // Not counted as trouble: the sweep takes it up once the machine is back.
      if (this.offline(it)) return false;
      const note = messageOf(e);
      console.warn(`[iterate] ${it.id}: ${step.do} did not go through: ${note}`);
      this.dispatch(it.id, { type: 'trouble', gen: step.gen, note });
      return true;
    }
  }

  private async sendClaimed(it: Iteration, step: Extract<DueStep, { do: 'send' }>): Promise<boolean> {
    if (!this.quota.tryClaim(it, step.role, step.n, step.gen)) return false;
    try {
      await this.send(it, step);
    } finally {
      const fresh = this.deps.store.get(it.id);
      if (!fresh || owedAt(fresh, step.gen)?.turn?.sent !== true) this.quota.abortClaim(it.id, step.role, step.n, step.gen);
    }
    return true;
  }

  /** The main topic in the project, though no jobs are picked yet. The sweep tries it again; the person can talk there meanwhile as in any topic. */
  private async seat(it: Iteration): Promise<boolean> {
    const who = this.resolve(it, 'main');
    if (!who.ok) {
      this.dispatch(it.id, { type: 'problem', why: 'agent', note: this.resolveText(who, it, 'main') });
      return true;
    }
    try {
      const copies = this.siteOf(it);
      await this.inCopy(it.id, 'main', undefined, async (signal) => {
        await this.showMain(it, copies, signal);
        await copies.writePage('direction.md', it.direction.text);
        await this.seatMain(it.id, who.value);
      });
      return true;
    } catch (e) {
      if (!this.held && !(e instanceof ForeignCommits) && !(e instanceof CalledOff) && !this.offline(it)) console.warn(`[iterate] ${it.id}: the main agent could not be put in the project yet: ${messageOf(e)}`);
      return false;
    }
  }

  /** Nothing has moved on since a step was handed out with this `gen`. */
  private isDue(id: string, gen: number): boolean {
    const it = this.deps.store.get(id);
    return it !== undefined && owedAt(it, gen) !== undefined;
  }

  /** One at a time in each copy; called off when what is due changes under it, or did while it waited. */
  private inCopy<T>(id: string, copy: string, gen: number | undefined, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const key = `${id}/${copy}`;
    return this.inTurn(key, async () => {
      // The wait can be as long as the project's checks take.
      if (this.held || this.removing.has(id) || (gen !== undefined && !this.isDue(id, gen))) throw new CalledOff();
      const ctl = new AbortController();
      this.aborts.set(key, { id, ctl, ...(gen !== undefined ? { gen } : {}) });
      try {
        return await fn(ctl.signal);
      } finally {
        this.aborts.delete(key);
      }
    });
  }

  /** The copy that jobs are put in from, once no other iteration puts any into the project. */
  private inMerge<T>(id: string, gen: number | undefined, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return this.inCopy(id, 'merge', gen, (signal) => this.inProject(id, signal, () => fn(signal)));
  }

  /**
   * One merge at a time into a project, whichever of its iterations it is for, in the order they come. Beside each
   * other, whoever is second finds the branch moved on and has all its checks run again. Called off while it waits, it
   * leaves at once.
   */
  private inProject<T>(id: string, signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
    const { project } = this.deps.store.get(id)!;
    const key = `project/${project.host}:${project.dir}`;
    return new Promise<T>((resolve, reject) => {
      const leave = (): void => {
        this.waits(id, false);
        reject(new CalledOff());
      };
      signal.addEventListener('abort', leave, { once: true });
      this.waits(id, this.locks.has(key));
      this.inTurn(key, async () => {
        if (signal.aborted) return;
        signal.removeEventListener('abort', leave);
        this.waits(id, false);
        if (this.held) throw new CalledOff();
        resolve(await fn());
      }).catch(reject);
    });
  }

  private waits(id: string, on: boolean): void {
    if (this.queued.has(id) === on) return;
    if (on) this.queued.add(id);
    else this.queued.delete(id);
    this.notify();
  }

  waitsToMerge(id: string): boolean {
    return this.queued.has(id);
  }

  isTopicRunning(it: Iteration, thread: string): boolean {
    const main = it.topics.main;
    if (!main) return false;
    const key = this.deps.registry.conversationAt(it.platform, { channel: main.channel, thread })?.key;
    return key !== undefined && this.deps.registry.isBusy(key);
  }

  private inTurn<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.locks.get(key) ?? Promise.resolve()).catch(() => undefined).then(fn);
    this.locks.set(key, run);
    void run
      .catch(() => undefined)
      .finally(() => {
        if (this.locks.get(key) === run) this.locks.delete(key);
      });
    return run;
  }

  /** The project's latest commit, on record; pauses when somebody went around the program. One look at a time: a second one beside it would find the same again. */
  private sync(id: string): Promise<string> {
    return this.inTurn(`${id}/project`, async () => {
      const it = this.deps.store.get(id);
      if (!it) throw new CalledOff();
      if (inPlace(it)) return '';
      const ours = [...goingIn(it), ...it.recent.flatMap((r) => (r.outcome === 'landed' && r.commit ? [r.commit] : []))];
      const { sha, foreign } = await this.copiesOf(it).sync(it.mainSha, ours, this.besideOf(it));
      this.synced.set(id, this.deps.clock.now());
      // On record before the pause: going on again must not stop at the same commits.
      if (sha !== it.mainSha) this.dispatch(id, { type: 'main', sha });
      if (!foreign.length) return sha;
      this.dispatch(id, { type: 'problem', why: 'foreign', note: foreign.join('\n') });
      throw new ForeignCommits();
    });
  }

  /** What the gateway merges for the other iterations of this project, those that are over among them. */
  private besideOf(it: Iteration): Beside {
    const { store } = this.deps;
    const others = store.list().filter((o) => o.id !== it.id && o.project.host === it.project.host && o.project.dir === it.project.dir);
    return { merges: others.flatMap((o) => store.records(o.id).flatMap((r) => r.landed ?? [])), jobs: others.flatMap(goingIn) };
  }

  /**
   * The jobs on the list, and what is kept of each for the person: its commit, from when that is checked, or merged without a
   * check, until it is over. Of one that is done over without them it is the one that passed, until another has.
   */
  private resultsOf(id: string): Array<{ n: number; commit?: string; check?: number }> {
    const it = this.deps.store.get(id);
    return (it?.entries ?? []).map((e) => {
      const phase = lineOf(it!, e.n)?.phase;
      const commit = phase !== 'merge' && e.passed ? e.passed.commit : e.shelf || phase === 'check' || phase === 'merge' ? e.commit : undefined;
      return { n: e.n, ...(commit ? { commit } : {}), ...(phase === 'check' ? { check: e.checks } : {}) };
    });
  }

  /** Once for each iteration and process: one that rests or is over does not look at its project, and may have results only an older version kept. */
  private keepOnce(it: Iteration): void {
    if (inPlace(it) || this.held || this.lookedAt.has(it.id) || this.offline(it) || this.deps.machine(it.project.host) === undefined) return;
    this.lookedAt.add(it.id);
    if (!this.resultsOf(it.id).some((j) => j.commit !== undefined)) return;
    this.inTurn(`${it.id}/project`, () => this.copiesOf(it).keepResults()).catch((e) => {
      this.lookedAt.delete(it.id);
      if (!(e instanceof CalledOff)) console.warn(`[iterate] ${it.id}: what waits could not be kept: ${messageOf(e)}`);
    });
  }

  /** A job with a result is off the list. Where this does not get through, the next look at the project does it. */
  private letResultsGo(id: string): void {
    const it = this.deps.store.get(id);
    if (!it || inPlace(it) || this.held || this.offline(it) || this.deps.machine(it.project.host) === undefined) return;
    void this.copiesOf(it)
      .keepResults()
      .catch((e) => {
        if (!(e instanceof CalledOff)) console.warn(`[iterate] ${id}: results of jobs that are over could not be let go: ${messageOf(e)}`);
      });
  }

  private async prepare(it: Iteration, { gen, n }: { gen: number; n: number }, signal: AbortSignal): Promise<void> {
    const job = jobOf(it, n)!;
    if (!this.putDown(it.id, 'worker', lineNo(job))) throw new CalledOff();
    const main = await this.sync(it.id);
    await this.copiesOf(it).prepare(job, main, it.settings.setup, signal, lineNo(job));
    if (signal.aborted) throw new CalledOff();
    this.dispatch(it.id, { type: 'prepared', gen, base: main });
  }

  private async merge(it: Iteration, { gen, n }: { gen: number; n: number }, signal: AbortSignal): Promise<void> {
    const job = jobOf(it, n)!;
    this.dispatch(it.id, { type: 'merging', n: job.n, gen });
    const result = await this.mergeItem(it, job, true, signal, () => this.isDue(it.id, gen));
    this.dispatch(it.id, { type: 'merged', n: job.n, gen, result });
    if (result.kind === 'landed') this.behind.add(it.id);
    // Next in that copy, before another job is merged there.
    if (this.deps.store.get(it.id)?.after) void this.land(it.id);
    this.catchUp(it.id);
  }

  /** The main agent's copy at what has gone in, as soon as nobody is at work in it: it is asked about that next. */
  private catchUp(id: string): void {
    const idle = (): Iteration | undefined => {
      const it = this.deps.store.get(id);
      return it?.mainSha !== undefined && !this.held && !this.offline(it) && !this.busyAt(it, 'main') && !this.busyAt(it, 'pick') ? it : undefined;
    };
    if (!this.behind.has(id) || !idle()) return;
    this.inCopy(id, 'main', undefined, async (signal) => {
      // Whoever picks may have been shown it meanwhile, or be at work.
      const it = this.behind.has(id) ? idle() : undefined;
      if (!it) return;
      this.behind.delete(id);
      await this.copiesOf(it).showMain(it.mainSha!, it.settings.setup, signal);
    }).catch((e) => {
      if (!(e instanceof CalledOff)) console.warn(`[iterate] ${id}: the main agent's copy could not be brought up to date: ${messageOf(e)}`);
    });
  }

  /**
   * End an agent's process, of which nothing more is wanted: what it left running hangs under it, and
   * outlives it. `line`: whose, of a job's two. False while something goes on there, which is then the person's talk with it.
   */
  private putDown(id: string, role: Desk, line: 1 | FurtherLine = 1): boolean {
    const it = this.deps.store.get(id);
    if (!it) return true;
    const n = role === 'main' || role === 'pick' ? undefined : (onLine(it, line)?.n ?? 0);
    if (this.busy(it, role, n, line)) return false;
    const key = this.keyOf(it, role, n);
    for (const k of [...(key ? [key] : []), ...(role === 'main' ? [] : this.topics.former(it, role).filter((f) => f.line === line).map((f) => f.key))]) this.kill(k);
    return true;
  }

  private kill(key: ConversationId): void {
    // Nobody comes back to a session of a job that is over; one that is taken up again starts anew.
    if (this.deps.registry.killConversation(key) === 'unresumable' && !this.topics.sits(this.topics.of(key), key)) this.deps.registry.releaseScheduled(key);
  }

  /**
   * What jobs that are done leave behind: no agent stays in their topics, and those that do not wait
   * for the person go off the list. Asked again until all of it is done: a turn the person began there
   * is let finish, and a topic somebody has open stays until they left.
   */
  private clearAway(id: string): void {
    const it = this.deps.store.get(id);
    if (!it || this.stopped || this.removing.has(id)) return;
    if (!this.offline(it)) for (const { key } of this.topics.former(it)) this.endIn(key);
    if (this.held) return;
    this.dropLines(id);
    for (const at of this.topics.stray(it)) this.takeOff(it, at);
    const off = (it.gone ?? []).filter((g) => this.takeOff(it, g.at)).map((g) => g.at);
    if (!off.length) return;
    console.log(`[iterate] ${id}: nobody works on their jobs any more, taken off the list: ${off.map((a) => a.thread).join(', ')}`);
    this.dispatch(id, { type: 'cleared', topics: off });
  }

  private endIn(key: ConversationId): void {
    const { registry } = this.deps;
    // Nobody sees a question in a topic that is off their list, and what is tried again would be tried in vain.
    if (registry.isAsking(key) || (!registry.isBusy(key) && registry.activityOf(key)?.retry)) registry.stopWithPending(key, 'its job is over');
    if (!this.turning(key)) this.kill(key);
  }

  /** Take a topic off the list, and before it what was opened under it: left behind, that would be nobody's sub-agent. False: not yet. */
  private takeOff(it: Iteration, at: ConversationAddress): boolean {
    const tree = this.deps.platforms.get(it.platform)?.topics;
    const key = this.topics.keyAt(it, at);
    if (tree?.hasThread(at)) {
      for (const child of tree.childrenOf(at)) if (!this.takeOff(it, child)) return false;
      if (key && (this.turning(key) || this.deps.backgroundOf({ key, platform: it.platform, address: at }))) return false;
      if (!tree.retireThread?.(at)) return false;
    }
    if (key) this.forgetConversation(key);
    return true;
  }

  private forgetConversation(key: ConversationId): void {
    if ([...this.lastRan.values()].includes(key)) {
      this.kept.add(key);
      return;
    }
    this.kept.delete(key);
    this.seen.delete(key);
    this.background.delete(key);
    this.deps.registry.releaseScheduled(key);
  }

  /** End the process of an agent whose part is over, now rather than before its next one: that can be days away. What it left running is told of. */
  private tidy(id: string, role: JobRole, line: 1 | FurtherLine, tries = 10): void {
    const again = (): void => {
      // A turn that was stopped takes a moment to unwind; past that it is the person talking there.
      if (tries > 0 && !this.stopped) this.deps.clock.schedule(() => this.tidy(id, role, line, tries - 1), SETTLE_MS);
    };
    const name = role === 'worker' ? 'work' : 'check';
    this.inCopy(id, copyDir(name, line), undefined, async () => {
      const it = this.deps.store.get(id);
      // Already on its next piece of work, which began by clearing the last one away.
      if (!it || this.offline(it)) return;
      const job = onLine(it, line);
      const phase = lineOf(it, job?.n)?.phase;
      if (role === 'worker' ? phase === 'prepare' || phase === 'work' : phase === 'check') return;
      if (!this.putDown(id, role, line)) return again();
      if (inPlace(it)) return;
      const copies = this.copiesOf(it);
      await copies.tellStrays(name, line);
      if (!job) await copies.leave(name, line);
    }).catch((e) => {
      if (!(e instanceof CalledOff)) console.warn(`[iterate] ${id}: the ${role} could not be cleared away: ${messageOf(e)}`);
    });
  }

  /**
   * The copies of lines there are no more of, once nobody is at work in them. Asked again until they are gone, and once
   * by each gateway process, for the one before may have gone away in between.
   */
  private dropLines(id: string): void {
    const it = this.deps.store.get(id);
    if (!it || inPlace(it) || !this.spare.has(id) || this.held || this.removing.has(id) || this.offline(it) || this.deps.machine(it.project.host) === undefined) return;
    this.spare.delete(id);
    const none = (now: Iteration | undefined, line: 1 | FurtherLine): boolean => now !== undefined && line > linesOf(now) && !onLine(now, line);
    for (const line of [2, 3] as const) {
      if (line <= linesOf(it)) continue;
      for (const role of ['worker', 'reviewer'] as const) {
        const copy = copyDir(role === 'worker' ? 'work' : 'check', line);
        this.inCopy(id, copy, undefined, async () => {
          const now = this.deps.store.get(id);
          if (!now || line <= linesOf(now)) return;
          if (none(now, line) && this.putDown(id, role, line)) await this.copiesOf(now).drop(copy);
          else this.spare.add(id);
        }).catch((e) => {
          this.spare.add(id);
          if (!(e instanceof CalledOff)) console.warn(`[iterate] ${id}: ${copy} could not be deleted: ${messageOf(e)}`);
        });
      }
    }
  }

  // ── what waits for the person ──

  /**
   * Whether that still goes onto the project's latest commit, each time there is another one: what does not goes back to
   * its worker by itself. No check is run for it. While nothing is begun nothing is taken off the shelf either.
   */
  private async checkShelf(id: string): Promise<void> {
    if (this.shelfChecks.has(id)) return;
    this.shelfChecks.add(id);
    try {
      while (await this.checkOne(id));
    } finally {
      this.shelfChecks.delete(id);
    }
  }

  /** True: look for another. */
  private async checkOne(id: string): Promise<boolean> {
    const it = this.deps.store.get(id);
    if (!it?.mainSha || it.status !== 'running' || closedUntil(it.settings.hours, this.deps.tz, this.deps.clock.now()) !== undefined || this.held || this.removing.has(id) || this.offline(it) || this.deps.machine(it.project.host) === undefined) return false;
    const { mainSha } = it;
    const known = (i: IterateEntry): string => `${id}/${i.n} ${i.commit}`;
    // One that is blocked is the person's to deal with already.
    const item = it.entries.find((i) => i.shelf === 'waiting' && i.commit !== undefined && this.fits.get(known(i)) !== mainSha);
    if (!item) return false;
    try {
      const copies = this.copiesOf(it);
      const found = (await copies.goesOnto(item, mainSha)) ? undefined : await this.inCopy(id, 'merge', undefined, () => copies.collides(item, mainSha));
      if (this.held) return false;
      this.fits.set(known(item), mainSha);
      if (!found) return true;
      console.log(`[iterate] ${id}: job ${item.n} waits for the person and does not go onto ${mainSha.slice(0, 9)} any more: ${found.files.join(', ')}`);
      this.dispatch(id, { type: 'collides', n: item.n, commit: item.commit!, ...found });
      this.poke(id);
      return true;
    } catch (e) {
      if (this.held || this.offline(it) || e instanceof CalledOff) return false;
      // It is found out when it is merged, as ever.
      this.fits.set(known(item), mainSha);
      console.warn(`[iterate] ${id}: whether job ${item.n} still goes onto ${mainSha.slice(0, 9)} could not be told: ${messageOf(e)}`);
      return true;
    }
  }

  /** What the person or others put in the project is found by the next step that needs its latest commit; where none does, by this. */
  private watchProject(it: Iteration): void {
    if (inPlace(it) || it.status !== 'running' || this.held || this.removing.has(it.id) || this.offline(it) || this.deps.machine(it.project.host) === undefined || !waitingItems(it).length) return;
    if (this.watching.has(it.id) || this.deps.clock.now() - (this.synced.get(it.id) ?? -Infinity) < ITERATE.shelfLookMs) return;
    this.watching.add(it.id);
    this.sync(it.id)
      .then(() => this.checkShelf(it.id))
      .catch((e) => {
        if (!(e instanceof ForeignCommits) && !(e instanceof CalledOff) && !this.offline(it)) console.warn(`[iterate] ${it.id}: the project could not be looked at: ${messageOf(e)}`);
      })
      .finally(() => this.watching.delete(it.id));
  }

  private mergeItem({ id }: Iteration, item: IterateEntry, onHand: boolean, signal: AbortSignal, wanted: () => boolean): Promise<MergeResult> {
    // As it is now: the wait for this can be as long as another iteration's checks take.
    const it = this.deps.store.get(id)!;
    return this.copiesOf(it).merge(item, {
      lands: (files, merged) => {
        const now = this.deps.store.get(id) ?? it;
        return landHold(now, { ...item, files }, merged) ?? true;
      },
      setup: it.settings.setup,
      checks: it.settings.checks,
      onHand,
      line: lineNo(item),
      wanted,
      sync: () => this.sync(it.id),
      signal,
    });
  }

  /** Jobs the person took, merged beside whatever the loop is doing, and then their command for that. */
  private async land(id: string): Promise<void> {
    if (this.landing.has(id)) return;
    this.landing.add(id);
    try {
      while ((await this.landOne(id)) || (await this.runAfter(id)));
      this.catchUp(id);
      void this.checkShelf(id);
    } catch (e) {
      console.error(`[iterate] ${id}: landing:`, messageOf(e));
    } finally {
      this.landing.delete(id);
    }
  }

  /** The next one, if there is one and nothing is in its way. True: look for another. */
  private async landOne(id: string): Promise<boolean> {
    const it = this.deps.store.get(id);
    const item = it && !this.held ? landingOf(it, { offline: this.offline(it) }) : undefined;
    if (!it || !item) return false;
    const last = this.landTries.get(id);
    const tried = last?.n === item.n ? last : { n: item.n, fails: 0, at: 0 };
    const early = tried.at - this.deps.clock.now();
    if (early > 0) return this.landLater(id, early);
    const still = (): boolean => this.deps.store.get(id)?.entries.some((i) => i.n === item.n && i.shelf === 'accepted') === true;
    try {
      const result = await this.inMerge(id, undefined, (signal) => {
        this.dispatch(id, { type: 'merging', n: item.n });
        return this.mergeItem(it, item, false, signal, still);
      });
      this.landTries.delete(id);
      this.dispatch(id, { type: 'merged', n: item.n, result });
      if (result.kind === 'landed') this.behind.add(id);
      return true;
    } catch (e) {
      if (this.held || this.offline(it)) return false;
      if (e instanceof CalledOff || e instanceof ForeignCommits) return this.landLater(id, LAND_AGAIN_MS);
      const wait = ITERATE.retryMs[tried.fails];
      console.warn(`[iterate] ${id}: job ${item.n}, accepted, could not be merged: ${messageOf(e)}`);
      if (wait !== undefined) {
        this.landTries.set(id, { n: item.n, fails: tried.fails + 1, at: this.deps.clock.now() + wait });
        return this.landLater(id, wait);
      }
      this.landTries.delete(id);
      const note = tIterate(localeOf(this.deps.config), 'blocked.trouble', { why: messageOf(e) });
      this.dispatch(id, { type: 'merged', n: item.n, result: { kind: 'blocked', note } });
      return true;
    }
  }

  /** The person's command, once all they took is in: one run for all of it. True: look for another job. */
  private async runAfter(id: string): Promise<boolean> {
    const owed = (): Iteration | undefined => {
      const it = this.deps.store.get(id);
      return it && !this.held && afterOwed(it) ? it : undefined;
    };
    const early = (this.afterTries.get(id)?.at ?? 0) - this.deps.clock.now();
    const it = owed();
    if (!it || this.offline(it)) return false;
    if (early > 0) return this.landLater(id, early);
    let began = false;
    try {
      const run = await this.inMerge(id, undefined, (signal) => {
        const now = owed();
        if (!now) throw new CalledOff();
        const { sha, jobs } = now.after!;
        const begins = (): string => {
          // Installing took a while: another job may be on its way in by now, or the command be another one.
          const last = owed();
          if (!last || signal.aborted) throw new CalledOff();
          this.dispatch(id, { type: 'afterBegun' });
          // A gateway that came after this one would start it once more.
          if (!this.deps.store.holds(id)) throw new Error('its state could not be written to the disk');
          began = true;
          return last.settings.after!;
        };
        const env = { ITERATE_COMMIT: sha, ITERATE_JOBS: jobs.join(' ') };
        return this.copiesOf(now).after(sha, { begins, env, setup: now.settings.setup, main: now.mainSha ?? sha, signal });
      });
      this.afterEnds(id, run.ok, run.output);
      return true;
    } catch (e) {
      return this.afterFails(id, e, began);
    }
  }

  /**
   * Begun by the process before this one, which did not live to say what came of it: never again without the
   * person. It may go on without that process, and until it is over it is one that runs like any other.
   */
  private async afterLeft(it: Iteration, ran: number): Promise<void> {
    try {
      await this.inMerge(it.id, undefined, (signal) => this.copiesOf(it).afterLeft(ran + COMMAND_MS - this.deps.clock.now(), signal));
    } catch (e) {
      // The next process's to tell of, or `remove`'s.
      if (e instanceof CalledOff) return;
      console.warn(`[iterate] ${it.id}: the command that ran when the gateway went away could not be looked for: ${messageOf(e)}`);
    }
    this.afterEnds(it.id, false, tIterate(localeOf(this.deps.config), 'after.restart'));
  }

  private afterEnds(id: string, ok: boolean, note: string): void {
    this.afterTries.delete(id);
    if (!ok) console.warn(`[iterate] ${id}: the command that runs once work is in did not go through: ${note.slice(-500)}`);
    this.dispatch(id, { type: 'afterOver', ok, ...(note ? { note } : {}) });
    this.poke(id);
  }

  /** It got no result. Before it began that is tried again like a landing; after, nobody can say how far it got, and it is not. */
  private afterFails(id: string, e: unknown, began: boolean): boolean {
    const it = this.deps.store.get(id);
    // One that was cut off with this process is the next one's to tell of (`start`).
    if (!it || this.held || this.removing.has(id)) return false;
    const say = (key: 'after.lost' | 'after.notStarted'): string => tIterate(localeOf(this.deps.config), key, { why: messageOf(e) });
    if (it.after?.ran !== undefined) {
      this.afterEnds(id, false, say(began ? 'after.lost' : 'after.notStarted'));
      return true;
    }
    if (this.offline(it)) return false;
    // Called off by a job that is to go in first.
    if (e instanceof CalledOff) return shelfOf(it).some((i) => i.shelf === 'accepted') || this.landLater(id, LAND_AGAIN_MS);
    const fails = this.afterTries.get(id)?.fails ?? 0;
    const wait = ITERATE.retryMs[fails];
    if (wait === undefined) {
      this.afterEnds(id, false, say('after.notStarted'));
      return true;
    }
    console.warn(`[iterate] ${id}: the command that runs once work is in could not be started: ${messageOf(e)}`);
    this.afterTries.set(id, { fails: fails + 1, at: this.deps.clock.now() + wait });
    return this.landLater(id, wait);
  }

  private landLater(id: string, ms: number): false {
    this.wake(id, ms);
    return false;
  }

  // ── messages ──

  private async send(was: Iteration, step: SendStep): Promise<void> {
    const role = roleAt(step.role);
    const who = this.resolve(was, role);
    if (!who.ok) {
      const note = this.resolveText(who, was, role);
      // A draft cannot pause; it is given up like any other that does not get through.
      if (was.status === 'draft') throw new Error(note);
      this.dispatch(was.id, { type: 'problem', why: 'agent', note });
      return;
    }
    const copies = this.siteOf(was);
    const key = this.keyOf(was, step.role, step.n);
    // After somebody's /clear a reminder alone would mean nothing to it, and nothing at all in a topic that has to be opened.
    const lane: Lane = { who: who.value, fresh: step.fresh || !key || !this.topics.stands(was, step.role, step.n) || !this.deps.registry.hasSession(key) };
    const line = lineNo(jobOf(was, step.n ?? 0));
    const context = this.contextOf(was, copies, step.n);
    if (step.role === 'worker') return this.deliver(was.id, step, lane, { ...context, rules: await copies.workRules(jobOf(was, step.n)!, line) });
    if (step.role === 'reviewer') {
      if (!lane.fresh) return this.deliver(was.id, step, lane, context);
      const found = await this.inCopy(was.id, copyDir('check', line), step.gen, async (signal) => {
        if (!this.putDown(was.id, 'reviewer', line)) throw new CalledOff();
        return copies.check(jobOf(was, step.n)!, await this.sync(was.id), was.settings.setup, signal, line);
      });
      return this.deliver(was.id, step, lane, { ...context, ...found });
    }
    const opens = step.kind === 'opening' || step.kind === 'draft';
    const go = async (signal?: AbortSignal): Promise<void> => {
      if (signal && opens) await this.showMain(was, copies, signal);
      if (opens || lane.fresh) await copies.writePage('direction.md', was.direction.text);
      if (step.role === 'pick') await this.seatMain(was.id, lane.who);
      const oldPage = step.role === 'pick' && was.oldPage && (opens || lane.fresh) ? await this.oldPage(was) : undefined;
      await this.deliver(was.id, step, lane, context, oldPage);
    };
    // The copy it reads is not brought up to date (`catchUp`) between its being shown and its having its message.
    return opens || step.role === 'pick' ? this.inCopy(was.id, 'main', step.gen, go) : go();
  }

  /** The copy that is read, at the project's latest commit; as it is while the main agent reads it for the person, who may talk with it for long. */
  private async showMain(it: Iteration, copies: IterateSite, signal: AbortSignal): Promise<void> {
    const main = await this.sync(it.id);
    if (it.mainSince !== undefined && this.busyAt(this.deps.store.get(it.id) ?? it, 'main')) {
      console.log(`[iterate] ${it.id}: jobs are picked from ${copies.dir('main')} as it is, the main agent is at work in it`);
      return;
    }
    this.behind.delete(it.id);
    await copies.showMain(main, it.settings.setup, signal);
  }

  /** Nobody asks anything in the main topic once the direction is there; what the person writes there is still for the main agent, in the project. */
  private async seatMain(id: string, who: Lane['who']): Promise<void> {
    if (this.deps.store.get(id)?.mainSince !== undefined) return;
    await this.topics.open(this.deps.store.get(id)!, 'main');
    const now = this.deps.store.get(id);
    // Somebody wrote there meanwhile: their turn is not cut off.
    if (!now || this.busyAt(now, 'main') || this.busyAt(now, 'pick')) throw new CalledOff();
    await this.renew(this.dispatch(id, { type: 'clear' })!, 'main', who);
  }

  /** The conversation at a desk begins anew, with that desk's settings and in its copy. */
  private async renew(it: Iteration, desk: Desk, who: Lane['who'], n?: number): Promise<void> {
    const key = this.keyOf(it, desk, n)!;
    this.background.delete(key);
    await this.deps.registry.renewTask(key, {
      platform: it.platform,
      address: placeOf(it, desk, n)!,
      agentId: who.agent,
      cwd: this.cwdOf(it, desk, n),
      title: this.topics.nameOf(it, desk, n),
      ...(who.model ? { model: who.model } : {}),
      ...(who.effort ? { effort: who.effort } : {}),
    });
    this.dispatch(it.id, { type: 'renewed', role: desk, ...(n !== undefined ? { n } : {}) });
  }

  private cwdOf(it: Iteration, desk: Desk, n?: number): string {
    return this.siteOf(it).dir(desk === 'worker' ? 'work' : desk === 'reviewer' ? 'check' : 'main', lineNo(jobOf(it, n)));
  }

  /**
   * The status page of before there was a list, for whoever picks to boil down; undefined when there is nothing on
   * it. Not before all of it is in the copy that is kept: a failure here is tried again like any other.
   */
  private async oldPage(it: Iteration): Promise<string | undefined> {
    const { text, cut } = await this.siteOf(it).statusPage(OLD_PAGE_BYTES);
    if (cut) throw new Error(`${it.home}/status.md is too long to be kept a copy of; make it shorter`);
    if (it.oldPage === 'here') {
      this.deps.store.keepPage(it.id, text);
      this.dispatch(it.id, { type: 'kept', empty: !text.trim() });
    }
    return text.trim() ? text : undefined;
  }

  private contextOf(it: Iteration, copies: IterateSite, n: number | undefined): MessageContext {
    const item = jobOf(it, n);
    return {
      mainDir: copies.dir('main'),
      checkDir: copies.dir('check', lineNo(item)),
      evidenceDir: item ? copies.evidenceDir(item.n, item.checks) : '',
      itemBranch: item && !inPlace(it) ? this.copiesOf(it).branchOf(item.n) : '',
      rules: [],
      locale: localeOf(this.deps.config),
    };
  }

  /** The state, while this message is still the one due: getting everything ready for it took a while. */
  private stillDue(id: string, step: SendStep): Iteration {
    const it = this.deps.store.get(id);
    const active = it?.status === 'running' || it?.status === 'draft';
    const due = it && owedAt(it, step.gen)?.turn?.sent === false;
    if (!it || !active || !due || this.held) throw new CalledOff();
    return it;
  }

  /** The text for a step, after everything else the agent needs in a conversation that knows nothing, where it stands (`cwd`) above all. */
  private compose(it: Iteration, step: SendStep, fresh: boolean, context: MessageContext, cwd: string, oldPage?: string): string {
    const first: TurnKind = it.status === 'draft' ? 'draft' : 'opening';
    const kinds: TurnKind[] = fresh && !step.fresh ? [first, step.kind] : [step.kind];
    const here = fresh ? `${tIterate(context.locale, 'opening.here', { dir: cwd })}\n\n` : '';
    return here + kinds.map((kind) => this.textOf(it, { ...step, kind }, context, oldPage)).join('\n\n---\n\n');
  }

  private textOf(it: Iteration, { role, n, kind }: Pick<SendStep, 'role' | 'n' | 'kind'>, context: MessageContext, oldPage?: string): string {
    if (role !== 'pick') return messageFor(it, { role, n, kind }, context);
    return kind === 'nudge' ? pickNudge(turnOf(it, 'pick') ?? {}, context.locale, it) : pickMessage(this.contextFor(it, oldPage));
  }

  private contextFor(it: Iteration, oldPage?: string): PickContext {
    return pickContext(it, { ...this.listOptions(it), records: this.deps.store.records(it.id), ...(oldPage !== undefined ? { oldPage } : {}) });
  }

  /** What a message to the main agent shows of its page, in so far as it does so whole, is what it may write over next. */
  private showed(it: Iteration, { role, kind }: SendStep, oldPage: string | undefined): void {
    if (role !== 'main' && role !== 'pick') return;
    const page = it.page?.text ?? '';
    const all = role === 'pick' && kind !== 'nudge' ? shownPage({ page, ...(oldPage !== undefined ? { oldPage } : {}) }) : kind === 'draft' ? shownPage({ page }) : page;
    if (all !== undefined && all !== this.deps.store.get(it.id)?.pageSeen?.[role]) this.dispatch(it.id, { type: 'saw', text: all, by: role });
  }

  private async deliver(id: string, step: SendStep, lane: Lane, context: MessageContext, oldPage?: string): Promise<void> {
    const { role, n } = step;
    const { who } = lane;
    // Only now that everything is ready for it: whoever writes in a topic no agent was put in gets the default one, in its own directory.
    await this.topics.open(this.stillDue(id, step), role, n);
    let it = this.stillDue(id, step);
    const address = placeOf(it, role, n)!;
    const key = this.keyOf(it, role, n)!;
    // Somebody wrote there meanwhile: their turn is not cut off, and this waits for its end.
    if (this.busy(it, role, n, lineNo(jobOf(it, n ?? 0)))) throw new CalledOff();
    const locale = localeOf(this.deps.config);
    // With no wait up to the text: what comes on the list after this is not in it.
    if (role === 'pick' && lane.fresh) it = this.dispatch(id, { type: 'tell' }) ?? it;
    const text = this.compose(it, step, lane.fresh, context, this.cwdOf(it, role, n), oldPage);
    if (lane.fresh) {
      await this.renew(it, role, who, n);
      this.stillDue(id, step);
    }
    // On record before it goes out: the agent can be quicker with its page than the answer to this.
    this.showed(it, step, oldPage);
    const at = this.deps.clock.now();
    this.seen.set(key, { since: at });
    const ran = this.lastRan.get(`${id}/${role}`);
    this.lastRan.set(`${id}/${role}`, key);
    if (ran && this.kept.has(ran)) this.forgetConversation(ran);
    await this.deps.registry.handTo(key, it.platform, address, text, headerFor(it, step, locale));
    const now = this.deps.store.get(id);
    if (!now || !this.isDue(id, step.gen)) {
      // Called off while it was on its way.
      this.stopTurn(key, 'the iteration moved on');
      return;
    }
    this.dispatch(id, { type: 'sent', gen: step.gen, at });
    this.quota.probeSent(id, role, n, step.gen, at);
  }

  // ── topics ──

  private say(it: Iteration, say: Say): void {
    this.topics.post(it, sayText(it, say, localeOf(this.deps.config)));
  }

  private card(it: Iteration): void {
    if (this.held) return;
    const now = this.deps.clock.now();
    const day = cardDue(it, now, this.deps.tz);
    if (!day) return;
    const text = cardText(it, day, localeOf(this.deps.config));
    this.dispatch(it.id, { type: 'carded', day });
    if (text) this.topics.post(it, text);
    void this.prune(it, now).catch((e) => console.warn(`[iterate] ${it.id}: old evidence could not be deleted: ${messageOf(e)}`));
  }

  /** Once a day: the evidence of jobs that did not get in, after a month. */
  private prune(it: Iteration, now: number): Promise<void> {
    const old = new Set(
      this.deps.store
        .records(it.id)
        .filter((r) => r.outcome !== 'landed' && r.outcome !== 'waiting' && now - r.at > EVIDENCE_KEEP_MS)
        .map((r) => Number(r.key))
    );
    return pruneEvidence(this.evidenceAt(it.id), (n) => !old.has(n));
  }

  // ── the page's ──

  /** Stop the turns of a job that is called off, or without one all of an iteration that is over. */
  stopTurns(it: Iteration, { job, but }: { job?: number; but?: ConversationId } = {}): void {
    for (const { desk, n } of placesOf(it)) {
      const key = job === undefined || n === job ? this.keyOf(it, desk, n) : undefined;
      if (key && key !== but) this.stopTurn(key, 'stopped from the iteration page');
    }
  }

  /** Even with no turn running: a failed one may be about to be continued by itself (`hooks.turnFailed`). */
  private stopTurn(key: ConversationId, why: CallOffReason): void {
    this.deps.registry.stopWithPending(key, why);
    this.seen.delete(key);
  }

  /** Everything of it: its topics, its copies on the project's machine, its files here. What there could not be deleted, if anything. */
  async remove(it: Iteration): Promise<string | undefined> {
    const { id } = it;
    const over = this.dispatch(id, { type: 'end' }) ?? it;
    this.removing.add(id);
    try {
      for (const at of this.topics.every(over)) {
        const key = this.topics.keyAt(it, at);
        if (key) this.stopTurn(key, 'its iteration is deleted');
      }
      for (const a of this.aborts.values()) if (a.id === id) a.ctl.abort();
      await Promise.allSettled([...this.locks].filter(([key]) => key.startsWith(`${id}/`)).map(([, run]) => run));
      // Called off by that. Not told of once the rest is done: with the machine away that is a long wait, or comes to nothing.
      if (this.deps.store.get(id)?.after?.ran !== undefined) this.afterEnds(id, false, tIterate(localeOf(this.deps.config), 'after.deleted'));
      await this.letGo(this.deps.store.get(id) ?? over);
      let left: string | undefined;
      if (this.deps.machine(it.project.host)) left = await this.siteOf(it).remove();
      else console.warn(`[iterate] ${id}: no machine "${it.project.host}" is configured any more; ${it.home} stays there`);
      this.forget(it);
      return left;
    } finally {
      this.removing.delete(id);
    }
  }

  /** The agents, ended before the directories they work in are deleted: one still winding down would write into them. */
  private async letGo(it: Iteration): Promise<void> {
    const { registry } = this.deps;
    const keys = this.topics.every(it).flatMap((at) => this.topics.keyAt(it, at) ?? []);
    const until = Date.now() + UNWIND_MS;
    while (keys.some((k) => registry.isBusy(k)) && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
    for (const key of keys) registry.killConversation(key);
  }

  /** One that is deleted, or was never quite created: its topics and what is kept here. */
  forget(it: Iteration): void {
    const topics = this.topics.every(this.deps.store.get(it.id) ?? it);
    const tree = this.deps.platforms.get(it.platform)?.topics;
    this.pumps.get(it.id)?.timer?.cancel();
    this.pumps.delete(it.id);
    this.copies.delete(it.id);
    this.landTries.delete(it.id);
    this.behind.delete(it.id);
    this.spare.delete(it.id);
    this.synced.delete(it.id);
    for (const k of this.fits.keys()) if (k.startsWith(`${it.id}/`)) this.fits.delete(k);
    this.afterTries.delete(it.id);
    this.commanding.delete(it.id);
    this.lookedAt.delete(it.id);
    // Off the record first: a topic that goes is then nobody's, and nothing is opened in its place.
    this.deps.store.remove(it.id);
    this.topics.drop(it.id);
    this.quota.reconcileAll();
    for (const desk of DESKS) this.lastRan.delete(`${it.id}/${desk}`);
    // What hangs under another goes before that, or it would be left at the top of the list.
    for (const at of topics) if (tree?.hasThread(at)) tree.removeThread?.(at);
    this.notify();
  }
}

/** The notes of a verdict each with the job it was found with, as they go on the list. */
function withJob<T extends HandIn>(hand: T, item: IterateItem | undefined, locale: Locale): T {
  return hand.kind === 'verdict' && item ? { ...hand, notes: hand.notes.map((note) => foundIn(note, item, locale)) } : hand;
}

function maxTime(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.max(a, b);
}

/** The commits of the jobs the gateway is putting in, or is about to. */
const goingIn = (it: Iteration): string[] => it.entries.flatMap((e) => (e.commit && (e.shelf === 'accepted' || lineOf(it, e.n)?.phase === 'merge') ? [e.commit] : []));

/** What a job that is handed in says is to be done. */
const textIn = (hand: HandIn): string => (hand.kind === 'next' ? hand.what : hand.kind === 'add' ? (hand.job?.what ?? hand.text ?? '') : '');

function messageOf(e: unknown): string {
  return scrub(e instanceof Error ? e.message : String(e));
}
