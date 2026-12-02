import type { Locale } from './i18n/index.js';
import { tMenus } from './i18n/menus.js';

export const REWIND_BUTTON_PREFIX = 'rwd:';
export const REWIND_LIST_LIMIT = 8;
const PREVIEW_CHARS = 60;
const BUTTON_LABEL_CHARS = 48;

export interface RewindMenuTurn {
  turn: number;
  at: number;
  text: string;
}

export interface RewindButtonSpec {
  id: string;
  label: string;
  style?: 'primary' | 'secondary' | 'success' | 'danger';
}

export type RewindButtonClick =
  | { reqId: string; kind: 'turn'; turn: number }
  | { reqId: string; kind: 'cancel' };

/** Parse a strictly positive integer turn argument (`/rewind <N>`, `/fork <N>`). */
export function parseTurnArg(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) return undefined;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n >= 1 ? n : undefined;
}

export function formatRewindPreview(text: string, maxChars = PREVIEW_CHARS): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (!flat) return '(empty)';
  return flat.length > maxChars ? `${flat.slice(0, maxChars - 1)}…` : flat;
}

export function formatRewindTime(at: number): string {
  const d = new Date(at);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function rewindButtonId(reqId: string, turn: number): string {
  return `${REWIND_BUTTON_PREFIX}${reqId}:${turn}`;
}

export function rewindCancelButtonId(reqId: string): string {
  return `${REWIND_BUTTON_PREFIX}${reqId}:cancel`;
}

export function parseRewindButtonId(buttonId: string): RewindButtonClick | null {
  if (!buttonId.startsWith(REWIND_BUTTON_PREFIX)) return null;
  const rest = buttonId.slice(REWIND_BUTTON_PREFIX.length);
  const sep = rest.indexOf(':');
  if (sep <= 0) return null;
  const reqId = rest.slice(0, sep);
  const tail = rest.slice(sep + 1);
  if (tail === 'cancel') return { reqId, kind: 'cancel' };
  const turn = parseTurnArg(tail);
  return turn !== undefined ? { reqId, kind: 'turn', turn } : null;
}

export function buildRewindMenu(opts: {
  reqId: string;
  turns: readonly RewindMenuTurn[];
  locale: Locale;
}): { text: string; buttons: RewindButtonSpec[] } {
  const lines = [
    tMenus(opts.locale, 'rewind_menu_header'),
    '',
    ...opts.turns.map((t) => `#${t.turn} · ${formatRewindTime(t.at)} — ${formatRewindPreview(t.text)}`),
  ];
  const buttons: RewindButtonSpec[] = opts.turns.map((t) => ({
    id: rewindButtonId(opts.reqId, t.turn),
    label: `#${t.turn} ${formatRewindPreview(t.text, BUTTON_LABEL_CHARS)}`,
  }));
  buttons.push({
    id: rewindCancelButtonId(opts.reqId),
    label: tMenus(opts.locale, 'rewind_menu_cancel_btn'),
    style: 'secondary',
  });
  return { text: lines.join('\n'), buttons };
}

export function rewindListText(turns: readonly RewindMenuTurn[], locale: Locale): string {
  if (turns.length === 0) return tMenus(locale, 'rewind_list_empty');
  const lines = [
    tMenus(locale, 'rewind_list_header'),
    ...turns.map((t) => `- #${t.turn} · ${formatRewindTime(t.at)} — ${formatRewindPreview(t.text)}`),
    '',
    tMenus(locale, 'rewind_list_hint'),
  ];
  return lines.join('\n');
}

/** IM receipt for a successful rewind, quoting the rewound user prompt(s). */
export function formatRewindReceipt(turn: number, userText: string, locale: Locale): string {
  const head = tMenus(locale, 'rewind_success', { turn });
  const trimmed = userText.trim();
  if (!trimmed) return head;
  const quoted = trimmed
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
  return `${head}\n\n${quoted}`;
}
