import type { TabContext } from './types.js';

const INTERNAL_CODE_RE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/;
const SINGLE_WORD_CODES = new Set(['blocked', 'failed']);
const CODE_PREFIX_RE = /^([a-z][a-z0-9_]*)(?::\s*(.*))?$/;

const BOILERPLATE_DETAILS: Readonly<Record<string, readonly string[]>> = {
  policy_all_confirm: ['iteration acceptance mode requires human confirmation for every task'],
  human_marked: [
    'human marked this task as requiring confirmation',
    'human explicitly marked this task as requiring confirmation',
  ],
  reviewer_escalated: ['reviewer requested human confirmation'],
  manager_escalated: ['manager requested human confirmation'],
  path_outside_auto_accept: ['autoacceptpaths is configured but no file paths are available to verify'],
};

/** What the plugin itself writes into a block report beside the reason code, which already says it. */
const PLUGIN_SENTENCES = [
  'No manager agent is configured for this iteration',
  'Automatic rework and manager intervention limits are both exhausted',
  'No available approved worker candidate for rework',
  'Configured manager agent is unavailable or unapproved',
  'No approved worker can carry out what the main agent decided',
  'Manager daily token limit reached',
  'Manager intervention failed',
  'Review the rejection findings and rework history',
  'Nothing has gone on with it for',
];

/** True when a string looks like an internal snake_case reason code from Go. */
export function isInternalReasonCode(raw: string): boolean {
  const s = raw.trim();
  return INTERNAL_CODE_RE.test(s) || SINGLE_WORD_CODES.has(s);
}

function lookupWaitCode(code: string, t: TabContext['t']): string | null {
  const key = `wait.${code}`;
  const translated = t(key);
  return translated === key ? null : translated;
}

function fallbackUnknown(t: TabContext['t']): string {
  const text = t('wait.unknown');
  return text === 'wait.unknown' ? 'Waiting for your decision.' : text;
}

function withDetail(label: string, detail: string, t: TabContext['t']): string {
  const cleanLabel = label.replace(/[\u3002.]+$/, '');
  const formatted = t('wait.withDetail', { label: cleanLabel, detail });
  return formatted === 'wait.withDetail' ? `${cleanLabel}: ${detail}` : formatted;
}

function formatKnownDetail(code: string, rest: string, label: string, t: TabContext['t']): string {
  const trimmed = rest.trim();
  if (!trimmed || code === 'paused_by_human') return label;
  const low = trimmed.toLowerCase();
  const boilerplate = BOILERPLATE_DETAILS[code];
  if (boilerplate && boilerplate.includes(low)) return label;

  if (code === 'path_requires_human' && low.startsWith('touched restricted paths:')) {
    const detail = trimmed.slice('touched restricted paths:'.length).trim();
    return detail ? withDetail(label, detail, t) : label;
  }
  if (code === 'path_outside_auto_accept' && low.startsWith('files outside autoacceptpaths:')) {
    const detail = trimmed.slice('files outside autoacceptpaths:'.length).trim();
    return detail ? withDetail(label, detail, t) : label;
  }
  if (code === 'kind_requires_human' && low.startsWith('artifact kind requires human confirmation:')) {
    const detail = trimmed.slice('artifact kind requires human confirmation:'.length).trim();
    return detail ? withDetail(label, detail, t) : label;
  }
  if (code === 'nl_rule_matched') {
    const m = trimmed.match(/^matched natural language rule "([^"]+)"(?::\s*(.*))?$/i);
    if (m) {
      const detail = m[2]?.trim() ? `${m[1]} (${m[2].trim()})` : m[1]!;
      return withDetail(label, detail, t);
    }
  }
  if (code === 'nl_rule_uncertain') {
    const m = trimmed.match(/^natural language rule "([^"]+)" could not be confirmed as not matched; waiting for human(?:\s*\((.*)\))?$/i);
    if (m) {
      const detail = m[2]?.trim() ? `${m[1]} (${m[2].trim()})` : m[1]!;
      return withDetail(label, detail, t);
    }
  }

  if (isInternalReasonCode(trimmed)) {
    const nested = lookupWaitCode(trimmed, t);
    if (!nested || nested === label) return label;
    return withDetail(label, nested, t);
  }
  return withDetail(label, trimmed, t);
}

function translateBoilerplateProse(text: string, t: TabContext['t']): string | null {
  const low = text.toLowerCase();
  if (low === 'human confirmation required') {
    return lookupWaitCode('awaiting_human_accept', t);
  }
  if (low === 'work session stopped') {
    return lookupWaitCode('turn_stopped', t);
  }
  for (const [code, phrases] of Object.entries(BOILERPLATE_DETAILS)) {
    if (phrases.includes(low)) {
      return lookupWaitCode(code, t);
    }
  }
  if (low.startsWith('touched restricted paths:')) {
    const label = lookupWaitCode('path_requires_human', t);
    if (label) return formatKnownDetail('path_requires_human', text, label, t);
  }
  if (low.startsWith('files outside autoacceptpaths:')) {
    const label = lookupWaitCode('path_outside_auto_accept', t);
    if (label) return formatKnownDetail('path_outside_auto_accept', text, label, t);
  }
  if (low.startsWith('artifact kind requires human confirmation:')) {
    const label = lookupWaitCode('kind_requires_human', t);
    if (label) return formatKnownDetail('kind_requires_human', text, label, t);
  }
  if (low.startsWith('matched natural language rule "')) {
    const label = lookupWaitCode('nl_rule_matched', t);
    if (label) return formatKnownDetail('nl_rule_matched', text, label, t);
  }
  if (low.startsWith('natural language rule "') && low.includes('could not be confirmed as not matched')) {
    const label = lookupWaitCode('nl_rule_uncertain', t);
    if (label) return formatKnownDetail('nl_rule_uncertain', text, label, t);
  }
  return null;
}

function translateSingleReason(raw: string, t: TabContext['t']): string {
  const text = raw.trim();
  if (!text) return '';

  // Unwrap "awaiting_human_accept: <inner>" so inner trigger codes translate cleanly.
  if (text.startsWith('awaiting_human_accept:')) {
    const inner = text.slice('awaiting_human_accept:'.length).trim();
    if (inner) return waitReasonText(inner, t);
    return lookupWaitCode('awaiting_human_accept', t) ?? fallbackUnknown(t);
  }

  const match = text.match(CODE_PREFIX_RE);
  if (match) {
    const code = match[1]!;
    const rest = (match[2] ?? '').trim();
    const known = lookupWaitCode(code, t);
    if (known) {
      return rest ? formatKnownDetail(code, rest, known, t) : known;
    }
    if (isInternalReasonCode(code)) {
      return fallbackUnknown(t);
    }
  }

  const boilerplate = translateBoilerplateProse(text, t);
  if (boilerplate) return boilerplate;

  return text;
}

/**
 * Translate a Go reason code, composite trigger string, or wait reason into localized
 * human-readable text. Unrecognized internal snake_case codes fall back to a generic
 * human-friendly message instead of leaking the raw code.
 */
export function waitReasonText(raw: string | undefined, t: TabContext['t']): string {
  const text = (raw ?? '').trim();
  if (!text) return '';

  if (text.startsWith('awaiting_human_accept:')) {
    const inner = text.slice('awaiting_human_accept:'.length).trim();
    if (inner) return waitReasonText(inner, t);
    return lookupWaitCode('awaiting_human_accept', t) ?? fallbackUnknown(t);
  }

  if (text.includes(';')) {
    const parts = text.split(/;\s*/).map((s) => s.trim()).filter(Boolean);
    if (parts.length > 1 && parts.some((p) => {
      const m = p.match(CODE_PREFIX_RE);
      return m !== null && isInternalReasonCode(m[1]!);
    })) {
      const translated = dedupeWaitReasons(parts, t);
      const sep = t('wait.sep');
      return translated.join(sep === 'wait.sep' ? '; ' : sep);
    }
  }

  return translateSingleReason(text, t);
}

/** Translate and deduplicate multiple reason strings while preserving order. */
export function dedupeWaitReasons(
  raws: readonly (string | undefined)[],
  t: TabContext['t'],
): string[] {
  const out: string[] = [];
  for (const part of raws.flatMap((raw) => (raw ?? '').split(' · '))) {
    if (PLUGIN_SENTENCES.some((known) => part.trim().startsWith(known))) continue;
    const text = waitReasonText(part, t);
    if (text && !out.includes(text)) {
      out.push(text);
    }
  }
  return out;
}
