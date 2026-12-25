import { tMenus, type Locale, type MenusMessageKey } from '../core/i18n/menus.js';
import type { MessageParams } from '../core/i18n/index.js';
import type { AskCard, ElicitField, FormValues } from '../types.js';

/** A form that is filled in (AgentElicitation.fields): what may be answered, and the words it is asked and shown in. */

type FormValue = FormValues[string];

/** Why a value was not taken. It names the field and never the value: it goes into the log too. */
export interface FormProblem {
  key: MenusMessageKey;
  params?: MessageParams;
}

export const problemText = (locale: Locale, problem: FormProblem): string => tMenus(locale, problem.key, problem.params);

function textProblem(field: ElicitField & { kind: 'text' }, value: FormValue): FormProblem | undefined {
  const { label, minLength, maxLength } = field;
  if (typeof value !== 'string') return { key: 'form_problem_type', params: { label } };
  // JSON Schema counts characters, not UTF-16 units.
  const length = [...value].length;
  if (minLength !== undefined && length < minLength) return { key: 'form_problem_short', params: { label, min: minLength } };
  if (maxLength !== undefined && length > maxLength) return { key: 'form_problem_long', params: { label, max: maxLength } };
  return undefined;
}

function numberProblem(field: ElicitField & { kind: 'number' }, value: FormValue): FormProblem | undefined {
  const { label, integer, min, max } = field;
  if (typeof value !== 'number' || !Number.isFinite(value) || (integer && !Number.isInteger(value))) {
    return { key: integer ? 'form_problem_integer' : 'form_problem_number', params: { label } };
  }
  if (min !== undefined && value < min) return { key: 'form_problem_min', params: { label, min } };
  if (max !== undefined && value > max) return { key: 'form_problem_max', params: { label, max } };
  return undefined;
}

/** What keeps `value` from being this field's answer; undefined when it can go to the agent. */
export function fieldProblem(field: ElicitField, value: FormValue): FormProblem | undefined {
  const params = { label: field.label };
  switch (field.kind) {
    case 'text':
      return textProblem(field, value);
    case 'number':
      return numberProblem(field, value);
    case 'boolean':
      return typeof value === 'boolean' ? undefined : { key: 'form_problem_type', params };
    case 'choice':
      return field.options.some((o) => o.value === value) ? undefined : { key: 'form_problem_choice', params };
    default: {
      const _exhaustive: never = field;
      return _exhaustive;
    }
  }
}

/** A submitted form against the fields that were asked for: what goes to the agent, or the first thing wrong with it. */
export function checkForm(fields: readonly ElicitField[], form: FormValues): { values: FormValues } | { problem: FormProblem } {
  const sent = new Map(Object.entries(form));
  if ([...sent.keys()].some((key) => !fields.some((f) => f.key === key))) return { problem: { key: 'form_problem_unknown' } };
  const values: Array<[string, FormValue]> = [];
  for (const field of fields) {
    const value = sent.get(field.key);
    if (value === undefined || isBlank(field, value)) {
      if (field.required) return { problem: { key: 'form_problem_required', params: { label: field.label } } };
      continue;
    }
    const problem = fieldProblem(field, value);
    if (problem) return { problem };
    values.push([field.key, value]);
  }
  return { values: Object.fromEntries(values) };
}

/** An empty string is a field left empty, unless it is what one of the options stands for. */
function isBlank(field: ElicitField, value: FormValue): boolean {
  return value === '' && !(field.kind === 'choice' && field.options.some((o) => o.value === ''));
}

/** A value on one line, as a person reads it: an option by its label, a checkbox by its word. */
function valueText(field: ElicitField, value: FormValue, locale: Locale): string {
  if (typeof value === 'boolean') return tMenus(locale, value ? 'form_yes' : 'form_no');
  if (field.kind === 'choice') return field.options.find((o) => o.value === value)?.label ?? String(value);
  return String(value).replace(/\s*\n\s*/g, ' ');
}

/** What an answered form was sent with, a line per field that was filled in. `echo` shortens a long value. */
export function submittedText(fields: readonly ElicitField[], values: FormValues, locale: Locale, echo: (text: string) => string): string {
  const lines = fields
    .filter((f) => values[f.key] !== undefined)
    .map((f) => tMenus(locale, 'form_line', { label: f.label, value: echo(valueText(f, values[f.key]!, locale)) }));
  return lines.length > 0 ? [tMenus(locale, 'form_submitted'), ...lines].join('\n') : tMenus(locale, 'form_submitted_empty');
}

function headingOf(field: ElicitField, locale: Locale): string {
  const mark = tMenus(locale, field.required ? 'form_required' : 'form_optional');
  return `**${field.label}** ${mark}${field.description ? ` — ${field.description}` : ''}`;
}

/** The whole form as text, beside its card: for the library, and for whoever is told what is being asked. */
export function composeFormPrompt(message: string, fields: readonly ElicitField[], locale: Locale): string {
  return [message, fields.map((f) => `- ${headingOf(f, locale)}`).join('\n')].join('\n\n');
}

export function formCard(message: string, fields: ElicitField[]): AskCard {
  return { variant: 'form', prompt: message, options: [], multi: false, acceptsText: false, state: 'open', fields };
}

// ── One field at a time, where the platform draws no form ──

/** What a button of one field's question stands for. */
export type FormPick = { value: FormValue } | 'skip' | 'cancel';

/** Whether the field is answered by typing; the others are answered by their buttons alone. */
export function isTyped(field: ElicitField): boolean {
  return field.kind === 'text' || field.kind === 'number';
}

/** The buttons under one field's question, each under a label of its own: a click comes back as its label. */
export function fieldButtons(field: ElicitField, locale: Locale): Array<{ label: string; pick: FormPick }> {
  const buttons: Array<{ label: string; pick: FormPick }> = [];
  if (field.kind === 'choice') {
    for (const { label, value } of field.options) {
      buttons.push({ label: buttons.some((b) => b.label === label) ? `${label} (${value})` : label, pick: { value } });
    }
  } else if (field.kind === 'boolean') {
    for (const value of [true, false]) buttons.push({ label: valueText(field, value, locale), pick: { value } });
  } else if (field.default !== undefined) {
    buttons.push({ label: tMenus(locale, 'form_use_default', { value: valueText(field, field.default, locale) }), pick: { value: field.default } });
  }
  if (!field.required) buttons.push({ label: tMenus(locale, 'form_skip_btn'), pick: 'skip' });
  buttons.push({ label: tMenus(locale, 'form_abandon_btn'), pick: 'cancel' });
  return buttons;
}

/** One field's question. The form's own words go above the first, and what was wrong with the last answer below. */
export function composeFieldPrompt(
  message: string,
  fields: readonly ElicitField[],
  index: number,
  locale: Locale,
  problem?: FormProblem
): string {
  const field = fields[index]!;
  const options = field.kind === 'choice' ? field.options.filter((o) => o.description).map((o) => `**${o.label}** — ${o.description}`) : [];
  return [
    ...(index === 0 && message !== field.label ? [message] : []),
    `${fields.length > 1 ? `(${index + 1}/${fields.length}) ` : ''}${headingOf(field, locale)}`,
    ...(options.length > 0 ? [options.join('\n')] : []),
    ...(!isTyped(field) && field.default !== undefined ? [tMenus(locale, 'form_default', { value: valueText(field, field.default, locale) })] : []),
    ...(isTyped(field) ? [tMenus(locale, 'form_type_hint')] : []),
    ...(problem ? [`⚠️ ${problemText(locale, problem)}`] : []),
  ].join('\n\n');
}

/** A typed answer to a text or number field. NFKC, because a Chinese keyboard's digits are full-width. */
export function readTyped(field: ElicitField, text: string): { value: FormValue } | { problem: FormProblem } {
  const digits = text.normalize('NFKC').trim();
  const value = field.kind === 'number' ? (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(digits) ? Number(digits) : NaN) : text;
  const problem = fieldProblem(field, value);
  return problem ? { problem } : { value };
}
