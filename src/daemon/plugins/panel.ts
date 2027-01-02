import crypto from 'node:crypto';
import path from 'node:path';
import { secrets } from '../../config/redact.js';
import type { Locale } from '../../core/i18n/index.js';
import { tPlugins } from '../../core/i18n/plugins.js';
import type { LocalizedText } from '../../core/localized-text.js';
import type {
  GatewayPluginDetail,
  GatewayPluginCliView,
  GatewayPluginListItem,
  GatewayPluginListFieldView,
  GatewayPluginListRowView,
  GatewayPluginLogsResult,
  GatewayPluginServicesView,
  GatewayPluginSettingItem,
  GatewayPluginSettingsUpdateInput,
  GatewayPluginSettingsUpdateResult,
  GatewayPluginSettingsView,
  GatewayPluginsPanel,
  GatewayPluginEntriesPanel,
  GatewayPluginNotificationsPanel,
  GatewayPluginViewPlace,
  GatewayPluginViewsPanel,
  GatewayPluginToolsView,
} from '../../platform/workbench.js';
import { PLUGIN_LOG_MAX_LINES, redactPluginLog } from './plugin-logs.js';
import { summarizeDeclaredEntries } from './entries.js';
import {
  MAX_LIST_SETTING_ITEMS,
  type PluginSettingListRowView,
  type PluginSettingViewItem,
  type PluginSettingsUpdateResult,
  type PluginSettingsView,
} from './settings.js';
import type { PluginCliEntry } from './plugin-cli-manager.js';
import type { PluginServicesView } from './services.js';
import type { PluginToolsView } from './plugin-tools.js';
import type { GatewayPluginSnapshot, GatewayPluginSupervisor } from './supervisor.js';

export const DEFAULT_GATEWAY_PLUGIN_LOG_LIMIT = 200;

export interface GatewayPluginsPanelOptions {
  readonly locale?: () => Locale;
  readonly redact?: (text: string) => string;
}

interface ResolvedPluginEntry {
  readonly id: string;
  readonly snapshot: GatewayPluginSnapshot;
}

const UNIX_ABS_PATH_RE = /(^|[\s"'(\[:=])(\/(?:[^\s"'()[\],;:]+\/)+[^\s"'()[\],;:]+)/g;
const HOME_REL_PATH_RE = /(^|[\s"'(\[:=])(~\/[^\s"'()[\],;:]+)/g;
const WIN_ABS_PATH_RE = /(^|[\s"'(\[:=])([A-Za-z]:\\[^\s"'()[\],;:]+)/g;

export function dirLastSegment(rawPath: string | undefined): string {
  if (!rawPath) return '';
  const trimmed = rawPath.trim().replace(/[\\/]+$/g, '');
  if (!trimmed) return '';
  const parts = trimmed.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? '';
}

export function stableFallbackPluginId(rawPath: string | undefined, occurrence = 1): string {
  const hash = crypto.createHash('sha256').update(rawPath ?? '').digest('hex').slice(0, 12);
  return occurrence > 1 ? `unidentified:${hash}-${occurrence}` : `unidentified:${hash}`;
}

function replaceKnownPath(text: string, candidate: string, replacement: string): string {
  if (!candidate || candidate === replacement) return text;
  return text.includes(candidate) ? text.replaceAll(candidate, replacement) : text;
}

export function sanitizePanelText(
  text: string,
  knownPath: string | undefined,
  redact: (value: string) => string = secrets.redact
): string {
  let out = redactPluginLog(text, redact);
  if (knownPath) {
    const label = dirLastSegment(knownPath) || '<path>';
    const candidates = [knownPath, path.resolve(knownPath)].sort((a, b) => b.length - a.length);
    for (const candidate of candidates) {
      out = replaceKnownPath(out, candidate, label);
    }
  }
  out = out.replace(UNIX_ABS_PATH_RE, (_m, prefix: string, p: string) => `${prefix}${dirLastSegment(p) || '<path>'}`);
  out = out.replace(HOME_REL_PATH_RE, (_m, prefix: string, p: string) => `${prefix}${dirLastSegment(p) || '<path>'}`);
  out = out.replace(WIN_ABS_PATH_RE, (_m, prefix: string, p: string) => `${prefix}${dirLastSegment(p) || '<path>'}`);
  return out;
}

function scalarDeclExtras(
  decl: Exclude<PluginSettingViewItem['declaration'], { type: 'list' }>,
): Partial<GatewayPluginSettingItem> {
  const out: Record<string, unknown> = {};
  if ('kind' in decl && decl.kind !== undefined) out.kind = decl.kind;
  if ('agentSetting' in decl && decl.agentSetting !== undefined) {
    out.agentSetting = Array.isArray(decl.agentSetting) ? [...decl.agentSetting] : decl.agentSetting;
  }
  if ('emptyLabel' in decl && decl.emptyLabel !== undefined) out.emptyLabel = decl.emptyLabel;
  if (decl.default !== undefined) out.default = decl.default;
  if ('enum' in decl && decl.enum !== undefined) out.enum = [...decl.enum];
  if ('enumLabels' in decl && decl.enumLabels !== undefined) out.enumLabels = { ...decl.enumLabels };
  if ('min' in decl && decl.min !== undefined) out.min = decl.min;
  if ('max' in decl && decl.max !== undefined) out.max = decl.max;
  return out as Partial<GatewayPluginSettingItem>;
}

function toSettingItem(
  item: PluginSettingViewItem,
  redact: (value: string) => string
): GatewayPluginSettingItem {
  const decl = item.declaration;
  const base = {
    key: item.key,
    title: decl.title,
    ...(decl.description !== undefined ? { description: decl.description } : {}),
    group: item.group,
    type: decl.type,
    isDefault: item.isDefault,
    ...(item.invalidStored ? { invalidStored: true } : {}),
    ...(item.invalidReason !== undefined
      ? { invalidReason: sanitizePanelText(item.invalidReason, undefined, redact) }
      : {}),
  };

  if (decl.type === 'list') {
    const fields: GatewayPluginListFieldView[] = decl.fields.map((f) => ({
      key: f.key,
      title: f.title,
      ...(f.description !== undefined ? { description: f.description } : {}),
      type: f.type,
      ...(f.required !== undefined ? { required: f.required } : {}),
      ...(f.secret !== undefined ? { secret: f.secret } : {}),
      ...('default' in f && f.default !== undefined ? { default: f.default } : {}),
      ...('enum' in f && f.enum !== undefined ? { enum: [...f.enum] } : {}),
      ...('min' in f && f.min !== undefined ? { min: f.min } : {}),
      ...('max' in f && f.max !== undefined ? { max: f.max } : {}),
    }));
    const items: GatewayPluginListRowView[] = (item.listItems ?? []).map(
      (row: PluginSettingListRowView): GatewayPluginListRowView => ({
        values: { ...row.values },
        secrets: Object.fromEntries(
          Object.entries(row.secrets).map(([k, cell]) => [
            k,
            {
              secretState: cell.secretState,
              ...(cell.envVar !== undefined ? { envVar: cell.envVar } : {}),
            },
          ])
        ),
        ...(row.issues && row.issues.length > 0
          ? {
              issues: row.issues.map((iss) => ({
                ...(iss.field !== undefined ? { field: iss.field } : {}),
                kind: iss.kind,
                message: sanitizePanelText(iss.message, undefined, redact),
              })),
            }
          : {}),
      })
    );
    return {
      ...base,
      secret: false,
      itemTitle: decl.itemTitle,
      keyField: decl.keyField,
      fields,
      maxItems: MAX_LIST_SETTING_ITEMS,
      items,
    };
  }

  if (item.secret) {
    return {
      ...base,
      secret: true,
      secretSet: item.secretState === 'set',
      secretState: item.secretState ?? 'unset',
      ...(item.envVar !== undefined ? { envVar: item.envVar } : {}),
    };
  }

  return {
    ...base,
    secret: false,
    ...scalarDeclExtras(decl),
    ...(item.value !== undefined ? { value: item.value as string | number | boolean } : {}),
  };
}

function toSettingsView(
  view: PluginSettingsView,
  redact: (value: string) => string
): GatewayPluginSettingsView {
  return {
    revision: view.revision,
    groups: view.groups.map((g) => ({
      name: g.name,
      items: g.items.map((item) => toSettingItem(item, redact)),
      ...(g.collapsed ? { collapsed: true } : {}),
    })),
    hosts: [...view.hosts],
  };
}

function toServicesView(
  view: PluginServicesView,
  knownPath: string | undefined,
  redact: (value: string) => string
): GatewayPluginServicesView {
  return {
    provides: view.provides.map((item) => ({
      id: item.id,
      version: item.version,
      title: item.title,
      registered: item.registered,
      status: item.status,
      ...(item.reason !== undefined
        ? { reason: sanitizePanelText(item.reason, knownPath, redact) }
        : {}),
      actions: item.actions.map((a) => ({ id: a.id, title: a.title, effect: a.effect })),
      events: item.events.map((e) => ({ id: e.id, title: e.title })),
    })),
    uses: view.uses.map((item) => ({
      id: item.id,
      requiredVersion: item.requiredVersion,
      optional: item.optional,
      status: item.status,
      ...(item.providerId !== undefined ? { providerId: item.providerId } : {}),
      ...(item.version !== undefined ? { version: item.version } : {}),
      ...(item.title !== undefined ? { title: item.title } : {}),
      ...(item.reason !== undefined
        ? { reason: sanitizePanelText(item.reason, knownPath, redact) }
        : {}),
      actions: item.actions.map((a) => ({ id: a.id, title: a.title, effect: a.effect })),
      events: item.events.map((e) => ({ id: e.id, title: e.title })),
    })),
    diagnostics: view.diagnostics.map((d) => ({
      kind: d.kind,
      serviceId: d.serviceId,
      ...(d.optional !== undefined ? { optional: d.optional } : {}),
      ...(d.providerId !== undefined ? { providerId: d.providerId } : {}),
      ...(d.requiredVersion !== undefined ? { requiredVersion: d.requiredVersion } : {}),
      ...(d.providerVersion !== undefined ? { providerVersion: d.providerVersion } : {}),
      message: sanitizePanelText(d.message, knownPath, redact),
    })),
  };
}

function toToolsView(
  view: PluginToolsView,
  knownPath: string | undefined,
  redact: (value: string) => string
): GatewayPluginToolsView {
  return {
    tools: view.tools.map((item) => ({
      name: item.name,
      exposedName: item.exposedName,
      action: item.action,
      description: item.description,
      status: item.status,
      ...(item.notice !== undefined
        ? { notice: sanitizePanelText(item.notice, knownPath, redact) }
        : {}),
    })),
    notices: view.notices.map((n) => sanitizePanelText(n, knownPath, redact)),
  };
}

function toCliView(
  entry: PluginCliEntry,
  knownPath: string | undefined,
  redact: (value: string) => string
): GatewayPluginCliView {
  const notices: string[] = [];
  if (entry.collision) {
    let raw: string;
    switch (entry.collision.reason) {
      case 'gateway_command':
        raw = `Command "${entry.name}" was skipped because it collides with gateway command "${entry.collision.detail}".`;
        break;
      case 'plugin_command':
        raw = `Command "${entry.name}" was skipped because it collides with earlier plugin "${entry.collision.detail}".`;
        break;
      case 'path_command':
        raw = `Command "${entry.name}" was skipped because an executable with the same name already exists on PATH (${entry.collision.detail}).`;
        break;
    }
    notices.push(sanitizePanelText(raw, knownPath, redact));
  }
  for (const skip of entry.remoteSkips ?? []) {
    notices.push(
      sanitizePanelText(
        `Command "${entry.name}" was skipped on host "${skip.host}" because an executable with the same name already exists on PATH (${skip.path}).`,
        knownPath,
        redact
      )
    );
  }
  return {
    name: entry.name,
    ...(entry.cli.description ? { description: entry.cli.description } : {}),
    status: entry.status,
    subcommands: entry.cli.subcommands.map((sub) => ({
      name: sub.name,
      action: sub.action,
      ...(sub.description ? { description: sub.description } : {}),
    })),
    notices,
  };
}

function resolveEntries(supervisor: GatewayPluginSupervisor): ResolvedPluginEntry[] {
  const seenFallbackKeys = new Map<string, number>();
  return supervisor.list().map((snapshot) => {
    if (snapshot.id) {
      return { id: snapshot.id, snapshot };
    }
    const fallbackKey = snapshot.path ?? (snapshot.configId ? `id:${snapshot.configId}` : '');
    const count = (seenFallbackKeys.get(fallbackKey) ?? 0) + 1;
    seenFallbackKeys.set(fallbackKey, count);
    return { id: stableFallbackPluginId(fallbackKey, count), snapshot };
  });
}

function displayNameForPlugin(snapshot: GatewayPluginSnapshot, dirName: string, id: string): LocalizedText {
  return snapshot.name ?? (dirName || snapshot.configId || id);
}

function mapViewSummaries(
  views: GatewayPluginSnapshot['views']
): { readonly views: readonly { readonly id: string; readonly title: LocalizedText; readonly place: GatewayPluginViewPlace }[] } | Record<string, never> {
  if (!views || views.length === 0) return {};
  return { views: views.map((v) => ({ id: v.id, title: v.title, place: v.place })) };
}

function mapEntrySummaries(entries: GatewayPluginSnapshot['entries']) {
  const list = summarizeDeclaredEntries(entries);
  return list.length > 0 ? { entries: list } : {};
}

function toListItem(
  entry: ResolvedPluginEntry,
  settingsView: PluginSettingsView | undefined,
  redact: (value: string) => string
): GatewayPluginListItem {
  const { id, snapshot } = entry;
  const dirName = dirLastSegment(snapshot.path);
  const rawReason = snapshot.disabledReason ?? snapshot.reason;
  const reason =
    rawReason !== undefined ? sanitizePanelText(rawReason, snapshot.path, redact) : undefined;
  const needsAttention =
    snapshot.state === 'rejected' ||
    (snapshot.state === 'disabled' && snapshot.disabledReason !== undefined);

  return {
    id,
    dirName,
    name: displayNameForPlugin(snapshot, dirName, id),
    ...(snapshot.description !== undefined ? { description: snapshot.description } : {}),
    ...(snapshot.version !== undefined ? { version: snapshot.version } : {}),
    state: snapshot.state,
    ...(reason !== undefined ? { reason } : {}),
    failureCount: snapshot.failureCount ?? 0,
    ...(snapshot.nextRetryAt !== undefined ? { nextRetryAt: snapshot.nextRetryAt } : {}),
    capabilities: {
      declared: {
        required: [...(snapshot.declaredCapabilities?.required ?? [])],
        optional: [...(snapshot.declaredCapabilities?.optional ?? [])],
      },
      granted: [...(snapshot.capabilities ?? [])],
    },
    ...mapViewSummaries(snapshot.views),
    ...mapEntrySummaries(snapshot.entries),
    hasSettings: (settingsView?.items.length ?? 0) > 0,
    needsAttention,
    updatedAt: snapshot.updatedAt,
  };
}

function mapSavedMessage(
  result: Extract<PluginSettingsUpdateResult, { ok: true }>,
  locale: Locale,
  redact: (value: string) => string
): string {
  switch (result.status) {
    case 'applied':
      return tPlugins(locale, 'savedApplied');
    case 'saved_restart_required':
      {
        const reason = result.reason;
        switch (reason) {
        case 'unsupported':
          return tPlugins(locale, 'savedRestartUnsupported');
        case 'not_running':
          return tPlugins(locale, 'savedRestartNotRunning');
        case 'disconnected':
          return tPlugins(locale, 'savedRestartDisconnected');
        default: {
          const _exhaustive: never = reason;
          return _exhaustive;
        }
      }
      }
    case 'saved_unconfirmed':
      {
        const reason = result.reason;
        switch (reason) {
        case 'timeout':
          return tPlugins(locale, 'savedUnconfirmedTimeout');
        case 'error':
          return tPlugins(locale, 'savedUnconfirmedError', {
            detail: sanitizePanelText(result.message, undefined, redact),
          });
        default: {
          const _exhaustive: never = reason;
          return _exhaustive;
        }
      }
      }
    default: {
      const _exhaustive: never = result;
      return _exhaustive;
    }
  }
}

function mapUpdateResult(
  result: PluginSettingsUpdateResult,
  updatedView: PluginSettingsView | undefined,
  locale: Locale,
  knownPath: string | undefined,
  redact: (value: string) => string
): GatewayPluginSettingsUpdateResult {
  if (result.ok) {
    const settings = updatedView ? toSettingsView(updatedView, redact) : undefined;
    const message = mapSavedMessage(result, locale, redact);
    if (result.status === 'applied') {
      return {
        ok: true,
        status: 'applied',
        revision: result.revision,
        message,
        ...(settings ? { settings } : {}),
      };
    }
    if (result.status === 'saved_restart_required') {
      return {
        ok: true,
        status: 'saved_restart_required',
        reason: result.reason,
        revision: result.revision,
        message,
        ...(settings ? { settings } : {}),
      };
    }
    return {
      ok: true,
      status: 'saved_unconfirmed',
      reason: result.reason,
      revision: result.revision,
      message,
      ...(settings ? { settings } : {}),
    };
  }

  switch (result.code) {
    case 'unknown_plugin':
      return { ok: false, status: 404, code: 'unknown_plugin', error: tPlugins(locale, 'notFound') };
    case 'revision_mismatch':
      return {
        ok: false,
        status: 409,
        code: 'revision_mismatch',
        revision: result.currentRevision,
        error: tPlugins(locale, 'revisionMismatch', { revision: result.currentRevision }),
      };
    case 'validation_failed': {
      const errors = result.errors.map((e) => ({
        key: e.key,
        error: sanitizePanelText(e.reason, knownPath, redact),
      }));
      const detail = errors.map((e) => `${e.key}: ${e.error}`).join('; ');
      return {
        ok: false,
        status: 422,
        code: 'validation_failed',
        revision: result.revision,
        errors,
        error: tPlugins(locale, 'validationFailed', { detail }),
      };
    }
    case 'plugin_rejected': {
      const detail = sanitizePanelText(result.pluginError, knownPath, redact);
      return {
        ok: false,
        status: 422,
        code: 'plugin_rejected',
        statusDetail: 'rejected_by_plugin',
        revision: result.revision,
        error: tPlugins(locale, 'pluginRejected', { detail }),
      };
    }
    default: {
      const _exhaustive: never = result;
      return _exhaustive;
    }
  }
}

export function buildGatewayPluginsPanel(
  supervisor: GatewayPluginSupervisor,
  options: GatewayPluginsPanelOptions = {}
): GatewayPluginsPanel {
  const redact = options.redact ?? secrets.redact;
  const defaultLocale = (): Locale => options.locale?.() ?? 'en';

  const findEntry = (id: string): ResolvedPluginEntry | undefined =>
    resolveEntries(supervisor).find((e) => e.id === id);

  return {
    list(): GatewayPluginListItem[] {
      return resolveEntries(supervisor).map((entry) => {
        const view = entry.snapshot.id ? supervisor.viewSettings(entry.snapshot.id) : undefined;
        return toListItem(entry, view, redact);
      });
    },

    detail(id: string): GatewayPluginDetail | undefined {
      const entry = findEntry(id);
      if (!entry) return undefined;
      const view = entry.snapshot.id ? supervisor.viewSettings(entry.snapshot.id) : undefined;
      const servicesView =
        entry.snapshot.id && typeof supervisor.viewServices === 'function'
          ? supervisor.viewServices(entry.snapshot.id)
          : undefined;
      const toolsView =
        entry.snapshot.id && typeof supervisor.viewTools === 'function'
          ? supervisor.viewTools(entry.snapshot.id)
          : undefined;
      const cliView =
        entry.snapshot.id && typeof supervisor.viewCli === 'function'
          ? supervisor.viewCli(entry.snapshot.id)
          : undefined;
      const plugin = toListItem(entry, view, redact);
      return {
        plugin,
        ...(view ? { settings: toSettingsView(view, redact) } : {}),
        ...(servicesView ? { services: toServicesView(servicesView, entry.snapshot.path, redact) } : {}),
        ...(toolsView ? { tools: toToolsView(toolsView, entry.snapshot.path, redact) } : {}),
        ...(cliView ? { cli: toCliView(cliView, entry.snapshot.path, redact) } : {}),
      };
    },

    async updateSettings(
      id: string,
      input: GatewayPluginSettingsUpdateInput
    ): Promise<GatewayPluginSettingsUpdateResult> {
      const locale = input.locale ?? defaultLocale();
      const entry = findEntry(id);
      if (!entry) {
        return { ok: false, status: 404, code: 'unknown_plugin', error: tPlugins(locale, 'notFound') };
      }
      if (!entry.snapshot.id || !supervisor.viewSettings(entry.snapshot.id)) {
        return {
          ok: false,
          status: 422,
          code: 'validation_failed',
          revision: 0,
          errors: [],
          error: tPlugins(locale, 'noSettings'),
        };
      }
      const res = await supervisor.updateSettings(entry.snapshot.id, {
        revision: input.revision,
        ...(input.set !== undefined ? { set: input.set } : {}),
        ...(input.unset !== undefined ? { unset: input.unset } : {}),
      });
      const updatedView = res.ok ? supervisor.viewSettings(entry.snapshot.id) : undefined;
      return mapUpdateResult(res, updatedView, locale, entry.snapshot.path, redact);
    },

    logs(id: string, limit = DEFAULT_GATEWAY_PLUGIN_LOG_LIMIT): GatewayPluginLogsResult | undefined {
      const entry = findEntry(id);
      if (!entry) return undefined;
      const clamped = Math.max(1, Math.min(PLUGIN_LOG_MAX_LINES, Math.floor(limit)));
      const rawEntries = entry.snapshot.id ? supervisor.recentLogs(entry.snapshot.id, clamped) : [];
      return {
        pluginId: id,
        entries: rawEntries.map((e) => ({ ts: e.ts, line: e.line, truncated: e.truncated })),
      };
    },
  };
}

export function buildGatewayPluginViewsPanel(
  supervisor: GatewayPluginSupervisor,
  options: GatewayPluginsPanelOptions = {}
): GatewayPluginViewsPanel {
  const redact = options.redact ?? secrets.redact;
  const manager = supervisor.views();
  const streams = supervisor.viewStreams();

  return {
    async open(input) {
      const res = await manager.open(input);
      if (res.ok) return res;
      return {
        ok: false,
        status: res.status,
        code: res.code,
        error: sanitizePanelText(res.error, undefined, redact),
      };
    },
    asset(plugin, path) {
      return manager.asset(plugin, path);
    },
    heartbeat(instance, sessionKey) {
      return manager.heartbeat(instance, sessionKey);
    },
    close(instance, sessionKey, reason) {
      return manager.close(instance, sessionKey, reason);
    },
    closeForSession(sessionKey, reason) {
      return manager.closeForSession(sessionKey, reason);
    },
    async call(input) {
      const res = await manager.call(input);
      if (res.ok) return res;
      return {
        ok: false,
        status: res.status,
        code: res.code,
        error: sanitizePanelText(res.error, undefined, redact),
        ...(res.rpcCode !== undefined ? { rpcCode: res.rpcCode } : {}),
        ...(res.data !== undefined ? { data: res.data } : {}),
      };
    },
    subscribeEvents(listener) {
      return manager.subscribeEvents(listener);
    },
    async openStream(input) {
      const res = await streams.openStream(input);
      if (res.ok) return res;
      return {
        ok: false,
        status: res.status,
        code: res.code,
        error: sanitizePanelText(res.error, undefined, redact),
        ...(res.rpcCode !== undefined ? { rpcCode: res.rpcCode } : {}),
        ...(res.data !== undefined ? { data: res.data } : {}),
      };
    },
    attachStream(streamId, sessionKey, expectedMode) {
      return streams.attachStream(streamId, sessionKey, expectedMode);
    },
  };
}

export function buildGatewayPluginEntriesPanel(
  supervisor: GatewayPluginSupervisor,
  options: GatewayPluginsPanelOptions = {}
): GatewayPluginEntriesPanel {
  const redact = options.redact ?? secrets.redact;
  const manager = supervisor.entries();
  return {
    hasDeclaredEntries() {
      return manager.hasDeclaredEntries();
    },
    list(resolveTopicId) {
      return manager.listEntries(resolveTopicId);
    },
    async invokeAction(input) {
      const res = await manager.invokeAction(input);
      if (res.ok) return res;
      return {
        ok: false,
        status: res.status,
        code: res.code,
        error: sanitizePanelText(res.error, undefined, redact),
      };
    },
  };
}

export function buildGatewayPluginNotificationsPanel(
  supervisor: GatewayPluginSupervisor
): GatewayPluginNotificationsPanel {
  const manager = supervisor.notifications();
  return {
    list() {
      return manager.list();
    },
  };
}
