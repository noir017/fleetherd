import {
  defaultLocalizedText,
  resolveLocalizedText,
  type LocalizedText,
} from '../../../../../core/localized-text.js';
import type {
  GatewayPluginListFieldView,
  GatewayPluginSettingItem,
  GatewayPluginSettingsView,
} from '../../../../workbench.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import {
  renderFieldRow,
  renderNotice,
  renderSelect,
  renderSwitch,
  renderTag,
  renderTextInput,
  type SelectOption,
} from '../../components/index.js';
import { getLocale, t as tr } from '../../i18n/index.js';
import {
  baselineListRows,
  convertListDraftForSave,
  createEmptyListRow,
  formatListSummary,
  listRowsEqual,
  parseListErrorPath,
  renderListSetting,
  type ListDraftRow,
  type ScalarDraftValue,
} from './list-setting.js';
import type { GatewayPluginSettingsPayload } from './store.js';

export type SettingDraftValue = string | boolean;
export type SettingControlKind = 'secret' | 'enum' | 'boolean' | 'number' | 'integer' | 'string';

export interface SettingsConflictDiff {
  readonly key: string;
  readonly title: string;
  readonly currentText: string;
  readonly draftText: string;
}

export interface SettingsConflictState {
  readonly serverSettings: GatewayPluginSettingsView;
  readonly diffs: readonly SettingsConflictDiff[];
}

export interface SettingsBanner {
  readonly tone: 'ok' | 'warn' | 'err' | 'info';
  readonly message: string;
  readonly retryable?: boolean;
}

export interface SettingsFormCallbacks {
  readonly onInput: (item: GatewayPluginSettingItem, value: SettingDraftValue) => void;
  readonly onRestoreDefault: (item: GatewayPluginSettingItem) => void;
  readonly onListAdd: (item: GatewayPluginSettingItem) => void;
  readonly onListRemove: (item: GatewayPluginSettingItem, rowId: string) => void;
  readonly onListToggle: (item: GatewayPluginSettingItem, rowId: string) => void;
  readonly onListFieldInput: (
    item: GatewayPluginSettingItem,
    rowId: string,
    field: GatewayPluginListFieldView,
    value: ScalarDraftValue,
  ) => void;
  readonly onSave: () => void;
  readonly onDiscard: () => void;
  readonly onUseCurrent: () => void;
  readonly onKeepMine: () => void;
}

interface SettingRenderContext {
  readonly item: GatewayPluginSettingItem;
  readonly inputId: string;
  readonly value: SettingDraftValue;
  readonly disabled: boolean;
  readonly invalid: boolean;
  readonly onInput: (value: SettingDraftValue) => void;
}

type SettingControlRenderer = (ctx: SettingRenderContext) => TemplateResult;

export function resolveControlKind(item: GatewayPluginSettingItem): SettingControlKind {
  if (item.secret) return 'secret';
  if (item.enum && item.enum.length > 0) return 'enum';
  if (item.type === 'boolean') return 'boolean';
  if (item.type === 'integer') return 'integer';
  if (item.type === 'number') return 'number';
  return 'string';
}

export function baselineDraftValue(item: GatewayPluginSettingItem): SettingDraftValue {
  if (item.secret) return item.envVar ?? '';
  if (item.type === 'boolean') return Boolean(item.value ?? item.default ?? false);
  const raw = item.value !== undefined ? item.value : item.default;
  return raw === undefined ? '' : String(raw);
}

export function defaultDraftValue(item: GatewayPluginSettingItem): SettingDraftValue {
  if (item.secret) return '';
  if (item.type === 'boolean') return Boolean(item.default ?? false);
  return item.default === undefined ? '' : String(item.default);
}

function formatDisplayValue(item: GatewayPluginSettingItem, raw: SettingDraftValue | undefined): string {
  if (raw === undefined || raw === '') return tr('gwPlugins.emptyValue');
  if (typeof raw === 'boolean') return raw ? 'true' : 'false';
  return item.secret ? `$env:${raw}` : String(raw);
}

function formatRangeHint(item: GatewayPluginSettingItem): string {
  const parts: string[] = [];
  if (item.type === 'integer') parts.push(tr('gwPlugins.integerHint'));
  if (item.min !== undefined && item.max !== undefined) {
    parts.push(tr('gwPlugins.rangeBoth', { min: item.min, max: item.max }));
  } else if (item.min !== undefined) {
    parts.push(tr('gwPlugins.rangeMin', { min: item.min }));
  } else if (item.max !== undefined) {
    parts.push(tr('gwPlugins.rangeMax', { max: item.max }));
  }
  return parts.join(' · ');
}

function loc(text: LocalizedText): string {
  return resolveLocalizedText(text, getLocale());
}

function formatGroupTitle(name: LocalizedText): string {
  if (name === '基础设置' && getLocale() === 'en') {
    return tr('gwPlugins.defaultGroup');
  }
  return loc(name) || tr('gwPlugins.defaultGroup');
}

function renderSecretStatusTag(item: GatewayPluginSettingItem): TemplateResult {
  const state = item.secretState ?? (item.secretSet ? 'set' : 'unset');
  if (state === 'set') return renderTag({ label: tr('gwPlugins.secretSet'), tone: 'ok' });
  if (state === 'missing_env') return renderTag({ label: tr('gwPlugins.secretMissingEnv'), tone: 'warn' });
  return renderTag({ label: tr('gwPlugins.secretUnset'), tone: 'neutral' });
}

function renderNumberControl(ctx: SettingRenderContext, step: '1' | 'any'): TemplateResult {
  const cls = `fh-input fh-gwp-number-input${ctx.invalid ? ' is-invalid' : ''}`;
  return html`<input
    class=${cls}
    id=${ctx.inputId}
    name=${ctx.item.key}
    type="number"
    step=${step}
    min=${ctx.item.min ?? nothing}
    max=${ctx.item.max ?? nothing}
    .value=${String(ctx.value)}
    aria-label=${loc(ctx.item.title)}
    aria-invalid=${ctx.invalid ? 'true' : nothing}
    autocomplete="off"
    ?disabled=${ctx.disabled}
    @input=${(ev: Event) => ctx.onInput((ev.currentTarget as HTMLInputElement).value)}
    @change=${(ev: Event) => ctx.onInput((ev.currentTarget as HTMLInputElement).value)}
  />`;
}

function renderEnumControl(ctx: SettingRenderContext): TemplateResult {
  const options: SelectOption[] = (ctx.item.enum ?? []).map((entry) => ({
    value: String(entry),
    label: String(entry),
  }));
  return renderSelect({
    id: ctx.inputId,
    name: ctx.item.key,
    value: String(ctx.value),
    options,
    ariaLabel: loc(ctx.item.title),
    disabled: ctx.disabled,
    invalid: ctx.invalid,
    onChange: (val) => ctx.onInput(val),
  });
}

function renderSecretControl(ctx: SettingRenderContext): TemplateResult {
  return html`<div class="fh-gwp-secret-control">
    <div class="fh-gwp-secret-status">${renderSecretStatusTag(ctx.item)}</div>
    ${renderTextInput({
      id: ctx.inputId,
      name: ctx.item.key,
      type: 'text',
      value: String(ctx.value),
      placeholder: tr('gwPlugins.secretEnvPlaceholder'),
      ariaLabel: `${loc(ctx.item.title)} (${tr('gwPlugins.secretEnvLabel')})`,
      disabled: ctx.disabled,
      invalid: ctx.invalid,
      autocomplete: 'off',
      className: 'fh-gwp-secret-env-input',
      onInput: (val) => ctx.onInput(val),
    })}
    <div class="fh-gwp-secret-note">${tr('gwPlugins.secretEnvHint')}</div>
  </div>`;
}

/**
 * Type-dispatched setting renderers. Adding a new setting type only requires adding one entry here.
 */
const SETTING_RENDERERS: Readonly<Record<SettingControlKind, SettingControlRenderer>> = {
  secret: renderSecretControl,
  enum: renderEnumControl,
  boolean: (ctx) =>
    renderSwitch({
      id: ctx.inputId,
      checked: Boolean(ctx.value),
      ariaLabel: loc(ctx.item.title),
      disabled: ctx.disabled,
      onChange: (checked) => ctx.onInput(checked),
    }),
  integer: (ctx) => renderNumberControl(ctx, '1'),
  number: (ctx) => renderNumberControl(ctx, 'any'),
  string: (ctx) =>
    renderTextInput({
      id: ctx.inputId,
      name: ctx.item.key,
      type: 'text',
      value: String(ctx.value),
      ariaLabel: loc(ctx.item.title),
      disabled: ctx.disabled,
      invalid: ctx.invalid,
      onInput: (val) => ctx.onInput(val),
    }),
};

export class SettingsDraftModel {
  private _baseline: GatewayPluginSettingsView;
  private readonly _drafts = new Map<string, SettingDraftValue>();
  private readonly _listDrafts = new Map<string, ListDraftRow[]>();
  private readonly _baselineListCache = new Map<string, ListDraftRow[]>();
  private readonly _expandedRows = new Map<string, Set<string>>();
  private readonly _unsetKeys = new Set<string>();
  private readonly _fieldErrors = new Map<string, string>();
  private readonly _listRowErrors = new Map<string, Map<string, string>>();
  private _conflict: SettingsConflictState | null = null;
  private _banner: SettingsBanner | null = null;

  constructor(baseline: GatewayPluginSettingsView) {
    this._baseline = baseline;
  }

  baseline(): GatewayPluginSettingsView {
    return this._baseline;
  }

  banner(): SettingsBanner | null {
    return this._banner;
  }

  conflict(): SettingsConflictState | null {
    return this._conflict;
  }

  fieldError(key: string): string | null {
    return this._fieldErrors.get(key) ?? null;
  }

  listRowErrors(rowId: string): ReadonlyMap<string, string> | undefined {
    return this._listRowErrors.get(rowId);
  }

  expandedRowsOf(settingKey: string): ReadonlySet<string> {
    return this._expandedRows.get(settingKey) ?? EMPTY_ROW_SET;
  }

  isDirty(): boolean {
    return this._drafts.size > 0 || this._listDrafts.size > 0 || this._unsetKeys.size > 0;
  }

  setBanner(banner: SettingsBanner | null): void {
    this._banner = banner;
  }

  clearFieldErrors(): void {
    this._fieldErrors.clear();
    this._listRowErrors.clear();
  }

  setFieldErrors(errors: readonly { readonly key: string; readonly error: string }[]): void {
    this._fieldErrors.clear();
    this._listRowErrors.clear();
    const items = indexItems(this._baseline);
    for (const err of errors) {
      const parsed = parseListErrorPath(err.key);
      if (parsed) {
        const item = items.get(parsed.settingKey);
        if (item?.type === 'list') {
          const row = this.currentListRows(item)[parsed.index];
          if (row) {
            this._setRowError(parsed.settingKey, row.rowId, parsed.field ?? '_row', err.error);
            continue;
          }
        }
      }
      this._fieldErrors.set(err.key, err.error);
    }
  }

  replaceBaseline(next: GatewayPluginSettingsView, clearDrafts = true): void {
    this._baseline = next;
    this._baselineListCache.clear();
    if (clearDrafts) {
      this._drafts.clear();
      this._listDrafts.clear();
      this._expandedRows.clear();
      this._unsetKeys.clear();
      this._fieldErrors.clear();
      this._listRowErrors.clear();
      this._conflict = null;
    }
  }

  currentValue(item: GatewayPluginSettingItem): SettingDraftValue {
    if (this._unsetKeys.has(item.key)) return defaultDraftValue(item);
    const edited = this._drafts.get(item.key);
    if (edited !== undefined) return edited;
    return baselineDraftValue(item);
  }

  canRestoreDefault(item: GatewayPluginSettingItem): boolean {
    if (this._unsetKeys.has(item.key)) return false;
    if (item.type === 'list') {
      return !item.isDefault || this.currentListRows(item).length > 0;
    }
    const current = this.currentValue(item);
    const def = defaultDraftValue(item);
    return !item.isDefault || current !== def;
  }

  setValue(item: GatewayPluginSettingItem, next: SettingDraftValue): void {
    this._unsetKeys.delete(item.key);
    this._fieldErrors.delete(item.key);
    const base = baselineDraftValue(item);
    if (next === base && !item.invalidStored) {
      this._drafts.delete(item.key);
    } else {
      this._drafts.set(item.key, next);
    }
  }

  restoreDefault(item: GatewayPluginSettingItem): void {
    this._fieldErrors.delete(item.key);
    this._drafts.delete(item.key);
    if (item.type === 'list') {
      for (const row of this.currentListRows(item)) {
        this._listRowErrors.delete(row.rowId);
      }
      this._listDrafts.delete(item.key);
      this._expandedRows.delete(item.key);
    }
    if (item.isDefault) {
      this._unsetKeys.delete(item.key);
    } else {
      this._unsetKeys.add(item.key);
    }
  }

  currentListRows(item: GatewayPluginSettingItem): readonly ListDraftRow[] {
    if (this._unsetKeys.has(item.key)) return [];
    const draft = this._listDrafts.get(item.key);
    if (draft) return draft;
    return this._baselineRows(item);
  }

  toggleListRow(item: GatewayPluginSettingItem, rowId: string): void {
    let set = this._expandedRows.get(item.key);
    if (!set) {
      set = new Set<string>();
      this._expandedRows.set(item.key, set);
    }
    if (set.has(rowId)) set.delete(rowId);
    else set.add(rowId);
  }

  addListRow(item: GatewayPluginSettingItem): void {
    const maxItems = item.maxItems ?? 50;
    const prev = this.currentListRows(item);
    if (prev.length >= maxItems) return;
    const nextRow = createEmptyListRow(item);
    this._commitListRows(item, [...prev, nextRow]);
    let set = this._expandedRows.get(item.key);
    if (!set) {
      set = new Set<string>();
      this._expandedRows.set(item.key, set);
    }
    set.add(nextRow.rowId);
  }

  removeListRow(item: GatewayPluginSettingItem, rowId: string): void {
    const prev = this.currentListRows(item);
    const next = prev.filter((r) => r.rowId !== rowId);
    if (next.length === prev.length) return;
    this._listRowErrors.delete(rowId);
    this._expandedRows.get(item.key)?.delete(rowId);
    this._commitListRows(item, next);
  }

  updateListRowField(
    item: GatewayPluginSettingItem,
    rowId: string,
    field: GatewayPluginListFieldView,
    value: ScalarDraftValue,
  ): void {
    const prev = this.currentListRows(item);
    let changed = false;
    const next = prev.map((row) => {
      if (row.rowId !== rowId) return row;
      changed = true;
      return { ...row, values: { ...row.values, [field.key]: value } };
    });
    if (!changed) return;
    const rowErrs = this._listRowErrors.get(rowId);
    if (rowErrs) {
      rowErrs.delete(field.key);
      rowErrs.delete('_row');
      if (rowErrs.size === 0) this._listRowErrors.delete(rowId);
    }
    this._commitListRows(item, next);
  }

  discard(): void {
    this._drafts.clear();
    this._listDrafts.clear();
    this._expandedRows.clear();
    this._unsetKeys.clear();
    this._fieldErrors.clear();
    this._listRowErrors.clear();
    this._conflict = null;
    this._banner = null;
  }

  markConflict(serverSettings: GatewayPluginSettingsView): void {
    const serverItems = indexItems(serverSettings);
    const baseItems = indexItems(this._baseline);
    const keys = new Set<string>([...this._drafts.keys(), ...this._listDrafts.keys(), ...this._unsetKeys]);
    const diffs: SettingsConflictDiff[] = [];
    for (const key of keys) {
      const serverItem = serverItems.get(key);
      const baseItem = baseItems.get(key);
      const refItem = serverItem ?? baseItem;
      if (!refItem) continue;
      if (refItem.type === 'list') {
        const serverRows = serverItem ? baselineListRows(serverItem) : [];
        const draftRows = this.currentListRows(refItem);
        diffs.push({
          key,
          title: loc(refItem.title),
          currentText: formatListSummary(refItem, serverRows),
          draftText: formatListSummary(refItem, draftRows),
        });
        continue;
      }
      const serverVal = serverItem ? baselineDraftValue(serverItem) : undefined;
      const draftVal = this.currentValue(refItem);
      diffs.push({
        key,
        title: loc(refItem.title),
        currentText: formatDisplayValue(refItem, serverVal),
        draftText: formatDisplayValue(refItem, draftVal),
      });
    }
    this._conflict = { serverSettings, diffs };
  }

  adoptConflictServer(): void {
    if (!this._conflict) return;
    this.replaceBaseline(this._conflict.serverSettings, true);
    this._banner = null;
  }

  rebaseConflictRevision(): void {
    if (!this._conflict) return;
    this._baseline = this._conflict.serverSettings;
    this._baselineListCache.clear();
    this._conflict = null;
  }

  buildPayload(pluginId: string): { ok: true; payload: GatewayPluginSettingsPayload } | { ok: false } {
    const items = indexItems(this._baseline);
    const set: Record<string, unknown> = {};
    const unset = new Set<string>(this._unsetKeys);
    let hasErrors = false;

    for (const [key, raw] of this._drafts) {
      const item = items.get(key);
      if (!item) continue;
      const parsed = convertDraftForSave(item, raw);
      if (!parsed.ok) {
        this._fieldErrors.set(key, parsed.error);
        hasErrors = true;
        continue;
      }
      if (parsed.unset) {
        unset.add(key);
      } else {
        set[key] = parsed.value;
      }
    }

    for (const [key, rows] of this._listDrafts) {
      const item = items.get(key);
      if (!item || item.type !== 'list') continue;
      const parsed = convertListDraftForSave(item, rows);
      if (!parsed.ok) {
        for (const rowErr of parsed.rowErrors) {
          this._setRowError(key, rowErr.rowId, rowErr.field, rowErr.error);
        }
        hasErrors = true;
        continue;
      }
      set[key] = parsed.value;
    }

    if (hasErrors) return { ok: false };
    const payload: GatewayPluginSettingsPayload = {
      id: pluginId,
      revision: this._baseline.revision,
      ...(Object.keys(set).length > 0 ? { set } : {}),
      ...(unset.size > 0 ? { unset: [...unset] } : {}),
    };
    return { ok: true, payload };
  }

  private _baselineRows(item: GatewayPluginSettingItem): ListDraftRow[] {
    let cached = this._baselineListCache.get(item.key);
    if (!cached) {
      cached = baselineListRows(item);
      this._baselineListCache.set(item.key, cached);
    }
    return cached;
  }

  private _commitListRows(item: GatewayPluginSettingItem, next: ListDraftRow[]): void {
    this._unsetKeys.delete(item.key);
    this._fieldErrors.delete(item.key);
    const base = this._baselineRows(item);
    if (!item.invalidStored && listRowsEqual(next, base, item.fields ?? [])) {
      this._listDrafts.delete(item.key);
    } else {
      this._listDrafts.set(item.key, next);
    }
  }

  private _setRowError(settingKey: string, rowId: string, field: string, error: string): void {
    let map = this._listRowErrors.get(rowId);
    if (!map) {
      map = new Map<string, string>();
      this._listRowErrors.set(rowId, map);
    }
    map.set(field, error);
    let expanded = this._expandedRows.get(settingKey);
    if (!expanded) {
      expanded = new Set<string>();
      this._expandedRows.set(settingKey, expanded);
    }
    expanded.add(rowId);
  }
}

const EMPTY_ROW_SET: ReadonlySet<string> = new Set();

function indexItems(view: GatewayPluginSettingsView): Map<string, GatewayPluginSettingItem> {
  const map = new Map<string, GatewayPluginSettingItem>();
  for (const group of view.groups) {
    for (const item of group.items) {
      map.set(item.key, item);
    }
  }
  return map;
}

function convertDraftForSave(
  item: GatewayPluginSettingItem,
  raw: SettingDraftValue,
): { ok: true; value?: unknown; unset?: boolean } | { ok: false; error: string } {
  const kind = resolveControlKind(item);
  if (kind === 'secret') {
    const envName = String(raw).trim();
    if (!envName) return { ok: true, unset: true };
    return { ok: true, value: { $env: envName } };
  }
  if (kind === 'boolean') return { ok: true, value: Boolean(raw) };
  if (kind === 'enum') {
    const str = String(raw);
    if (item.type === 'number' || item.type === 'integer') {
      const matched = item.enum?.find((e) => String(e) === str);
      return { ok: true, value: matched !== undefined ? matched : Number(str) };
    }
    return { ok: true, value: str };
  }
  if (kind === 'number' || kind === 'integer') {
    const trimmed = String(raw).trim();
    // Empty number input is never 0.
    if (trimmed === '') return { ok: false, error: tr('gwPlugins.numberEmptyError') };
    const n = Number(trimmed);
    if (!Number.isFinite(n)) return { ok: false, error: tr('gwPlugins.numberEmptyError') };
    if (kind === 'integer' && !Number.isInteger(n)) return { ok: false, error: tr('gwPlugins.integerError') };
    return { ok: true, value: n };
  }
  return { ok: true, value: String(raw) };
}

function buildFieldHint(item: GatewayPluginSettingItem): string | undefined {
  const parts: string[] = [];
  if (item.description) parts.push(loc(item.description));
  const range = formatRangeHint(item);
  if (range) parts.push(range);
  if (!item.secret && item.default !== undefined) {
    parts.push(tr('gwPlugins.defaultValueHint', { value: String(item.default) }));
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

function renderSettingRow(
  pluginId: string,
  item: GatewayPluginSettingItem,
  model: SettingsDraftModel,
  saving: boolean,
  cb: SettingsFormCallbacks,
): TemplateResult {
  if (item.type === 'list') {
    return renderListSetting({
      pluginId,
      item,
      rows: model.currentListRows(item),
      hosts: model.baseline().hosts ?? [],
      expandedRows: model.expandedRowsOf(item.key),
      rowErrors: (rowId) => model.listRowErrors(rowId),
      topError: model.fieldError(item.key),
      canRestoreDefault: model.canRestoreDefault(item),
      disabled: saving,
      callbacks: {
        onAdd: () => cb.onListAdd(item),
        onRemove: (rowId) => cb.onListRemove(item, rowId),
        onToggle: (rowId) => cb.onListToggle(item, rowId),
        onFieldInput: (rowId, field, value) => cb.onListFieldInput(item, rowId, field, value),
        onRestoreDefault: () => cb.onRestoreDefault(item),
      },
    });
  }
  const kind = resolveControlKind(item);
  const renderer = SETTING_RENDERERS[kind];
  const inputId = `gwp-${pluginId}-${item.key}`.replace(/[^a-zA-Z0-9_-]/g, '_');
  const error = model.fieldError(item.key);
  const warning =
    !error && item.invalidStored && item.invalidReason
      ? tr('gwPlugins.invalidStored', { reason: item.invalidReason })
      : null;
  const control = html`<div class="fh-gwp-control-wrap">
    <div class="fh-gwp-control-main">
      ${renderer({
        item,
        inputId,
        value: model.currentValue(item),
        disabled: saving,
        invalid: Boolean(error),
        onInput: (val) => cb.onInput(item, val),
      })}
    </div>
    <button
      type="button"
      class="fh-btn fh-btn--ghost fh-gwp-reset-btn"
      data-gwp-reset=${item.key}
      ?disabled=${saving || !model.canRestoreDefault(item)}
      @click=${() => cb.onRestoreDefault(item)}
    >${tr('gwPlugins.restoreDefault')}</button>
  </div>`;

  return html`<div class="fh-gwp-setting-item" data-setting-key=${item.key}>
    ${renderFieldRow({
      id: inputId,
      label: loc(item.title),
      hint: buildFieldHint(item),
      error,
      warning,
      control,
    })}
  </div>`;
}

function renderConflictBanner(conflict: SettingsConflictState, saving: boolean, cb: SettingsFormCallbacks): TemplateResult {
  return renderNotice({
    tone: 'warn',
    title: tr('gwPlugins.conflictTitle'),
    message: html`<div class="fh-gwp-conflict-body">
      <p>${tr('gwPlugins.conflictBody')}</p>
      ${conflict.diffs.length > 0
        ? html`<ul class="fh-gwp-conflict-list">
            ${conflict.diffs.map(
              (d) => html`<li data-conflict-key=${d.key}>
                <span class="fh-gwp-conflict-name">${d.title}</span>
                <span class="fh-gwp-conflict-val">${tr('gwPlugins.conflictCurrentVal', { value: d.currentText })}</span>
                <span class="fh-gwp-conflict-val">${tr('gwPlugins.conflictYourVal', { value: d.draftText })}</span>
              </li>`,
            )}
          </ul>`
        : nothing}
    </div>`,
    actions: html`<div class="fh-gwp-conflict-actions">
      <button type="button" class="fh-btn fh-btn--secondary" data-gwp-conflict-use-current ?disabled=${saving} @click=${cb.onUseCurrent}>
        ${tr('gwPlugins.conflictUseCurrent')}
      </button>
      <button type="button" class="fh-btn fh-btn--primary" data-gwp-conflict-keep-mine ?disabled=${saving} @click=${cb.onKeepMine}>
        ${tr('gwPlugins.conflictKeepMine')}
      </button>
    </div>`,
  });
}

export function renderSettingsSection(
  pluginId: string,
  model: SettingsDraftModel | null,
  saving: boolean,
  cb: SettingsFormCallbacks,
): TemplateResult {
  if (!model || model.baseline().groups.length === 0) {
    return html`<section class="fh-gwp-block fh-gwp-settings-block" data-gwp-section="settings">
      <h3 class="fh-gwp-block-title">${tr('gwPlugins.settingsTitle')}</h3>
      <p class="fh-gwp-muted">${tr('gwPlugins.noSettings')}</p>
    </section>`;
  }

  const dirty = model.isDirty();
  const banner = model.banner();
  const conflict = model.conflict();

  return html`<section class="fh-gwp-block fh-gwp-settings-block" data-gwp-section="settings">
    <div class="fh-gwp-block-head">
      <h3 class="fh-gwp-block-title">${tr('gwPlugins.settingsTitle')}</h3>
      <div class="fh-gwp-save-bar">
        ${dirty ? html`<span class="fh-gwp-dirty-note">${tr('gwPlugins.unsavedNote')}</span>` : nothing}
        <button
          type="button"
          class="fh-btn fh-btn--secondary"
          data-gwp-discard
          ?disabled=${saving || !dirty}
          @click=${cb.onDiscard}
        >${tr('gwPlugins.discard')}</button>
        <button
          type="button"
          class="fh-btn fh-btn--primary"
          data-gwp-save
          ?disabled=${saving || !dirty}
          @click=${cb.onSave}
        >${saving ? tr('gwPlugins.saving') : tr('gwPlugins.save')}</button>
      </div>
    </div>

    ${conflict ? html`<div class="fh-gwp-banner">${renderConflictBanner(conflict, saving, cb)}</div>` : nothing}

    ${banner && !conflict
      ? html`<div class="fh-gwp-banner">
          ${renderNotice({
            tone: banner.tone,
            message: banner.message,
            actions: banner.retryable
              ? html`<button type="button" class="fh-btn fh-btn--secondary" data-gwp-retry-save ?disabled=${saving} @click=${cb.onSave}>
                  ${tr('gwPlugins.retrySave')}
                </button>`
              : undefined,
          })}
        </div>`
      : nothing}

    <form
      class="fh-gwp-settings-form"
      @submit=${(ev: Event) => {
        ev.preventDefault();
        if (!saving && dirty) cb.onSave();
      }}
    >
      ${model.baseline().groups.map(
        (group) => html`<section class="fh-gwp-group" data-setting-group=${defaultLocalizedText(group.name)}>
          <h4 class="fh-gwp-group-title">${formatGroupTitle(group.name)}</h4>
          <div class="fh-gwp-group-items">
            ${group.items.map((item) => renderSettingRow(pluginId, item, model, saving, cb))}
          </div>
        </section>`,
      )}
    </form>
  </section>`;
}
