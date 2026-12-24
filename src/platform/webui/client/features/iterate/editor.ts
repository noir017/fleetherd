import type { IterateAsk, Role } from '../../../../../core/iterate.js';
import type { FilesPanelExpect, IteratePanelDetail, IteratePanelForm, IteratePanelOp, IteratePanelPage, IteratePanelRow } from '../../../../workbench.js';
import { icon } from '../../../icons.js';
import { html, nothing, render, type TemplateResult } from '../../base/html.js';
import { DisposableStore } from '../../base/lifecycle.js';
import { type AgentFieldController, createAgentField, offlineMarks } from '../../components/agentpicker/index.js';
import { createMenu, type FhComboboxElement, type MenuController, type NoticeTone, renderNotice, renderTabs } from '../../components/index.js';
import type { IconSet } from '../../components/shared.js';
import { createWorkdirField, type WorkdirFieldController } from '../../components/workdirpicker/index.js';
import { t as tr, type MessageKey } from '../../i18n/index.js';
import type { PluginContext } from '../../plugins/api.js';
import type { AgentModelChoices } from '../../services/agent-models.js';
import { unsafeHTML } from 'lit-html/directives/unsafe-html.js';
import { ageClock } from '../topics/age.js';
import { type IterateActions, isWaiting } from './actions.js';
import {
  agentFields,
  editRequest,
  fieldId,
  formProblem,
  type IterateFormValues,
  type IterateFormView,
  nameField,
  newRequest,
  newValues,
  projectFields,
  settingFields,
  settingsLine,
  valuesOf,
} from './form.js';
import { type PageActions, type PageDraft, renderDirection, renderRecords, renderStatusPage } from './pages.js';
import { ProjectDirs } from './project-dirs.js';
import { RecordList } from './record-list.js';
import { refusalId, renderResults, type ResultsActions } from './results.js';
import type { IterateStore } from './store.js';
import type { JobTalks } from './talks.js';
import { ITERATE_TABS, type IterateButton, type IterateEditorInput, type IteratePanelComponent, type IteratePanelInitContext, type IteratePluginDeps, type IterateTab } from './types.js';
import { iterateCanGo, iterateNeeds, iterateState, pauseText } from './words.js';

const TAB_LABEL = {
  results: 'iterate.tab.results',
  direction: 'iterate.tab.direction',
  status: 'iterate.tab.status',
  records: 'iterate.tab.records',
  settings: 'iterate.tab.settings',
} as const satisfies Record<IterateTab, MessageKey>;

/** `read`, and `base`, its version: what `text` started from. Typing keeps both, however often the iteration is read again meanwhile. */
type Draft<V> = PageDraft & { readonly read: string; readonly base: V };
const NO_DRAFT = { text: '', read: '', dirty: false, saving: false, conflict: false } as const;
const directionAsRead = ({ text, version }: IteratePanelDetail['direction']): Draft<number> => ({ ...NO_DRAFT, text, read: text, base: version });
const statusAsRead = (page: IteratePanelPage): Draft<FilesPanelExpect> => {
  if (!page.ok) return { ...NO_DRAFT, base: {} };
  const { text, missing, mtimeMs, size, sha256 } = page;
  return { ...NO_DRAFT, text, read: text, base: missing ? { missing } : { mtimeMs, size, sha256 } };
};
/** A job on its way in, and the status page, change with no topic row to say so. */
const REFRESH_MS = 10_000;
const TICK_MS = 30_000;

const PICKER_ICONS: IconSet = {
  icon: Object.fromEntries((['arrowUp', 'bot', 'check', 'chevronRight', 'folder', 'home', 'offline', 'refresh', 'search'] as const).map((n) => [n, icon(n)])),
};

export interface IterateEditorController extends IteratePanelComponent {
  refreshLocale(): void;
  /** Whether this is the page of `id`, and on screen. */
  shows(id: string): boolean;
}

class IterateEditor implements IterateEditorController {
  readonly element: HTMLElement;
  private readonly _subs = new DisposableStore();
  private readonly _doc: Document;
  private readonly _now: () => number;
  private readonly _offline: NonNullable<IteratePluginDeps['offline']>;
  private readonly _menu: MenuController;
  private readonly _dirs: ProjectDirs;
  private readonly _dirField: WorkdirFieldController;
  private readonly _agentFields: Readonly<Record<Role, AgentFieldController>>;
  private readonly _talks: JobTalks;
  private _api: IteratePanelInitContext['api'] | null = null;
  private _id = '';
  private _tab: IterateTab = 'results';
  /** Nobody asked for a tab: the first answer opens the one that waits for the person. */
  private _choose = false;
  private _detail: IteratePanelDetail | null = null;
  /** The row the detail was read with, to tell when it is worth reading again. */
  private _seen = '';
  private _notice: { tone: NoticeTone; message: string } | null = null;
  private _busy = false;
  private _seq = 0;
  private _disposed = false;

  private _direction: Draft<number> = { ...NO_DRAFT, base: 0 };
  private _status: Draft<FilesPanelExpect> = { ...NO_DRAFT, base: {} };
  private readonly _picked = new Set<number>();
  private readonly _opened = new Set<number>();
  private readonly _sending = new Set<number>();
  private readonly _playing = new Set<string>();
  private _refusing: { n: number; reason: string } | null = null;
  /** The job to bring into view once it is drawn. */
  private _goal: number | undefined;
  private _records: RecordList | null = null;

  private _form: IteratePanelForm | null = null;
  private _values: IterateFormValues | null = null;
  /** What the form was filled in with. */
  private _valuesRead: IterateFormValues | null = null;
  private _formDirty = false;
  private readonly _models = new Map<string, AgentModelChoices | 'loading'>();

  constructor(
    private readonly _ctx: PluginContext,
    private readonly _store: IterateStore,
    private readonly _actions: IterateActions,
    deps: IteratePluginDeps,
    private readonly _onShown: () => void,
  ) {
    this._offline = deps.offline ?? (() => []);
    this._talks = {
      where: (id) => (_ctx.topics.list().some((t) => t.id === id) ? 'topic' : deps.talks?.recorded ? 'history' : undefined),
      open: (id, title) => deps.talks?.open(id, title),
    };
    this._doc = deps.doc ?? document;
    this._now = deps.now ?? Date.now;
    this.element = this._doc.createElement('div');
    this.element.className = 'fh-schedule-editor it-editor';
    this._menu = this._subs.add(createMenu({ overlays: deps.overlays, doc: this._doc, win: deps.win ?? window }));
    this._dirs = this._subs.add(new ProjectDirs(_ctx, () => this._paint()));
    this._dirField = this._subs.add(
      createWorkdirField({
        doc: this._doc,
        icons: PICKER_ICONS,
        load: (dir, refresh) => this._dirs.screen(this._browser(), dir, refresh),
        onPick: (dir) => this._patch({ dir }),
        onToggle: () => this._paint(),
      }),
    );
    const agentField = (role: Role): AgentFieldController =>
      this._subs.add(createAgentField({ doc: this._doc, icons: PICKER_ICONS, onPick: (agent) => this._pickAgent(role, agent) }));
    this._agentFields = { main: agentField('main'), worker: agentField('worker'), reviewer: agentField('reviewer') };
    this._subs.add(this._store.onDidChange(() => this._follow()));
    const poll = setInterval(() => {
      if (this._id && this._onScreen() && (this._tab === 'status' || this._detail?.shelf.some((i) => i.state === 'accepted'))) void this._load();
    }, REFRESH_MS);
    const tick = setInterval(() => {
      if (this._id && this._onScreen()) this._paint();
    }, TICK_MS);
    this._subs.add({
      dispose: () => {
        clearInterval(poll);
        clearInterval(tick);
      },
    });
  }

  init(params: unknown, ctx: IteratePanelInitContext): void {
    this._api = ctx.api;
    this._subs.add(
      ctx.api.onDidVisibilityChange((visible) => {
        if (visible && this._id) void this._load();
        this._onShown();
      }),
    );
    this._apply(params);
    // Loaded late, it was on screen before it could hear so.
    this._onShown();
  }

  update(params: unknown): void {
    this._apply(params);
  }

  focus(): void {
    this.element.querySelector<HTMLElement>(this._id ? '.fh-tab-btn[aria-selected="true"]' : 'input')?.focus();
  }

  refreshLocale(): void {
    this._paint();
  }

  /** The dirty flags stay up once something was typed; what is back as it was read is nothing to lose. */
  unsaved(): string | null {
    const typed = [this._direction, this._status].some((d) => d.dirty && d.text !== d.read);
    const filled = this._formDirty && JSON.stringify(this._values) !== JSON.stringify(this._valuesRead);
    if (!typed && !filled) return null;
    return this._id ? tr('files.confirmDiscard', { name: this._detail?.row.name ?? tr('iter.title') }) : tr('iterate.discardNew');
  }

  shows(id: string): boolean {
    return this._id === id && this._api?.isVisible === true;
  }

  dispose(): void {
    this._disposed = true;
    this._seq++;
    this._records?.dispose();
    this._subs.dispose();
    render(nothing, this.element);
    this.element.remove();
  }

  // ── Which iteration, and what the daemon says of it ──

  private _apply(params: unknown): void {
    const input = (params && typeof params === 'object' ? params : {}) as IterateEditorInput;
    const id = input.id ?? '';
    if (id !== this._id || !id) this._forget();
    this._id = id;
    if (input.tab) this._tab = input.tab;
    this._goal = input.job;
    if (input.job !== undefined) this._opened.add(input.job);
    this._choose = !input.tab;
    if (id) void this._load();
    else void this._loadForm();
    this._paint();
  }

  private _forget(): void {
    this._detail = null;
    this._notice = null;
    this._tab = 'results';
    this._direction = { ...NO_DRAFT, base: 0 };
    this._status = { ...NO_DRAFT, base: {} };
    this._records?.dispose();
    this._records = null;
    this._values = this._valuesRead = null;
    this._formDirty = false;
    this._refusing = null;
    for (const set of [this._picked, this._opened, this._sending, this._playing]) set.clear();
    for (const field of [this._dirField, ...Object.values(this._agentFields)]) field.reset();
  }

  private _onScreen(): boolean {
    return this._api?.isVisible !== false && this._doc.visibilityState !== 'hidden';
  }

  /** The list moved: gone from it means deleted, and a row that differs from the one drawn means news. */
  private _follow(): void {
    if (!this._id) return;
    const { rows } = this._store.list();
    if (rows === null) return;
    const row = this._store.row(this._id);
    if (!row) {
      if (this._detail) this._api?.close();
      return;
    }
    if (JSON.stringify(row) !== this._seen) void this._load();
    else this._paint();
  }

  private async _load(): Promise<void> {
    const seq = ++this._seq;
    const id = this._id;
    const result = await this._store.detail(id);
    if (this._disposed || seq !== this._seq || id !== this._id) return;
    if (!result.ok) {
      this._notice = { tone: 'err', message: result.error };
      this._paint();
      return;
    }
    const first = this._detail === null;
    this._take(result.detail);
    if (first && this._choose && result.detail.row.status === 'draft') this._tab = 'direction';
    this._enter();
    this._paint();
    if (this._goal !== undefined) this.element.querySelector(`[data-it-item="${this._goal}"]`)?.scrollIntoView?.({ block: 'start' });
    this._goal = undefined;
  }

  private _take(detail: IteratePanelDetail): void {
    this._detail = detail;
    this._seen = JSON.stringify(detail.row);
    if (!this._direction.dirty) this._direction = directionAsRead(detail.direction);
    if (!this._status.dirty) this._status = statusAsRead(detail.page);
    if (!this._formDirty) this._values = this._valuesRead = valuesOf(detail);
    const waiting = new Set(detail.shelf.filter(isWaiting).map((i) => i.n));
    for (const n of this._picked) if (!waiting.has(n)) this._picked.delete(n);
    if (this._refusing && !waiting.has(this._refusing.n)) this._refusing = null;
    this._api?.setTitle(detail.row.name);
  }

  /** What a write answered: a reading that was on its way before it is older. */
  private _took(detail: IteratePanelDetail): void {
    this._seq++;
    this._take(detail);
  }

  private _show(tab: IterateTab): void {
    this._tab = tab;
    this._notice = null;
    this._enter();
    this._paint();
    this.element.querySelector('.fh-schedule-editor-body')?.scrollTo?.({ top: 0 });
  }

  /** What the tab shown needs besides the detail. */
  private _enter(): void {
    if (this._tab === 'records') this._loadRecords();
    if (this._tab === 'settings' && !this._form) void this._loadForm();
  }

  private _loadRecords(): void {
    this._records ??= new RecordList(
      this._store,
      this._id,
      () => this._paint(),
      (message) => {
        this._notice = { tone: 'err', message };
      },
    );
    this._records.refresh();
  }

  // ── What the person does ──

  /** Run one, say what went wrong, and read the rest again. True once it is done. */
  private async _do(op: IteratePanelOp): Promise<boolean> {
    const result = await this._store.op(this._id, op);
    if (this._disposed) return result.ok;
    this._notice = result.ok ? null : { tone: 'err', message: result.error };
    if (result.ok && result.detail) this._took(result.detail);
    this._paint();
    if (!result.ok && result.conflict) void this._load();
    return result.ok;
  }

  private async _start(): Promise<void> {
    if (this._busy) return;
    this._busy = true;
    this._paint();
    const saved = !this._direction.dirty || (await this._saveDirection(false));
    if (saved && (await this._do({ op: 'start' }))) this._tab = 'results';
    // What stands in the way is asked beside the text it is about.
    if (!saved && this._direction.conflict) this._tab = 'direction';
    this._busy = false;
    this._paint();
  }

  private async _button(op: IterateButton): Promise<void> {
    if (this._busy) return;
    this._busy = true;
    this._paint();
    await this._do({ op });
    this._busy = false;
    this._paint();
  }

  /** `force`: over whatever was read last, which is what the person was asked about. */
  private async _saveDirection(force: boolean): Promise<boolean> {
    const id = this._id;
    if (!this._detail) return false;
    const { text } = this._direction;
    const version = force ? this._detail.direction.version : this._direction.base;
    this._direction = { ...this._direction, saving: true };
    this._paint();
    const result = await this._store.op(id, { op: 'direction', text, version });
    if (this._disposed || id !== this._id) return false;
    if (result.ok) {
      // Mine is the next version, whoever wrote after it: what was typed since goes on from mine.
      this._direction = { ...NO_DRAFT, text: this._direction.text, read: text, dirty: this._direction.text !== text, base: version + 1 };
      if (result.detail) this._took(result.detail);
    } else {
      this._direction = { ...this._direction, saving: false, conflict: result.conflict === true };
      if (!result.conflict) this._notice = { tone: 'err', message: result.error };
      else {
        await this._load();
        if (force) {
          // It moved once more since: over that too, but over nothing newer without asking.
          this._direction = { ...this._direction, base: this._detail.direction.version };
          return this._saveDirection(false);
        }
      }
    }
    this._paint();
    return result.ok;
  }

  private async _saveStatus(force: boolean): Promise<void> {
    const id = this._id;
    if (!this._detail?.page.ok) return;
    const { text, base } = this._status;
    this._status = { ...this._status, saving: true };
    this._paint();
    const result = await this._store.writePage(id, text, force ? { force: true } : base);
    if (this._disposed || id !== this._id) return;
    if (result.ok) {
      const read = statusAsRead(result.page);
      const typed = this._status.text;
      // Another text than mine in it was written after mine: what was typed since does not start from that.
      this._status = typed === text ? read : { ...NO_DRAFT, text: typed, read: text, dirty: true, base: read.text === text ? read.base : base };
      this._seq++;
      this._detail = { ...this._detail, page: result.page };
    } else {
      this._status = { ...this._status, saving: false, conflict: result.conflict === true };
      if (!result.conflict) this._notice = { tone: 'err', message: result.error };
    }
    this._paint();
  }

  private _pageActions(which: 'direction' | 'status'): PageActions {
    return {
      input: (text) => {
        if (which === 'direction') this._direction = { ...this._direction, text, dirty: true };
        else this._status = { ...this._status, text, dirty: true };
        this._paint();
      },
      save: (force) => void (which === 'direction' ? this._saveDirection(force) : this._saveStatus(force)),
      reload: () => {
        if (this._detail) {
          if (which === 'direction') this._direction = directionAsRead(this._detail.direction);
          else this._status = statusAsRead(this._detail.page);
        }
        this._paint();
        void this._load();
      },
    };
  }

  private async _decide(ask: IterateAsk, agree: boolean): Promise<void> {
    if (this._busy) return;
    this._busy = true;
    this._paint();
    // Agreeing replaces the page, what is typed there included.
    if ((await this._do({ op: 'dismiss', ask: ask.id, agree })) && agree && this._detail) this._direction = directionAsRead(this._detail.direction);
    this._busy = false;
    this._paint();
  }

  private _toggle<T>(set: Set<T>, value: T): void {
    if (!set.delete(value)) set.add(value);
    this._paint();
  }

  private _resultsActions(): ResultsActions {
    const settle = async (items: readonly number[], op: IteratePanelOp): Promise<void> => {
      for (const n of items) this._sending.add(n);
      this._paint();
      const ok = await this._do(op);
      for (const n of items) {
        this._sending.delete(n);
        if (ok) this._picked.delete(n);
      }
      if (ok && this._refusing && items.includes(this._refusing.n)) this._refusing = null;
      this._paint();
    };
    return {
      pick: (n, on) => {
        if (on) this._picked.add(n);
        else this._picked.delete(n);
        this._paint();
      },
      pickAll: (on) => {
        this._picked.clear();
        if (on) for (const i of this._detail?.shelf.filter(isWaiting) ?? []) this._picked.add(i.n);
        this._paint();
      },
      open: (n) => this._toggle(this._opened, n),
      accept: (items) => void settle(items, { op: 'accept', items: [...items] }),
      refuse: (n, reason) => void settle([n], { op: 'refuse', item: n, reason }),
      reason: (value) => {
        const opening = value !== null && this._refusing?.n !== value.n;
        this._refusing = value;
        this._paint();
        if (opening) this.element.querySelector<HTMLElement>(`#${refusalId(this._id, value.n)}`)?.focus();
      },
      dismiss: (ask) => void this._do({ op: 'dismiss', ask, agree: false }),
      toTopic: (id) => this._ctx.topics.open(id),
      toDirection: () => this._show('direction'),
      skip: () => this._detail && this._actions.skip(this._detail.row),
    };
  }

  // ── The form ──

  private async _loadForm(): Promise<void> {
    const result = await this._store.form();
    if (this._disposed) return;
    if (result.ok) {
      this._form = result.form;
      if (!this._id && !this._values) this._values = this._valuesRead = newValues(result.form);
    } else this._notice = { tone: 'err', message: result.error };
    this._paint();
  }

  private _patch(change: Partial<IterateFormValues>): void {
    if (!this._values) return;
    this._values = { ...this._values, ...change };
    this._formDirty = true;
    this._paint();
  }

  private _pickAgent(role: Role, agent: string): void {
    if (!this._values) return;
    this._patch({ roles: { ...this._values.roles, [role]: { agent, model: '', effort: '' } } });
    if (agent) this._wantModels(agent);
  }

  /** The agent the project's folders are listed as: any of that machine's will do. */
  private _browser(): string | undefined {
    return this._form?.agents.find((a) => (a.host ?? '') === this._values?.host)?.id;
  }

  private _formView(form: IteratePanelForm, values: IterateFormValues): IterateFormView {
    return {
      id: this._id,
      form,
      values,
      agents: this._agentFields,
      offline: offlineMarks(this._offline(), (at) => ageClock(at)),
      dir: this._dirField,
      dirs: this._dirs.list(values.host),
      models: (agent) => this._models.get(agent),
      wantModels: (agent) => this._wantModels(agent),
      wantDirs: (typed) => this._dirs.want(values.host, this._browser(), typed, () => this._openCombo(fieldId(this._id, 'dir'))),
      patch: (change) => this._patch(change),
    };
  }

  private _wantModels(agent: string): void {
    const known = this._models.get(agent);
    if (!agent || known === 'loading' || known?.ok) return;
    this._models.set(agent, 'loading');
    this._paint();
    const field = this._doc.activeElement?.id ?? '';
    void this._store.models(agent).then((list) => {
      if (this._disposed) return;
      this._models.set(agent, list);
      this._paint();
      if (list.ok) this._openCombo(field);
    });
  }

  /** Suggestions arrived for a field: show them if it is still in use. */
  private _openCombo(id: string): void {
    const active = this._doc.activeElement;
    if (id && active?.id === id && this.element.contains(active)) active.closest<FhComboboxElement>('fh-combobox')?.open();
  }

  private async _saveForm(): Promise<void> {
    const { _form: form, _values: values } = this;
    if (this._busy || !form || !values) return;
    const problem = formProblem(form, values);
    if (problem) {
      this._notice = { tone: 'err', message: problem };
      this._paint();
      return;
    }
    this._busy = true;
    this._notice = null;
    this._paint();
    const made = !this._id;
    const result = made ? await this._store.create(newRequest(values)) : await this._store.edit(this._id, editRequest(values));
    this._busy = false;
    if (this._disposed) return;
    if (!result.ok) {
      this._notice = { tone: 'err', message: result.error };
      this._paint();
      return;
    }
    this._formDirty = false;
    if (made) {
      // Its own tab, so that the next one is made in this one's place.
      this._api?.close();
      this._actions.open(result.detail.row.id, 'direction');
      return;
    }
    this._took(result.detail);
    this._notice = { tone: 'ok', message: tr('iterate.saved') };
    this._paint();
  }

  // ── Drawing ──

  private _headButtons(row: IteratePanelRow): TemplateResult {
    const button = (act: string, label: string, primary: boolean, run: () => void, off = false): TemplateResult =>
      html`<button type="button" class=${`fh-btn fh-btn--${primary ? 'primary' : 'secondary'}`} data-it-act=${act} ?disabled=${this._busy || off} @click=${run}>${label}</button>`;
    const empty = !this._direction.text.trim();
    return html`<div class="it-head-acts">
      ${row.status === 'draft' ? button('start', tr('iterate.start'), true, () => void this._start(), empty) : nothing}
      ${iterateCanGo(row) ? button('go', tr('iter.go'), false, () => void this._button('go')) : nothing}
      ${row.status === 'running' ? button('pause', tr('iter.pause'), false, () => void this._button('pause')) : nothing}
      ${row.status === 'paused' ? button('resume', tr('iter.resume'), true, () => void this._button('resume')) : nothing}
      ${row.status === 'ended' ? button('resume', tr('iter.restart'), false, () => void this._button('resume')) : nothing}
      ${row.topics.main
        ? html`<button type="button" class="fh-btn fh-btn--ghost fh-btn--icon" title=${tr('iterate.topic')} aria-label=${tr('iterate.topic')} @click=${() => this._actions.openTopic(row)}>${unsafeHTML(icon('chat'))}</button>`
        : nothing}
      <button
        type="button"
        class="fh-btn fh-btn--ghost fh-btn--icon"
        data-it-act="menu"
        title=${tr('iter.more')}
        aria-label=${tr('iter.more')}
        aria-haspopup="menu"
        @click=${(ev: MouseEvent) => this._menu.open(ev.currentTarget as HTMLElement, this._actions.menu(row, 'topic'))}
      >${unsafeHTML(icon('more'))}</button>
    </div>`;
  }

  private _head(detail: IteratePanelDetail): TemplateResult {
    const { row } = detail;
    const state = iterateState(row, this._now());
    const place = `${row.project.host ? `${row.project.host}:` : ''}${row.project.dir}`;
    return html`<div class="fh-schedule-editor-head has-sub it-head">
        <div class="fh-schedule-editor-heading">
          <div class="fh-schedule-editor-title-row"><span class="fh-schedule-editor-title">${row.name}</span></div>
          <div class=${`fh-schedule-editor-sub it-state is-${state.tone}`} title=${place}>${state.text}${row.round > 0 ? ` · ${tr('iterate.round', { n: row.round })}` : nothing}</div>
        </div>
        ${this._headButtons(row)}
      </div>
      ${renderTabs({
        className: 'it-tabs',
        ariaLabel: row.name,
        activeId: this._tab,
        items: ITERATE_TABS.map((id) => ({
          id,
          label: tr(TAB_LABEL[id]),
          badge: id === 'results' ? row.waiting || null : null,
          dirty: (id === 'direction' && this._direction.dirty) || (id === 'status' && this._status.dirty) || (id === 'settings' && this._formDirty),
        })),
        onSelect: (id) => this._show(id as IterateTab),
      })}`;
  }

  private _tabBody(detail: IteratePanelDetail): TemplateResult {
    const now = this._now();
    const ctx = this._ctx;
    const evidence = { playing: this._playing, toggle: (file: string) => this._toggle(this._playing, file) };
    switch (this._tab) {
      case 'results':
        return renderResults({
          ctx,
          detail,
          now,
          state: { picked: this._picked, opened: this._opened, sending: this._sending, refusing: this._refusing, ...evidence },
          actions: this._resultsActions(),
          talks: this._talks,
        });
      case 'direction':
        return renderDirection({
          detail,
          now,
          draft: this._direction,
          deciding: this._busy,
          actions: this._pageActions('direction'),
          decide: (ask, agree) => void this._decide(ask, agree),
        });
      case 'status':
        return renderStatusPage(detail, this._status, this._pageActions('status'), now);
      case 'records':
        return this._records ? renderRecords({ ctx, detail, now, evidence, talks: this._talks, records: this._records }) : html`${nothing}`;
      case 'settings':
        return this._settingsTab(detail);
      default: {
        const _exhaustive: never = this._tab;
        return _exhaustive;
      }
    }
  }

  private _settingsTab(detail: IteratePanelDetail): TemplateResult {
    const { _form: form, _values: values } = this;
    if (!form || !values) return html`<div class="it-none">${tr('common.loading')}</div>`;
    const view = this._formView(form, values);
    const { project } = detail.row;
    const problems = Object.values(detail.roles).flatMap((r) => r.problem ?? []);
    return html`<form class="fh-task-form it-form" novalidate @submit=${(ev: Event) => this._submit(ev)}>
      ${problems.length ? renderNotice({ tone: 'err', message: html`${problems.map((p) => html`<div>${p}</div>`)}` }) : nothing}
      ${nameField(view)}
      <div class="fh-fld">
        <div class="fh-fld-label">${tr('iterate.dir')}</div>
        <div class="tp-mono it-place">${project.host ? `${project.host}:` : ''}${project.dir}</div>
        <div class="tp-hint">${tr('iterate.mergesInto', { branch: project.branch })}</div>
      </div>
      ${agentFields(view)}${settingFields(view)}
      <div class="it-savebar">
        <span class="it-savenote">${tr(this._formDirty ? 'iterate.unsaved' : 'iterate.settingsWhen')}</span>
        <button type="submit" class="fh-btn fh-btn--primary" data-it-act="save" ?disabled=${!this._formDirty || this._busy}>${tr(this._busy ? 'common.saving' : 'common.save')}</button>
      </div>
    </form>`;
  }

  private _submit(ev: Event): void {
    ev.preventDefault();
    void this._saveForm();
  }

  private _newForm(): TemplateResult {
    const { _form: form, _values: values } = this;
    if (!form || !values) return html`<div class="it-none">${this._notice ? nothing : tr('common.loading')}</div>`;
    const view = this._formView(form, values);
    return html`<form class="fh-task-form it-form" novalidate @submit=${(ev: Event) => this._submit(ev)}>
      ${projectFields(view)}${agentFields(view)}
      <details class="fh-fld it-rest">
        <summary><span class="fh-fld-label">${tr('iterate.moreSettings')}</span><span class="tp-hint">${settingsLine(values)}</span></summary>
        ${nameField(view)}${settingFields(view)}
        <div class="fh-fld">
          <label class="fh-fld-label" for=${fieldId('', 'direction')}>${tr('iterate.tab.direction')}</label>
          <textarea
            id=${fieldId('', 'direction')}
            class="it-field"
            rows="4"
            maxlength="8000"
            placeholder=${tr('iterate.firstHint')}
            .value=${values.direction}
            @input=${(ev: Event) => view.patch({ direction: (ev.currentTarget as HTMLTextAreaElement).value })}
          ></textarea>
        </div>
      </details>
      <div class="it-savebar">
        <span class="it-savenote"></span>
        <button type="button" class="fh-btn fh-btn--secondary" @click=${() => this._api?.close()}>${tr('common.cancel')}</button>
        <button type="submit" class="fh-btn fh-btn--primary" data-it-act="create" ?disabled=${this._busy}>${tr(this._busy ? 'iterate.creating' : 'iterate.create')}</button>
      </div>
    </form>`;
  }

  private _paused(row: IteratePanelRow): TemplateResult | typeof nothing {
    if (row.status !== 'paused' || !iterateNeeds(row) || !row.pause || row.pause.why === 'person') return nothing;
    return renderNotice({ tone: 'warn', title: tr('iter.pausedWhy', { why: pauseText(row) }), message: row.pause.note ?? tr('iterate.pausedNext') });
  }

  /** Above what scrolls: the button that was pressed can be at the end of a long form. */
  private _noticeBar(): TemplateResult | typeof nothing {
    if (!this._notice) return nothing;
    return html`<div class="it-noticebar">
      ${renderNotice({
        tone: this._notice.tone,
        message: this._notice.message,
        dismissible: true,
        dismissIcon: icon('cross'),
        onDismiss: () => {
          this._notice = null;
          this._paint();
        },
      })}
    </div>`;
  }

  private _paint(): void {
    if (this._disposed) return;
    const detail = this._detail;
    if (!this._id) this._api?.setTitle(tr('iter.new'));
    const body = !this._id ? this._newForm() : detail ? this._tabBody(detail) : html`<div class="it-none">${this._notice ? nothing : tr('common.loading')}</div>`;
    const wide = this._id !== '' && (this._tab === 'direction' || this._tab === 'status');
    const stay = this._id !== '' && this._tab === 'records' ? this._place() : undefined;
    render(
      html`${this._id
          ? detail
            ? this._head(detail)
            : nothing
          : html`<div class="fh-schedule-editor-head"><span class="fh-schedule-editor-title">${tr('iter.new')}</span></div>`}
        ${this._noticeBar()}
        <div class=${`fh-schedule-editor-body${this._tab === 'records' ? ' is-steady' : ''}`}>
          <div class=${`fh-pcol it-col${wide ? ' is-page' : ''}`}>${detail ? this._paused(detail.row) : nothing}${body}</div>
        </div>`,
      this.element,
    );
    stay?.();
  }

  /** The record at the top of what is on screen, and the way to put it back there: new ones come in above it. */
  private _place(): (() => void) | undefined {
    const body = this.element.querySelector<HTMLElement>('.fh-schedule-editor-body');
    if (!body || body.scrollTop <= 0) return undefined;
    const edge = body.getBoundingClientRect().top;
    const top = (el: Element): number => el.getBoundingClientRect().top;
    const read = [...body.querySelectorAll('[data-it-rec]')].find((el) => el.getBoundingClientRect().bottom > edge);
    if (!read) return undefined;
    const was = top(read);
    return () => {
      const moved = read.isConnected ? top(read) - was : 0;
      if (moved) body.scrollTop += moved;
    };
  }
}

export function createIterateEditor(
  ctx: PluginContext,
  store: IterateStore,
  actions: IterateActions,
  deps: IteratePluginDeps,
  onShown: () => void,
): IterateEditorController {
  return new IterateEditor(ctx, store, actions, deps, onShown);
}
