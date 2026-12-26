import { z } from 'zod';
import { cleanTags, type ScheduleTask } from '../core/schedule.js';
import { StateFile } from '../platform/state-file.js';

/**
 * Scheduled tasks on disk (`<configDir>/schedules.json`) — its own file, not a section of
 * conversations.json, because a task is not a property of a conversation: a bash task has none, a
 * new-session task makes a fresh one every run, and deleting a topic must not delete a schedule.
 *
 * ── What is different from the other state files ──────────────────────────────────────────────
 * - **0600, written atomically** (temp file + rename). This file holds shell commands the daemon
 *   will execute unattended, so it is not world-readable, and a crash mid-write must leave either
 *   the old file or the new one — never a truncated one that drops every task.
 * - **A bad entry is dropped LOUDLY.** Losing a task means something the user is counting on silently
 *   stops happening. So each rejected entry is logged with its id and the reason, and the rest load.
 *
 * Like conversations.json, a file that cannot be read, or not all of it, is set aside at start as
 * `schedules.json.damaged-<time>` and never written over (platform/state-file.ts). For as long as that copy is
 * there, the run logs of tasks this store does not know are kept (`intact`).
 *
 * Write-through on every change, like the other stores. Tasks are few; the whole file is rewritten.
 */

const TargetSchema = z.object({ platform: z.string().min(1), channel: z.string().min(1), thread: z.string().min(1).optional() });
const AddressSchema = z.object({ channel: z.string().min(1), thread: z.string().min(1).optional() }).strict();

const WhenSchema = z.union([
  z.object({ cron: z.string().min(1), tz: z.string().min(1) }).strict(),
  z.object({ at: z.number().finite(), tz: z.string().min(1) }).strict(),
]);

const BashConditionSchema = z.union([
  z.enum(['any', 'zero', 'nonzero', 'nonempty']),
  z.array(z.number().int().min(0).max(255)).min(1),
]);

const BashNotifySchema = z.union([z.enum(['always', 'never']), BashConditionSchema]);

const BashWakeSchema = z
  .object({
    on: BashConditionSchema,
    max: z.number().int().positive().optional(),
    agent: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    prompt: z.string().min(1).optional(),
  })
  .strict();

const RunSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('agent'),
      agent: z.string().min(1),
      prompt: z.string().min(1),
      session: z.enum(['fixed', 'new', 'daily']),
      cwd: z.string().min(1).optional(),
      model: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('bash'),
      command: z.string().min(1),
      cwd: z.string().min(1).optional(),
      timeoutMs: z.number().int().positive(),
      host: z.string().min(1).optional(),
      session: z.enum(['fixed', 'new', 'daily']).optional(),
      notify: BashNotifySchema.optional(),
      wake: BashWakeSchema.optional(),
    })
    .strict(),
]);

const RunRecordSchema = z
  .object({
    at: z.number().finite(),
    status: z.enum(['ok', 'failed', 'refused', 'interrupted', 'skipped', 'missed']),
    durationMs: z.number().finite().optional(),
    exitCode: z.number().int().optional(),
    error: z.string().optional(),
    conversation: z.string().min(1).optional(),
    log: z.string().min(1).optional(),
    tail: z.string().optional(),
  })
  .strict();

/** As far as a Date goes: the name of the run's log is made of it. */
const TimeSchema = z.number().int().nonnegative().max(8.64e15);

const GoingSchema = z
  .object({ at: TimeSchema, planned: TimeSchema, manual: z.literal(true).optional(), ended: RunRecordSchema.optional(), woke: z.literal(true).optional() })
  .strict();

const TaskSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9]{4,16}$/),
    name: z.string().min(1),
    // Optional is the migration: every file written before tags existed has none. Shape only —
    // a bad tag costs that tag, never the task (see the cleanup in the constructor).
    tags: z.array(z.string()).optional(),
    // Repaired before the schema sees it, like tags: an order is not worth the task (repairedPriority).
    priority: z.number().int().safe().optional(),
    when: WhenSchema,
    run: RunSchema,
    target: TargetSchema,
    notifyChannels: z.array(TargetSchema).optional(),
    conversation: z.string().min(1).optional(),
    keepContext: z.string().min(1).optional(),
    // Absent in every file written before daily sessions existed, and absent on a daily task
    // until its first run of a day — optional is the migration.
    daySession: z
      .object({
        day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        conversation: z.string().min(1),
        address: AddressSchema,
        // A person chose the model here during the day; see ScheduleDaySession.
        personModel: z.boolean().optional(),
      })
      .strict()
      .optional(),
    alertTopic: TargetSchema.optional(),
    iterate: z.string().min(1).optional(),
    bringing: z.number().finite().optional(),
    // Absent unless a command was running here when the file was written, and in every file from before it was kept.
    going: GoingSchema.optional(),
    state: z.enum(['active', 'paused', 'expired', 'done']),
    createdAt: z.number().finite(),
    createdBy: z.object({ conversation: z.string(), platform: z.string() }),
    expiresAt: z.number().finite().optional(),
    lastPlannedAt: z.number().finite().optional(),
    lastRun: z
      .object({
        at: z.number().finite(),
        status: z.enum(['ok', 'failed', 'refused', 'interrupted', 'skipped', 'missed']),
        durationMs: z.number().finite().optional(),
        exitCode: z.number().int().optional(),
        error: z.string().optional(),
      })
      .optional(),
    // Absent in every file written before run history existed — optional is the migration.
    history: z.array(RunRecordSchema).optional(),
    runs: z.number().int().nonnegative(),
    wakes: z.number().int().nonnegative().optional(),
  })
  .superRefine((t, ctx) => {
    // The one cross-field rule the scheduler depends on: a fixed-session run has to know where.
    if (t.run.kind === 'agent' && t.run.session === 'fixed' && !t.conversation) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'a fixed-session task has no conversation' });
    }
    if (t.run.kind === 'bash' && t.run.wake && (t.run.session ?? 'fixed') === 'fixed' && !t.conversation) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'a waking bash task has no conversation' });
    }
    // A daily task's day comes from its cron; a one-shot has no second run to join.
    if (t.run.session === 'daily' && 'at' in t.when) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'a daily-session task needs a cron, not a one-shot time' });
    }
    // buildTask refuses this too; repeated here so a hand-edited file cannot give a task a model
    // for a person's own topic, where the model belongs to whoever is talking.
    if (t.run.kind === 'agent' && t.run.session === 'fixed' && t.run.model !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'a fixed-session task cannot name a model' });
    }
  });

// Drift between the persisted shape and the domain type fails to compile.
type _Aligned = [
  z.infer<typeof TaskSchema> extends ScheduleTask ? true : never,
  ScheduleTask extends z.infer<typeof TaskSchema> ? true : never,
];
const _aligned: _Aligned = [true, true];

/**
 * Repair a hand-edited tags field before the schema sees it. The task is worth more than its
 * labels, and a wrong TYPE here would otherwise fail validation and delete the whole entry on the
 * next write: one string becomes a one-item list, every non-string in a list is dropped with a
 * warning, and anything that is neither a string nor a list is removed. The schema still checks
 * the repaired shape, and cleanTags still applies the tag rule afterwards.
 */
function repairedTags(entry: unknown): unknown {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return entry;
  const record = entry as Record<string, unknown>;
  if (!('tags' in record)) return entry;
  const id = typeof record.id === 'string' ? `#${record.id}` : '(no id)';
  const raw = record.tags;
  if (typeof raw === 'string') return { ...record, tags: [raw] };
  if (Array.isArray(raw)) {
    const tags: string[] = [];
    for (const item of raw) {
      if (typeof item === 'string') tags.push(item);
      else console.warn(`[schedule] ${id}: dropped tag ${JSON.stringify(item)} — not a string`);
    }
    return { ...record, tags };
  }
  console.warn(`[schedule] ${id}: dropped tags — expected a string or a list`);
  const { tags: _bad, ...rest } = record;
  return rest;
}

/** A hand-edited priority that is not a whole number is dropped with a warning; `"2"` is read as 2. */
function repairedPriority(entry: unknown): unknown {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return entry;
  const record = entry as Record<string, unknown>;
  if (!('priority' in record)) return entry;
  const raw = record.priority;
  const value = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    const { priority: _raw, ...rest } = record;
    return value === 0 ? rest : { ...rest, priority: value };
  }
  const id = typeof record.id === 'string' ? `#${record.id}` : '(no id)';
  console.warn(`[schedule] ${id}: dropped priority ${JSON.stringify(raw)} — expected an integer`);
  const { priority: _bad, ...rest } = record;
  return rest;
}

/** Where its results go besides is not worth the task either, nor is a run that was going or why it runs where it does. */
function repairedLink(entry: unknown): unknown {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return entry;
  const kept = { ...(entry as Record<string, unknown>) };
  const id = typeof kept.id === 'string' ? `#${kept.id}` : '(no id)';
  const checks = [
    ['iterate', typeof kept.iterate === 'string' && kept.iterate !== ''],
    ['keepContext', typeof kept.keepContext === 'string' && kept.keepContext !== ''],
    ['bringing', Number.isFinite(kept.bringing)],
    ['going', GoingSchema.safeParse(kept.going).success],
  ] as const;
  for (const [name, fits] of checks) {
    if (!(name in kept) || fits) continue;
    console.warn(`[schedule] ${id}: dropped ${name} ${JSON.stringify(kept[name])}`);
    delete kept[name];
  }
  return kept;
}

/**
 * A run history is a log, not the task: a hand-edited file with one bad row must cost that row, not
 * the schedule. Unlike `repairedTags` this cannot repair a row, only drop it — the scheduler writes
 * every row itself, so a row that does not parse was not one of ours.
 */
function repairedHistory(entry: unknown): unknown {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return entry;
  const record = entry as Record<string, unknown>;
  if (!('history' in record)) return entry;
  const id = typeof record.id === 'string' ? `#${record.id}` : '(no id)';
  const raw = record.history;
  if (!Array.isArray(raw)) {
    console.warn(`[schedule] ${id}: dropped history — expected a list`);
    const { history: _bad, ...rest } = record;
    return rest;
  }
  const history: unknown[] = [];
  for (const row of raw) {
    if (RunRecordSchema.safeParse(row).success) history.push(row);
    else console.warn(`[schedule] ${id}: dropped a run from history — ${JSON.stringify(row)}`);
  }
  return { ...record, history };
}

/** What a field of ours is called. An unknown key of any other shape is not named in the log. */
const FIELD_NAME = /^[a-z][A-Za-z]{0,31}$/;

/** One stored entry as a task: repaired where it can be, else why it cannot be one, quoting nothing it holds. */
export function readTask(entry: unknown): { ok: true; task: ScheduleTask } | { ok: false; error: string } {
  const parsed = TaskSchema.safeParse(repairedHistory(repairedLink(repairedPriority(repairedTags(entry)))));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    // The one message of zod's that quotes the file: whatever a garbled entry has in a key's place.
    const garbled = issue?.code === 'unrecognized_keys' && !issue.keys.every((k) => FIELD_NAME.test(k));
    return { ok: false, error: `${issue?.path.join('.') || '(root)'} ${garbled ? 'Unrecognized key' : (issue?.message ?? '')}`.trim() };
  }
  // Tags are labels, not the task: a hand-edited file may hold ones an edit would refuse,
  // and dropping the whole entry would make it disappear for good on the next write. Each
  // is normalized if it can be, dropped loudly if not, and the task stays.
  const cleaned = cleanTags(parsed.data.tags ?? []);
  for (const drop of cleaned.dropped) {
    console.warn(`[schedule] #${parsed.data.id}: dropped tag ${JSON.stringify(drop.tag)} — ${drop.reason}`);
  }
  const { tags: _stored, ...rest } = parsed.data;
  return { ok: true, task: cleaned.tags.length ? { ...rest, tags: cleaned.tags } : rest };
}

export class ScheduleStore {
  private tasks = new Map<string, ScheduleTask>();
  private readonly disk: StateFile;
  /**
   * Whether a task not in here is one that was deleted. False when the file was missing at this start,
   * or it or a task in it could not be read, now or at an earlier start whose copy is still beside it.
   */
  readonly intact: boolean;

  constructor(private readonly file: string) {
    this.disk = new StateFile(file, {
      tag: 'schedule',
      unsaved: 'no task and no run is saved',
      lost:
        'A task that could not be read does not run. While that copy is there, no run log of a task missing here is deleted. ' +
        'To get the tasks back, see "If schedules.json cannot be read" in docs/scheduled-tasks.md',
    });
    const read = this.disk.read();
    const damage = 'data' in read ? this.load(read.data.tasks) : 'damage' in read ? read.damage : undefined;
    this.intact = 'data' in read && damage === undefined && !this.disk.hasCopy();
    if (damage !== undefined) this.disk.recover(damage, () => this.flush());
  }

  /** Take in what can be read of the stored list. Returns why that is not all of it, or undefined when it is. */
  private load(listed: unknown): string | undefined {
    if (!Array.isArray(listed)) return 'its "tasks" is not a list';
    let bad = 0;
    const drop = (which: string, why: string): void => {
      bad++;
      console.error(`[schedule] dropped task ${which} from ${this.file}: ${why}`);
    };
    listed.forEach((entry: unknown, i) => {
      const read = readTask(entry);
      if (read.ok) {
        if (this.tasks.has(read.task.id)) drop(`#${read.task.id}`, 'a later one has the same id');
        this.tasks.set(read.task.id, read.task);
        return;
      }
      const id = TaskSchema.shape.id.safeParse((entry as { id?: unknown } | null)?.id);
      drop(id.success ? `#${id.data}` : `(entry ${i + 1}, no usable id)`, read.error);
    });
    return bad > 0 ? `${bad} of its ${listed.length} tasks malformed` : undefined;
  }

  /** Give agents new ids (agent-renames.ts) in the tasks that run them. Returns how many changed. */
  renameAgents(renames: ReadonlyMap<string, string>): number {
    let changed = 0;
    for (const t of this.tasks.values()) {
      const next = t.run.kind === 'agent' ? renames.get(t.run.agent) : undefined;
      if (t.run.kind !== 'agent' || !next) continue;
      t.run.agent = next;
      changed++;
    }
    if (changed) this.flush();
    return changed;
  }

  list(): ScheduleTask[] {
    return [...this.tasks.values()].sort((a, b) => a.createdAt - b.createdAt);
  }

  get(id: string): ScheduleTask | undefined {
    return this.tasks.get(id);
  }

  has(id: string): boolean {
    return this.tasks.has(id);
  }

  /** Insert or replace, then persist. */
  put(task: ScheduleTask): void {
    this.tasks.set(task.id, task);
    this.flush();
  }

  remove(id: string): boolean {
    const removed = this.tasks.delete(id);
    if (removed) this.flush();
    return removed;
  }

  private flush(): void {
    try {
      this.disk.write(JSON.stringify({ version: 1, tasks: this.list() }, null, 2) + '\n');
    } catch (e) {
      console.error('[schedule] failed to persist tasks:', e instanceof Error ? e.message : e);
    }
  }
}
