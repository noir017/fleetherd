import { formatTarget, type ConversationAddress } from '../core/conversation.js';
import type { Locale } from '../core/i18n/index.js';
import { tWorkflows } from '../core/i18n/workflows.js';
import { splitByMeasure } from '../core/stream-buffer.js';
import { failureLine } from '../core/topic-stage.js';
import type { ScheduleTask } from '../core/schedule.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { ScheduleCard, TurnOutcome } from '../types.js';
import type { ScheduleStore } from './schedule-store.js';

/** Where a task posts, as add and edit are handed it: a platform instance and an address on it. */
export type Destination = { platform: string; address: ConversationAddress };

/**
 * What a schedule has to say, by what may become of it where the address takes no messages: a card is
 * left out, a run's result or a notice (failed, skipped, missed, expired) goes to the alert topic.
 */
export interface Outgoing {
  kind: 'card' | 'result' | 'notice';
  /** What the log calls it. */
  what: string;
  text: string;
  /** The card's data, for a platform that draws it (`scheduleCard`). */
  card?: ScheduleCard;
  file?: { path: string; name: string };
  /** Why the person has to look (countsAsFailure): the alert topic this lands in is marked failed with it, and `to` if `own`. */
  failed?: string;
  /** `to` is a topic the task opened, or the one its agent was to answer in, and no agent's turn there reports this run. */
  own?: boolean;
  /** Nobody is told (`capabilities.quietTopics`): left at `to` to be looked up, and nowhere else when that is gone. */
  quiet?: boolean;
}

/** Whether a message sent here lands: always, but on a platform where only an existing topic takes one. */
export function reachable(platform: PlatformAdapter, address: ConversationAddress): boolean {
  if (platform.capabilities.topicOnly !== true) return true;
  return address.thread !== undefined && (platform.topics?.hasThread(address) ?? true);
}

/** Everything a schedule posts of its own accord leaves here, so what could not be said is always known. */
export class ScheduleOutbox {
  /** Task id → its alert topic being opened, so two notices at once open one. */
  private readonly opening = new Map<string, Promise<ConversationAddress>>();
  /** Topic → what an agent's turn had left there when a run's failure was marked over it (`recovered` puts it back). */
  private readonly covered = new Map<string, TurnOutcome>();

  constructor(
    private readonly platforms: ReadonlyMap<string, PlatformAdapter>,
    private readonly store: ScheduleStore,
    private readonly coordinationTopic: (platform: string, address: ConversationAddress) => boolean,
    private readonly locale: () => Locale,
    private readonly now: () => number
  ) {}

  /** Whether a card sent to `to` is posted there: `send` leaves out one that is not, and says so nowhere. */
  takesCard(to: Destination): boolean {
    const platform = this.platforms.get(to.platform);
    return platform !== undefined && !this.coordinationTopic(to.platform, to.address) && reachable(platform, to.address);
  }

  /**
   * Post `out` at `to`, or in the task's alert topic when `to` cannot take it. Never in the
   * conversation that registered the task: it asked once, and is usually gone by the time a run fails.
   *
   * Answers the note for the run's record when nobody could be told; undefined otherwise. A platform
   * whose channels take messages is posted to directly, and a failed send there is logged and no more.
   */
  async send(task: ScheduleTask, to: Destination, out: Outgoing): Promise<string | undefined> {
    const platform = this.platforms.get(to.platform);
    if (!platform) return undefined;
    // The topic is the external caller's, and nothing a schedule says is written into it (AGENTS.md
    // security invariant 11). The task's record and the log keep it.
    if (this.coordinationTopic(to.platform, to.address)) {
      console.warn(`[schedule] not posting ${out.what} into ${formatTarget(to.platform, to.address)} — a coordination topic an external caller opened`);
      return undefined;
    }
    const direct = platform.capabilities.topicOnly !== true;
    // On a topic-only platform a send can still fail here: the topic went between the look and the send.
    if (reachable(platform, to.address)) {
      const undelivered = await this.post(platform, to.address, out);
      if (undelivered === undefined && out.own) this.mark(to, out.failed);
      if (undelivered === undefined || direct) return undefined;
    }
    if (out.kind === 'card' || out.quiet) return undefined;
    let why: string | undefined;
    try {
      const alerts = await this.alertTopic(task, to.platform, platform);
      why = await this.post(platform, alerts, out);
      if (why === undefined) this.mark({ platform: to.platform, address: alerts }, out.failed);
    } catch (e) {
      warn(`${out.what}: no alert topic to post it in`, e);
      why = reasonOf(e);
    }
    return why === undefined ? undefined : tWorkflows(this.locale(), 'schedule.undelivered', { why });
  }

  /** A run succeeded in the topic at `at`: a failure marked there before is over, and what it covered shows again. */
  recovered(at: Destination): void {
    const presence = this.presenceAt(at);
    try {
      if (!isOwnMark(presence?.outcomeOf?.(at.address))) return;
      const key = formatTarget(at.platform, at.address);
      const before = this.covered.get(key);
      this.covered.delete(key);
      presence?.setActivity(at.address, before ? { outcome: before } : undefined);
    } catch (e) {
      warn('recovery on its topic', e);
    }
  }

  /** Show the topic at `at` as failed in the platform's list of topics, where it has one. */
  private mark(at: Destination, why: string | undefined): void {
    const presence = this.presenceAt(at);
    if (!presence || why === undefined) return;
    try {
      const before = presence.outcomeOf?.(at.address);
      const key = formatTarget(at.platform, at.address);
      if (!before) this.covered.delete(key);
      else if (!isOwnMark(before)) this.covered.set(key, before);
      presence.setActivity(at.address, { outcome: { kind: 'failed', at: this.now(), line: failureLine(why) } });
    } catch (e) {
      warn('failure on its topic', e);
    }
  }

  /** Never an external caller's coordination topic: its standing is no more a schedule's to write than its messages. */
  private presenceAt(at: Destination): PlatformAdapter['presence'] {
    return this.coordinationTopic(at.platform, at.address) ? undefined : this.platforms.get(at.platform)?.presence;
  }

  /** Post at an address that takes messages; answers why it failed, already logged. */
  private async post(platform: PlatformAdapter, address: ConversationAddress, out: Outgoing): Promise<string | undefined> {
    let failed: string | undefined;
    try {
      await this.say(platform, address, out);
    } catch (e) {
      warn(out.what, e);
      failed = reasonOf(e);
    }
    // A chat app that refused the text may still take the log.
    if (out.file && (failed === undefined || platform.capabilities.topicOnly !== true)) {
      await platform.sendFile(address, out.file, ...(out.quiet ? [{ quiet: true }] : [])).catch((e) => warn(`${out.what}'s log`, e));
    }
    return failed;
  }

  /**
   * Chunked to the platform's own limit, a run's result aside (bashResultText keeps it short, with the
   * log attached). Split by RENDERED length, not characters: a table becomes bullets on Telegram, and
   * WeCom counts UTF-8 bytes. A card goes whole to a platform that draws it: cut in two, it is two cards.
   */
  private async say(platform: PlatformAdapter, address: ConversationAddress, out: Outgoing): Promise<void> {
    if (out.card && platform.capabilities.scheduleCard === true) {
      await platform.sendMessage(address, out.text, { schedule: out.card });
      return;
    }
    const limit = platform.capabilities.maxMessageLength;
    const whole = out.kind === 'result' || !(limit > 0);
    const parts = whole ? [out.text] : splitByMeasure(out.text, limit, (part) => platform.measureRendered(part));
    for (const part of parts) await platform.sendMessage(address, part, ...(out.quiet ? [{ quiet: true }] : []));
  }

  /** The task's own topic for what has nowhere else to go: opened on first use, kept, and reopened once deleted. */
  private alertTopic(task: ScheduleTask, platformId: string, platform: PlatformAdapter): Promise<ConversationAddress> {
    const known = this.store.get(task.id)?.alertTopic ?? task.alertTopic;
    if (known?.platform === platformId) {
      const address: ConversationAddress = { channel: known.channel, ...(known.thread ? { thread: known.thread } : {}) };
      if (reachable(platform, address)) return Promise.resolve(address);
    }
    const opening = this.opening.get(task.id) ?? this.openAlertTopic(task, platformId, platform);
    this.opening.set(task.id, opening);
    return opening.finally(() => this.opening.delete(task.id));
  }

  private async openAlertTopic(task: ScheduleTask, platformId: string, platform: PlatformAdapter): Promise<ConversationAddress> {
    const title = tWorkflows(this.locale(), 'schedule.alertTopic', { name: task.name });
    const { address } = await platform.createThread({ address: { channel: task.target.channel }, messageId: '' }, title, { scheduled: true, task: task.id });
    const current = this.store.get(task.id);
    if (current) this.store.put({ ...current, alertTopic: { platform: platformId, ...address } });
    return address;
  }
}

/** A failure no turn left: TurnOutcomes always names a reason (`TurnOutcome.reason`). */
function isOwnMark(outcome: TurnOutcome | undefined): boolean {
  return outcome?.kind === 'failed' && outcome.reason === undefined;
}

function reasonOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function warn(what: string, e: unknown): void {
  console.warn(`[schedule] failed to post the ${what}:`, reasonOf(e));
}
