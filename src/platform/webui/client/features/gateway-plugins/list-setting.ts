import { unsafeHTML } from 'lit-html/directives/unsafe-html.js';
import { resolveLocalizedText, type LocalizedText } from '../../../../../core/localized-text.js';
import type {
  GatewayPluginListFieldView,
  GatewayPluginListItemIssue,
  GatewayPluginListRowView,
  GatewayPluginListSecretCell,
  GatewayPluginSettingItem,
} from '../../../../workbench.js';
import { icon } from '../../../icons.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import {
  renderFieldRow,
  renderSelect,
  renderSwitch,
  renderTag,
  renderTextInput,
  type SelectOption,
} from '../../components/index.js';
import { getLocale, t as tr } from '../../i18n/index.js';

function loc(text: LocalizedText): string {
  return resolveLocalizedText(text, getLocale());
}

export type ScalarDraftValue = string | boolean;

export interface ListDraftRow {
  readonly rowId: string;
  readonly values: Readonly<Record<string, ScalarDraftValue>>;
  readonly secrets: Readonly<Record<string, GatewayPluginListSecretCell>>;
  readonly issues: readonly GatewayPluginListItemIssue[];
}

export interface ParsedListErrorPath {
  readonly settingKey: string;
  readonly index: number;
  readonly field?: string;
}

export interface ListRowRenderCallbacks {
  readonly onAdd: () => void;
  readonly onRemove: (rowId: string) => void;
  readonly onToggle: (rowId: string) => void;
  readonly onFieldInput: (rowId: string, field: GatewayPluginListFieldView, value: ScalarDraftValue) => void;
  readonly onRestoreDefault: () => void;
}

export interface ListSettingRenderOptions {
  readonly pluginId: string;
  readonly item: GatewayPluginSettingItem;
  readonly rows: readonly ListDraftRow[];
  readonly hosts: readonly string[];
  readonly expanded: boolean;
  readonly onToggleExpand: () => void;
  readonly expandedRows: ReadonlySet<string>;
  readonly rowErrors: (rowId: string) => ReadonlyMap<string, string> | undefined;
  readonly topError: string | null;
  readonly canRestoreDefault: boolean;
  readonly disabled: boolean;
  readonly callbacks: ListRowRenderCallbacks;
}

const LIST_ERROR_PATH_RE = /^([a-z][a-z0-9._-]{0,63})\[(\d+)\](?:\.([a-z][a-z0-9._-]{0,63}))?$/;

let rowSeq = 0;

export function nextListRowId(): string {
  rowSeq += 1;
  return `row-${rowSeq}`;
}

export function parseListErrorPath(key: string): ParsedListErrorPath | null {
  const m = LIST_ERROR_PATH_RE.exec(key);
  if (!m) return null;
  const index = Number(m[2]);
  if (!Number.isSafeInteger(index) || index < 0) return null;
  return {
    settingKey: m[1]!,
    index,
    ...(m[3] ? { field: m[3] } : {}),
  };
}

function defaultFieldDraftValue(field: GatewayPluginListFieldView): ScalarDraftValue {
  if (field.secret) return '';
  if (field.type === 'boolean') return Boolean(field.default ?? false);
  if (field.default !== undefined) return String(field.default);
  return '';
}

function rowFieldDraftValue(
  field: GatewayPluginListFieldView,
  row: GatewayPluginListRowView,
): ScalarDraftValue {
  if (field.secret) {
    return row.secrets[field.key]?.envVar ?? '';
  }
  const raw = row.values[field.key];
  if (field.type === 'boolean') {
    return raw !== undefined ? Boolean(raw) : Boolean(field.default ?? false);
  }
  if (raw !== undefined) return String(raw);
  return field.default !== undefined ? String(field.default) : '';
}

export function baselineListRows(item: GatewayPluginSettingItem): ListDraftRow[] {
  const fields = item.fields ?? [];
  const storedRows = item.items ?? [];
  return storedRows.map((row) => {
    const values: Record<string, ScalarDraftValue> = {};
    for (const field of fields) {
      values[field.key] = rowFieldDraftValue(field, row);
    }
    return {
      rowId: nextListRowId(),
      values,
      secrets: { ...row.secrets },
      issues: row.issues ? [...row.issues] : [],
    };
  });
}

export function createEmptyListRow(item: GatewayPluginSettingItem): ListDraftRow {
  const fields = item.fields ?? [];
  const values: Record<string, ScalarDraftValue> = {};
  const secrets: Record<string, GatewayPluginListSecretCell> = {};
  for (const field of fields) {
    values[field.key] = defaultFieldDraftValue(field);
    if (field.secret) secrets[field.key] = { secretState: 'unset' };
  }
  return {
    rowId: nextListRowId(),
    values,
    secrets,
    issues: [],
  };
}

export function listRowsEqual(
  a: readonly ListDraftRow[],
  b: readonly ListDraftRow[],
  fields: readonly GatewayPluginListFieldView[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const ra = a[i]!;
    const rb = b[i]!;
    for (const field of fields) {
      if (ra.values[field.key] !== rb.values[field.key]) return false;
    }
  }
  return true;
}

export function formatListSummary(
  item: GatewayPluginSettingItem,
  rows: readonly ListDraftRow[] | undefined,
): string {
  if (!rows || rows.length === 0) return tr('gwPlugins.emptyValue');
  const keyField = item.keyField;
  const names = keyField
    ? rows
        .map((r) => String(r.values[keyField] ?? '').trim())
        .filter((s) => s.length > 0)
        .slice(0, 3)
    : [];
  if (names.length === 0) return tr('gwPlugins.listSummaryCount', { count: rows.length });
  const suffix = rows.length > names.length ? ', …' : '';
  return tr('gwPlugins.listSummaryNamed', { count: rows.length, names: `${names.join(', ')}${suffix}` });
}

type ConvertedField = { ok: true; value?: unknown; omit?: boolean } | { ok: false; error: string };

function convertEnumField(field: GatewayPluginListFieldView, str: string, isRequired: boolean): ConvertedField {
  if (!str) return isRequired ? { ok: true, value: '' } : { ok: true, omit: true };
  if (field.type === 'number' || field.type === 'integer') {
    const matched = field.enum?.find((e) => String(e) === str);
    return { ok: true, value: matched !== undefined ? matched : Number(str) };
  }
  return { ok: true, value: str };
}

function convertNumericField(field: GatewayPluginListFieldView, trimmed: string, isRequired: boolean): ConvertedField {
  if (!trimmed) {
    return isRequired ? { ok: false, error: tr('gwPlugins.numberEmptyError') } : { ok: true, omit: true };
  }
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return { ok: false, error: tr('gwPlugins.numberEmptyError') };
  if (field.type === 'integer' && !Number.isInteger(n)) {
    return { ok: false, error: tr('gwPlugins.integerError') };
  }
  return { ok: true, value: n };
}

function convertFieldForSave(
  field: GatewayPluginListFieldView,
  isKeyField: boolean,
  raw: ScalarDraftValue | undefined,
): ConvertedField {
  const isRequired = isKeyField || field.required === true;
  if (field.secret) {
    const envName = String(raw ?? '').trim();
    return envName ? { ok: true, value: { $env: envName } } : { ok: true, omit: true };
  }
  if (field.type === 'boolean') return { ok: true, value: Boolean(raw) };
  const strVal = String(raw ?? '');
  if (field.type === 'host') {
    return strVal ? { ok: true, value: strVal } : isRequired ? { ok: true, value: '' } : { ok: true, omit: true };
  }
  if (field.enum && field.enum.length > 0) return convertEnumField(field, strVal, isRequired);
  if (field.type === 'number' || field.type === 'integer') {
    return convertNumericField(field, strVal.trim(), isRequired);
  }
  return !strVal && !isRequired ? { ok: true, omit: true } : { ok: true, value: strVal };
}

export function convertListDraftForSave(
  item: GatewayPluginSettingItem,
  rows: readonly ListDraftRow[],
):
  | { ok: true; value: Record<string, unknown>[] }
  | { ok: false; rowErrors: Array<{ rowId: string; field: string; error: string }> } {
  const fields = item.fields ?? [];
  const out: Record<string, unknown>[] = [];
  const rowErrors: Array<{ rowId: string; field: string; error: string }> = [];

  for (const row of rows) {
    const obj: Record<string, unknown> = {};
    for (const field of fields) {
      const parsed = convertFieldForSave(field, field.key === item.keyField, row.values[field.key]);
      if (!parsed.ok) {
        rowErrors.push({ rowId: row.rowId, field: field.key, error: parsed.error });
        continue;
      }
      if (!parsed.omit) {
        obj[field.key] = parsed.value;
      }
    }
    out.push(obj);
  }

  if (rowErrors.length > 0) return { ok: false, rowErrors };
  return { ok: true, value: out };
}

function buildListFieldHint(field: GatewayPluginListFieldView, isKeyField: boolean): string | undefined {
  const parts: string[] = [];
  if (isKeyField || field.required) parts.push(tr('gwPlugins.fieldRequired'));
  if (field.description) parts.push(loc(field.description));
  if (field.type === 'integer') parts.push(tr('gwPlugins.integerHint'));
  if (field.min !== undefined && field.max !== undefined) {
    parts.push(tr('gwPlugins.rangeBoth', { min: field.min, max: field.max }));
  } else if (field.min !== undefined) {
    parts.push(tr('gwPlugins.rangeMin', { min: field.min }));
  } else if (field.max !== undefined) {
    parts.push(tr('gwPlugins.rangeMax', { max: field.max }));
  }
  if (!field.secret && field.default !== undefined) {
    parts.push(tr('gwPlugins.defaultValueHint', { value: String(field.default) }));
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

function renderSecretCellStatus(cell: GatewayPluginListSecretCell | undefined): TemplateResult {
  const state = cell?.secretState ?? 'unset';
  if (state === 'set') return renderTag({ label: tr('gwPlugins.secretSet'), tone: 'ok' });
  if (state === 'missing_env') return renderTag({ label: tr('gwPlugins.secretMissingEnv'), tone: 'warn' });
  return renderTag({ label: tr('gwPlugins.secretUnset'), tone: 'neutral' });
}

function renderHostControl(
  inputId: string,
  field: GatewayPluginListFieldView,
  value: string,
  hosts: readonly string[],
  disabled: boolean,
  invalid: boolean,
  onChange: (val: string) => void,
): TemplateResult {
  const options: SelectOption[] = [
    { value: '', label: tr('gwPlugins.hostLocal') },
    ...hosts.map((h) => ({ value: h, label: h })),
  ];
  if (value && !hosts.includes(value)) {
    options.push({
      value,
      label: tr('gwPlugins.hostMissingOption', { host: value }),
    });
  }
  return renderSelect({
    id: inputId,
    name: field.key,
    value,
    options,
    ariaLabel: loc(field.title),
    disabled,
    invalid,
    onChange,
  });
}

function renderListFieldControl(
  inputId: string,
  field: GatewayPluginListFieldView,
  value: ScalarDraftValue,
  secretCell: GatewayPluginListSecretCell | undefined,
  hosts: readonly string[],
  disabled: boolean,
  invalid: boolean,
  onInput: (val: ScalarDraftValue) => void,
): TemplateResult {
  if (field.secret) {
    return html`<div class="fh-gwp-secret-control">
      <div class="fh-gwp-secret-status">${renderSecretCellStatus(secretCell)}</div>
      ${renderTextInput({
        id: inputId,
        name: field.key,
        type: 'text',
        value: String(value),
        placeholder: tr('gwPlugins.secretEnvPlaceholder'),
        ariaLabel: `${loc(field.title)} (${tr('gwPlugins.secretEnvLabel')})`,
        disabled,
        invalid,
        autocomplete: 'off',
        className: 'fh-gwp-secret-env-input',
        onInput: (val) => onInput(val),
      })}
      <div class="fh-gwp-secret-note">${tr('gwPlugins.secretEnvHint')}</div>
    </div>`;
  }
  if (field.type === 'host') {
    return renderHostControl(inputId, field, String(value), hosts, disabled, invalid, (val) => onInput(val));
  }
  if (field.enum && field.enum.length > 0) {
    const options: SelectOption[] = field.enum.map((entry) => ({
      value: String(entry),
      label: String(entry),
    }));
    return renderSelect({
      id: inputId,
      name: field.key,
      value: String(value),
      options,
      ariaLabel: loc(field.title),
      disabled,
      invalid,
      onChange: (val) => onInput(val),
    });
  }
  if (field.type === 'boolean') {
    return renderSwitch({
      id: inputId,
      checked: Boolean(value),
      ariaLabel: loc(field.title),
      disabled,
      onChange: (checked) => onInput(checked),
    });
  }
  if (field.type === 'integer' || field.type === 'number') {
    const cls = `fh-input fh-gwp-number-input${invalid ? ' is-invalid' : ''}`;
    return html`<input
      class=${cls}
      id=${inputId}
      name=${field.key}
      type="number"
      step=${field.type === 'integer' ? '1' : 'any'}
      min=${field.min ?? nothing}
      max=${field.max ?? nothing}
      .value=${String(value)}
      aria-label=${loc(field.title)}
      aria-invalid=${invalid ? 'true' : nothing}
      autocomplete="off"
      ?disabled=${disabled}
      @input=${(ev: Event) => onInput((ev.currentTarget as HTMLInputElement).value)}
      @change=${(ev: Event) => onInput((ev.currentTarget as HTMLInputElement).value)}
    />`;
  }
  return renderTextInput({
    id: inputId,
    name: field.key,
    type: 'text',
    value: String(value),
    ariaLabel: loc(field.title),
    disabled,
    invalid,
    onInput: (val) => onInput(val),
  });
}

function fieldWarningText(
  field: GatewayPluginListFieldView,
  value: ScalarDraftValue,
  hosts: readonly string[],
  issues: readonly GatewayPluginListItemIssue[],
): string | null {
  if (field.type === 'host') {
    const hostVal = String(value);
    if (hostVal && !hosts.includes(hostVal)) {
      return tr('gwPlugins.hostMissingWarning', { host: hostVal });
    }
  }
  const matched = issues.find((i) => i.field === field.key && i.kind !== 'missing_host' && i.kind !== 'missing_env');
  return matched ? tr('gwPlugins.invalidStored', { reason: matched.message }) : null;
}

function renderRowSummaryTags(
  item: GatewayPluginSettingItem,
  row: ListDraftRow,
  hosts: readonly string[],
  hasErrors: boolean,
): TemplateResult[] {
  const tags: TemplateResult[] = [];
  const fields = item.fields ?? [];
  for (const field of fields) {
    if (field.type === 'host') {
      const hostVal = String(row.values[field.key] ?? '');
      if (!hostVal) {
        tags.push(renderTag({ label: tr('gwPlugins.hostLocal'), tone: 'neutral' }));
      } else if (!hosts.includes(hostVal)) {
        tags.push(renderTag({ label: tr('gwPlugins.listHostMissingTag', { host: hostVal }), tone: 'warn' }));
      } else {
        tags.push(renderTag({ label: hostVal, tone: 'accent' }));
      }
    }
    if (field.secret && row.secrets[field.key]?.secretState === 'missing_env') {
      tags.push(renderTag({ label: tr('gwPlugins.listSecretMissingTag', { field: loc(field.title) }), tone: 'warn' }));
    }
  }
  if (hasErrors) {
    tags.push(renderTag({ label: tr('gwPlugins.listRowErrorTag'), tone: 'err' }));
  }
  return tags;
}

function renderListRow(
  opts: ListSettingRenderOptions,
  row: ListDraftRow,
  index: number,
): TemplateResult {
  const { pluginId, item, hosts, disabled, callbacks } = opts;
  const fields = item.fields ?? [];
  const itemTitle = loc(item.itemTitle ?? item.title);
  const keyField = item.keyField;
  const rawName = keyField ? String(row.values[keyField] ?? '').trim() : '';
  const displayName = rawName || tr('gwPlugins.listUnnamed', { item: itemTitle });
  const expanded = opts.expandedRows.has(row.rowId);
  const errors = opts.rowErrors(row.rowId);
  const hasErrors = Boolean(errors && errors.size > 0);
  const unknownFields = row.issues
    .filter((i) => i.kind === 'unknown_field' && i.field)
    .map((i) => i.field!);

  return html`<div
    class="fh-gwp-list-row${expanded ? ' is-expanded' : ''}${hasErrors ? ' has-error' : ''}"
    data-list-row-id=${row.rowId}
    data-list-row-index=${index}
  >
    <div class="fh-gwp-list-row-head">
      <div class="fh-gwp-list-row-summary">
        <span class="fh-gwp-list-row-title">${displayName}</span>
        <span class="fh-gwp-list-row-tags">${renderRowSummaryTags(item, row, hosts, hasErrors)}</span>
      </div>
      <div class="fh-gwp-list-row-actions">
        <button
          type="button"
          class="fh-btn fh-btn--ghost fh-gwp-list-toggle-btn"
          data-list-toggle=${row.rowId}
          aria-expanded=${expanded ? 'true' : 'false'}
          ?disabled=${disabled}
          @click=${() => callbacks.onToggle(row.rowId)}
        >${expanded ? tr('gwPlugins.listDone') : tr('gwPlugins.listEdit')}</button>
        <button
          type="button"
          class="fh-btn fh-btn--ghost fh-gwp-list-del-btn"
          data-list-remove=${row.rowId}
          aria-label="${tr('gwPlugins.listDelete')} ${displayName}"
          ?disabled=${disabled}
          @click=${() => callbacks.onRemove(row.rowId)}
        >${tr('gwPlugins.listDelete')}</button>
      </div>
    </div>
    ${expanded
      ? html`<div class="fh-gwp-list-row-body">
          ${unknownFields.length > 0
            ? html`<div class="fh-gwp-list-unknown-note" data-list-unknown-fields>
                ${tr('gwPlugins.listUnknownFields', { fields: unknownFields.join(', ') })}
              </div>`
            : nothing}
          ${fields.map((field) => {
            const inputId = `gwp-${pluginId}-${item.key}-${row.rowId}-${field.key}`.replace(/[^a-zA-Z0-9_-]/g, '_');
            const val = row.values[field.key] ?? defaultFieldDraftValue(field);
            const err = errors?.get(field.key) ?? null;
            const warn = err ? null : fieldWarningText(field, val, hosts, row.issues);
            const isKey = field.key === keyField;
            return html`<div class="fh-gwp-list-field" data-list-field=${field.key}>
              ${renderFieldRow({
                id: inputId,
                label: isKey || field.required ? `${loc(field.title)} *` : loc(field.title),
                hint: buildListFieldHint(field, isKey),
                error: err,
                warning: warn,
                control: renderListFieldControl(
                  inputId,
                  field,
                  val,
                  row.secrets[field.key],
                  hosts,
                  disabled,
                  Boolean(err),
                  (nextVal) => callbacks.onFieldInput(row.rowId, field, nextVal),
                ),
              })}
            </div>`;
          })}
        </div>`
      : nothing}
  </div>`;
}

export function renderListSetting(opts: ListSettingRenderOptions): TemplateResult {
  const { item, rows, disabled, callbacks } = opts;
  const itemTitle = loc(item.itemTitle ?? item.title);
  const maxItems = item.maxItems ?? 50;
  const atLimit = rows.length >= maxItems;
  const warning =
    !opts.topError && item.invalidStored && item.invalidReason
      ? tr('gwPlugins.invalidStored', { reason: item.invalidReason })
      : null;

  return html`<div
    class="fh-gwp-setting-item fh-gwp-list-setting"
    data-setting-key=${item.key}
    data-row-expanded=${opts.expanded ? 'true' : 'false'}
  >
    <button
      type="button"
      class="fh-gwp-row-trigger"
      data-gwp-row-toggle=${item.key}
      aria-expanded=${opts.expanded ? 'true' : 'false'}
      @click=${opts.onToggleExpand}
    >
      <span class="fh-gwp-row-info">
        <span class="fh-gwp-row-title">${loc(item.title)}</span>
        ${item.description ? html`<span class="fh-gwp-row-desc">${loc(item.description)}</span>` : nothing}
      </span>
      <span class="fh-gwp-row-value">
        <span class="fh-gwp-row-summary">${formatListSummary(item, rows)}</span>
        <span class="fh-gwp-chevron" aria-hidden="true">
          ${unsafeHTML(icon(opts.expanded ? 'chevronDown' : 'chevronRight'))}
        </span>
      </span>
    </button>
    ${opts.topError ? html`<div class="fh-field-msg fh-field-msg--err fh-gwp-row-msg" role="alert">${opts.topError}</div>` : nothing}
    ${warning ? html`<div class="fh-field-msg fh-field-msg--warn fh-gwp-row-msg">${warning}</div>` : nothing}
    <div class="fh-gwp-row-drawer" ?hidden=${!opts.expanded}>
      <div class="fh-gwp-list-toolbar">
        <span class="fh-gwp-list-count">${tr('gwPlugins.listCount', { count: rows.length, max: maxItems })}</span>
        <button
          type="button"
          class="fh-btn fh-btn--secondary fh-gwp-list-add-btn"
          data-list-add=${item.key}
          ?disabled=${disabled || atLimit}
          title=${atLimit ? tr('gwPlugins.listLimitReached', { max: maxItems }) : nothing}
          @click=${callbacks.onAdd}
        >${tr('gwPlugins.listAdd', { item: itemTitle })}</button>
        ${opts.canRestoreDefault
          ? html`<button
              type="button"
              class="fh-btn fh-btn--ghost fh-gwp-reset-btn"
              data-gwp-reset=${item.key}
              ?disabled=${disabled}
              @click=${callbacks.onRestoreDefault}
            >${tr('gwPlugins.restoreDefault')}</button>`
          : nothing}
      </div>
      ${rows.length === 0
        ? html`<div class="fh-gwp-list-empty">${tr('gwPlugins.listEmpty', { item: itemTitle })}</div>`
        : html`<div class="fh-gwp-list-rows">
            ${rows.map((row, idx) => renderListRow(opts, row, idx))}
          </div>`}
    </div>
  </div>`;
}
