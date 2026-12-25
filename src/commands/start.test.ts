import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';

const REPO = path.resolve(import.meta.dirname, '../..');
const makeTempDir = useTempDirs();
const running = new Set<ChildProcess>();

afterEach(async () => {
  for (const child of running) {
    const gone = new Promise((resolve) => child.once('exit', resolve));
    if (child.kill('SIGKILL')) await gone;
  }
  running.clear();
});

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = net.createServer().once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });

/** On SIGUSR2 the gateway prints a line to each stream, then throws where nothing catches it. */
const PRINT_AND_THROW = `process.on('SIGUSR2', () => {
  console.log('[test] to stdout');
  console.error('[test] to stderr');
  setImmediate(() => { throw new Error('nobody caught this'); });
});`;

async function startGateway() {
  const dir = makeTempDir('fh-start-');
  const port = await freePort();
  const config = path.join(dir, 'config.yaml');
  fs.writeFileSync(
    config,
    JSON.stringify({
      version: 1,
      platforms: { web: { type: 'webui', token: 'a-token-for-this-test-only', host: '127.0.0.1', port } },
      agents: [{ id: 'alpha', harness: 'custom', command: 'node', cwd: dir }],
      routing: { default: 'alpha' },
    })
  );
  const preload = `data:text/javascript,${encodeURIComponent(PRINT_AND_THROW)}`;
  const child = spawn(process.execPath, ['--import', 'tsx', '--import', preload, 'src/cli.ts', 'start'], {
    cwd: REPO,
    env: { ...process.env, HOME: dir, FLEETHERD_CONFIG_FILE: config, FLEETHERD_NO_SKILL_LINK: '1', FLEETHERD_NO_AGY_STATUSLINE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  running.add(child);
  const seen = { stdout: '', stderr: '' };
  for (const name of ['stdout', 'stderr'] as const) child[name].on('data', (d: Buffer) => (seen[name] += d.toString('utf8')));
  await vi.waitFor(() => expect(seen.stdout).toContain('daemon is running'), { timeout: 15_000 });
  return {
    child,
    seen,
    page: async () => (await fetch(`http://127.0.0.1:${port}/`)).status,
    log: () => fs.readFileSync(path.join(dir, 'logs', 'daemon.log'), 'utf8'),
  };
}

const count = (text: string, what: string): number => text.split(what).length - 1;

describe('start, when what reads its output goes away', () => {
  it.each([{ lost: [] }, { lost: ['stdout'] }, { lost: ['stderr'] }, { lost: ['stdout', 'stderr'] }] as const)(
    'keeps serving and says so once per stream: $lost',
    async ({ lost }) => {
      const gateway = await startGateway();
      for (const name of lost) gateway.child[name].destroy();

      for (let n = 1; n <= 3; n++) {
        gateway.child.kill('SIGUSR2');
        await vi.waitFor(() => expect(count(gateway.log(), 'Error: nobody caught this')).toBe(n), { timeout: 5_000 });
      }
      // Time for a loop to show: the one this guards against failed hundreds of times by now.
      await new Promise((resolve) => setTimeout(resolve, 300));

      const log = gateway.log();
      expect(count(log, 'EPIPE')).toBe(lost.length);
      for (const name of lost) expect(log).toContain(`[log] cannot write to ${name}: write EPIPE`);
      expect(count(log, '[uncaughtException]')).toBe(3);
      expect(log).toContain('daemon is running');
      for (const name of ['stdout', 'stderr'] as const) {
        expect(count(log, `[test] to ${name}`)).toBe(3);
        expect(count(gateway.seen[name], `[test] to ${name}`)).toBe((lost as readonly string[]).includes(name) ? 0 : 3);
      }
      expect(await gateway.page()).toBe(200);
    }
  );
});
