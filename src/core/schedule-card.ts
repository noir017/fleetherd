import type { ScheduleCard, ScheduleCardRow, ScheduleCardRowKey } from '../types.js';
import type { Locale } from './i18n/index.js';
import { tWorkflows, type WorkflowMessageKey } from './i18n/workflows.js';
import {
  DEFAULT_BASH_TIMEOUT_MS,
  describeRun,
  describeWhen,
  formatBashNotify,
  formatDuration,
  formatInZone,
  nextSuffix,
  oneLine,
  stateLabel,
  targetId,
  type ScheduleTask,
} from './schedule.js';

/**
 * The card posted when a task is registered, changed, paused, resumed or removed — by the daemon
 * itself, never left to the agent's retelling, so what the person reads is what will actually run.
 *
 * Built once as data (`taskCard`) and said two ways: as text for a chat app (`cardText`), and as
 * the data itself for a platform that draws it (`capabilities.scheduleCard`, the web UI), which
 * used to get the same text and showed a long prompt as pages of quote under a few lines of facts.
 */

export type TaskCardVerb = ScheduleCard['verb'];

const VERB_KEY = {
  registered: 'schedule.verb.registered',
  updated: 'schedule.verb.updated',
  removed: 'schedule.verb.removed',
  paused: 'schedule.verb.paused',
  resumed: 'schedule.verb.resumed',
} as const satisfies Record<TaskCardVerb, WorkflowMessageKey>;

const FIELD_KEY = {
  when: 'schedule.field.when',
  runs: 'schedule.field.runs',
  postsTo: 'schedule.field.postsTo',
  notifyChannels: 'schedule.field.notifyChannels',
  tags: 'schedule.field.tags',
  cwd: 'schedule.field.cwd',
  host: 'schedule.field.host',
  timeout: 'schedule.field.timeout',
  notify: 'schedule.field.notify',
  wakePrompt: 'schedule.field.wakePrompt',
} as const satisfies Record<ScheduleCardRowKey, WorkflowMessageKey>;

/** The rows a card has, in the order a page lists them. */
const ROW_ORDER: readonly ScheduleCardRowKey[] = [
  'when',
  'runs',
  'postsTo',
  'notifyChannels',
  'tags',
  'cwd',
  'host',
  'timeout',
  'notify',
  'wakePrompt',
];

/** The rows the text card prints above the task's text; tags come after it, the rest only on a page. */
const TEXT_HEAD_ROWS: readonly ScheduleCardRowKey[] = ['when', 'runs', 'postsTo', 'notifyChannels'];

/**
 * The card as data. `opensTopics` is whether the target's platform can open a topic with no message
 * (where a `new` run goes).
 */
export function taskCard(
  task: ScheduleTask,
  verb: TaskCardVerb,
  now: number,
  locale: Locale = 'en',
  opensTopics = true
): ScheduleCard {
  const run = task.run;
  return {
    verb,
    title: tWorkflows(locale, 'schedule.card.title', { verb: tWorkflows(locale, VERB_KEY[verb]) }),
    id: task.id,
    name: task.name,
    state: task.state,
    stateLabel: stateLabel(task.state, locale, false),
    rows: cardRows(task, now, locale, opensTopics),
    body:
      run.kind === 'bash'
        ? { label: tWorkflows(locale, 'schedule.field.command'), text: run.command, code: true }
        : { label: tWorkflows(locale, 'schedule.field.prompt'), text: run.prompt.replace(/\r\n/g, '\n'), code: false },
    footer: tWorkflows(locale, 'schedule.card.footer'),
  };
}

function cardRows(task: ScheduleTask, now: number, locale: Locale, opensTopics: boolean): ScheduleCardRow[] {
  const values = rowValues(task, now, locale, opensTopics);
  return ROW_ORDER.flatMap((key) => {
    const value = values[key];
    return value === undefined ? [] : [{ key, label: tWorkflows(locale, FIELD_KEY[key]), value }];
  });
}

const codes = (list: readonly string[]): string => list.map((v) => `\`${v}\``).join(', ');

/** Each row's value as inline markdown, or nothing where the task has none. */
function rowValues(task: ScheduleTask, now: number, locale: Locale, opensTopics: boolean): Partial<Record<ScheduleCardRowKey, string>> {
  const until =
    task.expiresAt !== undefined ? tWorkflows(locale, 'schedule.card.until', { time: formatInZone(task.expiresAt, task.when.tz) }) : '';
  return {
    when: `${describeWhen(task.when, false, locale)}${nextSuffix(task, now, locale)}`,
    runs: `${describeRun(task.run, locale)}${until}`,
    postsTo: postsTo(task, opensTopics, locale),
    ...(task.notifyChannels?.length ? { notifyChannels: codes(task.notifyChannels.map(targetId)) } : {}),
    ...(task.tags?.length ? { tags: codes(task.tags) } : {}),
    ...(task.run.cwd ? { cwd: codes([task.run.cwd]) } : {}),
    ...bashValues(task),
  };
}

function bashValues(task: ScheduleTask): Partial<Record<ScheduleCardRowKey, string>> {
  const run = task.run;
  if (run.kind !== 'bash') return {};
  return {
    ...(run.host ? { host: codes([run.host]) } : {}),
    ...(run.timeoutMs !== DEFAULT_BASH_TIMEOUT_MS ? { timeout: formatDuration(run.timeoutMs) } : {}),
    ...(run.notify ? { notify: codes([formatBashNotify(run.notify)]) } : {}),
    ...(run.wake?.prompt ? { wakePrompt: run.wake.prompt } : {}),
  };
}

/**
 * Where a task's output goes, as the card says it: a `new` or `daily` run opens a topic from its
 * target rather than posting into it — on a platform that can open one; elsewhere `new` posts there.
 */
function postsTo(task: ScheduleTask, opensTopics: boolean, locale: Locale): string {
  const target = targetId(task.target);
  const session = task.run.session;
  if (session === 'daily') return tWorkflows(locale, 'schedule.card.postsToDaily', { target });
  if (session === 'new' && opensTopics) return tWorkflows(locale, 'schedule.card.postsToNew', { target });
  return `\`${target}\``;
}

const rowLine = (label: string, value: string, locale: Locale): string =>
  tWorkflows(locale, 'schedule.card.row', { label, value }).trimEnd();

/**
 * The card as a chat message: the header, the facts a line each, then the task's text.
 *
 * The prompt is quoted whole. It used to be one line cut at 200 characters, and that was the wrong
 * cut in the one place it mattered: a sub-agent rewrote a task's prompt to an unverified prototype,
 * the card said "…" after 200 characters, and the conversation the task actually runs in was not
 * told at all — the person found out when 18:00 ran the wrong thing (2026-11-13). A blockquote
 * reads as folded under the card rather than competing with it.
 */
export function cardText(card: ScheduleCard, locale: Locale = 'en'): string {
  const row = (key: ScheduleCardRowKey): string[] => {
    const r = card.rows.find((x) => x.key === key);
    return r ? [rowLine(r.label, r.value, locale)] : [];
  };
  const lines = [`⏰ ${card.title} — \`#${card.id}\` **${card.name}**`, ...TEXT_HEAD_ROWS.flatMap(row)];
  if (card.body.code) {
    lines.push(rowLine(card.body.label, oneLine(card.body.text), locale));
  } else {
    lines.push(rowLine(card.body.label, '', locale), ...card.body.text.split('\n').map((line) => (line ? `> ${line}` : '>')));
  }
  lines.push(...row('tags'));
  if (card.state !== 'active') lines.push(rowLine(tWorkflows(locale, 'schedule.field.state'), stateLabel(card.state, locale), locale));
  lines.push(card.footer);
  return lines.join('\n');
}

/** `cardText(taskCard(…))`, for a caller that wants only the text. */
export function taskCardText(
  task: ScheduleTask,
  verb: TaskCardVerb,
  now: number,
  locale: Locale = 'en',
  opensTopics = true
): string {
  return cardText(taskCard(task, verb, now, locale, opensTopics), locale);
}
