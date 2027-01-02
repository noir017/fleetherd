import crypto from 'node:crypto';
import path from 'node:path';
import { secrets } from '../../config/redact.js';
import { defaultLocalizedText, type LocalizedText } from '../../core/localized-text.js';
import { StateFile } from '../../platform/state-file.js';
import {
  DEFAULT_SETTING_GROUP,
  type GatewayPluginManifest,
  type GatewayPluginSetting,
} from './manifest.js';
import { PROTOCOL_TIMEOUTS_MS } from './protocol.js';
import { sanitizePluginReason } from './restart.js';
import {
  buildListView,
  cloneStoredListValue,
  MAX_LIST_SETTING_ITEMS,
  resolveListValues,
  validateListSettingValue,
  type ListItemIssueKind,
  type PluginSettingListItemIssue,
  type PluginSettingListRowView,
  type PluginSettingListSecretCell,
  type SecretRefHelpers,
} from './settings-list.js';

export {
  MAX_LIST_SETTING_ITEMS,
  validateListSettingValue,
  type ListItemIssueKind,
  type PluginSettingListItemIssue,
  type PluginSettingListRowView,
  type PluginSettingListSecretCell,
};

export const PLUGIN_SETTINGS_FILENAME = 'plugin-settings.json';
export const SETTINGS_METHODS = {
  changed: 'settings.changed',
} as const;
export const SECRET_ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;

const FILE_VERSION = 1;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface SecretEnvRef {
  readonly $env: string;
}

export type PluginSettingSecretState = 'unset' | 'missing_env' | 'set';

export interface PluginSettingViewItem {
  readonly key: string;
  readonly declaration: GatewayPluginSetting;
  readonly group: LocalizedText;
  readonly isDefault: boolean;
  readonly secret: boolean;
  readonly value?: unknown;
  readonly listItems?: readonly PluginSettingListRowView[];
  readonly secretState?: PluginSettingSecretState;
  readonly envVar?: string;
  readonly invalidStored?: boolean;
  readonly invalidReason?: string;
}

export interface PluginSettingGroupView {
  readonly name: LocalizedText;
  readonly items: readonly PluginSettingViewItem[];
  readonly collapsed?: boolean;
}

export interface PluginSettingsView {
  readonly pluginId: string;
  readonly revision: number;
  readonly items: readonly PluginSettingViewItem[];
  readonly groups: readonly PluginSettingGroupView[];
  readonly unknownStoredKeys: readonly string[];
  readonly hosts: readonly string[];
}

export interface PluginSettingsUpdateInput {
  readonly revision: number;
  readonly set?: Record<string, unknown>;
  readonly unset?: readonly string[];
}

export interface PluginSettingValidationError {
  readonly key: string;
  readonly reason: string;
}

export type SettingsChangedDeliveryResult =
  | { readonly outcome: 'applied' }
  | { readonly outcome: 'rejected'; readonly errorMessage: string }
  | { readonly outcome: 'unsupported' }
  | { readonly outcome: 'not_running' }
  | { readonly outcome: 'disconnected' }
  | { readonly outcome: 'timeout' }
  | { readonly outcome: 'error'; readonly errorMessage: string };

export type PluginSettingsUpdateResult =
  | {
      readonly ok: true;
      readonly status: 'applied';
      readonly revision: number;
      readonly message: string;
    }
  | {
      readonly ok: true;
      readonly status: 'saved_restart_required';
      readonly reason: 'unsupported' | 'not_running' | 'disconnected';
      readonly revision: number;
      readonly message: string;
    }
  | {
      readonly ok: true;
      readonly status: 'saved_unconfirmed';
      readonly reason: 'timeout' | 'error';
      readonly revision: number;
      readonly message: string;
    }
  | {
      readonly ok: false;
      readonly code: 'unknown_plugin';
      readonly message: string;
    }
  | {
      readonly ok: false;
      readonly code: 'revision_mismatch';
      readonly currentRevision: number;
      readonly message: string;
    }
  | {
      readonly ok: false;
      readonly code: 'validation_failed';
      readonly revision: number;
      readonly errors: readonly PluginSettingValidationError[];
      readonly message: string;
    }
  | {
      readonly ok: false;
      readonly code: 'plugin_rejected';
      readonly status: 'rejected_by_plugin';
      readonly revision: number;
      readonly pluginError: string;
      readonly message: string;
    };

export interface PluginSettingsStoreOptions {
  readonly baseDir: string;
  readonly getEnv?: () => NodeJS.ProcessEnv;
  readonly getHosts?: () => readonly string[];
  readonly redact?: (text: string) => string;
  readonly addSecret?: (value: string) => void;
  readonly onLog?: (message: string) => void;
  readonly applyTimeoutMs?: number;
  readonly deliverChanged?: (
    pluginId: string,
    params: { readonly revision: number; readonly values: Record<string, unknown> },
    timeoutMs: number
  ) => Promise<SettingsChangedDeliveryResult>;
  readonly onValuesChanged?: (pluginId: string) => void;
}

interface StoredPluginRecord {
  revision: number;
  values: Record<string, unknown>;
}

interface ResolvedPluginValues {
  readonly values: Record<string, unknown>;
  readonly secretValues: readonly string[];
}

export type SettingTypeValidator<T extends GatewayPluginSetting = GatewayPluginSetting> = (
  decl: T,
  value: unknown
) => string | undefined;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function emptyDict<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

function validateStringValue(
  decl: Extract<GatewayPluginSetting, { type: 'string' }>,
  value: unknown
): string | undefined {
  if (typeof value !== 'string') return 'expected string';
  if (decl.enum && !decl.enum.includes(value)) {
    return `must be one of: ${decl.enum.join(', ')}`;
  }
  return undefined;
}

function validateNumericBounds(
  decl: { min?: number; max?: number; enum?: number[] },
  value: number
): string | undefined {
  if (decl.min !== undefined && value < decl.min) return `must be >= ${decl.min}`;
  if (decl.max !== undefined && value > decl.max) return `must be <= ${decl.max}`;
  if (decl.enum && !decl.enum.includes(value)) {
    return `must be one of: ${decl.enum.join(', ')}`;
  }
  return undefined;
}

function validateNumberValue(
  decl: Extract<GatewayPluginSetting, { type: 'number' }>,
  value: unknown
): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'expected finite number';
  return validateNumericBounds(decl, value);
}

function validateIntegerValue(
  decl: Extract<GatewayPluginSetting, { type: 'integer' }>,
  value: unknown
): string | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value)) return 'expected integer';
  return validateNumericBounds(decl, value);
}

function validateBooleanValue(
  _decl: Extract<GatewayPluginSetting, { type: 'boolean' }>,
  value: unknown
): string | undefined {
  return typeof value === 'boolean' ? undefined : 'expected boolean';
}

const SETTING_TYPE_VALIDATORS: {
  [K in GatewayPluginSetting['type']]: SettingTypeValidator<Extract<GatewayPluginSetting, { type: K }>>;
} = {
  string: validateStringValue,
  number: validateNumberValue,
  integer: validateIntegerValue,
  boolean: validateBooleanValue,
  list: (decl, value) => validateListSettingValue(decl, value, SECRET_REF_HELPERS)[0]?.reason,
};

export function isSecretEnvRef(value: unknown): value is SecretEnvRef {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === '$env' && typeof value.$env === 'string';
}

function validateSecretRef(value: unknown): string | undefined {
  if (!isPlainObject(value)) {
    return 'secret setting must be an environment variable reference { "$env": "ENV_NAME" }; plaintext values are not accepted';
  }
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== '$env' || typeof value.$env !== 'string') {
    return 'secret setting must be an object with a single "$env" string property';
  }
  if (!SECRET_ENV_NAME_RE.test(value.$env)) {
    return 'invalid environment variable name (must match /^[A-Z_][A-Z0-9_]*$/)';
  }
  return undefined;
}

const SECRET_REF_HELPERS: SecretRefHelpers = {
  isPlainObject,
  isSecretEnvRef,
  validateSecretRef,
};

export function validateSettingValue(decl: GatewayPluginSetting, value: unknown): string | undefined {
  if ('secret' in decl && decl.secret) return validateSecretRef(value);
  const validator = SETTING_TYPE_VALIDATORS[decl.type] as
    | SettingTypeValidator<GatewayPluginSetting>
    | undefined;
  if (!validator) {
    return `unsupported setting type "${String((decl as { type?: unknown }).type)}"`;
  }
  return validator(decl, value);
}

function cloneStoredValue(value: unknown): unknown {
  if (isSecretEnvRef(value)) return { $env: value.$env };
  if (Array.isArray(value)) return cloneStoredListValue(value, SECRET_REF_HELPERS);
  return value;
}

function cloneValuesDict(source: Record<string, unknown>): Record<string, unknown> {
  const copy = emptyDict<unknown>();
  for (const key of Object.keys(source)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    copy[key] = cloneStoredValue(source[key]);
  }
  return copy;
}

function hashResolvedValues(values: Record<string, unknown>): string {
  const keys = Object.keys(values).sort();
  const ordered = emptyDict<unknown>();
  for (const k of keys) ordered[k] = values[k];
  return crypto.createHash('sha256').update(JSON.stringify(ordered)).digest('hex');
}

function maskKnownSecrets(text: string, secretValues: readonly string[], redact: (s: string) => string): string {
  let out = text;
  const sorted = [...secretValues].filter((v) => v.length > 0).sort((a, b) => b.length - a.length);
  for (const val of sorted) {
    if (out.includes(val)) out = out.replaceAll(val, '***');
  }
  return sanitizePluginReason(out, redact);
}

function parseStoredFile(
  raw: Record<string, unknown>
): { ok: true; records: Record<string, StoredPluginRecord> } | { ok: false; damage: string } {
  if (raw.version !== FILE_VERSION) {
    return { ok: false, damage: `unsupported plugin-settings version` };
  }
  if (!isPlainObject(raw.plugins)) {
    return { ok: false, damage: 'missing or invalid "plugins" object' };
  }
  const records = emptyDict<StoredPluginRecord>();
  for (const pluginId of Object.keys(raw.plugins)) {
    if (FORBIDDEN_KEYS.has(pluginId)) continue;
    const entry = raw.plugins[pluginId];
    if (!isPlainObject(entry)) {
      return { ok: false, damage: `entry for "${pluginId}" is not an object` };
    }
    if (typeof entry.revision !== 'number' || !Number.isInteger(entry.revision) || entry.revision < 0) {
      return { ok: false, damage: `entry for "${pluginId}" has invalid revision` };
    }
    if (!isPlainObject(entry.values)) {
      return { ok: false, damage: `entry for "${pluginId}" has invalid values` };
    }
    records[pluginId] = {
      revision: entry.revision,
      values: cloneValuesDict(entry.values),
    };
  }
  return { ok: true, records };
}

function buildDeclMap(manifest: GatewayPluginManifest): ReadonlyMap<string, GatewayPluginSetting> {
  const map = new Map<string, GatewayPluginSetting>();
  for (const decl of manifest.contributes?.settings ?? []) {
    if (FORBIDDEN_KEYS.has(decl.key)) continue;
    map.set(decl.key, decl);
  }
  return map;
}

function validateUpdatePatch(
  declMap: ReadonlyMap<string, GatewayPluginSetting>,
  input: PluginSettingsUpdateInput,
  knownHosts: ReadonlySet<string>
): PluginSettingValidationError[] {
  const errors: PluginSettingValidationError[] = [];
  const unsetKeys = new Set<string>();

  if (input.unset !== undefined) {
    for (const key of input.unset) {
      if (FORBIDDEN_KEYS.has(key) || !declMap.has(key)) {
        errors.push({ key, reason: 'undeclared setting key' });
        continue;
      }
      unsetKeys.add(key);
    }
  }

  if (input.set !== undefined) {
    for (const key of Object.keys(input.set)) {
      if (FORBIDDEN_KEYS.has(key) || !declMap.has(key)) {
        errors.push({ key, reason: 'undeclared setting key' });
        continue;
      }
      if (unsetKeys.has(key)) {
        errors.push({ key, reason: 'key cannot appear in both set and unset' });
        continue;
      }
      const decl = declMap.get(key)!;
      if (decl.type === 'list') {
        errors.push(
          ...validateListSettingValue(decl, input.set[key], SECRET_REF_HELPERS, { knownHosts })
        );
      } else {
        const err = validateSettingValue(decl, input.set[key]);
        if (err !== undefined) {
          errors.push({ key, reason: err });
        }
      }
    }
  }

  return errors;
}

export class PluginSettingsStore {
  private readonly filePath: string;
  private readonly stateFile: StateFile;
  private readonly getEnv: () => NodeJS.ProcessEnv;
  private readonly getHosts: () => readonly string[];
  private readonly redact: (text: string) => string;
  private readonly addSecret: (value: string) => void;
  private readonly onLog: ((message: string) => void) | undefined;
  private readonly applyTimeoutMs: number;
  private readonly deliverChanged: PluginSettingsStoreOptions['deliverChanged'];
  private readonly onValuesChanged: ((pluginId: string) => void) | undefined;

  private readonly manifests = new Map<string, GatewayPluginManifest>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly lastDeliveredHash = new Map<string, string>();
  private records: Record<string, StoredPluginRecord> = emptyDict<StoredPluginRecord>();

  constructor(options: PluginSettingsStoreOptions) {
    this.filePath = path.join(options.baseDir, PLUGIN_SETTINGS_FILENAME);
    this.stateFile = new StateFile(this.filePath, {
      tag: 'plugin-settings',
      unsaved: 'plugin setting changes will not be saved',
      lost: 'Plugin settings fell back to defaults.',
    });
    this.getEnv = options.getEnv ?? (() => process.env);
    this.getHosts = options.getHosts ?? (() => []);
    this.redact = options.redact ?? secrets.redact;
    this.addSecret = options.addSecret ?? ((v) => secrets.add([v]));
    this.onLog = options.onLog;
    this.applyTimeoutMs = options.applyTimeoutMs ?? PROTOCOL_TIMEOUTS_MS.defaultRequest;
    this.deliverChanged = options.deliverChanged;
    this.onValuesChanged = options.onValuesChanged;
    this.load();
  }

  get path(): string {
    return this.filePath;
  }

  registerManifest(pluginId: string, manifest: GatewayPluginManifest): void {
    this.manifests.set(pluginId, manifest);
  }

  getManifest(pluginId: string): GatewayPluginManifest | undefined {
    return this.manifests.get(pluginId);
  }

  getResolvedValues(pluginId: string): Record<string, unknown> | undefined {
    const manifest = this.manifests.get(pluginId);
    if (!manifest) return undefined;
    return this.resolveValues(pluginId, manifest).values;
  }

  clearDeliveredState(pluginId: string): void {
    this.lastDeliveredHash.delete(pluginId);
  }

  revisionOf(pluginId: string): number {
    return this.records[pluginId]?.revision ?? 0;
  }

  resolveInitialConfig(pluginId: string): { readonly revision: number; readonly values: Record<string, unknown> } {
    const manifest = this.manifests.get(pluginId);
    if (!manifest) {
      return { revision: this.revisionOf(pluginId), values: emptyDict<unknown>() };
    }
    const resolved = this.resolveValues(pluginId, manifest);
    this.lastDeliveredHash.set(pluginId, hashResolvedValues(resolved.values));
    return { revision: this.revisionOf(pluginId), values: resolved.values };
  }

  view(pluginId: string): PluginSettingsView | undefined {
    const manifest = this.manifests.get(pluginId);
    if (!manifest) return undefined;

    const record = this.records[pluginId];
    const stored = record?.values ?? emptyDict<unknown>();
    const revision = record?.revision ?? 0;
    const env = this.getEnv();
    const hosts = [...new Set(this.getHosts())].sort();
    const knownHosts = new Set(hosts);
    const decls = manifest.contributes?.settings ?? [];
    const declKeys = new Set<string>();

    const items: PluginSettingViewItem[] = [];
    const groupOrder: string[] = [];
    const groupNames = new Map<string, LocalizedText>();
    const groupItems = new Map<string, PluginSettingViewItem[]>();

    for (const decl of decls) {
      if (FORBIDDEN_KEYS.has(decl.key)) continue;
      declKeys.add(decl.key);
      const item = this.buildViewItem(decl, stored, env, knownHosts);
      items.push(item);
      const groupKey = defaultLocalizedText(item.group);
      let bucket = groupItems.get(groupKey);
      if (!bucket) {
        bucket = [];
        groupItems.set(groupKey, bucket);
        groupNames.set(groupKey, item.group);
        groupOrder.push(groupKey);
      }
      bucket.push(item);
    }

    const collapsedGroups = new Set<string>();
    for (const g of manifest.contributes?.settingGroups ?? []) {
      if (g.collapsed) collapsedGroups.add(g.name);
    }

    const groups: PluginSettingGroupView[] = groupOrder.map((groupKey) => ({
      name: groupNames.get(groupKey)!,
      items: groupItems.get(groupKey)!,
      ...(collapsedGroups.has(groupKey) ? { collapsed: true } : {}),
    }));

    const unknownStoredKeys = Object.keys(stored)
      .filter((k) => !FORBIDDEN_KEYS.has(k) && !declKeys.has(k))
      .sort();

    return { pluginId, revision, items, groups, unknownStoredKeys, hosts };
  }

  update(pluginId: string, input: PluginSettingsUpdateInput): Promise<PluginSettingsUpdateResult> {
    return this.enqueue(pluginId, () => this.performUpdate(pluginId, input));
  }

  syncEnvSecrets(pluginId: string): Promise<SettingsChangedDeliveryResult | undefined> {
    return this.enqueue(pluginId, () => this.performSyncEnvSecrets(pluginId));
  }

  private enqueue<T>(pluginId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(pluginId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tracked = next.finally(() => {
      if (this.queues.get(pluginId) === tracked) {
        this.queues.delete(pluginId);
      }
    });
    this.queues.set(pluginId, tracked);
    return next;
  }

  private load(): void {
    const read = this.stateFile.read();
    if ('missing' in read) return;
    if ('damage' in read) {
      this.recoverDamaged(read.damage);
      return;
    }
    const parsed = parseStoredFile(read.data);
    if (!parsed.ok) {
      this.recoverDamaged(parsed.damage);
      return;
    }
    this.records = parsed.records;
  }

  private recoverDamaged(damage: string): void {
    this.records = emptyDict<StoredPluginRecord>();
    this.onLog?.(`[plugin-settings] damaged ${this.filePath} (${damage}); falling back to defaults`);
    try {
      this.stateFile.recover(damage, () => this.persist());
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.onLog?.(`[plugin-settings] could not recover ${this.filePath}: ${detail}`);
    }
  }

  private persist(): void {
    const plugins = emptyDict<{ revision: number; values: Record<string, unknown> }>();
    for (const pluginId of Object.keys(this.records).sort()) {
      const rec = this.records[pluginId]!;
      plugins[pluginId] = {
        revision: rec.revision,
        values: cloneValuesDict(rec.values),
      };
    }
    const text = `${JSON.stringify({ version: FILE_VERSION, plugins }, null, 2)}\n`;
    this.stateFile.write(text);
  }

  private buildViewItem(
    decl: GatewayPluginSetting,
    stored: Record<string, unknown>,
    env: NodeJS.ProcessEnv,
    knownHosts: ReadonlySet<string>
  ): PluginSettingViewItem {
    const group = decl.group ?? DEFAULT_SETTING_GROUP;
    const hasStored = Object.prototype.hasOwnProperty.call(stored, decl.key);

    if (decl.type === 'list') {
      const built = buildListView(
        decl,
        stored[decl.key],
        hasStored,
        env,
        knownHosts,
        this.addSecret,
        SECRET_REF_HELPERS
      );
      return {
        key: decl.key,
        declaration: decl,
        group,
        isDefault: built.isDefault,
        secret: false,
        listItems: built.listItems,
        ...(built.invalidStored ? { invalidStored: true } : {}),
        ...(built.invalidReason !== undefined ? { invalidReason: built.invalidReason } : {}),
      };
    }

    if (decl.secret) {
      if (!hasStored) {
        return { key: decl.key, declaration: decl, group, isDefault: true, secret: true, secretState: 'unset' };
      }
      const storedVal = stored[decl.key];
      const err = validateSecretRef(storedVal);
      if (err !== undefined) {
        return {
          key: decl.key,
          declaration: decl,
          group,
          isDefault: true,
          secret: true,
          secretState: 'unset',
          invalidStored: true,
          invalidReason: err,
        };
      }
      const envVar = (storedVal as SecretEnvRef).$env;
      const resolved = env[envVar];
      const isSet = resolved !== undefined && resolved.length > 0;
      if (isSet) this.addSecret(resolved);
      return {
        key: decl.key,
        declaration: decl,
        group,
        isDefault: false,
        secret: true,
        secretState: isSet ? 'set' : 'missing_env',
        envVar,
      };
    }

    if (!hasStored) {
      return {
        key: decl.key,
        declaration: decl,
        group,
        isDefault: true,
        secret: false,
        ...(decl.default !== undefined ? { value: decl.default } : {}),
      };
    }

    const storedVal = stored[decl.key];
    const err = validateSettingValue(decl, storedVal);
    if (err !== undefined) {
      return {
        key: decl.key,
        declaration: decl,
        group,
        isDefault: true,
        secret: false,
        ...(decl.default !== undefined ? { value: decl.default } : {}),
        invalidStored: true,
        invalidReason: err,
      };
    }

    return {
      key: decl.key,
      declaration: decl,
      group,
      isDefault: false,
      secret: false,
      value: storedVal,
    };
  }

  private resolveValues(pluginId: string, manifest: GatewayPluginManifest): ResolvedPluginValues {
    const stored = this.records[pluginId]?.values ?? emptyDict<unknown>();
    const env = this.getEnv();
    const values = emptyDict<unknown>();
    const secretValues: string[] = [];

    for (const decl of manifest.contributes?.settings ?? []) {
      if (FORBIDDEN_KEYS.has(decl.key)) continue;
      const hasStored = Object.prototype.hasOwnProperty.call(stored, decl.key);

      if (decl.type === 'list') {
        values[decl.key] = resolveListValues(
          decl,
          stored[decl.key],
          hasStored,
          env,
          this.addSecret,
          secretValues,
          SECRET_REF_HELPERS
        );
        continue;
      }

      if (decl.secret) {
        if (!hasStored) continue;
        const storedVal = stored[decl.key];
        if (validateSecretRef(storedVal) !== undefined) continue;
        const envVal = env[(storedVal as SecretEnvRef).$env];
        if (envVal === undefined || envVal.length === 0) continue;
        this.addSecret(envVal);
        secretValues.push(envVal);
        values[decl.key] = envVal;
        continue;
      }

      if (hasStored) {
        const storedVal = stored[decl.key];
        if (validateSettingValue(decl, storedVal) === undefined) {
          values[decl.key] = storedVal;
          continue;
        }
      }

      if (decl.default !== undefined) {
        values[decl.key] = decl.default;
      }
    }

    return { values, secretValues };
  }

  private async performUpdate(
    pluginId: string,
    input: PluginSettingsUpdateInput
  ): Promise<PluginSettingsUpdateResult> {
    const manifest = this.manifests.get(pluginId);
    if (!manifest) {
      return { ok: false, code: 'unknown_plugin', message: `unknown plugin "${pluginId}"` };
    }

    const currentRecord = this.records[pluginId];
    const currentRevision = currentRecord?.revision ?? 0;
    if (!Number.isInteger(input.revision) || input.revision !== currentRevision) {
      return {
        ok: false,
        code: 'revision_mismatch',
        currentRevision,
        message: `settings revision mismatch: expected ${currentRevision}, got ${String(input.revision)}`,
      };
    }

    const declMap = buildDeclMap(manifest);
    const knownHosts = new Set(this.getHosts());
    const errors = validateUpdatePatch(declMap, input, knownHosts);
    if (errors.length > 0) {
      const detail = errors.map((e) => `${e.key}: ${e.reason}`).join('; ');
      return {
        ok: false,
        code: 'validation_failed',
        revision: currentRevision,
        errors,
        message: this.redact(`invalid settings: ${detail}`),
      };
    }

    const prevValues = cloneValuesDict(currentRecord?.values ?? emptyDict<unknown>());
    const nextValues = cloneValuesDict(prevValues);
    if (input.unset) {
      for (const key of input.unset) delete nextValues[key];
    }
    if (input.set) {
      for (const key of Object.keys(input.set)) {
        nextValues[key] = cloneStoredValue(input.set[key]);
      }
    }

    const newRevision = currentRevision + 1;
    this.records[pluginId] = { revision: newRevision, values: nextValues };
    this.persist();
    this.onValuesChanged?.(pluginId);

    const resolved = this.resolveValues(pluginId, manifest);
    if (!this.deliverChanged) {
      return {
        ok: true,
        status: 'saved_restart_required',
        reason: 'not_running',
        revision: newRevision,
        message: 'Settings saved; plugin is not running and will use the new values on next start.',
      };
    }

    const delivery = await this.deliverChanged(
      pluginId,
      { revision: newRevision, values: resolved.values },
      this.applyTimeoutMs
    );
    return this.handleDeliveryOutcome(pluginId, newRevision, prevValues, resolved, delivery);
  }

  private handleDeliveryOutcome(
    pluginId: string,
    newRevision: number,
    prevValues: Record<string, unknown>,
    resolved: ResolvedPluginValues,
    delivery: SettingsChangedDeliveryResult
  ): PluginSettingsUpdateResult {
    switch (delivery.outcome) {
      case 'applied':
        this.lastDeliveredHash.set(pluginId, hashResolvedValues(resolved.values));
        return {
          ok: true,
          status: 'applied',
          revision: newRevision,
          message: 'Settings saved and applied.',
        };
      case 'rejected': {
        const rollbackRevision = newRevision + 1;
        this.records[pluginId] = { revision: rollbackRevision, values: prevValues };
        this.persist();
        this.onValuesChanged?.(pluginId);
        const pluginError = maskKnownSecrets(
          delivery.errorMessage,
          resolved.secretValues,
          this.redact
        );
        return {
          ok: false,
          code: 'plugin_rejected',
          status: 'rejected_by_plugin',
          revision: rollbackRevision,
          pluginError,
          message: `Plugin rejected settings and previous values were restored: ${pluginError}`,
        };
      }
      case 'unsupported':
        return {
          ok: true,
          status: 'saved_restart_required',
          reason: 'unsupported',
          revision: newRevision,
          message: 'Settings saved; plugin does not support live updates and will use the new values on next start.',
        };
      case 'not_running':
        return {
          ok: true,
          status: 'saved_restart_required',
          reason: 'not_running',
          revision: newRevision,
          message: 'Settings saved; plugin is not running and will use the new values on next start.',
        };
      case 'disconnected':
        return {
          ok: true,
          status: 'saved_restart_required',
          reason: 'disconnected',
          revision: newRevision,
          message: 'Settings saved; plugin disconnected before confirming and will use the new values on next start.',
        };
      case 'timeout':
        return {
          ok: true,
          status: 'saved_unconfirmed',
          reason: 'timeout',
          revision: newRevision,
          message: 'Settings saved, not confirmed as applied (request timed out); restart plugin if needed.',
        };
      case 'error': {
        const detail = maskKnownSecrets(delivery.errorMessage, resolved.secretValues, this.redact);
        return {
          ok: true,
          status: 'saved_unconfirmed',
          reason: 'error',
          revision: newRevision,
          message: `Settings saved, not confirmed as applied (${detail}); restart plugin if needed.`,
        };
      }
    }
  }

  private async performSyncEnvSecrets(
    pluginId: string
  ): Promise<SettingsChangedDeliveryResult | undefined> {
    const manifest = this.manifests.get(pluginId);
    if (!manifest || !this.deliverChanged) return undefined;

    const resolved = this.resolveValues(pluginId, manifest);
    const nextHash = hashResolvedValues(resolved.values);
    if (this.lastDeliveredHash.get(pluginId) === nextHash) return undefined;

    const revision = this.revisionOf(pluginId);
    const delivery = await this.deliverChanged(
      pluginId,
      { revision, values: resolved.values },
      this.applyTimeoutMs
    );
    if (delivery.outcome === 'applied') {
      this.lastDeliveredHash.set(pluginId, nextHash);
    } else if (delivery.outcome === 'rejected' || delivery.outcome === 'error') {
      const detail = maskKnownSecrets(delivery.errorMessage, resolved.secretValues, this.redact);
      this.onLog?.(`[plugin:${pluginId}] settings.changed after env reload failed (${delivery.outcome}): ${detail}`);
    } else if (delivery.outcome === 'timeout') {
      this.onLog?.(`[plugin:${pluginId}] settings.changed after env reload timed out (not confirmed as applied)`);
    }
    return delivery;
  }
}
