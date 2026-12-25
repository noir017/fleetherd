import type { IterateRecord } from '../../../../../core/iterate.js';
import type {
  IteratePanelDetail,
  IteratePanelEdit,
  IteratePanelError,
  IteratePanelForm,
  IteratePanelNew,
  IteratePanelOp,
  IteratePanelRow,
  IterateEntry,
} from '../../../../workbench.js';
import type { FilesPanelExpect } from '../../../../workbench.js';
import { Emitter, type Event } from '../../base/event.js';
import type { Disposable } from '../../base/lifecycle.js';
import { t as tr } from '../../i18n/index.js';
import type { PluginContext } from '../../plugins/api.js';
import { type AgentModelChoices, AgentModels, failureText } from '../../services/agent-models.js';
import type { DetailResult, Done, IterateEntryResponse, IterateFormResponse, IterateListResponse, IterateRecordResponse, IterateRecordsResponse, PageResult } from './types.js';

export interface IterateListState {
  readonly enabled: boolean;
  readonly rows: readonly IteratePanelRow[] | null;
  readonly problems: readonly string[];
  /** Why the list on screen may be old. */
  readonly note: string | null;
}

/** The iterations as the daemon last told them, and every request about them. */
export class IterateStore implements Disposable {
  private readonly _ctx: PluginContext;
  private readonly _changed = new Emitter<void>();
  private readonly _models: AgentModels;
  private _list: IterateListState = { enabled: true, rows: null, problems: [], note: null };
  private _seq = 0;
  private _marks = '';
  private _listed = '';
  private _disposed = false;

  readonly onDidChange: Event<void> = this._changed.event;

  constructor(ctx: PluginContext) {
    this._ctx = ctx;
    this._models = new AgentModels(ctx.api);
  }

  list(): IterateListState {
    return this._list;
  }

  row(id: string | undefined): IteratePanelRow | undefined {
    return id ? this._list.rows?.find((r) => r.id === id) : undefined;
  }

  async load(): Promise<void> {
    const seq = ++this._seq;
    let next: IterateListState;
    try {
      const data = await this._ctx.api.get<IterateListResponse>('/api/iterate');
      next = { enabled: data.enabled, rows: data.rows, problems: data.problems, note: null };
    } catch (err) {
      next = { ...this._list, note: failureText(err) };
    }
    if (this._disposed || seq !== this._seq) return;
    this._list = next;
    this._changed.fire();
  }

  /** The topic list moved: read the iterations again if a row of theirs did, or draw their links again if a job's topic came or went. */
  follow(topics: readonly unknown[]): void {
    const ours = topics as ReadonlyArray<{ id?: string; iterate?: { row?: unknown } }>;
    const marks = JSON.stringify(ours.flatMap((t) => t.iterate?.row ?? []));
    const listed = ours.flatMap((t) => (t.iterate ? [t.id] : [])).join();
    if (listed !== this._listed) {
      this._listed = listed;
      this._changed.fire();
    }
    if (marks === this._marks) return;
    this._marks = marks;
    void this.load();
  }

  detail(id: string): Promise<DetailResult> {
    return this._ask(() => this._ctx.api.get<DetailResult>(`/api/iterate/one?id=${encodeURIComponent(id)}`));
  }

  async form(): Promise<Done<{ form: IteratePanelForm }>> {
    return this._ask(() => this._ctx.api.get<IterateFormResponse>('/api/iterate/form'));
  }

  records(id: string, before?: string, q?: string): Promise<Done<{ records: IterateRecord[]; more: boolean }>> {
    const from = (before === undefined ? '' : `&before=${encodeURIComponent(before)}`) + (q ? `&q=${encodeURIComponent(q)}` : '');
    return this._ask(async () => ({
      ok: true,
      ...(await this._ctx.api.get<IterateRecordsResponse>(`/api/iterate/records?id=${encodeURIComponent(id)}${from}`)),
    }));
  }

  /** One of them whole. */
  record(id: string, key: string): Promise<Done<{ record: IterateRecord }>> {
    return this._ask(() => this._ctx.api.get<IterateRecordResponse>(`/api/iterate/record?id=${encodeURIComponent(id)}&key=${encodeURIComponent(key)}`));
  }

  /** One thing on the list whole. */
  entry(id: string, n: number): Promise<Done<{ entry: IterateEntry }>> {
    return this._ask(() => this._ctx.api.get<IterateEntryResponse>(`/api/iterate/entry?id=${encodeURIComponent(id)}&n=${n}`));
  }

  create(input: IteratePanelNew): Promise<DetailResult> {
    return this._write(() => this._ctx.api.post<DetailResult>('/api/iterate/new', input));
  }

  edit(id: string, change: IteratePanelEdit): Promise<DetailResult> {
    return this._write(() => this._ctx.api.post<DetailResult>('/api/iterate/edit', { id, ...change }));
  }

  writePage(id: string, text: string, expect: FilesPanelExpect): Promise<PageResult> {
    return this._write(() => this._ctx.api.post<PageResult>('/api/iterate/page', { id, text, expect }));
  }

  op(id: string, op: IteratePanelOp): Promise<Done<{ detail?: IteratePanelDetail; deleted?: true; left?: string }>> {
    // On the way there `id` is the iteration's, and a routine's own is told apart from it (protocol.ts).
    const { id: routine, ...rest } = op as IteratePanelOp & { id?: string };
    return this._write(() => this._ctx.api.post('/api/iterate/op', { ...rest, ...(routine !== undefined ? { routine } : {}), id }));
  }

  models(agent: string): Promise<AgentModelChoices> {
    return this._models.choices(agent);
  }

  dispose(): void {
    this._disposed = true;
    this._changed.dispose();
  }

  private async _write<T extends { ok: true }>(ask: () => Promise<T | IteratePanelError>): Promise<T | IteratePanelError> {
    const result = await this._ask(ask);
    if (result.ok && !this._disposed) void this.load();
    return result;
  }

  /** The answer, with a refusal as one: a 4xx says why in its body, and a 409 that it is a conflict. */
  private async _ask<T extends { ok: true }>(ask: () => Promise<T | IteratePanelError>): Promise<T | IteratePanelError> {
    try {
      return await ask();
    } catch (err) {
      const body = (err as { body?: unknown } | null)?.body as { conflict?: unknown } | undefined;
      const conflict = body && typeof body === 'object' && body.conflict === true;
      return { ok: false, error: failureText(err) || tr('common.didNotWork'), ...(conflict ? { conflict: true as const } : {}) };
    }
  }
}
