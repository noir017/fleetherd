import { createHash, randomUUID } from 'node:crypto';
import type { UnsentInput } from '../core/inbound-merger.js';
import { looksLikeCommand } from '../core/text-command.js';
import type { ConversationId, InboundMessage, MessageRef } from '../types.js';

/**
 * What becomes of a failed turn's input: held for the next turn when the agent never received it,
 * and kept for a Retry button either way.
 *
 * ── Held: the agent never got it ───────────────────────────────────────────────────────────────
 * A turn whose start failed (TurnFailure.undelivered — the child did not come up, the host could not
 * be reached) never sent its prompt. Before this, the message was simply gone: the ❌ gave the cause
 * and not that, so a "continue" from the person, a parent agent or `hooks.turnFailed` became the
 * only thing the agent ever read. On 2026-11-07 thirteen sub-agents failed to start and were each
 * sent "继续执行原任务"; they went looking through their own session logs for a task they had never
 * been given (`project-reports/fleetherd-agent-friction-20261113/5-failed-stopped-turns.md` §2). So
 * such a turn's messages are held here and go to the agent in front of whatever starts the next
 * turn — the person's next message, a continue, a sub-agent card — and the chat says so.
 *
 * Not held: a scheduled run's prompt (the next run comes by itself, and two copies of "check the
 * build" would be one question asked twice), the operator's continue message (a nudge that only means
 * something after the input it follows), and a slash command (one runs only as the first thing in a
 * prompt, so put in front of the next message it would run with that message as its argument).
 *
 * ── Kept for Retry ─────────────────────────────────────────────────────────────────────────────
 * Every failed turn's input, delivered or not, is kept under an id the ❌ notice's buttons carry, so
 * the person can send it again — to the same agent, or another — instead of copying it out by hand
 * (#208467 → #208472). One record per conversation: the newest failure's. A turn that is only the
 * operator's continue keeps the input of the failure it continued, because retrying "continue" is
 * not what anybody means. A normal end or a stop retires it, and so does using it.
 *
 * Two, when a message was refused (or its agent could not be reached) after a failure that offers
 * Reconnect: the agent may still be on the earlier turn, so its notice stays beside the later one's.
 * Following that turn to its end retires the first only: the later message still has not been read.
 *
 * ── Never twice ────────────────────────────────────────────────────────────────────────────────
 * The two meet when an undelivered turn is retried: the held copy and the record are the same input.
 * Claiming the record drops the hold, and a turn that carried the hold along clears the record when
 * it ends normally, so the same message cannot reach the agent once through the hold and again
 * through a Retry.
 *
 * In memory only: a restart forgets both, as it forgets a waiting continue.
 */

/**
 * A message's identity, kept across a Retry (`InboundMessage.deliveryId`): a Retry's prompt then has
 * the id the first one had, and an agent that takes a prompt at most once (agent-reconnect.ts) picks
 * up the turn it already took instead of starting the task a second time.
 */
export function deliveryIdOf(m: InboundMessage): string {
  if (m.deliveryId) return m.deliveryId;
  const c = m.conversation;
  const parts = [c.platform, c.channel, c.thread ?? '', c.user, m.messageId, m.timestamp, m.content];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
}

/** A turn's prompt id (RunTurnInput.promptId): the same batch, retried, gets the same one. */
export function promptIdOf(batch: readonly InboundMessage[]): string {
  return createHash('sha256').update(batch.map(deliveryIdOf).join('\n')).digest('hex').slice(0, 32);
}

/** What a Retry button carries back: the input of the failed turn, and the agent it was meant for. */
export interface RetryRecord {
  id: string;
  conversation: ConversationId;
  input: InboundMessage[];
  agentId: string;
  /** Its notice offers Reconnect: the agent may still be at work on it. */
  reconnect?: boolean;
  /** The ❌ notice carrying its buttons, once sent — what `retire` takes the buttons off. */
  notice?: FailedNotice;
}

export interface FailedTurnInput {
  input: InboundMessage[];
  undelivered: boolean;
  agentId: string;
  /** Its turn may still be going at the agent's (agent-reconnect.ts `offersReconnect`). */
  reconnect?: boolean;
}

/** What became of a failed turn's input, and what its notice can offer. */
export interface KeptFailure {
  retryId?: string;
  held: number;
  reconnect?: true;
  /** There is a turn to reconnect to, and no input to send again. */
  bare?: true;
}

/** A ❌ notice with Retry buttons, as sent: where, and the text to keep when its buttons go. */
export interface FailedNotice {
  platformId: string;
  ref: MessageRef;
  text: string;
}

/** Who sent what the gateway itself writes, by `ConversationRef.user` (turn-runner.ts senders). */
export interface FailedInputSenders {
  scheduled: string;
  continued: string;
  reconnect?: string;
}

/** The most messages one conversation holds for its next turn; older ones are dropped, and logged. */
const HELD_MAX = 50;

export class FailedInputs {
  private readonly held = new Map<ConversationId, InboundMessage[]>();
  private readonly records = new Map<ConversationId, RetryRecord>();
  /** The newest failure's, when the agent never received it. */
  private readonly unread = new Map<ConversationId, RetryRecord>();

  constructor(
    private readonly senders: FailedInputSenders,
    /**
     * A record's notice whose buttons no longer do anything — it was used, or a later turn replaced
     * or ended it. The registry takes them off where the platform can edit buttons, so a stale Retry
     * is not left looking live; where it cannot, a tap says there is nothing to retry.
     */
    private readonly retire: (notice: FailedNotice) => void = () => {},
    private readonly newId: () => string = () => randomUUID().slice(0, 8)
  ) {}

  /**
   * A turn failed with `input` (its batch and anything joined into it). Answers what became of it:
   * the Retry id when there is something to retry or to reconnect to, and how many messages are held
   * for the next turn (0 when it was delivered, or held nothing worth sending again).
   */
  failed(id: ConversationId, failure: FailedTurnInput): KeptFailure {
    const { continued, reconnect: picker } = this.senders;
    const picking = failure.input.some((m) => m.conversation.user === picker);
    const own = failure.input.filter((m) => m.conversation.user !== continued && m.conversation.user !== picker);
    const kept = own.length > 0 ? this.replace(id, failure, own) : this.renew(id, failure, picking);
    // A reconnect took nothing of what is held along.
    return { ...kept, held: failure.undelivered && !picking ? this.hold(id, failure.input) : 0 };
  }

  /** A turn that asked something of its own failed: its record is the newest. */
  private replace(id: ConversationId, failure: FailedTurnInput, input: InboundMessage[]): Omit<KeptFailure, 'held'> {
    if (!failure.undelivered || !this.records.get(id)?.reconnect) this.drop(this.records, id);
    this.drop(this.unread, id);
    return this.keep(failure.undelivered ? this.unread : this.records, id, input, failure.agentId, failure.reconnect === true);
  }

  /** A reconnect or a bare continue failed: what it was about is still the failure there is, under a new notice. */
  private renew(id: ConversationId, failure: FailedTurnInput, picking: boolean): Omit<KeptFailure, 'held'> {
    const slot = picking || this.records.has(id) ? this.records : this.unread;
    const was = slot.get(id);
    this.drop(slot, id);
    // A continue the agent never got changed nothing about the turn it was to carry on.
    const still = !picking && failure.undelivered && was?.reconnect === true;
    return this.keep(slot, id, was?.input ?? [], failure.agentId, failure.reconnect === true || still);
  }

  private keep(
    slot: Map<ConversationId, RetryRecord>,
    id: ConversationId,
    input: InboundMessage[],
    agentId: string,
    reconnect: boolean
  ): Omit<KeptFailure, 'held'> {
    if (input.length === 0 && !reconnect) return {};
    const retryId = this.newId();
    slot.set(id, { id: retryId, conversation: id, input, agentId, ...(reconnect ? { reconnect } : {}) });
    return { retryId, ...(reconnect ? { reconnect } : {}), ...(input.length === 0 ? { bare: true } : {}) };
  }

  /** Hold what of an undelivered turn's input is worth sending with the next one; answers how much that is. */
  private hold(id: ConversationId, input: readonly InboundMessage[]): number {
    const { keep } = this.unsent(input);
    if (keep.length > HELD_MAX) {
      console.warn(`[turn] ${id}: ${keep.length - HELD_MAX} undelivered message(s) dropped; ${HELD_MAX} are held for the next turn`);
    }
    const held = keep.slice(-HELD_MAX);
    if (held.length > 0) this.held.set(id, held);
    else this.held.delete(id);
    return held.length;
  }

  /**
   * What of an undelivered turn's input the next turn takes along ("Held" above), for a failed start
   * and for one a `/stop` cut (InboundMerger.interrupt) alike.
   */
  unsent(input: readonly InboundMessage[]): UnsentInput {
    const { scheduled, continued, reconnect } = this.senders;
    const asked = input.filter(({ conversation: { user } }) => user !== scheduled && user !== continued && user !== reconnect);
    const isCommand = (m: InboundMessage): boolean => looksLikeCommand(m.content.trim());
    return { keep: asked.filter((m) => !isCommand(m)), drop: asked.filter(isCommand) };
  }

  /**
   * Record a reconnect-only retry handle when a turn was interrupted without in-memory input
   * (e.g. after a gateway restart).
   */
  interrupted(id: ConversationId, agentId: string): string {
    this.drop(this.records, id);
    return this.keep(this.records, id, [], agentId, true).retryId!;
  }

  /**
   * The messages held for this conversation's next turn, handed over once: the turn that takes them
   * sends them in front of its own (TurnRunner.runTurn).
   */
  take(id: ConversationId): InboundMessage[] {
    const held = this.held.get(id);
    if (!held) return [];
    this.held.delete(id);
    return held;
  }

  /** How many messages are held for this conversation's next turn. */
  heldCount(id: ConversationId): number {
    return this.held.get(id)?.length ?? 0;
  }

  /**
   * The ❌ notice for record `retryId` went out with its buttons. Retired at once when the record is
   * already gone — a Retry tapped faster than the send returned.
   */
  noticeSent(retryId: string, notice: FailedNotice): void {
    const record = this.peek(retryId);
    if (record) record.notice = notice;
    else this.retireNotice(notice);
  }

  /**
   * A turn ended without failing: there is nothing left to retry. `alone`: it was a reconnect or a
   * Retry, which leaves what the agent has not read (`unread`) where it was.
   */
  ended(id: ConversationId, alone = false): void {
    this.drop(this.records, id);
    if (!alone) this.drop(this.unread, id);
  }

  /** `/new`, or the registry letting the conversation go: neither the hold nor the record survives it. */
  forget(id: ConversationId): void {
    this.held.delete(id);
    this.drop(this.records, id);
    this.drop(this.unread, id);
  }

  /** The record a Retry button names, while its notice still has it. */
  peek(retryId: string): RetryRecord | undefined {
    if (!retryId) return undefined;
    for (const records of [this.records, this.unread]) {
      for (const r of records.values()) if (r.id === retryId) return r;
    }
    return undefined;
  }

  /**
   * Use a Retry: the record is retired, and so is the conversation's hold — the retry sends the same
   * input, so the next turn must not send it again. Not when a later message is what is held.
   */
  claim(retryId: string): RetryRecord | undefined {
    const record = this.peek(retryId);
    if (!record) return undefined;
    const id = record.conversation;
    const unread = this.unread.get(id);
    this.drop(record === unread ? this.unread : this.records, id);
    if (!unread || record === unread) this.held.delete(id);
    return record;
  }

  /**
   * Retire the notice for a Reconnect attempt while keeping its saved input so a failed reconnect
   * still offers Resend rather than dropping the prompt. A message the agent never got keeps its
   * notice: it is the turn before it that is reconnected to.
   */
  claimReconnect(retryId: string): RetryRecord | undefined {
    const record = this.peek(retryId);
    if (!record || record === this.unread.get(record.conversation)) return record;
    if (record.notice) this.retireNotice(record.notice);
    record.id = '';
    record.notice = undefined;
    return record;
  }

  /** Forget a conversation's record, and take its buttons off. */
  private drop(records: Map<ConversationId, RetryRecord>, id: ConversationId): void {
    const record = records.get(id);
    if (!record) return;
    records.delete(id);
    if (record.notice) this.retireNotice(record.notice);
  }

  private retireNotice(notice: FailedNotice): void {
    try {
      this.retire(notice);
    } catch (e) {
      console.warn('[turn] could not retire a Retry notice:', e instanceof Error ? e.message : e);
    }
  }
}
