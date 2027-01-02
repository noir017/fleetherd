import type { Locale } from '../../core/i18n/index.js';
import { tSettings } from '../../core/i18n/settings.js';
import { describeFailureReason, failureLine, needsPerson } from '../../core/topic-stage.js';
import { parseAgentButtonId } from '../../core/agent-menu.js';
import { parsePickButtonId } from '../../core/button-id.js';
import { parseEffortButtonId } from '../../core/effort-menu.js';
import { parseModelButtonId } from '../../core/model-menu.js';
import { parseScheduleButtonId } from '../../core/schedule-menu.js';
import { parseSettingButtonId } from '../../core/settings.js';
import { parseRetryButtonId } from '../../core/turn-retry.js';
import { parseWorkdirButtonId } from '../../core/workdir-menu.js';
import type { TopicStage } from '../../types.js';
import type { WebMessage } from './protocol.js';
import type { Topic } from './topics.js';

/** Optional plugin view target carried by a push notification so tapping opens the view. */
export interface TopicNoticeOpenView {
  plugin: string;
  view: string;
  title?: string;
  key?: string;
  topic?: string;
  params?: Record<string, unknown>;
  mode?: 'tab' | 'fullscreen';
}

/** One push notification, before it is addressed (see `useNotifier`). */
export interface TopicNotice {
  topic: string;
  title: string;
  body: string;
  tag?: string;
  openView?: TopicNoticeOpenView;
}

export function operatorStage(t: Pick<Topic, 'stage' | 'parent'>): TopicStage {
  const stage = t.stage ?? 'idle';
  return t.parent !== undefined && stage !== 'answer' && needsPerson(stage) ? 'idle' : stage;
}

export type Standing = Pick<Topic, 'line' | 'asks' | 'decide'> & { stage: TopicStage };

export interface PendingAsk {
  permission: boolean;
  form: boolean;
  text: string;
  /** The options to pick from, or the names of what a form has filled in. */
  wants: string;
}

/** How long a notification's body may be: what a phone shows of one unfolded. */
export const NOTICE_CHARS = 240;

export function oneLine(text: string): string {
  return failureLine(text, NOTICE_CHARS);
}

/** Whether anything below a topic is still at work or waiting on the operator. */
function busyBelow(id: string, topics: readonly Topic[], seen = new Set([id])): boolean {
  return topics.some((t) => {
    if (t.parent !== id || seen.has(t.id)) return false;
    seen.add(t.id);
    return Boolean(t.running || t.asking || t.bg) || busyBelow(t.id, topics, seen);
  });
}

/**
 * Whether a topic is still worth a notification once NOTIFY_GRACE_MS is up. A proposal read
 * meanwhile keeps its place in the list and says no more; a reply given while the sub-agents under
 * it still run is not the end of anything, and the turn their reports start will notify.
 */
export function worthNotifying(t: Topic, topics: readonly Topic[]): boolean {
  const stage = operatorStage(t);
  if (stage === 'decide') return (t.seenAt ?? 0) < (t.outcome?.at ?? 0);
  if (stage === 'review') return !busyBelow(t.id, topics);
  return needsPerson(stage);
}

export function noticeKey(t: Pick<Topic, 'stage' | 'outcome' | 'msgCount'>): string {
  return `${t.stage} ${t.outcome?.at} ${t.msgCount}`;
}

export function seedStageBaseline(
  topics: readonly Topic[],
  lastStage: Map<string, TopicStage>,
  notified: Map<string, string>
): void {
  for (const t of topics) {
    const stage = operatorStage(t);
    lastStage.set(t.id, stage);
    if (needsPerson(stage) && stage !== 'answer') notified.set(t.id, noticeKey(t));
  }
}

/**
 * What a notification says: the title names what is asked of the person and where, the body is the
 * thing itself. No buttons on any of them, and a permission request above all: approving a command
 * takes the card that shows it whole.
 */
export function noticeOf(
  t: Pick<Topic, 'title' | 'parent' | 'stage' | 'line' | 'outcome'>,
  ask: PendingAsk | undefined,
  locale: Locale = 'en'
): Pick<TopicNotice, 'title' | 'body'> {
  const titled = (key: Parameters<typeof tSettings>[1]): string => tSettings(locale, key, { topic: t.title || 'Untitled' });
  switch (operatorStage(t)) {
    case 'answer': {
      // No message asks it: an iteration's question or its pause, which only its row says.
      if (!ask) return { title: titled('push.decide'), body: oneLine(t.line ?? '') };
      if (ask.permission) return { title: titled('push.permission'), body: ask.text };
      return { title: titled(ask.form ? 'push.form' : 'push.question'), body: oneLine(`${ask.text}${ask.wants ? ` (${ask.wants})` : ''}`) };
    }
    case 'decide':
      return { title: titled('push.decide'), body: t.line ?? '' };
    case 'failed': {
      const reason = t.outcome?.reason;
      const named = reason && reason !== 'other' ? describeFailureReason(reason, locale) : t.line;
      return { title: titled('push.failed'), body: named ?? '' };
    }
    default:
      return { title: titled('push.finished'), body: t.line ?? '' };
  }
}

/**
 * Whether a button id belongs to an operator control menu rather than a question.
 *
 * Menus opened by the operator (/cd, /model, /effort, /agent, /setting, scheduled tasks,
 * and command pickers) are controls for their own next step, not questions blocking the agent.
 * So are a failed turn's Retry buttons: the topic is already listed as failed, and reading it as a
 * question would say the agent is waiting on an answer when nothing is running at all.
 */
export function isControlMenuButton(id: string): boolean {
  return (
    parseWorkdirButtonId(id) !== null ||
    parseModelButtonId(id) !== null ||
    parseEffortButtonId(id) !== null ||
    parseAgentButtonId(id) !== null ||
    parseSettingButtonId(id) !== null ||
    parseScheduleButtonId(id) !== null ||
    parsePickButtonId(id) !== null ||
    parseRetryButtonId(id) !== null
  );
}

/**
 * Whether a message is an operator control menu rather than a question.
 *
 * Fails safe: when buttons are present, every button must be a recognized control menu button,
 * even on a settings screen message. An ask or unrecognized button treats the message as a question.
 */
export function isControlMenu(msg: WebMessage): boolean {
  if (msg.buttons.length === 0) return msg.settings !== undefined || msg.workdir !== undefined;
  return msg.buttons.every((b) => isControlMenuButton(b.id));
}
