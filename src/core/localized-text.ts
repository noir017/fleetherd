export type LocalizedTextMap = Readonly<{ default: string } & Record<string, string>>;

export type LocalizedText = string | LocalizedTextMap;

export const LOCALE_TAG_RE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

export const FORBIDDEN_LOCALE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

export function isValidLocaleKey(key: string): boolean {
  if (key === 'default') return true;
  if (FORBIDDEN_LOCALE_KEYS.has(key)) return false;
  return LOCALE_TAG_RE.test(key);
}

export function isLocalizedText(value: unknown): value is LocalizedText {
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) return false;
  const rec = value as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(rec, 'default')) return false;
  const keys = Object.keys(rec);
  for (const key of keys) {
    if (!isValidLocaleKey(key)) return false;
    const item = rec[key];
    if (typeof item !== 'string' || item.trim().length === 0) return false;
  }
  return true;
}

export function defaultLocalizedText(value: LocalizedText): string {
  return typeof value === 'string' ? value : value.default;
}

function normalizeTag(tag: string): string {
  return tag.trim().replace(/_/g, '-').toLowerCase();
}

export function resolveLocalizedText(value: LocalizedText, locale?: string): string {
  if (typeof value === 'string') return value;
  if (locale) {
    const normalized = normalizeTag(locale);
    if (normalized) {
      const byLower = new Map<string, string>();
      for (const [key, text] of Object.entries(value)) {
        if (key === 'default') continue;
        byLower.set(normalizeTag(key), text);
      }
      const exact = byLower.get(normalized);
      if (exact !== undefined) return exact;
      let cur = normalized;
      while (cur.includes('-')) {
        cur = cur.slice(0, cur.lastIndexOf('-'));
        const parent = byLower.get(cur);
        if (parent !== undefined) return parent;
      }
    }
  }
  return value.default;
}

export function sameLocalizedText(a: LocalizedText, b: LocalizedText): boolean {
  if (a === b) return true;
  if (typeof a === 'string' || typeof b === 'string') return false;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (a[k] !== b[k]) return false;
  }
  return true;
}
