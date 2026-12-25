import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import type net from 'node:net';
import path from 'node:path';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';
import { configOn, freePort, listenOn, portOf, REPO, useGateways, type Gateway } from './start.test-helpers.js';

const makeTempDir = useTempDirs();
const start = useGateways();

const close = (server: net.Server): Promise<unknown> => new Promise((resolve) => server.close(resolve));
const cannotBind = (port: number): string =>
  `error: "[webui] cannot bind 127.0.0.1:${port}: listen EADDRINUSE: address already in use 127.0.0.1:${port}"\n`;

/** Its exit code, or that it is still there: an empty shell never closes its output either. */
const within = (ms: number, exit: Promise<unknown>): Promise<unknown> =>
  Promise.race([exit, new Promise((resolve) => setTimeout(() => resolve('still there'), ms))]);

const reported = (gateway: Gateway): Promise<void> =>
  vi.waitFor(() => expect(gateway.log()).toContain('error: '), { timeout: 15_000 });

/** An `ssh` that reaches one host, which declares the agent `cc`, and has no route to any other. */
function sshReaching(port: number): string {
  const bin = makeTempDir('fh-ssh-');
  const helper = path.join(REPO, 'src/commands/fake-ssh.test-helpers.ts');
  fs.writeFileSync(
    path.join(bin, 'ssh'),
    `#!/bin/sh\ncase "$*" in *"-p ${port} "*) exec "${process.execPath}" --import tsx "${helper}";; esac\n` +
      `echo "ssh: No route to host" >&2\nexit 255\n`,
    { mode: 0o755 }
  );
  return bin;
}

describe('start, when it fails', () => {
  it('says why and exits, and once the port is free one started again just works', async () => {
    const taken = await listenOn();
    const port = portOf(taken);
    const dir = makeTempDir('fh-start-');
    try {
      const gateway = start(dir, configOn(dir, port));
      await reported(gateway);
      expect(await within(10_000, gateway.closed)).toBe(1);
      expect(gateway.seen.stdout).toContain(cannotBind(port));
      expect(gateway.log()).toContain(cannotBind(port));
    } finally {
      await close(taken);
    }
    const next = start(dir, configOn(dir, port));
    await vi.waitFor(() => expect(next.seen.stdout).toContain('daemon is running'), { timeout: 15_000 });
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200);
  }, 45_000);

  it('exits with one host connected and another out of reach', async () => {
    const [taken, sshd] = [await listenOn(), await listenOn()];
    const dir = makeTempDir('fh-start-');
    try {
      const config = {
        ...configOn(dir, portOf(taken)),
        hosts: { box: { ssh: `me@127.0.0.1:${portOf(sshd)}` }, gone: { ssh: `me@127.0.0.1:${await freePort()}` } },
        // Declared by the host only, so the host is read, and its connection up, before a platform starts.
        routing: { default: 'cc@box' },
      };
      const gateway = start(dir, config, { path: sshReaching(portOf(sshd)) });
      await reported(gateway);
      expect(gateway.log()).toContain('[remote] box: connected');
      expect(gateway.log()).toContain('[remote] gone: connection attempt failed');
      expect(await within(10_000, gateway.closed)).toBe(1);
      expect(gateway.seen.stdout).toContain(cannotBind(portOf(taken)));
    } finally {
      await Promise.all([close(taken), close(sshd)]);
    }
  }, 45_000);

  it('exits when whatever read its output has gone', async () => {
    const taken = await listenOn();
    const dir = makeTempDir('fh-start-');
    try {
      const gateway = start(dir, configOn(dir, portOf(taken)));
      gateway.child.stdout!.destroy();
      gateway.child.stderr!.destroy();
      await reported(gateway);
      expect(await within(10_000, gateway.closed)).toBe(1);
      expect(gateway.log()).toContain(cannotBind(portOf(taken)));
    } finally {
      await close(taken);
    }
  }, 45_000);
});

describe('start, when the error is more than a pipe holds', () => {
  const agent = `nobody-${'x'.repeat(300_000)}`;
  const failing = (): Gateway => {
    const dir = makeTempDir('fh-start-');
    const gateway = start(dir, { ...configOn(dir, 1), routing: { default: agent } });
    gateway.child.stdout!.pause();
    return gateway;
  };

  it('waits for a slow reader to get all of it', async () => {
    const gateway = failing();
    await reported(gateway);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    gateway.child.stdout!.resume();
    expect(await within(10_000, gateway.closed)).toBe(1);
    expect(gateway.seen.stdout).toMatch(/^error: .*nobody-x{300000}\D*\n$/);
  }, 45_000);

  it('does not wait forever for one that has stopped reading', async () => {
    const gateway = failing();
    await reported(gateway);
    // Not `closed`: its output is never read to the end.
    expect(await within(10_000, new Promise((resolve) => gateway.child.once('exit', resolve)))).toBe(1);
  }, 45_000);
});
