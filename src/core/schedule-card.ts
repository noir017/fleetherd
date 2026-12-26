import type { ScheduleCard, ScheduleCardBody, ScheduleCardDiffLine, ScheduleCardRow, ScheduleCardRowKey } from '../types.js';
import type { Locale } from './i18n/index.js';
import { tWorkflows, type WorkflowMessageKey } from './i18n/workflows.js';
import {
  DEFAULT_BASH_TIMEOUT_MS,
  describeRun,
  describeWhen,
  formatBashNotify,
  formatDuration,
  formatInZone,
  formatWakeOn,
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
 *
 * An update is told against the task before it (`taskChanges`): what changed, by name, and on a page
 * each changed fact old → new and a changed text as a line diff, the rest dimmed. Nothing is cut:
 * a changed prompt is still there whole, which is the point of the card (see cardText).
 */

export type TaskCardVerb = ScheduleCard['verb'];

const VERB_KEY = {
  registered: 'schedule.verb.registered',
  updated: 'schedule.verb.updated',
  removed: 'schedule.verb.removed',
  paused: 'schedule.verb.paused',
  resumed: 'schedule.verb.resumed',
} as const satisfies Record<TaskCardVerb, WorkflowMessageKey>;

const ROW_KEY = {
  name: 'schedule.field.name',
  when: 'schedule.field.when',
  runs: 'schedule.field.runs',
  keepContext: 'schedule.field.keepContext',
  postsTo: 'schedule.field.postsTo',
  iterate: 'schedule.field.iterate',
  notifyChannels: 'schedule.field.notifyChannels',
  tags: 'schedule.field.tags',
  priority: 'schedule.field.priority',
  cwd: 'schedule.field.cwd',
  host: 'schedule.field.host',
  timeout: 'schedule.field.timeout',
  notify: 'schedule.field.notify',
  wakePrompt: 'schedule.field.wakePrompt',
} as const satisfies Record<ScheduleCardRowKey, WorkflowMessageKey>;

/** The rows a card has, in the order a page lists them. `name` is a row only when an update changed it. */
const ROW_ORDER: readonly ScheduleCardRowKey[] = [
  'name',
  'when',
  'runs',
  'keepContext',
  'postsTo',
  'iterate',
  'notifyChannels',
  'tags',
  'priority',
  'cwd',
  'host',
  'timeout',
  'notify',
  'wakePrompt',
];

/** The rows the text card prints above the task's text; tags and priority come after it, the rest only on a page. */
const TEXT_HEAD_ROWS: readonly ScheduleCardRowKey[] = ['when', 'runs', 'keepContext', 'postsTo', 'iterate', 'notifyChannels'];

/** The value of a setting an update took away or added. */
const NONE = '—';

// ─────────────────────────────── what an update changed ───────────────────────────────

/**
 * Everything a task is that an edit can change, in the order the card names a change. `body` is the
 * prompt or the command, `postsTo` the target; `wake` is a waking bash task's rule, cap, agent, model
 * and prompt together. Run state (runs, history, the last run, today's topic) is not here: an edit
 * never changes it, and a run between the edit's start and its write is not the edit's.
 */
export type TaskField =
  | 'body'
  | 'when'
  | 'name'
  | 'kind'
  | 'agent'
  | 'model'
  | 'session'
  | 'keepContext'
  | 'postsTo'
  | 'iterate'
  | 'notifyChannels'
  | 'tags'
  | 'priority'
  | 'cwd'
  | 'host'
  | 'timeout'
  | 'notify'
  | 'wake'
  | 'until';

const FIELD_KEY = {
  body: 'schedule.field.prompt',
  when: 'schedule.field.when',
  name: 'schedule.field.name',
  kind: 'schedule.field.kind',
  agent: 'schedule.field.agent',
  model: 'schedule.field.model',
  session: 'schedule.field.session',
  keepContext: 'schedule.field.keepContext',
  postsTo: 'schedule.field.postsTo',
  iterate: 'schedule.field.iterate',
  notifyChannels: 'schedule.field.notifyChannels',
  tags: 'schedule.field.tags',
  priority: 'schedule.field.priority',
  cwd: 'schedule.field.cwd',
  host: 'schedule.field.host',
  timeout: 'schedule.field.timeout',
  notify: 'schedule.field.notify',
  wake: 'schedule.field.wake',
  until: 'schedule.field.until',
} as const satisfies Record<TaskField, WorkflowMessageKey>;

const FIELD_ORDER = Object.keys(FIELD_KEY) as TaskField[];

/** Each field as one comparable string: equal strings, same setting. */
function fieldKeys(task: ScheduleTask): Record<TaskField, string> {
  const run = task.run;
  return {
    body: run.kind === 'bash' ? run.command : run.prompt.replace(/\r\n/g, '\n'),
    when: 'cron' in task.when ? `cron ${task.when.cron} ${task.when.tz}` : `at ${task.when.at} ${task.when.tz}`,
    name: task.name,
    kind: run.kind,
    agent: run.kind === 'agent' ? run.agent : '',
    model: run.kind === 'agent' ? (run.model ?? '') : '',
    session: run.session ?? 'fixed',
    keepContext: task.keepContext ?? '',
    postsTo: targetId(task.target),
    iterate: task.iterate ?? '',
    notifyChannels: (task.notifyChannels ?? []).map(targetId).join('\n'),
    tags: (task.tags ?? []).join('\n'),
    priority: String(task.priority ?? 0),
    cwd: run.cwd ?? '',
    until: task.expiresAt !== undefined ? String(task.expiresAt) : '',
    ...bashKeys(task),
  };
}

function bashKeys(task: ScheduleTask): Pick<Record<TaskField, string>, 'host' | 'timeout' | 'notify' | 'wake'> {
  const run = task.run;
  if (run.kind !== 'bash') return { host: '', timeout: '', notify: '', wake: '' };
  const wake = run.wake;
  return {
    host: run.host ?? '',
    timeout: String(run.timeoutMs),
    notify: run.notify ? formatBashNotify(run.notify) : '',
    wake: wake ? [formatWakeOn(wake.on), wake.max ?? '', wake.agent ?? '', wake.model ?? '', wake.prompt ?? ''].join('\n') : '',
  };
}

/** What an edit changed, in the card's order; empty when it changed nothing. */
export function taskChanges(before: ScheduleTask, after: ScheduleTask): TaskField[] {
  const a = fieldKeys(before);
  const b = fieldKeys(after);
  return FIELD_ORDER.filter((f) => a[f] !== b[f]);
}

// ─────────────────────────────── a text's line diff ───────────────────────────────

export type LineOp = { op: 'same' | 'add' | 'del'; text: string } | { op: 'skip'; count: number };

/** Past this many cells the middle of a diff is said as all removed, then all added. */
const MAX_DIFF_CELLS = 250_000;

/**
 * `before` → `after` line by line: the lines both share around a change (`context` of them), what
 * was removed and added, and a `skip` for each longer run of unchanged lines. Common ends are taken
 * off first, so an edit in one place of a long prompt costs a table of only that place.
 */
export function lineDiff(before: string, after: string, context = 2): LineOp[] {
  const a = before.replace(/\r\n/g, '\n').split('\n');
  const b = after.replace(/\r\n/g, '\n').split('\n');
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const ops: LineOp[] = [
    ...a.slice(0, head).map((text) => ({ op: 'same' as const, text })),
    ...middleDiff(a.slice(head, a.length - tail), b.slice(head, b.length - tail)),
    ...a.slice(a.length - tail).map((text) => ({ op: 'same' as const, text })),
  ];
  return withSkips(ops, context);
}

function middleDiff(a: readonly string[], b: readonly string[]): LineOp[] {
  if (a.length * b.length > MAX_DIFF_CELLS) {
    return [...a.map((text) => ({ op: 'del' as const, text })), ...b.map((text) => ({ op: 'add' as const, text }))];
  }
  // lcs[i][j]: the longest common run of a[i..] and b[j..].
  const lcs = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const out: LineOp[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      out.push({ op: 'same', text: a[i++]! });
      j++;
    } else if (j < b.length && (i >= a.length || lcs[i]![j + 1]! >= lcs[i + 1]![j]!)) {
      out.push({ op: 'add', text: b[j++]! });
    } else {
      out.push({ op: 'del', text: a[i++]! });
    }
  }
  // Removals before additions in each changed run, as a reader expects old → new.
  return out.reduce<LineOp[]>((acc, op) => {
    if (op.op === 'del') {
      let at = acc.length;
      while (at > 0 && acc[at - 1]!.op === 'add') at--;
      acc.splice(at, 0, op);
    } else {
      acc.push(op);
    }
    return acc;
  }, []);
}

/**
 * Runs of unchanged lines beyond the context around a change, each said as one `skip` — unless the
 * run is a single line, which the skip would take as much room to say.
 */
function withSkips(ops: readonly LineOp[], context: number): LineOp[] {
  const near = ops.map((_, i) => ops.slice(Math.max(0, i - context), i + context + 1).some((o) => o.op === 'add' || o.op === 'del'));
  const out: LineOp[] = [];
  let run: LineOp[] = [];
  const flush = (): void => {
    out.push(...(run.length > 1 ? [{ op: 'skip' as const, count: run.length }] : run));
    run = [];
  };
  ops.forEach((op, i) => {
    if (near[i]) {
      flush();
      out.push(op);
    } else {
      run.push(op);
    }
  });
  flush();
  return out;
}

// ─────────────────────────────── the card ───────────────────────────────

/**
 * The card as data. `opensTopics` is whether the target's platform can open a topic with no message
 * (where a `new` run goes). `before` is the task an update started from; without it an update is
 * told like a registration. `iterateName` says which iteration an id is.
 */
export function taskCard(
  task: ScheduleTask,
  verb: TaskCardVerb,
  now: number,
  locale: Locale = 'en',
  opensTopics = true,
  before?: ScheduleTask,
  iterateName: (id: string) => string = (id) => id
): ScheduleCard {
  const was = verb === 'updated' ? before : undefined;
  const changes = was ? taskChanges(was, task) : undefined;
  const t = (key: WorkflowMessageKey): string => tWorkflows(locale, key);
  return {
    verb,
    title: tWorkflows(locale, 'schedule.card.title', { verb: t(VERB_KEY[verb]) }),
    id: task.id,
    name: task.name,
    state: task.state,
    stateLabel: stateLabel(task.state, locale, false),
    ...(changes ? { changes: changes.map((f) => fieldLabel(f, task, locale)) } : {}),
    rows: cardRows(task, was, (of) => rowValues(of, now, locale, opensTopics, iterateName), locale),
    body: cardBody(task, locale, was),
    words: {
      changes: t('schedule.card.changes'),
      noChanges: t('schedule.card.noChanges'),
      changed: t('schedule.card.changed'),
      unchanged: t('schedule.card.unchanged'),
      newText: t('schedule.card.newText'),
    },
    footer: t('schedule.card.footer'),
  };
}

function fieldLabel(field: TaskField, task: ScheduleTask, locale: Locale): string {
  if (field === 'body' && task.run.kind === 'bash') return tWorkflows(locale, 'schedule.field.command');
  return tWorkflows(locale, FIELD_KEY[field]);
}

function cardBody(task: ScheduleTask, locale: Locale, was: ScheduleTask | undefined): ScheduleCardBody {
  const run = task.run;
  const code = run.kind === 'bash';
  const text = run.kind === 'bash' ? run.command : run.prompt.replace(/\r\n/g, '\n');
  const body = { label: tWorkflows(locale, code ? 'schedule.field.command' : 'schedule.field.prompt'), text, code };
  if (!was) return body;
  const old = fieldKeys(was).body;
  if (old === text && was.run.kind === run.kind) return { ...body, changed: false };
  // A prompt turned into a command (or back) is not a line diff of one into the other.
  return was.run.kind === run.kind ? { ...body, changed: true, diff: diffLines(old, text, locale) } : { ...body, changed: true };
}

function diffLines(before: string, after: string, locale: Locale): ScheduleCardDiffLine[] {
  return lineDiff(before, after).map((o) =>
    o.op === 'skip'
      ? { op: 'skip', text: tWorkflows(locale, 'schedule.card.diffSkip', { count: o.count, s: o.count === 1 ? '' : 's' }) }
      : o
  );
}

/**
 * The rows, and on an update each one marked: changed with its old value, or not. `when` is
 * compared without its next run, which moves with the clock, and a row on either side is kept — a
 * setting the update took away shows `—` as its value.
 */
function cardRows(task: ScheduleTask, was: ScheduleTask | undefined, valuesOf: (task: ScheduleTask) => RowValues, locale: Locale): ScheduleCardRow[] {
  const after = valuesOf(task);
  const before = was ? valuesOf(was) : undefined;
  return ROW_ORDER.flatMap((key): ScheduleCardRow[] => {
    const label = tWorkflows(locale, ROW_KEY[key]);
    const value = after[key];
    const plain = value !== undefined && shown(key, value);
    if (!was || !before) return plain ? [{ key, label, value }] : [];
    const old = key === 'when' ? describeWhen(was.when, false, locale) : before[key];
    const cur = key === 'when' ? describeWhen(task.when, false, locale) : value;
    if (old === cur) return plain ? [{ key, label, value, changed: false }] : [];
    return [{ key, label, value: value ?? NONE, changed: true, was: old ?? NONE }];
  });
}

/** A row a card leaves out when nothing changed it: a name (the header has it), a default timeout. */
function shown(key: ScheduleCardRowKey, value: string): boolean {
  return key !== 'name' && !(key === 'timeout' && value === formatDuration(DEFAULT_BASH_TIMEOUT_MS));
}

const codes = (list: readonly string[]): string => list.map((v) => `\`${v}\``).join(', ');

type RowValues = Partial<Record<ScheduleCardRowKey, string>>;

/** Each row's value as inline markdown, or nothing where the task has none. */
function rowValues(task: ScheduleTask, now: number, locale: Locale, opensTopics: boolean, iterateName: (id: string) => string): RowValues {
  const until =
    task.expiresAt !== undefined ? tWorkflows(locale, 'schedule.card.until', { time: formatInZone(task.expiresAt, task.when.tz) }) : '';
  return {
    name: task.name,
    when: `${describeWhen(task.when, false, locale)}${nextSuffix(task, now, locale)}`,
    runs: `${describeRun(task.run, locale)}${until}`,
    ...(task.keepContext !== undefined ? { keepContext: task.keepContext } : {}),
    postsTo: postsTo(task, opensTopics, locale),
    ...(task.iterate !== undefined ? { iterate: iterateName(task.iterate) } : {}),
    ...(task.notifyChannels?.length ? { notifyChannels: codes(task.notifyChannels.map(targetId)) } : {}),
    ...(task.tags?.length ? { tags: codes(task.tags) } : {}),
    ...(task.priority ? { priority: String(task.priority) } : {}),
    ...(task.run.cwd ? { cwd: codes([task.run.cwd]) } : {}),
    ...bashValues(task),
  };
}

function bashValues(task: ScheduleTask): Partial<Record<ScheduleCardRowKey, string>> {
  const run = task.run;
  if (run.kind !== 'bash') return {};
  return {
    ...(run.host ? { host: codes([run.host]) } : {}),
    timeout: formatDuration(run.timeoutMs),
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

// ─────────────────────────────── as a chat message ───────────────────────────────

const rowLine = (label: string, value: string, locale: Locale): string =>
  tWorkflows(locale, 'schedule.card.row', { label, value }).trimEnd();

/** Pause, resume and delete change no setting: the card says which task and where, not what it runs. */
const BRIEF_VERBS: ReadonlySet<TaskCardVerb> = new Set(['paused', 'resumed', 'removed']);

/**
 * The card as a chat message: the header, the facts a line each, then the task's text.
 *
 * A prompt is quoted whole wherever it is new to the reader — registered, or changed by an update.
 * It used to be one line cut at 200 characters, and that was the wrong cut in the one place it
 * mattered: a sub-agent rewrote a task's prompt to an unverified prototype, the card said "…" after
 * 200 characters, and the conversation the task actually runs in was not told at all — the person
 * found out when 18:00 ran the wrong thing (2026-11-13). An update that left the text alone says so
 * in one line instead, under a line naming what did change; one that changed nothing says only that.
 */
export function cardText(card: ScheduleCard, locale: Locale = 'en'): string {
  const row = (key: ScheduleCardRowKey): string[] => {
    const r = card.rows.find((x) => x.key === key);
    return r ? [rowLine(r.label, r.value.replace(/\s*\n\s*/g, ' '), locale)] : [];
  };
  const header = `⏰ ${card.title} — \`#${card.id}\` **${card.name}**`;
  if (card.changes?.length === 0) return [header, card.words.noChanges, card.footer].join('\n');
  const lines = [header];
  if (card.changes) lines.push(tWorkflows(locale, 'schedule.card.changesLine', { fields: card.changes.join(tWorkflows(locale, 'schedule.card.listSep')) }));
  lines.push(...TEXT_HEAD_ROWS.flatMap(row));
  if (!BRIEF_VERBS.has(card.verb)) lines.push(...bodyLines(card, locale));
  lines.push(...row('tags'), ...row('priority'));
  if (card.state !== 'active') lines.push(rowLine(tWorkflows(locale, 'schedule.field.state'), stateLabel(card.state, locale), locale));
  lines.push(card.footer);
  return lines.join('\n');
}

function bodyLines(card: ScheduleCard, locale: Locale): string[] {
  const body = card.body;
  if (body.changed === false) return [rowLine(body.label, card.words.unchanged, locale)];
  if (body.code) return [rowLine(body.label, oneLine(body.text), locale)];
  return [rowLine(body.label, '', locale), ...body.text.split('\n').map((line) => (line ? `> ${line}` : '>'))];
}

/** `cardText(taskCard(…))`, for a caller that wants only the text. */
export function taskCardText(
  task: ScheduleTask,
  verb: TaskCardVerb,
  now: number,
  locale: Locale = 'en',
  opensTopics = true,
  before?: ScheduleTask
): string {
  return cardText(taskCard(task, verb, now, locale, opensTopics, before), locale);
}
