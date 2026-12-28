import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { refilled } from '../core/iterate-record.js';
import { STATE_VERSION, type IterateRecord, type Iteration } from '../core/iterate.js';
import { fromLast, fromOlder, type LastIteration, type OlderIteration } from '../core/iterate-older.js';

/**
 * Iterations on disk: `<configDir>/iterate/<id>.json`, one file each so that a damaged one costs
 * only itself, and beside it `<id>/` with the log (`log.jsonl`), the evidence and the command logs.
 *
 * 0600 and written atomically, like schedules.json: the state holds commands the gateway runs. A
 * file that cannot be read is set aside under another name and reported, never repaired; one that
 * only has something this version does not know (a gateway that was rolled back) stays where it is.
 * One of an older version is written anew as this one has it, once a copy of it is kept beside it.
 */

const ID = /^[a-z0-9]{6}$/;

const AddressSchema = z.object({ channel: z.string().min(1), thread: z.string().min(1).optional() }).strict();
const RoleDefaultShape = { agent: z.string().min(1), model: z.string().min(1).optional(), effort: z.string().min(1).optional() };
const RoleChoiceSchema = z.discriminatedUnion('follow', [
  z.object({ follow: z.literal(true) }).strict(),
  z.object({ follow: z.literal(false), ...RoleDefaultShape }).strict(),
]);
const EvidenceSchema = z.object({ file: z.string(), name: z.string(), size: z.number() }).strict();
const VerdictSchema = z
  .object({ commit: z.string(), verdict: z.enum(['pass', 'redo', 'drop']), reason: z.string(), evidence: z.array(EvidenceSchema), at: z.number() })
  .strict();

const TokensSchema = z.object({ total: z.number(), input: z.number(), cacheRead: z.number(), cacheWrite: z.number(), output: z.number() }).strict();
const TallySchema = z
  .object({
    turns: z.number().int(),
    agents: z.number().int(),
    agentsShort: z.literal(true).optional(),
    tokens: TokensSchema.optional(),
    cost: z.record(z.string(), z.number()).optional(),
    tokensShort: z.literal(true).optional(),
    costShort: z.literal(true).optional(),
  })
  .strict();
const JobPlacesSchema = z.object({ worker: AddressSchema.optional(), reviewer: AddressSchema.optional() }).strict();
const JobTopicsSchema = z.object({ worker: z.string().optional(), reviewer: z.string().optional(), pick: z.string().optional() }).strict();
const PastTopicSchema = z.object({ id: z.string().min(1), role: z.enum(['pick', 'worker', 'reviewer']), at: z.number() }).strict();
const StepSchema = z
  .object({
    what: z.enum(['work', 'check', 'merge', 'wait']),
    at: z.number().optional(),
    end: z.number().optional(),
    bad: z.enum(['redo', 'drop', 'moved', 'conflict', 'broken', 'outside', 'blocked', 'cut']).optional(),
    why: z.string().optional(),
    whyMore: z.number().int().optional(),
    spent: TallySchema.optional(),
  })
  .strict();
const OutcomeSchema = z.enum(['waiting', 'landed', 'refused', 'rejected', 'empty', 'skipped', 'conflict', 'trouble', 'unneeded', 'declined', 'picked', 'none']);
const RecordDeliverySchema = z.enum(['delivered', 'none']);
const RecordVerificationSchema = z.enum(['passed', 'waived', 'failed', 'none']);
const RecordDecisionSchema = z.enum(['accepted', 'bypassed', 'refused', 'skipped', 'declined']);

const LandHoldSchema = z.discriminatedUnion('why', [
  z.object({ why: z.literal('ask') }).strict(),
  z.object({ why: z.literal('empty') }).strict(),
  z.object({ why: z.literal('only'), files: z.array(z.string()) }).strict(),
  z.object({ why: z.literal('docs'), files: z.array(z.string()) }).strict(),
  z.object({ why: z.literal('paths'), files: z.array(z.string()) }).strict(),
  z.object({ why: z.literal('protected'), files: z.array(z.string()) }).strict(),
  z.object({ why: z.literal('checks'), checks: z.array(z.string()) }).strict(),
]);

const ItemSchema = z
  .object({
    n: z.number().int().positive(),
    title: z.string(),
    what: z.string(),
    evidence: z.string(),
    done: z.string(),
    verify: z.string(),
    added: z.array(z.string()).optional(),
    addedMore: z.number().int().optional(),
    startedAt: z.number(),
    base: z.string().optional(),
    commit: z.string().optional(),
    handed: z.object({ n: z.number().int(), text: z.string() }).strict().optional(),
    files: z.array(z.string()).optional(),
    verdict: VerdictSchema.optional(),
    checks: z.number().int(),
    sentBack: z.number().int(),
    conflicts: z.number().int(),
    rechecks: z.number().int(),
    note: z.string().optional(),
    redo: z.string().optional(),
    oldFailures: z.array(z.string()).optional(),
    landHold: LandHoldSchema.optional(),
    accepted: z.literal(true).optional(),
    rework: z.enum(['redo', 'broken', 'conflict', 'outside', 'back']).optional(),
    restarted: z.literal(true).optional(),
    passed: z.object({ commit: z.string(), files: z.array(z.string()).optional(), verdict: VerdictSchema.optional(), why: z.string() }).strict().optional(),
    shelf: z.enum(['waiting', 'accepted', 'blocked', 'rework']).optional(),
    doneAt: z.number().optional(),
    topics: JobPlacesSchema.optional(),
    priorTopics: z.array(PastTopicSchema).optional(),
    fixed: z.literal(true).optional(),
    steps: z.array(StepSchema).optional(),
    picked: TallySchema.optional(),
  })
  .strict();

/** Of the lines jobs are done on, those beside the first. */
const FurtherSchema = z.union([z.literal(2), z.literal(3)]);

const OriginSchema = z
  .object({
    agent: z.string().min(1),
    topic: z.string().min(1),
    thread: z.string().min(1).optional(),
    title: z.string().min(1).optional(),
  })
  .strict();

const EntrySchema = ItemSchema.extend({
  startedAt: z.number().optional(),
  what: z.string().optional(),
  evidence: z.string().optional(),
  done: z.string().optional(),
  verify: z.string().optional(),
  state: z.enum(['candidate', 'rough', 'queued', 'doing', 'waiting']),
  source: z.enum(['person', 'main', 'routine', 'schedule', 'check']),
  task: z.string().min(1).optional(),
  at: z.number(),
  words: z.string().optional(),
  touches: z.array(z.string()).optional(),
  notBefore: z.number().optional(),
  placed: z.literal(true).optional(),
  routine: z.string().optional(),
  origin: OriginSchema.optional(),
  said: z.string().optional(),
  check: z.object({ need: z.boolean(), by: z.enum(['person', 'main']), why: z.string().optional() }).strict().optional(),
  pickedIn: z.string().optional(),
  line: FurtherSchema.optional(),
});

const RecordSchema = z
  .object({
    key: z.string().min(1),
    at: z.number(),
    outcome: OutcomeSchema,
    title: z.string(),
    note: z.string().optional(),
    noteMore: z.number().int().optional(),
    words: z.string().optional(),
    task: z.string().optional(),
    asked: z.object({ what: z.string(), evidence: z.string(), done: z.string(), verify: z.string(), added: z.array(z.string()).optional(), addedMore: z.number().int().optional() }).strict().optional(),
    commit: z.string().optional(),
    files: z.array(z.string()).optional(),
    filesMore: z.number().int().optional(),
    landed: z.string().optional(),
    sentBack: z.number().int().optional(),
    evidence: z.array(EvidenceSchema).optional(),
    unchecked: z.literal(true).optional(),
    delivery: RecordDeliverySchema.optional(),
    verification: RecordVerificationSchema.optional(),
    decision: RecordDecisionSchema.optional(),
    topics: JobTopicsSchema.optional(),
    priorTopics: z.array(PastTopicSchema).optional(),
    picked: TallySchema.optional(),
    steps: z.array(StepSchema).optional(),
    after: z.object({ ok: z.boolean(), at: z.number(), end: z.number(), note: z.string().optional() }).strict().optional(),
  })
  .strict();

const HandNextSchema = z
  .object({ kind: z.literal('next'), what: z.string(), evidence: z.string(), done: z.string(), verify: z.string() })
  .strict();

const WordSchema = z
  .object({
    at: z.number(),
    text: z.string(),
    role: z.enum(['worker', 'reviewer']).optional(),
    about: z
      .discriminatedUnion('kind', [
        z.object({ kind: z.literal('ask'), question: z.string() }).strict(),
        z.object({ kind: z.literal('item'), n: z.number() }).strict(),
        z.object({ kind: z.enum(['agreed', 'declined']) }).strict(),
      ])
      .optional(),
  })
  .strict();

const TURN_KINDS = ['draft', 'opening', 'nudge', 'redo', 'conflict', 'broken', 'outside', 'page', 'back'] as const;
const TurnSchema = z
  .object({
    role: z.enum(['main', 'pick', 'worker', 'reviewer']),
    kind: z.enum(TURN_KINDS),
    nudge: z.enum(['result', 'commit', 'dirty', 'broke', 'verdict', 'evidence']).optional(),
    note: z.string().optional(),
    took: z.array(z.string()).optional(),
    wrong: z.array(z.string()).optional(),
    sent: z.boolean(),
    at: z.number().optional(),
    nudges: z.number().int(),
  })
  .strict();

const LimitSchema = z
  .object({
    why: z.literal('quota'),
    since: z.number(),
    tries: z.number().int(),
    until: z.number(),
    at: z.number(),
    unknownMs: z.number().optional(),
    known: z.literal(true).optional(),
  })
  .strict();

const OwedShape = { turn: TurnSchema.optional(), fails: z.number().int(), notBefore: z.number().optional(), limit: LimitSchema.optional(), gen: z.number().int() };

const LookSchema = z.discriminatedUnion('when', [
  z.object({ when: z.literal('always'), perDay: z.number().int().optional() }).strict(),
  z.object({ when: z.literal('cron'), cron: z.string().min(1), max: z.number().int().optional() }).strict(),
  z.object({ when: z.literal('never') }).strict(),
]);

const RoutineSchema = z
  .object({
    id: z.string().regex(ID),
    cron: z.string().min(1),
    what: z.string(),
    done: z.string().optional(),
    verify: z.string(),
    touches: z.array(z.string()).optional(),
    check: z.boolean().optional(),
    off: z.literal(true).optional(),
    since: z.number(),
    last: z.object({ planned: z.number(), n: z.number().int().optional(), skipped: z.enum(['busy', 'missed', 'paused']).optional() }).strict().optional(),
  })
  .strict();

const PAUSES = ['person', 'main', 'stopped', 'shelf', 'errors', 'fruitless', 'foreign', 'agent', 'topic'] as const;
const pauseFor = <W extends string>(why: z.ZodType<W>) => z.object({ why, note: z.string().optional(), at: z.number() }).strict();
const PAUSES_V6 = [...PAUSES, 'after'] as const;
const PauseSchema = pauseFor(z.enum([...PAUSES_V6, 'quota']));

const ProjectSchema = z
  .object({ host: z.string().min(1), dir: z.string().min(1), branch: z.string().min(1).optional(), remote: z.string().min(1).optional() })
  .strict();

const IterationSchema = z
  .object({
    v: z.literal(STATE_VERSION),
    id: z.string().regex(ID),
    name: z.string().min(1),
    project: ProjectSchema,
    home: z.string().min(1),
    platform: z.string().min(1),
    topics: z.object({ main: AddressSchema.optional() }).strict(),
    roles: z.object({ main: RoleChoiceSchema, worker: RoleChoiceSchema, reviewer: RoleChoiceSchema }).strict(),
    settings: z
      .object({
        merge: z.enum(['docs', 'paths', 'ask', 'all']),
        paths: z.array(z.string().min(1)).optional(),
        only: z.array(z.string().min(1)).optional(),
        quotaFloor: z.number(),
        cardAt: z.string(),
        checks: z.array(z.string().min(1)),
        setup: z.string().min(1).optional(),
        rules: z.object({ work: z.string().min(1).optional(), check: z.string().min(1).optional() }).strict().optional(),
        look: LookSchema.optional(),
        hours: z.object({ from: z.string(), to: z.string(), days: z.array(z.number().int()).optional() }).strict().optional(),
        after: z.string().min(1).optional(),
        afterAuto: z.literal(true).optional(),
        lines: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
        verify: z.enum(['some', 'none']).optional(),
        dailyTokenBudget: z.number().int().min(1).optional(),
      })
      .strict(),
    status: z.enum(['draft', 'running', 'paused', 'ended']),
    pause: PauseSchema.extend({ over: PauseSchema.optional() }).optional(),
    direction: z.object({ text: z.string(), version: z.number().int(), at: z.number(), by: z.enum(['person', 'main']) }).strict(),
    page: z.object({ text: z.string(), at: z.number() }).strict().optional(),
    pageSeen: z.object({ main: z.string().optional(), pick: z.string().optional() }).strict().optional(),
    oldPage: z.enum(['here', 'kept']).optional(),
    round: z.object({ n: z.number().int(), at: z.number(), items: z.number().int() }).strict(),
    ...OwedShape,
    lines: z.array(z.object({ n: z.number().int(), phase: z.enum(['prepare', 'work', 'check', 'merge']), stopped: z.literal(true).optional(), ...OwedShape }).strict()),
    pick: z
      .object({
        topic: AddressSchema.optional(),
        priorTopics: z.array(PastTopicSchema).optional(),
        jobs: z.array(z.number().int()),
        crossed: z.number().int().optional(),
        took: z.enum(['now', 'before']).optional(),
        asked: z.literal(true).optional(),
        looked: z.string().optional(),
        spent: TallySchema.optional(),
        room: z.number().int().optional(),
        look: z.number().optional(),
        ...OwedShape,
      })
      .strict()
      .optional(),
    entries: z.array(EntrySchema),
    gens: z.number().int(),
    rest: z.object({ until: z.number(), why: z.enum(['none', 'trouble']), at: z.number() }).strict().optional(),
    slow: z.object({ until: z.number(), at: z.number() }).strict().optional(),
    chat: z.enum(['clear', 'brief']).optional(),
    mainSince: z.number().optional(),
    recent: z.array(RecordSchema),
    gone: z.array(z.object({ role: z.enum(['pick', 'worker', 'reviewer']), at: AddressSchema, n: z.number().int().optional(), line: FurtherSchema.optional() }).strict()).optional(),
    over: z
      .array(
        z
          .object({
            n: z.number().int(),
            title: z.string(),
            outcome: OutcomeSchema,
            note: z.string().optional(),
            at: z.number(),
            topics: JobTopicsSchema,
            steps: z.array(StepSchema),
            unchecked: z.literal(true).optional(),
            delivery: RecordDeliverySchema.optional(),
            verification: RecordVerificationSchema.optional(),
            decision: RecordDecisionSchema.optional(),
          })
          .strict()
      )
      .optional(),
    asks: z.array(
      z
        .object({ id: z.number().int(), at: z.number(), question: z.string(), options: z.array(z.string()), direction: z.string().optional() })
        .strict()
    ),
    words: z.array(WordSchema),
    lastSaidAt: z.number().optional(),
    talk: z.number().optional(),
    answered: z.object({ at: z.number(), line: z.string(), failed: z.literal(true).optional() }).strict().optional(),
    items: z.number().int(),
    routines: z.array(RoutineSchema).optional(),
    looks: z
      .object({ since: z.number(), last: z.object({ planned: z.number(), skipped: z.enum(['missed', 'paused', 'full', 'hours']).optional() }).strict().optional() })
      .strict()
      .optional(),
    found: z.array(z.number()).optional(),
    askSeq: z.number().int(),
    nones: z.number().int(),
    troubles: z.number().int(),
    fruitless: z.number().int().optional(),
    mainSha: z.string().optional(),
    after: z.object({ sha: z.string(), jobs: z.array(z.number().int()), at: z.number(), ran: z.number().optional() }).strict().optional(),
    spent: z
      .object({
        since: z.number(),
        roles: z.object({ main: TallySchema.optional(), worker: TallySchema.optional(), reviewer: TallySchema.optional() }).strict(),
        other: TallySchema.optional(),
        daily: z.array(z.object({ day: z.string(), spent: TallySchema }).strict()).optional(),
      })
      .strict()
      .optional(),
    fresh: z.array(z.enum(['main', 'pick', 'worker', 'reviewer', 'worker-2', 'reviewer-2', 'worker-3', 'reviewer-3'])).optional(),
    sessions: z
      .array(
        z
          .object({
            id: z.string(),
            at: z.number(),
            cost: z.object({ amount: z.number(), currency: z.string() }).strict().optional(),
            unsure: z.literal(true).optional(),
          })
          .strict()
      )
      .optional(),
    card: z.object({ day: z.string(), at: z.number() }).strict().optional(),
    createdAt: z.number(),
    updatedAt: z.number(),
  })
  .strict();

/** Every project had a branch until v4; v5 lacked in-flight rework kinds and `restarted`; v6 lacked `pause.why = 'quota'`. */
const PauseV6Schema = pauseFor(z.enum(PAUSES_V6));
const SixthSchema = IterationSchema.extend({ v: z.literal(6), pause: PauseV6Schema.extend({ over: PauseV6Schema.optional() }).optional() });
const FifthSchema = SixthSchema.extend({ v: z.literal(5) });
const FourthSchema = FifthSchema.extend({ v: z.literal(4), project: ProjectSchema.required({ branch: true }) });
const ThirdSchema = FourthSchema.extend({ v: z.literal(3), pause: pauseFor(z.enum(PAUSES)).optional() });

const OlderSchema = ThirdSchema.omit({ lines: true, entries: true, pick: true, gens: true, slow: true, oldPage: true, mainSince: true, chat: true }).extend({
  v: z.union([z.literal(1), z.literal(2)]),
  clear: z.object({ state: z.enum(['page', 'open']), sent: z.boolean(), note: z.string().optional() }).strict().optional(),
  topics: z.object({ main: AddressSchema.optional(), worker: AddressSchema.optional(), reviewer: AddressSchema.optional() }).strict(),
  phase: z.enum(['choose', 'prepare', 'work', 'check', 'merge', 'wrap', 'rest']),
  turn: TurnSchema.omit({ took: true, wrong: true })
    .extend({ role: z.enum(['main', 'worker', 'reviewer']), kind: z.enum([...TURN_KINDS, 'result']) })
    .optional(),
  round: z
    .object({
      n: z.number().int(),
      at: z.number(),
      result: z
        .discriminatedUnion('kind', [
          HandNextSchema,
          z.object({ kind: z.literal('none'), looked: z.string() }).strict(),
          z.object({ kind: z.literal('ask') }).strict(),
        ])
        .optional(),
      paged: z.number().optional(),
      spent: TallySchema.optional(),
    })
    .strict(),
  rest: z
    .object({ until: z.number(), why: z.enum(['none', 'trouble', 'fruitless', 'quiet']), at: z.number(), full: z.literal(true).optional() })
    .strict()
    .optional(),
  told: z.string().optional(),
  pageSeen: z.string().optional(),
  gone: z.array(z.object({ role: z.enum(['worker', 'reviewer']), at: AddressSchema, n: z.number().int().optional() }).strict()).optional(),
  fresh: z.array(z.enum(['main', 'worker', 'reviewer'])).optional(),
  item: ItemSchema.optional(),
  shelf: z.array(ItemSchema),
});

// Drift between the persisted shape and the domain type fails to compile.
type _Aligned = [
  z.infer<typeof IterationSchema> extends Iteration ? true : never,
  Iteration extends z.infer<typeof IterationSchema> ? true : never,
  z.infer<typeof ThirdSchema | typeof FourthSchema | typeof FifthSchema | typeof SixthSchema> extends LastIteration ? true : never,
  z.infer<typeof OlderSchema> extends OlderIteration ? true : never,
  OlderIteration extends z.infer<typeof OlderSchema> ? true : never,
  z.infer<typeof RecordSchema> extends IterateRecord ? true : never,
  IterateRecord extends z.infer<typeof RecordSchema> ? true : never,
];
const _aligned: _Aligned = [true, true, true, true, true, true, true];

/** `older`: the file as it was, and the version it is of. */
type Read = { ok: true; it: Iteration; older?: { v: number; bytes: Buffer } } | { ok: false; error: string; newer?: true };

function readState(file: string): Read {
  let bytes: Buffer;
  let raw: unknown;
  try {
    bytes = fs.readFileSync(file);
    raw = JSON.parse(bytes.toString('utf8'));
  } catch (e) {
    return { ok: false, error: message(e) };
  }
  const v = (raw as { v?: unknown } | null)?.v;
  if (v === 1 || v === 2) {
    const older = OlderSchema.safeParse(raw);
    return older.success ? { ok: true, it: fromOlder(older.data), older: { v, bytes } } : unread(older.error, v);
  }
  if (v === 3 || v === 4 || v === 5 || v === 6) {
    const last = (v === 3 ? ThirdSchema : v === 4 ? FourthSchema : v === 5 ? FifthSchema : SixthSchema).safeParse(raw);
    return last.success ? { ok: true, it: fromLast(last.data), older: { v, bytes } } : unread(last.error, v);
  }
  const parsed = IterationSchema.safeParse(raw);
  return parsed.success ? { ok: true, it: parsed.data } : unread(parsed.error, v);
}

function unread({ issues }: z.ZodError, v: unknown): Read {
  const newer = (typeof v === 'number' && v > STATE_VERSION) || issues.every((i) => i.code === 'unrecognized_keys');
  const first = issues[0];
  return { ok: false, error: `${first?.path.join('.') || '(root)'} ${first?.message ?? ''}`.trim(), ...(newer ? { newer: true } : {}) };
}

export class IterateStore {
  private readonly items = new Map<string, Iteration>();
  private readonly logs = new Map<string, Map<string, IterateRecord>>();
  /** Those whose state as it is now could not be written. */
  private readonly unwritten = new Set<string>();
  /** State files that could not be read, for the page and the log. */
  readonly problems: string[] = [];

  constructor(
    private readonly dir: string,
    now: () => number = Date.now
  ) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') this.problem(`${dir} could not be read: ${message(e)}`);
    }
    for (const name of names) this.load(name, now());
  }

  private load(name: string, now: number): void {
    const file = path.join(this.dir, name);
    const read = readState(file);
    if (read.ok && `${read.it.id}.json` === name) {
      if (read.older) this.renew(file, read.it, read.older);
      else this.items.set(read.it.id, read.it);
      return;
    }
    const why = read.ok ? `it holds the iteration ${read.it.id}` : read.error;
    if (!read.ok && read.newer) return this.problem(`${file} was written by a newer version and is left as it is: ${why}`);
    const aside = `${file}.damaged-${now}`;
    try {
      fs.renameSync(file, aside);
      this.problem(`${file} is damaged and was set aside as ${path.basename(aside)}: ${why}`);
    } catch (e) {
      this.problem(`${file} is damaged (${why}) and could not be set aside: ${message(e)}`);
    }
  }

  /** The file of an older version in this one's shape. Until the copy is there, nothing is written over it. */
  private renew(file: string, it: Iteration, was: { v: number; bytes: Buffer }): void {
    const copy = olderCopy(file, was.v);
    let first: boolean;
    try {
      first = keepOnce(copy, was.bytes);
      // From version 3 on it is not the status page of before there was a list.
      if (it.page && was.v < 3) this.keepPage(it.id, it.page.text);
    } catch (e) {
      return this.problem(`${file} is of version ${was.v} and is left as it is, because no copy of it could be kept: ${message(e)}`);
    }
    console.log(`[iterate] ${it.id}: its state is of version ${was.v} and is written as version ${STATE_VERSION} from here on; ${first ? `the file as it was is kept as ${path.basename(copy)}` : `the file as it was is not kept, ${path.basename(copy)} is from the first time`}`);
    this.save(it);
  }

  /**
   * The status page of before there was a list, beside the log: the next picking boils it down, and what it leaves out
   * would be nowhere else. Another text than the one that is there goes under that. Throws when it cannot be kept.
   */
  keepPage(id: string, text: string): void {
    const file = path.join(this.dirOf(id), 'page-before-list.md');
    const there = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (!text.trim() || there.includes(text.trim())) return;
    fs.mkdirSync(this.dirOf(id), { recursive: true, mode: 0o700 });
    writeWhole(file, Buffer.from(there ? `${there.trimEnd()}\n\n---\n\n${text}` : text, 'utf8'));
  }

  private problem(text: string): void {
    this.problems.push(text);
    console.error(`[iterate] ${text}`);
  }

  list(): Iteration[] {
    return [...this.items.values()].sort((a, b) => a.createdAt - b.createdAt);
  }

  get(id: string): Iteration | undefined {
    return this.items.get(id);
  }

  /** Whether the id is free: neither in use nor on a file that was not loaded. */
  free(id: string): boolean {
    return ID.test(id) && !this.items.has(id) && !fs.existsSync(path.join(this.dir, `${id}.json`)) && !fs.existsSync(this.dirOf(id));
  }

  /** The records first, then the state: a crash between the two repeats the event, and its records replace themselves. */
  save(it: Iteration, records: readonly IterateRecord[] = []): void {
    this.items.set(it.id, it);
    this.unwritten.add(it.id);
    try {
      fs.mkdirSync(this.dirOf(it.id), { recursive: true, mode: 0o700 });
      if (records.length) this.append(it.id, records);
      const file = path.join(this.dir, `${it.id}.json`);
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(it, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, file);
      this.unwritten.delete(it.id);
    } catch (e) {
      console.error(`[iterate] ${it.id}: its state could not be written; a restart would go back to the last one that was: ${message(e)}`);
    }
  }

  /** Whether its state as it is now is there after a power cut too: asked before what may never be done a second time. */
  holds(id: string): boolean {
    if (this.unwritten.has(id)) return false;
    try {
      for (const at of [path.join(this.dir, `${id}.json`), this.dir]) {
        const fd = fs.openSync(at, 'r');
        try {
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
      }
      return true;
    } catch (e) {
      console.error(`[iterate] ${id}: its state could not be put on the disk: ${message(e)}`);
      return false;
    }
  }

  private append(id: string, written: readonly IterateRecord[]): void {
    const log = this.logOf(id);
    const records = written.map((r) => refilled(r, log.get(r.key)));
    for (const r of records) {
      log.delete(r.key);
      log.set(r.key, r);
    }
    const file = this.logFile(id);
    // A line cut off by a crash would swallow the next one.
    const broken = !endsLine(file);
    fs.appendFileSync(file, `${broken ? '\n' : ''}${records.map((r) => JSON.stringify(r)).join('\n')}\n`, { mode: 0o600 });
  }

  /** Every record, oldest first, each key once with what was last written under it. */
  records(id: string): IterateRecord[] {
    return [...this.logOf(id).values()];
  }

  record(id: string, key: string): IterateRecord | undefined {
    return this.logOf(id).get(key);
  }

  private logOf(id: string): Map<string, IterateRecord> {
    const known = this.logs.get(id);
    if (known) return known;
    const log = new Map<string, IterateRecord>();
    let bad = 0;
    for (const line of readLines(this.logFile(id))) {
      const rec = parseLine(line);
      if (!rec) {
        bad++;
        continue;
      }
      log.delete(rec.key);
      log.set(rec.key, rec);
    }
    if (bad) console.warn(`[iterate] ${id}: skipped ${bad} line(s) of ${this.logFile(id)} that could not be read`);
    this.logs.set(id, log);
    return log;
  }

  remove(id: string): void {
    this.items.delete(id);
    this.logs.delete(id);
    this.unwritten.delete(id);
    const file = path.join(this.dir, `${id}.json`);
    for (const f of [file, ...Array.from({ length: STATE_VERSION - 1 }, (_, i) => olderCopy(file, i + 1))]) fs.rmSync(f, { force: true });
    fs.rmSync(this.dirOf(id), { recursive: true, force: true });
  }

  /** Its log, evidence and command logs, on the gateway. */
  dirOf(id: string): string {
    return path.join(this.dir, id);
  }

  private logFile(id: string): string {
    return path.join(this.dirOf(id), 'log.jsonl');
  }
}

const olderCopy = (file: string, v: number): string => `${file}.v${v}`;

/** Whole or not at all, and never over one that is there: that one is from before anything was changed. False: there was one. */
function keepOnce(file: string, bytes: Buffer): boolean {
  if (fs.existsSync(file)) return false;
  writeWhole(file, bytes);
  return true;
}

/** Whole or not at all, and on the disk when this returns. */
function writeWhole(file: string, bytes: Buffer): void {
  // One name, so that the next try uses up what a crash left.
  const tmp = `${file}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, bytes);
    // The original is written over next: a name without its bytes would be all that a power cut leaves.
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

function parseLine(line: string): IterateRecord | undefined {
  try {
    const parsed = RecordSchema.safeParse(JSON.parse(line));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function readLines(file: string): string[] {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`[iterate] ${file} could not be read: ${message(e)}`);
    return [];
  }
}

function endsLine(file: string): boolean {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const { size } = fs.fstatSync(fd);
      if (size === 0) return true;
      const last = Buffer.alloc(1);
      fs.readSync(fd, last, 0, 1, size - 1);
      return last[0] === 0x0a;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return true;
  }
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
