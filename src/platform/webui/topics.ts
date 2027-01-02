/**
 * The web UI's topics: the list of parallel conversations the page can switch between.
 *
 * Modelled on a Telegram forum / a Feishu topic group — each topic is a lane on the one
 * channel, so each is its own conversation with its own agent session and its own
 * harness-generated name (see `room.ts` for the addressing, and `index.ts` for why the lane
 * rather than a separate channel).
 *
 * ── Why this is persisted, and why it is a file of its own ───────────────────
 * Losing this list is not "the page looks empty after a restart". The daemon's
 * `conversations.json` still holds the agent binding and the per-agent session id under
 * `<instance>#main#<topic id>`, so every one of those contexts would still be alive — just
 * unreachable, because nothing would know the ids any more.
 *
 * It duplicates one field the daemon already stores: `ConversationStore.conversationTitle`
 * keeps a title too. That duplication is forced by the layering rather than chosen —
 * `platform/` may not import `daemon/` — and the two answer different questions. The daemon's
 * is "what is this conversation called", and it does not exist until a turn has run; this one
 * is "which rooms does the page have", and a topic created a second ago with nothing said in
 * it has to be in it. Do not try to merge them.
 *
 * Write-through, by a temporary file and a rename, and never worth a crash: a file that cannot be
 * read is set aside and the list starts from what the transcripts can give back (`complete`,
 * `restore`). The one exception to write-through is `touch`, which is gathered for
 * `TOUCH_WRITE_MS` — see there.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { DEFAULT_WEBUI_MAX_TOPICS } from '../../config/platform-schemas.js';
import type { TopicStage, TurnOutcome } from '../../types.js';
import type { ManagedTopicMeta } from '../workbench.js';
import { pruneDamagedCopies } from '../state-file.js';

/** One topic, as the page lists it. */
export interface Topic {
  id: string;
  /** Empty until something names it — the first message seeds it, the harness replaces it. */
  title: string;
  /** Epoch ms of the last message either way; the switcher orders by it. */
  lastAt: number;
  /**
   * The id of the newest event this topic has, in the same shape the stream numbers events with
   * and `TopicSnapshot.last` reports: `<topic>.<run>.<seq>`.
   *
   * It exists because `lastAt` is not a version: that moves only when something is POSTED, so a
   * reply edited after it was sent — the last thing said in a topic, changed once more — leaves
   * `lastAt` exactly where it was, and a page comparing a cached copy against it cannot tell that
   * the copy is stale. Set by `topicList()` on every row, never persisted: it names this
   * process's numbering, which a restart starts over. `0` for a topic no event has been emitted
   * in since this process began, which is the same position a sync of that room would carry.
   */
  last?: string;
  /**
   * The operator starred it: never given up to make room, and spared by "Clear all topics".
   *
   * Persisted, unlike every flag below it, because it is the operator's decision rather than a
   * reading of the daemon — and written only when true, so the file of someone who never stars
   * anything is byte-for-byte what it was before this existed. Starring is the ONLY way to keep a
   * quiet topic past the cap; see `evictable` for everything else that holds one.
   */
  starred?: boolean;
  /**
   * True while the agent is working in this topic: a turn, or background work reporting in after
   * one. Both hold the typing indicator, which is what this is read from (see daemon TurnRunner).
   */
  running?: boolean;
  /**
   * When the run `running` describes began, by this server's clock — the row says how long a
   * working topic has been working, and nothing the daemon pushes carries a start.
   *
   * Set when `typing` goes on and cleared when it goes off, so it is only ever present alongside
   * `running: true`. Never persisted: a restart has no turn in progress to measure, and a stored
   * start would count from before it.
   */
  runningSince?: number;
  /**
   * A question is on screen here and nothing will move until it is answered.
   *
   * Derived from the room itself — a message still carrying live buttons — rather than asked of
   * the daemon, because that is both the same fact and the only one the page can act on: every
   * ask, elicitation round and menu is posted as buttons and retired by stripping them. Note that
   * `running` is usually true at the same time (the turn the question belongs to is still open,
   * typing and all), so a renderer that wants to say "waiting for you" has to check this FIRST.
   */
  asking?: boolean;
  /**
   * An agent child process is resident for this topic's conversation, whether or not a turn is
   * running. Derived like `running` and never persisted; absent when no daemon offered the
   * lookup (`WorkbenchHost.useLivenessLookup`), which is every platform but this one.
   *
   * The distinction it exists for: a turn ending does not end the agent, so "quiet for a minute
   * with its context in memory" and "reclaimed an hour ago, nothing left running" are the same
   * row without it — and they answer the next message very differently.
   */
  live?: boolean;
  /** Monotonic count of the messages posted into this topic that are news (unread.ts). */
  msgCount?: number;
  /**
   * A terminal pane is attached to this topic right now — some page has it open, minimized or
   * not. Derived like `running` and never persisted, and NOT the same claim as "a shell is
   * alive over there": the daemon only ever sees the connection (see `terminal-sessions.ts`),
   * so a session left running with every tab closed reports false here. Read it as "a page is
   * attached", which is what the switcher's marker says.
   */
  term?: boolean;
  /**
   * How many background tasks the agent reports still going here (AgentSession.backgroundTasks):
   * a background command, a monitor, a workflow. Derived like `running`, never persisted; absent at 0.
   */
  bg?: number;
  /**
   * Where this topic's conversation is working, when the daemon gave the adapter a way to ask
   * (`WorkbenchHost.useWorkdirLookup`). Both halves are sent because they answer different
   * questions: `name` is the project you recognise at a glance in a 240px column, and `path` is
   * the one that tells two checkouts of the same name apart, so the page hangs it off the title
   * attribute. Derived on every render like `running` and `msgCount` — never persisted, because
   * the daemon's answer is the only true one and a stale copy of it would outlive a `/cd`.
   *
   * `host` names the machine the directory is on (`ConversationWorkdir`), absent for the
   * gateway's own. It sits on this object rather than beside it because a path is only half an
   * address: two agents of one harness on two hosts both work in `workspace`.
   */
  dir?: { name: string; path: string; host?: string };
  /**
   * The agent bound to this topic's conversation and its harness (`ConversationWorkdir.agent`),
   * from the same lookup and on the same terms as `dir`: derived, never persisted, absent while no
   * agent is bound. The row's label is drawn from it rather than from the `[agent]` the title opens
   * with, which records who answered when the topic was named and is not rewritten by `/agent`.
   */
  agent?: { id: string; harness: string; canFork?: boolean; reconnect?: boolean };
  /**
   * The topic whose agent opened this one (`fleetherd task-new`, started once the operator confirmed
   * it — daemon/delegation.ts). The switcher nests it there, and the daemon reads it back to know
   * whom to tell when this topic's agent finishes (`TopicTree.parentOf`), so this field is the
   * one record of the relation. Persisted, and dropped when the parent goes — deleted, evicted or
   * swept — so a child is never nested under nothing, and keeps its work as a topic of its own.
   */
  parent?: string;
  /**
   * The topic this one was forked from (`/fork`): its agent session began as a copy of that topic's,
   * taken at the end of turn `forkTurn`. The switcher draws it right after its source with a fork
   * mark, and the topic's own page says where it came from. NOT `parent`: a fork is the person's own
   * conversation, so it is never nested under, reported to or stopped from its source, even when the
   * source is a sub-agent's topic. Persisted, and dropped with `forkTurn` when the source goes, as
   * `parent` is — the line would otherwise point at a topic that is not there.
   */
  forkOf?: string;
  /** The source's last turn when it was forked (`forkOf`); absent when the library could not say. */
  forkTurn?: number;
  /**
   * Opened by a scheduled task's new-session run, not by the person (`createThread`'s `scheduled`
   * option). Persisted, because it is what keeps such a topic out of the switcher on every later
   * reload — the title is not a record: it is editable, and a run can be renamed.
   *
   * The page leaves these out of the topic list, but for one that waits for the person, and draws
   * them in the scheduled panel's Sessions tab. They are still ordinary conversations in every other
   * way: the daemon binds an agent to them, they count towards `MAX_TOPICS`, and they are evicted by
   * age like anything else.
   */
  scheduled?: boolean;
  /**
   * The scheduled task whose run opened it (`createThread`'s `task`), beside `scheduled`. Persisted:
   * it is how the task's page lists every session the task opened, where the task's own run history
   * keeps only the last twenty runs — an hourly daily-session task would show one day of topics.
   * Absent on topics opened before it was recorded; the page still finds those through the runs.
   */
  task?: string;
  /**
   * With `scheduled`: a run nobody was told of (`createThread`'s `quiet`), and nothing in it was news
   * since (`heard`). Such a topic is the first to make room for another (`WebRoom.makeRoom`), and the
   * Sessions list folds it. Persisted: after a restart it would otherwise read as a run like any.
   */
  quiet?: boolean;
  /**
   * With `scheduled`: whether the person ever said anything here. Kept on the row because the transcript
   * forgets: it holds the last thousand messages, and a daily run has more. Absent on a row from before it
   * was recorded until the transcript settles it (`settleSpoken`), and what that cannot tell counts as yes.
   */
  spoken?: boolean;
  /**
   * When the operator last looked at this topic, by this server's clock (`api/seen`). Persisted:
   * "you have not read this reply" has to survive the restart that an update is.
   */
  seenAt?: number;
  /** How its last turn ended, as the daemon pushed it (TopicActivity.outcome). Persisted, for the same reason. */
  outcome?: TurnOutcome;
  /**
   * A later run of its task failed too. The page's topic list shows the failures of a task as one row,
   * the last, and this keeps an earlier one from taking its place once that was read, gone on with or
   * deleted. Goes with `outcome`, and persisted like it.
   */
  laterFailed?: boolean;
  /**
   * The last reply asked for a go-ahead (core/decision.ts), and the sentence saying for what. Goes
   * with `outcome`: a new turn drops both. Persisted, and dropped by nothing the person merely reads.
   */
  proposal?: { line?: string };
  /** The words a go-ahead can be given in here, one button each. Derived, and only while `stage` is `decide`. */
  decide?: string[];
  /** An automatic continue is scheduled (TopicActivity.retry). Not persisted: the timer dies with the daemon. */
  retry?: { attempt: number; max: number; at: number };
  /**
   * Where it stands for the operator (core/topic-stage.ts) and the line that goes with it — derived on
   * every list, never persisted. The page's "Needs you" list is the topics whose stage needs a person.
   */
  stage?: TopicStage;
  line?: string;
  /** `permission` when what it waits on is leave to run something: `line` is then that command. */
  asks?: 'permission';
  /** Gateway-plugin ownership & pin metadata (`WorkbenchHost.useManagedTopicLookup`). Derived, never persisted. */
  managed?: ManagedTopicMeta;
}

/**
 * Ceiling on concurrent topics.
 *
 * `create` still refuses past it; what changed is that the caller makes room first (`evictable`,
 * driven from `WebRoom.createTopic`). It used to be a refusal and nothing else, on the grounds
 * that dropping the oldest topic orphans its agent session the way losing this file would. That
 * held up in theory and failed in use: two weeks of ordinary work (plus a topic per new-session
 * scheduled run) reached the limit, after which the + button did nothing at all — the 409 never reached
 * the screen — and every scheduled run fell back to posting into the chat. What orphaning costs
 * is the same as the × costs, which people press all the time; a topic worth keeping is starred.
 *
 * The switcher finds topics by pin, star and "needs you" ordering rather than raw glance scan,
 * so the ceiling only exists to prevent unbounded growth. Raised to 200 (2026-11-05).
 */
export const MAX_TOPICS = DEFAULT_WEBUI_MAX_TOPICS;

/** How many runs nobody was told of or opened one task keeps a topic for; the task's own record of them is longer. */
export const QUIET_KEPT = 30;

/** How much of a first message becomes the placeholder name before the harness names it. */
const SEED_CHARS = 32;

/**
 * How long a `touch` waits before the list is written.
 *
 * `touch` runs on every message posted into any topic (`WebRoom.post`), and the write is the whole
 * file, synchronously: with 200 topics that was most of what a post cost (median 1.6 ms, p95 6 ms,
 * measured 2026-11-07), several times a second while a reply streams. What it records is only the
 * switcher's order, so it is gathered instead: the first touch arms the write and later ones ride
 * along. Everything else still writes at once — a topic created, deleted, swept or starred is a
 * decision whose loss a restart would show — and any of those writes carries a pending touch with
 * it. `save()` writes what is pending on the way out; a crash costs at most this much ordering.
 */
const TOUCH_WRITE_MS = 1_000;

export class TopicStore {
  private readonly topics = new Map<string, Topic>();
  /** A touch waiting to be written; see `TOUCH_WRITE_MS`. */
  private touched: NodeJS.Timeout | null = null;
  readonly maxTopics: number;
  /**
   * Whether a topic missing from this list is one that was deleted. False when the file was absent or
   * unreadable at this start, and for as long as a copy an earlier start set aside is still beside it.
   * While false, nothing on disk may be removed because no topic here names it (`WebRoom.useTranscripts`,
   * `useDownloads`): one unreadable list used to delete every transcript and upload at the next start.
   */
  readonly complete: boolean;
  /** `complete` is false because a list was there and was lost, not because this is a first start. */
  private readonly damaged: boolean;
  /** The file could not be read and could not be set aside either: writing would destroy it, so nothing does. */
  private unmoved = false;

  constructor(
    private readonly file: string,
    maxTopics = MAX_TOPICS
  ) {
    this.maxTopics = maxTopics;
    const read = readTopics(this.file);
    for (const topic of read.topics) this.topics.set(topic.id, topic);
    const earlier = damagedCopies(this.file);
    this.damaged = read.damage !== undefined || earlier.length > 0;
    this.complete = !read.missing && !this.damaged;
    if (read.damage !== undefined) this.setAside(read.damage);
    else if (earlier.length > 0) {
      console.warn(
        `[webui] ${earlier.join(', ')} is still beside the topic list: until it is removed, no transcript or upload is ` +
          `cleared away at start (docs/web-ui.md, "If the topic list cannot be read")`
      );
    }
    this.orphan();
    this.adoptScheduledRuns();
    if (this.passFailures()) this.flush();
  }

  /** Move the unreadable file out of the way of the next write. False when it is still there. */
  private setAside(damage: string): boolean {
    const kept = `${this.file}${DAMAGED}${new Date().toISOString().replace(/[:.]/g, '-')}`;
    const tried = this.unmoved;
    try {
      fs.renameSync(this.file, kept);
      this.unmoved = false;
      console.error(
        `[webui] could not read the topic list ${this.file} (${damage}); kept it as ${kept}. No transcript or upload was ` +
          `removed. To repair it, see "If the topic list cannot be read" in docs/web-ui.md`
      );
      pruneDamagedCopies(this.file);
    } catch (e) {
      this.unmoved = true;
      if (!tried) {
        console.error(
          `[webui] could not read the topic list ${this.file} (${damage}), nor move it aside (${e instanceof Error ? e.message : e}); ` +
            `leaving it as it is, so no change to the topic list is saved. No transcript or upload was removed`
        );
      }
    }
    return !this.unmoved;
  }

  /**
   * Put back a row for each topic whose transcript is on disk and whose row this start did not have
   * (`complete`). Only the id, the order and a name from the first thing said can be told from a
   * transcript; the star, the parent and the scheduled mark went with the file. Returns how many.
   */
  restore(kept: Iterable<{ id: string; lastAt: number; said: readonly string[] }>): number {
    let added = 0;
    for (const { id, lastAt, said } of kept) {
      if (!TOPIC_ID.test(id)) continue;
      const held = this.topics.get(id);
      if (!held) added += 1;
      // A row whose own fields were unreadable reads as '' and 0 (`toTopic`), and is filled in too.
      const title = held?.title || said.map(seedTitle).find((t) => t) || '';
      this.topics.set(id, { ...held, id, title, lastAt: held?.lastAt || lastAt });
    }
    this.flush();
    return added;
  }

  /**
   * Recognise the scheduled runs a file written before `Topic.scheduled` existed cannot mark.
   *
   * `openScheduledConversation` names a run `[agent] ⏰ <task> · <time>` and records that title
   * as the conversation's own, so the automatic namer never replaces it (conversation.ts). That
   * makes the title a reliable one-time trace for those topics; from this start on the flag is
   * what the page reads. A topic renamed with `/title` before the upgrade is missed — nothing
   * here can tell it from a conversation the person named themselves, and guessing from a clock
   * glyph anywhere else in the name would move ordinary topics out of the switcher.
   */
  private adoptScheduledRuns(): void {
    let changed = false;
    for (const topic of this.topics.values()) {
      if (topic.scheduled || !/^\[[^\]]+\]\s+⏰\s/.test(topic.title)) continue;
      topic.scheduled = true;
      changed = true;
    }
    if (changed) this.flush();
  }

  /** Most recently active first — the order the switcher reads in. */
  list(): Topic[] {
    return [...this.topics.values()].sort((a, b) => b.lastAt - a.lastAt);
  }

  get(id: string): Topic | undefined {
    return this.topics.get(id);
  }

  has(id: string): boolean {
    return this.topics.has(id);
  }

  /**
   * The topic a client should land on when it named none: the most recent, creating one if
   * this is a brand-new install. The page is never without a room to be in. Not a run nobody was
   * told of while there is another: a task due every minute would always be the most recent.
   */
  current(): Topic {
    const list = this.list();
    return list.find((t) => !t.quiet) ?? list[0] ?? this.create();
  }

  /**
   * Whether `create` would refuse, i.e. whether the caller has to make room first.
   *
   * Twice the ceiling while a damaged list is waiting to be repaired: its stars are lost here, so
   * giving up the oldest topic would delete exactly the ones the operator meant to keep.
   */
  full(): boolean {
    return this.topics.size >= (this.damaged ? this.maxTopics * 2 : this.maxTopics);
  }

  /**
   * The topic to give up to make room for a new one: the least recently active that is neither
   * starred nor claimed by `inUse`. Undefined when every topic is one or the other.
   *
   * Only CHOOSES — the caller deletes, because the caller also holds the topic's live state
   * (`WebRoom`'s room, its hold timer) and that has to go with it. `inUse` is the caller's for the
   * same reason: whether an agent is mid-turn, asking, resident, or the target of a scheduled task
   * is nothing this file can see. Starred is checked here rather than left to it, because it is
   * this file's own field and no caller should be able to forget it.
   */
  evictable(inUse: (topic: Topic) => boolean): Topic | undefined {
    let oldest: Topic | undefined;
    for (const topic of this.topics.values()) {
      if (topic.starred || (oldest && topic.lastAt >= oldest.lastAt)) continue;
      if (!inUse(topic)) oldest = topic;
    }
    return oldest;
  }

  create(
    title = '',
    parent?: string,
    opts: { scheduled?: boolean; task?: string; quiet?: boolean; forkOf?: string; forkTurn?: number } = {}
  ): Topic {
    if (this.full()) {
      throw new Error(`[webui] this instance already has ${this.maxTopics} topics; close one before opening another`);
    }
    // Hex, and never a character `formatAddress` gives meaning to: the id travels as the lane
    // half of `main/<id>`, which `parseAddress` splits on `/` and refuses to see twice.
    const topic: Topic = {
      id: randomBytes(4).toString('hex'),
      title,
      lastAt: Date.now(),
      ...(parent !== undefined && this.topics.has(parent) ? { parent } : {}),
      ...(opts.scheduled ? { scheduled: true } : {}),
      ...(opts.scheduled && opts.task !== undefined && TASK_ID.test(opts.task) ? { task: opts.task } : {}),
      ...(opts.scheduled ? { spoken: false, ...(opts.quiet ? { quiet: true } : {}) } : {}),
      ...forkFields(opts.forkOf !== undefined && this.topics.has(opts.forkOf) ? opts.forkOf : undefined, opts.forkTurn),
    };
    this.topics.set(topic.id, topic);
    this.flush();
    return topic;
  }

  /** The topics `id` opened (their `parent`), most recently active first. */
  children(id: string): Topic[] {
    return this.list().filter((t) => t.parent === id);
  }

  /** Record how a topic's last turn ended, whether it asked for a go-ahead, and any scheduled continue (not persisted). */
  setActivity(id: string, outcome: TurnOutcome | undefined, retry: Topic['retry'], proposal?: Topic['proposal']): boolean {
    const topic = this.topics.get(id);
    if (!topic) return false;
    const changed = JSON.stringify([topic.outcome, topic.proposal]) !== JSON.stringify([outcome, proposal]);
    if (proposal) topic.proposal = proposal;
    else delete topic.proposal;
    if (outcome) topic.outcome = outcome;
    else delete topic.outcome;
    if (retry) topic.retry = retry;
    else delete topic.retry;
    if (changed) delete topic.laterFailed;
    if (this.passFailures() || changed) this.flush();
    return true;
  }

  /** Marks every failed run but the last of its task (`Topic.laterFailed`); one still being retried has not failed yet. */
  private passFailures(): boolean {
    const last = new Map<string, { topic: Topic; at: number }>();
    let changed = false;
    const pass = (topic: Topic): void => {
      if (topic.laterFailed) return;
      topic.laterFailed = true;
      changed = true;
    };
    for (const topic of this.topics.values()) {
      const { task, outcome } = topic;
      if (task === undefined || outcome?.kind !== 'failed' || topic.retry) continue;
      const before = last.get(task);
      if (before && before.at > outcome.at) {
        pass(topic);
        continue;
      }
      if (before) pass(before.topic);
      last.set(task, { topic, at: outcome.at });
    }
    return changed;
  }

  /** Something in a topic is news, or the person's `own`: a quiet run is a topic like any from now on. */
  heard(id: string, own = false): boolean {
    const topic = this.topics.get(id);
    const first = own && topic?.scheduled === true && topic.spoken !== true;
    if (!topic || (!topic.quiet && !first)) return false;
    delete topic.quiet;
    if (first) topic.spoken = true;
    this.flush();
    return true;
  }

  /** `Topic.spoken` of the runs that do not say, from what `inTranscript` can tell: undefined leaves one as it is. */
  settleSpoken(inTranscript: (id: string) => boolean | undefined): void {
    let changed = false;
    for (const topic of this.topics.values()) {
      if (!topic.scheduled || topic.spoken !== undefined) continue;
      const spoken = inTranscript(topic.id);
      if (spoken === undefined) continue;
      topic.spoken = spoken;
      changed = true;
    }
    if (changed) this.flush();
  }

  /** The operator looked at a topic now (`at`, this server's clock). Never moves backwards. */
  markSeen(id: string, at: number): boolean {
    const topic = this.topics.get(id);
    if (!topic || (topic.seenAt ?? 0) >= at) return false;
    topic.seenAt = at;
    this.flush();
    return true;
  }

  /**
   * The operator put a proposal aside. `outcomeAt` names the turn that made it, so a tap that arrives
   * late never drops a newer one.
   */
  dropProposal(id: string, outcomeAt: number): boolean {
    const topic = this.topics.get(id);
    if (!topic?.proposal || topic.outcome?.at !== outcomeAt) return false;
    delete topic.proposal;
    this.flush();
    return true;
  }

  /** Name a topic. This is what `renameThread` lands on, i.e. what the harness decided. */
  rename(id: string, title: string): boolean {
    const topic = this.topics.get(id);
    if (!topic || !title.trim()) return false;
    topic.title = title.trim();
    this.flush();
    return true;
  }

  /** Star or unstar a topic. False when there is no such topic. */
  star(id: string, on: boolean): boolean {
    const topic = this.topics.get(id);
    if (!topic) return false;
    if (Boolean(topic.starred) === on) return true;
    if (on) topic.starred = true;
    else delete topic.starred;
    this.flush();
    return true;
  }

  /** Detach a sub-agent topic from its parent so it stands as a main topic. */
  promote(id: string): boolean {
    const topic = this.topics.get(id);
    if (!topic) return false;
    if (topic.parent === undefined) return true;
    delete topic.parent;
    this.flush();
    return true;
  }

  /** Nest an existing topic under `parentId` when both exist and are distinct. */
  reparent(id: string, parentId: string): boolean {
    if (!id || !parentId || id === parentId) return false;
    const topic = this.topics.get(id);
    if (!topic || !this.topics.has(parentId)) return false;
    if (topic.parent === parentId) return true;
    topic.parent = parentId;
    this.flush();
    return true;
  }

  /**
   * Delete a topic from the store and persist the list. The topics it opened stay, as topics of
   * their own: their work is not this one's to throw away, and the × on a parent is not a promise
   * about anything nested under it.
   */
  delete(id: string): boolean {
    const topic = this.topics.get(id);
    if (!topic) return false;
    this.topics.delete(id);
    this.orphan();
    this.flush();
    return true;
  }

  /**
   * Drop every `parent` and `forkOf` that names a topic no longer here — a fork's turn goes with its
   * source, since it numbers a turn of that topic. Does not persist; its callers do.
   */
  private orphan(): void {
    for (const t of this.topics.values()) {
      if (t.parent !== undefined && !this.topics.has(t.parent)) delete t.parent;
      if (t.forkOf !== undefined && !this.topics.has(t.forkOf)) {
        delete t.forkOf;
        delete t.forkTurn;
      }
    }
  }

  /**
   * Forget every topic that is neither starred nor `held`, in one write. Returns how many went.
   *
   * Starred ones stay because a star means "never clean this up", and the sweep is the most
   * thorough cleaning there is — one that also took the starred topics would make the star a
   * promise that holds against everything except the button labelled for it.
   *
   * Leaves the store EMPTY when nothing was starred rather than seeding a replacement: `current()`
   * already creates one when the list is empty, and having two places that decide "the page is
   * never without a room to be in" is how they come to disagree. Note what this does not reach —
   * the daemon's `conversations.json` still holds the agent binding and session id for every id
   * dropped here, exactly as `delete` leaves them. This clears the list, it does not end the
   * sessions.
   */
  clear(held: (id: string) => boolean = () => false): number {
    let gone = 0;
    for (const [id, topic] of this.topics) {
      if (topic.starred || held(id)) continue;
      this.topics.delete(id);
      gone += 1;
    }
    if (gone > 0) {
      this.orphan();
      this.flush();
    }
    return gone;
  }

  /**
   * Give an unnamed topic a placeholder from the first thing said in it.
   *
   * Without it a run of new topics reads as several identical blanks in the switcher, and the
   * harness's own name does not arrive until a turn has finished (and never at all when
   * `title.llm` is unconfigured). Only ever fills a blank — it must not overwrite a real name.
   *
   * Not from a slash command: `/agent oc2`, `/cd shop-api` and a bare `/cc` say what the topic is
   * set up WITH, not what it is about, and since a new topic's choice of agent is a tap that types
   * `/agent <id>` (2026-11-02), seeding from them named most new topics after a command. The next
   * thing said seeds it instead.
   */
  seed(id: string, text: string): boolean {
    const topic = this.topics.get(id);
    if (!topic || topic.title) return false;
    const title = seedTitle(text);
    if (!title) return false;
    topic.title = title;
    this.flush();
    return true;
  }

  /** Record activity, so the switcher's order means something. Written within `TOUCH_WRITE_MS`. */
  touch(id: string, at = Date.now()): void {
    const topic = this.topics.get(id);
    if (!topic || topic.lastAt === at) return;
    topic.lastAt = at;
    if (this.touched) return;
    this.touched = setTimeout(() => this.flush(false), TOUCH_WRITE_MS);
    // Never what keeps the process alive: `save()` is on the way out (WebRoom.dispose).
    this.touched.unref();
  }

  /** Write now whatever `touch` is still holding. The shutdown path; a no-op when nothing is. */
  save(): void {
    if (this.touched) this.flush();
  }

  /**
   * Write the whole list. `make` is false only for the write a touch arms, which does not create
   * the directory: the topic it records was written by `create` or read from this file, so the
   * directory was there, and one that has gone since was removed by someone — a test cleaning up
   * its temporary directory, every time, in practice. Recreating it a second later to hold one
   * file is not this timer's call; the next write of any other kind, or the exit write, puts the
   * whole list back.
   */
  private flush(make = true): void {
    // Every write is the whole list, so a touch still waiting goes out with this one.
    if (this.touched) clearTimeout(this.touched);
    this.touched = null;
    if (this.unmoved && !this.setAside('still unreadable')) return;
    const out: Record<string, Omit<Topic, 'id'>> = {};
    for (const [id, t] of this.topics) {
      out[id] = {
        title: t.title,
        lastAt: t.lastAt,
        ...(t.starred ? { starred: true } : {}),
        ...(t.scheduled ? runFields(t) : {}),
        ...(t.parent !== undefined ? { parent: t.parent } : {}),
        ...forkFields(t.forkOf, t.forkTurn),
        ...(t.seenAt !== undefined ? { seenAt: t.seenAt } : {}),
        ...endingFields(t.outcome, t.proposal, t.laterFailed),
      };
    }
    const tmp = `${this.file}.tmp`;
    try {
      if (make) fs.mkdirSync(dirOf(this.file), { recursive: true });
      // Renamed over once whole: written in place, a full disk or a kill leaves half a list. 0600 like
      // conversations.json, since titles are taken from what people wrote.
      fs.writeFileSync(tmp, JSON.stringify(out, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch (e) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* the next write goes over it */
      }
      if (!make && (e as NodeJS.ErrnoException).code === 'ENOENT') return;
      // Losing the write costs the topic list on the next restart, which is bad but survivable;
      // throwing here would take down the message that triggered it, which is worse.
      console.warn('[webui] could not save the topic list:', e instanceof Error ? e.message : e);
    }
  }
}

/**
 * A task id as the daemon makes them (`schedule-store.ts` TaskSchema). The page puts it into a
 * selector and an attribute, so a hand-edited file holding anything else drops the field.
 */
const TASK_ID = /^[a-z0-9]{4,16}$/;

/** A topic id as `create` makes them; a `parent` or `forkOf` in a hand-edited file holding anything else is dropped. */
const TOPIC_ID = /^[0-9a-f]{8}$/;

/** What a list that could not be read is renamed to, before the time it was. */
const DAMAGED = '.damaged-';

/** The copies `setAside` left beside `file`. */
function damagedCopies(file: string): string[] {
  try {
    return fs.readdirSync(dirOf(file)).filter((name) => name.startsWith(`${path.basename(file)}${DAMAGED}`));
  } catch {
    return [];
  }
}

/**
 * The rows of the list on disk. `damage` says why some or all of it could not be read — including a
 * row whose title or time is not one, which is kept with a default but has lost what the file said.
 */
function readTopics(file: string): { topics: Topic[]; missing?: true; damage?: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { topics: [], missing: true };
    return { topics: [], damage: e instanceof Error ? e.message : String(e) };
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { topics: [], damage: 'not a list of topics' };
  const topics: Topic[] = [];
  let bad = 0;
  for (const [id, value] of Object.entries(raw)) {
    const topic = toTopic(id, value);
    if (topic) topics.push(topic);
    const { title, lastAt } = (value ?? {}) as { title?: unknown; lastAt?: unknown };
    if (!topic || typeof title !== 'string' || typeof lastAt !== 'number') bad += 1;
  }
  return { topics, ...(bad > 0 ? { damage: `${bad} of its ${Object.keys(raw).length} rows malformed` } : {}) };
}

/** The placeholder name a message gives an unnamed topic, or '' when it gives none (`TopicStore.seed`). */
function seedTitle(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  if (!line || line.startsWith('/')) return '';
  return line.length > SEED_CHARS ? `${line.slice(0, SEED_CHARS)}…` : line;
}

function dirOf(file: string): string {
  const at = file.lastIndexOf('/');
  return at <= 0 ? '.' : file.slice(0, at);
}

/** Validate one persisted entry; anything malformed is dropped rather than trusted. */
function toTopic(id: string, value: unknown): Topic | undefined {
  if (!TOPIC_ID.test(id) || typeof value !== 'object' || value === null) return undefined;
  const rec = value as {
    title?: unknown;
    lastAt?: unknown;
    starred?: unknown;
    scheduled?: unknown;
    task?: unknown;
    quiet?: unknown;
    spoken?: unknown;
    parent?: unknown;
    forkOf?: unknown;
    forkTurn?: unknown;
    seenAt?: unknown;
    outcome?: unknown;
    proposal?: unknown;
    laterFailed?: unknown;
  };
  const title = typeof rec.title === 'string' ? rec.title : '';
  const lastAt = typeof rec.lastAt === 'number' && Number.isFinite(rec.lastAt) ? rec.lastAt : 0;
  // `=== true` and nothing looser: a star is what exempts a topic from every sweep, so a file
  // that says `"starred": "no"` must not be read as one.
  return {
    id,
    title,
    lastAt,
    ...(rec.starred === true ? { starred: true } : {}),
    ...(rec.scheduled === true ? runFields(rec) : {}),
    ...(typeof rec.parent === 'string' && TOPIC_ID.test(rec.parent) && rec.parent !== id ? { parent: rec.parent } : {}),
    ...forkFields(toTopicRef(rec.forkOf, id), rec.forkTurn),
    ...(typeof rec.seenAt === 'number' && Number.isFinite(rec.seenAt) ? { seenAt: rec.seenAt } : {}),
    ...endingFields(toOutcome(rec.outcome), toProposal(rec.proposal), rec.laterFailed === true),
  };
}

/** What a run's topic has beside being one. */
function runFields(rec: { task?: unknown; quiet?: unknown; spoken?: unknown }): Pick<Topic, 'scheduled' | 'task' | 'quiet' | 'spoken'> {
  return {
    scheduled: true,
    ...(typeof rec.task === 'string' && TASK_ID.test(rec.task) ? { task: rec.task } : {}),
    ...(rec.quiet === true ? { quiet: true } : {}),
    ...(typeof rec.spoken === 'boolean' ? { spoken: rec.spoken } : {}),
  };
}

/** How the last turn ended and what goes with that: none of it means anything without the turn. */
function endingFields(
  outcome: Topic['outcome'],
  proposal: Topic['proposal'],
  laterFailed: Topic['laterFailed']
): Pick<Topic, 'outcome' | 'proposal' | 'laterFailed'> {
  if (!outcome) return {};
  return { outcome, ...(proposal ? { proposal } : {}), ...(laterFailed ? { laterFailed } : {}) };
}

function toProposal(v: unknown): Topic['proposal'] {
  if (!v || typeof v !== 'object') return undefined;
  const line = (v as { line?: unknown }).line;
  return typeof line === 'string' ? { line: line.slice(0, 200) } : {};
}

/** A persisted reference to another topic (`forkOf`), when it is one: a topic id, and not this topic's own. */
function toTopicRef(v: unknown, own: string): string | undefined {
  return typeof v === 'string' && TOPIC_ID.test(v) && v !== own ? v : undefined;
}

/**
 * A fork's two fields, together or not at all: a turn number means nothing without the topic it
 * numbers a turn of. Only a whole, positive turn is kept — the page prints it.
 */
function forkFields(forkOf: string | undefined, turn: unknown): Pick<Topic, 'forkOf' | 'forkTurn'> {
  if (forkOf === undefined) return {};
  const whole = typeof turn === 'number' && Number.isInteger(turn) && turn > 0;
  return { forkOf, ...(whole ? { forkTurn: turn } : {}) };
}

/** A persisted outcome, field by field; anything malformed is dropped (the next turn writes one afresh). */
function toOutcome(v: unknown): TurnOutcome | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as { kind?: unknown; at?: unknown; line?: unknown; reason?: unknown };
  if ((o.kind !== 'done' && o.kind !== 'failed') || typeof o.at !== 'number' || !Number.isFinite(o.at)) return undefined;
  return {
    kind: o.kind,
    at: o.at,
    ...(typeof o.line === 'string' ? { line: o.line.slice(0, 200) } : {}),
    // Not checked against the reason list: platform/ cannot import the config's, and the page only
    // ever shows the line, never the reason.
    ...(typeof o.reason === 'string' ? { reason: o.reason as TurnOutcome['reason'] } : {}),
  };
}
