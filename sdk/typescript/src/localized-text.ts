export type LocalizedTextMap = Readonly<{ default: string } & Record<string, string>>;

export type LocalizedText = string | LocalizedTextMap;

const LOCALE_TAG_RE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isValidLocaleKey(key: string): boolean {
  if (FORBIDDEN_KEYS.has(key)) return false;
  return key === 'default' || LOCALE_TAG_RE.test(key);
}

export function defaultLocalizedText(value: LocalizedText): string {
  return typeof value === 'string' ? value : value.default;
}

function lookupCaseInsensitive(map: LocalizedTextMap, target: string): string | undefined {
  if (Object.prototype.hasOwnProperty.call(map, target)) {
    return map[target];
  }
  const lower = target.toLowerCase();
  for (const key of Object.keys(map)) {
    if (key !== 'default' && key.toLowerCase() === lower) {
      return map[key];
    }
  }
  return undefined;
}

export function resolveLocalizedText(value: LocalizedText, locale?: string): string {
  if (typeof value === 'string') return value;
  const normalized = locale?.trim().replace(/_/g, '-');
  if (normalized) {
    let candidate = normalized;
    while (candidate) {
      const hit = lookupCaseInsensitive(value, candidate);
      if (hit !== undefined) return hit;
      const dash = candidate.lastIndexOf('-');
      if (dash <= 0) break;
      candidate = candidate.slice(0, dash);
    }
  }
  return value.default;
}
