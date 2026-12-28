import fs from 'node:fs';
import type { Config } from '../../config/schema.js';
import { packageVersion } from '../../remote/binaries.js';
import type { PluginCapabilityRegistry } from './capabilities.js';
import type { PluginLogLine } from './frames.js';
import {
  launchGatewayPlugin,
  type LaunchGatewayPluginOptions,
  type PluginExitInfo,
  type PluginLauncherClock,
  type PluginLauncherTimeouts,
  type RunningGatewayPlugin,
} from './launcher.js';
import type { ValidatedGatewayPlugin } from './manifest.js';
import {
  resolveTrustedGatewayPlugins,
  type GatewayPluginDecision,
} from './trusted.js';

export type GatewayPluginState =
  | 'starting'
  | 'running'
  | 'stopping'
  | 'stopped'
  | 'failed'
  | 'rejected'
  | 'disabled';

export interface GatewayPluginSnapshot {
  readonly id?: string;
  readonly path: string;
  readonly state: GatewayPluginState;
  readonly name?: string;
  readonly version?: string;
  readonly pid?: number;
  readonly reason?: string;
  readonly capabilities?: readonly string[];
  readonly updatedAt: number;
}

export type GatewayPluginStateListener = (
  snapshots: readonly GatewayPluginSnapshot[],
  changed: GatewayPluginSnapshot
) => void;

export interface RejectedPluginNotice {
  readonly id?: string;
  readonly path: string;
  readonly reason: string;
}

export interface PluginReconcilePlan {
  readonly starting: readonly string[];
  readonly restarting: readonly string[];
  readonly stopping: readonly string[];
  readonly rejected: readonly RejectedPluginNotice[];
  readonly unchanged: readonly string[];
}

export type GatewayPluginSupervisorConfig = Pick<Config, 'agents' | 'platforms' | 'plugins'>;

export interface GatewayPluginSupervisorOptions {
  readonly gatewayVersion?: string;
  readonly homeDir?: string;
  readonly registry?: PluginCapabilityRegistry;
  readonly clock?: PluginLauncherClock;
  readonly timeouts?: Partial<PluginLauncherTimeouts>;
  readonly onLog?: (message: string) => void;
  readonly onStderr?: (pluginId: string, entry: PluginLogLine) => void;
  readonly redact?: (text: string) => string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly secretEnv?: ReadonlySet<string>;
  readonly launch?: (
    plugin: ValidatedGatewayPlugin,
    options: LaunchGatewayPluginOptions
  ) => RunningGatewayPlugin;
}

interface DesiredStartable {
  readonly configPath: string;
  readonly plugin: ValidatedGatewayPlugin;
  readonly fingerprint: string;
}

interface DesiredState {
  readonly entries: readonly GatewayPluginDecision[];
  readonly startable: readonly DesiredStartable[];
  readonly byId: ReadonlyMap<string, DesiredStartable>;
  readonly rejectedIds: ReadonlySet<string>;
}

interface ActivePlugin {
  readonly id: string;
  readonly path: string;
  readonly name: string;
  readonly version: string;
  readonly fingerprint: string;
  readonly proc: RunningGatewayPlugin;
  state: 'starting' | 'running' | 'stopping';
  capabilities?: readonly string[];
  updatedAt: number;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        )
      : v
  );
}

function entryFileFingerprint(entryPath: string): string {
  try {
    const stat = fs.statSync(entryPath, { bigint: true });
    return `${stat.mtimeNs.toString()}:${stat.size.toString()}`;
  } catch {
    return 'missing';
  }
}

function pluginFingerprint(plugin: ValidatedGatewayPlugin): string {
  return JSON.stringify([
    plugin.dir,
    plugin.entryPath,
    entryFileFingerprint(plugin.entryPath),
    canonicalJson(plugin.manifest),
  ]);
}

const EMPTY_PLAN: PluginReconcilePlan = Object.freeze({
  starting: Object.freeze([]),
  restarting: Object.freeze([]),
  stopping: Object.freeze([]),
  rejected: Object.freeze([]),
  unchanged: Object.freeze([]),
});

/**
 * Combine live and next platform entries for forbidden-root checks during `/reload`:
 * newly added Web UI `files.roots` take effect immediately while live roots stay protected
 * until the daemon restarts.
 */
export function mergePluginCheckPlatforms(
  live: Config['platforms'],
  next: Config['platforms']
): Config['platforms'] {
  const merged: Record<string, Config['platforms'][string]> = { ...next };
  for (const [id, entry] of Object.entries(live)) {
    if (!(id in merged)) {
      merged[id] = entry;
      continue;
    }
    const nextEntry = merged[id];
    if (entry.type === 'webui' && nextEntry?.type === 'webui') {
      const liveRoots = entry.files?.roots ?? [];
      const nextRoots = nextEntry.files?.roots ?? [];
      if (liveRoots.length > 0 && nextRoots.length > 0) {
        merged[id] = {
          ...nextEntry,
          files: { ...nextEntry.files, roots: [...new Set([...nextRoots, ...liveRoots])] },
        };
      } else if (liveRoots.length > 0 && !nextEntry.files?.roots?.length) {
        merged[id] = {
          ...nextEntry,
          files: { ...entry.files, roots: [...liveRoots] },
        };
      }
    }
  }
  return merged;
}

export class GatewayPluginSupervisor {
  private readonly gatewayVersion: string;
  private readonly options: GatewayPluginSupervisorOptions;
  private readonly launchFn: (
    plugin: ValidatedGatewayPlugin,
    options: LaunchGatewayPluginOptions
  ) => RunningGatewayPlugin;
  private readonly onLog: (message: string) => void;
  private readonly now: () => number;

  private readonly active = new Map<string, ActivePlugin>();
  private readonly terminal = new Map<string, GatewayPluginSnapshot>();
  private readonly plannedFingerprints = new Map<string, string>();
  private readonly listeners = new Set<GatewayPluginStateListener>();

  private lastEntries: readonly GatewayPluginDecision[] = [];
  private lastUpdatedAt = 0;
  private pendingDesired: DesiredState | undefined;
  private reconcileRunning = false;
  private idleWaiters: Array<() => void> = [];
  private stopped = false;
  private stopPromise: Promise<void> | undefined;

  constructor(options: GatewayPluginSupervisorOptions = {}) {
    this.options = options;
    this.gatewayVersion = options.gatewayVersion ?? packageVersion();
    this.launchFn = options.launch ?? launchGatewayPlugin;
    this.onLog = options.onLog ?? ((msg) => console.log(msg));
    this.now = options.clock?.now ?? (() => Date.now());
  }

  subscribe(listener: GatewayPluginStateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  list(): readonly GatewayPluginSnapshot[] {
    const snapshots: GatewayPluginSnapshot[] = [];
    const seenIds = new Set<string>();

    for (const entry of this.lastEntries) {
      const snap = this.snapshotForEntry(entry);
      if (snap.id) seenIds.add(snap.id);
      snapshots.push(snap);
    }

    for (const active of this.active.values()) {
      if (seenIds.has(active.id)) continue;
      seenIds.add(active.id);
      snapshots.push(this.snapshotForActive(active));
    }

    for (const [id, term] of this.terminal) {
      if (seenIds.has(id)) continue;
      snapshots.push(term);
    }

    return snapshots;
  }

  whenIdle(): Promise<void> {
    if (!this.reconcileRunning && this.pendingDesired === undefined) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  configure(config: GatewayPluginSupervisorConfig): PluginReconcilePlan {
    if (this.stopped) return EMPTY_PLAN;

    const configured = config.plugins ?? [];
    if (
      configured.length === 0 &&
      this.active.size === 0 &&
      this.lastEntries.length === 0 &&
      this.plannedFingerprints.size === 0 &&
      this.terminal.size === 0
    ) {
      return EMPTY_PLAN;
    }

    const resolved = resolveTrustedGatewayPlugins(
      config,
      this.gatewayVersion,
      this.options.homeDir ? { homeDir: this.options.homeDir } : {}
    );
    const desired = this.buildDesired(resolved.entries);
    const plan = this.computePlan(desired);

    this.lastEntries = desired.entries;
    this.lastUpdatedAt = this.now();
    this.plannedFingerprints.clear();
    for (const item of desired.startable) {
      this.plannedFingerprints.set(item.plugin.id, item.fingerprint);
    }

    for (const rej of plan.rejected) {
      const target = rej.id ? `${rej.id} (${rej.path})` : rej.path;
      this.safeLog(`[plugins] rejected ${target}: ${rej.reason}`);
      this.emitChange({
        ...(rej.id ? { id: rej.id } : {}),
        path: rej.path,
        state: 'rejected',
        reason: rej.reason,
        updatedAt: this.lastUpdatedAt,
      });
    }

    this.pendingDesired = desired;
    if (!this.reconcileRunning) {
      void this.drainReconcile();
    }
    return plan;
  }

  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopped = true;
    this.pendingDesired = undefined;

    if (this.active.size === 0 && !this.reconcileRunning) {
      this.stopPromise = Promise.resolve();
      return this.stopPromise;
    }

    this.stopPromise = this.performStop();
    return this.stopPromise;
  }

  private async performStop(): Promise<void> {
    await this.stopAllActive('gateway shutdown');
    await this.whenIdle();
    // Catch any process started right as stop() was entered.
    if (this.active.size > 0) {
      await this.stopAllActive('gateway shutdown');
    }
  }

  private async stopAllActive(reason: string): Promise<void> {
    const running = [...this.active.values()];
    if (running.length === 0) return;
    await Promise.allSettled(running.map((entry) => this.stopActivePlugin(entry, reason)));
  }

  private buildDesired(entries: readonly GatewayPluginDecision[]): DesiredState {
    const startable: DesiredStartable[] = [];
    const byId = new Map<string, DesiredStartable>();
    const rejectedIds = new Set<string>();

    for (const decision of entries) {
      if (decision.status === 'enabled') {
        const item: DesiredStartable = {
          configPath: decision.entry.path,
          plugin: decision.plugin,
          fingerprint: pluginFingerprint(decision.plugin),
        };
        startable.push(item);
        byId.set(decision.plugin.id, item);
      } else if (decision.status === 'rejected' && decision.pluginId) {
        rejectedIds.add(decision.pluginId);
      }
    }

    return { entries, startable, byId, rejectedIds };
  }

  private computePlan(desired: DesiredState): PluginReconcilePlan {
    const starting: string[] = [];
    const restarting: string[] = [];
    const stopping: string[] = [];
    const unchanged: string[] = [];
    const rejected: RejectedPluginNotice[] = [];

    for (const decision of desired.entries) {
      if (decision.status === 'rejected') {
        rejected.push({
          ...(decision.pluginId ? { id: decision.pluginId } : {}),
          path: decision.entry.path,
          reason: decision.reason,
        });
      }
    }

    const knownIds = new Set<string>([...this.active.keys(), ...this.plannedFingerprints.keys()]);
    for (const id of knownIds) {
      if (!desired.byId.has(id)) {
        stopping.push(id);
      }
    }

    for (const item of desired.startable) {
      const id = item.plugin.id;
      const running = this.active.get(id);
      const prevFp = running?.fingerprint ?? this.plannedFingerprints.get(id);
      if (prevFp === undefined) {
        starting.push(id);
      } else if (prevFp !== item.fingerprint) {
        restarting.push(id);
      } else if (running && running.state !== 'stopping') {
        unchanged.push(id);
      } else if (!running && this.terminal.has(id)) {
        starting.push(id);
      } else {
        unchanged.push(id);
      }
    }

    return { starting, restarting, stopping, rejected, unchanged };
  }

  private async drainReconcile(): Promise<void> {
    if (this.reconcileRunning) return;
    this.reconcileRunning = true;
    try {
      while (!this.stopped && this.pendingDesired !== undefined) {
        const next = this.pendingDesired;
        this.pendingDesired = undefined;
        await this.reconcileOnce(next);
      }
    } finally {
      this.reconcileRunning = false;
      const waiters = this.idleWaiters;
      this.idleWaiters = [];
      for (const resolve of waiters) resolve();
    }
  }

  private async reconcileOnce(desired: DesiredState): Promise<void> {
    const toStop: Array<{ entry: ActivePlugin; reason: string }> = [];
    for (const [id, entry] of this.active) {
      const target = desired.byId.get(id);
      if (!target) {
        const reason = desired.rejectedIds.has(id)
          ? 'rejected by reload'
          : 'removed or disabled by reload';
        toStop.push({ entry, reason });
      } else if (entry.fingerprint !== target.fingerprint) {
        toStop.push({ entry, reason: 'reloaded' });
      }
    }

    if (toStop.length > 0) {
      await Promise.allSettled(
        toStop.map(({ entry, reason }) => this.stopActivePlugin(entry, reason))
      );
    }

    if (this.stopped || this.pendingDesired !== undefined) return;

    for (const [id] of this.terminal) {
      if (!desired.byId.has(id)) {
        this.terminal.delete(id);
      }
    }

    for (const item of desired.startable) {
      if (this.stopped || this.pendingDesired !== undefined) return;
      if (this.active.has(item.plugin.id)) continue;
      this.startPlugin(item);
    }
  }

  private async stopActivePlugin(entry: ActivePlugin, reason: string): Promise<void> {
    if (entry.state !== 'stopping') {
      entry.state = 'stopping';
      entry.updatedAt = this.now();
      this.emitChange(this.snapshotForActive(entry));
    }
    try {
      await entry.proc.stop(reason);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.safeLog(`[plugin:${entry.id}] error while stopping: ${detail}`);
    }
    if (this.active.get(entry.id)?.proc === entry.proc) {
      this.active.delete(entry.id);
    }
  }

  private startPlugin(item: DesiredStartable): void {
    const { plugin, configPath, fingerprint } = item;
    this.terminal.delete(plugin.id);

    const launchOpts: LaunchGatewayPluginOptions = {
      gatewayVersion: this.gatewayVersion,
      ...(this.options.registry ? { registry: this.options.registry } : {}),
      ...(this.options.clock ? { clock: this.options.clock } : {}),
      ...(this.options.timeouts ? { timeouts: this.options.timeouts } : {}),
      ...(this.options.redact ? { redact: this.options.redact } : {}),
      ...(this.options.env ? { env: this.options.env } : {}),
      ...(this.options.platform ? { platform: this.options.platform } : {}),
      ...(this.options.secretEnv ? { secretEnv: this.options.secretEnv } : {}),
      onLog: (message) => this.safeLog(message),
      ...(this.options.onStderr
        ? { onStderr: (entry: PluginLogLine) => this.options.onStderr?.(plugin.id, entry) }
        : {}),
    };

    const proc = this.launchFn(plugin, launchOpts);
    const active: ActivePlugin = {
      id: plugin.id,
      path: configPath,
      name: plugin.manifest.name,
      version: plugin.manifest.version,
      fingerprint,
      proc,
      state: 'starting',
      updatedAt: this.now(),
    };
    this.active.set(plugin.id, active);
    this.emitChange(this.snapshotForActive(active));

    void proc.ready.then(
      (info) => {
        if (this.active.get(plugin.id)?.proc !== proc || active.state === 'stopping') return;
        active.state = 'running';
        active.capabilities = info.grantedCapabilities;
        active.updatedAt = this.now();
        this.safeLog(
          `[plugin:${plugin.id}] ready (v${plugin.manifest.version}, pid=${proc.pid ?? '?'})`
        );
        this.emitChange(this.snapshotForActive(active));
      },
      () => {
        // Handled uniformly in proc.exited so failures are logged and recorded once.
      }
    );

    void proc.exited.then((exitInfo) => this.handlePluginExit(active, exitInfo));
  }

  private handlePluginExit(active: ActivePlugin, exitInfo: PluginExitInfo): void {
    const isCurrent = this.active.get(active.id)?.proc === active.proc;
    if (isCurrent) {
      this.active.delete(active.id);
    } else if (this.active.has(active.id)) {
      return;
    }

    const updatedAt = this.now();
    if (this.stopped) {
      const snap: GatewayPluginSnapshot = {
        id: active.id,
        path: active.path,
        name: active.name,
        version: active.version,
        state: 'stopped',
        updatedAt,
      };
      this.terminal.set(active.id, snap);
      this.emitChange(snap);
      return;
    }

    if (exitInfo.stoppedByGateway) {
      const snap: GatewayPluginSnapshot = {
        id: active.id,
        path: active.path,
        name: active.name,
        version: active.version,
        state: 'stopped',
        updatedAt,
      };
      this.emitChange(snap);
      return;
    }

    this.safeLog(`[plugin:${active.id}] ⚠️ ${exitInfo.reason}`);
    const snap: GatewayPluginSnapshot = {
      id: active.id,
      path: active.path,
      name: active.name,
      version: active.version,
      state: 'failed',
      reason: exitInfo.reason,
      updatedAt,
    };
    this.terminal.set(active.id, snap);
    this.emitChange(snap);
  }

  private snapshotForActive(active: ActivePlugin): GatewayPluginSnapshot {
    return {
      id: active.id,
      path: active.path,
      name: active.name,
      version: active.version,
      state: active.state,
      ...(active.proc.pid !== undefined ? { pid: active.proc.pid } : {}),
      ...(active.capabilities ? { capabilities: active.capabilities } : {}),
      updatedAt: active.updatedAt,
    };
  }

  private snapshotForEntry(decision: GatewayPluginDecision): GatewayPluginSnapshot {
    if (decision.status === 'disabled') {
      return {
        path: decision.entry.path,
        state: 'disabled',
        updatedAt: this.lastUpdatedAt,
      };
    }
    if (decision.status === 'rejected') {
      return {
        ...(decision.pluginId ? { id: decision.pluginId } : {}),
        path: decision.entry.path,
        state: 'rejected',
        reason: decision.reason,
        updatedAt: this.lastUpdatedAt,
      };
    }

    const id = decision.plugin.id;
    const active = this.active.get(id);
    if (active) return this.snapshotForActive(active);
    const term = this.terminal.get(id);
    if (term) return term;
    return {
      id,
      path: decision.entry.path,
      name: decision.plugin.manifest.name,
      version: decision.plugin.manifest.version,
      state: this.stopped ? 'stopped' : 'starting',
      updatedAt: this.lastUpdatedAt,
    };
  }

  private emitChange(changed: GatewayPluginSnapshot): void {
    if (this.listeners.size === 0) return;
    const snapshot = this.list();
    for (const listener of [...this.listeners]) {
      try {
        listener(snapshot, changed);
      } catch {
        // Subscriber errors must never disrupt plugin supervision.
      }
    }
  }

  private safeLog(message: string): void {
    try {
      this.onLog(message);
    } catch {
      // Log callback errors must never crash the supervisor.
    }
  }
}
