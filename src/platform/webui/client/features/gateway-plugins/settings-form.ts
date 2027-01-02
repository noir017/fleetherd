import { unsafeHTML } from 'lit-html/directives/unsafe-html.js';
import {
  defaultLocalizedText,
  resolveLocalizedText,
  type LocalizedText,
} from '../../../../../core/localized-text.js';
import type {
  GatewayPluginListFieldView,
  GatewayPluginSettingGroup,
  GatewayPluginSettingItem,
  GatewayPluginSettingsView,
} from '../../../../workbench.js';
import { icon } from '../../../icons.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import {
  agentCardsHtml,
  chosenMarks,
  type OfflineMarks,
} from '../../components/agentpicker/index.js';
import {
  renderNotice,
  renderSelect,
  renderSwitch,
  renderTag,
  renderTextInput,
  type SelectOption,
} from '../../components/index.js';
import type { IconSet } from '../../components/shared.js';
import { getLocale, t as tr } from '../../i18n/index.js';
import type { AgentModelChoices } from '../../services/agent-models.js';
import { text as escapeHtml } from '../../services/api.js';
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
import type { GatewayPluginAgentCatalog } from './types.js';

export type SettingDraftValue = string | boolean;
export type SettingControlKind =
  | 'secret'
  | 'enum'
  | 'boolean'
  | 'number'
  | 'integer'
  | 'agent'
  | 'model'
  | 'agents'
  | 'string';

export type ModelChoicesState = AgentModelChoices | 'loading' | undefined;

export interface SettingsFormRuntime {
  readonly agentCatalog: GatewayPluginAgentCatalog | null;
  readonly offline: OfflineMarks;
  readonly icons: IconSet;
  readonly modelChoices: (agent: string) => ModelChoicesState;
  readonly wantModels: (agent: string) => void;
}

const EMPTY_OFFLINE: OfflineMarks = {
  offSince: () => 0,
  offWhen: () => '',
  offTitle: () => '',
};

const EMPTY_ICONS: IconSet = { icon: {} };

const DEFAULT_RUNTIME: SettingsFormRuntime = {
  agentCatalog: null,
  offline: EMPTY_OFFLINE,
  icons: EMPTY_ICONS,
  modelChoices: () => undefined,
  wantModels: () => {},
};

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
  readonly onToggleGroup: (groupKey: string) => void;
  readonly onToggleItem: (settingKey: string) => void;
  readonly onSave: () => void;
  readonly onDiscard: () => void;
  readonly onUseCurrent: () => void;
  readonly onKeepMine: () => void;
}

interface SettingRenderContext {
  readonly item: GatewayPluginSettingItem;
  readonly model: SettingsDraftModel;
  readonly runtime: SettingsFormRuntime;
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
  if (item.kind === 'agent' || item.kind === 'model' || item.kind === 'agents') return item.kind;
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
  if (raw === undefined || raw === '') {
    return item.emptyLabel ? loc(item.emptyLabel) : tr('gwPlugins.emptyValue');
  }
  if (typeof raw === 'boolean') return raw ? 'true' : 'false';
  if (item.enum && item.enum.length > 0) return enumOptionLabel(item, raw);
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

function enumOptionLabel(item: GatewayPluginSettingItem, raw: string | number | boolean): string {
  const key = String(raw);
  const label = item.enumLabels?.[key];
  return label ? loc(label) : key;
}

function emptyLabelText(item: GatewayPluginSettingItem): string {
  return item.emptyLabel ? loc(item.emptyLabel) : tr('gwPlugins.unsetValue');
}

function catalogAgentIds(catalog: GatewayPluginAgentCatalog | null): ReadonlySet<string> {
  const ids = new Set<string>();
  if (!catalog) return ids;
  for (const group of catalog.groups) {
    for (const agent of group.agents) {
      ids.add(agent.id);
    }
  }
  return ids;
}

export function parseAgentCsv(raw: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const id = part.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function toggleAgentInCsv(raw: string, id: string): string {
  const list = parseAgentCsv(raw);
  const idx = list.indexOf(id);
  if (idx >= 0) list.splice(idx, 1);
  else list.push(id);
  return list.join(',');
}

export function removeAgentFromCsv(raw: string, id: string): string {
  return parseAgentCsv(raw)
    .filter((entry) => entry !== id)
    .join(',');
}

export function resolveModelTargetAgent(
  item: GatewayPluginSettingItem,
  model: SettingsDraftModel,
  catalog: GatewayPluginAgentCatalog | null,
): string {
  if (item.agentSetting !== undefined) {
    const refs = typeof item.agentSetting === 'string' ? [item.agentSetting] : item.agentSetting;
    for (const refKey of refs) {
      const refItem = model.findItem(refKey);
      if (!refItem) continue;
      const val = String(model.currentValue(refItem)).trim();
      if (val) return val;
    }
  }
  return catalog?.current?.trim() ?? '';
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
    label: enumOptionLabel(ctx.item, entry),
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

function renderNoneAgentCardHtml(label: string, selected: boolean, icons: IconSet): string {
  return (
    `<section class="launch-group fh-gwp-agent-none-group"><div class="launch-grid">` +
    `<button type="button" class="agent-card${selected ? ' def' : ''}" data-agent="">` +
    `<span class="ac-top"><span class="ac-id">${escapeHtml(label)}</span>${selected ? chosenMarks(tr('workdir.currentTag'), icons) : ''}</span>` +
    `</button></div></section>`
  );
}

function renderAgentControl(ctx: SettingRenderContext): TemplateResult {
  const current = String(ctx.value).trim();
  const catalog = ctx.runtime.agentCatalog;
  const groups = catalog?.groups ?? [];
  if (groups.length === 0) {
    return renderTextInput({
      id: ctx.inputId,
      name: ctx.item.key,
      type: 'text',
      value: String(ctx.value),
      placeholder: ctx.item.emptyLabel ? loc(ctx.item.emptyLabel) : '',
      ariaLabel: loc(ctx.item.title),
      disabled: ctx.disabled,
      invalid: ctx.invalid,
      onInput: (val) => ctx.onInput(val),
    });
  }
  const known = catalogAgentIds(catalog);
  const isMissing = Boolean(current) && !known.has(current);
  const cardsHtml =
    renderNoneAgentCardHtml(emptyLabelText(ctx.item), current === '', ctx.runtime.icons) +
    agentCardsHtml({
      groups,
      current,
      icons: ctx.runtime.icons,
      offline: ctx.runtime.offline,
      tag: tr('workdir.currentTag'),
    });
  return html`<div class="fh-gwp-agent-picker" data-gwp-agent-picker="single">
    ${isMissing
      ? html`<div class="fh-gwp-missing-agent" data-gwp-missing-agent=${current}>
          ${renderTag({ label: tr('gwPlugins.agentMissingTag'), tone: 'warn' })}
          <span class="fh-gwp-missing-agent-text">${tr('gwPlugins.agentMissingHint', { agent: current })}</span>
        </div>`
      : nothing}
    <div
      class="launch-agents"
      @click=${(ev: Event) => {
        if (ctx.disabled) return;
        const target = ev.target instanceof Element ? ev.target : null;
        const btn = target?.closest('button[data-agent]');
        if (!btn) return;
        ctx.onInput(btn.getAttribute('data-agent') ?? '');
      }}
    >
      ${unsafeHTML(cardsHtml)}
    </div>
  </div>`;
}

function renderAgentsControl(ctx: SettingRenderContext): TemplateResult {
  const raw = String(ctx.value);
  const catalog = ctx.runtime.agentCatalog;
  const groups = catalog?.groups ?? [];
  if (groups.length === 0) {
    return renderTextInput({
      id: ctx.inputId,
      name: ctx.item.key,
      type: 'text',
      value: raw,
      placeholder: ctx.item.emptyLabel ? loc(ctx.item.emptyLabel) : '',
      ariaLabel: loc(ctx.item.title),
      disabled: ctx.disabled,
      invalid: ctx.invalid,
      onInput: (val) => ctx.onInput(val),
    });
  }
  const selected = parseAgentCsv(raw);
  const selectedSet = new Set(selected);
  const known = catalogAgentIds(catalog);
  const missing = selected.filter((id) => !known.has(id));
  const cardsHtml = agentCardsHtml({
    groups,
    current: selectedSet,
    icons: ctx.runtime.icons,
    offline: ctx.runtime.offline,
    tag: tr('workdir.currentTag'),
  });
  return html`<div class="fh-gwp-agent-picker fh-gwp-agent-picker--multi" data-gwp-agent-picker="multi">
    ${missing.length > 0
      ? html`<div class="fh-gwp-missing-agents" data-gwp-missing-agents>
          <span class="fh-gwp-missing-agents-title">${tr('gwPlugins.agentsMissingTitle')}</span>
          <div class="fh-gwp-missing-chips">
            ${missing.map(
              (id) => html`<span class="fh-gwp-missing-chip" data-gwp-missing-agent=${id}>
                ${renderTag({ label: tr('gwPlugins.agentMissingTag'), tone: 'warn' })}
                <span class="fh-gwp-missing-chip-id">${id}</span>
                <button
                  type="button"
                  class="fh-gwp-missing-chip-remove"
                  data-gwp-remove-missing=${id}
                  aria-label=${tr('gwPlugins.agentRemoveMissing', { agent: id })}
                  ?disabled=${ctx.disabled}
                  @click=${() => ctx.onInput(removeAgentFromCsv(raw, id))}
                >&times;</button>
              </span>`,
            )}
          </div>
        </div>`
      : nothing}
    <div
      class="launch-agents"
      @click=${(ev: Event) => {
        if (ctx.disabled) return;
        const target = ev.target instanceof Element ? ev.target : null;
        const id = target?.closest('button[data-agent]')?.getAttribute('data-agent');
        if (!id) return;
        ctx.onInput(toggleAgentInCsv(raw, id));
      }}
    >
      ${unsafeHTML(cardsHtml)}
    </div>
  </div>`;
}

function renderModelControl(ctx: SettingRenderContext): TemplateResult {
  const targetAgent = resolveModelTargetAgent(ctx.item, ctx.model, ctx.runtime.agentCatalog);
  const state = targetAgent ? ctx.runtime.modelChoices(targetAgent) : undefined;
  const options = state && state !== 'loading' && state.ok ? state.options : [];
  const placeholder = ctx.item.emptyLabel ? loc(ctx.item.emptyLabel) : tr('gwPlugins.modelPlaceholder');
  let hint = '';
  if (state === 'loading') hint = tr('gwPlugins.modelLoading');
  else if (state && !state.ok) hint = tr('gwPlugins.modelUnavailableHint');
  else if (options.length > 0) hint = tr('gwPlugins.modelManualHint');

  return html`<div class="fh-gwp-model-control" data-gwp-model-agent=${targetAgent}>
    <fh-combobox class="fh-gwp-model-combobox">
      <input
        class=${`fh-input fh-gwp-model-input${ctx.invalid ? ' is-invalid' : ''}`}
        id=${ctx.inputId}
        name=${ctx.item.key}
        type="text"
        .value=${String(ctx.value)}
        placeholder=${placeholder}
        aria-label=${loc(ctx.item.title)}
        aria-invalid=${ctx.invalid ? 'true' : nothing}
        autocomplete="off"
        spellcheck="false"
        ?disabled=${ctx.disabled}
        @focus=${() => {
          if (targetAgent) ctx.runtime.wantModels(targetAgent);
        }}
        @input=${(ev: Event) => ctx.onInput((ev.currentTarget as HTMLInputElement).value)}
        @change=${(ev: Event) => ctx.onInput((ev.currentTarget as HTMLInputElement).value)}
      />
      <datalist>
        ${options.map((o) => html`<option value=${o.value} label=${o.name}></option>`)}
      </datalist>
    </fh-combobox>
    ${hint ? html`<div class="fh-gwp-model-hint">${hint}</div>` : nothing}
  </div>`;
}

/**
 * Type-dispatched setting renderers. Adding a new setting type only requires adding one entry here.
 */
const SETTING_RENDERERS: Readonly<Record<SettingControlKind, SettingControlRenderer>> = {
  secret: renderSecretControl,
  enum: renderEnumControl,
  agent: renderAgentControl,
  model: renderModelControl,
  agents: renderAgentsControl,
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
  private readonly _groupOpen = new Map<string, boolean>();
  private readonly _openItems = new Set<string>();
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

  findItem(key: string): GatewayPluginSettingItem | undefined {
    for (const group of this._baseline.groups) {
      for (const item of group.items) {
        if (item.key === key) return item;
      }
    }
    return undefined;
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

  isGroupOpen(group: GatewayPluginSettingGroup): boolean {
    const key = defaultLocalizedText(group.name);
    const override = this._groupOpen.get(key);
    return override !== undefined ? override : !group.collapsed;
  }

  toggleGroup(groupKey: string): void {
    const group = this._baseline.groups.find((g) => defaultLocalizedText(g.name) === groupKey);
    if (!group) return;
    this._groupOpen.set(groupKey, !this.isGroupOpen(group));
  }

  isItemOpen(settingKey: string): boolean {
    return this._openItems.has(settingKey);
  }

  toggleItem(settingKey: string): void {
    if (this._openItems.has(settingKey)) this._openItems.delete(settingKey);
    else this._openItems.add(settingKey);
  }

  expandForKeys(keys: Iterable<string>): void {
    const keySet = new Set(keys);
    if (keySet.size === 0) return;
    for (const key of keySet) {
      this._openItems.add(key);
    }
    for (const group of this._baseline.groups) {
      if (group.items.some((item) => keySet.has(item.key))) {
        this._groupOpen.set(defaultLocalizedText(group.name), true);
      }
    }
  }

  expandDirtyGroups(): void {
    this.expandForKeys([...this._drafts.keys(), ...this._listDrafts.keys(), ...this._unsetKeys]);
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
    const affectedKeys: string[] = [];
    for (const err of errors) {
      const parsed = parseListErrorPath(err.key);
      if (parsed) {
        const item = items.get(parsed.settingKey);
        if (item?.type === 'list') {
          const row = this.currentListRows(item)[parsed.index];
          if (row) {
            this._setRowError(parsed.settingKey, row.rowId, parsed.field ?? '_row', err.error);
            affectedKeys.push(parsed.settingKey);
            continue;
          }
        }
      }
      this._fieldErrors.set(err.key, err.error);
      affectedKeys.push(err.key);
    }
    this.expandForKeys(affectedKeys);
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
    this._openItems.add(item.key);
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
    const errorKeys: string[] = [];

    for (const [key, raw] of this._drafts) {
      const item = items.get(key);
      if (!item) continue;
      const parsed = convertDraftForSave(item, raw);
      if (!parsed.ok) {
        this._fieldErrors.set(key, parsed.error);
        errorKeys.push(key);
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
        errorKeys.push(key);
        hasErrors = true;
        continue;
      }
      set[key] = parsed.value;
    }

    if (hasErrors) {
      this.expandForKeys(errorKeys);
      return { ok: false };
    }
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

function isInlineKind(kind: SettingControlKind): boolean {
  return kind === 'boolean' || kind === 'enum' || kind === 'number' || kind === 'integer';
}

function sharedEmptyLabel(group: GatewayPluginSettingGroup, model: SettingsDraftModel): string | null {
  const items = group.items;
  if (items.length === 0) return null;
  let shared: string | null = null;
  for (const item of items) {
    if (item.type === 'list' || item.type === 'boolean' || item.secret) return null;
    if (!item.emptyLabel) return null;
    if (String(model.currentValue(item)).trim() !== '') return null;
    const label = loc(item.emptyLabel);
    if (!label) return null;
    if (shared === null) shared = label;
    else if (shared !== label) return null;
  }
  return shared;
}

function formatGroupStatus(group: GatewayPluginSettingGroup, model: SettingsDraftModel): string {
  const items = group.items;
  if (items.length > 0 && items.every((item) => item.type !== 'list' && resolveControlKind(item) === 'boolean')) {
    const onCount = items.filter((item) => Boolean(model.currentValue(item))).length;
    return tr('gwPlugins.groupBooleansOn', { count: onCount });
  }
  const emptyText = sharedEmptyLabel(group, model);
  if (emptyText) return emptyText;
  const modifiedCount = items.filter((item) => model.canRestoreDefault(item)).length;
  if (modifiedCount === 0) return tr('gwPlugins.groupAllDefault');
  return tr('gwPlugins.groupModifiedCount', { count: modifiedCount });
}

function renderRowMeta(
  item: GatewayPluginSettingItem,
  canReset: boolean,
  saving: boolean,
  onRestoreDefault: () => void,
): TemplateResult | typeof nothing {
  if (!canReset) return nothing;
  let defaultHint: string | null = null;
  if (!item.secret && item.default !== undefined) {
    let display: string;
    if (item.enum && item.enum.length > 0) display = enumOptionLabel(item, item.default);
    else if (item.default === '' && item.emptyLabel) display = loc(item.emptyLabel);
    else display = String(item.default);
    defaultHint = tr('gwPlugins.defaultValueHint', { value: display });
  }
  return html`<div class="fh-gwp-row-meta">
    ${defaultHint ? html`<span class="fh-gwp-default-hint">${defaultHint}</span>` : nothing}
    <button
      type="button"
      class="fh-btn fh-btn--ghost fh-gwp-reset-btn"
      data-gwp-reset=${item.key}
      ?disabled=${saving}
      @click=${onRestoreDefault}
    >${tr('gwPlugins.restoreDefault')}</button>
  </div>`;
}

function renderRowMessages(
  item: GatewayPluginSettingItem,
  error: string | null,
  warning: string | null,
): TemplateResult | typeof nothing {
  if (error) {
    const range = formatRangeHint(item);
    const text = range ? `${error} (${range})` : error;
    return html`<div class="fh-field-msg fh-field-msg--err fh-gwp-row-msg" role="alert">${text}</div>`;
  }
  if (warning) {
    return html`<div class="fh-field-msg fh-field-msg--warn fh-gwp-row-msg">${warning}</div>`;
  }
  return nothing;
}

function renderDrawerSummary(
  item: GatewayPluginSettingItem,
  kind: SettingControlKind,
  value: SettingDraftValue,
  runtime: SettingsFormRuntime,
): TemplateResult {
  if (kind === 'secret') {
    const envName = String(value).trim();
    return html`<span class="fh-gwp-row-summary fh-gwp-row-summary--secret">
      ${renderSecretStatusTag(item)}
      ${envName ? html`<code class="fh-gwp-env-preview">${envName}</code>` : nothing}
    </span>`;
  }
  const catalog = runtime.agentCatalog;
  const hasCatalog = Boolean(catalog && catalog.groups.length > 0);
  if (kind === 'agent') {
    const id = String(value).trim();
    if (!id) return html`<span class="fh-gwp-row-summary is-empty">${emptyLabelText(item)}</span>`;
    if (hasCatalog && !catalogAgentIds(catalog).has(id)) {
      return html`<span class="fh-gwp-row-summary fh-gwp-row-summary--warn">
        ${renderTag({ label: tr('gwPlugins.agentMissingTag'), tone: 'warn' })}
        <span class="fh-gwp-row-summary-text">${id}</span>
      </span>`;
    }
    return html`<span class="fh-gwp-row-summary">${id}</span>`;
  }
  if (kind === 'agents') {
    const ids = parseAgentCsv(String(value));
    if (ids.length === 0) return html`<span class="fh-gwp-row-summary is-empty">${emptyLabelText(item)}</span>`;
    const known = hasCatalog ? catalogAgentIds(catalog) : null;
    const hasMissing = Boolean(known && ids.some((id) => !known.has(id)));
    if (hasMissing) {
      return html`<span class="fh-gwp-row-summary fh-gwp-row-summary--warn">
        ${renderTag({ label: tr('gwPlugins.agentMissingTag'), tone: 'warn' })}
        <span class="fh-gwp-row-summary-text">${ids.join(', ')}</span>
      </span>`;
    }
    return html`<span class="fh-gwp-row-summary">${ids.join(', ')}</span>`;
  }
  const text = String(value);
  return html`<span class="fh-gwp-row-summary${text ? '' : ' is-empty'}">
    ${text || emptyLabelText(item)}
  </span>`;
}

function renderSettingRow(
  pluginId: string,
  item: GatewayPluginSettingItem,
  model: SettingsDraftModel,
  saving: boolean,
  cb: SettingsFormCallbacks,
  runtime: SettingsFormRuntime,
): TemplateResult {
  if (item.type === 'list') {
    return renderListSetting({
      pluginId,
      item,
      rows: model.currentListRows(item),
      hosts: model.baseline().hosts ?? [],
      expanded: model.isItemOpen(item.key) || Boolean(model.fieldError(item.key)),
      onToggleExpand: () => cb.onToggleItem(item.key),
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
  const value = model.currentValue(item);
  const canReset = model.canRestoreDefault(item);
  const error = model.fieldError(item.key);
  const warning =
    !error && item.invalidStored && item.invalidReason
      ? tr('gwPlugins.invalidStored', { reason: item.invalidReason })
      : null;
  const control = renderer({
    item,
    model,
    runtime,
    inputId,
    value,
    disabled: saving,
    invalid: Boolean(error),
    onInput: (val) => cb.onInput(item, val),
  });

  if (isInlineKind(kind)) {
    return html`<div class="fh-gwp-setting-item fh-gwp-setting-item--inline" data-setting-key=${item.key}>
      <div class="fh-gwp-row">
        <div class="fh-gwp-row-info">
          <label class="fh-gwp-row-title" for=${inputId}>${loc(item.title)}</label>
          ${item.description ? html`<span class="fh-gwp-row-desc">${loc(item.description)}</span>` : nothing}
        </div>
        <div class="fh-gwp-row-control fh-gwp-row-control--${kind}">${control}</div>
      </div>
      ${renderRowMeta(item, canReset, saving, () => cb.onRestoreDefault(item))}
      ${renderRowMessages(item, error, warning)}
    </div>`;
  }

  const expanded = model.isItemOpen(item.key) || Boolean(error);
  return html`<div
    class="fh-gwp-setting-item fh-gwp-setting-item--drawer"
    data-setting-key=${item.key}
    data-row-expanded=${expanded ? 'true' : 'false'}
  >
    <button
      type="button"
      class="fh-gwp-row-trigger"
      data-gwp-row-toggle=${item.key}
      aria-expanded=${expanded ? 'true' : 'false'}
      @click=${() => cb.onToggleItem(item.key)}
    >
      <span class="fh-gwp-row-info">
        <span class="fh-gwp-row-title">${loc(item.title)}</span>
        ${item.description ? html`<span class="fh-gwp-row-desc">${loc(item.description)}</span>` : nothing}
      </span>
      <span class="fh-gwp-row-value">
        ${renderDrawerSummary(item, kind, value, runtime)}
        <span class="fh-gwp-chevron" aria-hidden="true">
          ${unsafeHTML(icon(expanded ? 'chevronDown' : 'chevronRight'))}
        </span>
      </span>
    </button>
    ${renderRowMessages(item, error, warning)}
    <div class="fh-gwp-row-drawer" ?hidden=${!expanded}>
      <div class="fh-gwp-drawer-control">${control}</div>
      ${renderRowMeta(item, canReset, saving, () => cb.onRestoreDefault(item))}
    </div>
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

export function renderSaveBar(
  model: SettingsDraftModel | null,
  saving: boolean,
  onDiscard: () => void,
  onSave: () => void,
): TemplateResult | typeof nothing {
  if (!model || !model.isDirty()) return nothing;
  return html`<div class="fh-gwp-save-footer" data-gwp-save-bar>
    <div class="fh-gwp-save-footer-inner">
      <span class="fh-gwp-dirty-note">${tr('gwPlugins.unsavedNote')}</span>
      <div class="fh-gwp-save-bar">
        <button
          type="button"
          class="fh-btn fh-btn--secondary"
          data-gwp-discard
          ?disabled=${saving}
          @click=${onDiscard}
        >${tr('gwPlugins.discard')}</button>
        <button
          type="button"
          class="fh-btn fh-btn--primary"
          data-gwp-save
          ?disabled=${saving}
          @click=${onSave}
        >${saving ? tr('gwPlugins.saving') : tr('gwPlugins.save')}</button>
      </div>
    </div>
  </div>`;
}

export function renderSettingsSection(
  pluginId: string,
  model: SettingsDraftModel | null,
  saving: boolean,
  cb: SettingsFormCallbacks,
  runtime: SettingsFormRuntime = DEFAULT_RUNTIME,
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
      ${model.baseline().groups.map((group) => {
        const groupKey = defaultLocalizedText(group.name);
        const open = model.isGroupOpen(group);
        return html`<section
          class="fh-gwp-group"
          data-setting-group=${groupKey}
          data-group-collapsed=${open ? 'false' : 'true'}
        >
          <button
            type="button"
            class="fh-gwp-group-toggle"
            data-gwp-group-toggle=${groupKey}
            aria-expanded=${open ? 'true' : 'false'}
            @click=${() => cb.onToggleGroup(groupKey)}
          >
            <span class="fh-gwp-group-head-left">
              <span class="fh-gwp-chevron" aria-hidden="true">
                ${unsafeHTML(icon(open ? 'chevronDown' : 'chevronRight'))}
              </span>
              <h4 class="fh-gwp-group-title">${formatGroupTitle(group.name)}</h4>
            </span>
            ${!open
              ? html`<span class="fh-gwp-group-status" data-gwp-group-status>${formatGroupStatus(group, model)}</span>`
              : nothing}
          </button>
          <div class="fh-gwp-group-items" ?hidden=${!open}>
            ${group.items.map((item) => renderSettingRow(pluginId, item, model, saving, cb, runtime))}
          </div>
        </section>`;
      })}
    </form>
  </section>`;
}
