import type { DocumentLike, ResolvedTheme, WebviewTheme } from './types.js';

export function normalizeTheme(raw: unknown): WebviewTheme {
  if (!raw || typeof raw !== 'object') {
    return { resolved: 'dark', tokens: {} };
  }
  const obj = raw as Record<string, unknown>;
  const resolved: ResolvedTheme = obj.resolved === 'light' ? 'light' : 'dark';
  const tokens: Record<string, string> = {};
  if (obj.tokens && typeof obj.tokens === 'object' && !Array.isArray(obj.tokens)) {
    for (const [key, value] of Object.entries(obj.tokens as Record<string, unknown>)) {
      if (key.startsWith('--fh-') && typeof value === 'string' && value.length > 0) {
        tokens[key] = value;
      }
    }
  }
  return { resolved, tokens };
}

export function applyThemeToRoot(doc: DocumentLike | undefined, theme: WebviewTheme): void {
  const root = doc?.documentElement;
  if (!root) return;
  if (root.dataset) {
    root.dataset.theme = theme.resolved;
  } else if (typeof root.setAttribute === 'function') {
    root.setAttribute('data-theme', theme.resolved);
  }
  if (root.style) {
    root.style.colorScheme = theme.resolved;
    for (const [name, value] of Object.entries(theme.tokens)) {
      if (name.startsWith('--fh-')) {
        root.style.setProperty(name, value);
      }
    }
  }
}

export function applyLocaleToRoot(doc: DocumentLike | undefined, locale: string): void {
  const root = doc?.documentElement;
  if (!root || !locale) return;
  if ('lang' in root) {
    root.lang = locale;
  }
  if (typeof root.setAttribute === 'function') {
    root.setAttribute('lang', locale);
  }
}
