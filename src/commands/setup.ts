import { input, select, confirm } from '@inquirer/prompts';
import { z } from 'zod';
import { ConfigSchema, type UserConfig } from '../config/schema.js';
import { PLATFORM_SCHEMAS, type PlatformType } from '../config/platform-schemas.js';
import { isLegacyConfig, migrateLegacyConfig } from '../config/migrate.js';
import {
  backupConfigFile,
  configPath,
  readRawConfigStatus,
  saveConfig,
  saveConfigPatch,
  type RawConfigReadResult,
} from '../config/load.js';
import { secrets } from '../config/redact.js';
import { detectEnvLocale, type Locale } from '../core/i18n/index.js';
import { tCli, type CliMessageKey } from '../core/i18n/cli.js';
import { HARNESS_PROFILES } from '../daemon/harness/index.js';
import type { Harness } from '../types.js';

/**
 * `fleetherd setup` — interactive wizard. Asks the minimal required items; everything
 * else uses schema defaults. Experience params (throttle/threshold/emoji…) aren't
 * asked one by one — the defaults match hermes, and advanced users edit the yaml.
 *
 * Platform prompts are DRIVEN BY THE SCHEMA (config/platform-schemas.ts): every required field
 * of the chosen platform's entry is asked (its zod .describe() is the prompt text);
 * optional/defaulted fields are yaml-only. Adding a platform therefore needs no wizard
 * change — the old per-platform switch (and its lark/qq placeholder-token hack) is gone.
 */

/**
 * Ask for every required field of a platform entry schema. A field is required when
 * it does not accept a missing value (no optional, default or prefault: the operator MUST supply it);
 * `type` is the discriminator and skipped. Required enums (qq botType) become a
 * select; required strings become a non-empty input using .describe() as the label.
 */
export interface SetupPrompts {
  input: (opts: { message: string; default?: string; validate?: (v: string) => boolean | string }) => Promise<string>;
  select: <T extends string>(opts: {
    message: string;
    choices: ReadonlyArray<{ name: string; value: T }>;
    default?: T;
  }) => Promise<T>;
  confirm: (opts: { message: string; default?: boolean }) => Promise<boolean>;
}

const DEFAULT_PROMPTS: SetupPrompts = {
  input: (opts) => input(opts),
  select: (opts) => select(opts),
  confirm: (opts) => confirm(opts),
};

async function promptPlatformFields(
  type: PlatformType,
  locale: Locale,
  prompts: SetupPrompts
): Promise<Record<string, unknown>> {
  const shape = PLATFORM_SCHEMAS[type].shape as Record<string, z.ZodType>;
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(shape)) {
    if (key === 'type') continue;
    if (field.safeParse(undefined).success) continue; // yaml-only (has a default / optional)
    const label = `${field.description ?? key}:`;
    if (field instanceof z.ZodEnum) {
      out[key] = await prompts.select({
        message: label,
        choices: (field.options as string[]).map((v) => ({ name: v, value: v })),
      });
      continue;
    }
    // Remaining required fields are all credential strings (schema invariant).
    out[key] = (
      await prompts.input({
        message: label,
        validate: (v) => (v.trim().length > 0 ? true : tCli(locale, 'setup.prompt.fieldRequired')),
      })
    ).trim();
  }
  return out;
}

const KEEP_EXISTING_AGENTS = '__keep_existing__' as const;
const VALID_SCOPES = new Set<UserConfig['session']['scope']>(['per_channel', 'per_user', 'per_thread', 'shared']);

type AgentSelection =
  | { keepExisting: true }
  | { keepExisting: false; harness: Harness; command?: string; model: string };

function formatReadConfigError(
  res: Extract<RawConfigReadResult, { status: 'error' }>,
  locale: Locale
): string {
  switch (res.reason) {
    case 'unreadable':
      return tCli(locale, 'setup.error.unreadable', { path: res.path, detail: res.detail ?? '' });
    case 'invalid_yaml':
      return tCli(locale, 'setup.error.invalidYaml', { path: res.path, detail: res.detail ?? '' });
    case 'not_object':
      return tCli(locale, 'setup.error.notObject', { path: res.path });
    default: {
      const _exhaustive: never = res.reason;
      return _exhaustive;
    }
  }
}

function resolveExistingLocale(existing: Record<string, unknown> | undefined): Locale | undefined {
  const loc = existing?.locale;
  return loc === 'en' || loc === 'zh-CN' ? loc : undefined;
}

function resolveExistingScope(existing: Record<string, unknown> | undefined): UserConfig['session']['scope'] | undefined {
  const session = existing?.session;
  if (!session || typeof session !== 'object' || Array.isArray(session)) return undefined;
  const scope = (session as Record<string, unknown>).scope;
  return typeof scope === 'string' && VALID_SCOPES.has(scope as UserConfig['session']['scope'])
    ? (scope as UserConfig['session']['scope'])
    : undefined;
}

function resolveExistingAllowFrom(existing: Record<string, unknown> | undefined): string[] | undefined {
  const access = existing?.access;
  if (!access || typeof access !== 'object' || Array.isArray(access)) return undefined;
  const allowFrom = (access as Record<string, unknown>).allowFrom;
  if (!Array.isArray(allowFrom)) return undefined;
  return allowFrom.filter((v): v is string => typeof v === 'string');
}

function resolveExistingChannels(existingEntry: Record<string, unknown>): string[] {
  const chat = existingEntry.chat;
  if (!chat || typeof chat !== 'object' || Array.isArray(chat)) return [];
  const channels = (chat as Record<string, unknown>).channels;
  if (!Array.isArray(channels)) return [];
  return channels.filter((v): v is string => typeof v === 'string');
}

function resolveExistingAgentsSummary(
  existing: Record<string, unknown> | undefined
): { count: number; defaultAgent: string } | undefined {
  if (!existing || !Array.isArray(existing.agents) || existing.agents.length === 0) return undefined;
  const routing = existing.routing;
  if (!routing || typeof routing !== 'object' || Array.isArray(routing)) return undefined;
  const defaultAgent = (routing as Record<string, unknown>).default;
  if (typeof defaultAgent !== 'string' || defaultAgent.length === 0) return undefined;
  return { count: existing.agents.length, defaultAgent };
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

async function promptHarnessAndModel(
  locale: Locale,
  prompts: SetupPrompts,
  existing: Record<string, unknown> | undefined
): Promise<AgentSelection> {
  const summary = resolveExistingAgentsSummary(existing);
  const baseChoices: Array<{ name: string; value: Harness | typeof KEEP_EXISTING_AGENTS }> = [
    { name: tCli(locale, 'setup.harness.claude'), value: 'claude' },
    { name: tCli(locale, 'setup.harness.gemini'), value: 'gemini' },
    { name: tCli(locale, 'setup.harness.codex'), value: 'codex' },
    { name: tCli(locale, 'setup.harness.agy'), value: 'agy' },
    { name: tCli(locale, 'setup.harness.custom'), value: 'custom' },
  ];
  const choices = summary
    ? [
        {
          name: tCli(locale, 'setup.harness.keepExisting', {
            count: String(summary.count),
            defaultAgent: summary.defaultAgent,
          }),
          value: KEEP_EXISTING_AGENTS,
        },
        ...baseChoices,
      ]
    : baseChoices;

  const selected = await prompts.select<Harness | typeof KEEP_EXISTING_AGENTS>({
    message: tCli(locale, 'setup.prompt.harness'),
    choices,
    default: summary ? KEEP_EXISTING_AGENTS : 'claude',
  });
  if (selected === KEEP_EXISTING_AGENTS) return { keepExisting: true };

  const command =
    HARNESS_PROFILES[selected].setup?.promptCommand
      ? await prompts.input({
          message: tCli(locale, 'setup.prompt.customCommand'),
          validate: (v) => (v.trim().length > 0 ? true : tCli(locale, 'setup.prompt.customCommandRequired')),
        })
      : undefined;

  const model = await prompts.input({
    message: tCli(locale, 'setup.prompt.model'),
    default: HARNESS_PROFILES[selected].setup?.defaultModel ?? '',
  });

  return { keepExisting: false, harness: selected, command, model };
}

export function buildPlatformEntry(
  platformType: PlatformType,
  fields: Record<string, unknown>,
  channels: string[],
  existingEntry: Record<string, unknown>
): Record<string, unknown> {
  const chatConfig =
    channels.length || existingEntry.chat
      ? {
          chat: {
            ...(typeof existingEntry.chat === 'object' && existingEntry.chat ? existingEntry.chat : {}),
            channels,
          },
        }
      : {};
  return {
    ...existingEntry,
    type: platformType,
    ...fields,
    ...chatConfig,
  };
}

export function resolveExistingPlatforms(existing: Record<string, unknown> | undefined): Record<string, unknown> {
  if (existing && typeof existing.platforms === 'object' && existing.platforms) {
    return existing.platforms as Record<string, unknown>;
  }
  return {};
}

export function resolveExistingEntry(platforms: Record<string, unknown>, instanceId: string): Record<string, unknown> {
  const entry = platforms[instanceId];
  if (typeof entry === 'object' && entry) {
    return entry as Record<string, unknown>;
  }
  return {};
}

async function checkExistingConfig(
  rawExisting: Record<string, unknown> | undefined,
  locale: Locale,
  prompts: SetupPrompts
): Promise<{ existing: Record<string, unknown> | undefined; migrated: boolean; cancelled: boolean }> {
  let existing = rawExisting;
  const migrated = existing !== undefined && isLegacyConfig(existing);
  if (existing && migrated) {
    const { config, notes } = migrateLegacyConfig(existing);
    existing = config;
    console.log(tCli(locale, 'setup.foundV0'));
    for (const n of notes) console.log(`  - ${n}`);
  }
  if (existing) {
    const ok = await prompts.confirm({
      message: tCli(locale, 'setup.existingConfig', { path: configPath() }),
    });
    if (!ok) {
      console.log(tCli(locale, 'setup.cancelled'));
      return { existing, migrated, cancelled: true };
    }
  }
  return { existing, migrated, cancelled: false };
}

interface SaveSetupInput {
  existing: Record<string, unknown> | undefined;
  migratedFromV0: boolean;
  cfg: UserConfig;
  instanceId: string;
  platformEntry: Record<string, unknown>;
  locale: Locale;
  scope: UserConfig['session']['scope'];
  scopeChanged: boolean;
  allowFrom: string[];
  allowFromChanged: boolean;
  keepAgentsAndRouting: boolean;
  newAgents: unknown[];
  newRouting: Record<string, unknown>;
}

function saveSetupResult(inputData: SaveSetupInput): string | undefined {
  const { existing, migratedFromV0, cfg, locale } = inputData;
  let backupPath: string | undefined;
  if (existing) {
    try {
      backupPath = backupConfigFile();
    } catch (e) {
      const detail = secrets.redact(e instanceof Error ? e.message : String(e));
      throw new Error(tCli(locale, 'setup.error.backupFailed', { path: `${configPath()}.bak`, detail }));
    }
  }

  if (migratedFromV0 || !existing) {
    saveConfig(cfg);
    return backupPath;
  }

  const patch: Array<{ path: Array<string | number>; value: unknown }> = [];
  if (existing.version !== 1) patch.push({ path: ['version'], value: 1 });
  if (existing.locale !== locale) patch.push({ path: ['locale'], value: locale });
  patch.push({ path: ['platforms', inputData.instanceId], value: inputData.platformEntry });
  if (!inputData.keepAgentsAndRouting) {
    patch.push({ path: ['agents'], value: inputData.newAgents });
    patch.push({ path: ['routing'], value: inputData.newRouting });
  }
  if (inputData.scopeChanged) patch.push({ path: ['session', 'scope'], value: inputData.scope });
  if (inputData.allowFromChanged) patch.push({ path: ['access', 'allowFrom'], value: inputData.allowFrom });

  saveConfigPatch(patch);
  return backupPath;
}

async function promptPlatformSetup(
  locale: Locale,
  prompts: SetupPrompts,
  existingPlatforms: Record<string, unknown>
): Promise<{ instanceId: string; platformEntry: Record<string, unknown> }> {
  const platformType = (await prompts.select({
    message: tCli(locale, 'setup.prompt.imPlatform'),
    choices: (Object.keys(PLATFORM_SCHEMAS) as PlatformType[]).map((t) => ({
      name: tCli(locale, `setup.platformName.${t}` as CliMessageKey),
      value: t,
    })),
    default: 'discord',
  })) as PlatformType;

  const fields = await promptPlatformFields(platformType, locale, prompts);
  const noteKey = `setup.platformNote.${platformType}` as CliMessageKey;
  const note = tCli(locale, noteKey);
  if (note && note !== noteKey) console.log(note);

  const instanceId = platformType;
  const existingEntry = resolveExistingEntry(existingPlatforms, instanceId);
  const channelsRaw = await prompts.input({
    message: tCli(locale, 'setup.prompt.channels'),
    default: resolveExistingChannels(existingEntry).join(', '),
  });
  const channels = channelsRaw.split(',').map((s) => s.trim()).filter(Boolean);
  return { instanceId, platformEntry: buildPlatformEntry(platformType, fields, channels, existingEntry) };
}

function buildAgentsAndRouting(
  agentSelection: AgentSelection,
  existing: Record<string, unknown> | undefined
): { agents: unknown[]; routing: Record<string, unknown> } {
  if (agentSelection.keepExisting) {
    return {
      agents: existing?.agents as unknown[],
      routing: existing?.routing as Record<string, unknown>,
    };
  }
  return {
    agents: [
      {
        id: 'default',
        harness: agentSelection.harness,
        ...(agentSelection.command ? { command: agentSelection.command } : {}),
        ...(agentSelection.model.trim() ? { model: agentSelection.model.trim() } : {}),
      },
    ],
    routing: { default: 'default', pipeline: [] },
  };
}

function mergeSetupCandidate(params: {
  existing: Record<string, unknown> | undefined;
  locale: Locale;
  existingPlatforms: Record<string, unknown>;
  instanceId: string;
  platformEntry: Record<string, unknown>;
  agents: unknown[];
  routing: Record<string, unknown>;
  scope: UserConfig['session']['scope'];
  allowFrom: string[];
}): UserConfig {
  const { existing, locale, existingPlatforms, instanceId, platformEntry, agents, routing, scope, allowFrom } = params;
  const existingSession =
    existing?.session && typeof existing.session === 'object' && !Array.isArray(existing.session)
      ? existing.session
      : {};
  const existingAccess =
    existing?.access && typeof existing.access === 'object' && !Array.isArray(existing.access)
      ? existing.access
      : {};
  return ConfigSchema.parse({
    ...(existing ?? {}),
    version: 1,
    locale,
    platforms: { ...existingPlatforms, [instanceId]: platformEntry },
    agents,
    routing,
    session: { ...existingSession, scope },
    access: { ...existingAccess, allowFrom },
  });
}

export async function runSetup(prompts: SetupPrompts = DEFAULT_PROMPTS): Promise<void> {
  const envLocale = detectEnvLocale(process.env);
  const readResult = readRawConfigStatus();
  if (readResult.status === 'error') {
    throw new Error(formatReadConfigError(readResult, envLocale));
  }
  const rawExisting = readResult.status === 'ok' ? readResult.raw : undefined;
  const initialLocale = resolveExistingLocale(rawExisting) ?? envLocale;
  const locale = (await prompts.select({
    message: tCli(initialLocale, 'setup.prompt.locale'),
    choices: [
      { name: 'English', value: 'en' },
      { name: '简体中文', value: 'zh-CN' },
    ],
    default: initialLocale,
  })) as Locale;

  const { existing, migrated, cancelled } = await checkExistingConfig(rawExisting, locale, prompts);
  if (cancelled) return;

  const existingPlatforms = resolveExistingPlatforms(existing);
  const { instanceId, platformEntry } = await promptPlatformSetup(locale, prompts, existingPlatforms);

  const existingExplicitScope = resolveExistingScope(existing);
  const defaultScope: UserConfig['session']['scope'] = existing
    ? (existingExplicitScope ?? 'per_thread')
    : 'per_channel';
  const scope = (await prompts.select({
    message: tCli(locale, 'setup.prompt.scope'),
    choices: [
      { name: tCli(locale, 'setup.scope.perChannel'), value: 'per_channel' },
      { name: tCli(locale, 'setup.scope.perUser'), value: 'per_user' },
      { name: tCli(locale, 'setup.scope.perThread'), value: 'per_thread' },
      { name: tCli(locale, 'setup.scope.shared'), value: 'shared' },
    ],
    default: defaultScope,
  })) as UserConfig['session']['scope'];

  const agentSelection = await promptHarnessAndModel(locale, prompts, existing);

  const existingAllowFrom = resolveExistingAllowFrom(existing);
  const allowFromRaw = await prompts.input({
    message: tCli(locale, 'setup.prompt.allowFrom'),
    default: (existingAllowFrom ?? []).join(', '),
  });
  const allowFrom = allowFromRaw.split(',').map((s) => s.trim()).filter(Boolean);
  if (allowFrom.length === 0) console.log(tCli(locale, 'setup.warn.noAllowlist'));

  const { agents, routing } = buildAgentsAndRouting(agentSelection, existing);
  const scopeChanged = existing
    ? (existingExplicitScope !== undefined ? scope !== existingExplicitScope : scope !== 'per_thread')
    : true;
  const allowFromChanged = existing ? !stringArraysEqual(allowFrom, existingAllowFrom ?? []) : true;

  const cfg = mergeSetupCandidate({
    existing,
    locale,
    existingPlatforms,
    instanceId,
    platformEntry,
    agents,
    routing,
    scope,
    allowFrom,
  });

  const backupPath = saveSetupResult({
    existing,
    migratedFromV0: migrated,
    cfg,
    instanceId,
    platformEntry,
    locale,
    scope,
    scopeChanged,
    allowFrom,
    allowFromChanged,
    keepAgentsAndRouting: agentSelection.keepExisting,
    newAgents: agents,
    newRouting: routing,
  });

  console.log(tCli(locale, 'setup.success.wrote', { path: configPath() }));
  if (backupPath) console.log(tCli(locale, 'setup.success.backup', { backup: backupPath }));
  console.log(tCli(locale, 'setup.success.advanced'));
  console.log(tCli(locale, 'setup.success.next'));
}
