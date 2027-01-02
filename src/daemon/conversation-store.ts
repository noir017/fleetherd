import fs from 'node:fs';
import type { ConversationChoice, PickUp } from './agent.js';
import { StateFile } from '../platform/state-file.js';
import { isLocalizedText, type LocalizedText } from '../core/localized-text.js';
import {
  isManagedTopicControlActor,
  isManagedTopicControlStatus,
  type ManagedTopicControlState,
} from '../core/managed-topic-control.js';

/**
 * Persistent conversation state (`<configDir>/conversations.json`).
 *
 * Remembered per conversation:
 *  - `agent`: which agent is currently answering it (the sticky binding).
 *  - `agentSessions`: for EACH agent that has ever answered it, that agent's OWN session id
 *    (an ACP sessionId, or agy's conversation id).
 *  - `cwd`: the directory this conversation works in (`/cd`), overriding `agents[].cwd`.
 *  - `model` / `effort`: what the person chose for the bound agent (`/model`, `/effort`).
 * (Plus bookkeeping — title, lane, generation — documented on the record below.)
 *
 * ── Why the cwd is persisted here ─────────────────────────────────────────────
 * It is a property of the CONVERSATION, like the binding — "this topic is about shop-api" outlives
 * any one process, and the alternative (in-memory only) would silently move a topic back to the
 * agent's default root on the next daemon restart, which is the class of surprise this file exists
 * to prevent. It rides on the record rather than in a table of its own because it is read on the
 * same lookup as the binding, at spawn time.
 *
 * ── Why agentSessions is keyed by agent ───────────────────────────────────────
 * The agent owns its context; this gateway is just a chat client in front of it. So switching
 * `/oc` → `/cc` → `/oc` must RESUME opencode's existing thread, not start it over — the user's
 * task has to survive being interrupted by a question to another agent. Keeping one id per
 * agent is what makes that true. (The previous store held a single id under an
 * agent-qualified key, which worked only because switching agents also switched keys — and
 * that key switch is precisely the bug that made one topic behave like two conversations.)
 *
 * Nothing here stores conversation CONTENT. The harness (Claude Code, opencode, agy) keeps
 * the actual history on its own disk; this file only remembers which of its sessions belongs
 * where, so a daemon restart can reattach instead of starting blank.
 *
 * A missing file is a first start. One that cannot be read, or not all of it, is not a crash either:
 * what can be read is used, and the original is set aside as `conversations.json.damaged-<time>`
 * before anything is written, with a line in the log. While it cannot be set aside nothing is written.
 * The agents' own histories are untouched either way.
 *
 * ── When a change reaches the disk ────────────────────────────────────────────
 * Every write is the whole file: ~175 KB and ~4 ms of blocked event loop for 700 conversations
 * (measured 2026-11-07 on a copy of a real one), and every turn made three — its lane, then
 * `inFlight` set and cleared. So a change waits only when losing it to a crash costs nothing:
 *
 *  - Written before the call returns: the binding, each agent's session id, the cwd, the generation,
 *    the model and effort, the title, `pickUp`, and `inFlight` in both directions. Losing any of them changes
 *    what the next start does — resumes nothing, resumes in the wrong project, says nothing about a
 *    turn it cut off, or reports a finished turn as cut off and (under `hooks.turnFailed`) continues
 *    it.
 *  - Held for up to DEFER_MS: the lane and `lastAt` (recordLane). Listing metadata, rewritten by the
 *    next turn — and almost never alone for long: a turn records its lane a moment before it marks
 *    itself in flight, and that write carries it. Every immediate write carries whatever is held.
 *
 * Written atomically (temp file + rename). The old in-place write truncated first, so a kill during
 * it left a partial file — which the constructor can only set aside, every binding and session id at
 * once. Anything still held is written on the way out (`flush`, and a process 'exit' hook for a stop
 * that ends in `process.exit`).
 */

/** How long a change that can wait (see above) is held for company before it is written alone. */
export const DEFER_MS = 1_000;

/**
 * Stores holding a change not yet on disk, written by one process 'exit' listener. The daemon leaves
 * through `process.exit` once its stop() resolves (Daemon.exitAfterStop), and process.exit runs no
 * timers; an 'exit' listener does run, synchronously, which is all a write here needs. One listener
 * for the module rather than one per store, because tests build hundreds of stores in one process.
 */
const unwritten = new Set<ConversationStore>();
let exitHooked = false;

function writeOnExit(store: ConversationStore): void {
  unwritten.add(store);
  if (exitHooked) return;
  exitHooked = true;
  process.on('exit', () => {
    for (const s of unwritten) s.flush();
  });
}

/** One conversation's persisted state. */
export type ManagedTopicRole = 'primary' | 'work';
export type ManagedTopicVisibility = 'visible' | 'collapsed';

export interface ManagedTopicFinishedRecord {
  readonly badge?: string;
  readonly title?: string;
  readonly finishedAt?: number;
}

export interface ManagedTopicStatusRecord {
  readonly text: LocalizedText;
  readonly tooltip?: LocalizedText;
  readonly tone?: 'warn';
}

/** Ownership metadata for a conversation managed by a gateway plugin (B02). */
export interface ManagedTopicRecord {
  readonly pluginId: string;
  readonly key: string;
  readonly role: ManagedTopicRole;
  readonly parentTopicId?: string;
  readonly grantId?: string;
  readonly scopeId?: string;
  readonly purpose?: string;
  readonly host?: string;
  /** Directory whose git changes belong to this topic's turns when work runs outside the session cwd (e.g. a worktree). */
  readonly changesDir?: string;
  /** Last title set by the owning plugin on this topic; used to preserve manual user renames. */
  readonly managedTitle?: string;
  /** True after the operator explicitly promoted this topic to top-level; prevents plugins from re-nesting it. */
  readonly userPromoted?: boolean;
  readonly pinned?: boolean;
  readonly createdAt: number;
  readonly tools?: readonly string[];
  readonly control?: ManagedTopicControlState;
  readonly visibility?: ManagedTopicVisibility;
  readonly humanRevealedAt?: number;
  readonly finished?: ManagedTopicFinishedRecord;
  readonly status?: ManagedTopicStatusRecord;
}

/**
 * What a plugin's topic lacks to be worked in: a directory on its record, or an agent that is still configured. Neither
 * is made up for with the gateway's defaults, so nobody works there until the plugin opens it again under its key.
 */
export type ManagedTopicDefect = 'no_directory' | 'no_agent';

export interface ConversationRecord {
  /** The agent currently bound to this conversation. */
  agent: string;
  /** agentId → that agent's own session/conversation id. Never pruned except by /new. */
  agentSessions: Record<string, string>;
  /** Working directory chosen for this conversation (`/cd`); absent = the agent's configured cwd. */
  cwd?: string;
  /**
   * The title this conversation's chat lane was last renamed TO by us.
   *
   * Not the current title of the lane — nothing can read that back (the Bot API offers no
   * getForumTopic) — but a record of what we last set, which is the only thing needed to answer
   * "has this changed since". Persisted so a daemon restart does not re-issue the same rename to
   * every conversation it reattaches.
   */
  title?: string;
  /**
   * Whether the title was set by hand (`/title <name>`) and should stop following the harness.
   *
   * The one guard the automatic rename does have. Telegram cannot report a topic's current name,
   * so "did a human rename this in the Telegram UI" is unanswerable — but "did a human rename it
   * THROUGH ME" is, and an explicit command that gets silently reverted by the next turn is a bug
   * whatever the rename policy is. Cleared by `/title auto`.
   */
  titlePinned?: boolean;
  /**
   * Where this conversation was last answered: the platform instance and the address its last turn
   * ran at. What `fleetherd channels` lists, so an agent can name a place to post to.
   *
   * Persisted rather than parsed back out of the key, because a key is opaque by design (see
   * core/conversation.ts KEY_SEP) and under `per_user` / `shared` it names no place at all.
   * Records written before this field existed have none; channel-list.ts reads their keys as a
   * one-off fallback and says so there.
   */
  lane?: { platform: string; channel: string; thread?: string };
  /** When a turn last started here (epoch ms). Orders the channel list; absent on older records. */
  lastAt?: number;
  /**
   * Set while a turn is running here (epoch ms it started), cleared when it ends. A record still
   * carrying one when the daemon starts is a turn the last daemon never finished — a drain that ran
   * out of time, or a crash — which is the only way that can be found out afterwards: nothing in the
   * harness's own history says the gateway stopped listening. See TurnOutcomes.recoverInterrupted.
   */
  inFlight?: number;
  /**
   * Consecutive restart recoveries that reconnected to this turn without any new text or tool
   * call. Cleared on progress, turn end, or a fresh turn; stops reconnecting at MAX_STALLED_RECONNECTS.
   */
  reconnectStalls?: number;
  /**
   * How many times this conversation's agent context has been discarded (`/new`, `/cd`). The
   * history library stamps every turn with it, which is what tells turns on either side of a
   * reset apart: the harness's own session id does not exist yet when a fresh session's first
   * turn starts, and a resumed one is only written after the turn is under way.
   *
   * Survives a restart (it is in this file), because the turns it labels do.
   */
  generation?: number;
  /**
   * The model and reasoning effort the person chose for this conversation (`/model`, `/effort`, the
   * menus, the web UI's switch), as the option value the agent offered — never a display name, since
   * it is handed back to the same agent's selector.
   *
   * Persisted because both used to live only in memory, and three ordinary events undid them without
   * a word while the status line went on naming the choice: a daemon restart, and `/new` and `/cd`,
   * which replace the session object a runtime keeps them in. Both belong to the BOUND agent's lists,
   * so a rebind clears them (`bind`); `/new` and `/cd` keep them, as they keep the cwd.
   *
   * Only a person's choice is written, and a sub-agent topic's `task-new --model` (the topic exists
   * for that task, and nothing re-applies it later): a scheduled task's `--model` is applied per run
   * and must not outlive it.
   */
  model?: string;
  effort?: string;
  /**
   * What a reconnect picks up here. Only for an agent that declared `reconnectTurn`, so its being there
   * also says that the agent can, while its process is not up. Good for the session it names alone.
   */
  pickUp?: PickUp;
  /** Gateway-plugin ownership metadata; absent for ordinary conversations. */
  managed?: ManagedTopicRecord;
}

export class ConversationStore {
  private readonly map: Map<string, ConversationRecord>;
  private readonly disk: StateFile;
  /** Armed while a change that can wait is in `map` but not on disk (see "When a change reaches the disk"). */
  private deferred: ReturnType<typeof setTimeout> | undefined;
  /** How many `once` are open, and whether a write waits for the last of them. */
  private held = 0;
  private owed = false;

  constructor(file: string) {
    this.disk = new StateFile(file, {
      tag: 'conversations',
      unsaved: 'no conversation is saved',
      lost:
        'A conversation that could not be read starts a new agent session with its next message. ' +
        'To get them back, see "If conversations.json cannot be read" in docs/conversation-history.md',
    });
    const { records, damage } = readRecords(this.disk);
    this.map = records;
    if (damage !== undefined) this.disk.recover(damage, () => this.write());
  }

  /**
   * Give agents new ids (agent-renames.ts): the binding and each agent's session id move with the
   * agent, so its conversations resume rather than start over. Returns how many records changed.
   */
  renameAgents(renames: ReadonlyMap<string, string>): number {
    let changed = 0;
    for (const rec of this.map.values()) {
      let touched = false;
      const next = renames.get(rec.agent);
      if (next) {
        rec.agent = next;
        touched = true;
      }
      for (const [from, to] of renames) {
        const session = rec.agentSessions[from];
        if (session === undefined) continue;
        delete rec.agentSessions[from];
        rec.agentSessions[to] ??= session;
        touched = true;
      }
      if (touched) changed++;
    }
    if (changed) this.write();
    return changed;
  }

  /** The agent currently bound to this conversation, if any. */
  boundAgent(key: string): string | undefined {
    return this.map.get(key)?.agent;
  }

  /**
   * Bind (or rebind) a conversation to an agent, preserving every recorded agent session.
   *
   * The model and effort chosen here are dropped on a rebind: they are values from the previous
   * agent's lists, and a different harness may not know them.
   */
  bind(key: string, agentId: string): void {
    const rec = this.map.get(key);
    if (rec) {
      if (rec.agent === agentId) return;
      rec.agent = agentId;
      delete rec.model;
      delete rec.effort;
    } else {
      this.map.set(key, { agent: agentId, agentSessions: {} });
    }
    this.write();
  }

  /**
   * That agent's own session id in this conversation, if it has one.
   *
   * Keyed by BOTH, so claude is never handed opencode's session id — which would either fail
   * to load or, worse, resume a stranger's conversation.
   */
  agentSession(key: string, agentId: string): string | undefined {
    return this.map.get(key)?.agentSessions[agentId];
  }

  /** Record the agent-side session id for (conversation, agent). */
  setAgentSession(key: string, agentId: string, sessionId: string): void {
    const rec = this.map.get(key) ?? { agent: agentId, agentSessions: {} };
    if (rec.agentSessions[agentId] === sessionId) return;
    rec.agentSessions[agentId] = sessionId;
    this.map.set(key, rec);
    this.write();
  }

  /**
   * Forget EVERY agent's session id in this conversation, keeping the binding and the cwd.
   *
   * The mechanism behind `/cd`, and the narrow counterpart of clear(): a session is pinned to the
   * directory it was created in (ACP takes `cwd` at `session/new`, agy at spawn), so resuming one
   * from a different directory would either fail to load or — worse — succeed and leave the agent
   * reasoning about a project it is no longer standing in. Dropping the ids is what makes the next
   * turn start a genuinely new session in the new place.
   *
   * Every agent's, not just the bound one's, because the directory belongs to the CONVERSATION:
   * a `/cd` followed later by `/oc` must not resume opencode's thread from the old project just
   * because opencode was not the agent that happened to be answering when the move was made.
   */
  clearAgentSessions(key: string): void {
    const rec = this.map.get(key);
    if (!rec || Object.keys(rec.agentSessions).length === 0) return;
    rec.agentSessions = {};
    this.write();
  }

  /** See ConversationRecord.pickUp; undefined once that agent has another session here (`/new`, `/cd`, `/rewind`). */
  pickUp(key: string, agentId: string): PickUp | undefined {
    const rec = this.map.get(key);
    const session = rec?.agentSessions[agentId];
    return session !== undefined && rec?.pickUp?.session === session ? rec.pickUp : undefined;
  }

  setPickUp(key: string, pickUp: PickUp): void {
    const rec = this.map.get(key);
    const was = rec?.pickUp;
    if (!rec || (was?.session === pickUp.session && was.promptId === pickUp.promptId && was.before === pickUp.before)) return;
    rec.pickUp = pickUp;
    this.write();
  }

  /** The directory this conversation works in, if one was chosen (`/cd`). */
  conversationCwd(key: string): string | undefined {
    return this.map.get(key)?.cwd;
  }

  /** The generation a turn starting now belongs to (`/new` and `/cd` bump it). */
  conversationGeneration(key: string): number {
    return this.map.get(key)?.generation ?? 0;
  }

  /**
   * Record the generation of a conversation whose record was just recreated (`/new` clears it).
   * Takes the agentId for the same reason bind does: without a record there is nowhere to put it.
   */
  setGeneration(key: string, agentId: string, generation: number): void {
    const rec = this.map.get(key) ?? { agent: agentId, agentSessions: {} };
    if (rec.generation === generation) return;
    rec.generation = generation;
    this.map.set(key, rec);
    this.write();
  }

  /** One more agent context discarded here (`/cd`, whose record is kept). Returns the new value. */
  bumpGeneration(key: string): number {
    const rec = this.map.get(key);
    if (!rec) return 0;
    rec.generation = (rec.generation ?? 0) + 1;
    this.write();
    return rec.generation;
  }

  /**
   * Record this conversation's working directory. Pass undefined to fall back to `agents[].cwd`.
   *
   * Takes an agentId only to seed a record for a conversation the store has never seen — the cwd
   * belongs to the conversation, not to the agent, and survives a rebind: switching `/cc` → `/oc`
   * asks a different agent about the same project, which is the whole point of asking.
   */
  setConversationCwd(key: string, agentId: string, cwd: string | undefined): void {
    const rec = this.map.get(key) ?? { agent: agentId, agentSessions: {} };
    if (rec.cwd === cwd) return;
    if (cwd === undefined) delete rec.cwd;
    else rec.cwd = cwd;
    this.map.set(key, rec);
    this.write();
  }

  /**
   * The model or effort the person chose here for `agentId`, if any (see ConversationRecord.model).
   * Asked for by agent so a runtime can never be handed a value from another agent's list.
   */
  conversationChoice(key: string, agentId: string, which: ConversationChoice): string | undefined {
    const rec = this.map.get(key);
    return rec?.agent === agentId ? rec[which] : undefined;
  }

  /**
   * Record the person's choice of model or effort for the conversation's bound agent; undefined
   * forgets it. A no-op when `agentId` is not the bound agent — the value would belong to nobody.
   */
  setConversationChoice(key: string, agentId: string, which: ConversationChoice, value: string | undefined): void {
    const rec = this.map.get(key);
    if (!rec || rec.agent !== agentId || rec[which] === value) return;
    if (value === undefined) delete rec[which];
    else rec[which] = value;
    this.write();
  }

  /**
   * The title we last renamed this conversation's lane to, if we ever did.
   *
   * Load-bearing, not just a cache: a conversation is named once, and "has a title on record" is
   * exactly the condition that says it already happened. It also survives a restart, which is what
   * stops a daemon coming back up and re-naming every conversation it has on disk.
   */
  conversationTitle(key: string): string | undefined {
    return this.map.get(key)?.title;
  }

  /** Record the title this conversation's lane was renamed to. */
  setConversationTitle(key: string, agentId: string, title: string, pinned?: boolean): void {
    const rec = this.map.get(key) ?? { agent: agentId, agentSessions: {} };
    const wantPinned = pinned === true;
    if (rec.title === title && (rec.titlePinned ?? false) === wantPinned) return;
    rec.title = title;
    if (wantPinned) rec.titlePinned = true;
    else delete rec.titlePinned;
    this.map.set(key, rec);
    this.write();
  }

  /**
   * Whether this conversation's name was typed by the user rather than generated.
   *
   * Reporting only: since naming happens once and only while no title is recorded, a recorded name
   * blocks the next one whoever wrote it. The flag is what lets `/title` say which of the two
   * happened instead of guessing.
   */
  titlePinned(key: string): boolean {
    return this.map.get(key)?.titlePinned === true;
  }

  /**
   * Forget this conversation's name (`/title auto`), so the next message names it afresh.
   *
   * The lane is deliberately NOT renamed here: it keeps the name it has until a new one exists,
   * because a topic briefly called nothing is worse than one briefly called the wrong thing.
   */
  releaseConversationTitle(key: string): void {
    const rec = this.map.get(key);
    if (!rec || (rec.title === undefined && rec.titlePinned === undefined)) return;
    delete rec.title;
    delete rec.titlePinned;
    this.write();
  }

  /**
   * Record where and when a turn ran (see ConversationRecord.lane). Called once per turn, and the one
   * change here that waits for company: the turn's `setInFlight` a moment later writes it too.
   */
  recordLane(
    key: string,
    agentId: string,
    platform: string,
    address: { channel: string; thread?: string },
    at: number
  ): void {
    const rec = this.map.get(key) ?? { agent: agentId, agentSessions: {} };
    rec.lane = {
      platform,
      channel: address.channel,
      ...(address.thread != null && address.thread !== '' ? { thread: address.thread } : {}),
    };
    rec.lastAt = at;
    this.map.set(key, rec);
    this.writeSoon();
  }

  /**
   * Mark a turn as running here (`at`) or as over (undefined). See ConversationRecord.inFlight. A
   * no-op for a conversation with no record: a turn never starts before its binding is written.
   *
   * Written at once both ways, never held: the mark is read only after a crash, which is exactly
   * when a held change is gone. A start held back is a cut-off turn nobody hears about; an end held
   * back is a finished turn reported as cut off, and continued under `hooks.turnFailed`.
   */
  setInFlight(key: string, at: number | undefined): void {
    const rec = this.map.get(key);
    if (!rec || rec.inFlight === at) return;
    if (at === undefined) delete rec.inFlight;
    else rec.inFlight = at;
    this.write();
  }

  /** Consecutive no-progress restart-reconnects persisted for `key` (0 when unset). */
  reconnectStalls(key: string): number {
    return this.map.get(key)?.reconnectStalls ?? 0;
  }

  /** Update the consecutive no-progress restart-reconnect count; written immediately like `setInFlight`. */
  setReconnectStalls(key: string, count: number): void {
    const rec = this.map.get(key);
    const next = count > 0 ? count : undefined;
    if (!rec || rec.reconnectStalls === next) return;
    if (next === undefined) delete rec.reconnectStalls;
    else rec.reconnectStalls = next;
    this.write();
  }

  /** Every record, in insertion order (oldest conversation first). Read-only use: `channels`. */
  entries(): Array<[string, ConversationRecord]> {
    return [...this.map.entries()];
  }

  /** Snapshot of one conversation's persisted record, if present. */
  recordOf(key: string): ConversationRecord | undefined {
    return this.map.get(key);
  }

  /** Ownership metadata for a plugin-managed conversation, if present. */
  managedOf(key: string): ManagedTopicRecord | undefined {
    return this.map.get(key)?.managed;
  }

  /**
   * Persist plugin ownership on a conversation. Refuses to overwrite an ordinary conversation or a
   * conversation owned by a different plugin. Written immediately so restarts never lose ownership.
   */
  setManaged(
    key: string,
    agentId: string,
    managed: ManagedTopicRecord,
    lane?: ConversationRecord['lane']
  ): boolean {
    const existing = this.map.get(key);
    if (existing) {
      if (!existing.managed || existing.managed.pluginId !== managed.pluginId) {
        return false;
      }
      if (existing.agent !== agentId) {
        // As in bind: they were chosen from the other agent's lists.
        delete existing.model;
        delete existing.effort;
      }
      existing.agent = agentId;
      existing.managed = managed;
      if (lane) existing.lane = lane;
    } else {
      this.map.set(key, {
        agent: agentId,
        agentSessions: {},
        managed,
        ...(lane ? { lane } : {}),
      });
    }
    this.write();
    return true;
  }

  /** Locate a persisted managed conversation by `(pluginId, key)`. */
  /** Replace bound plugin tool names on a managed conversation owned by `pluginId`. */
  setManagedTools(key: string, pluginId: string, tools: readonly string[]): boolean {
    const existing = this.map.get(key);
    if (!existing?.managed || existing.managed.pluginId !== pluginId) {
      return false;
    }
    const normalized: string[] = [];
    const seen = new Set<string>();
    for (const name of tools) {
      if (!name || seen.has(name)) continue;
      seen.add(name);
      normalized.push(name);
    }
    const { tools: _prev, ...rest } = existing.managed;
    existing.managed = normalized.length > 0 ? { ...rest, tools: normalized } : rest;
    this.write();
    return true;
  }

  /** Set or clear the turn-changes working directory on a managed conversation owned by `pluginId`. */
  setManagedChangesDir(key: string, pluginId: string, changesDir: string | undefined): boolean {
    const existing = this.map.get(key);
    if (!existing?.managed || existing.managed.pluginId !== pluginId) {
      return false;
    }
    const { changesDir: _prev, ...rest } = existing.managed;
    existing.managed = changesDir ? { ...rest, changesDir } : rest;
    this.write();
    return true;
  }

  findManaged(
    pluginId: string,
    managedKey: string
  ): { conversationId: string; record: ConversationRecord } | undefined {
    for (const [conversationId, record] of this.map.entries()) {
      if (record.managed?.pluginId === pluginId && record.managed.key === managedKey) {
        return { conversationId, record };
      }
    }
    return undefined;
  }

  /** List persisted managed conversations, optionally filtered to one owning plugin. */
  listManaged(pluginId?: string): Array<{ conversationId: string; record: ConversationRecord }> {
    const out: Array<{ conversationId: string; record: ConversationRecord }> = [];
    for (const [conversationId, record] of this.map.entries()) {
      if (!record.managed) continue;
      if (pluginId !== undefined && record.managed.pluginId !== pluginId) continue;
      out.push({ conversationId, record });
    }
    return out;
  }

  /** List persisted ordinary (non-managed) conversations. */
  listOrdinary(): Array<{ conversationId: string; record: ConversationRecord }> {
    const out: Array<{ conversationId: string; record: ConversationRecord }> = [];
    for (const [conversationId, record] of this.map.entries()) {
      if (record.managed) continue;
      out.push({ conversationId, record });
    }
    return out;
  }

  /** Persist a managed topic's control state immediately so restarts preserve pause/takeover/terminate. */
  setManagedControl(key: string, control: ManagedTopicControlState): boolean {
    const existing = this.map.get(key);
    if (!existing?.managed) return false;
    existing.managed = { ...existing.managed, control };
    this.write();
    return true;
  }

  /** Record that the operator explicitly promoted this managed topic to top-level and clear its parent link. */
  markManagedPromoted(key: string): boolean {
    const existing = this.map.get(key);
    if (!existing?.managed) return false;
    const { parentTopicId: _, ...rest } = existing.managed;
    existing.managed = { ...rest, userPromoted: true };
    this.write();
    return true;
  }

  /** Persist a managed topic's sidebar visibility and optional human-reveal timestamp. */
  setManagedVisibility(
    key: string,
    visibility: ManagedTopicVisibility,
    humanRevealedAt?: number,
    finished?: ManagedTopicFinishedRecord | null
  ): boolean {
    const existing = this.map.get(key);
    if (!existing?.managed) return false;
    const { finished: prevFinished, ...rest } = existing.managed;
    const nextFinished =
      visibility === 'visible'
        ? undefined
        : finished === null
          ? undefined
          : finished !== undefined
            ? finished
            : prevFinished;
    const next: ManagedTopicRecord = {
      ...rest,
      visibility,
      ...(humanRevealedAt !== undefined ? { humanRevealedAt } : {}),
      ...(nextFinished ? { finished: nextFinished } : {}),
    };
    existing.managed = next;
    this.write();
    return true;
  }

  /** Persist or clear a managed topic's short sidebar status text and optional hover tooltip. */
  setManagedStatus(key: string, status: ManagedTopicStatusRecord | undefined): boolean {
    const existing = this.map.get(key);
    if (!existing?.managed) return false;
    const { status: _prev, ...rest } = existing.managed;
    existing.managed = status ? { ...rest, status } : rest;
    this.write();
    return true;
  }

  /** Restore agent binding, session ids, generation, cwd, and choices after a failed session replacement. */
  restoreSessionBinding(
    key: string,
    snapshot: {
      agent: string;
      agentSessions: Record<string, string>;
      generation?: number;
      cwd?: string;
      model?: string;
      effort?: string;
    }
  ): void {
    const rec = this.map.get(key);
    if (!rec) return;
    rec.agent = snapshot.agent;
    rec.agentSessions = { ...snapshot.agentSessions };
    if (snapshot.generation === undefined) delete rec.generation;
    else rec.generation = snapshot.generation;
    if (snapshot.cwd === undefined) delete rec.cwd;
    else rec.cwd = snapshot.cwd;
    if (snapshot.model === undefined) delete rec.model;
    else rec.model = snapshot.model;
    if (snapshot.effort === undefined) delete rec.effort;
    else rec.effort = snapshot.effort;
    this.write();
  }

  /**
   * Forget a conversation entirely — every agent's session id AND the binding.
   *
   * The only context-destroying path in the system, reached solely from an explicit `/new`.
   * It clears every agent's id, not just the bound one, because the topic IS the conversation:
   * "start fresh here" that left another agent's history to resurface on the next `/oc` would
   * be a surprise, not a reset.
   */
  clear(key: string): void {
    if (this.map.delete(key)) this.write();
  }

  /** Write anything still held back, now. A no-op when nothing is. */
  flush(): void {
    if (this.deferred !== undefined || this.owed) this.write();
  }

  /** Hold this change for up to DEFER_MS; a write in the meantime carries it. */
  private writeSoon(): void {
    if (this.deferred !== undefined) return;
    this.deferred = setTimeout(() => this.write(), DEFER_MS);
    // The daemon has plenty keeping it alive; a short-lived caller must not be held open by this.
    // Its exit is covered by the 'exit' hook instead.
    this.deferred.unref?.();
    writeOnExit(this);
  }

  /**
   * Everything `work` changes reaches the disk in one write: a gateway killed at any moment comes back to all of it
   * or none. A topic whose agent was kept and whose directory was not would go on in the agent's default one.
   */
  once<T>(work: () => T): T {
    this.held++;
    try {
      return work();
    } finally {
      if (--this.held === 0 && this.owed) this.write();
    }
  }

  /**
   * The whole map to disk, atomically: temp file, then rename over the old one, so a kill at any
   * point leaves either the previous file or this one — never a truncated one that loads as empty.
   * 0600, like schedules.json: titles are taken from what people wrote, and nobody else reads it.
   * A file that could not be read is moved out of the way in between, or not written over at all.
   */
  private write(): void {
    if (this.held > 0) {
      this.owed = true;
      return;
    }
    this.owed = false;
    if (this.deferred !== undefined) {
      clearTimeout(this.deferred);
      this.deferred = undefined;
    }
    unwritten.delete(this);
    try {
      this.disk.write(JSON.stringify(Object.fromEntries(this.map), null, 2) + '\n');
    } catch (e) {
      // The map is still whole in memory, and the next change writes all of it again.
      console.warn('[conversations] failed to persist:', e instanceof Error ? e.message : String(e));
    }
  }
}

/** The records on disk. `damage` says why some or all of them could not be read, and quotes nothing they hold. */
function readRecords(disk: StateFile): { records: Map<string, ConversationRecord>; damage?: string } {
  const records = new Map<string, ConversationRecord>();
  const read = disk.read();
  if (!('data' in read)) return { records, ...('damage' in read ? { damage: read.damage } : {}) };
  const rows = Object.entries(read.data);
  for (const [key, value] of rows) {
    const rec = toRecord(value);
    if (rec) records.set(key, rec);
  }
  const bad = rows.length - records.size;
  return { records, ...(bad > 0 ? { damage: `${bad} of its ${rows.length} records malformed` } : {}) };
}

/** Validate one on-disk entry; anything malformed is dropped rather than trusted. */
function toRecord(v: unknown): ConversationRecord | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as {
    agent?: unknown;
    agentSessions?: unknown;
    cwd?: unknown;
    title?: unknown;
    titlePinned?: unknown;
    lane?: unknown;
    lastAt?: unknown;
    inFlight?: unknown;
    reconnectStalls?: unknown;
    generation?: unknown;
    model?: unknown;
    effort?: unknown;
    pickUp?: unknown;
    managed?: unknown;
  };
  if (typeof o.agent !== 'string' || !o.agent) return null;
  const sessions: Record<string, string> = {};
  if (o.agentSessions && typeof o.agentSessions === 'object') {
    for (const [k, val] of Object.entries(o.agentSessions as Record<string, unknown>)) {
      if (typeof val === 'string') sessions[k] = val;
    }
  }
  const lane = toLane(o.lane);
  return {
    agent: o.agent,
    agentSessions: sessions,
    // A malformed cwd is dropped rather than rejecting the whole record: the binding and the
    // session ids are still good, and losing them would restart the user's task over a bad field.
    ...(typeof o.cwd === 'string' && o.cwd ? { cwd: o.cwd } : {}),
    ...titleFields(o.title, o.titlePinned),
    // Listing metadata, same tolerance again: the next turn writes both afresh.
    ...(lane ? { lane } : {}),
    ...(typeof o.lastAt === 'number' && Number.isFinite(o.lastAt) ? { lastAt: o.lastAt } : {}),
    ...(typeof o.inFlight === 'number' && Number.isFinite(o.inFlight) ? { inFlight: o.inFlight } : {}),
    ...reconnectStallsField(o.reconnectStalls),
    ...generationField(o.generation),
    ...choiceFields(o.model, o.effort),
    ...pickUpField(o.pickUp),
    ...managedField(o.managed),
  };
}

function optStr(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

function reconnectStallsField(v: unknown): Pick<ConversationRecord, 'reconnectStalls'> {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? { reconnectStalls: v } : {};
}

function pickUpField(v: unknown): Pick<ConversationRecord, 'pickUp'> {
  if (!v || typeof v !== 'object') return {};
  const o = v as { session?: unknown; promptId?: unknown; before?: unknown };
  const [session, promptId, before] = [optStr(o.session), optStr(o.promptId), optStr(o.before)];
  if (!session) return {};
  return { pickUp: { session, ...(promptId ? { promptId } : {}), ...(before ? { before } : {}) } };
}

function managedVisibilityFields(
  visibilityRaw: unknown,
  humanRevealedAtRaw: unknown,
  finishedRaw?: unknown
): Pick<ManagedTopicRecord, 'visibility' | 'humanRevealedAt' | 'finished'> {
  const visibility: ManagedTopicVisibility | undefined =
    visibilityRaw === 'visible' || visibilityRaw === 'collapsed' ? visibilityRaw : undefined;
  const humanRevealedAt =
    typeof humanRevealedAtRaw === 'number' && Number.isFinite(humanRevealedAtRaw) ? humanRevealedAtRaw : undefined;
  const finished = managedFinishedField(finishedRaw);
  return {
    ...(visibility !== undefined ? { visibility } : {}),
    ...(humanRevealedAt !== undefined ? { humanRevealedAt } : {}),
    ...(finished !== undefined ? { finished } : {}),
  };
}

function managedFinishedField(raw: unknown): ManagedTopicFinishedRecord | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as { badge?: unknown; title?: unknown; finishedAt?: unknown };
  const badge = optStr(o.badge);
  const title = optStr(o.title);
  const finishedAt =
    typeof o.finishedAt === 'number' && Number.isFinite(o.finishedAt) && o.finishedAt >= 0 ? o.finishedAt : undefined;
  if (badge === undefined && title === undefined && finishedAt === undefined) return undefined;
  return {
    ...(badge !== undefined ? { badge } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(finishedAt !== undefined ? { finishedAt } : {}),
  };
}

function managedStatusField(raw: unknown): ManagedTopicStatusRecord | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as { text?: unknown; tooltip?: unknown; tone?: unknown };
  if (!isLocalizedText(o.text)) return undefined;
  const tooltip = o.tooltip !== undefined && isLocalizedText(o.tooltip) ? o.tooltip : undefined;
  return { text: o.text, ...(tooltip !== undefined ? { tooltip } : {}), ...(o.tone === 'warn' ? { tone: o.tone } : {}) };
}

function managedField(v: unknown): Pick<ConversationRecord, 'managed'> {
  if (!v || typeof v !== 'object') return {};
  const o = v as {
    pluginId?: unknown;
    key?: unknown;
    role?: unknown;
    parentTopicId?: unknown;
    grantId?: unknown;
    scopeId?: unknown;
    purpose?: unknown;
    host?: unknown;
    pinned?: unknown;
    userPromoted?: unknown;
    createdAt?: unknown;
    tools?: unknown;
    control?: unknown;
    visibility?: unknown;
    humanRevealedAt?: unknown;
    finished?: unknown;
    status?: unknown;
  };
  if (typeof o.pluginId !== 'string' || !o.pluginId) return {};
  if (typeof o.key !== 'string' || !o.key) return {};
  if (o.role !== 'primary' && o.role !== 'work') return {};
  if (typeof o.createdAt !== 'number' || !Number.isFinite(o.createdAt)) return {};
  const tools = managedToolsField(o.tools);
  const control = managedControlField(o.control);
  const status = managedStatusField(o.status);
  return {
    managed: {
      pluginId: o.pluginId,
      key: o.key,
      role: o.role,
      ...managedMetaFields(o),
      ...(o.pinned === true ? { pinned: true } : {}),
      ...(o.userPromoted === true ? { userPromoted: true } : {}),
      createdAt: o.createdAt,
      ...(tools.length > 0 ? { tools } : {}),
      ...(control ? { control } : {}),
      ...managedVisibilityFields(o.visibility, o.humanRevealedAt, o.finished),
      ...(status ? { status } : {}),
    },
  };
}

function managedMetaFields(o: {
  parentTopicId?: unknown;
  grantId?: unknown;
  scopeId?: unknown;
  purpose?: unknown;
  host?: unknown;
  changesDir?: unknown;
  managedTitle?: unknown;
}): Pick<ManagedTopicRecord, 'parentTopicId' | 'grantId' | 'scopeId' | 'purpose' | 'host' | 'changesDir' | 'managedTitle'> {
  const parentTopicId = optStr(o.parentTopicId);
  const grantId = optStr(o.grantId);
  const scopeId = optStr(o.scopeId);
  const purpose = optStr(o.purpose);
  const host = optStr(o.host);
  const changesDir = optStr(o.changesDir);
  const managedTitle = optStr(o.managedTitle);
  return {
    ...(parentTopicId ? { parentTopicId } : {}),
    ...(grantId ? { grantId } : {}),
    ...(scopeId ? { scopeId } : {}),
    ...(purpose ? { purpose } : {}),
    ...(host ? { host } : {}),
    ...(changesDir ? { changesDir } : {}),
    ...(managedTitle ? { managedTitle } : {}),
  };
}

function managedToolsField(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const seen = new Set<string>();
  const tools: string[] = [];
  for (const item of v) {
    if (typeof item === 'string' && item && !seen.has(item)) {
      seen.add(item);
      tools.push(item);
    }
  }
  return tools;
}

function managedControlField(v: unknown): ManagedTopicControlState | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as {
    status?: unknown;
    pausedBy?: unknown;
    updatedAt?: unknown;
    updatedBy?: unknown;
    reason?: unknown;
  };
  if (!isManagedTopicControlStatus(o.status)) return undefined;
  if (typeof o.updatedAt !== 'number' || !Number.isFinite(o.updatedAt)) return undefined;
  if (!isManagedTopicControlActor(o.updatedBy)) return undefined;
  const pausedBy = o.status === 'paused' && isManagedTopicControlActor(o.pausedBy) ? o.pausedBy : undefined;
  const reason = typeof o.reason === 'string' && o.reason ? o.reason : undefined;
  return {
    status: o.status,
    ...(pausedBy ? { pausedBy } : {}),
    updatedAt: o.updatedAt,
    updatedBy: o.updatedBy,
    ...(reason ? { reason } : {}),
  };
}

/** The person's model and effort, each kept only when it is a real value. Same tolerance as cwd:
 *  a bad one costs the agent's default model or level, never the conversation around it. */
function choiceFields(model: unknown, effort: unknown): Pick<ConversationRecord, 'model' | 'effort'> {
  return {
    ...(typeof model === 'string' && model ? { model } : {}),
    ...(typeof effort === 'string' && effort ? { effort } : {}),
  };
}

/**
 * The title and its pin, validated together. Same tolerance as cwd: a bad title is worth less than
 * the session ids it sits next to, and the cost of dropping it is one redundant rename. Only a pin
 * recorded alongside a real title means anything; a pin on its own would freeze a conversation's
 * naming at a name nobody set.
 */
function titleFields(title: unknown, pinned: unknown): Pick<ConversationRecord, 'title' | 'titlePinned'> {
  if (typeof title !== 'string' || !title) return {};
  return pinned === true ? { title, titlePinned: true } : { title };
}

/** The generation counter, when it is a sane one; anything else is left absent (0 on read). */
function generationField(v: unknown): Pick<ConversationRecord, 'generation'> {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? { generation: v } : {};
}

function toLane(v: unknown): ConversationRecord['lane'] {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as { platform?: unknown; channel?: unknown; thread?: unknown };
  if (typeof o.platform !== 'string' || !o.platform || typeof o.channel !== 'string' || !o.channel) {
    return undefined;
  }
  return {
    platform: o.platform,
    channel: o.channel,
    ...(typeof o.thread === 'string' && o.thread ? { thread: o.thread } : {}),
  };
}

/**
 * One-shot migration from the pre-refactor `sessions.json`.
 *
 * The old format was `"<agentId>:<platform>:<c|t|u>:<rest>" -> "<agent session id>"`. Those keys
 * are unambiguously parseable: agent and platform-instance ids are `[a-z0-9][a-z0-9_-]{0,31}`
 * and contain no `:`, and the scope marker is a single letter — so everything after it is the
 * channel part, which for Telegram may itself be the old composite `<chat>:<topic>`.
 *
 * Worth doing rather than starting clean: dropping it would silently restart every in-flight
 * task, which is exactly the "IM must not disturb the agent's context" rule this refactor is
 * built on. Entries that don't parse are skipped, and the old file is left in place.
 *
 * Returns the number of conversations recovered.
 */
export function migrateLegacySessions(
  legacyFile: string,
  store: ConversationStore,
  /** Rebuilds a conversation key from the parsed parts, using the CURRENT scope config. */
  keyFor: (parts: { platform: string; marker: string; rest: string }) => string | null
): number {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(fs.readFileSync(legacyFile, 'utf8')) as Record<string, unknown>;
  } catch {
    return 0; // no legacy file (the normal case after the first run)
  }
  let recovered = 0;
  for (const [oldKey, value] of Object.entries(raw)) {
    if (typeof value !== 'string' || !value) continue;
    const parsed = parseLegacyKey(oldKey);
    if (!parsed) continue;
    const key = keyFor(parsed);
    if (!key) continue;
    store.bind(key, parsed.agentId);
    store.setAgentSession(key, parsed.agentId, value);
    recovered++;
  }
  return recovered;
}

/** `<agentId>:<platform>:<marker>:<rest>` or `<agentId>:shared`; null when it doesn't fit. */
export function parseLegacyKey(
  key: string
): { agentId: string; platform: string; marker: string; rest: string } | null {
  const shared = /^([a-z0-9][a-z0-9_-]{0,31}):shared$/i.exec(key);
  if (shared) return { agentId: shared[1]!, platform: '', marker: 'shared', rest: '' };
  // Split off exactly three leading fields; the remainder (which may contain ':') is the rest.
  const m = /^([a-z0-9][a-z0-9_-]{0,31}):([a-z0-9][a-z0-9_-]{0,31}):([ctu]):(.+)$/i.exec(key);
  if (!m) return null;
  return { agentId: m[1]!, platform: m[2]!, marker: m[3]!, rest: m[4]! };
}
