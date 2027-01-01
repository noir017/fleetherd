import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../..');
const NPM_BIN = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const DEFAULT_IGNORE_DIRS = new Set(['bin', 'dist', 'node_modules', '.git']);
const LOCK_STALE_MS = 180_000;
const LOCK_TIMEOUT_MS = 180_000;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

export interface HostBinaryInfo {
  readonly platform: 'linux' | 'darwin' | 'win32';
  readonly arch: string;
}

export type FreshnessReason = 'fresh' | 'missing' | 'wrong_arch' | 'stale';

export interface ArtifactFreshness {
  readonly fresh: boolean;
  readonly reason: FreshnessReason;
}

function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

function realUserHome(): string | null {
  try {
    return os.userInfo().homedir || null;
  } catch {
    return null;
  }
}

function cleanBuildEnv(extra: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key.startsWith('FLEETHERD_') || key.startsWith('TALKCODE_')) continue;
    env[key] = value;
  }
  // vitest.setup.ts redirects HOME into TMPDIR; point Go/npm caches at the real user home
  // so builds reuse the host cache and never leave read-only 0555 modcache dirs in TMPDIR.
  const realHome = realUserHome();
  if (realHome) {
    if (!env.GOPATH) env.GOPATH = path.join(realHome, 'go');
    if (!env.GOMODCACHE) env.GOMODCACHE = path.join(env.GOPATH, 'pkg', 'mod');
    if (!env.GOCACHE) env.GOCACHE = path.join(realHome, '.cache', 'go-build');
    if (!env.npm_config_cache) env.npm_config_cache = path.join(realHome, '.npm');
  }
  return { ...env, OFFLOAD: '0', ...extra };
}

function parseElfArch(buf: Buffer): HostBinaryInfo | null {
  if (buf.length < 20) return null;
  const eiData = buf[5];
  const machine = eiData === 2 ? buf.readUInt16BE(18) : buf.readUInt16LE(18);
  const map: Record<number, string> = {
    3: 'ia32',
    40: 'arm',
    62: 'x64',
    183: 'arm64',
    243: 'riscv64',
  };
  const arch = map[machine];
  return arch ? { platform: 'linux', arch } : null;
}

function parseMachOArch(buf: Buffer): HostBinaryInfo | null {
  if (buf.length < 8) return null;
  const cpuType = buf.readUInt32LE(4);
  if (cpuType === 0x01000007) return { platform: 'darwin', arch: 'x64' };
  if (cpuType === 0x0100000c) return { platform: 'darwin', arch: 'arm64' };
  return null;
}

function parsePeArch(fd: number, buf: Buffer): HostBinaryInfo | null {
  if (buf.length < 0x40) return null;
  const peOffset = buf.readUInt32LE(0x3c);
  const peBuf = Buffer.alloc(6);
  const bytesRead = fs.readSync(fd, peBuf, 0, 6, peOffset);
  if (bytesRead < 6) return null;
  if (peBuf[0] !== 0x50 || peBuf[1] !== 0x45 || peBuf[2] !== 0x00 || peBuf[3] !== 0x00) {
    return null;
  }
  const machine = peBuf.readUInt16LE(4);
  if (machine === 0x8664) return { platform: 'win32', arch: 'x64' };
  if (machine === 0xaa64) return { platform: 'win32', arch: 'arm64' };
  return null;
}

/** Inspect an executable's header (ELF / Mach-O / PE) without executing it. */
export function detectBinaryArch(filePath: string): HostBinaryInfo | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(64);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead < 4) return null;
    if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
      return parseElfArch(buf.subarray(0, bytesRead));
    }
    if (buf[0] === 0xcf && buf[1] === 0xfa && buf[2] === 0xed && buf[3] === 0xfe) {
      return parseMachOArch(buf.subarray(0, bytesRead));
    }
    if (buf[0] === 0x4d && buf[1] === 0x5a) {
      return parsePeArch(fd, buf.subarray(0, bytesRead));
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function matchesHostBinary(
  filePath: string,
  host: { readonly platform: string; readonly arch: string } = {
    platform: process.platform,
    arch: process.arch,
  },
): boolean {
  const info = detectBinaryArch(filePath);
  return info !== null && info.platform === host.platform && info.arch === host.arch;
}

export function maxMtimeMs(
  inputs: readonly string[],
  ignoreDirs: ReadonlySet<string> = DEFAULT_IGNORE_DIRS,
): number {
  let latest = 0;
  const walk = (target: string): void => {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(target);
    } catch {
      return;
    }
    if (!stat.isDirectory()) {
      if (stat.mtimeMs > latest) latest = stat.mtimeMs;
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(target, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && ignoreDirs.has(entry.name)) continue;
      walk(path.join(target, entry.name));
    }
  };
  for (const input of inputs) walk(input);
  return latest;
}

export function checkArtifactFreshness(opts: {
  readonly outputPath: string;
  readonly sourcePaths: readonly string[];
  readonly kind: 'binary' | 'js';
  readonly host?: { readonly platform: string; readonly arch: string };
  readonly ignoreDirs?: ReadonlySet<string>;
}): ArtifactFreshness {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(opts.outputPath);
  } catch {
    return { fresh: false, reason: 'missing' };
  }
  if (opts.kind === 'binary' && !matchesHostBinary(opts.outputPath, opts.host)) {
    return { fresh: false, reason: 'wrong_arch' };
  }
  const latestSource = maxMtimeMs(opts.sourcePaths, opts.ignoreDirs ?? DEFAULT_IGNORE_DIRS);
  if (latestSource > stat.mtimeMs) {
    return { fresh: false, reason: 'stale' };
  }
  return { fresh: true, reason: 'fresh' };
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

function isLockStale(lockDir: string, staleMs: number): boolean {
  const ownerFile = path.join(lockDir, 'owner.json');
  try {
    const raw = JSON.parse(fs.readFileSync(ownerFile, 'utf8')) as {
      pid?: unknown;
      createdAt?: unknown;
    };
    if (typeof raw.pid === 'number' && !isPidAlive(raw.pid)) return true;
    if (typeof raw.createdAt === 'number' && Date.now() - raw.createdAt > staleMs) return true;
    return false;
  } catch {
    try {
      const stat = fs.statSync(lockDir);
      // Grace period before declaring an ownerless lock dir stale (in case owner.json is being written).
      return Date.now() - stat.mtimeMs > Math.min(staleMs, 5_000);
    } catch {
      return false;
    }
  }
}

function defaultLockRoot(): string {
  const base = process.platform === 'win32' ? os.tmpdir() : '/tmp';
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'user';
  return path.join(base, `fleetherd-plugin-build-locks-${uid}`);
}

export function withBuildLock<T>(
  lockKey: string,
  fn: () => T,
  opts?: {
    readonly lockRoot?: string;
    readonly scopeKey?: string;
    readonly timeoutMs?: number;
    readonly staleMs?: number;
  },
): T {
  const lockRoot = opts?.lockRoot ?? defaultLockRoot();
  fs.mkdirSync(lockRoot, { recursive: true });
  const scopeHash = crypto
    .createHash('sha256')
    .update(opts?.scopeKey ?? REPO_ROOT)
    .digest('hex')
    .slice(0, 12);
  const safeKey = lockKey.replace(/[^a-zA-Z0-9._-]/g, '_');
  const lockDir = path.join(lockRoot, `${scopeHash}-${safeKey}.lock`);
  const ownerFile = path.join(lockDir, 'owner.json');
  const timeoutMs = opts?.timeoutMs ?? LOCK_TIMEOUT_MS;
  const staleMs = opts?.staleMs ?? LOCK_STALE_MS;
  const deadline = Date.now() + timeoutMs;

  let acquired = false;
  while (!acquired) {
    try {
      fs.mkdirSync(lockDir);
      fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
      acquired = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw err;
      if (isLockStale(lockDir, staleMs)) {
        fs.rmSync(lockDir, { recursive: true, force: true });
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for plugin build lock: ${lockDir}`);
      }
      sleepSync(50);
    }
  }

  try {
    return fn();
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
}

export function requireGoToolchain(targetLabel: string, envOverride?: NodeJS.ProcessEnv): void {
  try {
    execFileSync('go', ['version'], {
      stdio: 'ignore',
      env: envOverride ?? cleanBuildEnv(),
    });
  } catch {
    throw new Error(
      [
        `Go toolchain is not installed on this host (${process.platform}/${process.arch}), cannot build ${targetLabel}.`,
        'Install Go (https://go.dev/dl/) on this host, or run tests on a host with Go installed.',
      ].join('\n'),
    );
  }
}

function buildGoBinaryAtomic(relDir: string, outRelPath: string, targetLabel: string): void {
  requireGoToolchain(targetLabel);
  const cwd = path.join(REPO_ROOT, relDir);
  const dst = path.join(cwd, outRelPath);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const tmp = `${dst}.tmp.${process.pid}`;
  try {
    execFileSync('go', ['build', '-o', tmp, '.'], {
      cwd,
      stdio: 'inherit',
      env: cleanBuildEnv({ CGO_ENABLED: '0' }),
    });
    fs.chmodSync(tmp, 0o755);
    fs.renameSync(tmp, dst);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

function needsNpmInstall(pkgDir: string, depDistFiles: readonly string[] = []): boolean {
  const nmLock = path.join(pkgDir, 'node_modules', '.package-lock.json');
  let nmStat: fs.Stats;
  try {
    nmStat = fs.statSync(nmLock);
  } catch {
    return true;
  }
  const pkgLock = path.join(pkgDir, 'package-lock.json');
  try {
    if (fs.statSync(pkgLock).mtimeMs > nmStat.mtimeMs) return true;
  } catch {
    // ignore if no package-lock.json
  }
  for (const depFile of depDistFiles) {
    try {
      if (fs.statSync(depFile).mtimeMs > nmStat.mtimeMs) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function buildNpmPackage(relDir: string, depDistFiles: readonly string[] = []): void {
  const cwd = path.join(REPO_ROOT, relDir);
  const env = cleanBuildEnv();
  if (needsNpmInstall(cwd, depDistFiles)) {
    execFileSync(NPM_BIN, ['ci'], { cwd, stdio: 'inherit', env });
  }
  execFileSync(NPM_BIN, ['run', 'build'], { cwd, stdio: 'inherit', env });
}

function ensureArtifact(opts: {
  readonly lockKey: string;
  readonly outputPath: string;
  readonly sourcePaths: readonly string[];
  readonly kind: 'binary' | 'js';
  readonly build: () => void;
}): void {
  if (checkArtifactFreshness(opts).fresh) return;
  withBuildLock(opts.lockKey, () => {
    if (checkArtifactFreshness(opts).fresh) return;
    opts.build();
  });
}

export function ensureIterationPlugin(): void {
  ensureWebviewSdk();
  const pluginDir = path.join(REPO_ROOT, 'plugins', 'iteration');
  const outputPath = path.join(pluginDir, 'bin', 'iteration');
  ensureArtifact({
    lockKey: 'iteration-plugin',
    outputPath,
    sourcePaths: [pluginDir, path.join(REPO_ROOT, 'sdk', 'go'), path.join(REPO_ROOT, 'sdk', 'webview')],
    kind: 'binary',
    build: () => {
      requireGoToolchain('plugins/iteration/bin/iteration');
      execFileSync(process.execPath, [path.join(pluginDir, 'build.mjs'), '--native'], {
        cwd: REPO_ROOT,
        stdio: 'inherit',
        env: cleanBuildEnv(),
      });
    },
  });
}

export function ensureSuperAgentPlugin(): void {
  const pluginDir = path.join(REPO_ROOT, 'plugins', 'super-agent');
  const goArch = process.arch === 'x64' ? 'amd64' : process.arch;
  const target = `${process.platform}-${goArch}`;
  const outputPath = path.join(REPO_ROOT, 'dist', 'gateway-plugins', 'super-agent', target, 'bin', 'super-agent');
  ensureArtifact({
    lockKey: 'super-agent-plugin',
    outputPath,
    sourcePaths: [pluginDir, path.join(REPO_ROOT, 'sdk', 'go')],
    kind: 'binary',
    build: () => {
      requireGoToolchain(`dist/gateway-plugins/super-agent/${target}/bin/super-agent`);
      execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'build-plugins.mjs'), '--native'], {
        cwd: REPO_ROOT,
        stdio: 'inherit',
        env: cleanBuildEnv(),
      });
    },
  });
}

export function ensureTsSdk(): void {
  const sdkDir = path.join(REPO_ROOT, 'sdk', 'typescript');
  ensureArtifact({
    lockKey: 'ts-sdk',
    outputPath: path.join(sdkDir, 'dist', 'index.js'),
    sourcePaths: [sdkDir],
    kind: 'js',
    build: () => buildNpmPackage('sdk/typescript'),
  });
}

export function ensureWebviewSdk(): void {
  const sdkDir = path.join(REPO_ROOT, 'sdk', 'webview');
  ensureArtifact({
    lockKey: 'webview-sdk',
    outputPath: path.join(sdkDir, 'dist', 'index.js'),
    sourcePaths: [sdkDir],
    kind: 'js',
    build: () => buildNpmPackage('sdk/webview'),
  });
}

export function ensureWebuiAssets(): void {
  ensureArtifact({
    lockKey: 'webui-assets',
    outputPath: path.join(REPO_ROOT, 'dist', 'webui-assets', 'manifest.json'),
    sourcePaths: [
      path.join(REPO_ROOT, 'src', 'platform', 'webui', 'client'),
      path.join(REPO_ROOT, 'src', 'platform', 'webui', 'codeview'),
      path.join(REPO_ROOT, 'scripts', 'build-webui-assets.mjs'),
      path.join(REPO_ROOT, 'scripts', 'webui-client.mjs'),
    ],
    kind: 'js',
    build: () => {
      execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'build-webui-assets.mjs')], {
        cwd: REPO_ROOT,
        stdio: 'inherit',
        env: cleanBuildEnv(),
      });
    },
  });
}

export function ensureGoExample(): void {
  const exampleDir = path.join(REPO_ROOT, 'examples', 'gateway-go');
  ensureArtifact({
    lockKey: 'example-gateway-go',
    outputPath: path.join(exampleDir, 'bin', 'echo-go'),
    sourcePaths: [exampleDir, path.join(REPO_ROOT, 'sdk', 'go')],
    kind: 'binary',
    build: () => buildGoBinaryAtomic('examples/gateway-go', 'bin/echo-go', 'examples/gateway-go/bin/echo-go'),
  });
}

export function ensureGoCollabExample(): void {
  const exampleDir = path.join(REPO_ROOT, 'examples', 'gateway-collab-go');
  ensureArtifact({
    lockKey: 'example-gateway-collab-go',
    outputPath: path.join(exampleDir, 'bin', 'collab-go'),
    sourcePaths: [exampleDir, path.join(REPO_ROOT, 'sdk', 'go')],
    kind: 'binary',
    build: () =>
      buildGoBinaryAtomic(
        'examples/gateway-collab-go',
        'bin/collab-go',
        'examples/gateway-collab-go/bin/collab-go',
      ),
  });
}

export function ensureTsExample(relDir: 'examples/gateway-typescript' | 'examples/gateway-collab-typescript'): void {
  ensureTsSdk();
  const exampleDir = path.join(REPO_ROOT, relDir);
  const tsSdkEntry = path.join(REPO_ROOT, 'sdk', 'typescript', 'dist', 'index.js');
  ensureArtifact({
    lockKey: `example-${path.basename(relDir)}`,
    outputPath: path.join(exampleDir, 'dist', 'index.js'),
    sourcePaths: [exampleDir, tsSdkEntry],
    kind: 'js',
    build: () => buildNpmPackage(relDir, [tsSdkEntry]),
  });
}

export function ensureWebviewExample(): void {
  ensureWebuiAssets();
  ensureWebviewSdk();
  const webviewSdkEntry = path.join(REPO_ROOT, 'sdk', 'webview', 'dist', 'index.js');
  const webDir = path.join(REPO_ROOT, 'examples', 'gateway-webview', 'web');
  const boardJs = path.join(webDir, 'dist', 'board', 'index.js');
  ensureArtifact({
    lockKey: 'example-gateway-webview-web',
    outputPath: boardJs,
    sourcePaths: [webDir, webviewSdkEntry],
    kind: 'js',
    build: () => buildNpmPackage('examples/gateway-webview/web', [webviewSdkEntry]),
  });

  const exampleDir = path.join(REPO_ROOT, 'examples', 'gateway-webview');
  ensureArtifact({
    lockKey: 'example-gateway-webview-go',
    outputPath: path.join(exampleDir, 'bin', 'webview-demo-go'),
    sourcePaths: [exampleDir, boardJs, path.join(REPO_ROOT, 'sdk', 'go')],
    kind: 'binary',
    build: () =>
      buildGoBinaryAtomic(
        'examples/gateway-webview',
        'bin/webview-demo-go',
        'examples/gateway-webview/bin/webview-demo-go',
      ),
  });
}

export function ensureExamplePlugins(): void {
  ensureTsSdk();
  ensureGoExample();
  ensureGoCollabExample();
  ensureTsExample('examples/gateway-typescript');
  ensureTsExample('examples/gateway-collab-typescript');
  ensureWebviewExample();
}
