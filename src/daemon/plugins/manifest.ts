import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MANAGED_TOPIC_SECTIONS } from '../../platform/workbench.js';
import { z } from 'zod';
import {
  defaultLocalizedText,
  isValidLocaleKey,
  type LocalizedText,
  type LocalizedTextMap,
} from '../../core/localized-text.js';

import {
  PLUGIN_CLI_ARG_NAME_RE,
  PLUGIN_CLI_ARG_TYPES,
  PLUGIN_CLI_NAME_RE,
  PLUGIN_CLI_OPTION_TYPES,
  PLUGIN_CLI_SHORT_RE,
  RESERVED_PLUGIN_CLI_OPTION_NAMES,
  RESERVED_PLUGIN_CLI_SHORTS,
} from '../../ipc/plugin-cli.js';
import {
  PLUGIN_TOOL_DESCRIPTION_MAX_CHARS,
  PLUGIN_TOOL_NAME_RE,
} from '../../ipc/plugin-tool-schema.js';
import { isPathWithin, resolveContainedFile } from '../../platform/webui/plugins/loader.js';
import {
  isSafeRelativePath,
  PLUGIN_ID_RE,
  RESERVED_PLUGIN_IDS,
} from '../../platform/webui/plugins/manifest.js';

export const GATEWAY_PLUGIN_MANIFEST_FILENAME = 'fleetherd-gateway-plugin.json';
export const SUPPORTED_GATEWAY_PLUGIN_API_VERSION = 1;

export const CAPABILITY_NAME_RE = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/;
export const SETTING_KEY_RE = /^[a-z][a-z0-9._-]{0,63}$/;
export const COMMAND_ID_RE = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/;
export const SERVICE_ID_RE = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/;
export const VIEW_ID_RE = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/;
export const VIEW_PLACES = ['page', 'topic', 'side'] as const;
export const ENTRY_ID_RE = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/;
export const ENTRY_WHERES = ['activity', 'topic-tool', 'topic-menu', 'message-menu'] as const;
export const ENTRY_SHOW_MODES = ['always', 'set'] as const;
export const ENTRY_ICON_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
export const SESSION_ACTION_ID_RE = /^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)*$/;
export const SETTING_GROUP_MAX_LENGTH = 40;
export const DEFAULT_SETTING_GROUP = '基础设置';
export const PLUGIN_DESCRIPTION_MAX_LENGTH = 120;

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

const RANGE_COMPARATOR_RE = /^(>=|<|\^)(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export interface LocalizedTextSchemaOptions {
  readonly trim?: boolean;
  readonly min?: number;
  readonly max?: number;
  readonly lengthMessage?: string;
}

export function localizedTextSchema(opts: LocalizedTextSchemaOptions = {}): z.ZodType<LocalizedText> {
  const min = opts.min ?? 1;
  const max = opts.max;
  const trim = opts.trim ?? false;
  let strSchema = z.string();
  if (trim) strSchema = strSchema.trim();
  strSchema = opts.lengthMessage ? strSchema.min(min, opts.lengthMessage) : strSchema.min(min);
  if (max !== undefined) {
    strSchema = opts.lengthMessage ? strSchema.max(max, opts.lengthMessage) : strSchema.max(max);
  }

  return z.unknown().transform((raw, ctx): LocalizedText => {
    if (typeof raw === 'string') {
      const res = strSchema.safeParse(raw);
      if (!res.success) {
        for (const issue of res.error.issues) {
          ctx.addIssue({ code: 'custom', message: issue.message });
        }
        return z.NEVER;
      }
      return res.data;
    }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      ctx.addIssue({ code: 'custom', message: 'expected string or localized text object' });
      return z.NEVER;
    }
    const proto = Object.getPrototypeOf(raw) as unknown;
    if (proto !== Object.prototype && proto !== null) {
      ctx.addIssue({ code: 'custom', message: 'expected string or localized text object' });
      return z.NEVER;
    }
    const rec = raw as Record<string, unknown>;
    const keys = Object.keys(rec);
    if (!Object.prototype.hasOwnProperty.call(rec, 'default')) {
      ctx.addIssue({ code: 'custom', message: 'localized text object must include a "default" key' });
      return z.NEVER;
    }
    const out: Record<string, string> = {};
    for (const key of keys) {
      if (!isValidLocaleKey(key)) {
        ctx.addIssue({ code: 'custom', path: [key], message: `invalid locale key "${key}"` });
        return z.NEVER;
      }
      const res = strSchema.safeParse(rec[key]);
      if (!res.success) {
        for (const issue of res.error.issues) {
          ctx.addIssue({ code: 'custom', path: [key], message: issue.message });
        }
        return z.NEVER;
      }
      if (min >= 1 && res.data.trim().length === 0) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'localized text value must not be blank' });
        return z.NEVER;
      }
      out[key] = res.data;
    }
    return out as LocalizedTextMap;
  });
}

interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
}

interface VersionComparator {
  readonly op: '>=' | '<' | '^';
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

export function parseSemver(value: string): ParsedSemver | undefined {
  const m = SEMVER_RE.exec(value);
  if (!m) return undefined;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
  };
}

function comparePrereleaseId(a: string, b: string): number {
  const aNum = /^\d+$/.test(a);
  const bNum = /^\d+$/.test(b);
  if (aNum && bNum) return Number(a) - Number(b);
  if (aNum) return -1;
  if (bNum) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const len = Math.min(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i++) {
    const cmp = comparePrereleaseId(a.prerelease[i]!, b.prerelease[i]!);
    if (cmp !== 0) return cmp;
  }
  return a.prerelease.length - b.prerelease.length;
}

export function parseGatewayVersionRange(range: string): VersionComparator[] | undefined {
  const trimmed = range.trim();
  if (!trimmed) return undefined;
  const parts = trimmed.split(/\s+/);
  const comparators: VersionComparator[] = [];
  for (const part of parts) {
    const m = RANGE_COMPARATOR_RE.exec(part);
    if (!m) return undefined;
    comparators.push({
      op: m[1] as '>=' | '<' | '^',
      major: Number(m[2]),
      minor: Number(m[3]),
      patch: Number(m[4]),
    });
  }
  return comparators;
}

function caretUpperBound(c: VersionComparator): ParsedSemver {
  if (c.major > 0) return { major: c.major + 1, minor: 0, patch: 0, prerelease: [] };
  if (c.minor > 0) return { major: 0, minor: c.minor + 1, patch: 0, prerelease: [] };
  return { major: 0, minor: 0, patch: c.patch + 1, prerelease: [] };
}

function satisfiesComparator(ver: ParsedSemver, c: VersionComparator): boolean {
  const target: ParsedSemver = { major: c.major, minor: c.minor, patch: c.patch, prerelease: [] };
  if (c.op === '>=') return compareSemver(ver, target) >= 0;
  if (c.op === '<') return compareSemver(ver, target) < 0;
  return compareSemver(ver, target) >= 0 && compareSemver(ver, caretUpperBound(c)) < 0;
}

export function satisfiesGatewayVersionRange(version: string, range: string): boolean {
  const ver = parseSemver(version);
  const comparators = parseGatewayVersionRange(range);
  if (!ver || !comparators) return false;
  return comparators.every((c) => satisfiesComparator(ver, c));
}

const SafeRelativePathSchema = z
  .string()
  .min(1)
  .refine(isSafeRelativePath, 'must be a safe relative POSIX path (no leading /, .., \\, or wildcards)');

const SemverSchema = z
  .string()
  .min(1)
  .refine((v) => parseSemver(v) !== undefined, 'must be a valid semver string (e.g. 1.0.0)');

const GatewayVersionRangeSchema = z
  .string()
  .min(1)
  .refine(
    (v) => parseGatewayVersionRange(v) !== undefined,
    'must be space-separated comparators using >=, <, or ^ with a full major.minor.patch version'
  );

const CapabilityNameSchema = z
  .string()
  .regex(CAPABILITY_NAME_RE, 'capability name must be lowercase dot-separated segments');

const EntrySchema = z
  .object({
    runtime: z.enum(['exec', 'node']),
    path: SafeRelativePathSchema,
    args: z.array(z.string()).optional(),
  })
  .strict();

export const ACTIVATION_EVENTS = ['onStartup'] as const;

const ActivationSchema = z
  .array(z.enum(ACTIVATION_EVENTS))
  .min(1)
  .superRefine((items, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      if (seen.has(item)) {
        ctx.addIssue({ code: 'custom', path: [i], message: `duplicate activation event "${item}"` });
        return;
      }
      seen.add(item);
    }
  });

const CapabilitiesSchema = z
  .object({
    required: z.array(CapabilityNameSchema).optional(),
    optional: z.array(CapabilityNameSchema).optional(),
  })
  .strict()
  .superRefine((caps, ctx) => {
    const requiredSet = new Set<string>();
    for (let i = 0; i < (caps.required?.length ?? 0); i++) {
      const name = caps.required![i]!;
      if (requiredSet.has(name)) {
        ctx.addIssue({ code: 'custom', path: ['required', i], message: `duplicate capability "${name}"` });
        return;
      }
      requiredSet.add(name);
    }
    const optionalSet = new Set<string>();
    for (let i = 0; i < (caps.optional?.length ?? 0); i++) {
      const name = caps.optional![i]!;
      if (optionalSet.has(name)) {
        ctx.addIssue({ code: 'custom', path: ['optional', i], message: `duplicate capability "${name}"` });
        return;
      }
      if (requiredSet.has(name)) {
        ctx.addIssue({
          code: 'custom',
          path: ['optional', i],
          message: `capability "${name}" cannot appear in both required and optional`,
        });
        return;
      }
      optionalSet.add(name);
    }
  });

const SettingBaseCommonFields = {
  key: z.string().regex(SETTING_KEY_RE, 'setting key must match /^[a-z][a-z0-9._-]{0,63}$/'),
  title: localizedTextSchema({ min: 1 }),
  description: localizedTextSchema({ min: 1 }).optional(),
  group: localizedTextSchema({
    trim: true,
    min: 1,
    max: SETTING_GROUP_MAX_LENGTH,
    lengthMessage: `setting group must be 1 to ${SETTING_GROUP_MAX_LENGTH} characters`,
  }).optional(),
};

const SettingBaseFields = {
  ...SettingBaseCommonFields,
  secret: z.boolean().optional(),
};

const ListFieldBaseFields = {
  key: z.string().regex(SETTING_KEY_RE, 'field key must match /^[a-z][a-z0-9._-]{0,63}$/'),
  title: localizedTextSchema({ min: 1 }),
  description: localizedTextSchema({ min: 1 }).optional(),
  required: z.boolean().optional(),
  secret: z.boolean().optional(),
};

function hasDuplicateValues<T>(values: readonly T[]): T | undefined {
  const seen = new Set<T>();
  for (const v of values) {
    if (seen.has(v)) return v;
    seen.add(v);
  }
  return undefined;
}

export const SETTING_STRING_KINDS = ['agent', 'model', 'agents'] as const;
export type GatewayPluginSettingKind = (typeof SETTING_STRING_KINDS)[number];

const EnumLabelsSchema = z.record(z.string(), localizedTextSchema({ min: 1 }));

const AgentSettingKeySchema = z
  .string()
  .regex(SETTING_KEY_RE, 'agentSetting must match /^[a-z][a-z0-9._-]{0,63}$/');

const AgentSettingRefSchema = z.union([
  AgentSettingKeySchema,
  z.array(AgentSettingKeySchema).min(1, 'agentSetting array must not be empty'),
]);

function validateEnumLabels(
  enumValues: readonly (string | number)[] | undefined,
  enumLabels: Readonly<Record<string, LocalizedText>> | undefined,
  ctx: z.RefinementCtx
): void {
  if (!enumLabels) return;
  if (!enumValues) {
    ctx.addIssue({
      code: 'custom',
      path: ['enumLabels'],
      message: 'enumLabels requires enum to be declared',
    });
    return;
  }
  const allowed = new Set(enumValues.map((v) => String(v)));
  for (const key of Object.keys(enumLabels)) {
    if (!allowed.has(key)) {
      ctx.addIssue({
        code: 'custom',
        path: ['enumLabels', key],
        message: `enumLabels key "${key}" is not in enum`,
      });
      return;
    }
  }
}

const StringSettingSchema = z
  .object({
    ...SettingBaseFields,
    type: z.literal('string'),
    default: z.string().optional(),
    enum: z.array(z.string()).min(1).optional(),
    enumLabels: EnumLabelsSchema.optional(),
    kind: z.enum(SETTING_STRING_KINDS).optional(),
    agentSetting: AgentSettingRefSchema.optional(),
    emptyLabel: localizedTextSchema({ min: 1 }).optional(),
  })
  .strict()
  .superRefine((s, ctx) => {
    if (s.kind && s.secret) {
      ctx.addIssue({ code: 'custom', path: ['kind'], message: 'kind cannot be used on secret settings' });
      return;
    }
    if (s.kind && s.enum) {
      ctx.addIssue({ code: 'custom', path: ['kind'], message: 'kind cannot be combined with enum' });
      return;
    }
    if (s.agentSetting !== undefined) {
      if (s.kind !== 'model') {
        ctx.addIssue({
          code: 'custom',
          path: ['agentSetting'],
          message: 'agentSetting is only valid when kind is "model"',
        });
        return;
      }
      if (Array.isArray(s.agentSetting)) {
        const dup = hasDuplicateValues(s.agentSetting);
        if (dup !== undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['agentSetting'],
            message: `duplicate agentSetting reference "${dup}"`,
          });
          return;
        }
      }
    }
    if (s.emptyLabel !== undefined && s.secret) {
      ctx.addIssue({
        code: 'custom',
        path: ['emptyLabel'],
        message: 'emptyLabel cannot be used on secret settings',
      });
      return;
    }
    if (s.enum) {
      const dup = hasDuplicateValues(s.enum);
      if (dup !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['enum'], message: `duplicate enum value "${dup}"` });
        return;
      }
      if (s.default !== undefined && !s.enum.includes(s.default)) {
        ctx.addIssue({
          code: 'custom',
          path: ['default'],
          message: `default value "${s.default}" is not in enum`,
        });
      }
    }
    validateEnumLabels(s.enum, s.enumLabels, ctx);
  });

function validateNumericSetting(
  s: { default?: number; min?: number; max?: number; enum?: number[]; enumLabels?: Record<string, LocalizedText> },
  ctx: z.RefinementCtx
): void {
  if (s.min !== undefined && s.max !== undefined && s.min > s.max) {
    ctx.addIssue({ code: 'custom', path: ['min'], message: `min (${s.min}) cannot exceed max (${s.max})` });
    return;
  }
  if (s.enum) {
    const dup = hasDuplicateValues(s.enum);
    if (dup !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['enum'], message: `duplicate enum value ${dup}` });
      return;
    }
    for (let i = 0; i < s.enum.length; i++) {
      const v = s.enum[i]!;
      if ((s.min !== undefined && v < s.min) || (s.max !== undefined && v > s.max)) {
        ctx.addIssue({ code: 'custom', path: ['enum', i], message: `enum value ${v} is out of [min, max] range` });
        return;
      }
    }
  }
  validateEnumLabels(s.enum, s.enumLabels, ctx);
  if (s.default === undefined) return;
  if (s.min !== undefined && s.default < s.min) {
    ctx.addIssue({ code: 'custom', path: ['default'], message: `default (${s.default}) is below min (${s.min})` });
  } else if (s.max !== undefined && s.default > s.max) {
    ctx.addIssue({ code: 'custom', path: ['default'], message: `default (${s.default}) exceeds max (${s.max})` });
  } else if (s.enum && !s.enum.includes(s.default)) {
    ctx.addIssue({ code: 'custom', path: ['default'], message: `default (${s.default}) is not in enum` });
  }
}

const NumberSettingSchema = z
  .object({
    ...SettingBaseFields,
    type: z.literal('number'),
    default: z.number().finite().optional(),
    min: z.number().finite().optional(),
    max: z.number().finite().optional(),
    enum: z.array(z.number().finite()).min(1).optional(),
    enumLabels: EnumLabelsSchema.optional(),
  })
  .strict()
  .superRefine(validateNumericSetting);

const IntegerSettingSchema = z
  .object({
    ...SettingBaseFields,
    type: z.literal('integer'),
    default: z.number().int().optional(),
    min: z.number().int().optional(),
    max: z.number().int().optional(),
    enum: z.array(z.number().int()).min(1).optional(),
    enumLabels: EnumLabelsSchema.optional(),
  })
  .strict()
  .superRefine(validateNumericSetting);

const BooleanSettingSchema = z
  .object({
    ...SettingBaseFields,
    type: z.literal('boolean'),
    default: z.boolean().optional(),
  })
  .strict();

function validateStringEnumDefault(
  s: { default?: string; enum?: string[] },
  ctx: z.RefinementCtx
): void {
  if (!s.enum) return;
  const dup = hasDuplicateValues(s.enum);
  if (dup !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['enum'], message: `duplicate enum value "${dup}"` });
    return;
  }
  if (s.default !== undefined && !s.enum.includes(s.default)) {
    ctx.addIssue({
      code: 'custom',
      path: ['default'],
      message: `default value "${s.default}" is not in enum`,
    });
  }
}

const StringListFieldSchema = z
  .object({
    ...ListFieldBaseFields,
    type: z.literal('string'),
    default: z.string().optional(),
    enum: z.array(z.string()).min(1).optional(),
  })
  .strict()
  .superRefine(validateStringEnumDefault);

const NumberListFieldSchema = z
  .object({
    ...ListFieldBaseFields,
    type: z.literal('number'),
    default: z.number().finite().optional(),
    min: z.number().finite().optional(),
    max: z.number().finite().optional(),
    enum: z.array(z.number().finite()).min(1).optional(),
  })
  .strict()
  .superRefine(validateNumericSetting);

const IntegerListFieldSchema = z
  .object({
    ...ListFieldBaseFields,
    type: z.literal('integer'),
    default: z.number().int().optional(),
    min: z.number().int().optional(),
    max: z.number().int().optional(),
    enum: z.array(z.number().int()).min(1).optional(),
  })
  .strict()
  .superRefine(validateNumericSetting);

const BooleanListFieldSchema = z
  .object({
    ...ListFieldBaseFields,
    type: z.literal('boolean'),
    default: z.boolean().optional(),
  })
  .strict();

const HostListFieldSchema = z
  .object({
    ...ListFieldBaseFields,
    type: z.literal('host'),
    default: z.string().optional(),
  })
  .strict()
  .superRefine((f, ctx) => {
    if (f.secret) {
      ctx.addIssue({ code: 'custom', path: ['secret'], message: 'host field cannot be secret' });
    }
  });

export const GatewayPluginListFieldSchema = z.discriminatedUnion('type', [
  StringListFieldSchema,
  NumberListFieldSchema,
  IntegerListFieldSchema,
  BooleanListFieldSchema,
  HostListFieldSchema,
]);

const ListSettingSchema = z
  .object({
    ...SettingBaseCommonFields,
    type: z.literal('list'),
    itemTitle: localizedTextSchema({ min: 1 }),
    keyField: z.string().regex(SETTING_KEY_RE, 'keyField must match /^[a-z][a-z0-9._-]{0,63}$/'),
    fields: z.array(GatewayPluginListFieldSchema).min(1),
  })
  .strict()
  .superRefine((s, ctx) => {
    const seen = new Set<string>();
    let keyFieldIdx = -1;
    for (let i = 0; i < s.fields.length; i++) {
      const field = s.fields[i]!;
      if (seen.has(field.key)) {
        ctx.addIssue({ code: 'custom', path: ['fields', i, 'key'], message: `duplicate field key "${field.key}"` });
        return;
      }
      seen.add(field.key);
      if (field.key === s.keyField) keyFieldIdx = i;
    }
    if (keyFieldIdx === -1) {
      ctx.addIssue({
        code: 'custom',
        path: ['keyField'],
        message: `keyField "${s.keyField}" is not declared in fields`,
      });
      return;
    }
    const keyDecl = s.fields[keyFieldIdx]!;
    if (keyDecl.type !== 'string') {
      ctx.addIssue({ code: 'custom', path: ['keyField'], message: 'keyField must reference a string field' });
      return;
    }
    if (keyDecl.secret) {
      ctx.addIssue({ code: 'custom', path: ['keyField'], message: 'keyField cannot reference a secret field' });
      return;
    }
    if (keyDecl.required === false) {
      ctx.addIssue({
        code: 'custom',
        path: ['fields', keyFieldIdx, 'required'],
        message: 'keyField field must be required',
      });
    }
  });

export const GatewayPluginSettingSchema = z.discriminatedUnion('type', [
  StringSettingSchema,
  NumberSettingSchema,
  IntegerSettingSchema,
  BooleanSettingSchema,
  ListSettingSchema,
]);

export const GatewayPluginCommandSchema = z
  .object({
    id: z.string().regex(COMMAND_ID_RE, 'command id must be lowercase dot-separated segments'),
    title: localizedTextSchema({ min: 1 }),
    description: localizedTextSchema({ min: 1 }).optional(),
  })
  .strict();

export const GatewayPluginViewSchema = z
  .object({
    id: z.string().regex(VIEW_ID_RE, 'view id must be lowercase dot-separated segments'),
    title: localizedTextSchema({ min: 1 }),
    place: z.enum(VIEW_PLACES),
    ui: z.number().int().min(1).optional(),
  })
  .strict();

export const GatewayPluginEntrySchema = z
  .object({
    id: z.string().regex(ENTRY_ID_RE, 'entry id must be lowercase dot-separated segments'),
    where: z.enum(ENTRY_WHERES),
    title: localizedTextSchema({ trim: true, min: 1, max: 80 }),
    icon: z
      .string()
      .regex(ENTRY_ICON_NAME_RE, 'icon must be a plain built-in icon name (no SVG, URL, or HTML)'),
    show: z.enum(ENTRY_SHOW_MODES),
    view: z.string().regex(VIEW_ID_RE, 'view id must be lowercase dot-separated segments').optional(),
    action: z.string().regex(ENTRY_ID_RE, 'action id must be lowercase dot-separated segments').optional(),
  })
  .strict()
  .superRefine((entry, ctx) => {
    const hasView = entry.view !== undefined;
    const hasAction = entry.action !== undefined;
    if (hasView === hasAction) {
      ctx.addIssue({
        code: 'custom',
        path: [hasView ? 'action' : 'view'],
        message: 'entry must specify exactly one of "view" or "action"',
      });
    }
  });

const ServiceIdSchema = z
  .string()
  .regex(SERVICE_ID_RE, 'must be lowercase dot-separated segments without whitespace');

function checkUniqueIds(
  items: readonly { readonly id: string }[],
  label: string,
  ctx: z.RefinementCtx
): void {
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i++) {
    const id = items[i]!.id;
    if (seen.has(id)) {
      ctx.addIssue({ code: 'custom', path: [i, 'id'], message: `duplicate ${label} "${id}"` });
      return;
    }
    seen.add(id);
  }
}

function checkUniqueStrings(
  items: readonly string[],
  label: string,
  ctx: z.RefinementCtx
): void {
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i++) {
    const value = items[i]!;
    if (seen.has(value)) {
      ctx.addIssue({ code: 'custom', path: [i], message: `duplicate ${label} "${value}"` });
      return;
    }
    seen.add(value);
  }
}

export const GatewayPluginServiceActionSchema = z
  .object({
    id: ServiceIdSchema,
    title: localizedTextSchema({ min: 1 }),
    effect: z.boolean(),
  })
  .strict();

const SessionActionIdSchema = z
  .string()
  .regex(SESSION_ACTION_ID_RE, 'session action id must be lowercase dot-separated segments');

export const GatewayPluginSessionActionSchema = z
  .object({
    id: SessionActionIdSchema,
    title: z.string().min(1),
    params: z.string().min(1).optional(),
  })
  .strict();

const ToolStringPropertySchema = z
  .object({
    type: z.literal('string'),
    description: z.string().min(1).optional(),
    enum: z
      .array(z.string())
      .min(1)
      .superRefine((items, ctx) => {
        const dup = hasDuplicateValues(items);
        if (dup !== undefined) {
          ctx.addIssue({ code: 'custom', message: `duplicate enum value "${dup}"` });
        }
      })
      .optional(),
  })
  .strict();

const ToolNumberPropertySchema = z
  .object({
    type: z.literal('number'),
    description: z.string().min(1).optional(),
    enum: z
      .array(z.number().finite())
      .min(1)
      .superRefine((items, ctx) => {
        const dup = hasDuplicateValues(items);
        if (dup !== undefined) {
          ctx.addIssue({ code: 'custom', message: `duplicate enum value ${dup}` });
        }
      })
      .optional(),
  })
  .strict();

const ToolIntegerPropertySchema = z
  .object({
    type: z.literal('integer'),
    description: z.string().min(1).optional(),
    enum: z
      .array(z.number().int())
      .min(1)
      .superRefine((items, ctx) => {
        const dup = hasDuplicateValues(items);
        if (dup !== undefined) {
          ctx.addIssue({ code: 'custom', message: `duplicate enum value ${dup}` });
        }
      })
      .optional(),
  })
  .strict();

const ToolBooleanPropertySchema = z
  .object({
    type: z.literal('boolean'),
    description: z.string().min(1).optional(),
    enum: z
      .array(z.boolean())
      .min(1)
      .superRefine((items, ctx) => {
        const dup = hasDuplicateValues(items);
        if (dup !== undefined) {
          ctx.addIssue({ code: 'custom', message: `duplicate enum value ${String(dup)}` });
        }
      })
      .optional(),
  })
  .strict();

export const GatewayPluginToolPropertySchema = z.discriminatedUnion('type', [
  ToolStringPropertySchema,
  ToolNumberPropertySchema,
  ToolIntegerPropertySchema,
  ToolBooleanPropertySchema,
]);

export const GatewayPluginToolInputSchema = z
  .object({
    type: z.literal('object'),
    properties: z.record(z.string().min(1), GatewayPluginToolPropertySchema).optional(),
    required: z
      .array(z.string().min(1))
      .superRefine((items, ctx) => checkUniqueStrings(items, 'required property', ctx))
      .optional(),
    additionalProperties: z.boolean().optional(),
  })
  .strict()
  .superRefine((schema, ctx) => {
    if (!schema.required) return;
    const props = schema.properties ?? {};
    for (let i = 0; i < schema.required.length; i++) {
      const req = schema.required[i]!;
      if (!(req in props)) {
        ctx.addIssue({
          code: 'custom',
          path: ['required', i],
          message: `required property "${req}" is not declared in properties`,
        });
        return;
      }
    }
  });

export const GatewayPluginToolSchema = z
  .object({
    name: z
      .string()
      .regex(PLUGIN_TOOL_NAME_RE, 'tool name must match /^[a-z][a-z0-9_]{0,63}$/'),
    description: z
      .string()
      .min(1, 'tool description must not be empty')
      .max(
        PLUGIN_TOOL_DESCRIPTION_MAX_CHARS,
        `tool description must be at most ${PLUGIN_TOOL_DESCRIPTION_MAX_CHARS} characters`
      )
      .refine((s) => s.trim().length > 0, 'tool description must not be blank'),
    action: SessionActionIdSchema,
    inputSchema: GatewayPluginToolInputSchema,
    scope: z.enum(['all', 'bound']).optional(),
  })
  .strict();

const PluginCliEnumValueSchema = z.union([z.string(), z.number().finite(), z.boolean()]);

function checkCliEnumMatchesType(
  values: readonly (string | number | boolean)[] | undefined,
  type: string,
  ctx: z.RefinementCtx
): void {
  if (!values) return;
  const baseType = type.endsWith('[]') ? type.slice(0, -2) : type;
  const seen = new Set<string>();
  for (let i = 0; i < values.length; i++) {
    const v = values[i]!;
    const key = `${typeof v}:${String(v)}`;
    if (seen.has(key)) {
      ctx.addIssue({ code: 'custom', path: ['enum', i], message: `duplicate enum value ${String(v)}` });
      return;
    }
    seen.add(key);
    const ok =
      baseType === 'string'
        ? typeof v === 'string'
        : baseType === 'number'
          ? typeof v === 'number' && Number.isFinite(v)
          : baseType === 'integer'
            ? typeof v === 'number' && Number.isInteger(v)
            : baseType === 'boolean'
              ? typeof v === 'boolean'
              : true;
    if (!ok) {
      ctx.addIssue({
        code: 'custom',
        path: ['enum', i],
        message: `enum value ${JSON.stringify(v)} does not match type "${type}"`,
      });
      return;
    }
  }
}

export const GatewayPluginCliArgSchema = z
  .object({
    name: z
      .string()
      .regex(PLUGIN_CLI_ARG_NAME_RE, 'CLI arg name must match /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/'),
    param: z
      .string()
      .regex(PLUGIN_CLI_ARG_NAME_RE, 'CLI arg param must match /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/')
      .optional(),
    type: z.enum(PLUGIN_CLI_ARG_TYPES).optional(),
    required: z.boolean().optional(),
    description: z.string().min(1).optional(),
    enum: z.array(PluginCliEnumValueSchema).min(1).optional(),
  })
  .strict()
  .superRefine((arg, ctx) => {
    checkCliEnumMatchesType(arg.enum, arg.type ?? 'string', ctx);
  });

export const GatewayPluginCliOptionSchema = z
  .object({
    name: z
      .string()
      .regex(PLUGIN_CLI_NAME_RE, 'CLI option name must match /^[a-z][a-z0-9-]{0,63}$/')
      .refine(
        (n) => !RESERVED_PLUGIN_CLI_OPTION_NAMES.has(n),
        'CLI option name is reserved (--help and --json are built in)'
      ),
    short: z
      .string()
      .regex(PLUGIN_CLI_SHORT_RE, 'CLI short option must be a single ASCII letter')
      .refine((s) => !RESERVED_PLUGIN_CLI_SHORTS.has(s), 'CLI short option -h is reserved for help')
      .optional(),
    param: z
      .string()
      .regex(PLUGIN_CLI_ARG_NAME_RE, 'CLI option param must match /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/')
      .optional(),
    type: z.enum(PLUGIN_CLI_OPTION_TYPES).optional(),
    required: z.boolean().optional(),
    description: z.string().min(1).optional(),
    enum: z.array(PluginCliEnumValueSchema).min(1).optional(),
  })
  .strict()
  .superRefine((opt, ctx) => {
    checkCliEnumMatchesType(opt.enum, opt.type ?? 'string', ctx);
  });

export const GatewayPluginCliSubcommandSchema = z
  .object({
    name: z
      .string()
      .regex(PLUGIN_CLI_NAME_RE, 'CLI subcommand name must match /^[a-z][a-z0-9-]{0,63}$/')
      .refine((n) => n !== 'help', 'CLI subcommand name "help" is reserved'),
    action: SessionActionIdSchema,
    description: z.string().min(1).optional(),
    args: z.array(GatewayPluginCliArgSchema).optional(),
    options: z.array(GatewayPluginCliOptionSchema).optional(),
  })
  .strict()
  .superRefine((sub, ctx) => {
    const seenArgNames = new Set<string>();
    const seenParamKeys = new Set<string>();
    let sawOptional = false;
    for (let i = 0; i < (sub.args ?? []).length; i++) {
      const a = sub.args![i]!;
      if (seenArgNames.has(a.name)) {
        ctx.addIssue({ code: 'custom', path: ['args', i, 'name'], message: `duplicate CLI arg "${a.name}"` });
        return;
      }
      seenArgNames.add(a.name);
      const req = a.required !== false;
      if (!req) {
        sawOptional = true;
      } else if (sawOptional) {
        ctx.addIssue({
          code: 'custom',
          path: ['args', i, 'required'],
          message: `required positional argument "${a.name}" cannot follow an optional argument`,
        });
        return;
      }
      const key = a.param ?? a.name;
      if (seenParamKeys.has(key)) {
        ctx.addIssue({ code: 'custom', path: ['args', i], message: `duplicate param key "${key}"` });
        return;
      }
      seenParamKeys.add(key);
    }

    const seenOptNames = new Set<string>();
    const seenShorts = new Set<string>();
    for (let i = 0; i < (sub.options ?? []).length; i++) {
      const o = sub.options![i]!;
      if (seenOptNames.has(o.name)) {
        ctx.addIssue({ code: 'custom', path: ['options', i, 'name'], message: `duplicate CLI option "--${o.name}"` });
        return;
      }
      seenOptNames.add(o.name);
      if (o.short) {
        if (seenShorts.has(o.short)) {
          ctx.addIssue({ code: 'custom', path: ['options', i, 'short'], message: `duplicate short option "-${o.short}"` });
          return;
        }
        seenShorts.add(o.short);
      }
      const key = o.param ?? o.name;
      if (seenParamKeys.has(key)) {
        ctx.addIssue({ code: 'custom', path: ['options', i], message: `duplicate param key "${key}"` });
        return;
      }
      seenParamKeys.add(key);
    }
  });

export const GatewayPluginCliSchema = z
  .object({
    name: z
      .string()
      .regex(PLUGIN_CLI_NAME_RE, 'CLI command name must match /^[a-z][a-z0-9-]{0,63}$/'),
    description: z.string().min(1).optional(),
    subcommands: z
      .array(GatewayPluginCliSubcommandSchema)
      .min(1, 'CLI must declare at least one subcommand')
      .superRefine((items, ctx) => {
        const seen = new Set<string>();
        for (let i = 0; i < items.length; i++) {
          const name = items[i]!.name;
          if (seen.has(name)) {
            ctx.addIssue({ code: 'custom', path: [i, 'name'], message: `duplicate CLI subcommand "${name}"` });
            return;
          }
          seen.add(name);
        }
      }),
  })
  .strict();

export const GatewayPluginServiceEventSchema = z
  .object({
    id: ServiceIdSchema,
    title: localizedTextSchema({ min: 1 }),
  })
  .strict();

export const GatewayPluginServiceProvideSchema = z
  .object({
    id: ServiceIdSchema,
    version: SemverSchema,
    title: localizedTextSchema({ min: 1 }),
    actions: z
      .array(GatewayPluginServiceActionSchema)
      .superRefine((items, ctx) => checkUniqueIds(items, 'service action id', ctx))
      .optional(),
    events: z
      .array(GatewayPluginServiceEventSchema)
      .superRefine((items, ctx) => checkUniqueIds(items, 'service event id', ctx))
      .optional(),
  })
  .strict();

export const GatewayPluginServiceUseSchema = z
  .object({
    id: ServiceIdSchema,
    version: GatewayVersionRangeSchema,
    optional: z.boolean().optional(),
    actions: z
      .array(ServiceIdSchema)
      .superRefine((items, ctx) => checkUniqueStrings(items, 'service action id', ctx))
      .optional(),
    events: z
      .array(ServiceIdSchema)
      .superRefine((items, ctx) => checkUniqueStrings(items, 'service event id', ctx))
      .optional(),
  })
  .strict();

export const GatewayPluginServicesSchema = z
  .object({
    provides: z
      .array(GatewayPluginServiceProvideSchema)
      .superRefine((items, ctx) => checkUniqueIds(items, 'provided service id', ctx))
      .optional(),
    uses: z
      .array(GatewayPluginServiceUseSchema)
      .superRefine((items, ctx) => checkUniqueIds(items, 'used service id', ctx))
      .optional(),
  })
  .strict();

const GatewayPluginSettingGroupSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, `setting group must be 1 to ${SETTING_GROUP_MAX_LENGTH} characters`)
      .max(SETTING_GROUP_MAX_LENGTH, `setting group must be 1 to ${SETTING_GROUP_MAX_LENGTH} characters`),
    collapsed: z.boolean().optional(),
  })
  .strict();

function validateSettingGroups(
  contributes: {
    readonly settings?: readonly { readonly group?: LocalizedText }[];
    readonly settingGroups?: readonly { readonly name: string; readonly collapsed?: boolean }[];
  },
  ctx: z.RefinementCtx
): void {
  if (!contributes.settingGroups || contributes.settingGroups.length === 0) return;
  const declaredGroups = new Set(
    (contributes.settings ?? []).map((s) =>
      s.group === undefined ? DEFAULT_SETTING_GROUP : defaultLocalizedText(s.group)
    )
  );
  for (let i = 0; i < contributes.settingGroups.length; i++) {
    const entry = contributes.settingGroups[i]!;
    if (!declaredGroups.has(entry.name)) {
      ctx.addIssue({
        code: 'custom',
        path: ['settingGroups', i, 'name'],
        message: `setting group "${entry.name}" does not match any declared setting group`,
      });
      return;
    }
  }
}

function validateModelAgentSettings(
  contributes: { readonly settings?: readonly GatewayPluginSetting[] },
  ctx: z.RefinementCtx
): void {
  const settings = contributes.settings;
  if (!settings || settings.length === 0) return;
  const byKey = new Map<string, GatewayPluginSetting>();
  for (const s of settings) byKey.set(s.key, s);

  for (let i = 0; i < settings.length; i++) {
    const s = settings[i]!;
    if (s.type !== 'string' || s.agentSetting === undefined) continue;
    const refs = Array.isArray(s.agentSetting) ? s.agentSetting : [s.agentSetting];
    const isList = Array.isArray(s.agentSetting);
    for (let j = 0; j < refs.length; j++) {
      const ref = refs[j]!;
      const path = isList ? ['settings', i, 'agentSetting', j] : ['settings', i, 'agentSetting'];
      if (ref === s.key) {
        ctx.addIssue({ code: 'custom', path, message: 'agentSetting cannot reference itself' });
        return;
      }
      const target = byKey.get(ref);
      if (!target) {
        ctx.addIssue({
          code: 'custom',
          path,
          message: `agentSetting "${ref}" does not match any declared setting`,
        });
        return;
      }
      if (target.type !== 'string' || target.kind !== 'agent') {
        ctx.addIssue({
          code: 'custom',
          path,
          message: `agentSetting "${ref}" must reference a string setting with kind "agent"`,
        });
        return;
      }
    }
  }
}

const ContributesSchema = z
  .object({
    settings: z
      .array(GatewayPluginSettingSchema)
      .superRefine((items, ctx) => {
        const seen = new Set<string>();
        for (let i = 0; i < items.length; i++) {
          const key = items[i]!.key;
          if (seen.has(key)) {
            ctx.addIssue({ code: 'custom', path: [i, 'key'], message: `duplicate setting key "${key}"` });
            return;
          }
          seen.add(key);
        }
      })
      .optional(),
    settingGroups: z
      .array(GatewayPluginSettingGroupSchema)
      .superRefine((items, ctx) => {
        const seen = new Set<string>();
        for (let i = 0; i < items.length; i++) {
          const name = items[i]!.name;
          if (seen.has(name)) {
            ctx.addIssue({ code: 'custom', path: [i, 'name'], message: `duplicate setting group "${name}"` });
            return;
          }
          seen.add(name);
        }
      })
      .optional(),
    commands: z
      .array(GatewayPluginCommandSchema)
      .superRefine((items, ctx) => {
        const seen = new Set<string>();
        for (let i = 0; i < items.length; i++) {
          const id = items[i]!.id;
          if (seen.has(id)) {
            ctx.addIssue({ code: 'custom', path: [i, 'id'], message: `duplicate command id "${id}"` });
            return;
          }
          seen.add(id);
        }
      })
      .optional(),
    views: z
      .array(GatewayPluginViewSchema)
      .superRefine((items, ctx) => checkUniqueIds(items, 'view id', ctx))
      .optional(),
    entries: z
      .array(GatewayPluginEntrySchema)
      .superRefine((items, ctx) => checkUniqueIds(items, 'entry id', ctx))
      .optional(),
    sessionActions: z
      .array(GatewayPluginSessionActionSchema)
      .superRefine((items, ctx) => checkUniqueIds(items, 'session action id', ctx))
      .optional(),
    tools: z
      .array(GatewayPluginToolSchema)
      .superRefine((items, ctx) => {
        const seen = new Set<string>();
        for (let i = 0; i < items.length; i++) {
          const name = items[i]!.name;
          if (seen.has(name)) {
            ctx.addIssue({ code: 'custom', path: [i, 'name'], message: `duplicate tool name "${name}"` });
            return;
          }
          seen.add(name);
        }
      })
      .optional(),
    cli: GatewayPluginCliSchema.optional(),
    topicSection: z.enum(MANAGED_TOPIC_SECTIONS).optional(),
    defaultInstructions: z.string().min(1).max(32_768).optional(),
  })
  .strict()
  .superRefine((contributes, ctx) => {
    validateSettingGroups(contributes, ctx);
    validateModelAgentSettings(contributes, ctx);
    const declaredActions = new Set((contributes.sessionActions ?? []).map((a) => a.id));
    if (contributes.tools && contributes.tools.length > 0) {
      for (let i = 0; i < contributes.tools.length; i++) {
        const tool = contributes.tools[i]!;
        if (!declaredActions.has(tool.action)) {
          ctx.addIssue({
            code: 'custom',
            path: ['tools', i, 'action'],
            message: `tool "${tool.name}" references undeclared session action "${tool.action}"`,
          });
          return;
        }
      }
    }
    if (contributes.cli) {
      for (let i = 0; i < contributes.cli.subcommands.length; i++) {
        const sub = contributes.cli.subcommands[i]!;
        if (!declaredActions.has(sub.action)) {
          ctx.addIssue({
            code: 'custom',
            path: ['cli', 'subcommands', i, 'action'],
            message: `CLI subcommand "${sub.name}" references undeclared session action "${sub.action}"`,
          });
          return;
        }
      }
    }
    if (contributes.entries && contributes.entries.length > 0) {
      const declaredViews = new Map((contributes.views ?? []).map((v) => [v.id, v.place]));
      for (let i = 0; i < contributes.entries.length; i++) {
        const entry = contributes.entries[i]!;
        if (entry.view === undefined) continue;
        const place = declaredViews.get(entry.view);
        if (place === undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['entries', i, 'view'],
            message: `entry "${entry.id}" references undeclared view "${entry.view}"`,
          });
          return;
        }
        if (place === 'side' && entry.where !== 'activity') {
          ctx.addIssue({
            code: 'custom',
            path: ['entries', i, 'where'],
            message: `entry "${entry.id}" opens side view "${entry.view}", which only an "activity" entry can show`,
          });
          return;
        }
      }
    }
  });

const ApiVersionFieldSchema = z
  .number()
  .int()
  .positive()
  .refine(
    (v) => v === SUPPORTED_GATEWAY_PLUGIN_API_VERSION,
    `unsupported apiVersion (only ${SUPPORTED_GATEWAY_PLUGIN_API_VERSION} is supported)`
  );

const EnginesFieldSchema = z
  .object({
    fleetherd: GatewayVersionRangeSchema,
  })
  .strict();

export const GatewayPluginManifestSchema = z
  .object({
    id: z
      .string()
      .regex(PLUGIN_ID_RE, 'plugin id must match /^[a-z][a-z0-9-]{1,40}$/')
      .refine((id) => !RESERVED_PLUGIN_IDS.has(id), 'plugin id collides with a built-in plugin'),
    name: localizedTextSchema({ min: 1 }),
    description: localizedTextSchema({
      trim: true,
      min: 1,
      max: PLUGIN_DESCRIPTION_MAX_LENGTH,
      lengthMessage: `plugin description must be 1-${PLUGIN_DESCRIPTION_MAX_LENGTH} characters`,
    }).optional(),
    version: SemverSchema,
    apiVersion: ApiVersionFieldSchema,
    engines: EnginesFieldSchema.optional(),
    entry: EntrySchema,
    activation: ActivationSchema.optional(),
    capabilities: CapabilitiesSchema.optional(),
    contributes: ContributesSchema.optional(),
    services: GatewayPluginServicesSchema.optional(),
  })
  .strict();

export type GatewayPluginManifest = z.infer<typeof GatewayPluginManifestSchema>;
export type GatewayPluginSetting = z.infer<typeof GatewayPluginSettingSchema>;
export type GatewayPluginSettingGroupDecl = z.infer<typeof GatewayPluginSettingGroupSchema>;
export type GatewayPluginListField = z.infer<typeof GatewayPluginListFieldSchema>;
export type GatewayPluginListSetting = z.infer<typeof ListSettingSchema>;
export type GatewayPluginCommand = z.infer<typeof GatewayPluginCommandSchema>;
export type GatewayPluginView = z.infer<typeof GatewayPluginViewSchema>;
export type GatewayPluginEntry = z.infer<typeof GatewayPluginEntrySchema>;
export type GatewayPluginEntryWhere = (typeof ENTRY_WHERES)[number];
export type GatewayPluginEntryShow = (typeof ENTRY_SHOW_MODES)[number];
export type GatewayPluginSessionAction = z.infer<typeof GatewayPluginSessionActionSchema>;
export type GatewayPluginTool = z.infer<typeof GatewayPluginToolSchema>;
export type GatewayPluginCliArg = z.infer<typeof GatewayPluginCliArgSchema>;
export type GatewayPluginCliOption = z.infer<typeof GatewayPluginCliOptionSchema>;
export type GatewayPluginCliSubcommand = z.infer<typeof GatewayPluginCliSubcommandSchema>;
export type GatewayPluginCli = z.infer<typeof GatewayPluginCliSchema>;
export type GatewayPluginServiceAction = z.infer<typeof GatewayPluginServiceActionSchema>;
export type GatewayPluginServiceEvent = z.infer<typeof GatewayPluginServiceEventSchema>;
export type GatewayPluginServiceProvide = z.infer<typeof GatewayPluginServiceProvideSchema>;
export type GatewayPluginServiceUse = z.infer<typeof GatewayPluginServiceUseSchema>;
export type GatewayPluginServices = z.infer<typeof GatewayPluginServicesSchema>;

export interface ValidatedGatewayPlugin {
  readonly id: string;
  /** Canonical realpath of the plugin directory. */
  readonly dir: string;
  /** Canonical realpath of the declared entry file. */
  readonly entryPath: string;
  readonly manifest: GatewayPluginManifest;
}

export type GatewayPluginValidationResult =
  | { readonly ok: true; readonly plugin: ValidatedGatewayPlugin }
  | { readonly ok: false; readonly dir: string; readonly reason: string; readonly pluginId?: string };

function formatZodIssue(issue: z.ZodIssue | undefined, fallback: string): string {
  const at = issue?.path.length ? `${issue.path.join('.')}: ` : '';
  return `${at}${issue?.message ?? fallback}`;
}

function parseGatewayPluginManifestDetailed(
  raw: unknown
):
  | { ok: true; manifest: GatewayPluginManifest }
  | { ok: false; error: string; unrecognizedKeys: boolean } {
  const parsed = GatewayPluginManifestSchema.safeParse(raw);
  if (parsed.success) return { ok: true, manifest: parsed.data };
  const issue = parsed.error.issues[0];
  return {
    ok: false,
    error: formatZodIssue(issue, 'invalid gateway plugin manifest'),
    unrecognizedKeys: issue?.code === 'unrecognized_keys',
  };
}

export function parseGatewayPluginManifest(
  raw: unknown
): { ok: true; manifest: GatewayPluginManifest } | { ok: false; error: string } {
  const parsed = parseGatewayPluginManifestDetailed(raw);
  return parsed.ok ? { ok: true, manifest: parsed.manifest } : { ok: false, error: parsed.error };
}

function makeManifestFailure(
  pluginDir: string,
  reason: string,
  pluginId?: string
): Extract<GatewayPluginValidationResult, { ok: false }> {
  return { ok: false, dir: pluginDir, ...(pluginId ? { pluginId } : {}), reason };
}

function checkManifestApiVersion(
  record: Record<string, unknown>,
  pluginDir: string,
  pluginId?: string
): Extract<GatewayPluginValidationResult, { ok: false }> | undefined {
  const apiParsed = ApiVersionFieldSchema.safeParse(record.apiVersion);
  if (apiParsed.success) return undefined;
  const message = apiParsed.error.issues[0]?.message ?? 'invalid apiVersion';
  return makeManifestFailure(pluginDir, `apiVersion: ${message}`, pluginId);
}

function checkManifestEngines(
  engines: unknown,
  pluginDir: string,
  gatewayVersion: string,
  pluginId?: string
): Extract<GatewayPluginValidationResult, { ok: false }> | undefined {
  const enginesParsed = EnginesFieldSchema.safeParse(engines);
  if (!enginesParsed.success) {
    const issue = enginesParsed.error.issues[0];
    const sub = issue?.path.length ? `.${issue.path.join('.')}` : '';
    return makeManifestFailure(pluginDir, `engines${sub}: ${issue?.message ?? 'invalid engines'}`, pluginId);
  }
  const requiredRange = enginesParsed.data.fleetherd;
  if (!satisfiesGatewayVersionRange(gatewayVersion, requiredRange)) {
    return makeManifestFailure(
      pluginDir,
      `engines.fleetherd: requires fleetherd "${requiredRange}", current gateway is "${gatewayVersion}"`,
      pluginId
    );
  }
  return undefined;
}

function checkManifestCompatibility(
  raw: unknown,
  pluginDir: string,
  gatewayVersion: string
): { failure?: Extract<GatewayPluginValidationResult, { ok: false }>; hasEngines: boolean; pluginId?: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { hasEngines: false };
  }
  const record = raw as Record<string, unknown>;
  const pluginId =
    typeof record.id === 'string' && PLUGIN_ID_RE.test(record.id) ? record.id : undefined;
  const hasEngines = 'engines' in record && record.engines !== undefined;

  const apiFailure = checkManifestApiVersion(record, pluginDir, pluginId);
  if (apiFailure) return { hasEngines, pluginId, failure: apiFailure };

  if (hasEngines) {
    const enginesFailure = checkManifestEngines(record.engines, pluginDir, gatewayVersion, pluginId);
    if (enginesFailure) return { hasEngines: true, pluginId, failure: enginesFailure };
  }

  return { hasEngines, pluginId };
}

function expandTilde(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function resolvePluginDir(pluginDir: string): string {
  const resolved = path.resolve(expandTilde(pluginDir));
  let realDir: string;
  try {
    realDir = fs.realpathSync(resolved);
  } catch (e) {
    throw new Error(`plugin directory not accessible (${resolved}): ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!fs.statSync(realDir).isDirectory()) {
    throw new Error(`plugin path is not a directory: ${resolved}`);
  }
  return realDir;
}

function readGatewayManifestFile(realDir: string): unknown {
  let realManifest: string;
  try {
    realManifest = resolveContainedFile(realDir, GATEWAY_PLUGIN_MANIFEST_FILENAME);
  } catch (e) {
    throw new Error(`${GATEWAY_PLUGIN_MANIFEST_FILENAME}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!isPathWithin(realManifest, realDir)) {
    throw new Error(`${GATEWAY_PLUGIN_MANIFEST_FILENAME}: resolves outside plugin directory`);
  }
  try {
    return JSON.parse(fs.readFileSync(realManifest, 'utf8')) as unknown;
  } catch (e) {
    throw new Error(
      `${GATEWAY_PLUGIN_MANIFEST_FILENAME}: failed to parse JSON: ${e instanceof Error ? e.message : String(e)}`
    );
  }
}

export function validateGatewayPluginDir(
  pluginDir: string,
  gatewayVersion: string,
  seenIds?: ReadonlySet<string>
): GatewayPluginValidationResult {
  try {
    const realDir = resolvePluginDir(pluginDir);
    const raw = readGatewayManifestFile(realDir);
    const compat = checkManifestCompatibility(raw, pluginDir, gatewayVersion);
    if (compat.failure) return compat.failure;

    const parsed = parseGatewayPluginManifestDetailed(raw);
    if (!parsed.ok) {
      const hint =
        !compat.hasEngines && parsed.unrecognizedKeys
          ? ' (this plugin may require a newer version of fleetherd)'
          : '';
      return {
        ok: false,
        dir: pluginDir,
        ...(compat.pluginId ? { pluginId: compat.pluginId } : {}),
        reason: `${parsed.error}${hint}`,
      };
    }
    const { manifest } = parsed;
    if (seenIds?.has(manifest.id)) {
      return {
        ok: false,
        dir: pluginDir,
        pluginId: manifest.id,
        reason: `id: duplicate plugin id "${manifest.id}"`,
      };
    }
    let entryPath: string;
    try {
      entryPath = resolveContainedFile(realDir, manifest.entry.path);
    } catch (e) {
      return {
        ok: false,
        dir: pluginDir,
        pluginId: manifest.id,
        reason: `entry.path: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
    return {
      ok: true,
      plugin: {
        id: manifest.id,
        dir: realDir,
        entryPath,
        manifest,
      },
    };
  } catch (e) {
    return {
      ok: false,
      dir: pluginDir,
      reason: e instanceof Error ? e.message : String(e),
    };
  }
}

export function validateGatewayPluginDirs(
  pluginDirs: readonly string[],
  gatewayVersion: string
): GatewayPluginValidationResult[] {
  const results: GatewayPluginValidationResult[] = [];
  const seenIds = new Set<string>();
  for (const dir of pluginDirs) {
    const result = validateGatewayPluginDir(dir, gatewayVersion, seenIds);
    if (result.ok) {
      seenIds.add(result.plugin.id);
    }
    results.push(result);
  }
  return results;
}
