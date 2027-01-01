import fs from 'node:fs';
import path from 'node:path';
import { configDir } from '../../config/load.js';
import type { PluginCliSpec } from '../../ipc/plugin-cli.js';
import { CLI_NAMES } from '../../legacy-name.js';
import { pluginCliBinDir, selfInvocation, syncPluginCliShimsInDir } from '../reverse-cli-shim.js';
import type { GatewayPluginManifest } from './manifest.js';

export type PluginCliStatus = 'active' | 'inactive' | 'shadowed';
export type PluginCliCollisionReason = 'gateway_command' | 'plugin_command' | 'path_command';

export interface PluginCliCollision {
  readonly reason: PluginCliCollisionReason;
  /** Colliding gateway command, earlier plugin ID, or existing executable path on PATH. */
  readonly detail: string;
}

export interface PluginCliRemoteSkip {
  readonly host: string;
  readonly path: string;
}

export interface PluginCliEntry {
  readonly pluginId: string;
  readonly name: string;
  readonly cli: PluginCliSpec;
  readonly status: PluginCliStatus;
  readonly collision?: PluginCliCollision;
  readonly remoteSkips?: readonly PluginCliRemoteSkip[];
}

export interface PluginCliSource {
  readonly id: string;
  readonly manifest: GatewayPluginManifest;
  readonly runningWithCapability: boolean;
}

export interface ResolvePluginCliOptions {
  readonly pathEnv?: string;
  readonly excludeDirs?: readonly string[];
  readonly gatewayNames?: ReadonlySet<string>;
  readonly platform?: NodeJS.Platform;
}

function normalizeDir(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    if (platform === 'win32') return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Find an existing executable named `command` on `pathEnv`, ignoring `excludeDirs` (our own shim
 * directories) so our own generated shims never self-collide.
 */
export function findExistingCommandOnPath(
  command: string,
  pathEnv: string | undefined = process.env.PATH,
  excludeDirs: readonly string[] = [],
  platform: NodeJS.Platform = process.platform
): string | undefined {
  if (!pathEnv) return undefined;
  const excluded = new Set(excludeDirs.filter(Boolean).map(normalizeDir));
  const delim = platform === 'win32' ? ';' : ':';
  const exts = platform === 'win32' ? ['', '.exe', '.cmd', '.bat', '.com'] : [''];

  for (const rawDir of pathEnv.split(delim)) {
    const dir = rawDir.trim();
    if (!dir) continue;
    if (excluded.has(normalizeDir(dir))) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, `${command}${ext}`);
      if (isExecutableFile(candidate, platform)) {
        return candidate;
      }
    }
  }
  return undefined;
}

/**
 * Resolve every plugin's `contributes.cli` declaration in config order, detecting collisions with:
 *   1. gateway CLI names (`fleetherd`, `fh`, `talkcode`),
 *   2. an earlier enabled plugin's CLI command name,
 *   3. an existing executable on PATH (excluding our own shim dirs).
 */
export function resolvePluginCliCommands(
  sources: readonly PluginCliSource[],
  options: ResolvePluginCliOptions = {}
): PluginCliEntry[] {
  const gatewayNames = options.gatewayNames ?? new Set<string>(CLI_NAMES);
  const platform = options.platform ?? process.platform;
  const pathEnv = options.pathEnv !== undefined ? options.pathEnv : process.env.PATH;
  const excludeDirs = options.excludeDirs ?? [path.join(configDir(), 'bin'), pluginCliBinDir()];

  const claimedByPlugin = new Map<string, string>();
  const entries: PluginCliEntry[] = [];

  for (const source of sources) {
    const cli = source.manifest.contributes?.cli;
    if (!cli) continue;

    if (gatewayNames.has(cli.name)) {
      entries.push({
        pluginId: source.id,
        name: cli.name,
        cli,
        status: 'shadowed',
        collision: { reason: 'gateway_command', detail: cli.name },
      });
      continue;
    }

    const earlier = claimedByPlugin.get(cli.name);
    if (earlier !== undefined) {
      entries.push({
        pluginId: source.id,
        name: cli.name,
        cli,
        status: 'shadowed',
        collision: { reason: 'plugin_command', detail: earlier },
      });
      continue;
    }

    const existingOnPath = findExistingCommandOnPath(cli.name, pathEnv, excludeDirs, platform);
    if (existingOnPath !== undefined) {
      entries.push({
        pluginId: source.id,
        name: cli.name,
        cli,
        status: 'shadowed',
        collision: { reason: 'path_command', detail: existingOnPath },
      });
      continue;
    }

    claimedByPlugin.set(cli.name, source.id);
    entries.push({
      pluginId: source.id,
      name: cli.name,
      cli,
      status: source.runningWithCapability ? 'active' : 'inactive',
    });
  }

  return entries;
}

export function formatPluginCliCollisionLog(entry: PluginCliEntry): string | undefined {
  if (!entry.collision) return undefined;
  switch (entry.collision.reason) {
    case 'gateway_command':
      return `[plugin:${entry.pluginId}] skipped CLI command "${entry.name}": collides with gateway command "${entry.collision.detail}"`;
    case 'plugin_command':
      return `[plugin:${entry.pluginId}] skipped CLI command "${entry.name}": collides with earlier plugin "${entry.collision.detail}"`;
    case 'path_command':
      return `[plugin:${entry.pluginId}] skipped CLI command "${entry.name}": collides with existing command on PATH (${entry.collision.detail})`;
  }
}

export interface PluginCliManagerOptions {
  /** Override shim directory (defaults to `<configDir>/plugin-bin`). */
  readonly shimDir?: () => string;
  /** Override gateway bin directory excluded from PATH checks. */
  readonly gatewayBinDir?: () => string;
  /** Override PATH lookup string (for tests). */
  readonly pathEnv?: () => string | undefined;
  /** Override self invocation (for tests). */
  readonly selfInvocation?: () => { command: string; args: string[] } | null;
  /** Set false to disable writing shims on disk (e.g. unit tests without shim dir). */
  readonly writeShims?: boolean;
  readonly warn?: (msg: string) => void;
  readonly onActiveChanged?: (activeNames: readonly string[]) => void;
}

export class PluginCliManager {
  private readonly shimDirFn: () => string;
  private readonly gatewayBinDirFn: () => string;
  private readonly pathEnvFn: () => string | undefined;
  private readonly selfInvocationFn: () => { command: string; args: string[] } | null;
  private readonly writeShims: boolean;
  private readonly warn: (msg: string) => void;
  private readonly onActiveChanged: ((activeNames: readonly string[]) => void) | undefined;

  private entries: PluginCliEntry[] = [];
  private readonly byPlugin = new Map<string, PluginCliEntry>();
  private readonly activeByName = new Map<string, PluginCliEntry>();
  private readonly loggedCollisions = new Set<string>();
  /** hostId -> (commandName -> existingPathOnHost) */
  private readonly remoteSkipsByHost = new Map<string, Map<string, string>>();
  private lastActiveKey = '';

  constructor(options: PluginCliManagerOptions = {}) {
    this.shimDirFn = options.shimDir ?? pluginCliBinDir;
    this.gatewayBinDirFn = options.gatewayBinDir ?? (() => path.join(configDir(), 'bin'));
    this.pathEnvFn = options.pathEnv ?? (() => process.env.PATH);
    this.selfInvocationFn = options.selfInvocation ?? selfInvocation;
    this.writeShims = options.writeShims ?? true;
    this.warn = options.warn ?? ((msg) => console.warn(msg));
    this.onActiveChanged = options.onActiveChanged;
  }

  sync(sources: readonly PluginCliSource[]): void {
    const dir = this.shimDirFn();
    const resolved = resolvePluginCliCommands(sources, {
      pathEnv: this.pathEnvFn(),
      excludeDirs: [this.gatewayBinDirFn(), dir],
    });

    this.entries = resolved;
    this.byPlugin.clear();
    this.activeByName.clear();
    const activeNames: string[] = [];

    for (const entry of resolved) {
      this.byPlugin.set(entry.pluginId, entry);
      if (entry.status === 'active') {
        this.activeByName.set(entry.name, entry);
        activeNames.push(entry.name);
      } else if (entry.status === 'shadowed' && entry.collision) {
        const logKey = `${entry.pluginId}:${entry.name}:${entry.collision.reason}:${entry.collision.detail}`;
        if (!this.loggedCollisions.has(logKey)) {
          this.loggedCollisions.add(logKey);
          const msg = formatPluginCliCollisionLog(entry);
          if (msg) this.warn(msg);
        }
      }
    }

    if (this.writeShims) {
      try {
        syncPluginCliShimsInDir(dir, activeNames, this.selfInvocationFn());
      } catch (e) {
        this.warn(`[plugin-cli] failed to sync shims: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    const activeKey = activeNames.join('\0');
    if (activeKey !== this.lastActiveKey) {
      this.lastActiveKey = activeKey;
      this.onActiveChanged?.(activeNames);
    }
  }

  activeCommandNames(): string[] {
    return [...this.activeByName.keys()];
  }

  activeEntryForPlugin(pluginId: string): PluginCliEntry | undefined {
    const entry = this.byPlugin.get(pluginId);
    return entry?.status === 'active' ? entry : undefined;
  }

  lookupActiveByCommand(command: string): PluginCliEntry | undefined {
    return this.activeByName.get(command);
  }

  viewForPlugin(pluginId: string): PluginCliEntry | undefined {
    const entry = this.byPlugin.get(pluginId);
    if (!entry) return undefined;
    const remoteSkips: PluginCliRemoteSkip[] = [];
    for (const [host, skips] of this.remoteSkipsByHost) {
      const p = skips.get(entry.name);
      if (p !== undefined) remoteSkips.push({ host, path: p });
    }
    return remoteSkips.length > 0 ? { ...entry, remoteSkips } : entry;
  }

  recordRemoteSkips(hostId: string, skipped: ReadonlyArray<{ name: string; path: string }>): void {
    if (skipped.length === 0) {
      this.remoteSkipsByHost.delete(hostId);
      return;
    }
    const map = new Map<string, string>();
    for (const item of skipped) {
      map.set(item.name, item.path);
      const entry = this.activeByName.get(item.name);
      const owner = entry ? `plugin:${entry.pluginId}` : 'plugin-cli';
      const logKey = `remote:${hostId}:${item.name}:${item.path}`;
      if (!this.loggedCollisions.has(logKey)) {
        this.loggedCollisions.add(logKey);
        this.warn(
          `[${owner}] skipped CLI command "${item.name}" on host "${hostId}": collides with existing command on PATH (${item.path})`
        );
      }
    }
    this.remoteSkipsByHost.set(hostId, map);
  }

  clearRemoteSkips(hostId: string): void {
    this.remoteSkipsByHost.delete(hostId);
  }
}
