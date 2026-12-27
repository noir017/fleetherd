import type { Role } from '../../../../../core/iterate.js';
import { icon } from '../../../icons.js';
import { onBack } from '../../base/back.js';
import { focusSafely } from '../../base/dom.js';
import { html, nothing, render, type TemplateResult } from '../../base/html.js';
import type { Disposable } from '../../base/lifecycle.js';
import { type AgentFieldController, createAgentField, type OfflineMarks } from '../../components/agentpicker/index.js';
import { openBottomSheet, openConfirmDialog, openDialog, renderNotice, renderRadioGroup } from '../../components/index.js';
import { t as tr } from '../../i18n/index.js';
import type { AgentModelChoices } from '../../services/agent-models.js';
import type { OverlayManager } from '../../services/overlays.js';
import { fieldId, type IterateFormValues } from './form.js';
import { type FieldProblem, type FieldView, PICKER_ICONS, type SettingsNow } from './setting-fields.js';
import { overTheirs, sameSetting, type Setting, type SettingChoice } from './settings.js';
import type { Done } from './types.js';

/**
 * One setting, over the page: from the bottom on a phone, a window in the middle elsewhere. A choice is saved
 * as it is taken; what is typed, chosen in several places or an agent is saved by its button.
 */
export interface SettingSheet extends Disposable {
  readonly el: HTMLElement;
  /** Whether something in it is neither saved nor as it was. */
  unsaved(): boolean;
  /** The settings were read again: what nobody has touched here goes along. */
  follow(): void;
  paint(): void;
}

/** Where the settings are: those of an iteration, or what a new one is to be made with. */
export interface SettingsHost {
  /** As the page has them. */
  now(): SettingsNow | null;
  /** As they are at this moment. */
  read(): Promise<Done<{ readonly now: SettingsNow }>>;
  /** Sends `setting` as `values` have it, and nothing else. */
  save(setting: Setting, values: IterateFormValues): Promise<Done<object>>;
}

export interface SettingSheetDeps {
  readonly doc: Document;
  readonly win: Window;
  readonly overlays?: OverlayManager;
  readonly narrow: boolean;
  readonly offline: () => OfflineMarks;
  readonly models: (agent: string) => AgentModelChoices | 'loading' | undefined;
  readonly wantModels: (agent: string) => void;
  /** Something is not saved now, or nothing any more. */
  readonly onUnsaved: () => void;
  /** It is gone, whoever closed it. */
  readonly onClosed: () => void;
}

/** What is said of a try: of the choice that was taken, or over the button. */
interface Said {
  readonly text: string;
  readonly choice?: string;
}

class Sheet implements SettingSheet {
  private readonly _host: HTMLElement;
  private readonly _ctl: { readonly el: HTMLElement; close(): void };
  private readonly _back: Disposable;
  private _agents: AgentFieldController | null = null;

  /** What the person knows to be set: as it was when this opened, or as it was told them since. */
  private _told: IterateFormValues;
  /** What the fields started from. */
  private _read: IterateFormValues;
  private _draft: IterateFormValues;
  private _choice: string | undefined;
  /** The one that is being saved. */
  private _trying: string | undefined;
  private _ownEffort = false;

  private _busy = false;
  private _marked = false;
  private _asking = false;
  private _closed = false;
  private _problem: FieldProblem | undefined;
  private _failed: Said | null = null;
  /** It was changed elsewhere meanwhile: what to. */
  private _theirs: Said | null = null;

  constructor(
    private readonly _setting: Setting,
    private readonly _settings: SettingsHost,
    private readonly _deps: SettingSheetDeps,
    private _now: SettingsNow,
  ) {
    const { doc, win, overlays, narrow } = _deps;
    this._told = this._read = this._draft = _now.values;
    this._choice = _setting.chosen?.(_now.values);
    this._host = doc.createElement('div');
    this._host.className = 'it-set-host';
    this.paint();
    const common = {
      title: tr(_setting.title ?? _setting.name),
      body: html`${this._host}`,
      className: 'it-set-over',
      doc,
      overlays,
      mayClose: () => this._mayClose(),
      onClose: () => this._gone(),
    };
    this._ctl = narrow ? openBottomSheet(common) : openDialog({ ...common, showFoot: false, closeIcon: icon('cross') });
    this._back = onBack(win, () => {
      if (!this._mayClose()) return false;
      this._ctl.close();
      return true;
    });
    this._focusFirst();
  }

  get el(): HTMLElement {
    return this._ctl.el;
  }

  unsaved(): boolean {
    return !this._closed && !sameSetting(this._setting, this._draft, this._read);
  }

  follow(): void {
    const now = this._settings.now();
    if (!now || this._busy || this._closed) return;
    this._now = now;
    if (!this.unsaved()) {
      const moved = this._choice !== this._setting.chosen?.(this._read);
      this._read = this._draft = now.values;
      if (!moved) this._choice = this._setting.chosen?.(now.values);
    }
    this.paint();
  }

  dispose(): void {
    if (!this._closed) this._ctl.close();
  }

  // ── Going ──

  private _gone(): void {
    if (this._closed) return;
    this._closed = true;
    this._back.dispose();
    this._agents?.dispose();
    this._deps.onClosed();
  }

  private _mayClose(): boolean {
    if (this._busy || this._asking) return false;
    if (!this.unsaved()) return true;
    const { doc, overlays } = this._deps;
    const at = doc.activeElement as HTMLElement | null;
    const { _setting: setting } = this;
    this._asking = true;
    void openConfirmDialog({
      title: tr('iterate.set.discard'),
      body: tr('files.confirmDiscard', { name: tr(setting.title ?? setting.name) }),
      confirmLabel: tr('iterate.set.discardYes'),
      cancelLabel: tr('iterate.set.discardNo'),
      danger: true,
      doc,
      overlays,
    }).then((yes) => {
      this._asking = false;
      if (this._closed) return;
      if (yes) this._ctl.close();
      else focusSafely(at?.isConnected ? at : this._host.querySelector<HTMLElement>('input, textarea, button'));
    });
    return false;
  }

  // ── Saving ──

  private _take(choice: SettingChoice): void {
    if (this._busy) return;
    this._problem = undefined;
    this._failed = null;
    if (!choice.fields) return void this._save({ ...this._draft, ...choice.set }, choice.id);
    this._theirs = null;
    this._choice = choice.id;
    this._draft = { ...this._draft, ...choice.set };
    this._draw();
  }

  /**
   * Read right before it is written, since the settings carry no version: what was changed elsewhere since this
   * opened is told first, and gone over by saying so once more. A check, not a lock.
   */
  private async _save(draft: IterateFormValues, choice?: string): Promise<void> {
    const { _setting: setting } = this;
    this._problem = setting.problem?.(draft, this._now, choice ?? this._choice) ?? (choice === undefined ? this._halfTyped() : undefined);
    if (this._problem) return this._showProblem();
    const ask = setting.confirm?.(draft, this._now);
    if (ask) {
      const { doc, overlays } = this._deps;
      this._asking = true;
      const yes = await openConfirmDialog({ title: ask.title, body: ask.body, confirmLabel: ask.confirmLabel, cancelLabel: tr('common.cancel'), danger: true, doc, overlays });
      this._asking = false;
      if (this._closed || !yes) return;
    }
    this._trying = choice;
    this._busy = true;
    this._failed = this._theirs = null;
    this._draw();
    const fail = (error: string): void => {
      this._stop();
      this._failed = { text: error, choice };
      this._draw();
    };
    const read = await this._settings.read();
    if (this._closed) return;
    if (!read.ok) return fail(read.error);
    this._now = read.now;
    const theirs = read.now.values;
    if (sameSetting(setting, theirs, draft)) return this._saved(draft, theirs);
    if (!sameSetting(setting, theirs, this._told)) {
      this._stop();
      return this._tell(read.now, choice);
    }
    const done = await this._settings.save(setting, draft);
    if (this._closed) return;
    if (!done.ok) return fail(done.error);
    this._saved(draft, this._settings.now()?.values ?? draft);
  }

  /** Done with it, unless something was typed while it was on its way: that goes on from what is set now. */
  private _saved(draft: IterateFormValues, now: IterateFormValues): void {
    if (this._trying !== undefined || sameSetting(this._setting, this._draft, draft)) return this._ctl.close();
    this._stop();
    this._told = this._read = now;
    this._draw();
  }

  /** A choice that was taken and not saved is not what is set: the mark is back where it was. */
  private _stop(): void {
    this._busy = false;
    this._trying = undefined;
  }

  private _tell(now: SettingsNow, choice?: string): void {
    const { _setting: setting } = this;
    const mine = this.unsaved();
    this._draft = mine ? overTheirs(setting, now.values, this._draft, this._read) : now.values;
    if (!mine) this._choice = setting.chosen?.(now.values);
    this._told = this._read = now.values;
    this._theirs = { text: (setting.whole ?? setting.text)(now), choice };
    this._draw();
  }

  private _takeTheirs(): void {
    this._draft = this._read;
    this._choice = this._setting.chosen?.(this._read);
    this._ownEffort = false;
    this._theirs = this._failed = null;
    this._problem = undefined;
    this._draw();
    this._focusFirst();
  }

  /** Half a number or half a time is empty to the page: only the field knows that something is typed in it. */
  private _halfTyped(): FieldProblem | undefined {
    const half = [...this._host.querySelectorAll('input')].find((i) => i.validity?.badInput);
    return half && { at: half.id.slice(this._id('').length), text: tr('iterate.set.halfTyped') };
  }

  private _showProblem(): void {
    this._draw();
    const at = this._host.querySelector<HTMLElement>(`[id="${this._id(this._problem?.at ?? '')}"]`);
    focusSafely(at?.matches('input, textarea, button') ? at : at?.querySelector<HTMLElement>('input, button'));
  }

  // ── Drawing ──

  private readonly _id = (name: string): string => fieldId(this._now.id, name);

  private readonly _patch = (change: Partial<IterateFormValues>): void => {
    this._draft = { ...this._draft, ...change };
    this._problem = undefined;
    this._draw();
  };

  private readonly _patchRole = (role: Role, change: Partial<IterateFormValues['roles'][Role]>): void => {
    const { roles } = this._draft;
    this._patch({ roles: { ...roles, [role]: { ...roles[role], ...change } } });
  };

  private _view(): FieldView {
    const { offline, models, wantModels, doc } = this._deps;
    return {
      now: this._now,
      values: this._draft,
      title: tr(this._setting.title ?? this._setting.name),
      problem: this._problem,
      id: this._id,
      patch: this._patch,
      patchRole: this._patchRole,
      agents: (role, state) => {
        this._agents ??= createAgentField({
          doc,
          icons: PICKER_ICONS,
          onPick: (agent) => {
            this._ownEffort = false;
            this._patchRole(role, { agent, model: '', effort: '' });
            if (agent) wantModels(agent);
          },
        });
        return this._agents.update(state);
      },
      offline: offline(),
      models,
      wantModels,
      ownEffort: this._ownEffort,
      writeEffort: (own) => {
        this._ownEffort = own;
        this._draw();
      },
    };
  }

  /** What came of taking a choice. */
  private _saidOfChoice(): { readonly choice: string; readonly text: string; readonly tone: 'warn' | 'err' } | undefined {
    const { _failed: failed, _theirs: theirs } = this;
    if (failed?.choice !== undefined) return { choice: failed.choice, text: failed.text, tone: 'err' };
    if (theirs?.choice !== undefined) return { choice: theirs.choice, text: tr('iterate.set.tapAgain', { now: theirs.text.replaceAll('\n', ', ') }), tone: 'warn' };
    return undefined;
  }

  /** It is said in the place of the choice's own hint: a line over or under them all would move them from under the finger that is to press again. */
  private _choices(choices: readonly SettingChoice[], said: ReturnType<Sheet['_saidOfChoice']>): TemplateResult {
    return renderRadioGroup({
      className: 'it-set-choices',
      ariaLabel: tr(this._setting.title ?? this._setting.name),
      value: this._trying ?? this._choice ?? '',
      options: choices.map(({ id, label, hint, warn }) =>
        said?.choice === id ? { value: id, label, description: said.text, tone: said.tone } : { value: id, label, description: hint, ...(warn ? { tone: 'warn' as const } : {}) },
      ),
      onChange: (id) => {
        const choice = choices.find((c) => c.id === id);
        if (choice) this._take(choice);
      },
    });
  }

  private _body(): TemplateResult {
    const { _setting: setting, _now: now, _busy: busy } = this;
    const choices = setting.choices?.(now);
    const fields = choices ? choices.find((c) => c.id === this._choice)?.fields : setting.fields;
    const foot = setting.foot?.({ ...now, values: this._draft });
    const said = this._saidOfChoice();
    const failed = said ? null : this._failed;
    const theirs = said ? null : this._theirs;
    return html`<form class="it-set fh-task-form" novalidate aria-busy=${busy ? 'true' : nothing} @submit=${this._submit}>
      ${choices ? this._choices(choices, said) : nothing}
      ${fields ? html`<div class="it-set-fields">${fields(this._view())}</div>` : nothing}
      ${foot ? html`<p class="it-set-say">${foot}</p>` : nothing}
      ${failed ? html`<div role="alert">${renderNotice({ tone: 'err', message: failed.text })}</div>` : nothing}
      ${theirs
        ? html`<div role="alert">${renderNotice({
            tone: 'warn',
            title: tr('iterate.set.changed'),
            message: html`<div class="it-set-theirs">${theirs.text}</div><div>${tr('iterate.set.saveAgain')}</div>`,
            actions: html`<button type="button" class="fh-btn fh-btn--secondary" data-it-act="reload" @click=${() => this._takeTheirs()}>${tr('iterate.takeTheirs')}</button>`,
          })}</div>`
        : nothing}
      ${fields
        ? html`<div class="it-set-foot"><button type="submit" class="fh-btn fh-btn--primary" data-it-act="save" aria-disabled=${busy ? 'true' : nothing}>${tr(busy ? 'common.saving' : 'common.save')}</button></div>`
        : nothing}
      <div class="wb-sr-only" role="alert">${said?.text}</div>
    </form>`;
  }

  private readonly _submit = (ev: Event): void => {
    ev.preventDefault();
    if (!this._busy) void this._save(this._draft);
  };

  paint(): void {
    if (!this._closed) render(this._body(), this._host);
  }

  /** The same, and the page hears of it where there is something not saved now, or no more. */
  private _draw(): void {
    this.paint();
    if (this._marked === this.unsaved()) return;
    this._marked = !this._marked;
    this._deps.onUnsaved();
  }

  /** What is chosen, or on a computer the field to type in; a phone's keyboard comes when a field is tapped. */
  private _focusFirst(): void {
    const field = this._host.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]') ?? this._host.querySelector<HTMLElement>('input, textarea, button');
    const typed = field?.matches('input, textarea') === true;
    focusSafely(typed && this._deps.narrow ? this._ctl.el.querySelector<HTMLElement>('[role="dialog"]') : field);
  }
}

/** Null while there is nothing to show yet. */
export function openSettingSheet(setting: Setting, settings: SettingsHost, deps: SettingSheetDeps): SettingSheet | null {
  const now = settings.now();
  return now && new Sheet(setting, settings, deps, now);
}
