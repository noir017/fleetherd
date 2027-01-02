import os from 'node:os';
import path from 'node:path';

/**
 * The prefixes of what a gateway hands the agents it starts: the turn token, the socket, a host's
 * remote socket and CLI. 3.0.0 reads either spelling, so both go.
 */
export const AGENT_ENV_PREFIXES = ['FLEETHERD_', 'TALKCODE_'] as const;

const GATEWAY_PATH_ENTRY_RE =
  /(?:^|\/)(?:\.(?:fleetherd|talkcode)\/remote\/(?:run\/[^/]+|[^/]+)\/bin|(?:\.?fleetherd|\.?talkcode)\/(?:plugin-bin|bin))$/i;

const SYSTEM_DIRS = new Set(['/', '/bin', '/usr/bin', '/usr/local/bin', '/sbin', '/usr/sbin', '/etc']);

function normalizeDir(p: string): string {
  const normalized = (path.isAbsolute(p) ? path.resolve(p) : p).replace(/\\+/g, '/').replace(/\/+$/, '');
  return normalized || '/';
}

function addCandidateDir(dirs: Set<string>, p: string, homeDir: string): void {
  if (!p) return;
  const dir = normalizeDir(p);
  if (SYSTEM_DIRS.has(dir) || dir === homeDir) return;
  dirs.add(dir);
}

function collectGatewayDirsFromEnv(env: NodeJS.ProcessEnv): Set<string> {
  const dirs = new Set<string>();
  const homeDir = normalizeDir(env.HOME || os.homedir());

  const bashEnv = env.BASH_ENV;
  if (bashEnv) {
    const dir = normalizeDir(path.dirname(bashEnv));
    if (!SYSTEM_DIRS.has(dir) && dir !== homeDir) {
      addCandidateDir(dirs, dir, homeDir);
      addCandidateDir(dirs, path.join(dir, 'bin'), homeDir);
      if (path.basename(dir) === 'bin') {
        addCandidateDir(dirs, path.join(path.dirname(dir), 'plugin-bin'), homeDir);
      }
    }
  }

  for (const prefix of AGENT_ENV_PREFIXES) {
    const cfgDir = env[`${prefix}CONFIG_DIR`];
    if (cfgDir) {
      addCandidateDir(dirs, path.join(cfgDir, 'bin'), homeDir);
      addCandidateDir(dirs, path.join(cfgDir, 'plugin-bin'), homeDir);
    }
    const cfgFile = env[`${prefix}CONFIG_FILE`];
    if (cfgFile) {
      const dir = path.dirname(cfgFile);
      addCandidateDir(dirs, path.join(dir, 'bin'), homeDir);
      addCandidateDir(dirs, path.join(dir, 'plugin-bin'), homeDir);
    }
    const remoteCli = env[`${prefix}REMOTE_CLI`];
    if (remoteCli) addCandidateDir(dirs, path.dirname(remoteCli), homeDir);
    const remoteSock = env[`${prefix}REMOTE_SOCK`];
    if (remoteSock) addCandidateDir(dirs, path.join(path.dirname(remoteSock), 'bin'), homeDir);
    const sock = env[`${prefix}SOCKET`];
    if (sock) {
      const dir = path.dirname(sock);
      addCandidateDir(dirs, path.join(dir, 'bin'), homeDir);
      addCandidateDir(dirs, path.join(dir, 'plugin-bin'), homeDir);
    }
  }

  return dirs;
}

export function stripGatewayPathEntries(
  pathValue: string,
  extraDirs: ReadonlySet<string> = new Set(),
  delimiter: string = path.delimiter
): string {
  return pathValue
    .split(delimiter)
    .filter((entry) => {
      if (!entry) return false;
      const normalized = normalizeDir(entry);
      return !extraDirs.has(normalized) && !GATEWAY_PATH_ENTRY_RE.test(normalized);
    })
    .join(delimiter);
}

/**
 * Remove every FLEETHERD_*, TALKCODE_*, and BASH_ENV from `env`, and drop gateway runtime command
 * directories from PATH, in place. Returns the env variable names removed.
 *
 * A test run started from inside an agent inherits that agent's turn token, socket, BASH_ENV, and
 * plugin/reverse CLI directories on PATH, and code under test then reaches the live gateway (and
 * bash re-prepends those directories via BASH_ENV even if PATH was cleaned). vitest.global-setup.ts
 * calls this before any worker is started, so no test sees them; a test that needs one sets it itself.
 */
export function stripAgentEnv(env: NodeJS.ProcessEnv): string[] {
  const extraDirs = collectGatewayDirsFromEnv(env);
  const removed = Object.keys(env).filter(
    (key) => key === 'BASH_ENV' || AGENT_ENV_PREFIXES.some((p) => key.startsWith(p))
  );
  for (const key of removed) delete env[key];
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'path' && env[key] !== undefined) {
      env[key] = stripGatewayPathEntries(env[key]!, extraDirs);
    }
  }
  return removed;
}

/** Build a cloned env stripped of live gateway variables, BASH_ENV, and gateway PATH entries. */
export function buildCleanTestEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extra: Readonly<Record<string, string>> = {}
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined) clean[key] = value;
  }
  stripAgentEnv(clean);
  for (const [key, value] of Object.entries(extra)) {
    clean[key] = value;
  }
  return clean;
}
