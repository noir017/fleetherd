import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect } from 'vitest';
import {
  buildConfigYaml,
  type DaemonPluginOption,
  type GatewayHandle,
} from '../e2e/webui/harness.js';
export {
  buildCleanTestEnv,
  stripAgentEnv,
  stripGatewayPathEntries,
} from '../../src/test-utils/agent-env.test-helpers.js';
import { ensureExamplePlugins } from './ensure-artifacts.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(THIS_DIR, '../..');
export const GO_EXAMPLE_DIR = path.join(REPO_ROOT, 'examples', 'gateway-go');
export const TS_EXAMPLE_DIR = path.join(REPO_ROOT, 'examples', 'gateway-typescript');
export const GO_EXAMPLE_BIN = path.join(GO_EXAMPLE_DIR, 'bin', 'echo-go');
export const TS_SDK_ENTRY = path.join(REPO_ROOT, 'sdk', 'typescript', 'dist', 'index.js');
export const TS_EXAMPLE_ENTRY = path.join(TS_EXAMPLE_DIR, 'dist', 'index.js');
export const GO_COLLAB_DIR = path.join(REPO_ROOT, 'examples', 'gateway-collab-go');
export const TS_COLLAB_DIR = path.join(REPO_ROOT, 'examples', 'gateway-collab-typescript');
export const GO_COLLAB_BIN = path.join(GO_COLLAB_DIR, 'bin', 'collab-go');
export const TS_COLLAB_ENTRY = path.join(TS_COLLAB_DIR, 'dist', 'index.js');

export interface ProcessEntry {
  readonly pid: number;
  readonly ppid: number;
  readonly stat: string;
  readonly args: string;
}

export interface ApiPluginItem {
  readonly id: string;
  readonly dirName: string;
  readonly name: string;
  readonly version?: string;
  readonly state: string;
  readonly reason?: string;
  readonly failureCount: number;
  readonly nextRetryAt?: number;
  readonly hasSettings: boolean;
  readonly needsAttention: boolean;
}

export interface ApiPluginDetail {
  readonly ok: true;
  readonly plugin: ApiPluginItem;
  readonly settings?: {
    readonly revision: number;
    readonly groups: ReadonlyArray<{
      readonly name: string;
      readonly items: ReadonlyArray<{
        readonly key: string;
        readonly value?: string | number | boolean;
        readonly default?: string | number | boolean;
        readonly isDefault: boolean;
      }>;
    }>;
  };
}

export interface ApiPluginLogs {
  readonly ok: true;
  readonly pluginId: string;
  readonly entries: ReadonlyArray<{
    readonly ts: number;
    readonly line: string;
    readonly truncated?: boolean;
  }>;
}

export interface WebuiPluginClient {
  list(): Promise<readonly ApiPluginItem[]>;
  detail(id: string): Promise<ApiPluginDetail>;
  logs(id: string, limit?: number): Promise<ApiPluginLogs>;
  updateSettings(body: {
    id: string;
    revision: number;
    set?: Record<string, unknown>;
    unset?: readonly string[];
  }): Promise<{ status: number; body: Record<string, unknown> }>;
}

/** Ensure all gateway plugin example artifacts are built for the current host arch and up to date. */
export function assertBuiltExamples(): void {
  ensureExamplePlugins();
}

export function createSettingsProbePlugin(tmpRoot: string, id: string): { dir: string; entryPath: string } {
  const dir = path.join(tmpRoot, id);
  fs.mkdirSync(dir, { recursive: true });
  const manifest = {
    id,
    name: `Settings Probe (${id})`,
    version: '0.1.0',
    apiVersion: 1,
    entry: { runtime: 'node', path: 'index.mjs' },
    contributes: {
      settings: [
        {
          key: 'greeting',
          title: 'Greeting',
          type: 'string',
          default: 'hello',
        },
        {
          key: 'interval.sec',
          title: 'Interval Seconds',
          type: 'integer',
          default: 15,
          min: 1,
          max: 300,
        },
      ],
    },
  };
  fs.writeFileSync(path.join(dir, 'fleetherd-gateway-plugin.json'), JSON.stringify(manifest, null, 2));
  const sdkUrl = pathToFileURL(TS_SDK_ENTRY).href;
  const entryPath = path.join(dir, 'index.mjs');
  fs.writeFileSync(
    entryPath,
    [
      `import { METHODS, runStdioPlugin } from ${JSON.stringify(sdkUrl)};`,
      `const ID = ${JSON.stringify(id)};`,
      'void runStdioPlugin({',
      '  id: ID,',
      "  version: '0.1.0',",
      '  onInitialized: async (_info, { request }) => {',
      '    try {',
      '      const reply = await request(METHODS.ping, { payload: `hello-from-${ID}` });',
      '      console.error(`[${ID}] gateway ping reply:`, JSON.stringify(reply));',
      '    } catch (err) {',
      '      console.error(`[${ID}] gateway ping failed:`, err);',
      '    }',
      '  },',
      '  handlers: {',
      "    'settings.changed': async (params, { request }) => {",
      '      console.error(`[${ID}] settings.changed:`, JSON.stringify(params));',
      "      const values = params && typeof params === 'object' && 'values' in params ? params.values : {};",
      "      const greeting = values && typeof values === 'object' && 'greeting' in values ? String(values.greeting) : 'none';",
      '      const reply = await request(METHODS.ping, { payload: `ping-after-settings:${greeting}` });',
      '      console.error(`[${ID}] settings ping reply:`, JSON.stringify(reply));',
      '      return {};',
      '    },',
      '  },',
      '  onShutdown: () => {',
      '    console.error(`[${ID}] shutting down`);',
      '  },',
      '});',
      '',
    ].join('\n')
  );
  return { dir, entryPath };
}

export function createDisabledProbePlugin(tmpRoot: string, id: string): { dir: string; entryPath: string } {
  const dir = path.join(tmpRoot, id);
  fs.mkdirSync(dir, { recursive: true });
  const manifest = {
    id,
    name: `Disabled Probe (${id})`,
    version: '0.1.0',
    apiVersion: 1,
    entry: { runtime: 'node', path: 'index.mjs' },
  };
  fs.writeFileSync(path.join(dir, 'fleetherd-gateway-plugin.json'), JSON.stringify(manifest, null, 2));
  const entryPath = path.join(dir, 'index.mjs');
  fs.writeFileSync(entryPath, 'process.stderr.write("disabled plugin should never run\\n"); process.exit(1);\n');
  return { dir, entryPath };
}

function readLinuxProcTable(): ProcessEntry[] {
  const out: ProcessEntry[] = [];
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    let statRaw: string;
    try {
      statRaw = fs.readFileSync(`/proc/${name}/stat`, 'utf8');
    } catch {
      continue;
    }
    const closeParen = statRaw.lastIndexOf(')');
    if (closeParen < 0) continue;
    const comm = statRaw.slice(statRaw.indexOf('(') + 1, closeParen);
    const rest = statRaw.slice(closeParen + 2).trim().split(/\s+/);
    const state = rest[0] ?? '';
    if (!state || state.startsWith('Z')) continue;
    const ppid = Number(rest[1]);
    if (!Number.isInteger(ppid)) continue;
    let args = comm;
    try {
      const cmdRaw = fs.readFileSync(`/proc/${name}/cmdline`, 'utf8');
      const joined = cmdRaw.split('\0').filter(Boolean).join(' ');
      if (joined) args = joined;
    } catch {
      // kernel thread or exited
    }
    out.push({ pid, ppid, stat: state, args });
  }
  return out;
}

export function readProcessTable(): ProcessEntry[] {
  let raw: string;
  try {
    raw = execFileSync('ps', ['-eo', 'pid=,ppid=,stat=,args='], { encoding: 'utf8' });
  } catch (err) {
    if (process.platform === 'linux' && (err as NodeJS.ErrnoException).code === 'ENOENT') {
      return readLinuxProcTable();
    }
    throw err;
  }
  const out: ProcessEntry[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(trimmed);
    if (!match) continue;
    const stat = match[3]!;
    if (stat.startsWith('Z')) continue;
    out.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      stat,
      args: match[4]!,
    });
  }
  return out;
}

export function listDescendantProcesses(rootPid: number): ProcessEntry[] {
  const table = readProcessTable();
  const byPpid = new Map<number, ProcessEntry[]>();
  for (const proc of table) {
    const list = byPpid.get(proc.ppid);
    if (list) list.push(proc);
    else byPpid.set(proc.ppid, [proc]);
  }
  const result: ProcessEntry[] = [];
  const queue = [rootPid];
  const seen = new Set<number>([rootPid]);
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const child of byPpid.get(current) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      result.push(child);
      queue.push(child.pid);
    }
  }
  return result;
}

export function isProcessAlive(pid: number): boolean {
  return readProcessTable().some((p) => p.pid === pid);
}

export function findPluginPids(gatewayPid: number, pathNeedle: string): number[] {
  return listDescendantProcesses(gatewayPid)
    .filter((p) => p.args.includes(pathNeedle))
    .map((p) => p.pid);
}

export async function waitFor<T>(
  check: () => Promise<T | false | undefined | null> | T | false | undefined | null,
  opts: {
    readonly timeoutMs: number;
    readonly intervalMs?: number;
    readonly label: string;
    readonly diagnose?: () => Promise<string> | string;
  }
): Promise<T> {
  const intervalMs = opts.intervalMs ?? 50;
  const deadline = Date.now() + opts.timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value !== false && value !== undefined && value !== null) {
        return value;
      }
      lastError = undefined;
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  const extra = opts.diagnose ? `\n--- diagnostics ---\n${await opts.diagnose()}` : '';
  const errNote = lastError instanceof Error ? `\nlast error: ${lastError.message}` : '';
  throw new Error(`Timed out after ${opts.timeoutMs}ms waiting for ${opts.label}${errNote}${extra}`);
}

export async function loginWebui(baseUrl: string, secret: string): Promise<WebuiPluginClient> {
  const loginRes = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl },
    body: JSON.stringify({ token: secret }),
  });
  if (!loginRes.ok) {
    throw new Error(`WebUI login failed (${loginRes.status}): ${await loginRes.text()}`);
  }
  const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  if (!cookie) {
    throw new Error('WebUI login returned no session cookie');
  }

  return {
    async list(): Promise<readonly ApiPluginItem[]> {
      const res = await fetch(`${baseUrl}/api/gateway-plugins`, { headers: { cookie } });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; plugins: ApiPluginItem[] };
      expect(body.ok).toBe(true);
      return body.plugins;
    },
    async detail(id: string): Promise<ApiPluginDetail> {
      const res = await fetch(`${baseUrl}/api/gateway-plugins/detail?id=${encodeURIComponent(id)}`, {
        headers: { cookie },
      });
      expect(res.status).toBe(200);
      return (await res.json()) as ApiPluginDetail;
    },
    async logs(id: string, limit = 200): Promise<ApiPluginLogs> {
      const res = await fetch(
        `${baseUrl}/api/gateway-plugins/logs?id=${encodeURIComponent(id)}&limit=${limit}`,
        { headers: { cookie } }
      );
      expect(res.status).toBe(200);
      return (await res.json()) as ApiPluginLogs;
    },
    async updateSettings(payload): Promise<{ status: number; body: Record<string, unknown> }> {
      const res = await fetch(`${baseUrl}/api/gateway-plugins/settings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie, origin: baseUrl },
        body: JSON.stringify(payload),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    },
  };
}

export interface PluginPsSpec {
  readonly id: string;
  readonly dirName?: string;
  readonly pathNeedle: string;
}

export function findApiPlugin(
  items: readonly ApiPluginItem[],
  spec: Pick<PluginPsSpec, 'id' | 'dirName'>
): ApiPluginItem | undefined {
  return items.find((item) => item.id === spec.id || (spec.dirName !== undefined && item.dirName === spec.dirName));
}

export async function assertApiMatchesPs(
  api: WebuiPluginClient,
  gatewayPid: number,
  specs: readonly PluginPsSpec[]
): Promise<ReadonlyMap<string, { item: ApiPluginItem; pids: readonly number[] }>> {
  const items = await api.list();
  const result = new Map<string, { item: ApiPluginItem; pids: readonly number[] }>();
  for (const spec of specs) {
    const item = findApiPlugin(items, spec);
    expect(item, `plugin ${spec.id} missing from /api/gateway-plugins`).toBeDefined();
    const pids = findPluginPids(gatewayPid, spec.pathNeedle);
    if (item!.state === 'running') {
      expect(pids.length, `running plugin ${spec.id} should have 1 process in ps`).toBe(1);
    } else if (item!.state === 'stopped' || item!.state === 'rejected' || item!.state === 'disabled') {
      expect(pids.length, `${item!.state} plugin ${spec.id} should have 0 processes in ps`).toBe(0);
    }
    result.set(spec.id, { item: item!, pids });
  }
  return result;
}

export function rewriteGatewayPluginsConfig(
  gateway: GatewayHandle,
  gatewayPlugins: readonly DaemonPluginOption[]
): void {
  const yaml = buildConfigYaml({
    port: gateway.port,
    secret: gateway.secret,
    title: 'fleetherd-plugin-it',
    workDir: gateway.workDir,
    attachmentsDir: gateway.attachmentsDir,
    modeFile: gateway.modeFile,
    promptLogFile: gateway.promptLogFile,
    gatewayPlugins,
  });
  fs.writeFileSync(gateway.configPath, yaml);
}

export function makeTempRoot(prefix = 'fleetherd-plugin-it-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function killPidsBestEffort(pids: readonly number[]): void {
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
}
