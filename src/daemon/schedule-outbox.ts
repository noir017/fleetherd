import { formatTarget, type ConversationAddress } from '../core/conversation.js';
import type { Locale } from '../core/i18n/index.js';
import { tWorkflows } from '../core/i18n/workflows.js';
import { splitByMeasure } from '../core/stream-buffer.js';
import type { ScheduleTask } from '../core/schedule.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { ScheduleCard } from '../types.js';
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

  constructor(
    private readonly platforms: ReadonlyMap<string, PlatformAdapter>,
    private readonly store: ScheduleStore,
    private readonly coordinationTopic: (platform: string, address: ConversationAddress) => boolean,
    private readonly locale: () => Locale
  ) {}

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
    if (reachable(platform, to.address) && ((await this.post(platform, to.address, out)) === undefined || direct)) return undefined;
    if (out.kind === 'card') return undefined;
    let why: string | undefined;
    try {
      why = await this.post(platform, await this.alertTopic(task, to.platform, platform), out);
    } catch (e) {
      warn(`${out.what}: no alert topic to post it in`, e);
      why = reasonOf(e);
    }
    return why === undefined ? undefined : tWorkflows(this.locale(), 'schedule.undelivered', { why });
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
      await platform.sendFile(address, out.file).catch((e) => warn(`${out.what}'s log`, e));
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
    for (const part of parts) await platform.sendMessage(address, part);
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

function reasonOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function warn(what: string, e: unknown): void {
  console.warn(`[schedule] failed to post the ${what}:`, reasonOf(e));
}
