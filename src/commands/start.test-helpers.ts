import { afterEach } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

export const REPO = path.resolve(import.meta.dirname, '../..');

/** Holds a port of 127.0.0.1, one the system picks unless it is given. */
export const listenOn = (port = 0): Promise<net.Server> =>
  new Promise((resolve, reject) => {
    const server = net.createServer().once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });

export const portOf = (server: net.Server): number => (server.address() as net.AddressInfo).port;

export const freePort = async (): Promise<number> => {
  const server = await listenOn();
  const port = portOf(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
};

/** A gateway with the web UI on `port` and one agent, which nothing here ever starts. */
export const configOn = (dir: string, port: number): Record<string, unknown> => ({
  version: 1,
  platforms: { web: { type: 'webui', token: 'a-token-for-this-test-only', host: '127.0.0.1', port } },
  agents: [{ id: 'alpha', harness: 'custom', command: 'node', cwd: dir }],
  routing: { default: 'alpha' },
});

export interface Gateway {
  child: ChildProcess;
  /** Its exit code, once it is gone and its output read to the end. */
  closed: Promise<number | null>;
  /** What has been read of its output so far. */
  seen: { stdout: string; stderr: string };
  log(): string;
}

/** Starts real gateways, `dir` being home and config directory of each, and kills what is left of them after each test. */
export function useGateways(): (dir: string, config: object, opts?: { preload?: string; path?: string }) => Gateway {
  const running = new Set<ChildProcess>();
  afterEach(async () => {
    for (const child of running) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      const gone = new Promise((resolve) => child.once('exit', resolve));
      if (child.kill('SIGKILL')) await gone;
    }
    running.clear();
  });
  return (dir, config, opts = {}) => {
    const file = path.join(dir, 'config.yaml');
    fs.writeFileSync(file, JSON.stringify(config));
    const preload = opts.preload ? ['--import', `data:text/javascript,${encodeURIComponent(opts.preload)}`] : [];
    const child = spawn(process.execPath, ['--import', 'tsx', ...preload, 'src/cli.ts', 'start'], {
      cwd: REPO,
      env: {
        ...process.env,
        ...(opts.path ? { PATH: `${opts.path}${path.delimiter}${process.env.PATH ?? ''}` } : {}),
        HOME: dir,
        FLEETHERD_CONFIG_FILE: file,
        FLEETHERD_NO_SKILL_LINK: '1',
        FLEETHERD_NO_AGY_STATUSLINE: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    running.add(child);
    const closed = new Promise<number | null>((resolve) => child.once('close', resolve));
    const seen = { stdout: '', stderr: '' };
    for (const name of ['stdout', 'stderr'] as const) child[name]!.on('data', (d: Buffer) => (seen[name] += d.toString('utf8')));
    return { child, closed, seen, log: () => fs.readFileSync(path.join(dir, 'logs', 'daemon.log'), 'utf8') };
  };
}
