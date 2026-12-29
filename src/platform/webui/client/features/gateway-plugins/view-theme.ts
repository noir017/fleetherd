import { resolveTheme, type ResolvedTheme } from '../../theme.js';

export interface PluginViewThemeSnapshot {
  readonly resolved: ResolvedTheme;
  readonly tokens: Readonly<Record<string, string>>;
}

const CORE_FH_TOKEN_NAMES: readonly string[] = [
  '--fh-bg',
  '--fh-bg-side',
  '--fh-bg-widget',
  '--fh-bg-code',
  '--fh-line',
  '--fh-fg',
  '--fh-fg-hi',
  '--fh-fg-dim',
  '--fh-fg-inactive',
  '--fh-accent',
  '--fh-accent-hover',
  '--fh-on-accent',
  '--fh-link',
  '--fh-input',
  '--fh-input-line',
  '--fh-placeholder',
  '--fh-btn2',
  '--fh-btn2-hover',
  '--fh-hover',
  '--fh-sel',
  '--fh-sel-inactive',
  '--fh-toggle',
  '--fh-toggle-line',
  '--fh-own',
  '--fh-own-m',
  '--fh-own-edge',
  '--fh-ok',
  '--fh-ok-bg',
  '--fh-running',
  '--fh-running-bg',
  '--fh-running-glow',
  '--fh-warn',
  '--fh-warn-bg',
  '--fh-err',
  '--fh-err-bg',
  '--fh-dot-live',
  '--fh-scrim',
  '--fh-scrim-strong',
  '--fh-shadow',
  '--fh-idle',
  '--fh-card',
  '--fh-act-hover',
  '--fh-scroll-thumb',
  '--fh-scroll-thumb-hover',
  '--fh-radius-ctrl',
  '--fh-radius-card',
  '--fh-radius-row',
  '--fh-radius-pill',
  '--fh-font-ui',
  '--fh-font-mono',
  '--fh-fs-2xs',
  '--fh-fs-xs',
  '--fh-fs-sm',
  '--fh-fs-ui',
  '--fh-fs-body',
  '--fh-fs-lg',
  '--fh-fs-xl',
  '--fh-lh-ui',
  '--fh-lh-body',
  '--fh-icon-stroke',
];

function collectRuleTokenNames(rules: CSSRuleList, out: Set<string>): void {
  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i];
    if (!rule) continue;
    if ('style' in rule && rule.style && typeof (rule.style as CSSStyleDeclaration).length === 'number') {
      const style = rule.style as CSSStyleDeclaration;
      for (let j = 0; j < style.length; j += 1) {
        const prop = style.item(j);
        if (prop.startsWith('--fh-')) out.add(prop);
      }
    }
    if ('cssRules' in rule && rule.cssRules) {
      collectRuleTokenNames(rule.cssRules as CSSRuleList, out);
    }
  }
}

export function resolveDocTheme(doc: Document): ResolvedTheme {
  const attr = doc.documentElement?.dataset?.theme;
  if (attr === 'light' || attr === 'dark') return attr;
  return resolveTheme();
}

export function collectThemeSnapshot(doc: Document, win: Window): PluginViewThemeSnapshot {
  const resolved = resolveDocTheme(doc);
  const names = new Set<string>(CORE_FH_TOKEN_NAMES);
  const sheets = doc.styleSheets;
  if (sheets) {
    for (let i = 0; i < sheets.length; i += 1) {
      try {
        const rules = sheets[i]?.cssRules;
        if (rules) collectRuleTokenNames(rules, names);
      } catch {
        // Cross-origin or inaccessible stylesheet; skip safely.
      }
    }
  }

  const tokens: Record<string, string> = {};
  const root = doc.documentElement;
  if (root && typeof win.getComputedStyle === 'function') {
    const style = win.getComputedStyle(root);
    for (const name of names) {
      const value = style.getPropertyValue(name).trim();
      if (value) tokens[name] = value;
    }
  }
  return { resolved, tokens };
}

export function appendThemeQuery(url: string, theme: ResolvedTheme): string {
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}theme=${theme}`;
}
