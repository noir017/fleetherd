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
import type { IterateActions } from './actions.js';
import {
  agentFields,
  editRequest,
  fieldId,
  besideNote,
  besideOf,
  formProblem,
  type IterateFormValues,
  type IterateFormView,
  mergedSettings,
  nameField,
  newRequest,
  newValues,
  projectFields,
  sameSettings,
  settingFields,
  settingsLine,
  valuesOf,
} from './form.js';
import { IterateList, keepPlace } from './list.js';
import { type PageActions, type PageDraft, renderDirection, renderStatusPage } from './pages.js';
import { ProjectDirs } from './project-dirs.js';
import type { IterateStore } from './store.js';
import type { JobTalks } from './talks.js';
import { ITERATE_TABS, type IterateButton, type IterateEditorInput, type IteratePanelComponent, type IteratePanelInitContext, type IteratePluginDeps, type IterateTab, placeOf } from './types.js';
import { iterateNeeds, pauseText } from './words.js';

const TAB_LABEL = {
  list: 'iterate.tab.list',
  direction: 'iterate.tab.direction',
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
/** The order of the list, a job on its way in and the page of judgements change with no topic row to say so. */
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
  private _tab: IterateTab = 'list';
  /** Nobody asked for a tab: the first answer opens the one that waits for the person. */
  private _choose = false;
  /** The part of the direction page to bring into view once it is drawn. */
  private _part: 'status' | undefined;
  private _detail: IteratePanelDetail | null = null;
  /** The row the detail was read with, to tell when it is worth reading again. */
  private _seen = '';
  private _notice: { tone: NoticeTone; message: string } | null = null;
  /** Why it could not be read just now: gone with the next reading that gets through. */
  private _unread: string | null = null;
  private _busy = false;
  private _seq = 0;
  private _disposed = false;

  private _direction: Draft<number> = { ...NO_DRAFT, base: 0 };
  private _status: Draft<FilesPanelExpect> = { ...NO_DRAFT, base: {} };
  private _list: IterateList | null = null;
  private readonly _narrow: () => boolean;

  private _form: IteratePanelForm | null = null;
  private _values: IterateFormValues | null = null;
  /** What the form was filled in with. */
  private _valuesRead: IterateFormValues | null = null;
  private _formDirty = false;
  /** Somebody else changed the settings since the form was filled in. */
  private _formConflict = false;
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
    this._narrow = () => (deps.win ?? window).matchMedia?.('(max-width: 639px)').matches ?? false;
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
      if (!this._onScreen()) return;
      if (this._id && this._tab !== 'settings') void this._load();
      else if (!this._form) void this._loadForm();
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
    if (!typed && !filled && !this._list?.unsent()) return null;
    return this._id ? tr('files.confirmDiscard', { name: this._detail?.row.name ?? tr('iter.title') }) : tr('iterate.discardNew');
  }

  shows(id: string): boolean {
    return this._id === id && this._api?.isVisible === true;
  }

  dispose(): void {
    this._disposed = true;
    this._seq++;
    this._list?.dispose();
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
    const { tab, part } = placeOf(input.tab);
    if (tab) this._tab = tab;
    this._choose = !tab;
    this._part = part === 'status' ? part : undefined;
    if (id) {
      this._list ??= this._newList(id);
      if (tab === 'list') this._list.goTo({ part, job: input.job });
      void this._load();
    } else void this._loadForm();
    this._paint();
  }

  private _newList(id: string): IterateList {
    return new IterateList(
      {
        ctx: this._ctx,
        store: this._store,
        actions: this._actions,
        talks: this._talks,
        doc: this._doc,
        element: this.element,
        now: this._now,
        narrow: this._narrow,
        detail: () => this._detail,
        run: (op) => this._do(op),
        reread: () => this._reread(),
        tell: (message) => {
          this._notice = { tone: 'err', message };
          this._paint();
        },
        paint: () => this._paint(),
        toDirection: () => this._show('direction'),
      },
      id,
    );
  }

  private _forget(): void {
    this._detail = null;
    this._notice = this._unread = null;
    this._tab = 'list';
    this._direction = { ...NO_DRAFT, base: 0 };
    this._status = { ...NO_DRAFT, base: {} };
    this._list?.dispose();
    this._list = null;
    this._values = this._valuesRead = null;
    this._formDirty = this._formConflict = false;
    for (const field of [this._dirField, ...Object.values(this._agentFields)]) field.reset();
  }

  private _onScreen(): boolean {
    return this._api?.isVisible !== false && this._doc.visibilityState !== 'hidden';
  }

  /** The list moved: gone from it means deleted, and a row that differs from the one drawn means news. */
  private _follow(): void {
    // A new one says whether others work on its project.
    if (!this._id) return this._form ? this._paint() : undefined;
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
    this._unread = result.ok ? null : result.error;
    if (!result.ok) return this._paint();
    const first = this._detail === null;
    this._take(result.detail);
    if (first && this._choose && result.detail.row.status === 'draft') this._tab = 'direction';
    this._enter();
    this._paint();
    if (this._part) this.element.querySelector(`[data-it-part="${this._part}"]`)?.scrollIntoView?.({ block: 'start' });
    this._part = undefined;
  }

  private _take(detail: IteratePanelDetail): void {
    const was = this._seen;
    this._detail = detail;
    this._seen = JSON.stringify(detail.row);
    if (!this._direction.dirty) this._direction = directionAsRead(detail.direction);
    if (!this._status.dirty) this._status = statusAsRead(detail.page);
    if (!this._formDirty) this._values = this._valuesRead = valuesOf(detail);
    this._list?.take(detail, was !== this._seen && this._tab === 'list');
    this._api?.setTitle(detail.row.name);
  }

  /** What a write answered: a reading that was on its way before it is older. */
  private _took(detail: IteratePanelDetail): void {
    this._seq++;
    this._take(detail);
  }

  private _show(tab: IterateTab): void {
    if (tab === 'list' && tab !== this._tab) this._list?.refresh();
    this._tab = tab;
    this._notice = null;
    this._enter();
    this._paint();
    this.element.querySelector('.fh-schedule-editor-body')?.scrollTo?.({ top: 0 });
  }

  /** What the tab shown needs besides the detail. */
  private _enter(): void {
    if (this._tab === 'settings' && !this._form) void this._loadForm();
  }

  // ── What the person does ──

  private async _reread(): Promise<IteratePanelDetail | null> {
    const id = this._id;
    const now = await this._store.detail(id);
    if (this._disposed || id !== this._id) return null;
    this._notice = now.ok ? null : { tone: 'err', message: now.error };
    if (now.ok) this._took(now.detail);
    this._paint();
    return now.ok ? now.detail : null;
  }

  /** Run one, say what went wrong, and read the rest again. True once it is done. */
  private async _do(op: IteratePanelOp): Promise<boolean> {
    const result = await this._store.op(this._id, op);
    if (this._disposed) return result.ok;
    this._notice = result.ok ? null : { tone: 'err', message: result.error };
    if (result.ok && result.detail) this._took(result.detail);
    this._paint();
    // Whatever it was refused for, what is shown here may be old.
    if (!result.ok) void this._load();
    return result.ok;
  }

  private async _start(): Promise<void> {
    if (this._busy) return;
    this._busy = true;
    this._paint();
    const saved = !this._direction.dirty || (await this._saveDirection(false));
    if (saved && (await this._do({ op: 'start' }))) this._tab = 'list';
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

  // ── The form ──

  private async _loadForm(): Promise<void> {
    // What else works on the project is said on it.
    void this._store.load();
    const result = await this._store.form();
    if (this._disposed) return;
    this._unread = result.ok ? null : result.error;
    if (result.ok) {
      this._form = result.form;
      if (!this._id && !this._values) this._values = this._valuesRead = newValues(result.form);
    }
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
      beside: besideOf(this._store.list().rows, { id: this._id, host: values.host, dir: values.dir }),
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

  /**
   * True once the form is what is there now with what was changed here: what somebody else set meanwhile
   * stays, or is asked about first. Where that cannot be told, nothing is saved.
   */
  private async _upToDate(force: boolean): Promise<boolean> {
    const now = await this._store.detail(this._id);
    const read = this._valuesRead;
    if (this._disposed || !read || !this._values) return false;
    this._notice = now.ok ? null : { tone: 'err', message: now.error };
    if (!now.ok) return false;
    const theirs = valuesOf(now.detail);
    if (sameSettings(theirs, read)) return true;
    if (force) this._values = mergedSettings(theirs, this._values, read);
    this._formConflict = !force;
    if (force) this._valuesRead = theirs;
    return force;
  }

  private _takeSettings(): void {
    this._formDirty = this._formConflict = false;
    if (this._detail) this._values = this._valuesRead = valuesOf(this._detail);
    this._paint();
    void this._load();
  }

  /** `force`: what was changed here goes over what somebody else made of it, and the rest is theirs. */
  private async _saveForm(force = false): Promise<void> {
    const { _form: form } = this;
    if (this._busy || !form || !this._values) return;
    if (this._id) {
      this._busy = true;
      this._paint();
      const current = await this._upToDate(force);
      this._busy = false;
      if (!current) return this._paint();
    }
    const values = this._values;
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
    this._formDirty = this._formConflict = false;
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
    const empty = !this._direction.text.trim();
    return html`<div class="it-head-acts">
      ${row.status === 'draft'
        ? html`<button type="button" class="fh-btn fh-btn--primary" data-it-act="start" ?disabled=${this._busy || empty} @click=${() => void this._start()}>${tr('iterate.start')}</button>`
        : nothing}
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
    const place = `${row.project.host ? `${row.project.host}:` : ''}${row.project.dir}`;
    return html`<div class="fh-schedule-editor-head has-sub it-head">
        <div class="fh-schedule-editor-heading">
          <div class="fh-schedule-editor-title-row"><span class="fh-schedule-editor-title">${row.name}</span></div>
          <div class="fh-schedule-editor-sub" title=${place}>${place}</div>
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
          badge: id === 'list' ? row.waiting + row.asks.length || null : null,
          dirty: (id === 'direction' && (this._direction.dirty || this._status.dirty)) || (id === 'settings' && this._formDirty),
        })),
        onSelect: (id) => this._show(id as IterateTab),
      })}`;
  }

  private _tabBody(detail: IteratePanelDetail): TemplateResult {
    const now = this._now();
    switch (this._tab) {
      case 'list':
        return this._list ? this._list.render(detail, this._busy, (op) => void this._button(op)) : html`${nothing}`;
      case 'direction':
        return html`${renderDirection({
          detail,
          now,
          draft: this._direction,
          deciding: this._busy,
          actions: this._pageActions('direction'),
          decide: (ask, agree) => void this._decide(ask, agree),
        })}${renderStatusPage(detail, this._status, this._pageActions('status'), now)}`;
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
    if (!form || !values) return this._waiting();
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
      ${besideNote(view)}
      ${agentFields(view)}${settingFields(view)}
      ${this._formConflict
        ? renderNotice({
            tone: 'warn',
            message: tr('iterate.settingsConflict'),
            actions: html`<button type="button" class="fh-btn fh-btn--secondary" data-it-act="reload" @click=${() => this._takeSettings()}>${tr('iterate.takeTheirs')}</button>
              <button type="button" class="fh-btn fh-btn--secondary" data-it-act="force" @click=${() => void this._saveForm(true)}>${tr('iterate.keepMine')}</button>`,
          })
        : nothing}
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
    if (!form || !values) return this._waiting();
    const view = this._formView(form, values);
    return html`<form class="fh-task-form it-form" novalidate @submit=${(ev: Event) => this._submit(ev)}>
      ${projectFields(view)}${besideNote(view)}${agentFields(view)}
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
    const notice = this._notice ?? (this._unread === null ? null : { tone: 'err' as const, message: this._unread });
    if (!notice) return nothing;
    return html`<div class="it-noticebar">
      ${renderNotice({
        tone: notice.tone,
        message: notice.message,
        dismissible: true,
        dismissIcon: icon('cross'),
        onDismiss: () => {
          if (this._notice) this._notice = null;
          else this._unread = null;
          this._paint();
        },
      })}
    </div>`;
  }

  /** In the place of what is on its way; the bar says it when it did not come. */
  private _waiting(): TemplateResult {
    return html`<div class="it-none">${this._unread === null ? tr('common.loading') : nothing}</div>`;
  }

  private _headOf(detail: IteratePanelDetail | null): TemplateResult | typeof nothing {
    if (!this._id) return html`<div class="fh-schedule-editor-head"><span class="fh-schedule-editor-title">${tr('iter.new')}</span></div>`;
    return detail ? this._head(detail) : nothing;
  }

  private _paint(): void {
    if (this._disposed) return;
    const detail = this._detail;
    const tab = this._id ? this._tab : undefined;
    if (!tab) this._api?.setTitle(tr('iter.new'));
    const body = !tab ? this._newForm() : detail ? this._tabBody(detail) : this._waiting();
    const stay = tab === 'list' ? keepPlace(this.element) : undefined;
    const at = this._doc.activeElement;
    render(
      html`${this._headOf(detail)}${this._noticeBar()}
        <div class=${`fh-schedule-editor-body${tab === 'list' ? ' is-steady' : ''}`}>
          <div class=${`fh-pcol it-col${tab === 'direction' ? ' is-page' : ''}`}>${detail ? this._paused(detail.row) : nothing}${body}</div>
        </div>`,
      this.element,
    );
    stay?.();
    // A row that was put elsewhere is the same one still, but the browser took the focus off it.
    if (at && at !== this._doc.activeElement && at.isConnected && this.element.contains(at)) (at as HTMLElement).focus({ preventScroll: true });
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
