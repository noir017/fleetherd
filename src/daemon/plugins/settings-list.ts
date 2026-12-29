import type {
  GatewayPluginListField,
  GatewayPluginListSetting,
} from './manifest.js';

export const MAX_LIST_SETTING_ITEMS = 50;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface ListValidationError {
  readonly key: string;
  readonly reason: string;
}

export type ListItemIssueKind =
  | 'missing_host'
  | 'missing_env'
  | 'invalid_value'
  | 'unknown_field'
  | 'missing_required'
  | 'duplicate_key';

export interface PluginSettingListItemIssue {
  readonly field?: string;
  readonly kind: ListItemIssueKind;
  readonly message: string;
}

export interface PluginSettingListSecretCell {
  readonly secretState: 'unset' | 'missing_env' | 'set';
  readonly envVar?: string;
}

export interface PluginSettingListRowView {
  readonly values: Record<string, string | number | boolean>;
  readonly secrets: Record<string, PluginSettingListSecretCell>;
  readonly issues?: readonly PluginSettingListItemIssue[];
}

export interface ListViewBuildResult {
  readonly isDefault: boolean;
  readonly listItems: readonly PluginSettingListRowView[];
  readonly invalidStored?: boolean;
  readonly invalidReason?: string;
}

export interface SecretRefHelpers {
  readonly isPlainObject: (value: unknown) => value is Record<string, unknown>;
  readonly isSecretEnvRef: (value: unknown) => value is { readonly $env: string };
  readonly validateSecretRef: (value: unknown) => string | undefined;
}

function emptyDict<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

function validateNumericBounds(
  decl: { min?: number; max?: number; enum?: number[] },
  value: number
): string | undefined {
  if (decl.min !== undefined && value < decl.min) return `must be >= ${decl.min}`;
  if (decl.max !== undefined && value > decl.max) return `must be <= ${decl.max}`;
  if (decl.enum && !decl.enum.includes(value)) return `must be one of: ${decl.enum.join(', ')}`;
  return undefined;
}

export function validateListFieldScalar(
  field: GatewayPluginListField,
  value: unknown,
  knownHosts?: ReadonlySet<string>
): string | undefined {
  switch (field.type) {
    case 'string':
      if (typeof value !== 'string') return 'expected string';
      if (field.enum && !field.enum.includes(value)) {
        return `must be one of: ${field.enum.join(', ')}`;
      }
      return undefined;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) return 'expected finite number';
      return validateNumericBounds(field, value);
    case 'integer':
      if (typeof value !== 'number' || !Number.isInteger(value)) return 'expected integer';
      return validateNumericBounds(field, value);
    case 'boolean':
      return typeof value === 'boolean' ? undefined : 'expected boolean';
    case 'host':
      if (typeof value !== 'string') return 'expected host string';
      if (value.length > 0 && knownHosts !== undefined && !knownHosts.has(value)) {
        return `unknown host "${value}"`;
      }
      return undefined;
    default: {
      const _exhaustive: never = field;
      return `unsupported field type "${String((_exhaustive as { type?: unknown }).type)}"`;
    }
  }
}

function isMissingRequiredValue(field: GatewayPluginListField, isKeyField: boolean, raw: unknown): boolean {
  if (raw === undefined || raw === null) return true;
  if (typeof raw === 'string') {
    return isKeyField ? raw.trim().length === 0 : raw.length === 0;
  }
  return false;
}

function validateListItem(
  decl: GatewayPluginListSetting,
  index: number,
  rawItem: unknown,
  fieldMap: ReadonlyMap<string, GatewayPluginListField>,
  seenKeys: Set<string>,
  knownHosts: ReadonlySet<string> | undefined,
  helpers: SecretRefHelpers
): ListValidationError[] {
  const prefix = `${decl.key}[${index}]`;
  if (!helpers.isPlainObject(rawItem)) {
    return [{ key: prefix, reason: 'expected object' }];
  }

  const errors: ListValidationError[] = [];
  for (const k of Object.keys(rawItem)) {
    if (FORBIDDEN_KEYS.has(k) || !fieldMap.has(k)) {
      errors.push({ key: `${prefix}.${k}`, reason: 'undeclared field' });
    }
  }

  for (const field of decl.fields) {
    const isKeyField = field.key === decl.keyField;
    const isRequired = isKeyField || field.required === true;
    const hasField = Object.prototype.hasOwnProperty.call(rawItem, field.key);
    const raw = hasField ? rawItem[field.key] : undefined;

    if (!hasField || raw === undefined) {
      if (isRequired) errors.push({ key: `${prefix}.${field.key}`, reason: 'required field is missing' });
      continue;
    }

    if (isRequired && isMissingRequiredValue(field, isKeyField, raw)) {
      errors.push({ key: `${prefix}.${field.key}`, reason: 'required field is missing' });
      continue;
    }

    const err = field.secret
      ? helpers.validateSecretRef(raw)
      : validateListFieldScalar(field, raw, knownHosts);
    if (err !== undefined) {
      errors.push({ key: `${prefix}.${field.key}`, reason: err });
      continue;
    }

    if (isKeyField && typeof raw === 'string') {
      if (seenKeys.has(raw)) {
        errors.push({ key: `${prefix}.${field.key}`, reason: `duplicate ${field.key} "${raw}"` });
      } else {
        seenKeys.add(raw);
      }
    }
  }

  return errors;
}

export function validateListSettingValue(
  decl: GatewayPluginListSetting,
  value: unknown,
  helpers: SecretRefHelpers,
  options?: { readonly knownHosts?: ReadonlySet<string> }
): ListValidationError[] {
  if (!Array.isArray(value)) {
    return [{ key: decl.key, reason: 'expected array' }];
  }
  if (value.length > MAX_LIST_SETTING_ITEMS) {
    return [{ key: decl.key, reason: `must have at most ${MAX_LIST_SETTING_ITEMS} items` }];
  }
  const fieldMap = new Map<string, GatewayPluginListField>();
  for (const field of decl.fields) {
    if (!FORBIDDEN_KEYS.has(field.key)) fieldMap.set(field.key, field);
  }
  const seenKeys = new Set<string>();
  const errors: ListValidationError[] = [];
  for (let i = 0; i < value.length; i++) {
    errors.push(
      ...validateListItem(decl, i, value[i], fieldMap, seenKeys, options?.knownHosts, helpers)
    );
  }
  return errors;
}

function buildRowSecretCell(
  field: GatewayPluginListField,
  hasField: boolean,
  raw: unknown,
  env: NodeJS.ProcessEnv,
  addSecret: (value: string) => void,
  helpers: SecretRefHelpers,
  issues: PluginSettingListItemIssue[]
): PluginSettingListSecretCell {
  if (!hasField || raw === undefined) {
    if (field.required) {
      issues.push({ field: field.key, kind: 'missing_required', message: 'required field is missing' });
    }
    return { secretState: 'unset' };
  }
  const err = helpers.validateSecretRef(raw);
  if (err !== undefined) {
    issues.push({ field: field.key, kind: 'invalid_value', message: err });
    return { secretState: 'unset' };
  }
  const envVar = (raw as { readonly $env: string }).$env;
  const resolved = env[envVar];
  const isSet = resolved !== undefined && resolved.length > 0;
  if (isSet) {
    addSecret(resolved);
    return { secretState: 'set', envVar };
  }
  issues.push({
    field: field.key,
    kind: 'missing_env',
    message: `environment variable "${envVar}" is not set`,
  });
  return { secretState: 'missing_env', envVar };
}

function buildRowScalarCell(
  field: GatewayPluginListField,
  isKeyField: boolean,
  hasField: boolean,
  raw: unknown,
  knownHosts: ReadonlySet<string>,
  values: Record<string, string | number | boolean>,
  issues: PluginSettingListItemIssue[]
): void {
  const isRequired = isKeyField || field.required === true;
  if (!hasField || raw === undefined) {
    if (field.default !== undefined) values[field.key] = field.default;
    else if (isRequired) {
      issues.push({ field: field.key, kind: 'missing_required', message: 'required field is missing' });
    }
    return;
  }
  if (isRequired && isMissingRequiredValue(field, isKeyField, raw)) {
    if (typeof raw === 'string') values[field.key] = raw;
    issues.push({ field: field.key, kind: 'missing_required', message: 'required field is missing' });
    return;
  }
  const err = validateListFieldScalar(field, raw);
  if (err !== undefined) {
    if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') {
      values[field.key] = raw;
    }
    issues.push({ field: field.key, kind: 'invalid_value', message: err });
    return;
  }
  values[field.key] = raw as string | number | boolean;
  if (field.type === 'host' && typeof raw === 'string' && raw.length > 0 && !knownHosts.has(raw)) {
    issues.push({
      field: field.key,
      kind: 'missing_host',
      message: `host "${raw}" is no longer in config.yaml`,
    });
  }
}

function buildListRowView(
  decl: GatewayPluginListSetting,
  rawItem: unknown,
  fieldMap: ReadonlyMap<string, GatewayPluginListField>,
  seenKeys: Set<string>,
  env: NodeJS.ProcessEnv,
  knownHosts: ReadonlySet<string>,
  addSecret: (value: string) => void,
  helpers: SecretRefHelpers
): { readonly row: PluginSettingListRowView; readonly structuralIssue?: string } {
  const values = emptyDict<string | number | boolean>();
  const secrets = emptyDict<PluginSettingListSecretCell>();
  const issues: PluginSettingListItemIssue[] = [];

  if (!helpers.isPlainObject(rawItem)) {
    issues.push({ kind: 'invalid_value', message: 'expected object' });
    return { row: { values, secrets, issues }, structuralIssue: 'expected object' };
  }

  for (const k of Object.keys(rawItem)) {
    if (FORBIDDEN_KEYS.has(k) || !fieldMap.has(k)) {
      issues.push({ field: k, kind: 'unknown_field', message: `unknown stored field "${k}"` });
    }
  }

  for (const field of decl.fields) {
    const hasField = Object.prototype.hasOwnProperty.call(rawItem, field.key);
    const raw = hasField ? rawItem[field.key] : undefined;
    if (field.secret) {
      secrets[field.key] = buildRowSecretCell(field, hasField, raw, env, addSecret, helpers, issues);
      continue;
    }
    const isKeyField = field.key === decl.keyField;
    buildRowScalarCell(field, isKeyField, hasField, raw, knownHosts, values, issues);
    if (isKeyField && typeof raw === 'string' && raw.trim().length > 0) {
      if (seenKeys.has(raw)) {
        issues.push({
          field: field.key,
          kind: 'duplicate_key',
          message: `duplicate ${field.key} "${raw}"`,
        });
      } else {
        seenKeys.add(raw);
      }
    }
  }

  const firstStructural = issues.find(
    (issue) => issue.kind !== 'missing_host' && issue.kind !== 'missing_env'
  );
  return {
    row: {
      values,
      secrets,
      ...(issues.length > 0 ? { issues } : {}),
    },
    ...(firstStructural ? { structuralIssue: firstStructural.message } : {}),
  };
}

export function buildListView(
  decl: GatewayPluginListSetting,
  stored: unknown,
  hasStored: boolean,
  env: NodeJS.ProcessEnv,
  knownHosts: ReadonlySet<string>,
  addSecret: (value: string) => void,
  helpers: SecretRefHelpers
): ListViewBuildResult {
  if (!hasStored) {
    return { isDefault: true, listItems: [] };
  }
  if (!Array.isArray(stored)) {
    return {
      isDefault: true,
      listItems: [],
      invalidStored: true,
      invalidReason: 'expected array',
    };
  }
  const fieldMap = new Map<string, GatewayPluginListField>();
  for (const field of decl.fields) {
    if (!FORBIDDEN_KEYS.has(field.key)) fieldMap.set(field.key, field);
  }
  const seenKeys = new Set<string>();
  const listItems: PluginSettingListRowView[] = [];
  let firstInvalid: string | undefined;

  if (stored.length > MAX_LIST_SETTING_ITEMS) {
    firstInvalid = `must have at most ${MAX_LIST_SETTING_ITEMS} items`;
  }

  for (let i = 0; i < stored.length; i++) {
    const built = buildListRowView(decl, stored[i], fieldMap, seenKeys, env, knownHosts, addSecret, helpers);
    listItems.push(built.row);
    if (firstInvalid === undefined && built.structuralIssue !== undefined) {
      firstInvalid = `${decl.key}[${i}]: ${built.structuralIssue}`;
    }
  }

  return {
    isDefault: false,
    listItems,
    ...(firstInvalid !== undefined ? { invalidStored: true, invalidReason: firstInvalid } : {}),
  };
}

export function resolveListValues(
  decl: GatewayPluginListSetting,
  stored: unknown,
  hasStored: boolean,
  env: NodeJS.ProcessEnv,
  addSecret: (value: string) => void,
  secretValues: string[],
  helpers: SecretRefHelpers
): Record<string, unknown>[] {
  if (!hasStored || !Array.isArray(stored)) return [];
  const resolved: Record<string, unknown>[] = [];
  for (const rawItem of stored) {
    if (!helpers.isPlainObject(rawItem)) continue;
    const out = emptyDict<unknown>();
    for (const field of decl.fields) {
      const hasField = Object.prototype.hasOwnProperty.call(rawItem, field.key);
      const raw = hasField ? rawItem[field.key] : undefined;
      if (field.secret) {
        if (!hasField || helpers.validateSecretRef(raw) !== undefined) continue;
        const envVal = env[(raw as { readonly $env: string }).$env];
        if (envVal === undefined || envVal.length === 0) continue;
        addSecret(envVal);
        secretValues.push(envVal);
        out[field.key] = envVal;
        continue;
      }
      if (hasField && validateListFieldScalar(field, raw) === undefined) {
        out[field.key] = raw;
      } else if (field.default !== undefined) {
        out[field.key] = field.default;
      }
    }
    resolved.push(out);
  }
  return resolved;
}

export function cloneStoredListValue(
  value: readonly unknown[],
  helpers: SecretRefHelpers
): unknown[] {
  return value.map((item) => {
    if (!helpers.isPlainObject(item)) return item;
    const copy = emptyDict<unknown>();
    for (const key of Object.keys(item)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      const v = item[key];
      copy[key] = helpers.isSecretEnvRef(v) ? { $env: v.$env } : v;
    }
    return copy;
  });
}
