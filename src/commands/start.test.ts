import { describe, expect, it, vi } from 'vitest';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';
import { configOn, freePort, useGateways } from './start.test-helpers.js';

const makeTempDir = useTempDirs();
const start = useGateways();

/** On SIGUSR2 the gateway prints a line to each stream, then throws where nothing catches it. */
const PRINT_AND_THROW = `process.on('SIGUSR2', () => {
  console.log('[test] to stdout');
  console.error('[test] to stderr');
  setImmediate(() => { throw new Error('nobody caught this'); });
});`;

async function startGateway() {
  const dir = makeTempDir('fh-start-');
  const port = await freePort();
  const { child, seen, log } = start(dir, configOn(dir, port), { preload: PRINT_AND_THROW });
  await vi.waitFor(() => expect(seen.stdout).toContain('daemon is running'), { timeout: 15_000 });
  return {
    child,
    seen,
    page: async () => (await fetch(`http://127.0.0.1:${port}/`)).status,
    log,
  };
}

const count = (text: string, what: string): number => text.split(what).length - 1;

describe('start, when what reads its output goes away', () => {
  it.each([{ lost: [] }, { lost: ['stdout'] }, { lost: ['stderr'] }, { lost: ['stdout', 'stderr'] }] as const)(
    'keeps serving and says so once per stream: $lost',
    async ({ lost }) => {
      const gateway = await startGateway();
      for (const name of lost) gateway.child[name]!.destroy();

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
