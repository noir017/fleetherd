import os from 'node:os';
import type { Config, GatewayPluginConfig } from '../../config/schema.js';
import type { Locale } from '../../core/i18n/index.js';
import { tCli } from '../../core/i18n/cli.js';
import { forbiddenPluginRoots } from '../../core/plugin-roots.js';
import { assertSafePluginDir } from '../../platform/webui/plugins/loader.js';
import { PLUGIN_ID_RE } from '../../platform/webui/plugins/manifest.js';
import { packageVersion } from '../../remote/binaries.js';
import {
  resolveBundledGatewayPluginDir,
  type BundledPluginResolveOptions,
} from './bundled.js';
import { validateGatewayPluginDir, type ValidatedGatewayPlugin } from './manifest.js';
import { analyzePluginServices, type ServiceDiagnostic } from './services.js';

export type GatewayPluginDecision =
  | {
      readonly status: 'enabled';
      readonly entry: GatewayPluginConfig;
      readonly resolvedPath: string;
      readonly plugin: ValidatedGatewayPlugin;
    }
  | { readonly status: 'disabled'; readonly entry: GatewayPluginConfig }
  | {
      readonly status: 'rejected';
      readonly entry: GatewayPluginConfig;
      readonly resolvedPath?: string;
      readonly reason: string;
      readonly pluginId?: string;
    };

export interface TrustedGatewayPluginsResult {
  /** Plugins that passed trust, directory containment, manifest, version, and duplicate-id checks. */
  readonly startable: readonly ValidatedGatewayPlugin[];
  /** Enabled entries that were rejected, with their reasons. */
  readonly rejected: readonly Extract<GatewayPluginDecision, { status: 'rejected' }>[];
  /** Every configured entry in config order, including disabled ones. */
  readonly entries: readonly GatewayPluginDecision[];
}

export interface ResolveTrustedPluginsOptions extends BundledPluginResolveOptions {
  /** Override home directory for `~/.fleetherd/agents/<id>` forbidden root checks (tests). */
  readonly homeDir?: string;
}

/** Stable key uniquely identifying a `plugins:` config entry's source (`path:...` or `id:...`). */
export function pluginConfigKey(entry: GatewayPluginConfig): string {
  return entry.path !== undefined ? `path:${entry.path}` : `id:${entry.id ?? ''}`;
}

/** Human-readable target label for logs and `fleetherd doctor`. */
export function pluginConfigLabel(entry: GatewayPluginConfig): string {
  return entry.path !== undefined ? entry.path : `id:${entry.id ?? ''}`;
}

function resolveEntryDir(
  entry: GatewayPluginConfig,
  opts: ResolveTrustedPluginsOptions
): { readonly ok: true; readonly dir: string } | { readonly ok: false; readonly reason: string } {
  if (entry.path !== undefined) {
    return { ok: true, dir: entry.path };
  }
  if (entry.id !== undefined) {
    const res = resolveBundledGatewayPluginDir(entry.id, opts);
    return res.ok ? { ok: true, dir: res.dir } : { ok: false, reason: res.reason };
  }
  return { ok: false, reason: 'plugin entry must specify either "path" or "id"' };
}

function fallbackRejectedId(entry: GatewayPluginConfig): string | undefined {
  return entry.id !== undefined && PLUGIN_ID_RE.test(entry.id) ? entry.id : undefined;
}

function rejectEntry(
  entry: GatewayPluginConfig,
  reason: string,
  extra: { readonly resolvedPath?: string; readonly pluginId?: string } = {}
): Extract<GatewayPluginDecision, { status: 'rejected' }> {
  const pluginId = extra.pluginId ?? fallbackRejectedId(entry);
  return {
    status: 'rejected',
    entry,
    ...(extra.resolvedPath ? { resolvedPath: extra.resolvedPath } : {}),
    reason,
    ...(pluginId ? { pluginId } : {}),
  };
}

/**
 * Security invariant 12: decide which configured `plugins:` entries are trusted and safe to start.
 * Never spawns processes. Disabled entries are skipped without touching the filesystem or claiming
 * plugin IDs. Enabled entries must pass `assertSafePluginDir` (against all Web UI `files.roots` and
 * local agent directories) and `validateGatewayPluginDir` (manifest, version range, entry file, and
 * duplicate-id checks).
 */
export function resolveTrustedGatewayPlugins(
  cfg: Pick<Config, 'agents' | 'platforms' | 'plugins'>,
  gatewayVersion: string = packageVersion(),
  opts: ResolveTrustedPluginsOptions = {}
): TrustedGatewayPluginsResult {
  const configured = cfg.plugins ?? [];
  if (configured.length === 0) {
    return { startable: [], rejected: [], entries: [] };
  }
  const forbidden = forbiddenPluginRoots(cfg, opts.homeDir ?? os.homedir());
  const startable: ValidatedGatewayPlugin[] = [];
  const rejected: Array<Extract<GatewayPluginDecision, { status: 'rejected' }>> = [];
  const entries: GatewayPluginDecision[] = [];
  const seenIds = new Set<string>();

  for (const entry of configured) {
    if (entry.enabled !== true) {
      entries.push({ status: 'disabled', entry });
      continue;
    }
    const located = resolveEntryDir(entry, opts);
    if (!located.ok) {
      const decision = rejectEntry(entry, located.reason);
      rejected.push(decision);
      entries.push(decision);
      continue;
    }
    try {
      assertSafePluginDir(located.dir, forbidden);
    } catch (e) {
      const decision = rejectEntry(entry, e instanceof Error ? e.message : String(e), {
        resolvedPath: located.dir,
      });
      rejected.push(decision);
      entries.push(decision);
      continue;
    }
    const result = validateGatewayPluginDir(located.dir, gatewayVersion, seenIds);
    if (!result.ok) {
      const decision = rejectEntry(entry, result.reason, {
        resolvedPath: located.dir,
        ...(result.pluginId ? { pluginId: result.pluginId } : {}),
      });
      rejected.push(decision);
      entries.push(decision);
      continue;
    }
    if (entry.id !== undefined && result.plugin.id !== entry.id) {
      const decision = rejectEntry(
        entry,
        `bundled plugin id mismatch: configured "${entry.id}", manifest declares "${result.plugin.id}"`,
        { resolvedPath: located.dir, pluginId: result.plugin.id }
      );
      rejected.push(decision);
      entries.push(decision);
      continue;
    }
    seenIds.add(result.plugin.id);
    startable.push(result.plugin);
    entries.push({ status: 'enabled', entry, resolvedPath: located.dir, plugin: result.plugin });
  }
  return { startable, rejected, entries };
}

function formatDecision(d: GatewayPluginDecision, locale: Locale): string {
  const label = pluginConfigLabel(d.entry);
  switch (d.status) {
    case 'enabled':
      return tCli(locale, 'doctor.detail.gatewayPluginEnabled', {
        path: label,
        id: d.plugin.id,
        version: d.plugin.manifest.version,
      });
    case 'disabled':
      return tCli(locale, 'doctor.detail.gatewayPluginDisabled', { path: label });
    case 'rejected':
      return d.pluginId && d.pluginId !== d.entry.id
        ? tCli(locale, 'doctor.detail.gatewayPluginRejectedWithId', {
            path: label,
            id: d.pluginId,
            reason: d.reason,
          })
        : tCli(locale, 'doctor.detail.gatewayPluginRejected', {
            path: label,
            reason: d.reason,
          });
  }
}

function formatServiceDiagnostic(diag: ServiceDiagnostic, locale: Locale): string {
  switch (diag.kind) {
    case 'duplicate_service':
      return tCli(locale, 'doctor.detail.gatewayPluginServiceDuplicate', {
        pluginId: diag.pluginId,
        serviceId: diag.serviceId,
        providerId: diag.providerId ?? '',
      });
    case 'missing_provider':
      return tCli(locale, 'doctor.detail.gatewayPluginServiceMissing', {
        pluginId: diag.pluginId,
        serviceId: diag.serviceId,
      });
    case 'version_mismatch':
      return tCli(locale, 'doctor.detail.gatewayPluginServiceVersionMismatch', {
        pluginId: diag.pluginId,
        serviceId: diag.serviceId,
        requiredVersion: diag.requiredVersion ?? '',
        providerId: diag.providerId ?? '',
        providerVersion: diag.providerVersion ?? '',
      });
    default: {
      const _exhaustive: never = diag.kind;
      return _exhaustive;
    }
  }
}

/** Doctor check for top-level `plugins:` entries (security invariant 12). Never spawns processes. */
export function checkGatewayPlugins(
  cfg: Pick<Config, 'agents' | 'platforms' | 'plugins'> | null,
  locale: Locale,
  gatewayVersion: string = packageVersion(),
  opts: ResolveTrustedPluginsOptions = {}
): { ok: boolean; level?: 'warn'; detail: string } {
  if (!cfg) return { ok: false, detail: tCli(locale, 'doctor.detail.configUnavailablePlugins') };
  if (cfg.plugins.length === 0) {
    return { ok: true, detail: tCli(locale, 'doctor.detail.gatewayPluginsNone') };
  }
  const { entries, startable } = resolveTrustedGatewayPlugins(cfg, gatewayVersion, opts);
  const list = entries.map((d) => formatDecision(d, locale)).join(', ');
  const serviceIssues = analyzePluginServices(startable).allDiagnostics.filter(
    (d) => d.kind !== 'missing_provider' || d.optional !== true
  );
  const baseDetail = tCli(locale, 'doctor.detail.gatewayPluginsList', { count: entries.length, list });
  const detail =
    serviceIssues.length > 0
      ? `${baseDetail}; ${tCli(locale, 'doctor.detail.gatewayPluginServiceIssues', {
          issues: serviceIssues.map((d) => formatServiceDiagnostic(d, locale)).join('; '),
        })}`
      : baseDetail;
  return {
    ok: true,
    level: 'warn',
    detail,
  };
}
