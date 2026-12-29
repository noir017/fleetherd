import type { ElicitField, FormValues } from '../../../../../../types.js';
import { t as tr } from '../../../i18n/index.js';
import { text } from '../../../services/api.js';
import type { AskCard, TranscriptMessage } from './types.js';

/** What a field's control holds: typed text, a tick, or the index of an option (`''` for none). */
export type Raw = string | boolean;

/** Up to this many options are rows to tap, as on the settings page; more are a list to open. */
const ROWS_MAX = 5;

function named(f: ElicitField): string {
  // A box nobody ticked says no: it is never missing, so it is never marked.
  const star = f.required && f.kind !== 'boolean' ? '<span class="ask-req" aria-hidden="true">*</span>' : '';
  return `${text(f.label)}${star}`;
}

const described = (d: string | undefined): string => (d ? `<span class="ask-d">${text(d)}</span>` : '');

function inputHtml(f: Extract<ElicitField, { kind: 'text' | 'number' }>): string {
  // The phone keypads for numbers have no minus sign.
  const mode = f.kind === 'number' && (f.min ?? -1) >= 0 ? ` inputmode="${f.integer ? 'numeric' : 'decimal'}"` : '';
  return (
    `<input type="text" class="fh-input ask-in"${mode} value="${text(f.default)}" enterkeyhint="send"` +
    ` autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"${f.required ? ' aria-required="true"' : ''}>`
  );
}

function choiceHtml(f: Extract<ElicitField, { kind: 'choice' }>, group: string): string {
  const on = f.default === undefined ? -1 : f.options.findIndex((o) => o.value === f.default);
  if (f.options.length > ROWS_MAX) {
    const none = !f.required || on < 0;
    const options = f.options.map((o, i) => `<option value="${i}" title="${text(o.description)}"${i === on ? ' selected' : ''}>${text(o.label)}</option>`);
    if (none) {
      const words = tr(f.required ? 'msg.askFormChoose' : 'msg.askFormNone');
      options.unshift(`<option value=""${on < 0 ? ' selected' : ''}${f.required ? ' disabled' : ''}>${text(words)}</option>`);
    }
    return `<fh-dropdown class="fh-select ask-in" aria-label="${text(f.label)}">${options.join('')}</fh-dropdown><span class="ask-d ask-od"></span>`;
  }
  const row = (value: string, checked: boolean, label: string, description?: string): string =>
    `<label class="ask-o"><input type="radio" class="ask-in" name="${group}" value="${value}"${checked ? ' checked' : ''}>` +
    `<span class="ask-ot"><span class="ask-l">${text(label)}</span>${described(description)}</span></label>`;
  const rows = f.options.map((o, i) => row(String(i), i === on, o.label, o.description));
  if (!f.required) rows.push(row('', on < 0, tr('msg.askFormNone')));
  return `<div class="ask-os" role="radiogroup" aria-label="${text(f.label)}">${rows.join('')}</div>`;
}

function fieldHtml(f: ElicitField, i: number): string {
  const error = '<span class="ask-fe" role="alert" hidden></span>';
  if (f.kind === 'boolean') {
    return (
      `<div class="ask-fd"><label class="ask-ck"><input type="checkbox" class="ask-in"${f.default ? ' checked' : ''}>` +
      `<span class="ask-ot"><span class="ask-l">${named(f)}</span>${described(f.description)}</span></label>${error}</div>`
    );
  }
  const control = f.kind === 'choice' ? choiceHtml(f, `f${i}`) : inputHtml(f);
  return `<div class="ask-fd"><label class="ask-l">${named(f)}</label>${described(f.description)}${control}${error}</div>`;
}

export function renderFormFieldsHtml(
  fields: readonly ElicitField[],
  submitLabel: string,
  cancelLabel: string,
  attrs?: { readonly submitBtnId?: string; readonly cancelBtnId?: string },
): string {
  const dataAttrs =
    (attrs?.submitBtnId ? ` data-submit-btn="${text(attrs.submitBtnId)}"` : '') +
    (attrs?.cancelBtnId ? ` data-cancel-btn="${text(attrs.cancelBtnId)}"` : '');
  return (
    `<form class="ask-form" novalidate autocomplete="off"${dataAttrs}>${fields.map(fieldHtml).join('')}` +
    `<div class="ask-os row"><button type="submit" class="ask-o allow"><span class="ask-l">${text(submitLabel)}</span></button>` +
    `<button type="button" class="ask-o" data-form-cancel><span class="ask-l">${text(cancelLabel)}</span></button></div>` +
    '<div class="ask-fe ask-fail" role="alert" hidden></div></form>'
  );
}

/** Null when the message does not carry its two buttons: the caller draws a plain menu instead. */
export function askFormHtml(m: TranscriptMessage, ask: AskCard): string | null {
  const [submit, cancel] = m.buttons ?? [];
  if (!submit || !cancel || !ask.fields) return null;
  return renderFormFieldsHtml(ask.fields, submit.label ?? '', cancel.label ?? '');
}

function shownValue(f: ElicitField, value: FormValues[string]): string {
  if (typeof value === 'boolean') return tr(value ? 'msg.askFormYes' : 'msg.askFormNo');
  return (f.kind === 'choice' ? f.options.find((o) => o.value === value)?.label : undefined) ?? String(value);
}

const valuesHtml = (rows: ReadonlyArray<readonly [label: string, value: string]>): string =>
  `<div class="ask-vs">${rows
    .map(([label, value]) => `<div class="ask-v"><span class="ask-vk">${text(tr('msg.askFormName', { label }))}</span><span class="ask-vv">${text(value)}</span></div>`)
    .join('')}</div>`;

/** What the field's control holds before anyone touches it. */
function untouched(f: ElicitField): Raw {
  if (f.kind === 'boolean') return Boolean(f.default);
  if (f.default === undefined) return '';
  return String(f.kind === 'choice' ? f.options.findIndex((o) => o.value === f.default) : f.default);
}

/** What the person had put into a form its agent took back, to read and copy: `''` when that is nothing. A password is never in it. */
export function leftInFormHtml(fields: readonly ElicitField[], raw: readonly Raw[]): string {
  const rows = fields.flatMap((f, i): Array<[string, string]> => {
    const v = raw[i] ?? '';
    if (v === '' || v === untouched(f) || (f.kind === 'text' && f.secret)) return [];
    return [[f.label, f.kind === 'choice' ? (f.options[Number(v)]?.label ?? '') : shownValue(f, v)]];
  });
  return rows.length ? `${valuesHtml(rows)}<div class="ask-f">${text(tr('msg.askFormLeft'))}</div>` : '';
}

export function renderSettledFormHtml(
  fields: readonly ElicitField[],
  submitted: FormValues | undefined,
  answered: boolean,
): string {
  if (!answered) {
    return `<div class="ask-os">${fields.map((f) => `<div class="ask-o"><span class="ask-ot"><span class="ask-l">${text(f.label)}</span>${described(f.description)}</span></div>`).join('')}</div>`;
  }
  const sent = new Map(Object.entries(submitted ?? {}));
  const rows = fields.flatMap((f): Array<[string, string]> => {
    const value = sent.get(f.key);
    return value === undefined ? [] : [[f.label, shownValue(f, value)]];
  });
  return rows.length ? valuesHtml(rows) : '';
}

/** A form nobody can fill in any more: what it was sent with, or what it asked for. */
export function settledFormHtml(ask: AskCard, answered: boolean): string {
  return renderSettledFormHtml(ask.fields ?? [], ask.submitted, answered);
}
