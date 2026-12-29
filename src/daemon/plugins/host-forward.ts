import type net from 'node:net';
import { z } from 'zod';
import type { RemoteChild, RemoteHost } from '../../remote/host.js';
import {
  defineCapabilityMethod,
  type PluginCapabilityRegistry,
  type PluginCapabilitySpec,
} from './capabilities.js';
import type { IssuedDataChannel, PluginDataChannelServer } from './data-channel.js';
import type { GatewayPluginListSetting, GatewayPluginManifest } from './manifest.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';

export const HOST_FORWARD_CAPABILITY = 'hosts.forward' as const;
export const HOST_FORWARD_OPEN_METHOD = 'hosts.open' as const;

/** Per-forward gateway buffer cap for RemoteChild.stdout -> plugin socket (no link backpressure). */
export const HOST_FORWARD_MAX_BUFFER_BYTES = 4 * 1024 * 1024; // 4 MiB
export const HOST_FORWARD_LINK_HIGH_WATER_BYTES = 4 * 1024 * 1024; // 4 MiB
export const HOST_FORWARD_LINK_LOW_WATER_BYTES = 1 * 1024 * 1024; // 1 MiB
export const HOST_FORWARD_HOST_CHECK_TIMEOUT_MS = 10_000;
export const HOST_FORWARD_MAX_CONCURRENT_PER_PLUGIN = 64;
export const HOST_FORWARD_MAX_PENDING_PER_PLUGIN = 64;

const TARGET_FIELD_CANDIDATES = ['url', 'endpoint', 'address', 'target'] as const;
const DEFAULT_PORTS: Readonly<Record<string, number>> = {
  'http:': 80,
  'ws:': 80,
  'https:': 443,
  'wss:': 443,
};
const ALLOWED_SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:', 'tcp:']);

const HostsOpenParamsSchema = z
  .object({
    setting: z.string().min(1).max(64),
    item: z.string().min(1).max(256),
  })
  .strict();

export interface ParsedForwardTarget {
  readonly host: string;
  readonly port: number;
  readonly address: string;
}

export interface ResolvedForwardTarget {
  readonly setting: string;
  readonly item: string;
  readonly hostId: string;
  readonly target: ParsedForwardTarget;
}

export interface HostForwardSettingsReader {
  getManifest(pluginId: string): GatewayPluginManifest | undefined;
  getResolvedValues(pluginId: string): Record<string, unknown> | undefined;
}

export interface HostForwardAuditEntry {
  readonly pluginId: string;
  readonly setting: string;
  readonly item: string;
  readonly host: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly bytesToHost: number;
  readonly bytesFromHost: number;
  readonly reason: string;
}

export interface PluginHostForwardManagerOptions {
  readonly settings: HostForwardSettingsReader;
  readonly dataChannels: PluginDataChannelServer;
  readonly getRemoteHost: (hostId: string) => RemoteHost | undefined;
  readonly maxBufferBytes?: number;
  readonly linkHighWaterBytes?: number;
  readonly linkLowWaterBytes?: number;
  readonly hostCheckTimeoutMs?: number;
  readonly maxConcurrentPerPlugin?: number;
  readonly maxPendingPerPlugin?: number;
  readonly clock?: { now(): number };
  readonly onLog?: (message: string) => void;
  readonly onAudit?: (entry: HostForwardAuditEntry) => void;
}

interface PendingForward {
  readonly pluginId: string;
  readonly resolved: ResolvedForwardTarget;
  readonly issued: IssuedDataChannel;
}

interface ActiveForward {
  readonly pluginId: string;
  readonly resolved: ResolvedForwardTarget;
  readonly close: (reason: string) => void;
}

function formatDialAddress(host: string, port: number): string {
  const cleanHost = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  return cleanHost.includes(':') ? `[${cleanHost}]:${port}` : `${cleanHost}:${port}`;
}

function parsePortNumber(raw: string): number | undefined {
  if (!/^\d{1,5}$/.test(raw)) return undefined;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  return port;
}

function parseRawHostPort(raw: string): ParsedForwardTarget | undefined {
  const trimmed = raw.trim();
  if (!trimmed || /[\s/@?#]/.test(trimmed)) return undefined;
  if (trimmed.startsWith('[')) {
    const endBracket = trimmed.indexOf(']');
    if (endBracket <= 1 || trimmed[endBracket + 1] !== ':') return undefined;
    const host = trimmed.slice(1, endBracket);
    const port = parsePortNumber(trimmed.slice(endBracket + 2));
    if (!host || port === undefined) return undefined;
    return { host, port, address: formatDialAddress(host, port) };
  }
  const colonIdx = trimmed.lastIndexOf(':');
  if (colonIdx <= 0 || trimmed.indexOf(':') !== colonIdx) return undefined;
  const host = trimmed.slice(0, colonIdx);
  const port = parsePortNumber(trimmed.slice(colonIdx + 1));
  if (!host || port === undefined) return undefined;
  return { host, port, address: formatDialAddress(host, port) };
}

/**
 * Extracts `host:port` from an operator-configured URL (`http`, `https`, `ws`, `wss`, `tcp`) or
 * `host:port` string. Path templates (e.g. `{browser}`) and credentials are ignored and never returned.
 */
export function parseForwardTargetAddress(raw: string): ParsedForwardTarget | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!trimmed.includes('://')) {
    return parseRawHostPort(trimmed);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (!ALLOWED_SCHEMES.has(parsed.protocol)) return undefined;
  const rawHost = parsed.hostname;
  if (!rawHost) return undefined;
  const port = parsed.port ? parsePortNumber(parsed.port) : DEFAULT_PORTS[parsed.protocol];
  if (port === undefined) return undefined;
  const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  return { host, port, address: formatDialAddress(host, port) };
}

function findListSetting(
  manifest: GatewayPluginManifest,
  settingKey: string
): GatewayPluginListSetting | undefined {
  const settings = manifest.contributes?.settings ?? [];
  for (const decl of settings) {
    if (decl.key === settingKey && decl.type === 'list') return decl;
  }
  return undefined;
}

function findHostFieldKey(decl: GatewayPluginListSetting): string | undefined {
  const hostFields = decl.fields.filter((f) => f.type === 'host');
  if (hostFields.length === 0) return undefined;
  return hostFields.find((f) => f.key === 'host')?.key ?? hostFields[0]?.key;
}

function findTargetFieldKey(decl: GatewayPluginListSetting): string | undefined {
  for (const candidate of TARGET_FIELD_CANDIDATES) {
    const field = decl.fields.find(
      (f) => f.key === candidate && f.type === 'string' && !f.secret
    );
    if (field) return field.key;
  }
  return undefined;
}

function sameForwardTarget(a: ResolvedForwardTarget, b: ResolvedForwardTarget | undefined): boolean {
  return (
    b !== undefined &&
    a.setting === b.setting &&
    a.item === b.item &&
    a.hostId === b.hostId &&
    a.target.address === b.target.address
  );
}

/**
 * Implements the `hosts.forward` capability (`hosts.open`): plugins reference an operator-configured
 * list setting item by `{ setting, item }`; the gateway resolves host & target address strictly from
 * plugin settings, dials via `RemoteHost.connect`, and bridges raw bytes over `dataSocket`.
 */
export class PluginHostForwardManager {
  private readonly settings: HostForwardSettingsReader;
  private readonly dataChannels: PluginDataChannelServer;
  private readonly getRemoteHost: (hostId: string) => RemoteHost | undefined;
  private readonly maxBufferBytes: number;
  private readonly linkHighWaterBytes: number;
  private readonly linkLowWaterBytes: number;
  private readonly hostCheckTimeoutMs: number;
  private readonly maxConcurrentPerPlugin: number;
  private readonly maxPendingPerPlugin: number;
  private readonly clock: { now(): number };
  private readonly onLog: ((message: string) => void) | undefined;
  private readonly onAudit: ((entry: HostForwardAuditEntry) => void) | undefined;
  private readonly pending = new Map<string, Set<PendingForward>>();
  private readonly active = new Map<string, Set<ActiveForward>>();

  constructor(options: PluginHostForwardManagerOptions) {
    this.settings = options.settings;
    this.dataChannels = options.dataChannels;
    this.getRemoteHost = options.getRemoteHost;
    this.maxBufferBytes = options.maxBufferBytes ?? HOST_FORWARD_MAX_BUFFER_BYTES;
    this.linkHighWaterBytes = options.linkHighWaterBytes ?? HOST_FORWARD_LINK_HIGH_WATER_BYTES;
    this.linkLowWaterBytes = options.linkLowWaterBytes ?? HOST_FORWARD_LINK_LOW_WATER_BYTES;
    this.hostCheckTimeoutMs = options.hostCheckTimeoutMs ?? HOST_FORWARD_HOST_CHECK_TIMEOUT_MS;
    this.maxConcurrentPerPlugin = options.maxConcurrentPerPlugin ?? HOST_FORWARD_MAX_CONCURRENT_PER_PLUGIN;
    this.maxPendingPerPlugin = options.maxPendingPerPlugin ?? HOST_FORWARD_MAX_PENDING_PER_PLUGIN;
    this.clock = options.clock ?? { now: () => Date.now() };
    this.onLog = options.onLog;
    this.onAudit = options.onAudit;
  }

  capabilitySpec(): PluginCapabilitySpec {
    return {
      name: HOST_FORWARD_CAPABILITY,
      methods: {
        [HOST_FORWARD_OPEN_METHOD]: defineCapabilityMethod({
          paramsSchema: HostsOpenParamsSchema,
          handler: async (params, context) => {
            return this.handleOpen(context.pluginId, params.setting, params.item, context.signal);
          },
        }),
      },
    };
  }

  registerOn(registry: PluginCapabilityRegistry): void {
    registry.register(this.capabilitySpec());
  }

  activeCount(pluginId?: string): number {
    if (pluginId !== undefined) return this.active.get(pluginId)?.size ?? 0;
    let total = 0;
    for (const set of this.active.values()) total += set.size;
    return total;
  }

  handleSettingsChanged(pluginId: string): void {
    const pendingSet = this.pending.get(pluginId);
    if (pendingSet) {
      for (const entry of [...pendingSet]) {
        const current = this.tryResolveTarget(pluginId, entry.resolved.setting, entry.resolved.item);
        if (!sameForwardTarget(entry.resolved, current)) {
          entry.issued.revoke();
          pendingSet.delete(entry);
        }
      }
      if (pendingSet.size === 0) this.pending.delete(pluginId);
    }

    const activeSet = this.active.get(pluginId);
    if (activeSet) {
      for (const fwd of [...activeSet]) {
        const current = this.tryResolveTarget(pluginId, fwd.resolved.setting, fwd.resolved.item);
        if (!sameForwardTarget(fwd.resolved, current)) {
          fwd.close('setting_changed');
        }
      }
    }
  }

  closePlugin(pluginId: string, reason = 'plugin_closed'): void {
    const pendingSet = this.pending.get(pluginId);
    if (pendingSet) {
      for (const entry of [...pendingSet]) entry.issued.revoke();
      pendingSet.clear();
      this.pending.delete(pluginId);
    }
    const activeSet = this.active.get(pluginId);
    if (activeSet) {
      for (const fwd of [...activeSet]) fwd.close(reason);
    }
  }

  closeAll(reason = 'gateway_shutdown'): void {
    const ids = new Set<string>([...this.pending.keys(), ...this.active.keys()]);
    for (const id of ids) this.closePlugin(id, reason);
  }

  private async handleOpen(
    pluginId: string,
    setting: string,
    item: string,
    signal: AbortSignal
  ): Promise<{ readonly channel: string }> {
    const resolved = this.resolveTargetOrThrow(pluginId, setting, item);
    const pendingSet = this.pending.get(pluginId);
    if ((pendingSet?.size ?? 0) >= this.maxPendingPerPlugin) {
      throw new PluginRpcError(PROTOCOL_ERROR_CODES.RATE_LIMITED, 'too many pending host forward channels', {
        reason: 'too_many_pending',
      });
    }
    const activeSet = this.active.get(pluginId);
    if ((activeSet?.size ?? 0) >= this.maxConcurrentPerPlugin) {
      throw new PluginRpcError(PROTOCOL_ERROR_CODES.RATE_LIMITED, 'too many active host forward channels', {
        reason: 'too_many_active',
      });
    }

    const host = await this.requireOnlineHost(resolved.hostId, signal);
    await this.dataChannels.ensurePluginSocket(pluginId);

    const record: { entry?: PendingForward } = {};
    const removePending = (): void => {
      if (!record.entry) return;
      const set = this.pending.get(pluginId);
      set?.delete(record.entry);
      if (set && set.size === 0) this.pending.delete(pluginId);
    };

    const issued = this.dataChannels.issueChannel(pluginId, {
      purpose: 'hosts.forward',
      onExpire: removePending,
      onAccept: (socket, initialData) => {
        removePending();
        this.attachForward(pluginId, resolved, host, socket, initialData);
      },
    });

    const entry: PendingForward = { pluginId, resolved, issued };
    record.entry = entry;
    let set = this.pending.get(pluginId);
    if (!set) {
      set = new Set<PendingForward>();
      this.pending.set(pluginId, set);
    }
    set.add(entry);

    return { channel: issued.channel };
  }

  private async requireOnlineHost(hostId: string, signal: AbortSignal): Promise<RemoteHost> {
    const host = this.getRemoteHost(hostId);
    if (!host) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
        `configured host "${hostId}" is not available`,
        { reason: 'host_not_found', host: hostId }
      );
    }
    if (host.isUp) return host;
    let online = false;
    try {
      online = await host.answers(this.hostCheckTimeoutMs, signal);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INTERNAL_ERROR,
        `host "${hostId}" is unreachable: ${detail}`,
        { reason: 'host_offline', host: hostId }
      );
    }
    if (!online) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INTERNAL_ERROR,
        `host "${hostId}" is offline`,
        { reason: 'host_offline', host: hostId }
      );
    }
    return host;
  }

  private tryResolveTarget(
    pluginId: string,
    setting: string,
    item: string
  ): ResolvedForwardTarget | undefined {
    try {
      return this.resolveTargetOrThrow(pluginId, setting, item);
    } catch {
      return undefined;
    }
  }

  private resolveTargetOrThrow(
    pluginId: string,
    setting: string,
    item: string
  ): ResolvedForwardTarget {
    const manifest = this.settings.getManifest(pluginId);
    if (!manifest) {
      throw new PluginRpcError(PROTOCOL_ERROR_CODES.INVALID_PARAMS, 'plugin manifest not registered', {
        reason: 'unknown_setting',
      });
    }
    const decl = findListSetting(manifest, setting);
    if (!decl) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        `list setting "${setting}" is not declared`,
        { reason: 'unknown_setting' }
      );
    }
    const values = this.settings.getResolvedValues(pluginId);
    const rawList = values?.[setting];
    if (!Array.isArray(rawList)) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        `item "${item}" was not found in setting "${setting}"`,
        { reason: 'item_not_found' }
      );
    }
    const row = rawList.find(
      (candidate): candidate is Record<string, unknown> =>
        typeof candidate === 'object' &&
        candidate !== null &&
        !Array.isArray(candidate) &&
        (candidate as Record<string, unknown>)[decl.keyField] === item
    );
    if (!row) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        `item "${item}" was not found in setting "${setting}"`,
        { reason: 'item_not_found' }
      );
    }

    const hostFieldKey = findHostFieldKey(decl);
    const hostId = hostFieldKey && typeof row[hostFieldKey] === 'string' ? row[hostFieldKey].trim() : '';
    if (!hostId) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        `item "${item}" has no host configured; connect directly`,
        { reason: 'host_not_configured' }
      );
    }

    const targetFieldKey = findTargetFieldKey(decl);
    const rawTarget =
      targetFieldKey && typeof row[targetFieldKey] === 'string' ? row[targetFieldKey] : '';
    const target = parseForwardTargetAddress(rawTarget);
    if (!target) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        `item "${item}" does not have a valid target address`,
        { reason: 'invalid_target_address' }
      );
    }

    return { setting, item, hostId, target };
  }

  private attachForward(
    pluginId: string,
    resolved: ResolvedForwardTarget,
    initialHost: RemoteHost,
    socket: net.Socket,
    initialData: Buffer
  ): void {
    // Re-validate after channel accept in case settings or host changed while token was pending.
    const current = this.tryResolveTarget(pluginId, resolved.setting, resolved.item);
    const host = this.getRemoteHost(resolved.hostId);
    if (!sameForwardTarget(resolved, current) || !host || host !== initialHost || !host.isUp) {
      socket.destroy();
      return;
    }
    const activeSet = this.active.get(pluginId);
    if ((activeSet?.size ?? 0) >= this.maxConcurrentPerPlugin) {
      socket.destroy();
      return;
    }
    this.bridgeForward(pluginId, resolved, host, socket, initialData);
  }

  private bridgeForward(
    pluginId: string,
    resolved: ResolvedForwardTarget,
    host: RemoteHost,
    socket: net.Socket,
    initialData: Buffer
  ): void {
    const startedAt = new Date(this.clock.now()).toISOString();
    let bytesToHost = 0;
    let bytesFromHost = 0;
    let closed = false;
    let resumeTimer: ReturnType<typeof setInterval> | undefined;
    const child: RemoteChild = host.connect(resolved.target.address);

    const forward: ActiveForward = { pluginId, resolved, close: (reason) => finish(reason) };
    this.trackActiveForward(pluginId, forward);

    const stopResumeTimer = (): void => {
      if (!resumeTimer) return;
      clearInterval(resumeTimer);
      resumeTimer = undefined;
    };

    const finish = (reason: string): void => {
      if (closed) return;
      closed = true;
      stopResumeTimer();
      host.off('down', onHostDown);
      host.off('reset', onHostReset);
      child.off('exit', onChildExit);
      child.off('error', onChildError);
      child.stdout.off('data', onChildStdout);
      socket.off('data', onSocketData);
      socket.off('end', onSocketEnd);
      socket.off('close', onSocketClose);
      socket.off('error', onSocketError);

      this.untrackActiveForward(pluginId, forward);
      teardownForwardEndpoints(child, socket, reason);
      this.emitAudit(pluginId, resolved, startedAt, bytesToHost, bytesFromHost, reason);
    };

    const onSocketData = (chunk: Buffer): void => {
      if (closed || chunk.length === 0) return;
      bytesToHost += chunk.length;
      const ok = child.stdin.write(chunk);
      if (!ok && !socket.isPaused()) {
        socket.pause();
        child.stdin.once('drain', () => {
          if (!closed && !socket.destroyed && host.conn.link.backlogBytes <= this.linkLowWaterBytes) {
            socket.resume();
          }
        });
      }
      if (!closed && !socket.isPaused() && host.conn.link.backlogBytes >= this.linkHighWaterBytes) {
        socket.pause();
        if (!resumeTimer) {
          resumeTimer = setInterval(() => {
            if (closed || host.conn.link.backlogBytes <= this.linkLowWaterBytes) {
              stopResumeTimer();
              if (!closed && !socket.destroyed) socket.resume();
            }
          }, 25);
          resumeTimer.unref?.();
        }
      }
    };

    const onSocketEnd = (): void => {
      if (!closed && child.exitCode === null && !child.stdin.writableEnded) {
        child.stdin.end();
      }
    };
    const onSocketClose = (): void => finish('plugin_closed');
    const onSocketError = (): void => finish('plugin_error');
    const onChildExit = (): void => finish('remote_closed');
    const onChildError = (): void => finish('remote_error');
    const onHostDown = (): void => finish('host_disconnected');
    const onHostReset = (): void => finish('host_reset');

    const onChildStdout = (chunk: Buffer): void => {
      if (closed) return;
      bytesFromHost += chunk.length;
      if (!socket.destroyed) socket.write(chunk);
      // RemoteChild.stdout has no backpressure from the shared link: drop this forward if the
      // plugin stops reading so gateway memory stays bounded and agents on the link stay healthy.
      if (socket.writableLength + child.stdout.readableLength > this.maxBufferBytes) {
        finish('slow_consumer_buffer_exceeded');
      }
    };

    host.on('down', onHostDown);
    host.on('reset', onHostReset);
    child.on('exit', onChildExit);
    child.on('error', onChildError);
    child.stdout.on('data', onChildStdout);
    socket.on('data', onSocketData);
    socket.on('end', onSocketEnd);
    socket.on('close', onSocketClose);
    socket.on('error', onSocketError);

    if (initialData.length > 0) onSocketData(initialData);
  }

  private trackActiveForward(pluginId: string, forward: ActiveForward): void {
    let set = this.active.get(pluginId);
    if (!set) {
      set = new Set<ActiveForward>();
      this.active.set(pluginId, set);
    }
    set.add(forward);
  }

  private untrackActiveForward(pluginId: string, forward: ActiveForward): void {
    const bucket = this.active.get(pluginId);
    bucket?.delete(forward);
    if (bucket && bucket.size === 0) this.active.delete(pluginId);
  }

  private emitAudit(
    pluginId: string,
    resolved: ResolvedForwardTarget,
    startedAt: string,
    bytesToHost: number,
    bytesFromHost: number,
    reason: string
  ): void {
    const audit: HostForwardAuditEntry = {
      pluginId,
      setting: resolved.setting,
      item: resolved.item,
      host: resolved.hostId,
      startedAt,
      endedAt: new Date(this.clock.now()).toISOString(),
      bytesToHost,
      bytesFromHost,
      reason,
    };
    this.onAudit?.(audit);
    this.onLog?.(
      `[plugin-host-forward] plugin=${audit.pluginId} setting=${audit.setting} item=${audit.item} host=${audit.host} startedAt=${audit.startedAt} endedAt=${audit.endedAt} bytesToHost=${audit.bytesToHost} bytesFromHost=${audit.bytesFromHost} reason=${audit.reason}`
    );
  }
}

function teardownForwardEndpoints(child: RemoteChild, socket: net.Socket, reason: string): void {
  const forceKill =
    reason === 'slow_consumer_buffer_exceeded' ||
    reason === 'setting_changed' ||
    reason === 'plugin_closed' ||
    reason === 'gateway_shutdown';
  if (child.exitCode === null) {
    if (!forceKill && !child.stdin.writableEnded) child.stdin.end();
    child.kill(forceKill ? 'SIGKILL' : 'SIGTERM');
  }
  if (!socket.destroyed) {
    if (forceKill || reason === 'host_disconnected' || reason === 'host_reset') {
      socket.destroy();
    } else {
      socket.end();
    }
  }
}
