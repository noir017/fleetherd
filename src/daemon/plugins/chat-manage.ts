import { readRawConfigIfExists, saveConfigPatch } from '../../config/load.js';
import type { IpcAction } from '../../ipc/protocol.js';
import { listBundledGatewayPluginIds } from './bundled.js';
import type { InstructionCallerRole } from './instructions.js';
import { PLUGIN_ID_RE } from './protocol.js';
import type { GatewayPluginSnapshot, GatewayPluginSupervisor } from './supervisor.js';

export type PluginManageAction = Extract<IpcAction, { kind: 'plugin-manage' }>;

export interface PluginManageDeps {
  readonly supervisor: GatewayPluginSupervisor;
  readonly reloadAll: () => Promise<{ ok: boolean; summary: string }>;
  readonly bundledDir?: string;
  readonly sourceDir?: string;
  readonly callerRole: InstructionCallerRole;
  readonly callerActor: string;
  readonly callerConversationId?: string;
  readonly callerTurn?: number;
}

interface RawPluginEntry {
  id?: unknown;
  path?: unknown;
  enabled?: unknown;
  [key: string]: unknown;
}

function readRawPlugins(): RawPluginEntry[] {
  const raw = readRawConfigIfExists() ?? {};
  const list = raw.plugins;
  if (!Array.isArray(list)) return [];
  return list.filter((e): e is RawPluginEntry => typeof e === 'object' && e !== null && !Array.isArray(e));
}

function requirePluginId(plugin: string | undefined, op: string): string {
  const id = plugin?.trim() ?? '';
  if (!id) throw new Error(`plugins ${op} requires <plugin>`);
  if (!PLUGIN_ID_RE.test(id)) {
    throw new Error(`invalid plugin id "${id}" (must match ${PLUGIN_ID_RE.source})`);
  }
  return id;
}

function snapshotById(snapshots: readonly GatewayPluginSnapshot[], id: string): GatewayPluginSnapshot | undefined {
  return snapshots.find((s) => s.id === id || s.configId === id);
}

function findEntryIndex(
  entries: readonly RawPluginEntry[],
  pluginId: string,
  snapshots: readonly GatewayPluginSnapshot[]
): number {
  const direct = entries.findIndex((e) => typeof e.id === 'string' && e.id === pluginId);
  if (direct >= 0) return direct;
  const snap = snapshotById(snapshots, pluginId);
  if (snap?.path) {
    return entries.findIndex((e) => typeof e.path === 'string' && e.path === snap.path);
  }
  return -1;
}

function handleList(deps: PluginManageDeps): Record<string, unknown> {
  const bundled = new Set(
    listBundledGatewayPluginIds({
      ...(deps.bundledDir ? { bundledDir: deps.bundledDir } : {}),
      ...(deps.sourceDir ? { sourceDir: deps.sourceDir } : {}),
    })
  );
  const snapshots = deps.supervisor.list();
  const configured = readRawPlugins();
  const ids = new Set<string>(bundled);
  for (const s of snapshots) {
    if (s.id) ids.add(s.id);
    else if (s.configId) ids.add(s.configId);
  }
  for (const e of configured) {
    if (typeof e.id === 'string' && e.id) ids.add(e.id);
  }

  const plugins = [...ids].sort().map((id) => {
    const snap = snapshotById(snapshots, id);
    const idx = findEntryIndex(configured, id, snapshots);
    const entry = idx >= 0 ? configured[idx] : undefined;
    const enabled = entry ? entry.enabled !== false : false;
    const settingsView = deps.supervisor.viewSettings(id);
    return {
      id,
      bundled: bundled.has(id),
      configured: entry !== undefined,
      enabled,
      state: snap?.state ?? (entry ? (enabled ? 'stopped' : 'disabled') : 'disabled'),
      ...(snap?.name ? { name: snap.name } : {}),
      ...(snap?.version ? { version: snap.version } : {}),
      ...(snap?.reason ? { reason: snap.reason } : {}),
      ...(settingsView ? { settingsRevision: settingsView.revision } : {}),
    };
  });
  return { plugins };
}

function buildToggledEntries(
  prevEntries: RawPluginEntry[],
  idx: number,
  pluginId: string,
  enable: boolean,
  bundled: string[]
): RawPluginEntry[] {
  const nextEntries: RawPluginEntry[] = prevEntries.map((e) => ({ ...e }));
  if (idx >= 0) {
    nextEntries[idx] = { ...nextEntries[idx], enabled: enable };
    return nextEntries;
  }
  if (!bundled.includes(pluginId)) {
    throw new Error(
      `plugin "${pluginId}" is not bundled or configured in config.yaml (bundled: ${bundled.join(', ') || 'none'})`
    );
  }
  nextEntries.push({ id: pluginId, enabled: true });
  return nextEntries;
}

function formatToggleResult(
  pluginId: string,
  enable: boolean,
  after: ReturnType<GatewayPluginSupervisor['list']>[number] | undefined,
  reloadSummary: string
): Record<string, unknown> {
  return {
    ok: true,
    plugin: pluginId,
    action: enable ? 'enabled' : 'disabled',
    state: after?.state ?? (enable ? 'stopped' : 'disabled'),
    ...(after?.name ? { name: after.name } : {}),
    ...(after?.version ? { version: after.version } : {}),
    ...(after?.reason ? { reason: after.reason } : {}),
    reloadSummary,
  };
}

async function togglePlugin(
  pluginId: string,
  enable: boolean,
  deps: PluginManageDeps
): Promise<Record<string, unknown>> {
  const bundled = listBundledGatewayPluginIds({
    ...(deps.bundledDir ? { bundledDir: deps.bundledDir } : {}),
    ...(deps.sourceDir ? { sourceDir: deps.sourceDir } : {}),
  });
  const prevEntries = readRawPlugins();
  const idx = findEntryIndex(prevEntries, pluginId, deps.supervisor.list());

  if (!enable && idx < 0) {
    if (!bundled.includes(pluginId)) {
      throw new Error(`plugin "${pluginId}" is not configured or bundled`);
    }
    return { ok: true, plugin: pluginId, action: 'disabled', alreadyDisabled: true, state: 'disabled' };
  }

  const nextEntries = buildToggledEntries(prevEntries, idx, pluginId, enable, bundled);
  saveConfigPatch([{ path: ['plugins'], value: nextEntries }]);
  const reload = await deps.reloadAll();
  if (!reload.ok) {
    saveConfigPatch([{ path: ['plugins'], value: prevEntries.length > 0 ? prevEntries : undefined }]);
    throw new Error(`failed to ${enable ? 'enable' : 'disable'} plugin "${pluginId}": ${reload.summary}`);
  }
  await deps.supervisor.whenIdle();
  return formatToggleResult(pluginId, enable, snapshotById(deps.supervisor.list(), pluginId), reload.summary);
}

function handleSettingsView(pluginId: string, deps: PluginManageDeps): Record<string, unknown> {
  const view = deps.supervisor.viewSettings(pluginId);
  if (!view) {
    throw new Error(`plugin "${pluginId}" has no loaded settings schema (is it enabled and running?)`);
  }
  return { ok: true, plugin: pluginId, settings: view };
}

async function handleSettingsUpdate(
  pluginId: string,
  action: PluginManageAction,
  deps: PluginManageDeps
): Promise<Record<string, unknown>> {
  const current = deps.supervisor.viewSettings(pluginId);
  const revision = action.expectedRevision ?? current?.revision ?? 0;
  const res = await deps.supervisor.updateSettings(pluginId, {
    revision,
    ...(action.values ? { set: action.values } : {}),
    ...(action.unset ? { unset: action.unset } : {}),
  });
  if (!res.ok) {
    const errors = 'errors' in res ? res.errors : undefined;
    const currentRevision = 'currentRevision' in res ? res.currentRevision : undefined;
    return {
      ok: false,
      plugin: pluginId,
      code: res.code,
      error: res.message,
      ...(currentRevision !== undefined ? { currentRevision } : {}),
      ...(errors ? { errors } : {}),
    };
  }
  return {
    ok: true,
    plugin: pluginId,
    status: res.status,
    revision: res.revision,
    message: res.message,
    settings: deps.supervisor.viewSettings(pluginId),
  };
}

function handleInstructionsPropose(
  pluginId: string,
  action: PluginManageAction,
  deps: PluginManageDeps
): Record<string, unknown> {
  if (action.content === undefined) throw new Error('plugins instructions propose requires content');
  if (!action.reason) throw new Error('plugins instructions propose requires --reason');
  return deps.supervisor.instructions().propose(pluginId, {
    content: action.content,
    reason: action.reason,
    ...(action.baseVersion !== undefined ? { baseVersion: action.baseVersion } : {}),
    ...(action.ttlMs !== undefined ? { ttlMs: action.ttlMs } : {}),
    proposer: deps.callerActor,
    proposerRole: deps.callerRole,
    ...(deps.callerConversationId ? { proposerConversationId: deps.callerConversationId } : {}),
    ...(deps.callerTurn !== undefined ? { proposerTurn: deps.callerTurn } : {}),
  }) as unknown as Record<string, unknown>;
}

function handleInstructionsApply(
  pluginId: string,
  action: PluginManageAction,
  deps: PluginManageDeps
): Record<string, unknown> {
  if (!action.proposalId) throw new Error('plugins instructions apply requires <proposalId>');
  return deps.supervisor.instructions().applyProposal(pluginId, {
    proposalId: action.proposalId,
    confirmed: action.confirm === true,
    actor: deps.callerActor,
    callerRole: deps.callerRole,
    ...(deps.callerConversationId ? { callerConversationId: deps.callerConversationId } : {}),
    ...(deps.callerTurn !== undefined ? { callerTurn: deps.callerTurn } : {}),
    ...(action.content !== undefined ? { content: action.content } : {}),
    ...(action.reason ? { reason: action.reason } : {}),
  }) as unknown as Record<string, unknown>;
}

function handleInstructions(
  pluginId: string,
  action: PluginManageAction,
  deps: PluginManageDeps
): Record<string, unknown> {
  const store = deps.supervisor.instructions();
  const subop = action.subop ?? 'get';
  switch (subop) {
    case 'get':
      return { ok: true, active: store.getActive(pluginId) };
    case 'proposals':
      return { ok: true, proposals: store.listProposals(pluginId, action.status) };
    case 'versions':
      return { ok: true, versions: store.listVersions(pluginId) };
    case 'propose':
      return handleInstructionsPropose(pluginId, action, deps);
    case 'apply':
      return handleInstructionsApply(pluginId, action, deps);
    case 'reject':
      if (!action.proposalId) throw new Error('plugins instructions reject requires <proposalId>');
      return store.rejectProposal(pluginId, {
        proposalId: action.proposalId,
        actor: deps.callerActor,
        callerRole: deps.callerRole,
        ...(action.reason ? { reason: action.reason } : {}),
      }) as unknown as Record<string, unknown>;
    case 'rollback':
      if (action.targetVersion === undefined) {
        throw new Error('plugins instructions rollback requires <version>');
      }
      return store.rollback(pluginId, {
        targetVersion: action.targetVersion,
        confirmed: action.confirm === true,
        actor: deps.callerActor,
        callerRole: deps.callerRole,
        ...(action.reason ? { reason: action.reason } : {}),
      }) as unknown as Record<string, unknown>;
  }
}

export async function handlePluginManage(
  action: PluginManageAction,
  deps: PluginManageDeps
): Promise<Record<string, unknown>> {
  switch (action.op) {
    case 'list':
      return handleList(deps);
    case 'enable':
      return togglePlugin(requirePluginId(action.plugin, 'enable'), true, deps);
    case 'disable':
      return togglePlugin(requirePluginId(action.plugin, 'disable'), false, deps);
    case 'settings':
      return handleSettingsView(requirePluginId(action.plugin, 'settings'), deps);
    case 'set':
      return handleSettingsUpdate(requirePluginId(action.plugin, 'set'), action, deps);
    case 'instructions':
      return handleInstructions(requirePluginId(action.plugin, 'instructions'), action, deps);
  }
}
