import { createHash } from 'node:crypto';
import path from 'node:path';
import { briefOf } from '../../core/iterate-record.js';
import { DEFAULT_ITERATE_SETTINGS, type IterateRecord, type Role } from '../../core/iterate.js';
import type {
  IteratePanel,
  IteratePanelDetail,
  IteratePanelForm,
  IteratePanelItem,
  IteratePanelOp,
  IteratePanelResult,
  IteratePanelRow,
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
    },
    direction: { text: '# Direction\n\nKeep the first run short.', version: 1, at: 1_000, by: 'person' },
    page: { ok: true, text: '# Where it stands\n\nNothing yet.', mtimeMs: 1, size: 30, sha256: '0'.repeat(64) },
    settings: { ...DEFAULT_ITERATE_SETTINGS },
    roles: { main: { ...follow }, worker: { ...follow }, reviewer: { ...follow } },
    shelf: [],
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

export function fakeIteratePanel(opts: FakeIterateOptions): FakeIteratePanel {
  const now = opts.now ?? Date.now;
  const listeners = new Set<() => void>();
  const all = new Map<string, IteratePanelDetail>();
  const older = new Map<string, IterateRecord[]>();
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
    ...opts.form,
  };

  const settle = (d: IteratePanelDetail): void => {
    d.row.waiting = d.shelf.filter((i) => i.state === 'waiting' || i.state === 'blocked').length;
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
      Object.assign(d.row, { phase: 'wrap', wait: { why: 'turn', role: 'main' } });
      return undefined;
    },
    accept: (d, op) => {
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
    direction: (d, op) => {
      if (op.version !== d.direction.version) return 'conflict';
      d.direction = { text: op.text, version: op.version + 1, at: now(), by: 'person' };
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
      detail.settings = { ...detail.settings, ...input.settings };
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
        d.settings = { ...d.settings, ...edit.settings };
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
    records(id, before) {
      const list = older.get(id) ?? [];
      const from = before === undefined ? 0 : list.findIndex((r) => r.key === before) + 1;
      return { records: list.slice(from, from + RECORDS_PAGE).map(briefOf), more: list.length > from + RECORDS_PAGE };
    },
    record: (id, key) => older.get(id)?.find((r) => r.key === key),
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
