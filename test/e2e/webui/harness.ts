import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type FakeAgentMode = 'ok' | 'rich' | 'slow' | 'prompt-error' | 'permission' | 'form' | 'withdraw' | 'exit' | 'relay' | 'plugin-call' | 'refuse' | 'hang';

export const TEST_SECRET = 'e2e-test-secret-token';

export interface GatewayPluginOption {
  readonly path: string;
  readonly config?: unknown;
}

export interface DaemonPluginOption {
  readonly path: string;
  readonly enabled?: boolean;
}

export interface GatewayOptions {
  secret?: string;
  title?: string;
  initialMode?: FakeAgentMode;
  readyTimeoutMs?: number;
  plugins?: readonly GatewayPluginOption[];
  /** Top-level `plugins:` entries (gateway daemon plugins, not WebUI plugins). */
  gatewayPlugins?: readonly DaemonPluginOption[];
  /** Extra environment variables passed to the gateway process (e.g. for secret settings). */
  extraEnv?: Readonly<Record<string, string>>;
  /** platforms.web.usage.enabled */
  usage?: boolean;
  /** platforms.web.decide */
  decide?: readonly string[];
  /** agents[].permissions of both agents: with `ask`, mode `permission` puts its request to the person. */
  permissions?: string;
  /** The language of what the gateway itself writes. */
  locale?: 'en' | 'zh-CN';
}

export interface GatewayHandle {
  readonly baseUrl: string;
  readonly port: number;
  readonly secret: string;
  readonly rootDir: string;
  readonly homeDir: string;
  readonly workDir: string;
  readonly attachmentsDir: string;
  readonly configPath: string;
  readonly modeFile: string;
  readonly promptLogFile: string;
  pid(): number | undefined;
  setMode(mode: FakeAgentMode): void;
  readLogs(): string;
  /** The same gateway, port and state in a new process. */
  restart(): Promise<void>;
  stop(): Promise<void>;
}

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../../..');
const FAKE_AGENT_SCRIPT = path.join(THIS_DIR, 'fake-agent.mjs');

const activeChildren = new Set<{ child: ChildProcess; rootDir: string }>();
let cleanupRegistered = false;

function registerProcessCleanup(): void {
  if (cleanupRegistered) return;
  cleanupRegistered = true;
  process.on('exit', () => {
    for (const entry of activeChildren) {
      if (entry.child.exitCode === null) {
        try {
          entry.child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
      try {
        fs.rmSync(entry.rootDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
    activeChildren.clear();
  });
}

export function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to resolve ephemeral port')));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

// Strip FLEETHERD_* and TALKCODE_* so the isolated daemon never inherits a live agent's environment.
export function buildIsolatedEnv(
  homeDir: string,
  configPath: string,
  extraEnv?: Readonly<Record<string, string>>
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (
      key.startsWith('FLEETHERD_') ||
      key.startsWith('TALKCODE_') ||
      key === 'CLAUDECODE' ||
      key === 'CLAUDE_CODE_ENTRYPOINT'
    ) {
      continue;
    }
    clean[key] = value;
  }
  clean.HOME = homeDir;
  clean.FLEETHERD_CONFIG_FILE = configPath;
  clean.FLEETHERD_NO_SKILL_LINK = '1';
  clean.FLEETHERD_NO_AGY_STATUSLINE = '1';
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      clean[k] = v;
    }
  }
  return clean;
}

function initSampleGitRepo(workDir: string): void {
  fs.mkdirSync(path.join(workDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(workDir, 'README.md'), '# Sample workspace\n');
  fs.writeFileSync(path.join(workDir, 'src', 'sample.ts'), 'export const value = 1;\n');
  const git = (args: string[]): void => {
    execFileSync('git', args, { cwd: workDir, stdio: 'ignore' });
  };
  git(['init', '-q']);
  git(['add', '-A']);
  git(['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.test', 'commit', '-qm', 'init']);
  fs.writeFileSync(path.join(workDir, 'src', 'sample.ts'), 'export const value = 2;\n');
}

export function buildConfigYaml(params: {
  port: number;
  secret: string;
  title: string;
  workDir: string;
  attachmentsDir: string;
  modeFile: string;
  promptLogFile: string;
  plugins?: readonly GatewayPluginOption[];
  gatewayPlugins?: readonly DaemonPluginOption[];
  decide?: readonly string[];
  usage?: boolean;
  permissions?: string;
  locale?: string;
}): string {
  const quote = (value: string): string => JSON.stringify(value);
  const pluginLines: string[] = [];
  if (params.plugins && params.plugins.length > 0) {
    pluginLines.push('    plugins:');
    for (const plugin of params.plugins) {
      pluginLines.push(`      - path: ${quote(plugin.path)}`);
      if (plugin.config !== undefined) {
        pluginLines.push(`        config: ${JSON.stringify(plugin.config)}`);
      }
    }
  }
  const permissions = params.permissions ? [`    permissions: ${params.permissions}`] : [];
  const gatewayPluginLines: string[] = [];
  if (params.gatewayPlugins && params.gatewayPlugins.length > 0) {
    gatewayPluginLines.push('plugins:');
    for (const gp of params.gatewayPlugins) {
      gatewayPluginLines.push(`  - path: ${quote(gp.path)}`);
      if (gp.enabled !== undefined) {
        gatewayPluginLines.push(`    enabled: ${gp.enabled ? 'true' : 'false'}`);
      }
    }
  }
  return [
    'version: 1',
    ...(params.locale ? [`locale: ${params.locale}`] : []),
    'platforms:',
    '  web:',
    '    type: webui',
    `    token: ${quote(params.secret)}`,
    '    host: 127.0.0.1',
    `    port: ${params.port}`,
    `    title: ${quote(params.title)}`,
    '    autoRenameThread: false',
    '    files:',
    '      enabled: true',
    '    instructions:',
    '      enabled: true',
    ...(params.decide ? [`    decide: ${JSON.stringify(params.decide)}`] : []),
    ...(params.usage ? ['    usage:', '      enabled: true'] : []),
    ...pluginLines,
    'agents:',
    '  - id: alpha',
    '    harness: custom',
    '    command: node',
    `    args: [${quote(FAKE_AGENT_SCRIPT)}]`,
    `    cwd: ${quote(params.workDir)}`,
    ...permissions,
    '    env:',
    '      FAKE_AGENT: alpha',
    `      FAKE_MODE: ${quote(params.modeFile)}`,
    `      FAKE_LOG: ${quote(params.promptLogFile)}`,
    '  - id: beta',
    '    harness: custom',
    '    command: node',
    `    args: [${quote(FAKE_AGENT_SCRIPT)}]`,
    `    cwd: ${quote(params.workDir)}`,
    ...permissions,
    '    env:',
    '      FAKE_AGENT: beta',
    `      FAKE_MODE: ${quote(params.modeFile)}`,
    `      FAKE_LOG: ${quote(params.promptLogFile)}`,
    'routing:',
    '  default: alpha',
    'attachments:',
    `  cacheDir: ${quote(params.attachmentsDir)}`,
    'session:',
    '  idleTimeoutMs: 3600000',
    ...gatewayPluginLines,
    '',
  ].join('\n');
}

export async function waitForReady(
  baseUrl: string,
  child: ChildProcess,
  getLogs: () => string,
  timeoutMs: number
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Gateway exited early (code ${child.exitCode}):\n${getLogs()}`);
    }
    try {
      const res = await fetch(`${baseUrl}/`);
      if (res.ok) return;
    } catch {
      // still starting
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Gateway did not become ready at ${baseUrl} within ${timeoutMs}ms:\n${getLogs()}`);
}

export async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
      resolve();
    }, 5000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill('SIGTERM');
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

export async function startGateway(options: GatewayOptions = {}): Promise<GatewayHandle> {
  registerProcessCleanup();
  const secret = options.secret ?? TEST_SECRET;
  const title = options.title ?? 'fleetherd-e2e';
  const readyTimeoutMs = options.readyTimeoutMs ?? 20_000;
  const port = await findFreePort();

  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-e2e-'));
  const homeDir = path.join(rootDir, 'home');
  const workDir = path.join(rootDir, 'work');
  const attachmentsDir = path.join(rootDir, 'attachments');
  const configPath = path.join(rootDir, 'config.yaml');
  const modeFile = path.join(rootDir, 'mode');
  const promptLogFile = path.join(rootDir, 'prompts.log');

  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(attachmentsDir, { recursive: true });
  initSampleGitRepo(workDir);
  fs.writeFileSync(modeFile, options.initialMode ?? 'ok');
  fs.writeFileSync(promptLogFile, '');
  fs.writeFileSync(
    configPath,
    buildConfigYaml({
      port,
      secret,
      title,
      workDir,
      attachmentsDir,
      modeFile,
      promptLogFile,
      plugins: options.plugins,
      gatewayPlugins: options.gatewayPlugins,
      decide: options.decide,
      usage: options.usage,
      permissions: options.permissions,
      locale: options.locale,
    })
  );

  const logs: string[] = [];
  const run = (): ChildProcess => {
    const started = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'start'], {
      cwd: REPO_ROOT,
      env: buildIsolatedEnv(homeDir, configPath, options.extraEnv),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    started.stdout?.on('data', (chunk: Buffer) => logs.push(chunk.toString('utf8')));
    started.stderr?.on('data', (chunk: Buffer) => logs.push(chunk.toString('utf8')));
    return started;
  };
  const tracked = { child: run(), rootDir };
  activeChildren.add(tracked);

  const baseUrl = `http://127.0.0.1:${port}`;
  const readLogs = (): string => logs.join('');

  const stop = async (): Promise<void> => {
    activeChildren.delete(tracked);
    await stopChild(tracked.child);
    fs.rmSync(rootDir, { recursive: true, force: true });
  };
  const restart = async (): Promise<void> => {
    await stopChild(tracked.child);
    tracked.child = run();
    await waitForReady(baseUrl, tracked.child, readLogs, readyTimeoutMs);
  };

  try {
    await waitForReady(baseUrl, tracked.child, readLogs, readyTimeoutMs);
  } catch (err) {
    await stop();
    throw err;
  }

  return {
    baseUrl,
    port,
    secret,
    rootDir,
    homeDir,
    workDir,
    attachmentsDir,
    configPath,
    modeFile,
    promptLogFile,
    pid: () => tracked.child.pid,
    setMode: (mode: FakeAgentMode) => fs.writeFileSync(modeFile, mode),
    readLogs,
    restart,
    stop,
  };
}

interface JobTopicIds {
  readonly worker: string;
  readonly reviewer: string;
}

export interface IteratePageHandle {
  readonly baseUrl: string;
  readonly secret: string;
  /** The main one, those of job 9, which is under way, and of two finished jobs: 6, whose topics are gone, and 8, which waits. */
  readonly topics: { readonly main: string; readonly six: JobTopicIds; readonly eight: JobTopicIds } & JobTopicIds;
  /** What the daemon would say or do next: its questions, its routines, its row, a finished job decided on, topics it deletes, jobs done from one number to another, one on the list begun. */
  change(patch: { asks?: unknown[]; routines?: unknown[]; row?: Record<string, unknown>; over?: { n: number; outcome: string }; drop?: string[]; records?: { from: number; to: number }; begin?: number; entry?: { n: number } & Record<string, unknown> }): void;
  /** What the panel was asked to do, `<op> <id> <json>` each, and the messages the topics were sent. */
  told(): { calls: string[]; heard: Array<{ topic: string; text: string }> };
  stop(): Promise<void>;
}

interface ServedScript {
  readonly baseUrl: string;
  /** What it printed after `READY`. */
  readonly seeded: unknown;
  write(line: unknown): void;
  /** What it keeps in told.json. */
  told(): unknown;
  stop(): Promise<void>;
}

/** One of the servers beside this file: the web UI with something of a daemon's put on it, and no daemon. */
async function serveScript(name: string, readyTimeoutMs: number): Promise<ServedScript> {
  registerProcessCleanup();
  const port = await findFreePort();
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-e2e-'));
  const script = path.join(THIS_DIR, name);
  const child = spawn(process.execPath, ['--import', 'tsx', script, String(port), rootDir, TEST_SECRET], {
    cwd: REPO_ROOT,
    env: buildIsolatedEnv(rootDir, path.join(rootDir, 'config.yaml')),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const logs: string[] = [];
  child.stdout.on('data', (chunk: Buffer) => logs.push(chunk.toString('utf8')));
  child.stderr.on('data', (chunk: Buffer) => logs.push(chunk.toString('utf8')));
  const tracked = { child, rootDir };
  activeChildren.add(tracked);
  const stop = async (): Promise<void> => {
    activeChildren.delete(tracked);
    await stopChild(child);
    fs.rmSync(rootDir, { recursive: true, force: true });
  };
  const seeded = (): string | undefined => /^READY (.*)$/m.exec(logs.join(''))?.[1];
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await waitForReady(baseUrl, child, () => logs.join(''), readyTimeoutMs);
    for (let i = 0; i < 50 && !seeded(); i++) await new Promise((resolve) => setTimeout(resolve, 100));
    return {
      baseUrl,
      seeded: JSON.parse(seeded() ?? ''),
      write: (line) => void child.stdin.write(`${JSON.stringify(line)}\n`),
      told: () => JSON.parse(fs.readFileSync(path.join(rootDir, 'told.json'), 'utf8')),
      stop,
    };
  } catch (err) {
    await stop();
    throw err;
  }
}

/** The page over an in-memory `IteratePanel` (iterate-server.mjs): an iteration in every state, with no agents behind it. */
export async function startIteratePage(readyTimeoutMs = 20_000): Promise<IteratePageHandle> {
  const page = await serveScript('iterate-server.mjs', readyTimeoutMs);
  return {
    baseUrl: page.baseUrl,
    secret: TEST_SECRET,
    topics: page.seeded as IteratePageHandle['topics'],
    change: (patch) => page.write(patch),
    told: () => page.told() as ReturnType<IteratePageHandle['told']>,
    stop: page.stop,
  };
}

export interface FormPageHandle {
  readonly baseUrl: string;
  readonly secret: string;
  readonly topics: { readonly main: string; readonly other: string };
  /** What the daemon does next: draw the form again with a problem, or say something under it. */
  next(what: { problem?: string; say?: string }): void;
  /** The clicks it was sent. */
  clicks(): Array<{ buttonId: string; form?: Record<string, unknown> }>;
  stop(): Promise<void>;
}

/** The page with an open form card on it (form-server.mjs). */
export async function startFormPage(readyTimeoutMs = 20_000): Promise<FormPageHandle> {
  const page = await serveScript('form-server.mjs', readyTimeoutMs);
  return {
    baseUrl: page.baseUrl,
    secret: TEST_SECRET,
    topics: page.seeded as FormPageHandle['topics'],
    next: (what) => page.write(what),
    clicks: () => page.told() as ReturnType<FormPageHandle['clicks']>,
    stop: page.stop,
  };
}
