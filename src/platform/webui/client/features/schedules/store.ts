import type { SchedulePanelAction, SchedulePanelTask, SchedulePanelTaskDetail, SchedulePanelTaskName } from '../../../../workbench.js';
import { Emitter, type Event } from '../../base/event.js';
import { type Disposable } from '../../base/lifecycle.js';
import { t as tr } from '../../i18n/index.js';
import type { PluginContext } from '../../plugins/api.js';
import { type AgentModelChoices, AgentModels, failureText } from '../../services/agent-models.js';
import { apiRefusal } from '../../services/api.js';
import { formatScheduleRefusal } from './describe.js';
import { createNewTaskDetail, errorMessage } from './helpers.js';
import type {
  ScheduleArchiveResponse,
  ScheduleDetailResponse,
  ScheduleFormResponse,
  ScheduleOpResponse,
  SchedulesListResponse,
  SchedulesPluginDeps,
  TaskEditPayload,
  TaskPageDetail,
} from './types.js';

/** Tasks out of the list: how many, the pages asked for so far, and the names the sessions list needs. */
export interface ArchiveSnapshot {
  readonly count: number;
  readonly names: readonly SchedulePanelTaskName[];
  readonly tasks: readonly SchedulePanelTask[];
  /** The first page was asked for, whether or not it came. */
  readonly asked: boolean;
  readonly loading: boolean;
}

export interface SchedulesStoreSnapshot {
  readonly enabled: boolean;
  readonly tasks: readonly SchedulePanelTask[] | null;
  readonly loading: boolean;
  readonly busy: boolean;
  readonly note: string | null;
  readonly archive: ArchiveSnapshot;
}

export class SchedulesStore implements Disposable {
  private readonly _ctx: PluginContext;
  private readonly _deps: SchedulesPluginDeps;
  private readonly _onDidChange = new Emitter<void>();
  private _enabled = true;
  private _tasks: SchedulePanelTask[] | null = null;
  private _loading = false;
  private _busy = false;
  private _note: string | null = null;
  private _refreshError: string | null = null;
  private _seq = 0;
  private _archive: ArchiveSnapshot = { count: 0, names: [], tasks: [], asked: false, loading: false };
  private _disposed = false;
  private readonly _models: AgentModels;

  readonly onDidChange: Event<void> = this._onDidChange.event;

  constructor(ctx: PluginContext, deps: SchedulesPluginDeps) {
    this._ctx = ctx;
    this._deps = deps;
    this._models = new AgentModels(ctx.api);
  }

  snapshot(): SchedulesStoreSnapshot {
    return {
      enabled: this._enabled,
      tasks: this._tasks,
      loading: this._loading,
      busy: this._busy,
      note: this._note ?? (this._refreshError !== null ? tr('sched.refreshFailed', { err: this._refreshError }) : null),
      archive: this._archive,
    };
  }

  getTask(id: string | null | undefined): SchedulePanelTask | null {
    if (!id || !this._tasks) return null;
    return this._tasks.find((t) => t.id === id) ?? null;
  }

  hasRunningTask(): boolean {
    return Boolean(this._tasks?.some((t) => t.running));
  }

  clearNote(): void {
    if (this._note === null && this._refreshError === null) return;
    this._note = null;
    this._refreshError = null;
    this._onDidChange.fire();
  }

  setNote(msg: string | null): void {
    this._refreshError = null;
    this._note = msg;
    this._onDidChange.fire();
  }

  async loadTasks(): Promise<void> {
    if (this._disposed) return;
    const seq = ++this._seq;
    this._loading = true;
    this._note = null;
    this._refreshError = null;
    this._onDidChange.fire();
    try {
      const data = await this._ctx.api.get<SchedulesListResponse>('/api/schedules');
      if (this._disposed || seq !== this._seq) return;
      this._loading = false;
      this._enabled = data.enabled !== false;
      this._tasks = data.tasks ?? [];
      const { count = 0, names = [] } = data.archived ?? {};
      const moved = count !== this._archive.count;
      this._archive = { ...this._archive, count, names };
      this._onDidChange.fire();
      if (moved && this._archive.asked) void this.loadArchive(true);
      this._deps.onBadgeChange?.();
    } catch (err) {
      if (this._disposed || seq !== this._seq) return;
      this._loading = false;
      this._refreshError = errorMessage(err);
      this._onDidChange.fire();
    }
  }

  /** The next page of archived tasks, or the first one again (`fresh`). */
  async loadArchive(fresh = false): Promise<void> {
    if (this._disposed || this._archive.loading) return;
    this._archive = { ...this._archive, asked: true, loading: true };
    this._onDidChange.fire();
    const had = fresh ? [] : this._archive.tasks;
    let next: Partial<ArchiveSnapshot> = {};
    try {
      const page = await this._ctx.api.get<ScheduleArchiveResponse>(`/api/schedules/archive?offset=${had.length}`);
      const known = new Set(had.map((t) => t.id));
      next = { count: page.count, tasks: [...had, ...page.tasks.filter((t) => !known.has(t.id))] };
    } catch (err) {
      this._refreshError = null;
      this._note = failureText(err);
    }
    if (this._disposed) return;
    this._archive = { ...this._archive, ...next, loading: false };
    this._onDidChange.fire();
  }

  async runOp(
    id: string,
    action: SchedulePanelAction,
    tags?: readonly string[],
  ): Promise<{ readonly ok: boolean; readonly error?: string }> {
    if (this._disposed || this._busy) return { ok: false, error: tr('common.didNotWork') };
    this._busy = true;
    this._note = null;
    this._refreshError = null;
    this._onDidChange.fire();
    const body = tags !== undefined ? { id, action, tags } : { id, action };
    try {
      const res = await this._ctx.api.post<ScheduleOpResponse>('/api/schedules/op', body);
      if (this._disposed) return { ok: false };
      if (res.ok && res.tasks) {
        this._tasks = res.tasks;
        const archive = this._archive;
        if (action === 'remove' && archive.tasks.some((t) => t.id === id)) {
          this._archive = { ...archive, count: archive.count - 1, tasks: archive.tasks.filter((t) => t.id !== id) };
        }
        this._deps.onOp?.(id, action);
        this._deps.onBadgeChange?.();
        return { ok: true };
      }
      const err = res.error || tr('common.didNotWork');
      this._note = err;
      return { ok: false, error: err };
    } catch (err) {
      const msg = failureText(err);
      if (!this._disposed) this._note = msg;
      return { ok: false, error: msg };
    } finally {
      this._busy = false;
      if (!this._disposed) this._onDidChange.fire();
    }
  }

  async fetchTaskDetail(
    id: string,
  ): Promise<
    | { readonly ok: true; readonly detail: SchedulePanelTaskDetail }
    /** `gone`: the daemon answered that there is no such task, rather than not at all. */
    | { readonly ok: false; readonly error: string; readonly gone: boolean }
  > {
    try {
      const res = await this._ctx.api.get<ScheduleDetailResponse>(
        `/api/schedules/task?id=${encodeURIComponent(id)}`,
      );
      if (res.ok && res.detail) {
        const latest = this.getTask(id);
        if (latest) res.detail.task = latest;
        return { ok: true, detail: res.detail };
      }
      return { ok: false, error: res.error || tr('taskPage.loadErr'), gone: true };
    } catch (err) {
      return { ok: false, error: failureText(err), gone: apiRefusal(err) !== undefined };
    }
  }

  async fetchNewForm(): Promise<
    { readonly ok: true; readonly detail: TaskPageDetail } | { readonly ok: false; readonly error: string }
  > {
    try {
      const res = await this._ctx.api.get<ScheduleFormResponse>('/api/schedules/form');
      if (res.ok && res.form) {
        return { ok: true, detail: createNewTaskDetail(res.form) };
      }
      return { ok: false, error: res.error || tr('taskPage.formErr') };
    } catch (err) {
      return { ok: false, error: failureText(err) };
    }
  }

  modelChoices(agent: string): Promise<AgentModelChoices> {
    return this._models.choices(agent);
  }

  async saveTask(
    id: string | null,
    isNew: boolean,
    edit: TaskEditPayload,
  ): Promise<{ readonly ok: true; readonly detail: SchedulePanelTaskDetail } | { readonly ok: false; readonly error: string }> {
    const path = isNew ? '/api/schedules/add' : '/api/schedules/edit';
    const body = isNew ? { task: edit } : { id, edit };
    try {
      const res = await this._ctx.api.post<ScheduleDetailResponse>(path, body);
      if (res.ok && res.detail) {
        if (res.tasks) {
          this._tasks = res.tasks;
          this._onDidChange.fire();
          this._deps.onBadgeChange?.();
        }
        return { ok: true, detail: res.detail };
      }
      const nowMs = this._deps.now?.() ?? Date.now();
      return { ok: false, error: formatScheduleRefusal(res.refusal, nowMs) ?? (res.error || tr('common.didNotWork')) };
    } catch (err) {
      return { ok: false, error: this._saveError(err) };
    }
  }

  private _saveError(err: unknown): string {
    if (apiRefusal(err) !== undefined && err && typeof err === 'object') {
      const refusal = (err as { body?: { refusal?: unknown } }).body?.refusal;
      const localized = formatScheduleRefusal(refusal, this._deps.now?.() ?? Date.now());
      if (localized) return localized;
    }
    return failureText(err);
  }

  dispose(): void {
    this._disposed = true;
    this._onDidChange.dispose();
  }
}
