import { createHash } from 'node:crypto';
import path from 'node:path';
import { DEFAULT_ITERATE_SETTINGS, settingsWith, type IterateEntry, type IterateRecord, type Role } from '../../core/iterate.js';
import { failedAfter } from '../../core/iterate-after.js';
import type { EntryWait } from '../../core/iterate-list.js';
import { goalOf } from '../../core/iterate-when.js';
import { briefOf, mentions } from '../../core/iterate-record.js';
import { dailyTokenUsage } from '../../core/iterate-tally.js';
import { formatDay } from '../../core/schedule.js';
import type {
  IteratePanel,
  IteratePanelDetail,
  IteratePanelEntry,
  IteratePanelForm,
  IteratePanelItem,
  IteratePanelOp,
  IteratePanelResult,
  IteratePanelRow,
  IterateSubagentItem,
} from '../workbench.js';

/**
 * An `IteratePanel` that keeps its iterations in memory and does what it is told: what the web UI's
 * tests, its browser test and a screenshot rig talk to in place of daemon/iterate-panel.ts.
 */

type DeepPartial<T> = T extends readonly unknown[] ? T : T extends object ? { [K in keyof T]?: DeepPartial<T[K]> } : T;

export function sampleItem(n: number, over: Partial<IteratePanelItem> = {}): IteratePanelItem {
  return {
    n,
    title: `Job ${n}`,
    what: `Do job ${n}.`,
    evidence: 'The run on Tuesday stopped at step 3.',
    done: 'The run gets past step 3.',
    verify: 'Run it.',
    state: 'waiting',
    reason: 'Ran it twice; both got to the end.',
    files: [],
    commit: 'c'.repeat(40),
    base: 'b'.repeat(40),
    changed: ['src/run.ts'],
    sentBack: 0,
    doneAt: 1_000,
    ...over,
  };
}

/** Something on the list that nobody works on yet: queued unless told otherwise. */
export function sampleEntry(n: number, over: Partial<IteratePanelEntry> = {}): IteratePanelEntry {
  return { n, title: `Job ${n}`, state: 'queued', source: 'main', at: 1_000, crossable: true, check: { need: true, open: true }, ...over };
}

const NO_COUNTS = { candidate: 0, rough: 0, queued: 0, doing: 0, waiting: 0, doneToday: 0 };

export function sampleIteration(over: DeepPartial<IteratePanelDetail> = {}): IteratePanelDetail {
  const follow = { choice: { follow: true as const }, now: { agent: 'alpha' } };
  const base: IteratePanelDetail = {
    row: {
      id: 'abc123',
      name: 'sample-app',
      project: { dir: '/home/me/projects/sample-app', branch: 'main' },
      status: 'running',
      topics: {},
      round: 3,
      phase: 'choose',
      wait: { why: 'turn', role: 'main' },
      waiting: 0,
      asks: [],
      lines: [],
      counts: { ...NO_COUNTS },
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
    },
    direction: { text: '# Direction\n\nKeep the first run short.', version: 1, at: 1_000, by: 'person' },
    page: { ok: true, text: '# Where it stands\n\nNothing yet.', mtimeMs: 1, size: 30, sha256: '0'.repeat(64) },
    settings: { ...DEFAULT_ITERATE_SETTINGS },
    roles: { main: { ...follow }, worker: { ...follow }, reviewer: { ...follow } },
    shelf: [],
    entries: [],
    routines: [],
    asks: [],
    recent: [],
    createdAt: 1_000,
  };
  const { row, ...rest } = over;
  return { ...base, ...(rest as Partial<IteratePanelDetail>), row: { ...base.row, ...(row as Partial<IteratePanelRow>) } };
}

export interface FakeIteratePanel extends IteratePanel {
  /** `<what> <id> <json>` of every write, in order. */
  readonly calls: string[];
  readonly all: Map<string, IteratePanelDetail>;
  readonly older: Map<string, IterateRecord[]>;
  readonly finishedSubagents: Map<string, IterateSubagentItem[]>;
  /** By `<iteration>/<number>`: what `entry` has of one besides what the detail says. */
  readonly whole: Map<string, Partial<IterateEntry>>;
  problems: string[];
  /** Change one and tell whoever listens. */
  change(id: string, patch: (d: IteratePanelDetail) => void): void;
  put(detail: IteratePanelDetail): void;
}

export interface FakeIterateOptions {
  readonly evidenceDir: string;
  readonly form?: Partial<IteratePanelForm>;
  readonly now?: () => number;
  /** How long an accepted job takes to land; it stays on its way in when absent. */
  readonly landMs?: number;
  /** Told of each call as it is made, before it is answered. */
  readonly onCall?: (calls: readonly string[]) => void;
}

const RECORDS_PAGE = 30;

function settleTodayTokens(d: IteratePanelDetail, nowMs: number): IteratePanelRow['todayTokens'] {
  if (d.spent !== undefined || d.settings.dailyTokenBudget !== undefined) {
    return dailyTokenUsage(d.spent, d.settings.dailyTokenBudget, formatDay(nowMs, d.row.tz));
  }
  return d.row.todayTokens ?? { recorded: false };
}

export function fakeIteratePanel(opts: FakeIterateOptions): FakeIteratePanel {
  const now = opts.now ?? Date.now;
  const listeners = new Set<() => void>();
  const all = new Map<string, IteratePanelDetail>();
  const older = new Map<string, IterateRecord[]>();
  const finishedSubagents = new Map<string, IterateSubagentItem[]>();
  const whole = new Map<string, Partial<IterateEntry>>();
  const calls: string[] = [];
  const called = (call: string): void => {
    calls.push(call);
    opts.onCall?.(calls);
  };
  const agents = opts.form?.agents ?? [{ id: 'alpha' }, { id: 'beta' }];
  const form: IteratePanelForm = {
    agents,
    groups: [...new Set(agents.map((a) => a.host))].map((host) => ({
      name: host ?? 'this machine',
      agents: agents.filter((a) => a.host === host).map(({ id }) => ({ id, harness: 'claude', kind: 'Claude Code' })),
    })),
    defaults: { main: { agent: 'alpha' }, worker: { agent: 'alpha' }, reviewer: { agent: 'beta' } },
    settings: { ...DEFAULT_ITERATE_SETTINGS },
    tz: 'UTC',
    ...opts.form,
  };

  /** The one line there is follows from the job in hand, and so does whether one is picked. Several stand as they are given. */
  const settleLines = (row: IteratePanelRow): void => {
    if (row.lines.length > 1) return;
    const { phase, item } = row;
    const { main: _main, ...topics } = row.topics;
    row.lines = item && (phase === 'prepare' || phase === 'work' || phase === 'check' || phase === 'merge') ? [{ ...item, phase, topics, ...(row.wait ? { wait: row.wait } : {}) }] : [];
    if (row.status === 'running' && phase === 'choose') row.pick ??= { since: now(), ...(row.topics.main ? { topic: row.topics.main } : {}) };
    else if (row.lines.length === 0) delete row.pick;
  };
  /** The list and its counts follow from the job in hand, the shelf and what else is on it. */
  const settle = (d: IteratePanelDetail): void => {
    const { row } = d;
    const { item } = row;
    const waitingShelf = d.shelf.filter((i) => i.state === 'waiting' || i.state === 'blocked');
    row.waiting = waitingShelf.length;
    const waitingAt = waitingShelf.reduce<number | undefined>((min, i) => (i.state === 'blocked' ? min : min === undefined || i.doneAt < min ? i.doneAt : min), undefined);
    if (waitingAt !== undefined) row.waitingAt = waitingAt;
    else delete row.waitingAt;
    const blocked = waitingShelf.filter((i) => i.state === 'blocked').map((i) => ({ n: i.n, title: i.title, at: i.doneAt, ...(i.note ? { note: i.note } : {}) }));
    if (blocked.length) row.blocked = blocked;
    else delete row.blocked;
    settleLines(row);
    const known = (n: number): Partial<IteratePanelEntry> => d.entries.find((e) => e.n === n) ?? {};
    const doing = (row.lines.length > 1 ? row.lines : item ? [item] : []).map((j) => ({ ...sampleEntry(j.n, { title: j.title, sentBack: j.sentBack }), at: j.since, ...known(j.n), state: 'doing' as const, crossable: false }));
    const waiting = d.shelf.map((i) => ({ ...sampleEntry(i.n, { title: i.title, sentBack: i.sentBack }), at: i.doneAt, ...known(i.n), state: 'waiting' as const, crossable: false, item: i }));
    const taken = new Set([...doing, ...waiting].map((e) => e.n));
    const next = d.entries.filter((e) => !taken.has(e.n) && e.state !== 'doing' && e.state !== 'waiting');
    d.entries = [...waiting, ...doing, ...next];
    for (const e of d.entries) {
      if (e.wait?.why !== 'queue') delete e.wait;
      if (e.state === 'queued' && row.status !== 'ended') e.wait = e.notBefore !== undefined && e.notBefore > now() ? { why: 'time', until: e.notBefore } : waitOf(d, e, [...doing, ...waiting]);
      else if (e.state !== 'waiting') delete e.item;
    }
    const count = (state: IteratePanelEntry['state']): number => d.entries.filter((e) => e.state === state).length;
    row.counts = { candidate: count('candidate'), rough: count('rough'), queued: count('queued'), doing: count('doing'), waiting: count('waiting'), doneToday: row.counts.doneToday };
    row.todayTokens = settleTodayTokens(d, now());
    if (row.status === 'running' && !row.pick && (count('queued') < goalOf(d.settings.look) || count('rough') > 0)) row.canPick = true;
    else delete row.canPick;
    d.row.asks = d.asks.map(({ direction, ...ask }) => ({ ...ask, ...(direction !== undefined ? { direction: true as const } : {}) }));
  };
  const tell = (): void => {
    for (const l of listeners) l();
  };
  const change = (id: string, patch: (d: IteratePanelDetail) => void): void => {
    const d = all.get(id);
    if (!d) return;
    patch(d);
    settle(d);
    tell();
  };
  const waitOf = (d: IteratePanelDetail, e: IteratePanelEntry, taken: readonly IteratePanelEntry[]): EntryWait => {
    if (d.row.status === 'paused') return { why: 'paused' };
    if (d.row.status === 'draft') return { why: 'draft' };
    const held = d.row.project.branch === undefined ? d.shelf.find((i) => i.state === 'waiting' || i.state === 'blocked') : undefined;
    if (held) return { why: 'entry', n: held.n };
    const under = (a: string, b: string): boolean => a === b || (b.endsWith('/') && a.startsWith(b));
    const hit = taken.find((t) => (t.item?.changed ?? t.touches ?? []).some((a) => e.touches?.some((b) => under(a, b) || under(b, a))));
    return hit ? { why: 'entry', n: hit.n } : { why: 'line' };
  };
  const put = (given: IteratePanelDetail): void => {
    const detail = structuredClone(given);
    settle(detail);
    all.set(detail.row.id, detail);
    tell();
  };
  const copy = (id: string): IteratePanelResult => {
    const d = all.get(id);
    return d ? { ok: true, detail: structuredClone(d) } : { ok: false, error: 'no such iteration' };
  };
  const record = (d: IteratePanelDetail, item: IteratePanelItem, outcome: IterateRecord['outcome'], note?: string): void => {
    const rec: IterateRecord = {
      key: String(item.n),
      at: now(),
      outcome,
      title: item.title,
      ...(note ? { note } : {}),
      ...(item.files.length ? { evidence: item.files } : {}),
      ...(item.topics ? { topics: item.topics } : {}),
    };
    d.recent = [...d.recent.filter((r) => r.key !== rec.key), rec];
    older.set(d.row.id, [rec, ...(older.get(d.row.id) ?? []).filter((r) => r.key !== rec.key)]);
  };
  const land = (id: string, items: readonly number[]): void => {
    if (opts.landMs === undefined) return;
    setTimeout(() => {
      change(id, (d) => {
        for (const item of d.shelf.filter((i) => items.includes(i.n) && i.state === 'accepted')) {
          d.shelf = d.shelf.filter((i) => i !== item);
          record(d, item, 'landed');
        }
      });
    }, opts.landMs).unref?.();
  };

  const OPS: { [K in IteratePanelOp['op']]?: (d: IteratePanelDetail, op: Extract<IteratePanelOp, { op: K }>) => string | undefined } = {
    skip: (d, op) => {
      if (d.row.item) record(d, sampleItem(d.row.item.n, { title: d.row.item.title }), 'skipped', op.reason);
      delete d.row.item;
      Object.assign(d.row, { phase: 'rest', wait: { why: 'turn' } });
      return undefined;
    },
    accept: (d, op) => {
      if (op.items.some((n) => !d.shelf.some((i) => i.n === n && (i.state === 'waiting' || i.state === 'blocked')))) return 'conflict';
      for (const i of d.shelf) if (op.items.includes(i.n)) i.state = 'accepted';
      land(d.row.id, op.items);
      return undefined;
    },
    refuse: (d, op) => {
      const item = d.shelf.find((i) => i.n === op.item);
      if (item) record(d, item, 'refused', op.reason);
      d.shelf = d.shelf.filter((i) => i !== item);
      return undefined;
    },
    after: (d) => {
      const last = d.settings.after ? failedAfter({ after: d.row.after, recent: d.recent }) : undefined;
      if (!last) return 'conflict';
      d.row.after = { ...last, at: now() };
      return undefined;
    },
    direction: (d, op) => {
      if (op.version !== d.direction.version) return 'conflict';
      d.direction = { text: op.text, version: op.version + 1, at: now(), by: 'person' };
      return undefined;
    },
    add: (d, op) => {
      const n = Math.max(0, ...d.entries.map((e) => e.n), ...(older.get(d.row.id) ?? []).map((r) => Number(r.key) || 0), ...d.recent.map((r) => Number(r.key) || 0)) + 1;
      const title = op.text.split('\n')[0]!.slice(0, 100);
      const at = d.entries.findIndex((e) => (e.state === 'queued' || e.state === 'rough') && e.source !== 'person');
      d.entries.splice(at < 0 ? d.entries.length : at, 0, sampleEntry(n, { title, state: 'rough', source: 'person', at: now(), words: op.text.slice(0, 200), ...(op.at !== undefined ? { notBefore: op.at } : {}) }));
      whole.set(`${d.row.id}/${n}`, { words: op.text });
      return undefined;
    },
    when: (d, op) => {
      const item = d.entries.find((e) => e.n === op.item && e.crossable);
      if (!item) return 'conflict';
      if (op.at === null) delete item.notBefore;
      else item.notBefore = op.at;
      return undefined;
    },
    routine: (d, { op: _op, id, off, ...said }) => {
      const was = d.routines.find((r) => r.id === id);
      if (id !== undefined && !was) return 'conflict';
      const next = { ...said, id: id ?? `rout${String(d.routines.length).padStart(2, '0')}`, since: now(), ...(was?.last ? { last: was.last } : {}), ...(off ? { off: true as const } : { next: now() + 3_600_000 }) };
      d.routines = was ? d.routines.map((r) => (r === was ? next : r)) : [...d.routines, next];
      return undefined;
    },
    routineDrop: (d, op) => {
      if (!d.routines.some((r) => r.id === op.id)) return 'conflict';
      d.routines = d.routines.filter((r) => r.id !== op.id);
      return undefined;
    },
    move: (d, op) => {
      const item = d.entries.find((e) => e.n === op.item && e.crossable);
      if (!item || (op.before !== null && !d.entries.some((e) => e.n === op.before && e.crossable))) return 'conflict';
      const rest = d.entries.filter((e) => e !== item);
      rest.splice(op.before === null ? rest.length : rest.findIndex((e) => e.n === op.before), 0, item);
      d.entries = rest;
      return undefined;
    },
    cross: (d, op) => {
      const item = d.entries.find((e) => e.n === op.item);
      if (!item?.crossable) return 'conflict';
      d.entries = d.entries.filter((e) => e !== item);
      older.set(d.row.id, [{ key: String(item.n), at: now(), outcome: 'declined', title: item.title, ...(op.reason ? { note: op.reason } : {}) }, ...(older.get(d.row.id) ?? [])]);
      return undefined;
    },
    verify: (d, op) => {
      const item = d.entries.find((e) => e.n === op.item);
      if (!item?.check.open) return 'conflict';
      item.check = { need: op.need, open: true, by: 'person' };
      return undefined;
    },
    dismiss: (d, op) => {
      const ask = d.asks.find((a) => a.id === op.ask);
      d.asks = d.asks.filter((a) => a !== ask);
      if (ask?.direction !== undefined && op.agree) {
        d.direction = { text: ask.direction, version: d.direction.version + 1, at: now(), by: 'main' };
      }
      return undefined;
    },
    delete: (d, op) => {
      const waiting = d.shelf.filter((i) => i.state === 'waiting' || i.state === 'blocked').map((i) => i.n);
      return waiting.join() === [...op.waiting].join() ? undefined : 'conflict';
    },
    clear: (d) => {
      if (d.row.status === 'draft') d.row.wait = { why: 'turn', role: 'main' };
      return undefined;
    },
    pause: (d) => {
      Object.assign(d.row, { status: 'paused', pause: { why: 'person', at: now() }, wait: { why: 'paused' } });
      return undefined;
    },
    end: (d) => {
      Object.assign(d.row, { status: 'ended', wait: { why: 'ended' } });
      delete d.row.pause;
      delete d.row.item;
      return undefined;
    },
  };
  const go = (d: IteratePanelDetail): undefined => {
    Object.assign(d.row, { status: 'running', wait: { why: 'turn', role: 'main' }, ...(d.row.item ? {} : { phase: 'choose' }) });
    delete d.row.pause;
  };

  return {
    calls,
    all,
    older,
    finishedSubagents,
    whole,
    problems: [],
    change,
    put,
    list() {
      return { rows: [...all.values()].map((d) => structuredClone(d.row)), problems: [...this.problems] };
    },
    async detail(id) {
      const d = all.get(id);
      return d ? structuredClone(d) : undefined;
    },
    form: () => structuredClone(form),
    async create(input) {
      called(`new - ${JSON.stringify(input)}`);
      if (input.dir.includes('not-a-repo')) return { ok: false, error: `${input.dir} is not in a git repository` };
      const id = `new${String(all.size).padStart(3, '0')}`;
      const detail = sampleIteration({
        row: {
          id,
          name: input.name ?? input.dir.split('/').pop() ?? id,
          project: { dir: input.dir, branch: 'main', ...(input.host ? { host: input.host } : {}) },
          status: 'draft',
          round: 0,
        },
        direction: { text: input.direction ?? '', version: 1, at: now(), by: 'person' },
        page: { ok: true, text: '', missing: true },
        createdAt: now(),
      });
      detail.settings = settingsWith(detail.settings, input.settings);
      for (const role of ['main', 'worker', 'reviewer'] as const) {
        const choice = input.roles?.[role] ?? { follow: true };
        detail.roles[role] = { choice, now: choice.follow ? form.defaults[role] : { agent: choice.agent } };
      }
      put(detail);
      return copy(id);
    },
    async edit(id, edit) {
      called(`edit ${id} ${JSON.stringify(edit)}`);
      change(id, (d) => {
        if (edit.name) d.row.name = edit.name;
        d.settings = settingsWith(d.settings, edit.settings);
        for (const [role, choice] of Object.entries(edit.roles ?? {}) as Array<['main' | 'worker' | 'reviewer', { follow: true }]>) {
          d.roles[role] = { ...d.roles[role], choice };
        }
      });
      return copy(id);
    },
    async op(id, op) {
      called(`${op.op} ${id} ${JSON.stringify(op)}`);
      const d = all.get(id);
      if (!d) return { ok: false, error: 'no such iteration' };
      const refused = (OPS[op.op] as ((d: IteratePanelDetail, op: IteratePanelOp) => string | undefined) | undefined ?? go)(d, op);
      if (refused) return { ok: false, error: 'it was changed meanwhile', conflict: true };
      if (op.op === 'delete') {
        all.delete(id);
        tell();
        return { ok: true, deleted: true };
      }
      settle(d);
      tell();
      return copy(id);
    },
    async writePage(id, text, expect) {
      called(`page ${id} ${JSON.stringify({ text, expect })}`);
      const d = all.get(id);
      if (!d) return { ok: false, error: 'no such iteration' };
      const held = d.page.ok && !d.page.missing ? d.page.sha256 : undefined;
      if (!expect.force && held !== expect.sha256) return { ok: false, error: 'it was changed meanwhile', conflict: true };
      d.page = { ok: true, text, mtimeMs: now(), size: text.length, sha256: createHash('sha256').update(text).digest('hex') };
      return { ok: true, page: structuredClone(d.page) };
    },
    entry(id, n) {
      const e = all.get(id)?.entries.find((x) => x.n === n);
      if (!e) return undefined;
      const { wait: _wait, crossable: _crossable, item, task, check: { open: _open, by, ...said }, ...short } = e;
      const asked = item && { what: item.what, evidence: item.evidence, done: item.done, verify: item.verify };
      const none = { startedAt: e.at, checks: 0, conflicts: 0, rechecks: 0 };
      return structuredClone({ ...none, ...short, ...(task ? { task: task.id } : {}), ...(by ? { check: { ...said, by } } : {}), sentBack: e.sentBack ?? 0, ...asked, ...(item ? { files: item.changed, commit: item.commit, base: item.base, steps: item.steps, picked: item.picked } : {}), ...whole.get(`${id}/${n}`) });
    },
    records(id, before, q) {
      const list = (older.get(id) ?? []).filter((r) => !q || mentions(r, q));
      const from = before === undefined ? 0 : list.findIndex((r) => r.key === before) + 1;
      return { records: list.slice(from, from + RECORDS_PAGE).map(briefOf), more: list.length > from + RECORDS_PAGE };
    },
    record: (id, key) => older.get(id)?.find((r) => r.key === key),
    subagents(id, pageOpts) {
      if (!all.has(id)) return undefined;
      const list = finishedSubagents.get(id) ?? [];
      const limit = Math.max(1, Math.min(100, pageOpts?.limit ?? 20));
      let start = 0;
      if (pageOpts?.before) {
        const sep = pageOpts.before.indexOf(':');
        const curAt = Number(pageOpts.before.slice(0, sep));
        const curId = pageOpts.before.slice(sep + 1);
        start = list.findIndex((i) => i.finishedAt < curAt || (i.finishedAt === curAt && i.id < curId));
        if (start < 0) start = list.length;
      }
      const slice = list.slice(start, start + limit);
      const hasMore = start + slice.length < list.length;
      const last = slice.at(-1);
      return {
        items: slice,
        total: list.length,
        hasMore,
        ...(hasMore && last ? { nextCursor: `${last.finishedAt}:${last.id}` } : {}),
      };
    },
    async evidence(id, file) {
      const known =
        all.has(id) &&
        [...all.get(id)!.shelf.map((i) => i.files), ...[...all.get(id)!.recent, ...(older.get(id) ?? [])].map((r) => r.evidence ?? [])].flat();
      const hit = known ? known.find((f) => f.file === file) : undefined;
      return hit ? { path: path.join(opts.evidenceDir, file), name: hit.name, size: hit.size } : undefined;
    },
    markOf(ref) {
      const roleIn = (topics: Partial<Record<Role, string>> | undefined): Role | undefined =>
        (['main', 'worker', 'reviewer'] as const).find((r) => topics?.[r] !== undefined && topics[r] === ref.thread);
      for (const d of all.values()) {
        const { id, topics, item } = d.row;
        const now = roleIn(topics);
        if (now === 'main') return { id, role: now, row: structuredClone(d.row) };
        if (now) return { id, role: now, ...(item ? { job: item.n } : {}) };
        for (const i of d.shelf) {
          const role = roleIn(i.topics);
          if (role) return { id, role, job: i.n, state: i.state };
        }
        for (const r of [...d.recent, ...(older.get(id) ?? [])]) {
          const role = roleIn(r.topics);
          if (role) return { id, role, job: Number(r.key), state: 'over' };
        }
      }
      return undefined;
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
