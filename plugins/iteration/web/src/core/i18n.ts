export type LocaleCode = 'en' | 'zh-CN';

export interface MessageBundles {
  readonly en: Readonly<Record<string, string>>;
  readonly 'zh-CN': Readonly<Record<string, string>>;
}

const catalogs: Record<LocaleCode, Map<string, string>> = {
  en: new Map(),
  'zh-CN': new Map(),
};

const registeredNamespaces = new Set<string>();

export function normalizeLocale(raw: string | undefined | null): LocaleCode {
  const lc = (raw ?? '').trim().toLowerCase().replace(/_/g, '-');
  if (lc === 'zh' || lc.startsWith('zh-')) return 'zh-CN';
  return 'en';
}

export function isZhLocale(raw: string | undefined | null): boolean {
  return normalizeLocale(raw) === 'zh-CN';
}

export function withLocale<T extends { readonly locale: string }>(ctx: T, nextLocale: string): T {
  if (ctx.locale === nextLocale) return ctx;
  return { ...ctx, locale: nextLocale };
}

export function registerMessages(namespace: string, bundles: MessageBundles): void {
  if (!namespace) throw new Error('iteration i18n: namespace is required');
  if (registeredNamespaces.has(namespace)) {
    throw new Error(`iteration i18n: duplicate namespace "${namespace}"`);
  }
  registeredNamespaces.add(namespace);
  for (const [k, v] of Object.entries(bundles.en)) {
    catalogs.en.set(`${namespace}.${k}`, v);
  }
  for (const [k, v] of Object.entries(bundles['zh-CN'])) {
    catalogs['zh-CN'].set(`${namespace}.${k}`, v);
  }
}

export function translate(
  locale: string | undefined | null,
  key: string,
  vars?: Record<string, string | number>,
): string {
  const code = normalizeLocale(locale);
  const template = catalogs[code].get(key) ?? catalogs.en.get(key) ?? key;
  if (!vars) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, name: string) => {
    const val = vars[name];
    return val === undefined ? `{${name}}` : String(val);
  });
}

/** Test-only helper to reset registered message catalogs. */
export function _resetMessagesForTest(): void {
  catalogs.en.clear();
  catalogs['zh-CN'].clear();
  registeredNamespaces.clear();
}
