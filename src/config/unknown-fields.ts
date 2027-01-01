import { z } from 'zod';
import { ConfigSchema, type Locale } from './schema.js';

export interface UnknownConfigField {
  path: string;
  key: string;
  suggestion?: string;
  validKeys: readonly string[];
  removed?: boolean;
}

/** Top-level or nested config paths that were removed; kept for a clear one-line startup notice. */
const REMOVED_CONFIG_FIELDS: Readonly<Record<string, Readonly<Record<Locale, string>>>> = {
  review: {
    en: 'automatic review has been removed; this block is ignored and can be deleted from config.yaml',
    'zh-CN': '自动复盘功能已移除，该配置项已忽略，可从 config.yaml 中删除',
  },
  iterate: {
    en: 'built-in iterate has been removed (use the iteration plugin instead); this block is ignored and can be deleted from config.yaml',
    'zh-CN': '旧内置迭代已移除（请改用迭代插件），该配置项已忽略，可从 config.yaml 中删除',
  },
};

interface ZodDefLike {
  type?: string;
  innerType?: z.ZodType;
  in?: z.ZodType;
  shape?: Record<string, z.ZodType>;
  valueType?: z.ZodType;
  element?: z.ZodType;
  discriminator?: string;
  options?: readonly z.ZodType[];
  values?: readonly unknown[];
}

const WRAPPER_TYPES = new Set(['optional', 'nullable', 'default', 'prefault', 'readonly', 'catch']);

function defOf(schema: z.ZodType): ZodDefLike {
  return (schema as { def?: ZodDefLike }).def ?? {};
}

function unwrap(schema: z.ZodType): z.ZodType {
  let current = schema;
  for (;;) {
    const def = defOf(current);
    if (def.type && WRAPPER_TYPES.has(def.type) && def.innerType) {
      current = def.innerType;
      continue;
    }
    if (def.type === 'pipe' && def.in) {
      current = def.in;
      continue;
    }
    return current;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function joinPath(base: string, key: string): string {
  return base === '' ? key : `${base}.${key}`;
}

function matchDiscriminatedOption(
  options: readonly z.ZodType[],
  discriminator: string,
  value: unknown
): z.ZodType | undefined {
  for (const opt of options) {
    const unwrapped = unwrap(opt);
    const shape = defOf(unwrapped).shape;
    const discSchema = shape?.[discriminator];
    if (!discSchema) continue;
    const discDef = defOf(unwrap(discSchema));
    if (discDef.type === 'literal' && discDef.values?.includes(value)) return unwrapped;
  }
  return undefined;
}

function walkUnion(raw: unknown, def: ZodDefLike, at: string, out: UnknownConfigField[]): void {
  const options = def.options;
  if (!options || !isPlainObject(raw)) return;
  if (typeof def.discriminator === 'string') {
    const matched = matchDiscriminatedOption(options, def.discriminator, raw[def.discriminator]);
    if (matched) walkSchema(raw, matched, at, out);
    return;
  }
  for (const opt of options) {
    if (opt.safeParse(raw).success) {
      walkSchema(raw, opt, at, out);
      return;
    }
  }
}

function walkObject(
  raw: unknown,
  shape: Record<string, z.ZodType>,
  at: string,
  out: UnknownConfigField[]
): void {
  if (!isPlainObject(raw)) return;
  const validKeys = Object.keys(shape);
  for (const [k, v] of Object.entries(raw)) {
    const child = shape[k];
    if (child !== undefined && Object.prototype.hasOwnProperty.call(shape, k)) {
      walkSchema(v, child, joinPath(at, k), out);
    } else {
      const path = joinPath(at, k);
      const removed = Object.prototype.hasOwnProperty.call(REMOVED_CONFIG_FIELDS, path);
      const suggestion = removed ? undefined : suggestConfigKey(k, validKeys);
      out.push({ path, key: k, ...(suggestion ? { suggestion } : {}), validKeys, ...(removed ? { removed: true } : {}) });
    }
  }
}

function walkSchema(raw: unknown, schema: z.ZodType, at: string, out: UnknownConfigField[]): void {
  if (raw === undefined || raw === null) return;
  const unwrapped = unwrap(schema);
  const def = defOf(unwrapped);

  if (def.type === 'object' && def.shape) {
    walkObject(raw, def.shape, at, out);
    return;
  }

  if (def.type === 'record' && def.valueType) {
    if (!isPlainObject(raw)) return;
    for (const [k, v] of Object.entries(raw)) {
      walkSchema(v, def.valueType, joinPath(at, k), out);
    }
    return;
  }

  if (def.type === 'array' && def.element) {
    if (!Array.isArray(raw)) return;
    for (let i = 0; i < raw.length; i++) {
      walkSchema(raw[i], def.element, `${at}[${i}]`, out);
    }
    return;
  }

  if (def.type === 'union') {
    walkUnion(raw, def, at, out);
  }
}

/**
 * Find keys in a validated raw config object that the schema silently strips.
 * Only inspects object keys (and union discriminators), never storing or formatting field values.
 */
export function findUnknownConfigFields(raw: unknown, schema: z.ZodType = ConfigSchema): UnknownConfigField[] {
  const out: UnknownConfigField[] = [];
  walkSchema(raw, schema, '', out);
  return out;
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[-_]/g, '');
}

function damerauLevenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const cols = n + 1;
  const dp = new Int32Array((m + 1) * cols);
  for (let i = 0; i <= m; i++) dp[i * cols] = i;
  for (let j = 0; j <= n; j++) dp[j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(
        (dp[(i - 1) * cols + j] ?? 0) + 1,
        (dp[i * cols + (j - 1)] ?? 0) + 1,
        (dp[(i - 1) * cols + (j - 1)] ?? 0) + cost
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, (dp[(i - 2) * cols + (j - 2)] ?? 0) + 1);
      }
      dp[i * cols + j] = best;
    }
  }
  return dp[m * cols + n] ?? 0;
}

/** Suggest the closest valid key when `unknownKey` is an obvious typo, else undefined. */
export function suggestConfigKey(unknownKey: string, validKeys: readonly string[]): string | undefined {
  const normUnknown = normalizeKey(unknownKey);
  if (normUnknown.length === 0) return undefined;

  for (const candidate of validKeys) {
    if (normalizeKey(candidate) === normUnknown) return candidate;
  }

  const lowerUnknown = unknownKey.toLowerCase();
  let bestKey: string | undefined;
  let bestDist = Number.POSITIVE_INFINITY;
  let tied = false;

  for (const candidate of validKeys) {
    const lowerCand = candidate.toLowerCase();
    const maxLen = Math.max(lowerUnknown.length, lowerCand.length);
    const maxDist = maxLen >= 6 ? 2 : maxLen >= 2 ? 1 : 0;
    if (Math.abs(lowerUnknown.length - lowerCand.length) > maxDist) continue;
    const dist = damerauLevenshtein(lowerUnknown, lowerCand);
    if (dist > maxDist) continue;
    if (dist < bestDist) {
      bestDist = dist;
      bestKey = candidate;
      tied = false;
    } else if (dist === bestDist) {
      tied = true;
    }
  }
  return tied ? undefined : bestKey;
}

export function formatUnknownConfigField(field: UnknownConfigField, locale: Locale = 'en'): string {
  const removed = REMOVED_CONFIG_FIELDS[field.path];
  if (removed) {
    return locale === 'zh-CN' ? `${field.path}（已移除：${removed['zh-CN']}）` : `${field.path} (removed: ${removed.en})`;
  }
  if (locale === 'zh-CN') {
    return field.suggestion
      ? `${field.path}（未生效；是否想写 \`${field.suggestion}\`？）`
      : `${field.path}（未生效；该层合法字段：${field.validKeys.join(', ')}）`;
  }
  return field.suggestion
    ? `${field.path} (ignored; did you mean \`${field.suggestion}\`?)`
    : `${field.path} (ignored; valid keys here: ${field.validKeys.join(', ')})`;
}

export function formatUnknownConfigWarning(field: UnknownConfigField, locale: Locale = 'en'): string {
  const removed = REMOVED_CONFIG_FIELDS[field.path];
  if (removed) {
    return locale === 'zh-CN'
      ? `[config] ⚠️  配置字段 ${field.path} 已移除：${removed['zh-CN']}`
      : `[config] ⚠️  config field ${field.path} was removed: ${removed.en}`;
  }
  if (locale === 'zh-CN') {
    return field.suggestion
      ? `[config] ⚠️  未知配置字段 ${field.path} 未生效；是否想写 \`${field.suggestion}\`？`
      : `[config] ⚠️  未知配置字段 ${field.path} 未生效；该层合法字段：${field.validKeys.join(', ')}`;
  }
  return field.suggestion
    ? `[config] ⚠️  unknown config field ${field.path} is ignored; did you mean \`${field.suggestion}\`?`
    : `[config] ⚠️  unknown config field ${field.path} is ignored; valid keys here: ${field.validKeys.join(', ')}`;
}

/** Lightweight env locale check inside config/ (which cannot import core/i18n). */
export function detectConfigLocale(env: Readonly<Record<string, string | undefined>> = process.env): Locale {
  for (const key of ['FLEETHERD_LOCALE', 'LC_ALL', 'LC_MESSAGES', 'LANGUAGE', 'LANG']) {
    const raw = env[key];
    if (!raw) continue;
    for (const part of raw.split(':')) {
      const cleaned = part.trim().split('.')[0]?.split('@')[0]?.toLowerCase().replace(/_/g, '-');
      if (!cleaned) continue;
      if (cleaned === 'zh' || cleaned === 'zh-cn' || cleaned === 'cn' || cleaned === 'chinese' || cleaned.startsWith('zh-hans') || cleaned === 'zh-sg') {
        return 'zh-CN';
      }
      if (cleaned === 'en' || cleaned === 'english' || cleaned.startsWith('en-')) return 'en';
    }
  }
  return 'en';
}
